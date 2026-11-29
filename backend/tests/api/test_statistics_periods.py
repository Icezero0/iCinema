from datetime import date, datetime, timezone

import pytest

from app.modules.site.constants import SiteRole
from app.modules.statistics import service
from app.modules.statistics.models import StatisticsMinute, StatisticsUserDaily
from app.modules.statistics.schemas import StatisticsPeriod


NOW = datetime(2026, 1, 5, 15, 30, tzinfo=timezone.utc)


class FixedDateTime(datetime):
    @classmethod
    def now(cls, tz=None):
        return NOW if tz else NOW.replace(tzinfo=None)


@pytest.fixture
def fixed_now(monkeypatch):
    monkeypatch.setattr(service, "datetime", FixedDateTime)


@pytest.mark.parametrize(("period", "anchor", "start", "end"), [
    ("year", "2025-12-31", "2025-01-01", "2026-01-01"),
    ("month", "2024-02-29", "2024-02-01", "2024-03-01"),
    ("week", "2026-01-01", "2025-12-29", "2026-01-05"),
    ("day", "2026-01-05", "2026-01-05", "2026-01-06"),
])
def test_period_bounds_cover_whole_utc_calendar_units(period, anchor, start, end):
    actual_start, actual_end = service.usage_period_bounds(StatisticsPeriod(period), date.fromisoformat(anchor))
    assert actual_start.isoformat() == start + "T00:00:00+00:00"
    assert actual_end.isoformat() == end + "T00:00:00+00:00"


async def test_year_month_week_and_day_use_retained_summaries_and_hour_masks(
    api_client, factories, auth_headers, db_session, fixed_now,
):
    admin = await factories.create_user(site_role=SiteRole.ADMIN)
    user = await factories.create_user()
    other = await factories.create_user()
    for day, active, playing in [(date(2025, 11, 1), 60, 20), (date(2025, 12, 31), 120, 60),
                                 (date(2026, 1, 1), 180, 90), (date(2026, 1, 5), 90, 45)]:
        db_session.add(StatisticsUserDaily(user_id=user.id, day=day, online_seconds=active + 30,
            active_seconds=active, room_seconds=playing + 10, playing_seconds=playing))
    db_session.add(StatisticsUserDaily(user_id=other.id, day=date(2026, 1, 1), online_seconds=9000,
        active_seconds=9000, room_seconds=9000, playing_seconds=9000))
    for stamp, seconds, playing in [("2026-01-04T23:59:00+00:00", 60, 0),
                                    ("2026-01-05T00:59:00+00:00", 30, 20),
                                    ("2026-01-05T01:00:00+00:00", 60, 25)]:
        minute = int(datetime.fromisoformat(stamp).timestamp() // 60)
        db_session.add(StatisticsMinute(user_id=user.id, minute=minute, online_mask=(1 << seconds) - 1,
            active_mask=(1 << seconds) - 1, room_mask=(1 << playing) - 1, playing_mask=(1 << playing) - 1))
        db_session.add(StatisticsMinute(user_id=other.id, minute=minute, online_mask=(1 << 60) - 1,
            active_mask=(1 << 60) - 1, room_mask=0, playing_mask=0))
    await factories.commit()
    url = f"/api/v1/admin/statistics/users/{user.id}"
    headers = auth_headers(admin)

    year = (await api_client.get(url, headers=headers, params={"period": "year", "anchor": "2025-12-31"})).json()
    assert year["active_seconds"] == 180
    assert len(year["points"]) == 12
    assert [item["active_seconds"] for item in year["points"]][-2:] == [60, 120]
    assert sum(item["active_seconds"] for item in year["points"]) == year["active_seconds"]
    # The nested user field always retains its original 30-day contract.
    assert year["user"]["active_seconds_30d"] == 390

    month = (await api_client.get(url, headers=headers, params={"period": "month", "anchor": "2026-01-05"})).json()
    assert month["active_seconds"] == 270
    assert month["active_days"] == 2
    assert len(month["points"]) == 31
    assert month["points"][1]["active_seconds"] == 0
    assert month["points"][4]["available"]
    assert not month["points"][5]["available"]

    week = (await api_client.get(url, headers=headers, params={"period": "week", "anchor": "2026-01-01"})).json()
    assert week["range_start"].startswith("2025-12-29")
    assert week["range_end"].startswith("2026-01-05")
    assert week["active_seconds"] == 300
    assert len(week["points"]) == 7

    day_response = await api_client.get(url, headers=headers, params={"period": "day", "anchor": "2026-01-05"})
    assert day_response.headers["cache-control"] == "private, no-store"
    day = day_response.json()
    assert len(day["points"]) == 24
    assert [item["active_seconds"] for item in day["points"]][:3] == [30, 60, 0]
    assert sum(item["playing_seconds"] for item in day["points"]) == day["playing_seconds"] == 45
    assert day["available_from"].startswith("2025-12-07")
    assert not day["points"][16]["available"]


@pytest.mark.parametrize("params", [{"period": "quarter"}, {"anchor": "2026-02-30"},
                                    {"anchor": "9999-12-31"}, {"anchor": "0001-01-01"}])
async def test_invalid_period_queries_are_rejected(api_client, factories, auth_headers, params):
    admin = await factories.create_user(site_role=SiteRole.ADMIN)
    await factories.commit()
    response = await api_client.get(f"/api/v1/admin/statistics/users/{admin.id}", headers=auth_headers(admin), params=params)
    assert response.status_code == 422


async def test_future_anchor_is_clamped_and_empty_calendar_points_are_explicit(
    api_client, factories, auth_headers, fixed_now,
):
    admin = await factories.create_user(site_role=SiteRole.ADMIN)
    await factories.commit()
    url = f"/api/v1/admin/statistics/users/{admin.id}"
    response = await api_client.get(url, headers=auth_headers(admin), params={"period": "day", "anchor": "2027-02-01"})
    data = response.json()
    assert data["anchor"] == "2026-01-05"
    assert data["active_seconds"] == data["active_days"] == 0
    assert len(data["points"]) == 24
    assert all(item["active_seconds"] == 0 for item in data["points"])
    response = await api_client.get(url, headers=auth_headers(admin), params={"period": "year", "anchor": "2025-01-01"})
    assert response.json()["range_start"] < response.json()["available_from"]
    response = await api_client.get(url, headers=auth_headers(admin), params={"period": "year", "anchor": "2024-01-01"})
    assert not any(point["available"] for point in response.json()["points"])
