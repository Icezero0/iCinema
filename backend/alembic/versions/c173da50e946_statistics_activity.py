"""Add bounded activity observations and daily usage totals."""
from alembic import op
import sqlalchemy as sa

revision = "c173da50e946"
down_revision = "b062c94df835"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table("statistics_sessions",
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("session_id", sa.String(36), primary_key=True),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("ended_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("client_type", sa.String(16), nullable=False),
        sa.Column("platform", sa.String(16), nullable=False),
        sa.Column("app_version", sa.String(32), nullable=True))
    op.create_index("ix_statistics_sessions_last_seen_at", "statistics_sessions", ["last_seen_at"])
    op.create_table("statistics_minutes",
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("minute", sa.BigInteger(), primary_key=True),
        *[sa.Column(name + "_mask", sa.BigInteger(), nullable=False) for name in ("online", "active", "room", "playing")])
    op.create_index("ix_statistics_minutes_minute", "statistics_minutes", ["minute"])
    op.create_table("statistics_user_daily",
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("day", sa.Date(), primary_key=True),
        *[sa.Column(name + "_seconds", sa.Integer(), nullable=False) for name in ("online", "active", "room", "playing")])
    op.create_index("ix_statistics_user_daily_day", "statistics_user_daily", ["day"])


def downgrade():
    op.drop_table("statistics_user_daily")
    op.drop_table("statistics_minutes")
    op.drop_table("statistics_sessions")
