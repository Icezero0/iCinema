"""Keep the last parsed Bilibili identity independently of the active source."""

from alembic import op
import sqlalchemy as sa

revision = "8d291f60cb42"
down_revision = "7e28c32a16b0"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("room_settings", sa.Column("bilibili_resolution", sa.JSON(), nullable=True))
    table = sa.table("room_settings", sa.column("room_id", sa.Integer()),
                     sa.column("bilibili_source", sa.JSON()), sa.column("bilibili_resolution", sa.JSON()))
    connection = op.get_bind()
    for row in connection.execute(sa.select(table.c.room_id, table.c.bilibili_source)).mappings().all():
        source = row["bilibili_source"]
        if source and all(key in source for key in ("bvid", "cid", "page")):
            connection.execute(table.update().where(table.c.room_id == row["room_id"]).values(
                bilibili_resolution={key: source[key] for key in ("bvid", "cid", "page")}))


def downgrade():
    op.drop_column("room_settings", "bilibili_resolution")
