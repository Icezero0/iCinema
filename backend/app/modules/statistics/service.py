"""Admin queries over current entities and collected usage summaries."""
from datetime import date, datetime, time, timedelta, timezone
from math import ceil

from sqlalchemy import case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.rooms.models import Room, RoomMember
from app.modules.site.constants import SiteRole
from app.modules.users.models import User
from app.core.exceptions import NotFoundError
from .models import StatisticsMinute, StatisticsSession, StatisticsUserDaily, StatisticsUserIP
from .schemas import StatisticsIPList, StatisticsOverview, StatisticsPeriod, StatisticsUser, StatisticsUserList, StatisticsUserProfile, StatisticsUserSort


async def overview(db: AsyncSession, collector=None) -> StatisticsOverview:
    now = datetime.now(timezone.utc)
    users_total, new_users = (await db.execute(select(
        func.count(User.id),
        func.count(case((User.created_at.between(now - timedelta(hours=24), now), 1))),
    ))).one()
    rooms_total = await db.scalar(select(func.count(Room.id)))
    memberships_total = await db.scalar(select(func.count()).select_from(RoomMember)
        .join(Room, Room.id == RoomMember.room_id).where(Room.owner_id != RoomMember.user_id))
    active_ids = set((await db.scalars(select(StatisticsMinute.user_id).where(
        StatisticsMinute.minute.between(int((now.timestamp() - 86400) // 60), int(now.timestamp() // 60)), StatisticsMinute.active_mask > 0
    ).distinct())).all())
    if collector:
        active_ids.update(collector.active_user_ids())
    return StatisticsOverview(users_total=users_total, users_new_24h=new_users,
        rooms_total=rooms_total, room_memberships_total=memberships_total, generated_at=now,
        users_online=len(collector.online_user_ids()) if collector else 0, users_active_24h=len(active_ids),
        collection_enabled=collector.enabled if collector else True,
        collection_delayed=(collector.delayed or collector.dropped_samples > 0) if collector else False)


async def list_users(db: AsyncSession, *, q: str = "", role: SiteRole | None = None,
                     sort: StatisticsUserSort = StatisticsUserSort.NEWEST,
                     page: int = 1, page_size: int = 20, collector=None) -> StatisticsUserList:
    filters = []
    query = q.strip()
    if query:
        name_matches = User.username.icontains(query, autoescape=True)
        # Keep arbitrarily long numeric input out of SQLite's integer binder.
        if query.isascii() and query.isdigit() and len(query) <= 19 and 0 < int(query) <= 2**63 - 1:
            filters.append(or_(name_matches, User.id == int(query)))
        else:
            filters.append(name_matches)
    if role is not None:
        filters.append(User.site_role == role)
    total = await db.scalar(select(func.count(User.id)).where(*filters))

    # Aggregate before joining users: joining raw owned/member rows would multiply counts.
    owned = select(Room.owner_id.label("user_id"), func.count().label("count")) \
        .group_by(Room.owner_id).subquery()
    joined = select(RoomMember.user_id.label("user_id"), func.count().label("count")) \
        .join(Room, Room.id == RoomMember.room_id).where(Room.owner_id != RoomMember.user_id) \
        .group_by(RoomMember.user_id).subquery()
    owned_count = func.coalesce(owned.c.count, 0)
    joined_count = func.coalesce(joined.c.count, 0)
    since = datetime.now(timezone.utc).date() - timedelta(days=29)
    usage = select(StatisticsUserDaily.user_id,
        func.sum(StatisticsUserDaily.active_seconds).label("active"),
        func.sum(StatisticsUserDaily.playing_seconds).label("playing")) \
        .where(StatisticsUserDaily.day.between(since, datetime.now(timezone.utc).date())).group_by(StatisticsUserDaily.user_id).subquery()
    last_seen = select(StatisticsSession.user_id, func.max(StatisticsSession.last_seen_at).label("seen")) \
        .group_by(StatisticsSession.user_id).subquery()
    order = {
        StatisticsUserSort.NEWEST: (User.created_at.desc(), User.id.desc()),
        StatisticsUserSort.OLDEST: (User.created_at.asc(), User.id.asc()),
        StatisticsUserSort.OWNED_ROOMS: (owned_count.desc(), User.id.desc()),
        StatisticsUserSort.JOINED_ROOMS: (joined_count.desc(), User.id.desc()),
    }[sort]
    rows = (await db.execute(select(
        User.id, User.username, User.site_role, User.created_at,
        owned_count.label("owned_room_count"), joined_count.label("joined_room_count"),
        func.coalesce(usage.c.active, 0).label("active_seconds_30d"),
        func.coalesce(usage.c.playing, 0).label("playing_seconds_30d"), last_seen.c.seen.label("last_seen_at"),
    ).outerjoin(owned, owned.c.user_id == User.id).outerjoin(joined, joined.c.user_id == User.id)
        .outerjoin(usage, usage.c.user_id == User.id).outerjoin(last_seen, last_seen.c.user_id == User.id)
        .where(*filters).order_by(*order).offset((page - 1) * page_size).limit(page_size))).mappings().all()
    online = collector.online_user_ids() if collector else set()
    return StatisticsUserList(items=[{**dict(row), "online": row["id"] in online} for row in rows], total=total, page=page,
                              page_size=page_size, total_pages=ceil(total / page_size))


DURATION_FIELDS = ("online_seconds", "active_seconds", "room_seconds", "playing_seconds")


async def list_user_ips(db: AsyncSession, user_id: int, *, page: int = 1, page_size: int = 10) -> StatisticsIPList:
    if await db.get(User, user_id) is None:
        raise NotFoundError("User not found", reason="statistics_user_missing")
    since = datetime.now(timezone.utc) - timedelta(days=30)
    filters = (StatisticsUserIP.user_id == user_id, StatisticsUserIP.last_seen_at >= since)
    total = await db.scalar(select(func.count()).select_from(StatisticsUserIP).where(*filters))
    rows = (await db.execute(select(StatisticsUserIP.ip, StatisticsUserIP.first_seen_at, StatisticsUserIP.last_seen_at)
        .where(*filters).order_by(StatisticsUserIP.last_seen_at.desc(), StatisticsUserIP.ip)
        .offset((page - 1) * page_size).limit(page_size))).mappings().all()
    return StatisticsIPList(items=[dict(row) for row in rows], total=total, page=page, page_size=page_size,
                            total_pages=ceil(total / page_size))


def usage_period_bounds(period: StatisticsPeriod, anchor: date) -> tuple[datetime, datetime]:
    if period == StatisticsPeriod.YEAR:
        start, end = date(anchor.year, 1, 1), date(anchor.year + 1, 1, 1)
    elif period == StatisticsPeriod.MONTH:
        start = anchor.replace(day=1)
        end = date(start.year + 1, 1, 1) if start.month == 12 else date(start.year, start.month + 1, 1)
    elif period == StatisticsPeriod.WEEK:
        start = anchor - timedelta(days=anchor.weekday())
        end = start + timedelta(days=7)
    else:
        start, end = anchor, anchor + timedelta(days=1)
    return datetime.combine(start, time.min, timezone.utc), datetime.combine(end, time.min, timezone.utc)


async def user_profile(db: AsyncSession, user_id: int, collector=None, *,
                       period: StatisticsPeriod = StatisticsPeriod.MONTH, anchor: date | None = None) -> StatisticsUserProfile:
    user = await db.get(User, user_id)
    if user is None:
        raise NotFoundError("User not found", reason="statistics_user_missing")
    now = datetime.now(timezone.utc)
    anchor = min(anchor or now.date(), now.date())
    start, end = usage_period_bounds(period, anchor)
    # Daily summaries last a year; hourly views use the retained minute masks.
    daily_since = now.date() - timedelta(days=365)
    hourly_since = now.date() - timedelta(days=29)
    available_from = datetime.combine(hourly_since if period == StatisticsPeriod.DAY else daily_since, time.min, timezone.utc)
    all_days = (await db.scalars(select(StatisticsUserDaily).where(StatisticsUserDaily.user_id == user_id,
        StatisticsUserDaily.day.between(daily_since, now.date())).order_by(StatisticsUserDaily.day))).all()
    days = [day for day in all_days if start.date() <= day.day < end.date()]
    totals = {name: sum(getattr(day, name) for day in days) for name in DURATION_FIELDS}
    last_30 = [day for day in all_days if day.day >= hourly_since]
    points = []
    cursor = start
    while cursor < end:
        if period == StatisticsPeriod.YEAR:
            next_at = usage_period_bounds(StatisticsPeriod.MONTH, cursor.date())[1]
        else:
            next_at = cursor + (timedelta(hours=1) if period == StatisticsPeriod.DAY else timedelta(days=1))
        values = {name: sum(getattr(day, name) for day in days if cursor.date() <= day.day < next_at.date())
                  if period != StatisticsPeriod.DAY else 0 for name in DURATION_FIELDS}
        points.append({"start_at": cursor, "end_at": next_at,
                       "available": next_at > available_from and cursor <= now, **values})
        cursor = next_at
    if period == StatisticsPeriod.DAY and end > available_from:
        minutes = (await db.scalars(select(StatisticsMinute).where(StatisticsMinute.user_id == user_id,
            StatisticsMinute.minute >= int(max(start, available_from).timestamp() // 60),
            StatisticsMinute.minute < int(min(end, now).timestamp() // 60) + 1))).all()
        for minute in minutes:
            hour = int((minute.minute * 60 - start.timestamp()) // 3600)
            if 0 <= hour < len(points):
                for name in DURATION_FIELDS:
                    points[hour][name] += getattr(minute, name.replace("_seconds", "_mask")).bit_count()
    owned = await db.scalar(select(func.count(Room.id)).where(Room.owner_id == user_id))
    joined = await db.scalar(select(func.count()).select_from(RoomMember).join(Room, Room.id == RoomMember.room_id)
        .where(RoomMember.user_id == user_id, Room.owner_id != user_id))
    seen = await db.scalar(select(func.max(StatisticsSession.last_seen_at)).where(StatisticsSession.user_id == user_id))
    if seen is not None and seen.tzinfo is None:
        seen = seen.replace(tzinfo=timezone.utc)
    live = collector.live_sessions(user_id) if collector else []
    if live:
        seen = max(([seen] if seen else []) + [datetime.fromtimestamp(item.seen, timezone.utc) for item in live])
    clients_since = max(start, now - timedelta(days=30))
    clients = (await db.execute(select(StatisticsSession.client_type, StatisticsSession.platform,
        StatisticsSession.app_version, func.count().label("sessions"))
        .where(clients_since < min(end, now), StatisticsSession.user_id == user_id, StatisticsSession.last_seen_at >= clients_since,
               StatisticsSession.started_at < min(end, now))
        .group_by(StatisticsSession.client_type, StatisticsSession.platform, StatisticsSession.app_version)
        .order_by(func.count().desc(), StatisticsSession.client_type, StatisticsSession.platform).limit(20))).mappings().all()
    return StatisticsUserProfile(user=StatisticsUser(id=user.id, username=user.username, site_role=user.site_role,
        created_at=user.created_at, owned_room_count=owned, joined_room_count=joined, online=bool(live),
        last_seen_at=seen, active_seconds_30d=sum(day.active_seconds for day in last_30),
        playing_seconds_30d=sum(day.playing_seconds for day in last_30)),
        period=period, anchor=anchor, range_start=start, range_end=end, available_from=available_from,
        generated_at=now, clients_since=clients_since, window_days=(end - start).days,
        active_days=sum(day.active_seconds > 0 for day in days), **totals, points=points,
        clients=[dict(row) for row in clients])
