import os
from pathlib import Path
import sqlite3
import subprocess
import sys

import pytest
from sqlalchemy import delete, func, select

from app.core.exceptions import BadRequestError
from app.modules.juliang import favorites, service
from app.modules.juliang.cache import MetadataCache
from app.modules.juliang.models import JuliangRoomFavorite
from app.modules.rooms.models import Room, RoomMember, RoomSettings

CONTENT_ID = "629702767971139589"


@pytest.fixture(autouse=True)
def isolated_cache(monkeypatch):
    monkeypatch.setattr(service, "cache", MetadataCache())


def detail(content_id=CONTENT_ID):
    return {"id": content_id, "title": "Saved title", "category": "Anime", "year": "2026", "area": "JP",
            "remarks": "Episode 1", "updated_at": "2026-11-29", "poster": "https://example.com/poster.jpg",
            "lines": [{"url": "https://example.com/private-playback.m3u8"}], "description": "Not stored"}


async def setup_room(factories):
    owner = await factories.create_user()
    member = await factories.create_user()
    outsider = await factories.create_user()
    room = await factories.create_room(owner=owner)
    await factories.add_member(room=room, user=member)
    await factories.commit()
    return owner, member, outsider, room


async def test_first_favorite_reuses_server_search_summary_without_another_upstream_request(api_client, factories, auth_headers, monkeypatch):
    owner, _, _, room = await setup_room(factories)
    calls = []
    def fetch(endpoint, params):
        calls.append(params)
        assert params["ac"] == "list", "Saving a search result must not request full detail"
        return {"code": 1, "page": 1, "pagecount": 1, "total": 1, "list": [
            {"vod_id": int(CONTENT_ID), "vod_name": "Trusted title", "type_name": "Anime"}]}
    monkeypatch.setattr(service, "fetch_json", fetch)
    headers = auth_headers(owner)
    result = await api_client.get("/api/v1/resources/juliang/search", params={"q": "Trusted"}, headers=headers)
    assert result.status_code == 200
    url = f"/api/v1/resources/juliang/rooms/{room.id}/favorites/{CONTENT_ID}"
    for _ in range(2):
        result = await api_client.put(url, headers=headers)
        assert result.status_code == 200 and result.json()["item"]["title"] == "Trusted title"
        assert (await api_client.delete(url, headers=headers)).status_code == 204
    assert len(calls) == 1


async def test_summary_cache_expiry_fetches_and_validates_upstream_identity(monkeypatch):
    now = [0]
    monkeypatch.setattr(service, "cache", MetadataCache(clock=lambda: now[0]))
    calls = []
    def fetch(endpoint, params):
        calls.append(params)
        return {"code": 1, "list": [{"vod_id": int(CONTENT_ID), "vod_name": "Fresh title"}]}
    monkeypatch.setattr(service, "fetch_json", fetch)
    service.cache.put(("summary", CONTENT_ID), 300, {"id": CONTENT_ID, "title": "Old title"})
    assert (await service.cached_summary(CONTENT_ID))["title"] == "Old title"
    assert not calls
    now[0] = 300
    assert (await service.cached_summary(CONTENT_ID))["title"] == "Fresh title"
    assert len(calls) == 1 and calls[0]["ac"] == "detail"
    with pytest.raises(BadRequestError):
        await service.cached_summary("1")


async def test_room_favorites_require_membership_for_reads_and_writes(api_client, factories, auth_headers, monkeypatch):
    owner, member, outsider, room = await setup_room(factories)
    async def unexpected(*args):
        pytest.fail("Unauthorized requests must not fetch metadata")
    monkeypatch.setattr(service, "cached_summary", unexpected)
    base = f"/api/v1/resources/juliang/rooms/{room.id}/favorites"
    for method, path in [(api_client.get, base), (api_client.put, base + "/" + CONTENT_ID), (api_client.delete, base + "/" + CONTENT_ID)]:
        assert (await method(path)).status_code == 401
        assert (await method(path, headers=auth_headers(outsider))).status_code == 403
    assert (await api_client.get(base, headers=auth_headers(member))).json()["items"] == []


