import json

import pytest

from app.modules.juliang import service
from app.modules.juliang.cache import MetadataCache
from app.modules.site.constants import SiteRole

BASE = "/api/v1/resources/juliang"
CONTENT_ID = 629685463917133829


@pytest.fixture(autouse=True)
def isolated_cache(monkeypatch):
    monkeypatch.setattr(service, "cache", MetadataCache())


def content(**changes):
    return {"vod_id": CONTENT_ID, "vod_name": "测试作品", "type_name": "综艺",
            "vod_year": "2026", "vod_area": "中国大陆", "vod_content": "<p>简介</p>", **changes}


async def member_headers(factories, auth_headers):
    user = await factories.create_user(site_role=SiteRole.USER)
    await factories.commit()
    return auth_headers(user)


async def test_removed_probe_routes_are_not_registered(api_client, factories, auth_headers, monkeypatch):
    def forbidden_fetch(*args):
        pytest.fail("Unauthorized requests must not contact the upstream")
    monkeypatch.setattr(service, "fetch_json", forbidden_fetch)
    base = "/api/v1/admin/probes/juliang"
    paths = ("/search", f"/contents/{CONTENT_ID}", f"/contents/{CONTENT_ID}/playback?episode_key={'a' * 64}")
    for path in paths:
        assert (await api_client.get(base + path)).status_code == 404
    headers = await member_headers(factories, auth_headers)
    for path in paths:
        assert (await api_client.get(base + path, headers=headers)).status_code == 404


async def test_adapter_search_forwards_only_supported_filters_and_preserves_id(api_client, factories, auth_headers, monkeypatch):
    calls = []
    def fetch(endpoint, params):
        calls.append((endpoint, params))
        return {"code": 1, "page": 2, "pagecount": 3, "total": 41,
                "class": [{"type_id": 4, "type_pid": 0, "type_name": "综艺"}], "list": [content()]}
    monkeypatch.setattr(service, "fetch_json", fetch)
    headers = await member_headers(factories, auth_headers)
    response = await api_client.get(BASE + "/search", headers=headers,
        params={"q": " 周游记 ", "category": 4, "hours": 24, "page": 2, "url": "http://127.0.0.1/private"})
    assert response.status_code == 200
    data = response.json()
    assert data["items"][0]["id"] == str(CONTENT_ID)
    assert data["categories"] == [{"id": "4", "parent_id": "0", "name": "综艺"}]
    assert data["page"] == 2 and data["total"] == 41
    assert calls == [(service.ENDPOINT, {"ac": "list", "pg": 2, "pagesize": 20,
                                       "wd": "周游记", "t": 4, "h": 24})]


async def test_adapter_detail_keeps_seasons_and_signed_hls_but_excludes_player_pages(api_client, factories, auth_headers, monkeypatch):
    signed = "https://media.example.test/a.m3u8?sign=a%2Fb&expires=123"
    row = content(vod_play_from="jlm3u8$$$another_hls$$$jlplayer", vod_play_url=(
        f"第 1 季 第 1 集${signed}#第 2 季 第 1 集$https://media.example.test/b.m3u8$$$"
        "播放$https://second.example.test/movie.M3U8$$$播放$https://player.example.test/s/opaque"))
    calls = []
    def fetch(endpoint, params):
        calls.append((endpoint, params))
        return {"code": 1, "list": [row]}
    monkeypatch.setattr(service, "fetch_json", fetch)
    response = await api_client.get(f"{BASE}/contents/{CONTENT_ID}", headers=await member_headers(factories, auth_headers))
    assert response.status_code == 200
    data = response.json()
    assert data["id"] == str(CONTENT_ID) and data["description"] == "简介"
    assert [line["name"] for line in data["lines"]] == ["jlm3u8", "another_hls"]
    assert [episode["label"] for episode in data["lines"][0]["episodes"]] == ["第 1 季 第 1 集", "第 2 季 第 1 集"]
    assert data["lines"][0]["episodes"][0]["url"] == signed
    assert data["ignored_groups"] == ["jlplayer"]
    assert calls == [(service.ENDPOINT, {"ac": "detail", "ids": str(CONTENT_ID), "plot": 0})]


@pytest.mark.parametrize("url", ["javascript:alert(1)", "http://127.0.0.1/a.m3u8", "https://intranet.local/a.m3u8",
                                 "https://player.example.test/s/page", "https://media.example.test/a.m3u8.html"])
def test_adapter_does_not_return_non_hls_or_private_addresses(url):
    result = service.parse_detail(content(vod_play_from="test", vod_play_url="播放$" + url))
    assert not result["lines"]


@pytest.mark.parametrize("content_id", ["0", "1.1", "not-an-id", "123456789012345678901"])
async def test_adapter_rejects_invalid_ids_before_upstream(api_client, factories, auth_headers, monkeypatch, content_id):
    def fetch(*args):
        pytest.fail("Invalid IDs must not contact the upstream")
    monkeypatch.setattr(service, "fetch_json", fetch)
    response = await api_client.get(f"{BASE}/contents/{content_id}", headers=await member_headers(factories, auth_headers))
    assert response.status_code == 422


