# Tupor 生产部署记录（2026-11-07，2026-11-09 更新桌面/APK 产物）

> **2026-11-09**：桌面 `Tupor Setup 0.1.1.exe` 与 APK `tupor-0.1.1-b3.apk`（`tupor.apk` 同步）
> 已上传到 `/opt/tupor/releases/` 与 `/opt/tupor/download/`；服务端容器已在服务器上从
> `/opt/tupor/src` 重建为 **`tupor:0.1.1`** 并 `docker compose up -d`（服务端代码与 0.1.0 相同，
> 镜像内的前端 dist 是最新一份：应用内登录入口 + 320 档日历修复）。旧镜像 `tupor:0.1.0` 与
> `docker-compose.yml.0.1.0.bak-20261109` 保留可回滚。详见 §9 与 §10。
>
> 本文件只记录**部署事实与操作口径**，不含任何密码、JWT secret 或 SSO client secret。
> 主机凭据、`/opt/tupor/.env` 与 WildAccount `clients.json` 里的 secret 都只在服务器上，权限 600。

## 1. 线上地址

- 应用：`https://tupor.wildcreator.top`
- 认证中心：`https://login.wildcreator.top`
- DNS：Cloudflare 代理（A 记录指向源站 `64.90.0.13`），源站只开 80/443。
- 源站：Ubuntu 22.04，Docker 29.8.2，Nginx 1.30.5（宝塔面板管理既有站点）。

## 2. 目录与容器

| 项 | 值 |
| --- | --- |
| 部署目录 | `/opt/tupor` |
| 源码快照 | `/opt/tupor/src`（构建用，不含 node_modules/.git） |
| 数据卷 | `/opt/tupor/data` → 容器 `/app/data` |
| 备份 | `/opt/tupor/backups`，每日 03:30 由 `/opt/tupor/backup.sh` 生成，保留 7 天 |
| 容器 | `tupor`，镜像 **`tupor:0.1.1`**（2026-11-09 重建；旧 `tupor:0.1.0` 保留可回滚），`restart: unless-stopped` |
| 端口 | `127.0.0.1:4310 -> 4310`（不暴露公网） |
| 网络 | 默认 bridge + 既有 `workspace1_default`（用于访问 `wildaccount:4000`） |
| 健康检查 | 镜像内 `curl /api/health`，`docker inspect` 应为 `healthy` |

## 3. 环境变量（`/opt/tupor/.env`，600）

键名与缺省口径见 `apps/server/src/config.ts` 与 `docs/DEPLOY.md` §2。生产实际值只列非敏感项：

```ini
NODE_ENV=production
PORT=4310
DATA_DIR=/app/data
WEB_DIST_DIR=/app/apps/web/dist
SSO_BASE_URL=http://wildaccount:4000
SSO_CLIENT_ID=tupor
ACCESS_TTL=15m
REFRESH_TTL_DAYS=60
RL_SSO=6
RL_GENERAL=120
TRUST_PROXY_HOPS=2
ALLOWED_ORIGINS=https://tupor.wildcreator.top
```

`SSO_CLIENT_SECRET` 与 `JWT_SECRET` 只存在该文件里；不要写进仓库、日志或聊天记录。
`SSO_BASE_URL` 用容器网络里的 `wildaccount:4000` 做**服务端换码**；浏览器侧仍由构建期
`VITE_SSO_BASE=https://login.wildcreator.top` 跳转。

## 4. 镜像构建

```bash
cd /opt/tupor/src
DOCKER_BUILDKIT=0 docker build -f deploy/Dockerfile \
  --build-arg VITE_SSO_BASE=https://login.wildcreator.top \
  --build-arg VITE_SSO_CLIENT_ID=tupor \
  -t tupor:0.1.0 .
cd /opt/tupor && docker compose up -d --force-recreate tupor
```

`VITE_SSO_BASE` / `VITE_SSO_CLIENT_ID` 两个都必须给：缺任一个 Dockerfile 会按设计 `exit 1`，防止把登录地址烤成 localhost。
`VITE_VAPID_PUBLIC_KEY` 可选，但浏览器通知要用就必须给，且与服务器 `.env` 的 `VAPID_PUBLIC_KEY` 是同一枚。

## 5. Nginx 与证书

- vhost：`/www/server/panel/vhost/nginx/tupor.wildcreator.top.conf`
- 证书：`/www/server/panel/vhost/cert/tupor.wildcreator.top/{fullchain,privkey}.pem`
- 签发：`acme.sh`（Let's Encrypt，webroot `/www/wwwroot/tupor-acme`），已安装自动续期 cron；
  `acme.sh --list` 里应有 `tupor.wildcreator.top`，续期后执行 `nginx -s reload`。
