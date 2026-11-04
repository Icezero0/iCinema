import importlib.util
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

from app.modules.rooms.constants import RoomActiveSyncPermission, RoomVideoSourceType
from app.modules.rooms.models import RoomSettings
from app.modules.rooms.settings.service import RoomSettingsService

VIDEO = {"bvid": "BV1WvHX61Eu3", "page": 16, "cid": 42561176767}


async def test_parse_history_survives_source_changes_without_interrupting_the_active_source(
    api_client, factories, auth_headers, db_session,
):
    owner = await factories.create_user()
    room = await factories.create_room(owner=owner)
    await factories.commit()
    path = f"/api/v1/rooms/{room.id}/bilibili-resolution"
    assert (await api_client.get(path, headers=auth_headers(owner))).json() is None
    response = await api_client.put(path, headers=auth_headers(owner), json=VIDEO)
    assert response.status_code == 200
    assert response.json() == VIDEO
    settings = await db_session.get(RoomSettings, room.id, populate_existing=True)
    assert settings.selected_room_video_source_type == RoomVideoSourceType.EXTERNAL_URL
    assert settings.bilibili_source is None
    service = RoomSettingsService()
    await service.set_selected_room_video_source_type(db_session, room_id=room.id,
        source_type=RoomVideoSourceType.BILIBILI, bilibili_source={**VIDEO, "page": 17, "cid": 99, "source_revision": 2})
    await service.set_selected_room_video_source_type(db_session, room_id=room.id,
        source_type=RoomVideoSourceType.LOCAL_FILE)
    response = await api_client.get(path, headers=auth_headers(owner))
    assert response.json() == {**VIDEO, "page": 17, "cid": 99}


async def test_history_access_uses_membership_and_playback_control_policy(api_client, factories, auth_headers, db_session):
    owner = await factories.create_user()
    member = await factories.create_user()
    outsider = await factories.create_user()
    room = await factories.create_room(owner=owner)
    await factories.add_member(room=room, user=member)
    await factories.commit()
    path = f"/api/v1/rooms/{room.id}/bilibili-resolution"
    for method in (api_client.get, api_client.put):
        kwargs = {"json": VIDEO} if method == api_client.put else {}
        assert (await method(path, headers=auth_headers(outsider), **kwargs)).status_code == 403
    assert (await api_client.get(path, headers=auth_headers(member))).status_code == 200
    assert (await api_client.put(path, headers=auth_headers(member), json=VIDEO)).status_code == 403
    settings = await db_session.get(RoomSettings, room.id)
    settings.active_sync_permission = RoomActiveSyncPermission.ALL_MEMBERS
    await db_session.commit()
    assert (await api_client.put(path, headers=auth_headers(member), json=VIDEO)).status_code == 200


@pytest.mark.parametrize("value", [{**VIDEO, "bvid": "https://example.com"}, {**VIDEO, "page": 0},
                                   {**VIDEO, "cid": -1}, {**VIDEO, "cookie": "must-not-be-saved"}])
async def test_history_rejects_invalid_identity_and_unexpected_secrets(value, api_client, factories, auth_headers):
    owner = await factories.create_user()
    room = await factories.create_room(owner=owner)
    await factories.commit()
    response = await api_client.put(f"/api/v1/rooms/{room.id}/bilibili-resolution", headers=auth_headers(owner), json=value)
    assert response.status_code == 422


def test_migration_preserves_old_selected_part_and_only_adds_history(monkeypatch):
    file = Path(__file__).parents[4] / "alembic/versions/8d291f60cb42_room_bilibili_resolution.py"
    spec = importlib.util.spec_from_file_location("bili_history_migration", file)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    engine = sa.create_engine("sqlite://")
    metadata = sa.MetaData()
    table = sa.Table("room_settings", metadata, sa.Column("room_id", sa.Integer(), primary_key=True),
                     sa.Column("bilibili_source", sa.JSON()))
    metadata.create_all(engine)
    with engine.begin() as connection:
        connection.execute(table.insert(), [{"room_id": 1, "bilibili_source": {**VIDEO, "source_revision": 7}},
                                             {"room_id": 2, "bilibili_source": None}])
        monkeypatch.setattr(migration, "op", Operations(MigrationContext.configure(connection)))
        migration.upgrade()
        updated = sa.Table("room_settings", sa.MetaData(), autoload_with=connection)
        rows = connection.execute(sa.select(updated).order_by(updated.c.room_id)).mappings().all()
        assert rows[0]["bilibili_resolution"] == VIDEO
        assert rows[0]["bilibili_source"]["source_revision"] == 7
        assert rows[1]["bilibili_resolution"] is None
        migration.downgrade()
        assert connection.execute(sa.select(table.c.bilibili_source).where(table.c.room_id == 1)).scalar_one() == {**VIDEO, "source_revision": 7}
    engine.dispose()