async def test_adapter_rejects_mismatched_detail(api_client, factories, auth_headers, monkeypatch):
    monkeypatch.setattr(service, "fetch_json", lambda *args: {"code": 1, "list": [content(vod_id=CONTENT_ID + 1)]})
    response = await api_client.get(f"{BASE}/contents/{CONTENT_ID}", headers=await member_headers(factories, auth_headers))
    assert response.status_code == 400
    assert response.json()["error"]["reason"] == "juliang_probe_payload"


async def test_adapter_upstream_failure_is_reported_without_leaking_details(api_client, factories, auth_headers, monkeypatch):
    def fetch(*args):
        raise OSError("sensitive transport details")
    monkeypatch.setattr(service, "fetch_json", fetch)
    response = await api_client.get(BASE + "/search", headers=await member_headers(factories, auth_headers))
    assert response.status_code == 400
    assert response.json()["error"]["reason"] == "juliang_probe_unavailable"
    assert "sensitive transport details" not in response.text


def expanded_content():
    return content(vod_play_from="jlm3u8$$$jlplayer", vod_play_url=(
        "第 1 季 第 1 集$https://jimaoys92.com/public/playback/opaque/smart.m3u8#"
        "第 2 季 第 1 集$https://jimaoys92.com/public/playback/other/smart.m3u8$$$"
        "第 1 季 第 1 集$https://jimaoys93.com/s/" + "a" * 32 + "#"
        "第 2 季 第 1 集$https://jimaoys94.com/s/" + "b" * 32))


def share_html(content_id=CONTENT_ID):
    boot = {"contentId": str(content_id), "sources": [
        {"id": "smart", "label": "智能线路", "url": "https://jimaoys92.com/public/playback/opaque/smart.m3u8", "targetKind": "HLS_MANIFEST"},
        {"id": "line1", "label": "线路1", "url": "https://jimaoys83.com/public/playback/opaque/lines/line1.m3u8?sign=a%2Fb", "targetKind": "HLS_MANIFEST"},
        {"id": "invalid", "label": "不应返回", "url": "http://127.0.0.1/private.m3u8", "targetKind": "HLS_MANIFEST"},
    ]}
    return '<script id="share-boot" type="application/json">' + json.dumps(boot) + '</script><script>throw new Error("must not execute")</script>'


async def test_adapter_expands_only_matching_episode_to_public_page_lines(api_client, factories, auth_headers, monkeypatch):
    monkeypatch.setattr(service, "fetch_json", lambda *args: {"code": 1, "list": [expanded_content()]})
    visited = []
    def fetch(url):
        visited.append(url)
        return share_html()
    monkeypatch.setattr(service, "fetch_share_page", fetch)
    headers = await member_headers(factories, auth_headers)
    detail = (await api_client.get(f"{BASE}/contents/{CONTENT_ID}", headers=headers)).json()
    episodes = detail["lines"][0]["episodes"]
    assert all(episode["can_expand"] for episode in episodes)
    assert episodes[0]["key"] != episodes[1]["key"]
    assert "_share_url" not in episodes[0]
    response = await api_client.get(f"{BASE}/contents/{CONTENT_ID}/playback", headers=headers,
                                    params={"episode_key": episodes[1]["key"]})
    assert response.status_code == 200
    assert visited == ["https://jimaoys94.com/s/" + "b" * 32]
    assert [line["name"] for line in response.json()["lines"]] == ["智能线路", "线路1"]
    assert response.json()["lines"][1]["url"].endswith("?sign=a%2Fb")
    assert not response.json()["lines"][1]["smart"]
    # A forged or stale selection cannot choose a URL to fetch.
    stale = await api_client.get(f"{BASE}/contents/{CONTENT_ID}/playback", headers=headers,
                                 params={"episode_key": "0" * 64})
    assert stale.status_code == 400
    assert len(visited) == 1


@pytest.mark.parametrize("url", ["https://example.test/s/" + "a" * 32,
                                 "https://jimaoys93.com.evil.test/s/" + "a" * 32,
                                 "http://jimaoys93.com/s/" + "a" * 32,
                                 "https://jimaoys93.com:8443/s/" + "a" * 32,
                                 "https://jimaoys93.com/arbitrary-path"])
def test_adapter_share_page_allowlist(url):
    assert not service.share_url(url)


def test_adapter_rejects_share_page_with_another_content_identity():
    with pytest.raises(service.BadRequestError):
        service.parse_share_sources(share_html(CONTENT_ID + 1), str(CONTENT_ID))


def test_adapter_ambiguous_share_labels_do_not_map_to_arbitrary_episodes():
    row = content(vod_play_from="jlm3u8$$$jlplayer", vod_play_url=(
        "播放$https://media.example.test/a.m3u8$$$播放$https://jimaoys93.com/s/" + "a" * 32 +
        "#播放$https://jimaoys94.com/s/" + "b" * 32))
    assert not service.parse_detail(row)["lines"][0]["episodes"][0]["can_expand"]
