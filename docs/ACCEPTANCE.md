# Tupor 上线验收清单（外部环境）

> 这份清单只列**必须在你自己的服务器 / 域名 / 账号上做**的动作。本机已经验过的格子见
> `README.md` §4、§5、§9.4；这里每条都给了命令、期望输出和失败时先看哪里。
> 不要在这里贴密钥明文；`/opt/tupor/.env` 用 `chmod 600`，只在本机编辑。

## A. 域名与证书

- [ ] A 记录：`nslookup tupor.wildcreator.top` 出服务器公网 IPv4。
- [ ] 80 端口可达：`curl -I http://tupor.wildcreator.top` 能连上（证书前先有 80）。
- [ ] 安装 nginx 与站点配置（`deploy/nginx-tupor.conf` → `/etc/nginx/sites-available/tupor`，软链到 `sites-enabled`）。
- [ ] `sudo nginx -t` 通过；`sudo systemctl reload nginx`。
- [ ] `sudo certbot --nginx -d tupor.wildcreator.top` 成功；`curl -I https://tupor.wildcreator.top` 返回 200/302 且证书有效。
- [ ] 回看模板：`grep client_max_body_size /etc/nginx/sites-available/tupor` 仍是 `8m`（certbot 不该动它，但要看一眼）。
- [ ] 续期演练：`sudo certbot renew --dry-run`。

## B. WildAccount 接入应用

- [ ] `https://login.wildcreator.top` → 管理 → 接入应用 → 新增：
  - `id=tupor`
  - 回调前缀 `https://tupor.wildcreator.top/`
  - 主页 `https://tupor.wildcreator.top/`
- [ ] 记下只显示一次的 `secret`，填进 `/opt/tupor/.env` 的 `SSO_CLIENT_SECRET`。
- [ ] 本地开发再注册 `tupor-dev`，回调前缀 `http://localhost:5173/`（手工登录才需要）。
- [ ] 验证：浏览器打开 `https://tupor.wildcreator.top` → 点登录 → 认证中心 → 回跳 `/auth/callback` → 点「用这个账号登录」→ 进今日。

## C. 服务器目录与 `.env`

```bash
sudo mkdir -p /opt/tupor/data
sudo cp deploy/docker-compose.yml deploy/.env.example /opt/tupor/
sudo cp /opt/tupor/.env.example /opt/tupor/.env
sudo chmod 600 /opt/tupor/.env
sudo vi /opt/tupor/.env
```

- [ ] 必填且不能留空：`SSO_CLIENT_SECRET`、`JWT_SECRET`（`openssl rand -hex 32`）、`SSO_CLIENT_ID=tupor`、`SSO_BASE_URL=https://login.wildcreator.top`。
- [ ] `NODE_ENV=production`、`PORT=4310`、`DATA_DIR=/app/data`、`WEB_DIST_DIR=/app/apps/web/dist`。
- [ ] 可选邮件：`SMTP_HOST` / `SMTP_FROM`（以及 `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS`），并 `npm install nodemailer` 进运行镜像或按 §12 的方式提供；不配则邮件通道停摆，不崩。
- [ ] 可选推送：`VAPID_*` 三枚（`node tools/make-vapid.mjs` 生成），前端构建期 `VITE_VAPID_PUBLIC_KEY` 要同值。
- [ ] `ALLOWED_ORIGINS` 只在装 apk 时需要（本机 WebView 实测 `https://localhost`）；纯 Web 部署留空。

## D. 镜像与启动

```bash
# 构建机（有 docker 引擎）
docker build -f deploy/Dockerfile \
  --build-arg VITE_SSO_BASE=https://login.wildcreator.top \
  --build-arg VITE_SSO_CLIENT_ID=tupor \
  -t tupor:0.1.1 .
docker save tupor:0.1.1 | ssh <服务器> docker load

# 服务器
cd /opt/tupor && docker compose up -d && docker logs -f tupor
```

- [ ] 日志第一行是「Tupor 服务已启动 http://localhost:4310（production）」。
- [ ] `curl -s http://127.0.0.1:4310/api/health` → `{"ok":true,"db":"up","user_version":N}`。
- [ ] `docker inspect --format '{{.State.Health.Status}}' tupor` → `healthy`。
- [ ] 登录 → 建一条任务 → 刷新仍在 → 等 2 秒看同步状态不再「待同步」→ 设置页用量从 `1 / 20000` 开始。
- [ ] `docker compose restart` 后任务仍在。
- [ ] 413 定位：DevTools 看响应 `Content-Type`，`text/html` 是 nginx、`application/json` 是应用。

## E. 桌面版（Windows）

- [ ] 在有签名证书或允许执行未签名安装器的机器上跑 `npm run dist:desktop`；产物 `out/Tupor Setup 0.1.0.exe`、`latest.yml`、`.blockmap`。
- [ ] `npm run verify:desktop` 23/23。
- [ ] 双击安装 → 装进 `%LOCALAPPDATA%`；浏览器点 `tupor://auth#…` 能拉起应用。
- [ ] 登录后退出/重开仍是登录态；断网改 10 条 → 联网 → Web 端全部一致。
- [ ] 托盘：显示主窗口 / 快速添加（`Ctrl+Alt+N`）/ 检查更新 / 退出。
- [ ] 把 `latest.yml`、Setup exe、`.blockmap` 放进 `https://tupor.wildcreator.top/releases/`；旧版本点「检查更新」能收到新版本号。

## F. 邮件通道

- [ ] 配好 SMTP 后建一条 `channel='email'` 的到期提醒；等一轮扫描（≤60 秒）收到信。
- [ ] 再等一轮不重发；服务器重启后也不重发（`delivered_at` 台账）。
- [ ] 故意把 SMTP 密码写错：日志有中文错误、`delivered_at` 不写、下一轮继续重试。

## G. Android（侧载）

- [ ] `npm -w @tupor/android run apk` 产出 apk；`adb install -r` 成功。
- [ ] 首次登录走系统浏览器 → `tupor://auth` 回应用 → 进 `/today`。
- [ ] 飞行模式新建一条 → 关网重开应用仍可见 → 恢复网络同步到 Web。
- [ ] 设置账号时区（例如 `America/New_York`）→ 小组件快照 `timezone` 跟着变。
- [ ] 系统分享一段文字到 Tupor → 确认屏 → 确认后服务器多一条。
- [ ] 到点提醒真弹一次（本地通知）；通知点击能回到任务。

## 失败时先看哪里

| 现象 | 先看 |
| --- | --- |
| 登录页点了没反应 / 回跳后又回登录页 | 是否 HTTPS；两枚 cookie 是否被 `Secure` 丢掉（README §3） |
| 502 / 认证中心英文错误 | `redirectPrefix` 是否逐字匹配；`SSO_CLIENT_ID` 前后端是否同值 |
| 全站 404 JSON | nginx `proxy_pass` 是否多写了结尾 `/` |
| 413 | 先看响应 `Content-Type` 分清 nginx 还是应用 |
| 桌面点登录没反应 | 是否 `tupor://` 注册成功；`/auth/native/start` 是否在 `ALLOWED_ORIGINS` |
| 同步一直「待同步」 | `/api/sync/push` 的响应体 `rejected` / `blocked`；配额墙 `limit_kind` |
| 邮件不发 | `SMTP_*` 是否成套；`nodemailer` 是否在运行镜像里；日志那句中文 |
