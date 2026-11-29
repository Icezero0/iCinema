"""Bounded state samples and idempotent per-user time unions (one bit per second)."""
import asyncio
import logging
import math
import time
from ipaddress import IPv6Address, ip_address
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from sqlalchemy import and_, delete, func, or_, select, update
from sqlalchemy.dialects.sqlite import insert

from app.modules.users.models import User
from .models import StatisticsMinute, StatisticsSession, StatisticsUserDaily, StatisticsUserIP
from .schemas import ActivityPulse

logger = logging.getLogger("app.statistics")
KINDS = ("online", "active", "room", "playing")
ONLINE_TTL = 90


def timestamp(value):
    return datetime.fromtimestamp(value, timezone.utc)


def normalize_client_ip(value: str | None) -> str | None:
    if not value or len(value) > 45 or "%" in value:
        return None
    try:
        address = ip_address(value)
    except ValueError:
        return None
    if isinstance(address, IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    return str(address)


@dataclass
class ActivitySession:
    user_id: int
    session_id: str
    started: float
    seen: float
    sequence: int
    active_until: float
    room: bool
    playing: bool
    client_type: str
    platform: str
    app_version: str | None
    closed: bool = False

    def row(self):
        return {"user_id": self.user_id, "session_id": self.session_id,
                "started_at": timestamp(self.started), "last_seen_at": timestamp(self.seen),
                "ended_at": timestamp(self.seen) if self.closed else None,
                "client_type": self.client_type, "platform": self.platform, "app_version": self.app_version}


class ActivityCollector:
    def __init__(self, session_factory, *, clock=time.time, enabled=True, max_sessions=10000, max_minutes=50000, max_ips=10000):
        self.session_factory, self.clock, self.enabled = session_factory, clock, enabled
        self.max_sessions, self.max_minutes = max_sessions, max_minutes
        self.sessions = {}
        self.pending_sessions = {}
        self.pending_minutes = {}
        self.pending_ips = {}
        self.max_ips = max_ips
        self.rates = {}
        self.flush_lock = asyncio.Lock()
        self.last_cleanup = None
        self.recovered = False
        self.last_flush_at = None
        self.delayed = False
        self.dropped_samples = 0

    def live_sessions(self, user_id=None):
        if not self.enabled:
            return []
        now = self.clock()
        return [item for item in self.sessions.values() if not item.closed and 0 <= now - item.seen <= ONLINE_TTL
                and (user_id is None or item.user_id == user_id)]

    def online_user_ids(self):
        return {item.user_id for item in self.live_sessions()} if self.enabled else set()

    def active_user_ids(self):
        now = self.clock()
        return {item.user_id for item in self.live_sessions() if item.playing or item.active_until > now} if self.enabled else set()

    def needs_reset(self, user_id, session_id):
        item = self.sessions.get((user_id, str(session_id)))
        return bool(item and item.closed)

    def record(self, user_id: int, pulse: ActivityPulse, *, room_present: bool = False, client_ip: str | None = None):
        if not self.enabled:
            return False
        now = self.clock()
        key = (user_id, str(pulse.session_id))
        previous = self.sessions.get(key)
        if previous and (previous.closed or pulse.sequence <= previous.sequence or now < previous.seen):
            return False
        if previous is None and (len(self.sessions) >= self.max_sessions or len(self.pending_sessions) >= self.max_sessions
                or sum(item.user_id == user_id for item in self.sessions.values()) >= 32):
            self.dropped_samples += 1
            return False
        minute = int(now // 60)
        rate_minute, rate_count = self.rates.get(user_id, (minute, 0))
        rate_count = rate_count + 1 if rate_minute == minute else 1
        self.rates[user_id] = (minute, rate_count)
        if rate_count > 120:
            self.dropped_samples += 1
            return False
        # Never turn a sleep, disconnected browser, or server restart into hours of usage.
        if previous and now - previous.seen <= ONLINE_TTL:
            start = max(previous.seen, now - 60)
            self._interval(user_id, start, now, 0)
            self._interval(user_id, start, min(now, previous.active_until), 1)
            if previous.room:
                self._interval(user_id, start, now, 2)
            if previous.playing:
                self._interval(user_id, start, now, 3)
                self._interval(user_id, start, now, 1)
        playing = pulse.playing and room_present and not pulse.closed
        active_until = now + max(0, 300 - pulse.activity_age_seconds) if pulse.visible and not pulse.closed else now
        item = ActivitySession(user_id, str(pulse.session_id), previous.started if previous else now, now,
            pulse.sequence, active_until, room_present and not pulse.closed, playing,
            pulse.client_type, pulse.platform, pulse.app_version, pulse.closed)
        self.sessions[key] = item
        self.pending_sessions[key] = item.row()
        address = normalize_client_ip(client_ip)
        if address is not None:
            self._merge_ip((user_id, address), {"user_id": user_id, "ip": address,
                "first_seen_at": timestamp(now), "last_seen_at": timestamp(now)})
        return True

    def _merge_ip(self, key, row):
        previous = self.pending_ips.get(key)
        if previous is not None:
            previous["first_seen_at"] = min(previous["first_seen_at"], row["first_seen_at"])
            previous["last_seen_at"] = max(previous["last_seen_at"], row["last_seen_at"])
        elif len(self.pending_ips) < self.max_ips:
            self.pending_ips[key] = dict(row)
        else:
            self.dropped_samples += 1

    def _interval(self, user_id, start, end, kind):
        cursor, until = math.floor(start), math.floor(end)
        while cursor < until:
            minute, offset = divmod(cursor, 60)
            length = min(until - cursor, 60 - offset)
            key = (user_id, minute)
            if key not in self.pending_minutes and len(self.pending_minutes) >= self.max_minutes:
                self.dropped_samples += 1
                return
            masks = self.pending_minutes.setdefault(key, [0, 0, 0, 0])
            masks[kind] |= ((1 << length) - 1) << offset
            cursor += length

    def expire(self):
        now = self.clock()
        for key, item in list(self.sessions.items()):
            if not item.closed and now - item.seen > ONLINE_TTL:
                item.closed = True
                self.pending_sessions[key] = item.row()
            if item.closed and now - item.seen > ONLINE_TTL * 2:
                self.sessions.pop(key)
        remaining = {item.user_id for item in self.sessions.values()}
        self.rates = {key: value for key, value in self.rates.items() if key in remaining}

    async def flush(self):
        async with self.flush_lock:
            self.expire()
            minutes, sessions, ips = self.pending_minutes, self.pending_sessions, self.pending_ips
            self.pending_minutes, self.pending_sessions, self.pending_ips = {}, {}, {}
            now = timestamp(self.clock())
            cleanup_due = self.last_cleanup is None or now - self.last_cleanup >= timedelta(days=1)
            try:
                async with self.session_factory() as db:
                    if not self.recovered:
                        await db.execute(update(StatisticsSession).where(StatisticsSession.ended_at.is_(None))
                            .values(ended_at=StatisticsSession.last_seen_at))
                    ids = list({key[0] for key in minutes} | {key[0] for key in sessions} | {key[0] for key in ips})
                    live = set()
                    for offset in range(0, len(ids), 400):
                        live.update((await db.scalars(select(User.id).where(User.id.in_(ids[offset:offset + 400])))).all())
                    session_rows = [row for key, row in sessions.items() if key[0] in live]
                    for offset in range(0, len(session_rows), 100):
                        statement = insert(StatisticsSession).values(session_rows[offset:offset + 100])
                        await db.execute(statement.on_conflict_do_update(
                            index_elements=["user_id", "session_id"],
                            set_={key: getattr(statement.excluded, key) for key in
                                  ("last_seen_at", "ended_at", "client_type", "platform", "app_version")},
                            where=statement.excluded.last_seen_at >= StatisticsSession.last_seen_at))
                    ip_rows = [row for key, row in ips.items() if key[0] in live]
                    for offset in range(0, len(ip_rows), 100):
                        statement = insert(StatisticsUserIP).values(ip_rows[offset:offset + 100])
                        await db.execute(statement.on_conflict_do_update(index_elements=["user_id", "ip"], set_={
                            "first_seen_at": func.min(StatisticsUserIP.first_seen_at, statement.excluded.first_seen_at),
                            "last_seen_at": func.max(StatisticsUserIP.last_seen_at, statement.excluded.last_seen_at),
                        }))
                    daily = defaultdict(lambda: [0, 0, 0, 0])
                    keys = [key for key in minutes if key[0] in live]
                    for offset in range(0, len(keys), 100):
                        batch = keys[offset:offset + 100]
                        stored = (await db.scalars(select(StatisticsMinute).where(or_(*[
                            and_(StatisticsMinute.user_id == key[0], StatisticsMinute.minute == key[1]) for key in batch
                        ])))).all()
                        existing = {(item.user_id, item.minute): [getattr(item, kind + "_mask") for kind in KINDS] for item in stored}
                        rows = []
                        for key in batch:
                            old = existing.get(key, [0, 0, 0, 0])
                            merged = [left | right for left, right in zip(old, minutes[key])]
                            day_key = (key[0], timestamp(key[1] * 60).date())
                            for index in range(4):
                                daily[day_key][index] += merged[index].bit_count() - old[index].bit_count()
                            rows.append({"user_id": key[0], "minute": key[1], **dict(zip((kind + "_mask" for kind in KINDS), merged))})
                        statement = insert(StatisticsMinute).values(rows)
                        await db.execute(statement.on_conflict_do_update(index_elements=["user_id", "minute"],
                            set_={kind + "_mask": getattr(statement.excluded, kind + "_mask") for kind in KINDS}))
                    daily_rows = [{"user_id": key[0], "day": key[1], **dict(zip((kind + "_seconds" for kind in KINDS), values))}
                                  for key, values in daily.items()]
                    for offset in range(0, len(daily_rows), 100):
                        statement = insert(StatisticsUserDaily).values(daily_rows[offset:offset + 100])
                        await db.execute(statement.on_conflict_do_update(index_elements=["user_id", "day"],
                            set_={kind + "_seconds": getattr(StatisticsUserDaily, kind + "_seconds") + getattr(statement.excluded, kind + "_seconds") for kind in KINDS}))
                    if cleanup_due:
                        await db.execute(update(StatisticsSession).where(StatisticsSession.ended_at.is_(None),
                            StatisticsSession.last_seen_at < now - timedelta(seconds=ONLINE_TTL)).values(ended_at=StatisticsSession.last_seen_at))
                        await db.execute(delete(StatisticsSession).where(StatisticsSession.last_seen_at < now - timedelta(days=30)))
                        await db.execute(delete(StatisticsUserIP).where(StatisticsUserIP.last_seen_at < now - timedelta(days=30)))
                        await db.execute(delete(StatisticsMinute).where(StatisticsMinute.minute < int((self.clock() - 30 * 86400) // 60)))
                        await db.execute(delete(StatisticsUserDaily).where(StatisticsUserDaily.day < (now - timedelta(days=365)).date()))
                    await db.commit()
                    if cleanup_due:
                        self.last_cleanup = now
                self.last_flush_at = now
                self.recovered = True
                self.delayed = False
            except (Exception, asyncio.CancelledError) as error:
                # Re-union samples on retry: committed minute masks also prevent double counting.
                for key, masks in minutes.items():
                    if key in self.pending_minutes or len(self.pending_minutes) < self.max_minutes:
                        previous = self.pending_minutes.setdefault(key, [0, 0, 0, 0])
                        for index in range(4):
                            previous[index] |= masks[index]
                    else:
                        self.dropped_samples += 1
                for key, row in sessions.items():
                    if key not in self.pending_sessions and len(self.pending_sessions) < self.max_sessions:
                        self.pending_sessions[key] = row
                for key, row in ips.items():
                    self._merge_ip(key, row)
                if isinstance(error, asyncio.CancelledError):
                    raise
                self.delayed = True
                logger.exception("statistics batch flush failed")
                return False
            return True
