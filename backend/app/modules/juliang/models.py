from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Integer, JSON, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class JuliangRoomFavorite(Base):
    __tablename__ = "room_juliang_favorites"

    room_id: Mapped[int] = mapped_column(Integer, ForeignKey("rooms.id", ondelete="CASCADE"), primary_key=True)
    content_id: Mapped[str] = mapped_column(String(19), primary_key=True)
    summary: Mapped[dict] = mapped_column(JSON, nullable=False)
    last_playback: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