- 反代：`proxy_pass http://127.0.0.1:4310`，`client_max_body_size 8m`，`X-Forwarded-Proto https`。
- 80 只保留 ACME 路径，其余 301 到 HTTPS。
- Cloudflare 侧 SSL 模式为 Full/Full(strict) 均可（源站是 Let's Encrypt 公共证书）。

## 6. WildAccount 接入

`tupor` 客户端已写入 `/opt/wildcommunity/workspace2/server/clients.json`（追加，未改其他条目；
写前备份 `clients.json.bak-tupor-*`）：

- `id`: `tupor`
- `name`: `Tupor`
- `redirectPrefix`: `https://tupor.wildcreator.top/`
- `homeUrl`: `https://tupor.wildcreator.top/`
- `secret`: 随机 32 字节 hex，已同步到 `/opt/tupor/.env` 的 `SSO_CLIENT_SECRET`

WildAccount 每次请求都重读 `clients.json`，所以**没有重启认证中心**。
验证方式：向 Tupor 的 `/api/sso/exchange` 提交一个假 code，得到 400「授权码无效或已过期」
（说明 Tupor→WildAccount 的 client 凭据已通过；若 secret 错会是 502「应用凭据校验失败」）。

## 7. 日常运维

```bash
cd /opt/tupor
docker compose ps
docker logs --tail 100 tupor
curl -s https://tupor.wildcreator.top/api/health
/opt/tupor/backup.sh && ls -lh /opt/tupor/backups
```

更新版本：重新上传源码 → 重跑第 4 节构建 → `docker compose up -d --force-recreate tupor`。
回滚：保留旧镜像 tag（如 `tupor:previous`）并改 compose 的 `image` 后 recreate。

## 8. 验收状态（2026-11-07）

- `https://tupor.wildcreator.top/`：200，CSP/HSTS/`X-Frame-Options` 等安全头齐全。
- `/api/health`：`{"ok":true,"db":"up","user_version":4}`，容器 `healthy`。
- `/api/me` 未登录：401 `AUTH_EXPIRED`；未知 `/api/*`：404 `SERVER`；SPA 回退 `/today`：200。
- 登录跳转：浏览器从 Tupor 点登录 → `login.wildcreator.top/login.html?next=/authorize...`，client `tupor` 被接受。
- 假 code 兑换：400「授权码无效或已过期」→ SSO client 凭据正确。
- 容器重启后数据文件仍在；`restart: unless-stopped`；备份脚本实跑生成 152K 的 sqlite。
- **真实登录已验**（2026-11-07）：临时账号 `tuporsmoke` 走完 `/login → WildAccount 登录 → 同意授权 → /auth/callback → /today`，
  拿到 `tupor_at`/`tupor_rt`，`/api/me` 200，`POST /api/auth/refresh` 200，`POST /api/sync/push` 200（accepted list+task），
  `pull` 能读回、刷新后 UI 显示任务。测试完已删除该账号与全部任务/清单/会话（Tupor `users=0`，WildAccount 恢复 6 位用户）。
- **仍欠**：Windows 上真双击安装、真更新、真 SMTP、通知外观；本机执行未签名安装器被策略拦住。

## 9. Windows 安装包（Linux/Wine 构建）

本机 Windows 执行 NSIS 中间安装器会被环境拦住（`ERR_ELECTRON_BUILDER_CANNOT_EXECUTE`，手动 `/S` 也挂起），
所以安装包在**服务器**的 `electronuserland/builder:wine` 容器里构建，不依赖 Windows 桌面：

```bash
docker run --rm -v /opt/tupor/src:/project -v /opt/tupor/out-desktop:/output -w /project \
  -e ELECTRON_MIRROR=https://cdn.npmmirror.com/binaries/electron/ \
  -e ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ \
  electronuserland/builder:wine bash -lc \
  "npm run build:desktop && npm run build && npx electron-builder --win nsis \
   --config apps/desktop/electron-builder.yml --config.directories.output=/output"
```

- 产物：`Tupor Setup 0.1.0.exe`（118MB）、`.blockmap`、`latest.yml`。
- 已发布到 `/opt/tupor/releases/`，对应 `https://tupor.wildcreator.top/releases/`；
  nginx 的 `/releases/` 是静态 alias，不走 SPA 回退。
