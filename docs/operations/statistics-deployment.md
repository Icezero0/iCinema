# 统计部署与访问IP

用户IP由已登录客户端的统计心跳触发记录，不需要前端上传IP，也不需要地区查询库。记录约60秒批量入库；用户详情里的“访问IP”展示最近30天使用过的地址，连续使用的同一IP保留其首次记录时间。

## 数据库迁移

后端正常启动时会自动应用迁移。若正在运行的服务没有应用新迁移，可在另一个终端进入`backend`后执行：

```bash
./venv/bin/python -m alembic upgrade head
```

Windows本地对应命令：

```powershell
.\venv\Scripts\python.exe -m alembic upgrade head
```

新增迁移`d284eb61fa57`只创建`statistics_user_ips`及索引，接在现有统计迁移之后，不修改用户、房间、成员或播放快照。无需安装新库。

## Nginx和真实客户端IP

应用只读取ASGI的`request.client.host`。是否能得到真实访问IP，取决于Uvicorn的可信代理配置及代理转发头；应用不会直接信任浏览器提交的`X-Forwarded-For`。

对于Nginx和后端在同一台VPS、Nginx直接接收客户端连接的部署，API代理位置应包含：

```nginx
proxy_pass http://127.0.0.1:8000;
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header X-Forwarded-Proto $scheme;
```

这只是核对片段，合并进现有API代理配置即可，保留现有WebSocket、上传等其他设置。Uvicorn的默认可信代理是`127.0.0.1`；若自行指定启动参数，使用`--proxy-headers --forwarded-allow-ips=127.0.0.1`。如果Nginx连接后端使用`::1`或另一台机器，按实际代理地址加入可信列表。不要配置为`*`。这些是Uvicorn启动参数或进程环境变量`FORWARDED_ALLOW_IPS`，仅写进应用`backend/.env`不会改变Uvicorn的代理信任范围。

如前面还接了CDN或其他代理，先按服务商的可信网段配置Nginx真实来源处理，再转发处理后的地址，不能直接信任任意请求头。该功能不修改现有服务器配置。

## 验收

1. 用测试账号打开网站，保持约1分钟，然后由网站管理员打开“统计分析”并点击该用户，在“访问IP”卡片查看记录。
2. 关闭并重新打开用户详情后，相同IP应仍只有一行，首次时间保持、最近时间更新。更换网络后会新增地址；处于相同公网出口的设备可能共用IP。
3. 检查普通用户无法读取`/api/v1/admin/statistics/users/{id}/ips`。IP卡片独立分页，不影响图表周期。
4. 本地访问出现`127.0.0.1`或局域网地址是正常的。若公网部署所有用户都显示代理地址，应检查上面的转发和信任配置。

超过30天未出现的记录会被查询过滤并定期删除；不回填旧日志，地区解析继续暂缓。
