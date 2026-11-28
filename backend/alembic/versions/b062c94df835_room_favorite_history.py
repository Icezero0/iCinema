"""Remember each room favorite's most recently selected episode and line."""
from alembic import op
import sqlalchemy as sa

revision = "b062c94df835"
down_revision = "af51b83ce724"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("room_juliang_favorites", sa.Column("last_playback", sa.JSON(), nullable=True))


def downgrade():
    op.drop_column("room_juliang_favorites", "last_playback")
