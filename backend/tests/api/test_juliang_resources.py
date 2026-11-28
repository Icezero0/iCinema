import asyncio

import pytest

from app.core.exceptions import BadRequestError
from app.modules.juliang import service
from app.modules.juliang.cache import MetadataCache
from app.modules.site.constants import SiteRole

BASE = "/api/v1/resources/juliang"
CONTENT_ID = "629702767971139589"


@pytest.fixture(autouse=True)
def isolated_cache(monkeypatch):
    monkeypatch.setattr(service, "cache", MetadataCache())


def row():
    return {"vod_id": int(CONTENT_ID), "vod_name": "Test", "type_name": "Movies",
            "vod_director": "<b>Director</b>", "vod_actor": "Cast", "vod_content": "Description",
            "vod_play_from": "jlm3u8$$$jlplayer", "vod_play_url": (
                "Season 1 Episode 1$https://jimaoys92.com/public/playback/test/smart.m3u8$$$"
                "Season 1 Episode 1$https://jimaoys93.com/s/" + "a" * 32)}


async def test_resources_require_login_before_any_upstream_request(api_client, monkeypatch):
    monkeypatch.setattr(service, "fetch_json", lambda *args: pytest.fail("Anonymous upstream request"))
    for path in ["/categories", "/search", f"/contents/{CONTENT_ID}", f"/contents/{CONTENT_ID}/playback?episode_key={'a' * 64}"]:
        assert (await api_client.get(BASE + path)).status_code == 401


async def test_category_bootstrap_returns_only_taxonomy_with_parent_relationships_and_is_cached(api_client, factories, auth_headers, monkeypatch):
    calls = []
    def fetch(endpoint, params):
        calls.append(params)
        return {"code": 1, "class": [
            {"type_id": 3, "type_pid": 0, "type_name": "Anime"},
            {"type_id": 302, "type_pid": 3, "type_name": "Japanese anime"},
        ], "list": [row()]}
    monkeypatch.setattr(service, "fetch_json", fetch)
    user = await factories.create_user(site_role=SiteRole.USER)
    await factories.commit()
    for _ in range(2):
        result = await api_client.get(BASE + "/categories", headers=auth_headers(user))
        assert result.status_code == 200
        assert result.headers["cache-control"] == "no-store"
        assert result.json() == {"categories": [
            {"id": "3", "parent_id": "0", "name": "Anime"},
            {"id": "302", "parent_id": "3", "name": "Japanese anime"},
        ]}
    assert calls == [{"ac": "list", "pg": 1, "pagesize": 1}]


async def test_normal_user_can_search_select_and_refresh_lines_with_shared_cache(api_client, factories, auth_headers, monkeypatch):
    calls, shares = [], []
    def fetch(endpoint, params):
        calls.append(params)
        return {"code": 1, "page": 1, "pagecount": 1, "total": 1,
                "class": [{"type_id": 9, "type_name": "Movies"}], "list": [row()]}
    def share(url):
        shares.append(url)
        return '<script id="share-boot" type="application/json">{"contentId":"' + CONTENT_ID + (
            '","sources":[{"id":"line1","label":"Line ' + str(len(shares)) +
            '","url":"https://jimaoys83.com/public/playback/test/lines/line1.m3u8"}]}</script>')
    monkeypatch.setattr(service, "fetch_json", fetch)
    monkeypatch.setattr(service, "fetch_share_page", share)
    user = await factories.create_user(site_role=SiteRole.USER)
    await factories.commit()
    headers = auth_headers(user)
    for _ in range(2):
        result = await api_client.get(BASE + "/search", headers=headers, params={"category": 9})
        assert result.status_code == 200 and result.headers["cache-control"] == "no-store"
        assert result.json()["items"][0]["id"] == CONTENT_ID
    assert calls == [{"ac": "list", "pg": 1, "pagesize": 20, "t": 9}]
    detail = (await api_client.get(f"{BASE}/contents/{CONTENT_ID}", headers=headers)).json()
    assert detail["director"] == "Director"
    assert detail["lines"][0]["episodes"][0]["label"] == "Season 1 Episode 1"
    key = detail["lines"][0]["episodes"][0]["key"]
    url = f"{BASE}/contents/{CONTENT_ID}/playback"
    for _ in range(2):
        result = await api_client.get(url, headers=headers, params={"episode_key": key})
        assert result.status_code == 200 and result.json()["lines"][0]["name"] == "Line 1"
    assert len(shares) == 1 and len(calls) == 2  # Detail is reused across episode requests.
    result = await api_client.get(url, headers=headers, params={"episode_key": key, "refresh": True})
    assert result.json()["lines"][0]["name"] == "Line 2"
    assert len(shares) == 2 and len(calls) == 3


@pytest.mark.parametrize("path", ["/search?category=-1", "/search?hours=1000", "/search?page=0",
                                  "/contents/1.5", f"/contents/{CONTENT_ID}/playback?episode_key=bad"])
async def test_resources_validate_parameters_before_upstream(api_client, factories, auth_headers, monkeypatch, path):
    monkeypatch.setattr(service, "fetch_json", lambda *args: pytest.fail("Invalid upstream request"))
    user = await factories.create_user()
    await factories.commit()
    assert (await api_client.get(BASE + path, headers=auth_headers(user))).status_code == 422


async def test_cache_expires_copies_values_and_does_not_cache_failures():
    now = [0]
    cache = MetadataCache(clock=lambda: now[0])
    calls = []
    async def load():
        calls.append(1)
        return {"items": [len(calls)]}
    first = await cache.get("one", 10, load)
    first["items"].append(999)
    assert await cache.get("one", 10, load) == {"items": [1]}
    now[0] = 10
    assert await cache.get("one", 10, load) == {"items": [2]}
    async def fail():
        raise OSError("offline")
    with pytest.raises(OSError):
        await cache.get("error", 10, fail)
    assert await cache.get("error", 10, load) == {"items": [3]}


async def test_cache_shares_inflight_requests_and_survives_one_cancelled_caller():
    cache = MetadataCache()
    started, finish = asyncio.Event(), asyncio.Event()
    calls = []
    async def load():
        calls.append(1)
        started.set()
        await finish.wait()
        return {"lines": [1]}
    one = asyncio.create_task(cache.get("one", 60, load))
    await started.wait()
    two = asyncio.create_task(cache.get("one", 60, load))
    await asyncio.sleep(0)
    one.cancel()
    with pytest.raises(asyncio.CancelledError):
        await one
    finish.set()
    assert await two == {"lines": [1]}
    assert calls == [1]


async def test_cache_limits_memory_lru_and_pending_work():
    cache = MetadataCache(max_entries=2, max_bytes=40, max_pending=1)
    async def load():
        return {"value": 1}
    for key in ["one", "two", "one", "three"]:
        await cache.get(key, 60, load)
    assert list(cache.entries) == ["one", "three"] and cache.size <= 40
    started, finish = asyncio.Event(), asyncio.Event()
    async def slow():
        started.set()
        await finish.wait()
        return {}
    task = asyncio.create_task(cache.get("slow", 60, slow))
    await started.wait()
    with pytest.raises(BadRequestError) as error:
        await cache.get("other", 60, load)
    assert error.value.reason == "juliang_busy"
    finish.set()
    await task
