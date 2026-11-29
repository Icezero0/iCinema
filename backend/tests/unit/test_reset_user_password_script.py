import sqlite3
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.core import config, security
from scripts import reset_user_password as script


@pytest.fixture
def password_db(tmp_path: Path) -> Path:
    path = tmp_path / "users # reset.db"
    with sqlite3.connect(path) as conn:
        conn.execute(
            "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, "
            "hashed_password TEXT NOT NULL, token_version INTEGER NOT NULL DEFAULT 0)"
        )
        conn.execute(
            "INSERT INTO users VALUES (1, 'target@example.com', 'old-hash', 3)"
        )
    return path


def read_user(path: Path) -> tuple:
    with sqlite3.connect(path) as conn:
        return conn.execute("SELECT * FROM users WHERE id = 1").fetchone()


@pytest.mark.parametrize("email", ["", "  "])
def test_blank_email_is_rejected(password_db, email) -> None:
    before = read_user(password_db)
    with pytest.raises(script.PasswordResetError, match="邮箱不能为空"):
        script.reset_user_password(password_db, email)
    assert read_user(password_db) == before


def test_missing_database_is_not_created(tmp_path) -> None:
    path = tmp_path / "missing.db"
    with pytest.raises(script.PasswordResetError, match="数据库文件不存在"):
        script.reset_user_password(path, "target@example.com")
    assert not path.exists()


@pytest.mark.parametrize("email", ["missing@example.com", "' OR 1=1 --"])
def test_missing_email_cannot_change_another_account(password_db, email) -> None:
    before = read_user(password_db)
    with pytest.raises(script.PasswordResetError, match="未找到"):
        script.reset_user_password(password_db, email)
    assert read_user(password_db) == before


def test_concurrent_password_change_is_preserved(password_db, monkeypatch) -> None:
    def concurrent_hash(_password: str) -> str:
        # A separate writer must be able to commit while bcrypt is running.
        with sqlite3.connect(password_db, timeout=0.1) as conn:
            conn.execute(
                "UPDATE users SET hashed_password = 'concurrent-hash', token_version = 4"
            )
        return "reset-hash"

    monkeypatch.setattr(security, "hash_password", concurrent_hash)
    with pytest.raises(script.PasswordResetError, match="操作期间已被修改"):
        script.reset_user_password(password_db, "target@example.com")
    assert read_user(password_db)[2:] == ("concurrent-hash", 4)


def test_busy_database_leaves_password_and_version_unchanged(password_db, monkeypatch) -> None:
    before = read_user(password_db)
    monkeypatch.setattr(security, "hash_password", lambda _: "reset-hash")
    blocker = sqlite3.connect(password_db)
    try:
        blocker.execute("BEGIN IMMEDIATE")
        with pytest.raises(script.PasswordResetError, match="数据库繁忙"):
            script.reset_user_password(password_db, "target@example.com", timeout_seconds=0.01)
    finally:
        blocker.rollback()
        blocker.close()
    assert read_user(password_db) == before


def test_commit_failure_rolls_back_and_never_prints_password(
    password_db, monkeypatch, capsys,
) -> None:
    # Deferred FK validation fails at commit, after UPDATE itself has succeeded.
    with sqlite3.connect(password_db) as conn:
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("CREATE TABLE versions (version INTEGER PRIMARY KEY)")
        conn.execute("INSERT INTO versions VALUES (3)")
        conn.execute(
            "CREATE TABLE password_versions (version INTEGER REFERENCES versions(version) "
            "DEFERRABLE INITIALLY DEFERRED)"
        )
        conn.execute(
            "CREATE TRIGGER reject_reset AFTER UPDATE ON users BEGIN "
            "INSERT INTO password_versions VALUES (NEW.token_version); END"
        )

    before = read_user(password_db)
    monkeypatch.setattr(config, "get_settings", lambda: SimpleNamespace(db_path=password_db))
    monkeypatch.setattr("builtins.input", lambda _: "target@example.com")
    monkeypatch.setattr(script.secrets, "choice", lambda _: "X")
    monkeypatch.setattr(security, "hash_password", lambda _: "reset-hash")
    monkeypatch.chdir(password_db.parent)

    assert script.main() == 1
    captured = capsys.readouterr()
    assert "重置失败" in captured.err
    assert "XXXXXXXXXX" not in captured.out + captured.err
    assert "新密码" not in captured.out
    assert read_user(password_db) == before


def test_main_uses_backend_working_directory_and_prints_only_committed_password(
    password_db, monkeypatch, capsys,
) -> None:
    def settings():
        assert Path.cwd() == script.BACKEND_ROOT
        return SimpleNamespace(db_path=password_db)

    monkeypatch.chdir(password_db.parent)
    monkeypatch.setattr(config, "get_settings", settings)
    monkeypatch.setattr("builtins.input", lambda _: "  TARGET@EXAMPLE.COM  ")
    assert script.main() == 0
    captured = capsys.readouterr()
    assert not captured.err
    password = captured.out.split("新密码：", 1)[1].splitlines()[0]
    assert len(password) == 10
    assert password.isascii() and password.isalnum()
    assert security.verify_password(password, read_user(password_db)[2])
    assert read_user(password_db)[3] == 4


def test_old_schema_is_rejected_without_modification(tmp_path) -> None:
    path = tmp_path / "legacy.db"
    with sqlite3.connect(path) as conn:
        conn.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, hashed_password TEXT)")
        conn.execute("INSERT INTO users VALUES (1, 'target@example.com', 'old-hash')")
    with pytest.raises(script.PasswordResetError, match="数据库操作失败"):
        script.reset_user_password(path, "target@example.com")
    with sqlite3.connect(path) as conn:
        assert conn.execute("SELECT hashed_password FROM users").fetchone() == ("old-hash",)
