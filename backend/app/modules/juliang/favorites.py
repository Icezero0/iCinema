"""Room members share favorites; saving them never changes playback state."""
from sqlalchemy import JSON, delete, func, literal, select, update
from sqlalchemy.dialects.sqlite import insert

from app.core.exceptions import BadRequestError, ForbiddenError
from app.modules.rooms.membership.service import RoomMembershipService
from app.modules.rooms.models import RoomSettings
from . import service
from .models import JuliangRoomFavorite as Favorite

MAX_FAVORITES = 1000


def playback_history(selection: dict) -> dict:
    return {key: selection.get(key, "") for key in ("episode_key", "episode_title", "line_key", "line_label", "line_source_id")}


def view_favorite(row: Favorite) -> dict:
    return {**row.summary, "last_playback": row.last_playback}


async def remember_selection(db, room_id: int, selection: dict):
    # The source handler commits this update together with the room source pin.
    await db.execute(update(Favorite).where(Favorite.room_id == room_id, Favorite.content_id == selection["content_id"])
                     .values(last_playback=playback_history(selection)))


async def read_history(db, room_id: int, user_id: int, content_id: str):
    await require_member(db, room_id, user_id)
    favorite = await db.get(Favorite, (room_id, content_id))
    return favorite.last_playback if favorite else None


async def require_member(db, room_id: int, user_id: int):
    if await RoomMembershipService().find_room_role(db, room_id=room_id, user_id=user_id) is None:
        raise ForbiddenError(reason="room_permission_denied")


async def list_favorites(db, room_id: int, user_id: int, page: int, page_size: int):
    await require_member(db, room_id, user_id)
    ids = list((await db.scalars(select(Favorite.content_id).where(Favorite.room_id == room_id))).all())
    rows = (await db.scalars(select(Favorite).where(Favorite.room_id == room_id)
        .order_by(Favorite.created_at.desc(), Favorite.content_id.desc())
        .offset((page - 1) * page_size).limit(page_size))).all()
    return {"ids": ids, "items": [view_favorite(row) for row in rows], "total": len(ids),
            "page": page, "page_count": (len(ids) + page_size - 1) // page_size}


async def add_favorite(db, room_id: int, user_id: int, content_id: str):
    await require_member(db, room_id, user_id)
    existing = await db.get(Favorite, (room_id, content_id))
    if existing:
        return view_favorite(existing)  # Idempotent, including when the upstream is down.
    await db.commit()  # Release the read transaction during the metadata request.
    detail = await service.cached_summary(content_id)
    # Membership might have been revoked while waiting for the upstream.
    await require_member(db, room_id, user_id)
    summary = {key: detail[key] for key in ("id", "title", "category", "year", "area", "remarks", "updated_at", "poster")}
    if len(summary["poster"]) > 2048:
        summary["poster"] = ""
    settings = await db.scalar(select(RoomSettings).where(RoomSettings.room_id == room_id))
    current = (settings.juliang_source or {}).get("juliang", {}) if settings and settings.selected_room_video_source_type == "juliang" else {}
    history = playback_history(current) if current.get("content_id") == content_id else None
    count = select(func.count()).select_from(Favorite).where(Favorite.room_id == room_id).scalar_subquery()
    # One statement enforces both the room limit and uniqueness under concurrent saves.
    await db.execute(insert(Favorite).from_select(["room_id", "content_id", "summary", "last_playback"],
        select(literal(room_id), literal(content_id), literal(summary, type_=JSON), literal(history, type_=JSON)).where(count < MAX_FAVORITES))
        .on_conflict_do_nothing(index_elements=["room_id", "content_id"]))
    saved = await db.get(Favorite, (room_id, content_id), populate_existing=True)
    if saved is None:
        raise BadRequestError("Room favorite limit reached", reason="juliang_favorite_limit")
    await db.commit()
    return view_favorite(saved)


async def remove_favorite(db, room_id: int, user_id: int, content_id: str):
    await remove_favorites(db, room_id, user_id, [content_id])


async def remove_favorites(db, room_id: int, user_id: int, content_ids: list[str]):
    await require_member(db, room_id, user_id)
    await db.execute(delete(Favorite).where(Favorite.room_id == room_id, Favorite.content_id.in_(set(content_ids))))
    await db.commit()
