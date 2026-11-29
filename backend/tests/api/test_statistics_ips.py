from datetime import datetime, timedelta, timezone
from uuid import uuid4

import httpx
from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

from app.core.database import AsyncSessionLocal
from app.modules.site.constants import SiteRole
from app.modules.statistics.activity import ActivityCollector
from app.modules.statistics.models import StatisticsUserIP


def payload(session_id, sequence=1):
    return {"session_id": str(session_id), "sequence": sequence, "visible": True,
            "activity_age_seconds": 0, "client_type": "web", "platform": "windows"}


async def test_only_admins_can_read_recent_paginated_ip_history(api_client, factories, auth_headers, db_session):
    admin = await factories.create_user(site_role=SiteRole.ADMIN)
    user = await factories.create_user()
    other = await factories.create_user()
    now = datetime.now(timezone.utc)
    for index in range(21):
        db_session.add(StatisticsUserIP(user_id=user.id, ip=f"192.0.2.{index + 1}",
            first_seen_at=now - timedelta(days=40), last_seen_at=now - timedelta(seconds=index)))
    db_session.add(StatisticsUserIP(user_id=user.id, ip="192.0.2.250",
        first_seen_at=now - timedelta(days=32), last_seen_at=now - timedelta(days=31)))
    db_session.add(StatisticsUserIP(user_id=other.id, ip="203.0.113.1", first_seen_at=now, last_seen_at=now))
    await factories.commit()
    url = f"/api/v1/admin/statistics/users/{user.id}/ips"
    assert (await api_client.get(url)).status_code == 401
    assert (await api_client.get(url, headers=auth_headers(user))).status_code == 403
    headers = auth_headers(admin)
    response = await api_client.get(url, headers=headers)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    first = response.json()
    assert first["total"] == 21
    assert first["total_pages"] == 3
    assert [item["ip"] for item in first["items"]] == [f"192.0.2.{index}" for index in range(1, 11)]
    assert first["items"][0]["first_seen_at"].endswith("Z")
    second = (await api_client.get(url, headers=headers, params={"page": 2})).json()
    assert [item["ip"] for item in second["items"]] == [f"192.0.2.{index}" for index in range(11, 21)]
    assert not (await api_client.get(url, headers=headers, params={"page": 4})).json()["items"]
    assert (await api_client.get(url, headers=headers, params={"page_size": 101})).status_code == 422
    assert (await api_client.get("/api/v1/admin/statistics/users/999999/ips", headers=headers)).status_code == 404
    assert (await api_client.get("/api/v1/admin/statistics/users/99999999999999999999/ips", headers=headers)).status_code == 422
    listing = (await api_client.get("/api/v1/admin/statistics/users", headers=headers)).json()
    assert all("ips" not in item and "ip" not in item for item in listing["items"])


async def test_ip_is_observed_from_trusted_request_peer_and_cannot_be_supplied_by_frontend(app, factories, auth_headers):
    user = await factories.create_user()
    await factories.commit()
    clock = [datetime.now(timezone.utc).timestamp()]
    collector = app.state.statistics_collector = ActivityCollector(AsyncSessionLocal, clock=lambda: clock[0])
    headers = {**auth_headers(user), "X-Forwarded-For": "203.0.113.9, 203.0.113.6", "X-Real-IP": "203.0.113.8"}
    session_id = uuid4()
    wrapped = ProxyHeadersMiddleware(app, trusted_hosts="127.0.0.1")
    transport = httpx.ASGITransport(app=wrapped, client=("198.51.100.7", 54321))
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        response = await client.post("/api/v1/statistics/pulse", headers=headers, json=payload(session_id))
        assert response.json()["accepted"]
        assert (user.id, "198.51.100.7") in collector.pending_ips
        assert not any(key[1].startswith("203.") for key in collector.pending_ips)
        response = await client.post("/api/v1/statistics/pulse", headers=headers,
                                    json={**payload(session_id, 2), "ip": "192.0.2.1"})
        assert response.status_code == 422
    clock[0] += 30
    transport = httpx.ASGITransport(app=wrapped, client=("127.0.0.1", 54321))
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        response = await client.post("/api/v1/statistics/pulse", headers=headers, json=payload(session_id, 2))
        assert response.json()["accepted"]
    assert (user.id, "203.0.113.6") in collector.pending_ips
    assert (user.id, "203.0.113.9") not in collector.pending_ips
    assert await collector.flush()
