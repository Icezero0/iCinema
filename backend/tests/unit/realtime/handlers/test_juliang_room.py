import asyncio
import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import select

from app.core.exceptions import BadRequestError, ConflictError, ForbiddenError
from app.modules.juliang import service
from app.modules.juliang.cache import MetadataCache
from app.modules.juliang.models import JuliangRoomFavorite
from app.modules.rooms.constants import RoomActiveSyncPermission, RoomSyncPolicy, RoomVideoSourceType
from app.modules.rooms.models import RoomSettings
from app.realtime.channels import room_channel
from app.realtime.constants import WsCommandAction
from app.realtime.handlers.room import RoomCommandHandler
from app.realtime.handlers.room_video import RoomVideoCommandHandler
from app.realtime.manager import RealtimeManager, WsConnection
from app.realtime.protocol import WsCommandPayload
from app.realtime.publisher import RealtimePublisher
from app.realtime.room_video_runtime import RoomVideoRuntimeService
from app.realtime.state import PresenceState

CONTENT_ID = "629702767971139589"


@pytest.fixture
async def context(db_session, factories, monkeypatch):
    owner = await factories.create_user()
    member = await factories.create_user()
    outsider = await factories.create_user()
    room = await factories.create_room(owner=owner)
    await factories.add_member(room=room, user=member)
    db_session.add(JuliangRoomFavorite(room_id=room.id, content_id=CONTENT_ID, summary={"id": CONTENT_ID, "title": "Test"}))
    await db_session.commit()
    now = [0]
    monkeypatch.setattr(service, "cache", MetadataCache(clock=lambda: now[0]))
    variant = ["old"]
    row = {"vod_id": int(CONTENT_ID), "vod_name": "Test", "vod_play_from": "jlm3u8$$$jlplayer", "vod_play_url": (
        "Season 1 Episode 1$https://jimaoys92.com/a.m3u8#Season 2 Episode 1$https://jimaoys92.com/b.m3u8$$$"
        "Season 1 Episode 1$https://jimaoys93.com/s/" + "a" * 32 + "#Season 2 Episode 1$https://jimaoys93.com/s/" + "b" * 32)}
    monkeypatch.setattr(service, "fetch_json", lambda *args: {"code": 1, "list": [row]})
    def share(url):
        boot = {"contentId": CONTENT_ID, "sources": [
            {"id": "line1", "label": "Line 1", "url": f"https://media.example/{variant[0]}-one.m3u8"},
            {"id": "line2", "label": "Line 2", "url": f"https://media.example/{variant[0]}-two.m3u8"}]}
        return '<script id="share-boot" type="application/json">' + json.dumps(boot) + '</script>'
    monkeypatch.setattr(service, "fetch_share_page", share)
    detail = await service.cached_detail(CONTENT_ID)
    episodes = detail["lines"][0]["episodes"]
    candidates = await service.cached_playback(CONTENT_ID, episodes[0]["key"])
    runtime = RoomVideoRuntimeService()
    publisher = SimpleNamespace(**{name: AsyncMock() for name in ("publish_room_video_source_set", "publish_playback_pause",
        "publish_user_resource_states", "publish_room_user_presence", "publish_session_closed")})
    return SimpleNamespace(room_id=room.id, owner_id=owner.id, member_id=member.id, outsider_id=outsider.id,
        episodes=episodes, candidates=candidates, variant=variant, now=now, runtime=runtime,
        handler=RoomVideoCommandHandler(runtime), publisher=publisher)


def command(ctx, **changes):
    return WsCommandPayload(request_id="resource-pick", action=WsCommandAction.ROOM_VIDEO_SOURCE_SET, data={
        "source_type": "juliang", "content_id": CONTENT_ID, "episode_key": ctx.episodes[0]["key"],
        "line_key": "0", "version": ctx.candidates["version"], "expected_source_revision": 0, **changes})


async def apply(ctx, db, payload=None, user_id=None):
    return await ctx.handler.handle(db=db, manager=object(), publisher=ctx.publisher,
        connection=WsConnection(connection_id="pick", user_id=user_id or ctx.owner_id, websocket=SimpleNamespace(),
                                active_room_id=ctx.room_id), command=payload or command(ctx))