- 本机把三件产物与 `win-unpacked/resources` 拉回 `out/` 后，`npm run verify:desktop` **23/23**。
- **2026-11-09 新增并已上传**：Wine 容器构出 `Tupor Setup 0.1.1.exe`（121,622,848 字节，
  sha256 `ed1e2e43…732d71`）+ `.blockmap` + `latest.yml`，`verify:desktop` 23/23；
  三件已放进 `/opt/tupor/releases/`，公开地址
  `https://tupor.wildcreator.top/releases/Tupor%20Setup%200.1.1.exe`，`latest.yml` 已是 0.1.1
  （旧 0.1.0 三件保留，旧 `latest.yml` 备份为 `latest.yml.0.1.0.bak-20261109`）。
  这一版把登录改成应用内窗口，并补了 NSIS 的 `tupor://` 协议注册（`apps/desktop/build/installer.nsh`）。
- **2026-11-13 真安装复验失败（未归因，风险最高）**：在本机（Windows 11 26300）上，0.1.1 安装包
  `/S` 静默跑退出码 0 但一个文件都不落（`%LOCALAPPDATA%\Programs\Tupor`、卸载项、`tupor://` 键全都没有）；
  不带 `/S` 跑会显示「Tupor 安装」窗口并停在「正在安装, 请稍后…」，5 分钟以上不落文件、无子进程、CPU 几乎不动。
  **同一个 0.1.0 安装包行为完全相同**，所以不是 0.1.1 的回归，而是"安装器在本机环境里跑不动"。
  已排除：目录可写、非管理员、Smart App Control 关、Defender 关、安装器依赖的 WMI 查询正常、包体完整
  （size/sha512 与 `latest.yml` 一致）。**上线前必须在标准 Windows 10/11 上真装一次**；
  详见 README §9.4 第 2 条。
- **2026-11-13 兜底分发：Windows 便携包（zip）**。`win.target` 现在同时产 `nsis` 与 `zip`；
  `Tupor-0.1.1-win.zip`（154,774,612 字节，sha256 `cb8a85a3…675881`）放在
  `/opt/tupor/download/`，公开地址
  `https://tupor.wildcreator.top/download/Tupor-0.1.1-win.zip`，稳定别名
  `https://tupor.wildcreator.top/download/tupor-portable.zip`（服务器上是硬链接，同一份字节）。
  解压即用（`Tupor.exe` 在压缩包根目录）。**已实测**：解压后主窗口起得来、点登录打开应用内窗口到
  `login.wildcreator.top`、主窗口保持可响应。三条代价：不写注册表（浏览器点 `tupor://` 不会唤起）、
  不进开始菜单/卸载列表、**不参与自动更新**（`electron-updater` 在 Windows 只认 NSIS 那一份）。
- 注意：`/opt/tupor/src` 里若留着旧的 `*.tsbuildinfo`，容器里的 `tsc -b` 会误判“已构建”而跳过 `dist`，
  vite 随后报 `@tupor/core/sync/engine` 解析失败；构建前 `find /opt/tupor/src -name '*.tsbuildinfo' -delete`。

## 10. 手机版（PWA + Android APK）

- **PWA**：直接打开 `https://tupor.wildcreator.top`，浏览器菜单「添加到主屏幕」即可；数据与服务端同一套。
- **Android APK（侧载）**：稳定地址 `https://tupor.wildcreator.top/download/tupor.apk`（现指向 b3；
  `versionCode=3` / `versionName=0.1.1`，7,117,729 字节，debug 签名）。带版本号的
  `https://tupor.wildcreator.top/download/tupor-0.1.1-b3.apk` 是同一份；旧 `tupor-0.1.0-b2.apk` 保留。
  生产 API 地址与 SSO 已烤进包内；下载路径 `Cache-Control: no-store`，不会再把旧包缓存给你。
  安装时允许「未知来源」；包名 `top.wildcreator.tupor`。
  **2026-11-09 新增 b3 并已上传**：`tupor-0.1.1-b3.apk`（`versionCode=3` / `versionName=0.1.1`，
  7,117,729 字节，sha256 `84e2cedc…ece02`；`VITE_API_BASE=https://tupor.wildcreator.top`、
  `VITE_SSO_BASE=https://login.wildcreator.top`、`VITE_SSO_CLIENT_ID=tupor`、线上那枚
  `VITE_VAPID_PUBLIC_KEY` 都已烤入）。登录改成**应用内 WebView**（`AuthWebViewActivity`），
  不再跳外部浏览器。公开地址
  `https://tupor.wildcreator.top/download/tupor-0.1.1-b3.apk`；`tupor.apk` 已同步指向 b3，
  旧 `tupor-0.1.0-b2.apk` 保留（另有一份 `.bak-20261109`）。两份下载都是 `Cache-Control: no-store`。
  构建前必须设 `VITE_API_BASE` / `VITE_SSO_BASE`，`npm -w @tupor/android run sync` 会先跑
  `tools/check-native-env.mjs`，缺一个就退出 1，不再产出“没有配置 API 地址”的 apk。
