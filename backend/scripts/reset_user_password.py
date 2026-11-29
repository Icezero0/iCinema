"""Reset one user's password using the existing backend database configuration."""

import os
import secrets
import sqlite3
import string
import sys
from contextlib import closing
from dataclasses import dataclass, field
from pathlib import Path


BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from app.core.validators import normalize_email


class PasswordResetError(Exception):
    """An expected failure that can safely be shown in the terminal."""


@dataclass(frozen=True)
class PasswordResetResult:
    user_id: int
    email: str
    password: str = field(repr=False)


def reset_user_password(
    db_path: Path,
    email: str,
    *,
    timeout_seconds: float = 10,
) -> PasswordResetResult:
    """Commit a password change and token revocation before returning the secret."""
    from app.core.security import hash_password

    try:
        email = normalize_email(email)
    except ValueError as exc:
        raise PasswordResetError("邮箱不能为空。") from exc

    db_path = db_path.resolve()
    if not db_path.is_file():
        raise PasswordResetError("数据库文件不存在，请检查 DATA_DIR 和 DB_FILENAME。")

    try:
        # mode=rw prevents a bad path from silently creating an empty database.
        with closing(sqlite3.connect(
            db_path.as_uri() + "?mode=rw", uri=True, timeout=timeout_seconds,
        )) as conn:
            conn.execute("PRAGMA foreign_keys = ON")
            row = conn.execute(
                "SELECT id, email, token_version, hashed_password FROM users WHERE email = ?",
                (email,),
            ).fetchone()
            if row is None:
                raise PasswordResetError("未找到该邮箱对应的用户。")

            user_id, stored_email, token_version, old_hash = row
            # Hashing does not hold a write lock, so the backend can keep serving requests.
            password = "".join(secrets.choice(string.ascii_letters + string.digits) for _ in range(10))
            password_hash = hash_password(password)
            with conn:
                cursor = conn.execute(
                    "UPDATE users SET hashed_password = ?, token_version = token_version + 1 "
                    "WHERE id = ? AND email = ? AND token_version = ? AND hashed_password = ?",
                    (password_hash, user_id, stored_email, token_version, old_hash),
                )
                if cursor.rowcount != 1:
                    raise PasswordResetError("账号在操作期间已被修改，本次未重置，请重新执行。")
            return PasswordResetResult(user_id, stored_email, password)
    except sqlite3.DatabaseError as exc:
        if getattr(exc, "sqlite_errorcode", None) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            raise PasswordResetError("数据库繁忙，本次未重置，请稍后重新执行。") from exc
        raise PasswordResetError("数据库操作失败，请检查数据库结构及文件读写权限。") from exc


def main() -> int:
    try:
        # Match normal backend startup even when invoked from the repository root.
        os.chdir(BACKEND_ROOT)
        from app.core.config import get_settings

        db_path = get_settings().db_path
        print(f"数据库：{db_path}")
        email = input("请输入需要重置密码的用户邮箱：")
        result = reset_user_password(db_path, email)
    except (EOFError, KeyboardInterrupt):
        print("\n已取消。", file=sys.stderr)
        return 130
    except PasswordResetError as exc:
        print(f"重置失败：{exc}", file=sys.stderr)
        return 1
    except Exception:
        # Do not dump configuration values or password material in tracebacks.
        print("重置失败，请检查后端环境、配置和依赖。", file=sys.stderr)
        return 1

    print(f"密码已重置：{result.email}（用户 ID：{result.user_id}）")
    print(f"新密码：{result.password}")
    print("旧密码及旧登录凭据已失效，请使用新密码重新登录。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
