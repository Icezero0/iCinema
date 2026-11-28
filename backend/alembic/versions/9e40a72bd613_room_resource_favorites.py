"""Persist Juliang favorites per room, independently of playback state."""
from alembic import op
import sqlalchemy as sa

revision = "9e40a72bd613"
down_revision = "8d291f60cb42"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "room_juliang_favorites",
        sa.Column("room_id", sa.Integer(), sa.ForeignKey("rooms.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("content_id", sa.String(19), primary_key=True),
        sa.Column("summary", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )


def downgrade():
    op.drop_table("room_juliang_favorites")