async def join(ctx, db, runtime=None):
    presence = SimpleNamespace(find_room_user_connection=AsyncMock(return_value=None),
        enter_room=AsyncMock(return_value=PresenceState(room_id=ctx.room_id, present_user_ids=[ctx.member_id])))
    return await RoomCommandHandler(presence, runtime or ctx.runtime).handle(db=db, manager=object(), publisher=ctx.publisher,
        connection=WsConnection(connection_id="join", user_id=ctx.member_id, websocket=SimpleNamespace()),
        command=WsCommandPayload(request_id="join", action=WsCommandAction.ROOM_ENTER, data={"room_id": ctx.room_id}))


async def test_server_validated_selection_broadcasts_pins_and_remembers_favorite(context, db_session):
    ctx = context
    ctx.candidates["lines"][0]["url"] = "https://evil.example/tampered.m3u8"
    result = await apply(ctx, db_session)
    source = result["room_video_source"]
    assert source["source_type"] == "juliang" and source["external_url"] == "https://media.example/old-one.m3u8"
    assert source["source_revision"] == 1 and source["juliang"]["line_source_id"] == "line1"
    assert result["playback"]["status"] == "paused" and result["playback"]["position_seconds"] == 0
    settings = await db_session.scalar(select(RoomSettings).where(RoomSettings.room_id == ctx.room_id))
    assert settings.juliang_source["external_url"] == source["external_url"]
    favorite = await db_session.get(JuliangRoomFavorite, (ctx.room_id, CONTENT_ID), populate_existing=True)
    assert favorite.last_playback["episode_key"] == ctx.episodes[0]["key"]
    assert favorite.last_playback["line_source_id"] == "line1" and "url" not in favorite.last_playback
    ctx.publisher.publish_room_video_source_set.assert_awaited_once()
    ctx.publisher.publish_playback_pause.assert_awaited_once()


async def test_refresh_keeps_active_playback_and_late_join_on_pinned_snapshot(context, db_session):
    ctx = context
    await apply(ctx, db_session)
    await ctx.runtime.play(room_id=ctx.room_id, position_seconds=42, anchor_ts_ms=1000, sync_policy=RoomSyncPolicy.DISABLED, playback_rate=1.5)
    before = await ctx.runtime.get_playback(room_id=ctx.room_id)
    ctx.variant[0] = "new"
    fresh = await service.cached_playback(CONTENT_ID, ctx.episodes[0]["key"], refresh=True)
    assert fresh["version"] != ctx.candidates["version"]
    assert (await ctx.runtime.get_playback(room_id=ctx.room_id)) == before
    snapshot = await join(ctx, db_session)
    assert snapshot["room_video_source"]["external_url"].endswith("old-one.m3u8")
    assert snapshot["playback"]["status"] == "playing" and snapshot["playback"]["playback_rate"] == 1.5
    changed = await apply(ctx, db_session, command(ctx, version=fresh["version"], line_key="1", expected_source_revision=1))
    assert changed["room_video_source"]["external_url"].endswith("new-two.m3u8")


async def test_restart_restores_room_pin_and_favorite_history_without_upstream(context, db_session, monkeypatch):
    ctx = context
    await apply(ctx, db_session)
    monkeypatch.setattr(service, "cache", MetadataCache())
    def forbidden(*args):
        pytest.fail("Restoring a room must use its pin, not contact the upstream")
    monkeypatch.setattr(service, "fetch_json", forbidden)
    snapshot = await join(ctx, db_session, RoomVideoRuntimeService())
    assert snapshot["room_video_source"]["source_revision"] == 1
    assert snapshot["room_video_source"]["external_url"].endswith("old-one.m3u8")
    assert snapshot["playback"]["status"] == "paused"
    favorite = await db_session.get(JuliangRoomFavorite, (ctx.room_id, CONTENT_ID), populate_existing=True)
    assert favorite.last_playback["episode_title"] == "Season 1 Episode 1"


