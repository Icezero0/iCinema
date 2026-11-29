from datetime import datetime, timedelta, timezone

import pytest

from app.modules.rooms.constants import RoomRole
from app.modules.site.constants import SiteRole


BASE = "/api/v1/admin/statistics"


@pytest.mark.parametrize("path", ["/overview", "/users"])
async def test_anonymous_cannot_read_statistics(api_client, path):
    assert (await api_client.get(BASE + path)).status_code == 401


@pytest.mark.parametrize("path", ["/overview", "/users"])
async def test_room_owners_do_not_have_website_statistics_permission(api_client, factories, auth_headers, path):
    owner = await factories.create_user()
    await factories.create_room(owner=owner)
    await factories.commit()
    response = await api_client.get(BASE + path, headers=auth_headers(owner))
    assert response.status_code == 403


async def test_statistics_permission_is_returned_only_to_website_admins(api_client, factories, auth_headers):
    admin = await factories.create_user(site_role=SiteRole.ADMIN)
    user = await factories.create_user()
    await factories.commit()
    for account, expected in [(admin, True), (user, False)]:
        response = await api_client.get("/api/v1/users/me", headers=auth_headers(account))
        assert ("view_statistics" in response.json()["site_permissions"]) is expected


async def test_revoking_the_website_role_takes_effect_without_reissuing_the_token(api_client, factories, auth_headers):
    admin = await factories.create_user(site_role=SiteRole.ADMIN)
    await factories.commit()
    headers = auth_headers(admin)
    assert (await api_client.get(BASE + "/overview", headers=headers)).status_code == 200
    admin.site_role = SiteRole.USER
    await factories.commit()
    assert (await api_client.get(BASE + "/overview", headers=headers)).status_code == 403


async def test_empty_room_counts_and_an_unset_username_are_preserved(api_client, factories, auth_headers):
    admin = await factories.create_user(site_role=SiteRole.ADMIN)
    admin.username = None
    await factories.commit()
    headers = auth_headers(admin)
    overview = (await api_client.get(BASE + "/overview", headers=headers)).json()
    assert overview["users_total"] == 1
    assert overview["rooms_total"] == 0
    assert overview["room_memberships_total"] == 0
    listing = (await api_client.get(BASE + "/users", headers=headers)).json()
    assert listing["items"][0]["username"] is None
    assert listing["items"][0]["owned_room_count"] == 0
    assert listing["items"][0]["joined_room_count"] == 0


async def test_counts_do_not_multiply_owned_rooms_and_memberships_and_keep_users_without_rooms(
    api_client, factories, auth_headers,
):
    admin = await factories.create_user(site_role=SiteRole.ADMIN)
    member = await factories.create_user()
    empty = await factories.create_user()
    now = datetime.now(timezone.utc)
    admin.created_at = now - timedelta(days=2)
    member.created_at = now - timedelta(hours=1)
    empty.created_at = now + timedelta(days=1)
    first = await factories.create_room(owner=admin, with_owner_member=False)
    second = await factories.create_room(owner=admin)
    third = await factories.create_room(owner=member)
    await factories.add_member(room=first, user=member)
    await factories.add_member(room=second, user=member, role=RoomRole.MANAGER)
    await factories.add_member(room=third, user=admin)
    await factories.commit()
    headers = auth_headers(admin)

    response = await api_client.get(BASE + "/overview", headers=headers)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    data = response.json()
    assert {key: data[key] for key in ("users_total", "users_new_24h", "rooms_total", "room_memberships_total")} == {
        "users_total": 3, "users_new_24h": 1, "rooms_total": 3, "room_memberships_total": 3,
    }
    response = await api_client.get(BASE + "/users", headers=headers, params={"sort": "owned_rooms"})
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    rows = response.json()["items"]
    assert [item["id"] for item in rows] == [admin.id, member.id, empty.id]
    assert [(item["owned_room_count"], item["joined_room_count"]) for item in rows] == [(2, 1), (1, 2), (0, 0)]
    for item in rows:
        assert set(item) == {"id", "username", "site_role", "created_at", "owned_room_count", "joined_room_count",
                             "online", "last_seen_at", "active_seconds_30d", "playing_seconds_30d"}
        assert datetime.fromisoformat(item["created_at"].replace("Z", "+00:00")).tzinfo is not None

    response = await api_client.get(BASE + "/users", headers=headers,
                                    params={"sort": "joined_rooms", "page_size": 1, "page": 2})
    data = response.json()
    assert (data["total"], data["total_pages"], data["page"]) == (3, 3, 2)
    assert data["items"][0]["id"] == admin.id


async def test_search_uses_literal_text_safe_numeric_ids_role_filters_and_stable_pagination(
    api_client, factories, auth_headers,
):
    admin = await factories.create_user(site_role=SiteRole.ADMIN, username="Administrator")
    one = await factories.create_user(username="Special_100%")
    await factories.create_user(username="SpecialX100ABC")
    await factories.commit()
    headers = auth_headers(admin)
    response = await api_client.get(BASE + "/users", headers=headers, params={"q": "_100%"})
    assert [item["id"] for item in response.json()["items"]] == [one.id]
    response = await api_client.get(BASE + "/users", headers=headers, params={"q": str(one.id), "role": "user"})
    assert [item["id"] for item in response.json()["items"]] == [one.id]
    response = await api_client.get(BASE + "/users", headers=headers, params={"role": "admin"})
    assert [item["id"] for item in response.json()["items"]] == [admin.id]
    for query in ["9" * 120, "²", "missing"]:
        response = await api_client.get(BASE + "/users", headers=headers, params={"q": query})
        assert response.status_code == 200
        assert response.json()["items"] == []
        assert response.json()["total_pages"] == 0
    pages = [await api_client.get(BASE + "/users", headers=headers,
                                 params={"sort": "newest", "page_size": 1, "page": page}) for page in (1, 2, 3)]
    ids = [response.json()["items"][0]["id"] for response in pages]
    assert len(set(ids)) == 3


@pytest.mark.parametrize("params", [
    {"page": 0}, {"page_size": 101}, {"sort": "DROP TABLE users"}, {"role": "owner"}, {"q": "a" * 121},
])
async def test_query_limits_are_validated(api_client, factories, auth_headers, params):
    admin = await factories.create_user(site_role=SiteRole.ADMIN)
    await factories.commit()
    response = await api_client.get(BASE + "/users", headers=auth_headers(admin), params=params)
    assert response.status_code == 422
