"""Pin the room's selected Juliang source independently of query caches."""
from alembic import op
import sqlalchemy as sa

revision = "af51b83ce724"
down_revision = "9e40a72bd613"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("room_settings", sa.Column("juliang_source", sa.JSON(), nullable=True))


def downgrade():
    op.drop_column("room_settings", "juliang_source")
