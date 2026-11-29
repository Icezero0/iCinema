from datetime import date

from fastapi import APIRouter, Depends, Path, Query, Request, Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.modules.auth.deps import get_current_user
from app.modules.site.constants import SitePermission, SiteRole
from app.modules.site.permissions import require_site_permission
from app.modules.statistics import service
from app.modules.statistics.schemas import ActivityPulse, StatisticsIPList, StatisticsOverview, StatisticsPeriod, StatisticsUserList, StatisticsUserProfile, StatisticsUserSort
from app.modules.users.models import User


async def require_statistics_admin(user: User = Depends(get_current_user)) -> User:
    require_site_permission(user.site_role, SitePermission.VIEW_STATISTICS)
    return user


router = APIRouter(prefix="/admin/statistics", tags=["statistics"],
                   dependencies=[Depends(require_statistics_admin)])
activity_router = APIRouter(prefix="/statistics", tags=["statistics"])


@activity_router.post("/pulse")
async def pulse(payload: ActivityPulse, request: Request, response: Response, user: User = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    collector = request.app.state.statistics_collector
    manager = request.app.state.realtime_manager
    present = payload.room_id is not None and any(connection.user_id == user.id
        and connection.active_room_id == payload.room_id for connection in manager.connections.values())
    reset = collector.needs_reset(user.id, payload.session_id)
    # Uvicorn applies forwarded headers only for configured trusted proxies.
    # Never read X-Forwarded-For directly or accept an address from the payload.
    accepted = collector.record(user.id, payload, room_present=present,
                                client_ip=request.client.host if request.client else None)
    return {"enabled": collector.enabled, "accepted": accepted, "reset_session": reset}


@router.get("/overview", response_model=StatisticsOverview)
async def overview(request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    response.headers["Cache-Control"] = "private, no-store"
    return await service.overview(db, request.app.state.statistics_collector)


@router.get("/users", response_model=StatisticsUserList)
async def list_users(request: Request, response: Response, q: str = Query(default="", max_length=120),
                     role: SiteRole | None = None, sort: StatisticsUserSort = StatisticsUserSort.NEWEST,
                     page: int = Query(default=1, ge=1, le=1000000),
                     page_size: int = Query(default=20, ge=1, le=100),
                     db: AsyncSession = Depends(get_db)):
    response.headers["Cache-Control"] = "private, no-store"
    return await service.list_users(db, q=q, role=role, sort=sort, page=page, page_size=page_size,
                                    collector=request.app.state.statistics_collector)


@router.get("/users/{user_id}", response_model=StatisticsUserProfile)
async def user_profile(request: Request, response: Response, user_id: int = Path(gt=0),
                       period: StatisticsPeriod = StatisticsPeriod.MONTH,
                       anchor: date | None = Query(default=None, ge=date(1970, 1, 1), le=date(9998, 12, 31)),
                       db: AsyncSession = Depends(get_db)):
    response.headers["Cache-Control"] = "private, no-store"
    return await service.user_profile(db, user_id, request.app.state.statistics_collector, period=period, anchor=anchor)


@router.get("/users/{user_id}/ips", response_model=StatisticsIPList)
async def user_ips(response: Response, user_id: int = Path(gt=0, le=2**63 - 1),
                   page: int = Query(default=1, ge=1, le=1000000),
                   page_size: int = Query(default=10, ge=1, le=100),
                   db: AsyncSession = Depends(get_db)):
    response.headers["Cache-Control"] = "private, no-store"
    return await service.list_user_ips(db, user_id, page=page, page_size=page_size)
