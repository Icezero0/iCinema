"""Record each user's recently observed request IP addresses."""
from alembic import op
import sqlalchemy as sa

revision = "d284eb61fa57"
down_revision = "c173da50e946"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table("statistics_user_ips",
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("ip", sa.String(45), primary_key=True),
        sa.Column("first_seen_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=False))
    op.create_index("ix_statistics_user_ips_last_seen_at", "statistics_user_ips", ["last_seen_at"])


def downgrade():
    op.drop_table("statistics_user_ips")
