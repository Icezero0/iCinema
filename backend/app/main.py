from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.v1.router import api_router
from app.api.public_resources import router as public_resources_router
from app.core.config import get_settings
from app.core.body_limit import RequestBodyLimitMiddleware
from app.core.exceptions import register_exception_handlers
from app.core.logging import configure_logging
from app.core.middleware import RequestLoggingMiddleware
from app.core.startup import initialize_runtime
from app.realtime.bootstrap import setup_realtime
from app.realtime.ws_router import router as ws_router
from app.modules.statistics.runtime import setup_statistics, start_statistics, stop_statistics

settings = get_settings()


@asynccontextmanager
async def lifespan(app: FastAPI):
    await initialize_runtime()
    await start_statistics(app)
    try:
        yield
    finally:
        await stop_statistics(app)


def create_app() -> FastAPI:
    configure_logging(settings)

    app = FastAPI(
        title=settings.app_name,
        debug=settings.debug,
        lifespan=lifespan,
    )

    setup_realtime(app)
    setup_statistics(app)
    app.add_middleware(RequestBodyLimitMiddleware, max_bytes=settings.max_request_bytes)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    app.add_middleware(RequestLoggingMiddleware)
    register_exception_handlers(app)

    app.include_router(public_resources_router)
    app.include_router(api_router, prefix=settings.api_v1_prefix)
    app.include_router(ws_router)

    @app.get("/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    return app


app = create_app()