- APK 内的端上闹钟（`@capacitor/local-notifications`）负责已安装应用的到点提醒；
  后台推送走 **UnifiedPush**（ntfy 作为 distributor，FluffyChat 同款）：APK 自动发现/绑定，端点按用户隔离。
- 重新构建（Windows 本机）：
  ```bash
  cd apps/android
  VITE_API_BASE=https://tupor.wildcreator.top \
  VITE_SSO_BASE=https://login.wildcreator.top \
  VITE_SSO_CLIENT_ID=tupor \
  npm run sync && npm run apk
  ```
  构建前设 `ANDROID_HOME` 与 `TUPOR_JDK_HOME`（JDK 21）；产物在
  `apps/android/android/app/build/outputs/apk/debug/app-debug.apk`。

## 11. 后台推送：UnifiedPush（2026-11-08）

- **FluffyChat 同款**：APK 内置 UnifiedPush connector；`TuporPushPlugin.register()` 自动列出系统里的
  distributor（装了 ntfy 就优先选 `io.heckel.ntfy`），`saveDistributor` + `register` 后由
  `TuporPushService.onNewEndpoint` 拿到 endpoint。
- JS 把 endpoint POST 到 `/api/push/unifiedpush`，服务器按 `user_id` 存进
  `unifiedpush_subscriptions`（`UNIQUE(user_id, endpoint)`，每用户上限 20）。
- 服务端 `unifiedpush-reminder-scheduler` 每 60 秒扫到期提醒，只列**这个用户**的 endpoint 投递；
  `push_outbox.channel='unifiedpush'` 单独记账，成功才写 `sent_at`，失败下一轮补投。
- APK 的 `TuporPushService.onMessage` 直接发系统通知（App 不在前台也能收到），点通知带
  `tupor://task/<id>` 回到任务。
- 实测：临时用户 + 一条到期提醒 + `https://httpbin.org/post` 作为端点 → `push_outbox.sent_at`
  与 `unifiedpush_subscriptions.last_sent_at` 都有值；测试数据随后删除。
- 隔离：没有全局 topic；端点属于一个账号，服务器不会把别人的提醒发到你的设备。
- 边界：需要手机安装 ntfy（或其它 UnifiedPush distributor）；没有 distributor 时手机页会显示
  绑定失败的中文提示，不影响 App 其它功能。

## 12. 用户自定义 SMTP（2026-11-08）

- 设置页 `/settings` 的「邮件提醒 · 自定义 SMTP」卡：主机、端口、465 隐式 TLS、用户名、密码、发件人；
  默认收起，点「配置」才展开（避免设置页一打开就多发一次请求）。
- 密码落库是 AES-256-GCM 密文（`services/smtp-secret.ts`，密钥由 `JWT_SECRET` 派生）；GET 只回
  `hasPassword`，密码永不回显。用户名清空 = 匿名中继，旧密码一起清掉。
- 保存后 `mail-reminder-scheduler` 按 `user_id` 读这套 SMTP 发到期邮件提醒；没有用户配置时回落到
  服务器全局 `SMTP_*`（老部署兼容），两者都没有就留在库里等配置。
- `POST /api/me/smtp/test` 发一封测试信到当前账号邮箱；`DELETE /api/me/smtp` 删除配置。
- 实测：容器网络里的 mock SMTP（`smtpmock:2525`）→ 测试信 200、`From: Tupor <no-reply@example.com>`；
  一条 `channel=email` 的到期提醒被调度器发出，`reminders.delivered_at` 写入；测试数据与 mock 已删。
- 边界：真实第三方 SMTP 的 STARTTLS/证书/退信/速率限制要你自己的服务商验证；本机只验了协议与调度链。

## 13. 浏览器通知（Web Push / VAPID）

- 服务器 `.env` 已配 `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT=mailto:admin@wildcreator.top`；
  私钥只在服务器，不写入仓库。
- 镜像构建时必须带 `--build-arg VITE_VAPID_PUBLIC_KEY=<同一枚公钥>`（Dockerfile 已支持，选填但浏览器通知要用）；
  当前线上产物已确认包含该公钥。
- 设置页「浏览器通知」不再显示「本站没有配置推送公钥」，而是「未开启 / 开启浏览器通知」。
- 无头 Chromium 里 `Notification.permission` 被浏览器强制为 `denied`，所以“真弹窗 + 真订阅”这一格没法在本机
  无头环境验收；服务器 VAPID 配置、前端公钥与订阅入口已就绪，需要你在真实浏览器点一次「开启浏览器通知」。