async def test_favorites_are_room_shared_persistent_idempotent_and_do_not_change_playback(api_client, factories, auth_headers, monkeypatch, db_session):
    owner, member, outsider, room = await setup_room(factories)
    other = await factories.create_room(owner=outsider)
    await factories.commit()
    calls = []
    async def resolve(content_id):
        calls.append(content_id)
        return detail(content_id)
    monkeypatch.setattr(service, "cached_summary", resolve)
    base = f"/api/v1/resources/juliang/rooms/{room.id}/favorites"
    for user in (member, owner):
        saved = await api_client.put(base + "/" + CONTENT_ID, headers=auth_headers(user))
        assert saved.status_code == 200
        assert saved.json()["item"]["id"] == CONTENT_ID
        assert "private-playback" not in saved.text and "lines" not in saved.json()["item"]
    assert calls == [CONTENT_ID]
    listed = (await api_client.get(base, headers=auth_headers(owner))).json()
    assert listed["ids"] == [CONTENT_ID] and listed["total"] == 1
    assert listed["items"][0]["title"] == "Saved title"
    assert (await api_client.get(f"/api/v1/resources/juliang/rooms/{other.id}/favorites", headers=auth_headers(outsider))).json()["total"] == 0
    settings = await db_session.scalar(select(RoomSettings).where(RoomSettings.room_id == room.id))
    assert settings.selected_room_video_source_type == "external_url"
    assert settings.omofun_source is None and settings.bilibili_source is None
    for _ in range(2):
        assert (await api_client.delete(base + "/" + CONTENT_ID, headers=auth_headers(member))).status_code == 204
    assert (await api_client.get(base, headers=auth_headers(owner))).json()["total"] == 0


async def test_favorites_paginate_with_complete_ids_and_enforce_room_limit(api_client, factories, auth_headers, monkeypatch):
    owner, _, _, room = await setup_room(factories)
    async def resolve(content_id):
        return detail(content_id)
    monkeypatch.setattr(service, "cached_summary", resolve)
    monkeypatch.setattr(favorites, "MAX_FAVORITES", 2)
    base = f"/api/v1/resources/juliang/rooms/{room.id}/favorites"
    headers = auth_headers(owner)
    for content_id in ("1", "2"):
        assert (await api_client.put(base + "/" + content_id, headers=headers)).status_code == 200
    assert (await api_client.put(base + "/1", headers=headers)).status_code == 200
    rejected = await api_client.put(base + "/3", headers=headers)
    assert rejected.status_code == 400 and rejected.json()["error"]["reason"] == "juliang_favorite_limit"
    first = (await api_client.get(base, headers=headers, params={"page_size": 1})).json()
    second = (await api_client.get(base, headers=headers, params={"page_size": 1, "page": 2})).json()
    assert set(first["ids"]) == {"1", "2"} and first["page_count"] == 2
    assert first["items"][0]["id"] != second["items"][0]["id"]


async def test_revoked_member_cannot_finish_an_inflight_save(api_client, factories, auth_headers, monkeypatch, db_session):
    _, member, _, room = await setup_room(factories)
    async def resolve(content_id):
        await db_session.execute(delete(RoomMember).where(RoomMember.room_id == room.id, RoomMember.user_id == member.id))
        await db_session.commit()
        return detail(content_id)
    monkeypatch.setattr(service, "cached_summary", resolve)
    result = await api_client.put(f"/api/v1/resources/juliang/rooms/{room.id}/favorites/{CONTENT_ID}", headers=auth_headers(member))
    assert result.status_code == 403
    assert await db_session.scalar(select(func.count()).select_from(JuliangRoomFavorite)) == 0


async def test_upstream_failure_does_not_save_and_room_deletion_cascades(api_client, factories, auth_headers, monkeypatch, db_session):
    owner, _, _, room = await setup_room(factories)
    async def fail(*args):
        raise BadRequestError("Unavailable", reason="juliang_probe_unavailable")
    monkeypatch.setattr(service, "cached_summary", fail)
    url = f"/api/v1/resources/juliang/rooms/{room.id}/favorites/{CONTENT_ID}"
    assert (await api_client.put(url, headers=auth_headers(owner))).status_code == 400
    assert await db_session.scalar(select(func.count()).select_from(JuliangRoomFavorite)) == 0
    async def resolve(content_id):
        return detail(content_id)
    monkeypatch.setattr(service, "cached_summary", resolve)
    assert (await api_client.put(url, headers=auth_headers(owner))).status_code == 200
    await db_session.execute(delete(Room).where(Room.id == room.id))
    await db_session.commit()
    assert await db_session.scalar(select(func.count()).select_from(JuliangRoomFavorite)) == 0


