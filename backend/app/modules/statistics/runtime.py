import asyncio

from app.core.config import get_settings
from app.core.database import AsyncSessionLocal
from .activity import ActivityCollector


def setup_statistics(app):
    app.state.statistics_collector = ActivityCollector(AsyncSessionLocal, enabled=get_settings().statistics_enabled)


async def start_statistics(app):
    collector = app.state.statistics_collector
    # Retention still runs when new collection is disabled.
    await collector.flush()

    async def periodic_flush():
        while True:
            await asyncio.sleep(60)
            await collector.flush()

    app.state.statistics_task = asyncio.create_task(periodic_flush())


async def stop_statistics(app):
    task = getattr(app.state, "statistics_task", None)
    if task:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
    collector = app.state.statistics_collector
    await collector.flush()