async def test_episode_switch_updates_only_the_current_rooms_favorite_history(context, db_session, factories):
    ctx = context
    other_owner = await factories.create_user()
    other_room = await factories.create_room(owner=other_owner)
    db_session.add(JuliangRoomFavorite(room_id=other_room.id, content_id=CONTENT_ID, summary={"id": CONTENT_ID, "title": "Other"}))
    await db_session.commit()
    await apply(ctx, db_session)
    second = await service.cached_playback(CONTENT_ID, ctx.episodes[1]["key"])
    await apply(ctx, db_session, command(ctx, episode_key=ctx.episodes[1]["key"], line_key="1",
                version=second["version"], expected_source_revision=1))
    favorite = await db_session.get(JuliangRoomFavorite, (ctx.room_id, CONTENT_ID), populate_existing=True)
    other = await db_session.get(JuliangRoomFavorite, (other_room.id, CONTENT_ID), populate_existing=True)
    assert favorite.last_playback["episode_title"] == "Season 2 Episode 1"
    assert favorite.last_playback["line_source_id"] == "line2" and other.last_playback is None
    before = dict(favorite.last_playback)
    ctx.variant[0] = "refresh"
    await service.cached_playback(CONTENT_ID, ctx.episodes[0]["key"], refresh=True)
    await db_session.refresh(favorite)
    assert favorite.last_playback == before


@pytest.mark.parametrize("changes,error", [({"external_url": "https://evil.example/a.m3u8"}, BadRequestError),
    ({"line_key": "missing"}, BadRequestError), ({"version": "a" * 64}, ConflictError),
    ({"expected_source_revision": 99}, ConflictError), ({"content_id": "1"}, BadRequestError)])
async def test_stale_or_forged_selections_do_not_mutate_room_or_history(context, db_session, changes, error):
    with pytest.raises(error):
        await apply(context, db_session, command(context, **changes))
    assert await context.runtime.get_room_video_source(room_id=context.room_id) is None
    favorite = await db_session.get(JuliangRoomFavorite, (context.room_id, CONTENT_ID))
    assert favorite.last_playback is None
    context.publisher.publish_room_video_source_set.assert_not_awaited()


async def test_expired_candidate_does_not_stop_current_playback(context, db_session):
    ctx = context
    await apply(ctx, db_session)
    ctx.now[0] = 601
    with pytest.raises(ConflictError) as error:
        await apply(ctx, db_session, command(ctx, expected_source_revision=1))
    assert error.value.reason == "juliang_selection_expired"
    assert (await ctx.runtime.get_room_video_source(room_id=ctx.room_id)).source_revision == 1


async def test_room_permissions_and_source_revision_prevent_overwriting_newer_selection(context, db_session):
    ctx = context
    for user_id in (ctx.member_id, ctx.outsider_id):
        with pytest.raises(ForbiddenError):
            await apply(ctx, db_session, user_id=user_id)
    settings = await db_session.scalar(select(RoomSettings).where(RoomSettings.room_id == ctx.room_id))
    settings.active_sync_permission = RoomActiveSyncPermission.ALL_MEMBERS
    await db_session.commit()
    await apply(ctx, db_session, user_id=ctx.member_id)
    await apply(ctx, db_session, WsCommandPayload(request_id="external", action=WsCommandAction.ROOM_VIDEO_SOURCE_SET,
        data={"source_type": "external_url", "external_url": "https://media.example/manual.m3u8"}))
    assert settings.juliang_source is None
    with pytest.raises(ConflictError):
        await apply(ctx, db_session, command(ctx, expected_source_revision=1))


async def test_same_source_revision_allows_only_one_competing_change(context, db_session):
    ctx = context
    results = await asyncio.gather(*[ctx.handler._handle_room_video_source_set(db=db_session, publisher=ctx.publisher,
        room_id=ctx.room_id, command=command(ctx, line_key=str(index))) for index in (0, 1)], return_exceptions=True)
    assert sum(isinstance(result, dict) for result in results) == 1
    assert sum(isinstance(result, ConflictError) for result in results) == 1


