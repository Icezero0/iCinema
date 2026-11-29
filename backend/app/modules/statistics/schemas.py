from datetime import date, datetime, timezone
from enum import StrEnum
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.modules.site.constants import SiteRole


class StatisticsUserSort(StrEnum):
    NEWEST = "newest"
    OLDEST = "oldest"
    OWNED_ROOMS = "owned_rooms"
    JOINED_ROOMS = "joined_rooms"


class StatisticsPeriod(StrEnum):
    YEAR = "year"
    MONTH = "month"
    WEEK = "week"
    DAY = "day"


class StatisticsOverview(BaseModel):
    users_total: int
    users_new_24h: int
    rooms_total: int
    room_memberships_total: int
    generated_at: datetime
    users_online: int = 0
    users_active_24h: int = 0
    collection_enabled: bool = True
    collection_delayed: bool = False


class StatisticsUser(BaseModel):
    id: int
    username: str | None
    site_role: SiteRole
    created_at: datetime
    owned_room_count: int
    joined_room_count: int
    online: bool = False
    last_seen_at: datetime | None = None
    active_seconds_30d: int = 0
    playing_seconds_30d: int = 0

    @field_validator("created_at", "last_seen_at")
    @classmethod
    def timestamp_with_timezone(cls, value: datetime | None) -> datetime | None:
        # SQLite CURRENT_TIMESTAMP and existing user creation use UTC.
        return value.replace(tzinfo=timezone.utc) if value is not None and value.tzinfo is None else value


class StatisticsUserList(BaseModel):
    items: list[StatisticsUser]
    total: int
    page: int
    page_size: int
    total_pages: int


class ActivityPulse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    session_id: UUID
    sequence: int = Field(ge=1, le=2147483647)
    visible: bool
    activity_age_seconds: int = Field(ge=0, le=86400)
    room_id: int | None = Field(default=None, gt=0)
    playing: bool = False
    closed: bool = False
    client_type: Literal["web", "desktop"]
    platform: Literal["windows", "macos", "linux", "android", "ios", "other"]
    app_version: str | None = Field(default=None, max_length=32, pattern=r"^[A-Za-z0-9.+-]+$")


class StatisticsUsagePoint(BaseModel):
    start_at: datetime
    end_at: datetime
    available: bool
    online_seconds: int
    active_seconds: int
    room_seconds: int
    playing_seconds: int


class StatisticsClient(BaseModel):
    client_type: str
    platform: str
    app_version: str | None
    sessions: int


class StatisticsIP(BaseModel):
    ip: str
    first_seen_at: datetime
    last_seen_at: datetime

    @field_validator("first_seen_at", "last_seen_at")
    @classmethod
    def timestamp_with_timezone(cls, value: datetime) -> datetime:
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


class StatisticsIPList(BaseModel):
    items: list[StatisticsIP]
    total: int
    page: int
    page_size: int
    total_pages: int


class StatisticsUserProfile(BaseModel):
    user: StatisticsUser
    period: StatisticsPeriod
    anchor: date
    range_start: datetime
    range_end: datetime
    available_from: datetime
    generated_at: datetime
    clients_since: datetime
    window_days: int
    active_days: int
    online_seconds: int
    active_seconds: int
    room_seconds: int
    playing_seconds: int
    points: list[StatisticsUsagePoint]
    clients: list[StatisticsClient]
