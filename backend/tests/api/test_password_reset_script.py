import os
import re
import subprocess
import sys

from app.core.config import get_settings
from scripts.reset_user_password import BACKEND_ROOT


async def test_reset_script_works_while_api_is_running(
    api_client, factories, auth_headers, refresh_token_for, tmp_path,
) -> None:
    target = await factories.create_user(email="reset-target@example.com", username="keep-name")
    other = await factories.create_user(email="other@example.com")
    room = await factories.create_room(owner=target)
    await factories.add_member(room=room, user=other)
    await factories.commit()
    old_headers = auth_headers(target)
    old_refresh = refresh_token_for(target)
    other_headers = auth_headers(other)

    assert (await api_client.get("/api/v1/users/me", headers=old_headers)).status_code == 200
    # Exercise the real CLI in a second process, outside backend's working directory.
    result = subprocess.run(
        [sys.executable, str(BACKEND_ROOT / "scripts/reset_user_password.py")],
        input="  RESET-TARGET@EXAMPLE.COM  \n",
        text=True, encoding="utf-8", capture_output=True, timeout=30,
        cwd=tmp_path,
        env={**os.environ, "PYTHONIOENCODING": "utf-8"},
    )
    assert result.returncode == 0, result.stderr
    assert str(get_settings().db_path) in result.stdout
    password = re.search(r"新密码：([A-Za-z0-9]{10})(?:\r?\n|$)", result.stdout).group(1)

    old_login = await api_client.post(
        "/api/v1/auth/login",
        json={"email": target.email, "password": "Password123"},
    )
    assert old_login.status_code == 401
    assert (await api_client.get("/api/v1/users/me", headers=old_headers)).status_code == 401
    refresh = await api_client.post("/api/v1/auth/refresh", json={"refresh_token": old_refresh})
    assert refresh.status_code == 401

    login = await api_client.post(
        "/api/v1/auth/login", json={"email": target.email, "password": password},
    )
    assert login.status_code == 200
    new_headers = {"Authorization": f"Bearer {login.json()['access_token']}"}
    profile = await api_client.get("/api/v1/users/me", headers=new_headers)
    assert profile.status_code == 200
    assert profile.json()["username"] == "keep-name"
    assert profile.json()["site_role"] == target.site_role
    other_profile = await api_client.get("/api/v1/users/me", headers=other_headers)
    assert other_profile.status_code == 200
    other_login = await api_client.post(
        "/api/v1/auth/login", json={"email": other.email, "password": "Password123"},
    )
    assert other_login.status_code == 200
    rooms = await api_client.get("/api/v1/users/me/rooms", headers=other_headers)
    assert [item["id"] for item in rooms.json()["items"]] == [room.id]