async def test_batch_removal_checks_membership_is_room_scoped_and_idempotent(api_client, factories, auth_headers, monkeypatch):
    owner, member, outsider, room = await setup_room(factories)
    other = await factories.create_room(owner=outsider)
    await factories.commit()
    async def resolve(content_id):
        return detail(content_id)
    monkeypatch.setattr(service, "cached_summary", resolve)
    base = f"/api/v1/resources/juliang/rooms/{room.id}/favorites"
    other_base = f"/api/v1/resources/juliang/rooms/{other.id}/favorites"
    for content_id in ("1", "2", "3"):
        assert (await api_client.put(base + "/" + content_id, headers=auth_headers(owner))).status_code == 200
    assert (await api_client.put(other_base + "/1", headers=auth_headers(outsider))).status_code == 200
    body = {"content_ids": ["1", "3", "1"]}
    assert (await api_client.post(base + "/remove", json=body)).status_code == 401
    assert (await api_client.post(base + "/remove", json=body, headers=auth_headers(outsider))).status_code == 403
    for _ in range(2):
        assert (await api_client.post(base + "/remove", json=body, headers=auth_headers(member))).status_code == 204
    assert (await api_client.get(base, headers=auth_headers(owner))).json()["ids"] == ["2"]
    assert (await api_client.get(other_base, headers=auth_headers(outsider))).json()["ids"] == ["1"]


async def test_favoriting_current_source_seeds_history_and_room_detail_does_not_leak_other_room_history(api_client, factories, auth_headers, monkeypatch, db_session):
    owner, _, outsider, room = await setup_room(factories)
    history = {"episode_key": "b" * 64, "episode_title": "Season 2 Episode 1", "line_key": "1",
               "line_label": "Line 2", "line_source_id": "line2"}
    settings = await db_session.scalar(select(RoomSettings).where(RoomSettings.room_id == room.id))
    settings.selected_room_video_source_type = "juliang"
    settings.juliang_source = {"juliang": {"content_id": CONTENT_ID, **history}, "source_revision": 1,
                               "external_url": "https://media.example/a.m3u8"}
    await db_session.commit()
    async def resolve(content_id):
        return detail(content_id)
    monkeypatch.setattr(service, "cached_summary", resolve)
    monkeypatch.setattr(service, "cached_detail", resolve)
    headers = auth_headers(owner)
    result = await api_client.put(f"/api/v1/resources/juliang/rooms/{room.id}/favorites/{CONTENT_ID}", headers=headers)
    assert result.status_code == 200 and result.json()["item"]["last_playback"] == history
    url = f"/api/v1/resources/juliang/contents/{CONTENT_ID}"
    result = await api_client.get(url, params={"room_id": room.id}, headers=headers)
    assert result.status_code == 200 and result.json()["last_playback"] == history
    assert (await api_client.get(url, headers=auth_headers(outsider))).json()["last_playback"] is None
    assert (await api_client.get(url, params={"room_id": room.id}, headers=auth_headers(outsider))).status_code == 403


@pytest.mark.parametrize("payload", [{"content_ids": []}, {"content_ids": ["bad"]},
                                    {"content_ids": ["1"] * 1001}, {"content_ids": ["1"], "room_id": 2}])
async def test_batch_removal_validates_payload(api_client, factories, auth_headers, payload):
    owner, _, _, room = await setup_room(factories)
    response = await api_client.post(f"/api/v1/resources/juliang/rooms/{room.id}/favorites/remove",
                                    json=payload, headers=auth_headers(owner))
    assert response.status_code == 422


def test_favorite_migration_preserves_existing_rooms_and_members(tmp_path):
    database = tmp_path / "favorites.db"
    env = {**os.environ, "ALEMBIC_DATABASE_URL": f"sqlite:///{database.as_posix()}"}
    root = Path(__file__).resolve().parents[2]
    def migrate(*args):
        result = subprocess.run([sys.executable, "-m", "alembic", *args], cwd=root, env=env,
                                capture_output=True, text=True, timeout=60)
        assert result.returncode == 0, result.stderr
    migrate("upgrade", "8d291f60cb42")
    with sqlite3.connect(database) as db:
        for index in (1, 2):
            db.execute("INSERT INTO users (id,email,username,hashed_password,auto_accept) VALUES (?,?,?,?,0)",
                       (index, f"u{index}@example.invalid", f"u{index}", "unused"))
        db.execute("INSERT INTO rooms (id,name,owner_id) VALUES (1,'Existing room',1)")
        db.execute("INSERT INTO room_members (room_id,user_id,role) VALUES (1,1,'owner'),(1,2,'member')")
    migrate("upgrade", "head")
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT name FROM rooms").fetchall() == [("Existing room",)]
        assert db.execute("SELECT user_id,role FROM room_members ORDER BY user_id").fetchall() == [(1, "owner"), (2, "member")]
        db.execute("INSERT INTO room_juliang_favorites (room_id,content_id,summary) VALUES (1,?,?)", (CONTENT_ID, '{"title":"Saved"}'))
    migrate("downgrade", "8d291f60cb42")
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT COUNT(*) FROM room_members").fetchone() == (2,)
        assert not db.execute("SELECT name FROM sqlite_master WHERE name='room_juliang_favorites'").fetchall()
