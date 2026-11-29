from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest
from sqlalchemy import delete, select

from app.core.database import AsyncSessionLocal
from app.modules.statistics.activity import ActivityCollector, normalize_client_ip
from app.modules.statistics.models import StatisticsUserIP
from app.modules.statistics.schemas import ActivityPulse
from app.modules.users.models import User


def pulse(session_id, sequence):
    return ActivityPulse(session_id=session_id, sequence=sequence, visible=True, activity_age_seconds=0,
                         client_type="web", platform="windows")


async def setup(factories, **options):
    user = await factories.create_user()
    await factories.commit()
    clock = [datetime.now(timezone.utc).replace(microsecond=0).timestamp()]
    return user, clock, ActivityCollector(AsyncSessionLocal, clock=lambda: clock[0], **options)


async def addresses():
    async with AsyncSessionLocal() as db:
        return (await db.scalars(select(StatisticsUserIP).order_by(StatisticsUserIP.user_id, StatisticsUserIP.ip))).all()


@pytest.mark.parametrize(("value", "normalized"), [
    ("192.0.2.1", "192.0.2.1"), ("2001:0DB8:0000:0000:0000:0000:0000:0001", "2001:db8::1"),
    ("::ffff:192.0.2.1", "192.0.2.1"), ("::1", "::1"), (None, None), ("testclient", None),
    ("192.0.2.1:1234", None), ("fe80::1%eth0", None), ("192.0.2.1, 203.0.113.1", None),
    ("x" * 46, None),
])
def test_addresses_are_normalized_without_accepting_hostnames_ports_or_header_chains(value, normalized):
    assert normalize_client_ip(value) == normalized


async def test_same_ip_merges_across_sessions_flushes_and_restarts_without_merging_users(factories):
    user, clock, collector = await setup(factories)
    other = await factories.create_user()
    await factories.commit()
    started = clock[0]
    collector.record(user.id, pulse(uuid4(), 1), client_ip="::ffff:192.0.2.1")
    collector.record(other.id, pulse(uuid4(), 1), client_ip="192.0.2.1")
    assert await collector.flush()
    clock[0] += 30
    restarted = ActivityCollector(AsyncSessionLocal, clock=lambda: clock[0])
    restarted.record(user.id, pulse(uuid4(), 1), client_ip="192.0.2.1")
    assert await restarted.flush()
    rows = await addresses()
    assert [(row.user_id, row.ip) for row in rows] == [(user.id, "192.0.2.1"), (other.id, "192.0.2.1")]
    assert rows[0].first_seen_at.replace(tzinfo=timezone.utc).timestamp() == started
    assert rows[0].last_seen_at.replace(tzinfo=timezone.utc).timestamp() == started + 30
    assert rows[1].last_seen_at.replace(tzinfo=timezone.utc).timestamp() == started


async def test_failed_flush_merges_newer_observations_and_retry_is_idempotent(factories):
    user, clock, collector = await setup(factories)
    started = clock[0]
    session_id = uuid4()
    collector.record(user.id, pulse(session_id, 1), client_ip="2001:db8::1")

    @asynccontextmanager
    async def lost_ack():
        async with AsyncSessionLocal() as db:
            original_commit = db.commit

            async def commit():
                await original_commit()
                clock[0] += 30
                collector.record(user.id, pulse(session_id, 2), client_ip="2001:db8::1")
                raise OSError("commit acknowledgement lost")

            db.commit = commit
            yield db

    collector.session_factory = lost_ack
    assert not await collector.flush()
    pending = collector.pending_ips[(user.id, "2001:db8::1")]
    assert pending["first_seen_at"].timestamp() == started
    assert pending["last_seen_at"].timestamp() == started + 30
    collector.session_factory = AsyncSessionLocal
    assert await collector.flush()
    assert await collector.flush()
    rows = await addresses()
    assert len(rows) == 1
    assert rows[0].first_seen_at.replace(tzinfo=timezone.utc).timestamp() == started
    assert rows[0].last_seen_at.replace(tzinfo=timezone.utc).timestamp() == started + 30


async def test_disabled_collection_still_cleans_only_inactive_old_ips(factories):
    user, clock, collector = await setup(factories)
    now = datetime.fromtimestamp(clock[0], timezone.utc)
    async with AsyncSessionLocal() as db:
        for ip, days in [("192.0.2.1", 31), ("192.0.2.2", 29)]:
            db.add(StatisticsUserIP(user_id=user.id, ip=ip, first_seen_at=now - timedelta(days=40),
                                    last_seen_at=now - timedelta(days=days)))
        await db.commit()
    collector.enabled = False
    assert not collector.record(user.id, pulse(uuid4(), 1), client_ip="192.0.2.3")
    assert await collector.flush()
    rows = await addresses()
    assert [row.ip for row in rows] == ["192.0.2.2"]
    assert rows[0].first_seen_at.replace(tzinfo=timezone.utc) == now - timedelta(days=40)


async def test_ip_buffer_limit_and_duplicate_pulses_do_not_interrupt_usage_collection(factories):
    user, clock, collector = await setup(factories, max_ips=1)
    session_id = uuid4()
    assert collector.record(user.id, pulse(session_id, 1), client_ip="192.0.2.1")
    assert not collector.record(user.id, pulse(session_id, 1), client_ip="192.0.2.2")
    clock[0] += 30
    assert collector.record(user.id, pulse(session_id, 2), client_ip="192.0.2.2")
    assert len(collector.pending_ips) == 1
    assert collector.dropped_samples == 1
    assert await collector.flush()
    assert [row.ip for row in await addresses()] == ["192.0.2.1"]
    clock[0] += 30
    assert collector.record(user.id, pulse(session_id, 3), client_ip="192.0.2.2")
    assert await collector.flush()
    assert len(await addresses()) == 2


async def test_deleted_users_remove_ip_history_and_pending_samples_cannot_restore_it(factories):
    user, clock, collector = await setup(factories)
    session_id = uuid4()
    collector.record(user.id, pulse(session_id, 1), client_ip="192.0.2.1")
    assert await collector.flush()
    async with AsyncSessionLocal() as db:
        await db.execute(delete(User).where(User.id == user.id))
        await db.commit()
    clock[0] += 30
    collector.record(user.id, pulse(session_id, 2), client_ip="192.0.2.2")
    assert await collector.flush()
    assert not await addresses()
