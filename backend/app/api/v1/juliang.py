from fastapi import APIRouter, Depends, Path, Query, Response
from typing import Annotated
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.modules.auth.deps import get_current_user
from app.modules.juliang import service, favorites
from app.modules.users.models import User

router = APIRouter(prefix="/resources/juliang", tags=["resources"], dependencies=[Depends(get_current_user)])


class FavoriteRemovals(BaseModel):
    model_config = ConfigDict(extra="forbid")
    content_ids: list[Annotated[str, Field(pattern=r"^[1-9][0-9]{0,18}$")]] = Field(min_length=1, max_length=1000)


@router.post("/rooms/{room_id}/favorites/remove", status_code=204)
async def remove_favorites(payload: FavoriteRemovals, room_id: int = Path(gt=0),
                           db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    await favorites.remove_favorites(db, room_id, user.id, payload.content_ids)


@router.get("/rooms/{room_id}/favorites")
async def get_favorites(response: Response, room_id: int = Path(gt=0),
                        page: int = Query(default=1, ge=1, le=1000000),
                        page_size: int = Query(default=20, ge=1, le=100),
                        db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    return await favorites.list_favorites(db, room_id, user.id, page, page_size)


@router.put("/rooms/{room_id}/favorites/{content_id}")
async def put_favorite(response: Response, room_id: int = Path(gt=0),
                       content_id: str = Path(pattern=r"^[1-9][0-9]{0,18}$"),
                       db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    return {"item": await favorites.add_favorite(db, room_id, user.id, content_id)}


@router.delete("/rooms/{room_id}/favorites/{content_id}", status_code=204)
async def delete_favorite(room_id: int = Path(gt=0), content_id: str = Path(pattern=r"^[1-9][0-9]{0,18}$"),
                          db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    await favorites.remove_favorite(db, room_id, user.id, content_id)


@router.get("/categories")
async def categories(response: Response):
    response.headers["Cache-Control"] = "no-store"
    return {"categories": await service.cached_categories()}


@router.get("/search")
async def search(response: Response, q: str = Query(default="", max_length=120),
                 category: int = Query(default=0, ge=0, le=999999),
                 hours: int = Query(default=0, ge=0, le=168),
                 page: int = Query(default=1, ge=1, le=1000000)):
    response.headers["Cache-Control"] = "no-store"
    return await service.cached_search(q, category, hours, page)


@router.get("/contents/{content_id}")
async def detail(response: Response, content_id: str = Path(pattern=r"^[1-9][0-9]{0,18}$"),
                 room_id: int | None = Query(default=None, gt=0), db: AsyncSession = Depends(get_db),
                 user: User = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    history = None
    if room_id is not None:
        history = await favorites.read_history(db, room_id, user.id, content_id)
        await db.commit()  # Do not retain a DB transaction during upstream I/O.
    return {**await service.cached_detail(content_id), "last_playback": history}


@router.get("/contents/{content_id}/playback")
async def playback(response: Response, content_id: str = Path(pattern=r"^[1-9][0-9]{0,18}$"),
                   episode_key: str = Query(pattern=r"^[0-9a-f]{64}$"), refresh: bool = False):
    response.headers["Cache-Control"] = "no-store"
    return await service.cached_playback(content_id, episode_key, refresh=refresh)
