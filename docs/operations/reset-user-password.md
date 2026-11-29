# 重置用户密码

无需停止后端服务，也无需安装新依赖。在 VPS 上执行：

```bash
cd ~/iCinema/backend
./venv/bin/python scripts/reset_user_password.py
```

Windows 本地执行：

```powershell
cd D:\project\icinema
.\backend\venv\Scripts\python.exe .\backend\scripts\reset_user_password.py
```

输入用户的注册邮箱后，脚本会生成一个由英文字母和数字组成的 10 位随机密码。数据库事务提交成功后，终端会显示目标邮箱、用户 ID 和新密码，可复制交给用户。密码不会写入文件，数据库中只保存现有 bcrypt 格式的哈希。用户登录后可在个人资料中修改密码。

脚本使用 `backend/.env` 及环境变量中的 `DATA_DIR`、`DB_FILENAME` 配置，相对路径按 `backend` 目录解释；执行前核对终端显示的数据库路径。它仅修改目标用户的密码哈希和 `token_version`，不修改房间、成员关系等其他数据。

旧密码、旧 access token 和 refresh token 会失效；已建立的 WebSocket 连接在后续鉴权检查时失效。找不到邮箱、数据库繁忙或检测到并发密码修改时，会退出并给出错误，不输出未生效的新密码。数据库繁忙时最多等待 10 秒，可稍后重新执行。
