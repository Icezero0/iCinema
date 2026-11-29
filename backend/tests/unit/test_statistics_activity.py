import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest
from sqlalchemy import select

from app.core.database import AsyncSessionLocal
from app.modules.statistics.activity import ActivityCollector
from app.modules.statistics.models import StatisticsMinute, StatisticsSession, StatisticsUserDaily
from app.modules.statistics.schemas import ActivityPulse


def pulse(session_id, sequence, **changes):
    return ActivityPulse(session_id=session_id, sequence=sequence, visible=True, activity_age_seconds=0,
                         client_type="web", platform="windows", **changes)


async def fixture(factories, **options):
    user = await factories.create_user()
    await factories.commit()
    clock = [datetime.now(timezone.utc).replace(second=0, microsecond=0).timestamp()]
    collector = ActivityCollector(AsyncSessionLocal, clock=lambda: clock[0], **options)
    return user, clock, collector


async def daily(user_id):
    async with AsyncSessionLocal() as db:
        return (await db.scalars(select(StatisticsUserDaily).where(StatisticsUserDaily.user_id == user_id))).one()


async def test_overlapping_windows_and_flushes_merge_seconds_without_double_counting(factories):
    user, clock, collector = await fixture(factories)
    first, second = uuid4(), uuid4()
    collector.record(user.id, pulse(first, 1, playing=True), room_present=True)
    clock[0] += 10
    collector.record(user.id, pulse(second, 1, playing=True), room_present=True)
    clock[0] += 20
    collector.record(user.id, pulse(first, 2, playing=True), room_present=True)
    assert collector.online_user_ids() == {user.id}
    assert await collector.flush()
    assert (await daily(user.id)).playing_seconds == 30
    clock[0] += 10
    collector.record(user.id, pulse(second, 2, playing=True), room_present=True)
    assert await collector.flush()
    result = await daily(user.id)
    assert (result.online_seconds, result.active_seconds, result.room_seconds, result.playing_seconds) == (40, 40, 40, 40)
    assert await collector.flush()
    assert (await daily(user.id)).playing_seconds == 40


async def test_stalls_pauses_and_forged_room_state_do_not_count_as_playing(factories):
    user, clock, collector = await fixture(factories)
    session_id = uuid4()
    collector.record(user.id, pulse(session_id, 1, playing=True), room_present=True)
    for sequence, playing, present in [(2, False, True), (3, False, True), (4, True, False), (5, False, False)]:
        clock[0] += 30
        collector.record(user.id, pulse(session_id, sequence, playing=playing), room_present=present)
    await collector.flush()
    result = await daily(user.id)
    assert result.online_seconds == 120
    assert result.playing_seconds == 30
    assert result.room_seconds == 90


async def test_inactivity_expires_at_five_minutes_and_sleep_never_becomes_usage(factories):
    user, clock, collector = await fixture(factories)
    session_id = uuid4()
    initial = pulse(session_id, 1).model_copy(update={"activity_age_seconds": 290})
    collector.record(user.id, initial)
    clock[0] += 30
    collector.record(user.id, initial.model_copy(update={"sequence": 2, "activity_age_seconds": 320}))
    clock[0] += 3600
    collector.record(user.id, initial.model_copy(update={"sequence": 3, "activity_age_seconds": 3920}))
    await collector.flush()
    result = await daily(user.id)
    assert result.online_seconds == 30
    assert result.active_seconds == 10
    clock[0] += 91
    assert collector.online_user_ids() == set()
    collector.expire()
    assert collector.needs_reset(user.id, session_id)


async def test_duplicate_and_reordered_messages_are_ignored_and_buffers_are_bounded(factories):
    user, clock, collector = await fixture(factories, max_sessions=1, max_minutes=1)
    session_id = uuid4()
    assert collector.record(user.id, pulse(session_id, 2))
    clock[0] += 30
    assert not collector.record(user.id, pulse(session_id, 2))
    assert not collector.record(user.id, pulse(session_id, 1))
    assert not collector.record(user.id, pulse(uuid4(), 1))
    assert len(collector.sessions) == 1
    assert collector.record(user.id, pulse(session_id, 3))
    clock[0] += 60
    collector.record(user.id, pulse(session_id, 4))
    assert len(collector.pending_minutes) == 1
    assert collector.dropped_samples > 0
    await collector.flush()


async def test_committed_batch_retried_after_a_lost_acknowledgement_is_idempotent(factories):
    user, clock, collector = await fixture(factories)
    session_id = uuid4()
    collector.record(user.id, pulse(session_id, 1))
    clock[0] += 30
    collector.record(user.id, pulse(session_id, 2))

    @asynccontextmanager
    async def lost_ack():
        async with AsyncSessionLocal() as db:
            original_commit = db.commit
            async def commit():
                await original_commit()
                raise OSError("commit acknowledgement lost")
            db.commit = commit
            yield db

    collector.session_factory = lost_ack
    assert not await collector.flush()
    assert collector.delayed
    collector.session_factory = AsyncSessionLocal
    assert await collector.flush()
    assert not collector.delayed
    assert (await daily(user.id)).active_seconds == 30


