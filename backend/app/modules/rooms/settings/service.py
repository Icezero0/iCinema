from sqlalchemy.ext.asyncio import AsyncSession

from app.core.error_reasons import ErrorReason
from app.core.exceptions import ForbiddenError, NotFoundError
from app.modules.rooms.constants import (
    RoomPermission,
    RoomVideoSourceType,
    RoomVisibility,
)
from app.modules.rooms.membership.service import RoomMembershipService
from app.modules.rooms.models import Room, RoomSettings
from app.modules.rooms.permissions import require_room_permission
from app.modules.rooms.room.repository import RoomRepository
from app.modules.rooms.settings.repository import RoomSettingsRepository
from app.modules.rooms.settings.schemas import BilibiliResolution, RoomSettingsPatch
from app.modules.users.models import User


class RoomSettingsService:
    def __init__(self) -> None:
        self.repo = RoomSettingsRepository()
        self.room_repo = RoomRepository()
        self.membership_service = RoomMembershipService()

    async def _require_room_permission(
        self,
        db: AsyncSession,
        *,
        room_id: int,
        user: User,
        permission: RoomPermission,
    ) -> str:
        role = await self.membership_service.find_room_role(
            db,
            room_id=room_id,
            user_id=user.id,
        )
        if role is None:
            raise ForbiddenError(
                "You do not have permission to perform this action",
                reason=ErrorReason.ROOM_PERMISSION_DENIED,
                details={"room_id": room_id, "permission": permission},
            )

        require_room_permission(role, permission)
        return role

    async def _get_room_by_id(
        self,
        db: AsyncSession,
        *,
        room_id: int,
    ) -> Room:
        room = await self.room_repo.get_room_by_id(db, room_id)
        if not room:
            raise NotFoundError(
                "Room not found",
                reason=ErrorReason.ROOM_NOT_FOUND,
                details={"room_id": room_id},
            )
        return room

    async def find_room_settings_by_room_id(
        self,
        db: AsyncSession,
        *,
        room_id: int,
    ) -> RoomSettings | None:
        return await self.repo.get_by_room_id(db, room_id=room_id)

    async def get_room_settings_by_room_id(
        self,
        db: AsyncSession,
        *,
        room_id: int,
    ) -> RoomSettings:
        settings = await self.find_room_settings_by_room_id(db, room_id=room_id)
        if not settings:
            raise NotFoundError(
                "Room settings not found",
                reason=ErrorReason.ROOM_SETTINGS_NOT_FOUND,
                details={"room_id": room_id},
            )
        return settings

    async def create_default_settings_in_tx(
        self,
        db: AsyncSession,
        *,
        room_id: int,
    ) -> RoomSettings:
        # This helper participates in the caller's transaction and does not commit.
        return await self.repo.create_settings(
            db,
            room_id=room_id,
        )

    async def get_accessible_room_settings_by_room_id(
        self,
        db: AsyncSession,
        *,
        room_id: int,
        user: User,
    ) -> RoomSettings:
        room = await self._get_room_by_id(db, room_id=room_id)

        if room.visibility != RoomVisibility.PUBLIC:
            await self._require_room_permission(
                db,
                room_id=room_id,
                user=user,
                permission=RoomPermission.VIEW_ROOM,
            )

        settings = room.settings
        if settings:
            return settings

        settings = await self.create_default_settings_in_tx(db, room_id=room_id)
        await db.commit()
        await db.refresh(settings)
        return settings

    async def set_selected_room_video_source_type(
        self,
        db: AsyncSession,
        *,
        room_id: int,
        source_type: RoomVideoSourceType,
        omofun_source: dict | None = None,
        bilibili_source: dict | None = None,
        juliang_source: dict | None = None,
    ) -> RoomSettings:
        settings = await self.find_room_settings_by_room_id(db, room_id=room_id)
        if not settings:
            settings = await self.create_default_settings_in_tx(db, room_id=room_id)

        settings.selected_room_video_source_type = source_type
        settings.omofun_source = omofun_source if source_type == RoomVideoSourceType.OMOFUN else None
        settings.bilibili_source = bilibili_source if source_type == RoomVideoSourceType.BILIBILI else None
        settings.juliang_source = juliang_source if source_type == RoomVideoSourceType.JULIANG else None
        if source_type == RoomVideoSourceType.BILIBILI and bilibili_source:
            settings.bilibili_resolution = BilibiliResolution.model_validate({
                key: bilibili_source[key] for key in ("bvid", "page", "cid")
            }).model_dump()
        settings = await self.repo.save_settings(db, settings)
        await db.commit()
        await db.refresh(settings)
        return settings

    async def read_bilibili_resolution(
        self, db: AsyncSession, *, room_id: int, user: User,
    ) -> dict | None:
        await self._require_room_permission(db, room_id=room_id, user=user, permission=RoomPermission.VIEW_ROOM)
        settings = await self.get_room_settings_by_room_id(db, room_id=room_id)
        return settings.bilibili_resolution

    async def save_bilibili_resolution(
        self, db: AsyncSession, *, room_id: int, user: User, payload: BilibiliResolution,
    ) -> dict:
        role = await self._require_room_permission(db, room_id=room_id, user=user, permission=RoomPermission.VIEW_ROOM)
        settings = await self.get_room_settings_by_room_id(db, room_id=room_id)
        # Use the same control policy as selecting a room playback source.
        from app.realtime.handlers.room_video import RoomVideoCommandHandler
        RoomVideoCommandHandler._require_active_sync_permission(role=role, permission=settings.active_sync_permission)
        settings.bilibili_resolution = payload.model_dump()
        await self.repo.save_settings(db, settings)
        await db.commit()
        return settings.bilibili_resolution

    async def patch_room_settings(
        self,
        db: AsyncSession,
        *,
        room_id: int,
        user: User,
        payload: RoomSettingsPatch,
    ) -> RoomSettings:
        await self._get_room_by_id(db, room_id=room_id)

        await self._require_room_permission(
            db,
            room_id=room_id,
            user=user,
            permission=RoomPermission.UPDATE_ROOM,
        )

        settings = await self.find_room_settings_by_room_id(db, room_id=room_id)
        if not settings:
            settings = await self.create_default_settings_in_tx(db, room_id=room_id)

        updates = payload.model_dump(exclude_unset=True)

        if "selected_room_video_source_type" in updates:
            settings.selected_room_video_source_type = updates[
                "selected_room_video_source_type"
            ]

        if "sync_policy" in updates:
            settings.sync_policy = updates["sync_policy"]

        if "active_sync_permission" in updates:
            settings.active_sync_permission = updates["active_sync_permission"]

        if "seek_auto_pause" in updates:
            settings.seek_auto_pause = updates["seek_auto_pause"]

        settings = await self.repo.save_settings(db, settings)
        await db.commit()
        await db.refresh(settings)
        return settings
