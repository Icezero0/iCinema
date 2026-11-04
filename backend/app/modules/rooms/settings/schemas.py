from pydantic import BaseModel, ConfigDict, Field

from app.modules.rooms.constants import (
    RoomActiveSyncPermission,
    RoomVideoSourceType,
    RoomSyncPolicy,
)


class RoomSettingsPatch(BaseModel):
    selected_room_video_source_type: RoomVideoSourceType | None = None
    sync_policy: RoomSyncPolicy | None = None
    active_sync_permission: RoomActiveSyncPermission | None = None
    seek_auto_pause: bool | None = None


class BilibiliResolution(BaseModel):
    model_config = ConfigDict(extra="forbid")

    bvid: str = Field(pattern=r"^BV[0-9A-Za-z]{10}$")
    page: int = Field(default=1, ge=1, le=10000)
    cid: int | None = Field(default=None, gt=0, le=9007199254740991)


class RoomSettingsResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    room_id: int
    selected_room_video_source_type: RoomVideoSourceType
    sync_policy: RoomSyncPolicy
    active_sync_permission: RoomActiveSyncPermission
    seek_auto_pause: bool