async def test_cancelling_a_flush_restores_pending_samples_for_shutdown(factories):
    user, clock, collector = await fixture(factories)
    collector.record(user.id, pulse(uuid4(), 1), client_ip="192.0.2.1")
    entered = asyncio.Event()
    @asynccontextmanager
    async def waiting():
        entered.set()
        await asyncio.Future()
        yield
    collector.session_factory = waiting
    task = asyncio.create_task(collector.flush())
    await entered.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert len(collector.pending_sessions) == 1
    assert len(collector.pending_ips) == 1
    collector.session_factory = AsyncSessionLocal
    assert await collector.flush()


async def test_retention_removes_only_expired_statistics_and_ignores_deleted_users(factories):
    user, clock, collector = await fixture(factories)
    now = datetime.fromtimestamp(clock[0], timezone.utc)
    async with AsyncSessionLocal() as db:
        db.add(StatisticsSession(user_id=user.id, session_id=str(uuid4()), started_at=now - timedelta(days=31),
            last_seen_at=now - timedelta(days=31), ended_at=None, client_type="web", platform="other", app_version=None))
        db.add(StatisticsMinute(user_id=user.id, minute=int((clock[0] - 31 * 86400) // 60),
            online_mask=1, active_mask=1, room_mask=0, playing_mask=0))
        db.add(StatisticsUserDaily(user_id=user.id, day=(now - timedelta(days=366)).date(),
            online_seconds=1, active_seconds=1, room_seconds=0, playing_seconds=0))
        await db.commit()
    collector.record(999999, pulse(uuid4(), 1))
    collector.enabled = False  # Pausing collection must not suspend retention.
    assert await collector.flush()
    async with AsyncSessionLocal() as db:
        assert not (await db.scalars(select(StatisticsSession))).all()
        assert not (await db.scalars(select(StatisticsMinute))).all()
        assert not (await db.scalars(select(StatisticsUserDaily))).all()
    assert collector.last_cleanup == now
    clock[0] += 60
    assert await collector.flush()
    assert collector.last_cleanup == now


async def test_crossing_utc_midnight_splits_the_union_between_days(factories):
    user, clock, collector = await fixture(factories)
    clock[0] = datetime(2026, 11, 29, 23, 59, 40, tzinfo=timezone.utc).timestamp()
    session_id = uuid4()
    collector.record(user.id, pulse(session_id, 1))
    clock[0] += 30
    collector.record(user.id, pulse(session_id, 2))
    assert await collector.flush()
    async with AsyncSessionLocal() as db:
        rows = (await db.scalars(select(StatisticsUserDaily).where(StatisticsUserDaily.user_id == user.id)
                                .order_by(StatisticsUserDaily.day))).all()
    assert [row.day.isoformat() for row in rows] == ["2026-11-29", "2026-11-30"]
    assert [row.online_seconds for row in rows] == [20, 10]


async def test_server_restart_closes_previous_sessions_at_last_seen_and_never_counts_the_gap(factories):
    user, clock, collector = await fixture(factories)
    session_id = uuid4()
    collector.record(user.id, pulse(session_id, 1))
    clock[0] += 30
    collector.record(user.id, pulse(session_id, 2))
    await collector.flush()
    stopped_at = clock[0]
    clock[0] += 3600
    restarted = ActivityCollector(AsyncSessionLocal, clock=lambda: clock[0])
    assert await restarted.flush()
    assert restarted.online_user_ids() == set()
    async with AsyncSessionLocal() as db:
        row = (await db.scalars(select(StatisticsSession))).one()
        assert row.ended_at.replace(tzinfo=timezone.utc).timestamp() == stopped_at
    restarted.record(user.id, pulse(session_id, 3))
    clock[0] += 30
    restarted.record(user.id, pulse(session_id, 4))
    assert await restarted.flush()
    assert (await daily(user.id)).online_seconds == 60


async def test_identical_session_ids_for_different_accounts_cannot_merge_their_usage(factories):
    one, clock, collector = await fixture(factories)
    two = await factories.create_user()
    await factories.commit()
    session_id = uuid4()
    for user in (one, two):
        collector.record(user.id, pulse(session_id, 1))
    clock[0] += 30
    for user in (one, two):
        collector.record(user.id, pulse(session_id, 2))
    assert collector.online_user_ids() == {one.id, two.id}
    assert await collector.flush()
    assert (await daily(one.id)).active_seconds == 30
    assert (await daily(two.id)).active_seconds == 30
