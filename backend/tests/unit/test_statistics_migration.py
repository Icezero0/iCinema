import os
from pathlib import Path
import sqlite3
import subprocess
import sys


def test_statistics_migration_preserves_existing_accounts_rooms_members_and_snapshots(tmp_path):
    database = tmp_path / "statistics-migration.db"
    env = {**os.environ, "ALEMBIC_DATABASE_URL": f"sqlite:///{database.as_posix()}"}
    root = Path(__file__).parents[2]
    def migrate(*arguments):
        result = subprocess.run([sys.executable, "-m", "alembic", *arguments], cwd=root, env=env,
                                capture_output=True, text=True, timeout=60)
        assert result.returncode == 0, result.stderr
    migrate("upgrade", "b062c94df835")
    with sqlite3.connect(database) as db:
        for index in (1, 2):
            db.execute("INSERT INTO users (id,email,username,hashed_password,auto_accept) VALUES (?,?,?,?,0)",
                       (index, f"u{index}@example.test", f"User{index}", "unused"))
        db.execute("INSERT INTO rooms (id,name,owner_id) VALUES (1,'Room',1)")
        db.execute("INSERT INTO room_members (room_id,user_id,role) VALUES (1,1,'owner'),(1,2,'member')")
        db.execute("INSERT INTO room_settings (room_id,juliang_source) VALUES (1,?)", ('{"preserve":"snapshot"}',))
    migrate("upgrade", "c173da50e946")
    with sqlite3.connect(database) as db:
        db.execute("INSERT INTO statistics_user_daily VALUES (1,'2026-11-29',120,60,30,20)")
    migrate("upgrade", "head")
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT COUNT(*) FROM room_members").fetchone() == (2,)
        assert db.execute("SELECT COUNT(*) FROM users").fetchone() == (2,)
        for table in ("statistics_sessions", "statistics_minutes", "statistics_user_ips"):
            assert db.execute(f"SELECT COUNT(*) FROM {table}").fetchone() == (0,)
        assert db.execute("SELECT active_seconds FROM statistics_user_daily").fetchone() == (60,)
        db.execute("INSERT INTO statistics_user_ips VALUES (1,'192.0.2.1','2026-11-29','2026-11-29')")
    migrate("downgrade", "c173da50e946")
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT active_seconds FROM statistics_user_daily").fetchone() == (60,)
        assert not db.execute("SELECT name FROM sqlite_master WHERE name='statistics_user_ips'").fetchall()
    migrate("downgrade", "b062c94df835")
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT COUNT(*) FROM room_members").fetchone() == (2,)
        assert db.execute("SELECT juliang_source FROM room_settings").fetchone() == ('{"preserve":"snapshot"}',)
