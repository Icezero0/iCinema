from datetime import datetime, timezone
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.modules.site.constants import SiteRole
from app.modules.statistics.activity import ActivityCollector
from app.core.database import AsyncSessionLocal


def payload(session_id, sequence=1, **changes):
    return {"session_id": str(session_id), "sequence": sequence, "visible": True,
            "activity_age_seconds": 0, "client_type": "web", "platform": "windows", **changes}


async def test_anonymous_cannot_record_activity(api_client):
    assert (await api_client.post("/api/v1/statistics/pulse", json=payload(uuid4()))).status_code == 401


async def test_normal_users_can_record_only_their_own_state_and_admins_can_read_the_result(
    api_client, app, factories, auth_headers,
):
    admin = await factories.create_user(site_role=SiteRole.ADMIN)
    member = await factories.create_user()
    room = await factories.create_room(owner=member)
    await factories.commit()
    clock = [datetime.now(timezone.utc).replace(second=0, microsecond=0).timestamp()]
    collector = app.state.statistics_collector = ActivityCollector(AsyncSessionLocal, clock=lambda: clock[0])
    app.state.realtime_manager.connections["active"] = SimpleNamespace(user_id=member.id, active_room_id=room.id)
    session_id = uuid4()
    for sequence in (1, 2):
        response = await api_client.post("/api/v1/statistics/pulse", headers=auth_headers(member),
            json=payload(session_id, sequence, room_id=room.id, playing=True))
        assert response.status_code == 200
        assert response.json()["accepted"]
        clock[0] += 30
    assert await collector.flush()
    response = await api_client.get(f"/api/v1/admin/statistics/users/{member.id}", headers=auth_headers(admin))
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    data = response.json()
    assert data["playing_seconds"] == data["active_seconds"] == data["room_seconds"] == 30
    assert data["active_days"] == 1
    assert data["user"]["online"]
    assert data["clients"] == [{"client_type": "web", "platform": "windows", "app_version": None, "sessions": 1}]
    assert all("session_id" not in item for item in data["clients"])
    response = await api_client.get("/api/v1/admin/statistics/overview", headers=auth_headers(admin))
    assert response.json()["users_online"] == 1
    assert response.json()["users_active_24h"] == 1
    assert (await api_client.get(f"/api/v1/admin/statistics/users/{member.id}", headers=auth_headers(member))).status_code == 403
    assert (await api_client.get(f"/api/v1/admin/statistics/users/{member.id}")).status_code == 401
    assert (await api_client.get("/api/v1/admin/statistics/users/999999", headers=auth_headers(admin))).status_code == 404


async def test_room_claim_without_an_actual_room_connection_does_not_count_as_watching(api_client, app, factories, auth_headers):
    user = await factories.create_user()
    await factories.commit()
    clock = [datetime.now(timezone.utc).replace(second=0, microsecond=0).timestamp()]
    collector = app.state.statistics_collector = ActivityCollector(AsyncSessionLocal, clock=lambda: clock[0])
    session_id = uuid4()
    for sequence in (1, 2):
        await api_client.post("/api/v1/statistics/pulse", headers=auth_headers(user), json=payload(session_id, sequence, room_id=1, playing=True))
        clock[0] += 30
    assert not any(masks[2] or masks[3] for masks in collector.pending_minutes.values())


@pytest.mark.parametrize("extra", [{"user_id": 42}, {"ip": "8.8.8.8"}, {"url": "https://example.com/video"},
                                   {"client_type": "bot"}, {"activity_age_seconds": -1}, {"app_version": "x" * 33}])
async def test_activity_payload_rejects_identity_overrides_and_unneeded_data(api_client, factories, auth_headers, extra):
    user = await factories.create_user()
    await factories.commit()
    response = await api_client.post("/api/v1/statistics/pulse", headers=auth_headers(user), json=payload(uuid4(), **extra))
    assert response.status_code == 422


async def test_collection_can_be_disabled_without_disrupting_authenticated_business_requests(api_client, app, factories, auth_headers):
    user = await factories.create_user()
    await factories.commit()
    app.state.statistics_collector.enabled = False
    response = await api_client.post("/api/v1/statistics/pulse", headers=auth_headers(user), json=payload(uuid4()))
    assert response.json() == {"enabled": False, "accepted": False, "reset_session": False}
    assert not app.state.statistics_collector.sessions
    assert (await api_client.get("/api/v1/users/me", headers=auth_headers(user))).status_code == 200