async def test_source_and_playback_commands_fan_out_identically_to_two_room_clients(context, db_session):
    ctx = context
    manager = RealtimeManager()
    sockets = [SimpleNamespace(send_json=AsyncMock()) for _ in range(2)]
    connections = []
    for user_id, socket in zip((ctx.owner_id, ctx.member_id), sockets):
        connection = await manager.register_connection(user_id=user_id, websocket=socket)
        await manager.subscribe(connection_id=connection.connection_id, channel=room_channel(ctx.room_id))
        connection.active_room_id = ctx.room_id
        connections.append(connection)
    publisher = RealtimePublisher(manager)
    await ctx.handler.handle(db=db_session, manager=manager, publisher=publisher, connection=connections[0], command=command(ctx))
    for action, values in [(WsCommandAction.PLAYBACK_PLAY, {"position_seconds": 3, "playback_rate": 1.25}),
                           (WsCommandAction.PLAYBACK_SEEK, {"position_seconds": 18}),
                           (WsCommandAction.PLAYBACK_PAUSE, {"position_seconds": 18})]:
        await ctx.handler.handle(db=db_session, manager=manager, publisher=publisher, connection=connections[0],
            command=WsCommandPayload(request_id=str(action), action=action, data={"anchor_ts_ms": 1000, **values}))
    messages = [[call.args[0] for call in socket.send_json.await_args_list] for socket in sockets]
    assert messages[0] == messages[1]
    events = [message["payload"]["event"] for message in messages[0]]
    assert "room_video_source_set" in events and "playback_play" in events and "playback_seek" in events


@pytest.mark.parametrize("filename,table,column", [
    ("af51b83ce724_room_juliang_source.py", "room_settings", "juliang_source"),
    ("b062c94df835_room_favorite_history.py", "room_juliang_favorites", "last_playback"),
])
def test_additive_migrations_preserve_existing_values(monkeypatch, filename, table, column):
    root = Path(__file__).parents[4] / "alembic/versions"
    spec = importlib.util.spec_from_file_location("resource_migration", root / filename)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    engine = sa.create_engine("sqlite://")
    metadata = sa.MetaData()
    original = sa.Table(table, metadata, sa.Column("id", sa.Integer, primary_key=True), sa.Column("original", sa.JSON))
    with engine.begin() as connection:
        metadata.create_all(connection)
        connection.execute(original.insert(), {"id": 1, "original": {"members": [1, 2], "unchanged": True}})
        monkeypatch.setattr(migration, "op", Operations(MigrationContext.configure(connection)))
        migration.upgrade()
        assert column in {item["name"] for item in sa.inspect(connection).get_columns(table)}
        migration.downgrade()
        assert connection.execute(sa.select(original.c.original)).scalar_one() == {"members": [1, 2], "unchanged": True}
    engine.dispose()


def test_full_migrations_preserve_room_members_existing_favorites_and_other_source_pins(tmp_path):
    database = tmp_path / "resource-room.db"
    env = {**os.environ, "ALEMBIC_DATABASE_URL": f"sqlite:///{database.as_posix()}"}
    root = Path(__file__).parents[4]
    def migrate(*args):
        result = subprocess.run([sys.executable, "-m", "alembic", *args], cwd=root, env=env,
                                capture_output=True, text=True, timeout=60)
        assert result.returncode == 0, result.stderr
    migrate("upgrade", "9e40a72bd613")
    with sqlite3.connect(database) as db:
        for index in (1, 2):
            db.execute("INSERT INTO users (id,email,username,hashed_password,auto_accept) VALUES (?,?,?,?,0)",
                       (index, f"u{index}@example.invalid", f"u{index}", "unused"))
        db.execute("INSERT INTO rooms (id,name,owner_id) VALUES (1,'Existing',1)")
        db.execute("INSERT INTO room_members (room_id,user_id,role) VALUES (1,1,'owner'),(1,2,'member')")
        db.execute("INSERT INTO room_settings (room_id,omofun_source) VALUES (1,?)", ('{"preserve":"pin"}',))
        db.execute("INSERT INTO room_juliang_favorites (room_id,content_id,summary) VALUES (1,?,?)", (CONTENT_ID, '{"title":"Favorite"}'))
    migrate("upgrade", "head")
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT juliang_source FROM room_settings").fetchone() == (None,)
        assert db.execute("SELECT last_playback FROM room_juliang_favorites").fetchone() == (None,)
        assert db.execute("SELECT COUNT(*) FROM room_members").fetchone() == (2,)
    migrate("downgrade", "9e40a72bd613")
    with sqlite3.connect(database) as db:
        assert json.loads(db.execute("SELECT omofun_source FROM room_settings").fetchone()[0]) == {"preserve": "pin"}
        assert json.loads(db.execute("SELECT summary FROM room_juliang_favorites").fetchone()[0]) == {"title": "Favorite"}
        assert db.execute("SELECT COUNT(*) FROM room_members").fetchone() == (2,)
