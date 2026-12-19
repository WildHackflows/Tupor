# Tupor 上线手册（docs/DEPLOY.md）

> 目标：把 `tupor.wildcreator.top` 跑起来，并且让**任何一个具体故障都能被追溯到某一格配置**。
> 本手册里每一处涉及应用的数字都不是抄来的，后面都跟着 `文件:行`；行号会漂，所以每条都能用
> `grep` 复验。与 `deploy/nginx-tupor.conf`、`deploy/.env.example`、`deploy/Dockerfile`、
> `deploy/docker-compose.yml` 配着读。

---

## 0. 先读这一节：这份手册自身的验证边界

这台开发机的**宿主**没有 nginx（`sudo nginx -t`、`systemctl reload nginx` 只能在服务器上做），
但**容器里的真 nginx 现在本机跑得动**：`npm run smoke:nginx` 就是它（`nginx:alpine`，九条断言，2026-10-05 全过，见 §11-⑧）。
docker 引擎 2026-10-05 起过一次（Docker Desktop，Linux 引擎 29.8.0，那 16 格的实测结果见 README §9.2），但那是**引擎 + 守护进程出得了网**才行 ——
本轮代理停摆时它连 `docker pull` 都发不出去。下面凡是"需要引擎"的那几格都把前置写清了。所以：

| 能在这台机器上跑的 | 跑不了的（必须到服务器上第一次执行） |
| --- | --- |
| `node tools/validate-nginx-template.mjs` 加上 **`npm run smoke:nginx`**（真 nginx 下的模板与反代链路）—— `deploy/nginx-tupor.conf` 的结构校验（括号配对、指令收尾、`server` 块数量、`listen`/`server_name` 出现次数、请求体限制与源码那个字节数是否同值、`proxy_pass` 端口与 `config.ts` 的 `DEFAULT_PORT` 是否同值……） | 宿主那份 `nginx -t`、`systemctl reload nginx`、`certbot --nginx`（容器里这份 `-t` 已经由 `smoke:nginx` 代跑，见 §11-⑧） |
| `node tools/validate-docker-artifacts.mjs` —— Dockerfile/compose/.env.example/.dockerignore 的 24 条静态护栏 | `docker build`、`docker compose up`、`docker save/load`、容器 health 转 green —— **2026-10-05 在有引擎且能出网的那一轮全部实跑过**（README §5.6），
  但前置不只有"有引擎"：守护进程出不了网时 registry 请求全拒，这一栏就又回到跑不了（本轮就是） |
| `node tools/validate-env-surface.mjs` —— 服务端配置面的 11 条三方对齐（`config.ts` 读的环境变量 ↔ 两份 `.env.example` ↔ 下面 §2 那张表；外加「每个 `ServerConfig` 字段都有生产读者」与「表里每行的 `config.ts:行号` 指向写着那个键的那一行」） | 线上那台机器实际生效的环境变量取值（`.env` 是 600 的私有文件，本机没有） |
| 九项门禁 + `npm run test:e2e`（真 Chromium，跑的是生产 dist）+ `npm run smoke:nginx` | iOS/Safari、Firefox/WebKit 两个 project（未启用） |

**因此 §1 里凡带「现象」的句子，都是从代码与已有用例推出来的陈述，不是实测记录。** 唯一算实测的是
`deploy/nginx-tupor.conf` 的结构与 `docs/DEPLOY.md` 的跨文件一致性（靠上面那两个 `tools/` 校验器），
以及 §4 的限流分桶与 §5 的 413 归类（本机用 express + 真 `packages/core/dist` 跑过探针，
脚本 `.superpowers/sdd/2026-09-30-tupor-p1/probe-r46-claims.cjs` 与 `probe-xff-spoof.cjs`）。
第一次在真 nginx / 真 docker 上跑出来的差异，请回填进 §11。

---

## 1. 只有你本人能做的事（按顺序，做完打勾）

每一条都是「做什么 / 在哪做 / 错了会看到什么现象」。前四条不在本仓，本仓的代码帮不了你。

### 1.0 [x] 前端构建期参数：`deploy/Dockerfile` 已加两个 ARG（控制器本轮闭合）

**这一条在 Task 35 交付时是未闭合的阻塞项，现已修好；留在这里是因为它的机理（构建期烤死、运行期改不动）会影响下面每一条路径。**

- 事实：前端跳去认证中心用的两个值是**构建期**烧进 `apps/web/dist` 的，不是运行期读的 ——
  `apps/web/src/env.ts:10-11` 读 `import.meta.env.VITE_SSO_BASE` / `VITE_SSO_CLIENT_ID`，
  没给或空串就取缺省 `http://localhost:4000` 与 `tupor-dev`；`LoginView.vue:7` 把它们交给
  `startLogin()`，`lib/sso.ts:125` 当场拼出授权页 URL。
- 事实：根 `.dockerignore` 把 `.env`、`.env.*`、`**/.env.*` 全挡在构建上下文之外（只放行 `!deploy/.env.example`），
  所以"在宿主机放一份 `apps/web/.env.production`"这条退路本来就是堵的 —— 那是对的，别去开它。
- **已做的修复**（控制器，本轮）：build 阶段加了 `ARG VITE_SSO_BASE` / `ARG VITE_SSO_CLIENT_ID` + `ENV` 透传，
  并且**缺任一个就 `exit 1` 构建失败**，不再让"构建成功、health 绿、点登录跳 localhost:4000"这种错走到线上。
  护栏：`tools/validate-docker-artifacts.mjs` 新增 `dockerfile:build-stage-requires-vite-sso-args`
  （由 `apps/server/test/docker-deploy.test.ts` 的 id 名单钉着，摘掉检查用例就红）。
- **正确的构建命令**（`npm run docker:build` 不传参数，会刻意失败并打印这条，这是设计）：
  ```bash
  docker build -f deploy/Dockerfile \
    --build-arg VITE_SSO_BASE=https://<认证中心地址> \
    --build-arg VITE_SSO_CLIENT_ID=<在认证中心注册的 client_id> \
    -t tupor:0.1.1 .
  ```
- **验证判据（别用错的那一种）**：产物里**搜不到** `tupor-dev` 不是有效信号 —— 兜底字面量作为 `pick()` 的第二个参数
  永远在 bundle 里。可靠的判据是**你注入的那个值出现在产物里**：
  ```bash
  grep -rl "https://<认证中心地址>" apps/web/dist/assets/ | head
  ```
  本机实测：不带变量构建 → 命中 `localhost:4000`；带 `VITE_SSO_BASE=https://sso.example.test` 构建 → 该域名出现在
  `LoginView-*.js` 里（同时 `tupor-dev` 那一份兜底也还在，这正是上面那句话的意思）。
- 裸机路径（§7）**同样**要在构建 web 前导出这两个变量，它没有这个洞的说法只对"文件不在镜像里"而言。

### 1.1 [ ] DNS：给 `tupor.wildcreator.top` 加 A 记录

- 做什么：在域名托管那边（wildcreator.top 的 DNS 控制台）加一条 **A 记录**，
  名字 `tupor`，值 = WildCommunity 服务器的公网 IPv4。
- 在哪做：域名服务商控制台，不在服务器。
- 怎么确认：`nslookup tupor.wildcreator.top` 或 `dig +short tupor.wildcreator.top` 出那个 IP。
- 错了会看到什么现象：
  - A 记录没生效就往下走 → `curl` 报 `Could not resolve host`；浏览器是 `ERR_NAME_NOT_RESOLVED`。
  - 指错 IP → 证书签不下来（下一步），因为 http-01 挑战打不到你那台 nginx。
  - 只加了 A 没加 AAAA 而 `nginx-tupor.conf` 里那行 `listen [::]:80;` 被打开 → `nginx -t` 直接失败：
    `socket() [::]:80 failed (97: Address family not supported by protocol)`，reload 整个不生效
    （模板里这一行默认是注释掉的）。

### 1.2 [ ] 服务器目录与数据目录

- 做什么：
  ```bash
  sudo mkdir -p /opt/tupor/data
  sudo cp deploy/docker-compose.yml deploy/.env.example /opt/tupor/
  sudo cp /opt/tupor/.env.example /opt/tupor/.env   # 下一节再填
  ```
- 在哪做：服务器（走 docker 时）。
- 错了会看到什么现象：
  - 忘了 `cp .env` → `docker compose up -d` 报 `env_file ./.env` 读不到（compose 是相对**它自己所在目录**解析那个 `./`，
    不是你敲命令的目录）。
  - `data` 目录属主不对：容器目前以 **root** 运行（Dockerfile 没写 `USER`），应用建目录时用的是
    `mode: 0o700`（`apps/server/src/db/connection.ts:50`）。Linux 上写不进去时现场是启动就抛
    `SqliteError: unable to open database file`，进程退出、容器反复重启。
  - 数据目录落在别处：`DATA_DIR` 没设时从 `dist/` 跑的默认值是 `<server 包目录>/../data`
    （`dataDir` 在 `apps/server/src/config.ts:11`，它拼的 `HERE` 在 `config.ts:6`），在镜像里就是 `/app/apps/server/data` ——
    **那是一个不在数据卷上的镜像内路径，容器一重建任务就没了**。compose 与 Dockerfile 都显式给了 `/app/data`，
    两处的右边必须一字不差（`validate-docker-artifacts.mjs` 里钉着这条）。

### 1.2.1 [ ] 要开浏览器通知（Web Push）：生成 VAPID 并把四枚键贴进 `.env`

- 做什么（本机跑，不联网，只有你本人能把私钥放进那一台机器的 `.env`）：
  ```bash
  node tools/make-vapid.mjs --subject "mailto:你真有人看的地址"
  ```
  它打印一对 P-256 凭据并附一段"贴进 `.env` 即可"的成品（服务器三枚 + 前端一枚），
  三条自证断言跑在它自己里面：公钥必须是 65 字节未压缩点（`0x04` 开头）、私钥折出来必须是 32 字节的裸 d、
  两枚必须真配对。为什么值得强调裸 d：`web-push` 的签名只认 32 字节那一形态，喂 PKCS#8 DER 得到的是
  `Vapid private key should be 32 bytes long when decoded`，而那句错要到**第一次真投递**时才冒出来 ——
  输出错的形态等于让整套推送静默失效。
- 在哪做：`.env` 边上当场跑；私钥**永不进仓、不进镜像、不进日志**（spec §12 第二条，`push/channels.ts` 的 `scrub()` 守的就是这一格）。
- 贴完之后必须做的那一件事：前端那一枚 `VITE_VAPID_PUBLIC_KEY` 是**构建期烤进 dist** 的，
  所以换了公钥要重新构建前端；否则订阅动作拿的是旧键，现场是"设置页点了开启、一条也收不到"。
- 上线前本机就能验通的那一条：`npm run smoke:push` —— 真服务器 + 真 SQLite + 本地假 endpoint，
  把发出去的那一发用订阅方密钥**独立**解回明文并验 VAPID 签名（不需要外网、不需要真浏览器，见 README §4）。
- **一条现在就该知道的边界（2026-10-05 实测）**：`deploy/Dockerfile` 目前只接两枚构建参数
  （`ARG VITE_SSO_BASE` / `ARG VITE_SSO_CLIENT_ID`，见 §1.0），**没有第三枚** `VITE_VAPID_PUBLIC_KEY`。
  所以走 docker 那条路时前端拿不到公钥，设置页那一格会显示"本站没有配置推送公钥"，
  服务器侧的推送照旧能发（台账、开关、去重都在服务器），只是**浏览器侧没人订阅**。
  要闭合就是给 Dockerfile 加第三枚 ARG + 把 `--build-arg` 传下去，那属部署产物那一族（有 23 条静态护栏与
  `smoke:docker` 管着），本期没做，交控制器排期。裸机那条路（§7）不受影响：`npm run build` 之前导出那枚环境变量即可。

### 1.3 [ ] 证书：`certbot --nginx -d tupor.wildcreator.top`

- 做什么：先装 nginx 与站点配置（§1.5 可以先只放 80 那块），再跑
  ```bash
  sudo certbot --nginx -d tupor.wildcreator.top
  ```
- 在哪做：服务器上，`sudo`。
- 错了会看到什么现象：
  - DNS 没指对 → certbot 报 http-01 challenge failed（`Invalid response from ...`）。
  - 80 那块里没有 `location /.well-known/acme-challenge/`，或者它排在通配 301 **之后** → 挑战被 301 到 https，
    certbot 拿不到文件。**更坏的是第一次签成功、两个月后自动续期静默失败**，用户看到的是
    `NET::ERR_CERT_DATE_INVALID` 才反应过来。模板把顺序写死了并由 `nginx:acme-location-before-redirect`
    那条校验钉住。
  - certbot 跑完后**回来看一眼 `client_max_body_size` 那一行还在不在**：它会改写 443 那块里两行
    `ssl_certificate*`（换成它自己的 `include /etc/letsencrypt/options-ssl-nginx.conf;`），
    正常不会动请求体限制那一行，但"不会动"是我读它的行为推的，不是我验的。
  - 只有 http 没有 https（跳过这一步）→ 见 §3，那是全站最贵的一次「什么都没报错」。

### 1.4 [ ] 在 WildAccount 后台把 Tupor 登记为接入应用（拿 client id / secret）

- 做什么：
  1. 打开 `https://login.wildcreator.top`，用现有账号登录（superadmin 自助，即时生效，不用重启）。
  2. 管理 → 接入应用 → 新增，填：
     - `id=tupor`
     - `name=Tupor`
     - 回调前缀 = `https://tupor.wildcreator.top/`
     - 主页 = `https://tupor.wildcreator.top/`
  3. 提交后页面上那枚 `secret` **只显示一次** —— 立刻填进 `/opt/tupor/.env` 的 `SSO_CLIENT_SECRET`。
  4. 本地开发再注册一条：`id=tupor-dev`，回调前缀 `http://localhost:5173/`。
- 为什么是「前缀」：回跳地址是浏览器当场拼的 ——
  `${location.origin}/auth/callback`（`apps/web/src/lib/sso.ts:99`，那个路径常量在 `:21`），
  上游拿它与你注册的 `redirectPrefix` 做起头比对（无 PKCE、`startsWith` 明文比对，
  这是 `apps/web/src/lib/sso.ts:6-8` 记录的上游事实）。**本仓验不了上游那侧的比对逻辑**，
  所以这里只保证「本仓一定拼出 `https://<域名>/auth/callback`」这一半。
- 错了会看到什么现象（四种，分别指向不同格）：

  | 你搞错了什么 | 现场 |
  | --- | --- |
  | 回调前缀与实际 origin 差一个字（比如少 `/`、写成 `http://`、域名拼错） | 点「登录」跳到认证中心后**它直接给一句英文错误**，回不到 Tupor |
  | `SSO_CLIENT_ID`（服务端环境）与 dist 里烤进去的那一份不同值 | 同样在认证中心那一侧被拒（未知应用），Tupor 服务器不产生任何日志 |
  | `SSO_CLIENT_SECRET` 填错 / 少一个字符 | 授权码拿到了、点了「用这个账号登录」，界面显示**「应用凭据校验失败，请联系管理员检查 client_id 与 client_secret」**（HTTP 502 + `code:'SERVER'`，出自 `apps/server/src/services/sso-client.ts:96` 与 `routes/sso.ts:41`）。故意报 502 不报 401：让运维读，而不是把用户支到登录页原地转圈 |
  | `SSO_CLIENT_SECRET=` 留空 | **进程根本起不来**：`config.ts:198` 那一格没有缺省值，`pick()` 直接抛中文「启动失败：环境变量 SSO_CLIENT_SECRET 未设置」，容器表现为反复重启、`docker logs tupor` 第一行就是这句 |

- P2/P3 才需要的东西：`tupor://` 深链回调**走不了这个后台**，届时手工编辑认证中心那侧的
  `server/clients.json`（那是 bind mount，保存即热生效，不用重启容器）。P1 用不到。

### 1.5 [ ] Nginx：把 `deploy/nginx-tupor.conf` 放上去

- 做什么：
  ```bash
  sudo cp deploy/nginx-tupor.conf /etc/nginx/sites-available/tupor
  sudo ln -s /etc/nginx/sites-available/tupor /etc/nginx/sites-enabled/tupor
  sudo nginx -t && sudo systemctl reload nginx
  ```
- 在哪做：服务器。模板里的域名是 `tupor.wildcreator.top`，换域名要同时改
  `server_name`（两处）与证书路径里那一格 `live/<域名>/` ——
  校验器 `nginx:cert-domain-matches-server-name` 会在本地就抓住这种不一致。
- 错了会看到什么现象：
  - `nginx -t` 报 `unknown directive "http2"` → 你的 nginx 早于 1.25.1，而模板被改成了独立指令写法；
    换回模板默认的 `listen 443 ssl http2;`（新版上它只打一句 deprecation warning，配置照旧生效）。
  - `connect() failed (111: Connection refused)` 而浏览器收到 502 → 容器没起来，或
    `proxy_pass` 的端口不是应用真正监听的那个（模板里那格 = `apps/server/src/config.ts:5` 的 `DEFAULT_PORT = 4310`）。
  - 全站 404 且响应体是 `{"error":{"code":"SERVER","message":"接口不存在"}}` → `proxy_pass` 被加了 URI 段
    （结尾多写一个 `/`），location 前缀被剥掉了。模板不带 URI，这条由 `nginx:proxy-pass-has-no-uri` 钉住。
  - 满额批次同步失败、nginx access log 里一串 413，但应用日志干干净净 → 请求体限制被谁调小了，见 §5。

### 1.6 [ ] 启动与验收

```bash
cd /opt/tupor
docker compose up -d            # 镜像来自 §6；compose 里没有 build: 段，它不会替你构建
docker logs -f tupor            # 第一行应当是「Tupor 服务已启动 http://localhost:4310（production，反代跳数 1）」
curl -s http://127.0.0.1:4310/api/health   # {"ok":true,"db":"up","user_version":<N>}
docker inspect --format '{{.State.Health.Status}}' tupor   # starting → healthy
```

浏览器验收（这一段就是 spec §12 那条链路的线上版）：

1. [ ] 打开 `https://tupor.wildcreator.top` → 跳登录页，地址栏是 https、锁标在。
2. [ ] 点「登录」→ 到 `login.wildcreator.top` → 授权后回到 `https://tupor.wildcreator.top/auth/callback?...`。
3. [ ] 页面上出现「用这个账号登录」的确认句 —— **必须点它**（这一击是会话固定那条防线的本体，见 §11-④）。
4. [ ] 进今日视图，建一条任务 → 刷新 → 还在。
5. [ ] 等约 2 秒（写盘防抖）后看同步状态：不再是「待同步 N」。
6. [ ] 设置页用量显示 **`1 / 20000`**（任务那一档的上限来自 `apps/server/src/db/connection.ts:9` 的 `QUOTA`）。
7. [ ] 登出 → 再登录 → 任务仍在，且 `docker compose restart` 之后仍在。
8. [ ] DevTools → Network 里翻一眼任何一次 413：`Content-Type` 是 `text/html` 就是 nginx 挡的，
   `application/json` 就是应用挡的（§5 的定位手法）。

---

## 2. 环境变量表（照 `apps/server/src/config.ts` 实测列全，27 键）

`loadConfig`（`config.ts:185`）是全仓唯一读服务端环境变量的地方。**空串与没设同值**（`pick()`（`config.ts:152-157`））：
有缺省的键空串就取缺省；**没有缺省的键空串仍然致命** —— 少一个字符的密钥不算"用缺省值启动"。

| 键 | 出处 | 缺省值 | 留空/设错会怎样 | 上线必须改 |
| --- | --- | --- | --- | --- |
| `NODE_ENV` | `config.ts:169` + `envOf()`（`config.ts:168-173`） | `development`（**没设**时才取） | 只认 `development`/`test`/`production` 三个字面量。`Production`、`prod` **不会静默降级**：`config.ts:172` 直接抛「启动失败：环境变量 NODE_ENV 只能是 development/test/production（当前值：Production）」，进程起不来 | 必须 = `production`（它同时决定 `cookieSecure` 与限流开不开） |
| `PORT` | `config.ts:291` + `portOf()`（`config.ts:286-298`） | `4310`（`DEFAULT_PORT`，`config.ts:5`） | 非法值**回落到 4310 并打一句中文警告**（点名原值与落点）。形状按十进制数字串收：`PORT=431O`（字母 O）、`PORT=0`、`PORT=70000`、`1.5` 都回落并警告，`0x10` 不再被 `Number()` 悄悄变成 16 端口。空串 = 当成没设（不打警告）。仍然**回落而不拒绝**：dev 里端口写错不该让进程起不来 | 通常不改；要改就同步 `nginx-tupor.conf` 的 `proxy_pass` 与 compose 的端口映射 |
| `DATA_DIR` | `config.ts:188`（拼 `dbFile` 在 `config.ts:194`） | `<server 包目录>/../data`（从 `dist/` 跑 = `apps/server/data`） | 空串取缺省。容器里那个缺省**不在数据卷上**（`/app/apps/server/data`）→ 容器重建即丢任务；写错成不可写目录则启动就抛 `unable to open database file` | 必须显式给（Dockerfile 与 `.env.example` 都给了 `/app/data`） |
| `WEB_DIST_DIR` | `config.ts:209` | `<apps>/web/dist` | 空串取缺省；指错时现场是任何非 `/api` 路径得到 404 + 纯文本「前端尚未构建」（`app.ts:87`） | 镜像内已由 Dockerfile 给 `/app/apps/web/dist` |
| `TRUST_PROXY_HOPS` | `config.ts:206` + `hopsOf()`（`config.ts:230-239`） | `1`（= nginx 恰好一跳，也就是 `deploy/nginx-tupor.conf` 那份拓扑） | **0 是合法值**：一个代理都不信，`req.ip` 退回 socket 地址（本机直连调试用它）。只收十进制非负整数串且不得超过 16 —— `0x2`、`1e1`、`' 2'` 一律启动失败（与 `REFRESH_TTL_DAYS` 同一个理由：运维写的与进程用的必须是同一个数）。**改它必须与 nginx 那行追加形态的 `X-Forwarded-For` 成套**，否则 `req.ip` 成了客户端自报值，而 `RL_SSO` 正是按 `req.ip` 分桶 | 前面加了 CDN/LB 就改成真实跳数。判据在 `apps/server/test/trust-proxy.test.ts`，口径在下面 §4 |
| `JWT_SECRET` | `config.ts:204` | 无 | 留空**致命**：「启动失败：环境变量 JWT_SECRET 未设置」 | **必须换掉**（一次性生成，别复用它处的密钥） |
| `SSO_BASE_URL` | `config.ts:196` | `http://localhost:4000` | 空串取缺省 → 服务端会去 localhost 换授权码，现场是「无法连接统一认证中心，请稍后再试」（502，`sso-client.ts:86`）。结尾的 `/` 会被剥掉（同一条 `replace`），所以带不带斜杠都行 | 容器内填 `http://wildaccount:4000`（服务端换码用） |
| `SSO_PUBLIC_BASE_URL` | `config.ts:200` | 空 = 回落到 `SSO_BASE_URL` | **浏览器/手机要打开的认证中心地址**。容器内 `SSO_BASE_URL` 常是 `http://wildaccount:4000`，直接 302 给手机就是 `ERR_NAME_NOT_RESOLVED`。 | 必须 = `https://login.wildcreator.top` |
| `SSO_CLIENT_ID` | `config.ts:201` | 无（空串致命） | 留空起不来；填了但与前端 dist 里烤进去的那份不同值 → 认证中心那侧拒绝（§1.4 表第二行） | 必须 = 后台注册的 `tupor` |
| `SSO_CLIENT_SECRET` | `config.ts:202` | 无（空串致命） | 见 §1.4 表第三/四行 | **必须换掉**（后台只显示一次那枚） |
| `ACCESS_TTL` | `config.ts:189` + `ttlOf()`（`config.ts:265-276`） | `15m` | 只认 `<数字><s\|m\|h\|d>`；`900`、`15min`、`1h30m` 都抛「必须是 <数字><s\|m\|h\|d> 形式的时长」。上界 `1d`（`config.ts:158`），超过就抛。这一个数字同时是 cookie 的 `Max-Age`、响应体的 `expires_in` 与 JWT 的 `exp-iat`（R26-7，只解析一次） | 可不改 |
| `REFRESH_TTL_DAYS` | `config.ts:208` + `positiveIntOf()`（`config.ts:241-250`） | `60` | 只认十进制正整数串（`0x10`、`1e2`、`' 7 '` 一律抛）；上界 `365`。`abc` 会得到启动失败而不是一个 NaN 会话 | 可不改（它是"离线能撑多久不用重新登录"） |
| `RL_SSO` | `config.ts:213` | `6` | 只在 `NODE_ENV=production` 时生效（非生产是 `rateLimit:null`，`config.ts:207-210`）。单位是**每 5 分钟每 IP**（`middleware/security.ts:26` 的 `windowMs`），挂在 `/api/sso/*` 与 `/api/auth/refresh` 上（`app.ts:60`）。超了得 429 | 上线先按默认；前面加了 CDN 就必须重测，见 §4 |
| `RL_GENERAL` | `config.ts:213` | `120` | 同上 5 分钟窗口，挂 `/api/*`（`app.ts:59`）。`/api/health` 排在限流**之前**（`app.ts:53`），所以 Docker 的 HEALTHCHECK 不吃这份预算 | 可不改 |
| `ALLOWED_ORIGINS` | `config.ts:215` + `originList()`（`config.ts:316-340`） | 空（= 不发任何 CORS 头） | **留空就是缺省，而且缺省是对的**：今天整站同源部署，`connect-src 'self'` 之外没有任何跨源面。设了才生效，且只认**精确 Origin**（`https://a.test` 这种形状）—— 写成 `*` 或带路径（`https://a.test/app`）的项会在启动时被**丢掉并点名**，白名单里剩下的还是空，于是现场是"我明明配了却没生效"（那句中文警告就是给这一格准备的）。前缀匹配一律不做：`https://localhost` 若做前缀就会放行 `https://localhost.evil.test` | 只在要装 apk 时改：填 WebView 实测量到的那一串（批4 前本机量到 `https://localhost`），纯 Web 部署留空 |
| `VAPID_PUBLIC_KEY` | `config.ts:401` + `vapidOf()`（`config.ts:400-429`） | 无（三枚全空 = 整套不启用） | 必须是 base64url 的 **65 字节未压缩 P-256 点**（`0x04` 开头）。写成十六进制、压缩点（33 字节）或随手一串 → 整套 Web Push 判为未启用 + 一句中文点名是哪一枚不对。**这一枚同时是前端要用的 `applicationServerKey`**（`VITE_VAPID_PUBLIC_KEY`），所以它一旦改了，前端必须重新构建，否则订阅动作拿到的是旧公钥 | 要开推送就与私钥**成对**换（`node tools/make-vapid.mjs`） |
| `VAPID_PRIVATE_KEY` | `config.ts:402` + `normalizePrivateKey()`（`config.ts:376-389`） | 无 | 可缺（缺 = 不启用，启动日志中文说明）；**不可半套**：只设公钥那种形态会被整套判未启用，因为 dispatcher 会拿一枚根本不存在的私钥去签 JWT（spec §7.5「不许假装能推」）。裸 d 与 PKCS#8 DER 两种都收，读配置时折成裸 d 交出去（签名那一步实测只认 32 字节）。与公钥不是一对 → 整套关闭：错配的 JWT 里 `k=` 与签名对不上，推送服务只会安静地拒，现场读起来像"推送坏了" | **必须换掉**，且**不进镜像、不进日志、不进错误体**（spec §12 第二条） |
| `VAPID_SUBJECT` | `config.ts:403` | 无 | 规范只认 `mailto:` 或 `https:` 开头的一串联系地址（RFC 8292）。写成裸邮箱 `admin@x.com` 会被拒并点名 —— 那正好是运维最容易打错的一格 | 填一个真有人看的联系地址（推送服务出问题时用它联系你） |
| `SMTP_HOST` | `config.ts:449` + `smtpOf()`（`config.ts:444-470`） | 无（全空 = 整套不启用） | 邮件提醒的 SMTP 主机名。**一个键都不设 = 整套邮件通道不启用**（本机常态，服务器照常跑、到期提醒不发邮件也不假装发了）；设了半套（例如有 host 没 `SMTP_FROM`、有 `SMTP_USER` 没 `SMTP_PASS`）→ 整套判为不启用 + 一句中文点名缺哪一枚。半套发出去的信会带着错的身份到收件人那里，而现场只会看到"邮件就是不来" | 要开邮件提醒就与 `SMTP_FROM` 一起设；真发信那一格本机没有凭证，是 §10 欠账（`nodemailer` 也不在依赖里） |
| `SMTP_PORT` | `config.ts:450` + `smtpOf()`（`config.ts:444-470`） | `587`（STARTTLS 提交端口） | 只收十进制数字串且必须在 1..65535 之内；`0x1d`、`1e3`、`' 587'` 一律判"不启用"并点名。465 是隐式 TLS，由 `mail-transport.ts` 按端口判 `secure`，不需要额外开关 | 通常不改；换成 465 就同时确认服务端支持隐式 TLS |
| `SMTP_USER` | `config.ts:451` + `smtpOf()`（`config.ts:444-470`） | 无 | 认证是一对：**要么与 `SMTP_PASS` 一起给，要么两枚都不给**（内网匿名中继）。只给一枚 → 整套不启用并点名（半套认证的现场是"每封信都被 530 拒"，而日志里没有一句说配置错） | 要认证就跟 `SMTP_PASS` 成对设；用户名只在服务器 `.env` 里 |
| `SMTP_PASS` | `config.ts:452` + `smtpOf()`（`config.ts:444-470`） | 无 | 同上成对；**不进仓库、不进镜像、不进日志、不进错误体**（spec §12 第二条）。写成裸文本进来只落在 `.env`（600）与进程内存里 | **必须换掉**（用 SMTP 服务商的授权码/应用专用密码，不要复用登录密码） |
| `SMTP_FROM` | `config.ts:453` + `smtpOf()`（`config.ts:444-470`） | 无 | 发件人地址，必须是 `名称@域名.后缀` 的形态；写成裸 `admin`、带空格或没有后缀 → 整套不启用并点名。没有发件人地址的 SMTP 在协议层就发不出去（`MAIL FROM` 无值） | 填邮件服务商允许的发件地址（通常要与其 SPF/DKIM 域名对齐，否则收件方会丢信） |
| `MAIL_MAX_PER_USER_ROUND` | `config.ts:219` + `positiveIntOf()`（`config.ts:241-250`） | `3` | 单用户单轮最多发几封邮件：只收十进制正整数串且上界 1000（`0`/`abc`/`1001` 一律启动失败）。**被上限挡下的行留在库里（`delivered_at` 仍为 NULL）下一轮继续发**，不是丢信；它防的是一个用户的坏数据把 SMTP 打满、把同轮里别人的提醒挤到后面 | 通常不改；按 SMTP 服务商的发信配额与账号规模再调 |
| `NTFY_URL` | `config.ts:498` + `ntfyOf()`（`config.ts:484-515`） | `https://ntfy.sh` | 只收 http(s)，尾斜杠会被剥掉；写成别的 scheme 或非法 URL → 整条 ntfy 通道不启用并打一句中文。 | 默认即可；自建 ntfy 就换成自己的根地址 |
| `NTFY_TOPIC` | `config.ts:492` + `ntfyOf()`（`config.ts:484-515`） | 空（= 整条通道不启用） | **生产已停用**：后台推送改走 UnifiedPush（按用户隔离），这里留空。保留仅为老部署兼容；不要再用全局 topic。 | 保持留空 |
| `NTFY_TOKEN` | `config.ts:510` + `ntfyOf()`（`config.ts:484-515`） | 空（公开 topic） | 私有 topic 的访问令牌；只进 Authorization 头，不进日志/错误体。 | 私有 topic 才填；公开 topic 留空 |

**与 `deploy/.env.example` 的逐键对齐结论**：两边都是这 27 个键，**一一对上、没有多也没有少**
（探针 `probe-r46-claims.cjs` 输出 `只在 config.ts: [] / 只在 .env.example: []`）。
派发词里说"实测九键"是过期数，见 §11 顶回第 2 条。

出处那一列里 `config.ts:行号` 指的是**读那个键的那一行**；校验它的助手（`portOf` / `positiveIntOf` / `ttlOf` / `hopsOf`）
另写一段区间。这一列由 `node tools/validate-env-surface.mjs` 逐行核对 —— 往 `config.ts` 里插几行注释就能让整列漂移，
`task-35` 那次摘掉 `WEB_ORIGIN` 冲散 25 处引用是同一件事，所以它是机器判据，不是一句提醒。

前端那一侧还有两个**构建期**变量，不在这张表里，也别指望 `.env` 能改它们：
`VITE_SSO_BASE`、`VITE_SSO_CLIENT_ID`（`apps/web/src/env.ts:10-11`，样例在 `apps/web/.env.example`）。
裸机构建时在 shell 里导出即可；走 docker 时要从 --build-arg 传（§1.0），
Dockerfile 在缺任一个时**直接构建失败**，不会给你一个"能起、health 绿、点登录跳 localhost:4000"的镜像。

---

## 3. 为什么必须 TLS：两枚 cookie 与一次「点了没反应」

- `config.ts:201` 是 `cookieSecure: env === 'production'`，`auth/cookies.ts:20-21` 把它原样交给
  `res.cookie`。于是 `NODE_ENV=production` 下 `tupor_at` / `tupor_rt` 都带 `Secure`。
- **用 http 访问时浏览器会静默丢掉这两枚 cookie**，而服务器完全不知道自己被拒 ——
  它正常签发、正常发 `Set-Cookie`、正常返回 200。现场就是：
  **登录页点了没反应 / 跳到认证中心又回到登录页 / 刷新一下又回登录屏，服务器一条错误都不留。**
  这是本手册里最贵的一格，因为没有任何一处会报错。
- 排查手法（按顺序）：DevTools → Application → Cookies 看那两枚在不在；
  Network 里看 `/api/sso/exchange` 的响应头有没有 `set-cookie`；地址栏协议是不是 `https://`。
  三者里"响应头有、Application 里没有"就是 `Secure` 被 http 挡下。
- 顺带两条已存在的护栏，值得写清楚，免得下次有人以为它会静默：
  1. `NODE_ENV` 拼错**不会**静默降级成开发态 —— `envOf()`（`config.ts:168-173`）直接抛、进程起不来
     （派发词里那句"会静默降级"是修正前的行为，见 §11 顶回第 1 条）。
     真正会静默的是 `PORT`（§2 表第二行）。
  2. 生产下应用自己就发 HSTS：`middleware/security.ts:40`，`cookieSecure` 为真时
    `Strict-Transport-Security: max-age=31536000; includeSubDomains`。
    含义：**这个域名一旦被浏览器记住，一年后你还没证书它就是打不开**。
    所以 §1.3 的顺序（先证书后开放）不是洁癖；`nginx-tupor.conf` 里也刻意不再 `add_header` 那几项安全头，
    两份 CSP 同时下发时浏览器逐条取交集。
- PWA / 离线外壳：`apps/web/src/lib/sw.ts:28` 的 `import.meta.env.PROD` 门只解决「dev 别装 SW」，
  `apps/web/src/lib/sw.ts:36` 的 `isNativePlatform()` 门解决「apk 里别装 SW」（并注销上一版留下的那一份，
  理由与判据见 README §3.4 末段）。
  **另一半是浏览器给的硬条件**：Service Worker 只能在 secure context（https，或 `localhost`/`127.0.0.1`）注册。
  所以 http 部署不只是"不安全"，它还**连离线外壳这一半边都拿不到** ——
  现象是手机上加到主屏幕后离线打开只有登录屏，而且控制台一句 Tupor 自己的错都没有。
- 部署后自查这一句：`curl -sf https://<域名>/precache.json` 应当回一份 JSON 数组（`dist/precache.json` 由
  `apps/web/precache-plugin.ts` 在构建期产出，SW install 就靠它把懒加载的路由块预缓存进 assets 桶）。
  它 404、或回的是 SPA 外壳那页 HTML，现场就是"离线点开从没访问过的那屏停在正在载入…"——
  这一格 2026-10-05 就是被真浏览器的离线用例当场抓出来的，判据与三层覆盖见 README §9.3。

---

## 4. `trust proxy`：这是「恰好一跳」的前提，不是万能开关

`apps/server/src/app.ts:31` 那一行读的是 **`TRUST_PROXY_HOPS`**（缺省 1，读取与校验在 `apps/server/src/config.ts:206` 与 `hopsOf()`）。
也就是说这个数字现在**可以配**了，但它缺省那个 1 只在一个拓扑下成立：

```
浏览器 → nginx → node        ← 恰好一跳
```

- 一跳：nginx 的 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for` 把用户真实 IP 追加进去，
  `req.ip` 取的就是**nginx 补的那一格** → 限流按人分桶、日志里的 IP 是真的。
- **两跳**（前面再加一层 CDN / 反代）：`X-Forwarded-For` 变成 `<用户 IP>, <CDN 出口 IP>`，
  而 `req.ip` 仍然是"最后一格" = **CDN 的出口 IP**。于是 `RL_SSO=6/5min` 不再是"每人 6 次"，
  而是"所有经过同一个 CDN 节点的人共用 6 次"。
  现场：**一个人试密码把整站登录锁死**（别人全是 429「登录尝试过于频繁，请稍后再试」），
  而 nginx 的 access log 看着一切正常，因为 log 里记的是完整的 XFF 串。
- 本机实测（`probe-xff-spoof.cjs`，真 express + 真 `express-rate-limit`，`max=6`）：

  | 客户端送来的 `X-Forwarded-For` | `req.ip` 落点 | 结论 |
  | --- | --- | --- |
  | 无 | 真实对端（`127.0.0.1`） | 直连时按 socket 计量 |
  | `203.0.113.7`（一跳该长这样） | `203.0.113.7` | ✅ 用户真实 IP |
  | `10.0.0.1,203.0.113.7`（客户端伪造 + 代理追加） | `203.0.113.7` | 伪造值进不了 `req.ip` |
  | `1.1.1.1,2.2.2.2,3.3.3.3,203.0.113.7` | `203.0.113.7` | 多级伪造也进不去 |
  | `203.0.113.7,198.51.100.9`（**两跳**） | `198.51.100.9` | ❌ 变成 CDN 出口，全站共用一个桶 |

  同一件事现在是用例，不再是要人记得手跑的探针：`apps/server/test/trust-proxy.test.ts` 拿 0 / 1 / 2 三种跳数各打一串，
  断的是**认证限流那只桶落在哪个 IP 上**（全站没有回显 `req.ip` 的端点，也不该为测试造一条）。判据形状是"同样 4 发请求
  在不同跳数下给出的状态序列不一样"：1 跳 = `200,200,429,429`（共用尾项那个桶），2 跳 = `200,200,200,429`（按倒数第二项），
  0 跳 = 两个不同尾项也共用一个桶（XFF 完全不参与）。
  另一件实测到的差别：`0` 必须落成**显式的** `false`。传 `0` 进 `app.set`，`req.ip` 与 `false` 同形，
  但 `express-rate-limit` 只在值为 `false` 时才喊 `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` —— 少这一层，直连部署里
  冒出来的自报 XFF 就变成"安静地按 socket 分桶"，少一声本该有的报警（那一格由 0 跳用例连着断）。
  另两格实测：伪造前缀连打 8 发**照样 429**（第 4 发起，桶是按真实 IP 计的）；
  而把 `trust proxy` 改成 `true`（信任所有跳）之后同样的 8 发**全部 200**，`req.ip` 变成客户端自报的
  `10.0.0.1…10.0.0.8` —— 防爆破直接归零，而且 `express-rate-limit` 会先抛
  `ERR_ERL_PERMISSIVE_TRUST_PROXY`。所以：**别把那个 1 改成 true。**
- 裁决口径：**要么只放一跳**（缺省就是这个，`deploy/nginx-tupor.conf` 那份拓扑），**要么在前面加了 CDN 之后
  把 `TRUST_PROXY_HOPS` 设成真实跳数**（`.env` 里那一行，出处见 §2 那张表），并与认证限流一起重测。
  重测分两层：改代码时的最小动作是跑 `apps/server/test/trust-proxy.test.ts`（上面那三条序列）；
  上线那一层的动作仍然是**在真拓扑上**两台不同出口的设备各自连打 7 次 `/api/sso/exchange`，
  确认第 7 次才 429 且两人互不影响 —— 这一步本机给不出（没有 CDN，也没有第二跳），仍记在未验清单里。
- 这一处前提同时写在模板与手册里，由校验器的两条检查钉住：
  `nginx:trust-proxy-premise-documented`（模板里有 `trust proxy` + 「一跳」+ 指回 `app.ts:31` 那一行；并且
  `app.ts` 里**不许再有裸数字**、那个 1 只许存在于 `config.ts` 的缺省值里 —— 有人把数字焊回 `app.ts` 就等于把配置出口关掉，
  运维改 `.env` 什么都不发生）与
  `nginx:deploy-md-carries-trust-proxy-premise`（本文件确实出现「恰好一跳」这四字）。

---

## 5. 请求体上限的三档，以及 413 的两种来源

| 层 | 那一格的出处 | 值（字节） |
| --- | --- | --- |
| nginx | `deploy/nginx-tupor.conf` 的 `client_max_body_size 8m;` | 8 × 1024² = 8388608 |
| 应用：只有 `/api/sync/push` | `app.ts:46` ← `routes/sync.ts:42` 的 `PUSH_BODY_LIMIT = '8mb'` | 8388608 |
| 应用：其余全部路由 | `app.ts:47` 的 `express.json({ limit: '2mb' })` | 2097152 |

规则（R46-1）：**nginx 那个数字必须 ≥ 服务端 `PUSH_BODY_LIMIT`；改了 `sync.ts:42` 就要回来改模板那一行。**
两处各自有名字、没有单一来源，所以这条只能靠文档 + 校验器钉：
`node tools/validate-nginx-template.mjs` 里的 `nginx:body-limit-ge-push-body-limit` 会**从 `sync.ts` 现场解析**
那个字节数来比，不是拿我记的 8 去比。

为什么不能是 4m（派发词里那个已知错）：满额批次（笔记很长的 500 行，`routes/sync.ts:28-41` 算过最坏约 30MB，
所以 8MB 只是"平均 16KB/行"这一档）里凡是落在 4m–8m 之间的那一批，会被 nginx 先用**一坨 HTML 413** 截掉，
应用那句 `413 + {error:{code:'BATCH_TOO_LARGE'}}` 的 JSON 契约根本轮不到执行。

一处需要订正的说法（详见 §11 顶回第 3 条）：这**不等于**同步失败。引擎拿到 HTML 413 时仍然会砍批 ——
`packages/core/src/api/client.ts:93` 把"体读不懂"当没有体，`client.ts:62` 的 `codeFrom` 仅按 status
就把 413 归成 `BATCH_TOO_LARGE`，`engine.ts:262-263` 于是照样 `size = Math.ceil(size / 2)`。
本机实测：喂一个 `status=413` 且 `json()` 抛 `SyntaxError` 的响应给真 `createHttpSyncApi`，
得到的是 `{status:413, code:'BATCH_TOO_LARGE', message:'单次同步的数据量过大，已自动拆分'}`。
所以真正的代价是三条，不是"永远超限"：

1. 有效批次预算被悄悄降到代理那一档：一批 6MB 的满批，在 8m 下由应用答一次 413（JSON）就砍到位，
   在 4m 下要先被 nginx 答一次 HTML 413、砍到 3MB 才过得去 —— **多出来的那一趟往返是白花的**，
   越接近上限的批多砍的刀数越多（`engine.ts:262-263` 是对半砍，刀数 = log₂(超的倍数)）；
2. 界面文案换成客户端兜底那句，不是服务器写的中文；
3. 排查时只在 nginx 的 access log 里看得见，应用侧一条日志都没有 —— 容易误判成"同步自己抽风"。

**定位手法**：看那次 413 响应的 `Content-Type`。`text/html` = nginx 挡的；`application/json` = 应用挡的。
想让应用那句 JSON 先答（推荐用于排查期），把 nginx 设成**严格大于**，例如 `client_max_body_size 10m;`；
模板取 8m 是为了与源码同值、不多开一个口子。

顺带两格同源的事实，改任何一处都要回来看这张表：
`MAX_BATCH = 500` 行那一档的 413 由 `routes/sync.ts:103-104` 发，带 `{limit: 500}`（**行数**，不是字节数）；
体积那一档的 413 由 `app.ts:99` 的 `entity.too.large` 分支发，**不带 `limit`**。
两条都不是配额；配额越界是同一个 413 底下的 `QUOTA_EXCEEDED`（仓库层 `repos/sync.ts` 抛出，`routes/sync.ts:123-132` 落成响应体），
客户端对它的反应是停手置墙，不是砍批（`engine.ts:266-269`）。

---

## 6. 部署路径 A：docker（前提：§1.0 那条先闭合）

```bash
# 本机（有 docker 引擎的那台）
docker build -f deploy/Dockerfile --build-arg VITE_SSO_BASE=https://<认证中心> \
  --build-arg VITE_SSO_CLIENT_ID=<注册 client_id> -t tupor:0.1.1 .
# 上下文必须是仓库根。npm run docker:build 不传这两个参数，会按 §1.0 那条守卫刻意失败并打印正确命令。
docker save tupor:0.1.1 | ssh <服务器> docker load

# 服务器上
cd /opt/tupor && docker compose up -d && docker logs -f tupor
```

- compose 里**没有** `build:` 段（`deploy/docker-compose.yml` 的注释写明理由）：
  `docker compose up --build` 在这一份文件上是空转的，别以为它在服务器上重新构建了。
- 端口是 `'127.0.0.1:4310:4310'`：容器内 node 监听全部接口，宿主机这一侧的收紧是唯一的对外边界。
  改回 `'4310:4310'` 就等于把服务直接挂到公网网卡上（`validate-docker-artifacts.mjs` 钉着这一条）。
- healthcheck 只在 `deploy/Dockerfile` 里是权威（`HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3`
  打 `curl -fsS http://127.0.0.1:4310/api/health`）；compose 继承它，不重复声明（R43-8）。
  `--start-period=10s` 够不够没人验过：首次启动要建库、跑迁移（§11-⑧）。
- CMD 里的 `--conditions=production` 不是可选的（Dockerfile 顶部注释记了实测反例：
  `NODE_ENV=production` 本身**不会**启用 `production` 这个导出条件，少了它 `@tupor/core` 会解析到 `src/index.ts` 并 `ERR_MODULE_NOT_FOUND`）。
- 构建前本地能跑的三条护栏：`node tools/validate-docker-artifacts.mjs`（24 条静态）、
  `node tools/validate-nginx-template.mjs`（31 条，管 nginx 那份）、`node tools/validate-env-surface.mjs`（11 条，管配置面）。
  一条 `npm run verify:deploy` 就把它们连同 npm ci 布局与 README 那两条串起来跑完。
  真引擎起来后一条 `npm run smoke:docker` 能覆盖 §11-① 里前 8 格。
- **2026-11-09 的实际重部署走的是服务器上构建**（本机到 Docker Hub 不通，`node:22-slim` 拉不下来）：
  把仓库源码打成 tar（排除 `node_modules`/`.git`/`out`/各 `dist`）同步到 `/opt/tupor/src`，
  在服务器上 `docker build -f deploy/Dockerfile --build-arg VITE_SSO_BASE=… --build-arg VITE_SSO_CLIENT_ID=tupor
  --build-arg VITE_VAPID_PUBLIC_KEY=… -t tupor:0.1.1 .`，再 `cd /opt/tupor && docker compose up -d`。
  服务器已缓存 `node:22-slim` 与 `docker/dockerfile:1`；旧 `/opt/tupor/src` 备份为 `src.bak-20261109`，
  旧 compose 备份为 `docker-compose.yml.0.1.0.bak-20261109`，旧镜像 `tupor:0.1.0` 保留可回滚。
  重建后 `docker ps` 显示 `tupor:0.1.1 Up (healthy)`，`/api/health` 回 `{"ok":true,"db":"up","user_version":6}`。

## 7. 部署路径 B：裸机 node（两个构建期变量仍要在构建 web 之前导出，见 §1.0）

前提：node ≥ 22（`package.json` 的 `engines`，另有 `.nvmrc`），且这台机器能装 `better-sqlite3` 的原生模块
（`npm run check:native` 一条就验得出来：WAL 是否真生效、显式事务、`user_version` 可写）。

```bash
cd /opt/tupor && git clone --branch feat/tupor-p1 <你的仓库> src && cd src
npm ci

# 构建期变量：前端要跳去哪、以哪个 client_id 跳 —— 这两个值只有在这里给才有效
VITE_SSO_BASE=https://login.wildcreator.top VITE_SSO_CLIENT_ID=tupor npm run build
# 自检：dist 里应当出现你给的域名，不该再有 localhost:4000 / tupor-dev
grep -rl "login.wildcreator.top" apps/web/dist/assets | head

# 运行期环境：dotenv 在 index.ts:1 就被 import，读的是**进程 cwd** 下的 .env
cp deploy/.env.example /opt/tupor/.env && vi /opt/tupor/.env
```

`/etc/systemd/system/tupor.service`（`EnvironmentFile` 比 cwd 可靠，别再指望 `deploy/.env` 的位置）：

```ini
[Unit]
Description=Tupor
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/tupor/src
EnvironmentFile=/opt/tupor/.env
ExecStart=/usr/bin/node --conditions=production /opt/tupor/src/apps/server/dist/index.js
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
```

- `--conditions=production` 在这条路上**同样必需**（理由与 Dockerfile 那一格同：
  `packages/core` 的 `exports.default` 指 `src/index.ts`，裸机上 `src` 虽然在，但 `.ts` 不是 node 能直接执行的模块）。
- 与 §6 的三处差别：① 静态资源与 API 同进程（`app.ts:85-88`），nginx 的指向不变；
  ② `DATA_DIR` / `WEB_DIST_DIR` 的缺省值随仓库布局落点，**必须显式写**（§2 表第 3、4 行）；
  ③ 没有 `HEALTHCHECK` 那张网 —— systemd 只看进程在不在，不看 `/api/health`，
  所以验收那一步的 `curl /api/health` 在这一条路上不是可选项。
- systemd 默认 `SIGTERM` 后 **90 秒**才 `SIGKILL`（docker 默认 10 秒）：本应用的关闭链路**有强制上界了**（2026-10-04 那一轮加的）——
  `index.ts` 里 `finishClose()` 一份收尾 + 空闲连接当场摘掉 + 一个"最多等 N 秒就自杀"的定时器，
  所以不再出现"在途 push 把关闭一直占着"。修到了哪一步、还剩哪一段（在途请求被强制断开这一件事本机观测不到）
  写在 README §9 第 6 条与 `docs/DEPLOY.md` §11-③；`smoke:entry` 断"关闭有界"那一格。
- Windows 上不建议长期跑：`mode: 0o700` 那层权限在 Windows 无副作用（`connection.ts:48-50` 自己写明了），
  但服务化与日志轮转都得另搭一套。

---

## 8. 发布流程：七项门禁与 e2e 站在哪

顺序不是排版，是依赖：**e2e 跑的是生产 dist**（`apps/server/test/helpers/e2e-stack.ts:134` 显式把
`WEB_DIST_DIR` 指到 `apps/web/dist`），所以 `build` 必须排在 `test:e2e` 前面，否则那条"跑的是生产 dist，
不是 vite dev"的用例会红。

```bash
# 1) 静态与类型（最先，最便宜）
npm run typecheck
npm run lint
# 2) 部署侧五件护栏的结构校验（不需要 docker / 不需要 nginx；也可以逐条单独跑，见 README §4 那张表）
npm run verify:deploy   # = validate-docker-artifacts + validate-env-surface + validate-nginx-template
                        #   + validate-docker-npmci + audit-readme-commands
# 3) 单元/集成（四腿：core-node / core-idb / server / web；规模见 README §6）
npm test
# 4) 构建（typecheck 之后才打 dist）
npm run build
# 5) 端到端：真 Chromium + 真服务器 + mock 认证中心 + 一次性 DATA_DIR
npm run test:e2e
# 6) 入口冒烟与原生依赖
npm run smoke:entry
npm run check:native
# 7) 才谈镜像与上线
docker build -f deploy/Dockerfile --build-arg VITE_SSO_BASE=… --build-arg VITE_SSO_CLIENT_ID=… -t tupor:0.1.1 . && node tools/smoke-docker.mjs
```

**上面那七项只覆盖 Web 与服务器；发 apk 之前还要多跑五把设备冒烟**（它们需要一台 adb 设备 + 已构出的 debug apk + JDK 21（`TUPOR_JDK_HOME`），
缺任何一样都**大声非 0 并打印下一步命令**，绝不 skip 成绿）：`npm run smoke:secure-store`（六格，凭据不落明文）、`npm run smoke:deeplink`（九格，含陌生登录编号整条丢弃那一格）、
`npm run smoke:device-session`（七格，带真 token 真打到服务器并走到 `/today`）、`npm run smoke:alarms`（八格，端上闹钟排到点真通知）、`npm run smoke:widget`（九格，小组件那侧读到的条数与逐行 id 与文件里那一份相等）。
逐格判据与本机凭证在 README §4 那五行；**六把里没有任何一把会自动起或自动关模拟器**（起模拟器的那条命令由冒烟在缺设备时打印出来，见 README §4.1）。
这一族的总闸（把上面几把串起来、再补上离线写入 / 系统分享真机对账 / 升级安装首帧 / 时区那几格的编排工具）是批5 正在落的那一枚 —— 状态见 §11-⑪。

**下面这些数字是 task-35 那一批的历史基线**（当时以 `task-35-report.md` §3 为准；派发词里给的 861 是过期数 —— R46-9）。
它们**早就被后面几轮超过了**，留在这里只说明"这些命令当时都跑到 0"，**不要拿它当期望值** ——
当前的规模与凭证看 README §6 的快照表与最新那一节（§5.8）。这一格本轮改口的原因：审查 I2 指出这张表用"期望"两字
写着过期的数，运维照它对一遍会以为门禁坏了。

`npm test` 里**不含** e2e（vitest 不吞 `apps/web/e2e/**`），这两条都得单独跑。

---

## 9. 回滚、备份与磁盘水位

**换版本前先备份**（这一步没做，后面所有恢复手段都是空话）：

```bash
cd /opt/tupor
docker compose stop tupor                       # 停写，别在事务中间拷
cp data/tupor.sqlite  data/tupor.sqlite.bak
cp data/tupor.sqlite-wal data/tupor.sqlite-wal.bak 2>/dev/null || true
cp data/tupor.sqlite-shm data/tupor.sqlite-shm.bak 2>/dev/null || true
docker compose up -d
```

- 为什么连 `-wal` 一起拷：库开的是 WAL（`db/connection.ts:53` `PRAGMA journal_mode = WAL`），
  最后一段已提交数据可能**只在 `-wal` 里**。只拷 `.sqlite` 主文件的备份会静默丢掉最近那一段写入。
  要么先 `docker compose stop` 再拷（关闭时 SQLite 会把 WAL 回写并进主文件），
  要么三个文件一起拷。`sqlite3 data/tupor.sqlite 'PRAGMA wal_checkpoint(TRUNCATE)'` 是第三条路，
  但它要求没人正在写。
- 回滚：`docker compose down`（`./data` 是 bind mount，不动数据），再 `up -d` 上一版镜像。
  只换库不换镜像之前先确认 `user_version` —— 迁移是逐条按 `user_version` 推的（`connection.ts:15-17`），
  **回滚镜像不会把库的版本退回去**，老代码遇到新版本号的行为没在用例里覆盖过。
- 磁盘水位三处：
  1. `data/`：WAL 会涨（尤其 janitor 那一轮之前）。
  2. 备份：`.bak` 三份一轮就是 3× 库大小，留两份就够把盘吃满。
  3. nginx 的请求体临时文件：nginx 默认先把请求体收进 `client_body_temp_path` 再转上游，
     所以 8MB 的 push 会在盘上出现一份临时体。
  建议一条 cron：`df -P /opt/tupor | awk 'NR>1 && $5+0 > 80 {print}'` 出内容就告警；
  以及 `du -sh /opt/tupor/data*` 每周记一次。回收站那一档由进程自己清（每 6 小时一轮，
  墓碑保留 30 天：`services/trash-janitor.ts:18` + `db/connection.ts:12`），**不需要**你另加 cron。
- 备份能不能真恢复出来，没人验过（就是本节这句话；§11 里没有独立编号那一格 —— 原先这里写的 `§11-⑫` 是个不存在的编号）。第一次上线后请做一次真演练：
  备份 → `docker compose down` → 删 `data/` → 拷回 → `up -d` → 登录并确认那条任务还在。

---

## 10. 已知限制（上线前就该知道的，不是 bug）

- 没有 Windows 代码签名 → SmartScreen 会警告"未知发布者"（P2 才涉及桌面壳）。
- Web 端浏览器推送通知不在 P1；HMS 推送在 P3。
- `tupor://` 深链回调走不了 WildAccount 的后台，届时手工编辑 `server/clients.json`（热生效，不重启）。
- **apk 深链登录能挡住什么、挡不住什么（R-P3-W，这句口径要照抄给用户，不许写成"能防任意第三方登录"）**：
  登录回跳会**核对这一次登录的编号** —— 那枚编号由设备生成、发起时编进服务器的签名 payload、
  回跳时原样回到设备上比对，认不出就整条丢弃并停在登录屏。它防的是
  "**把别人账号的会话塞进这台设备**"（恶意网页或同机应用自己走完一遍登录、把 `tupor://auth#…` 递进来）；
  它**防不住**用户自己在恶意站点上主动点开的完整登录流程（那本来就是用户点头的一跳），
  也不改变"拿到设备的人=拿到凭据的人"这条老边界。配 `ALLOWED_ORIGINS` 时不需要为它做任何额外动作。
- 同一台机器多标签共用同一枚 cookie（`auth/cookies.ts:16-17`：`tupor_at` 全站、`tupor_rt` 只发 `/api/auth`），
  没有多账号并行这回事。

---

## 11. 已知未验（原文列出，不折叠成"参考 README"）

这一节是这个交付对下一个读它的人唯一负责的做法：**下面每一条都没有被任何实跑覆盖**。

### ① Task 33 那 16 格：2026-10-05 起了引擎，逐条实测完毕（除第 16 格）

**逐格结果与"引擎起来才看见的三个洞"都写在 `README.md` §9.2**（这一节不再复制一遍正文，两处各写一份迟早只更新一处）。
手册这边只留三条与"上线动作"直接相关的实测事实：

1. 正确的构建命令（带两个 `--build-arg`）**在真引擎上跑通了**：三阶段退出码 0，`✓ 151 modules transformed`，
   镜像 839MB；不带参数的 `npm run docker:build` 按设计红在守卫那一步并打印正确命令。
2. `docker compose up -d` 这条路有两个坑：**`env_file: ./.env` 相对 compose 文件所在目录**（`.env` 放仓库根没用，
   得在 `deploy/` 下）；**多文件 `-f` 合并 `ports` 是追加不是替换**，想把宿主端口换掉必须写 `ports: !override`，
   否则 compose 还会去 bind 原文件里的 `127.0.0.1:4310`，端口被占时直接 `ports are not available`。
3. 容器里 SIGTERM 那一格实测过：`docker stop -t 30` → 「服务已关闭（在途请求已跑完）」且 `ExitCode=0`。
   `docker` 默认 10 秒后 SIGKILL、systemd 默认 90 秒这两个发行版默认值**仍未实测**。

仍然没验的两条：第 15 格的 Linux 宿主目录权限（本机是 Docker Desktop / WSL2，权限翻译不同），
以及第 16 格 `validate-docker-npmci.mjs --fresh-cache`（需要稳定外网；task-33 那次卡死被杀的根因未查）。

### ②–⑩ 其余九格

（小标题原来写"②–⑦ 其余七格"，正文从 ② 一直排到 ⑨ —— 数错了两格，2026-10-04 核对时订正；
2026-10-11 又加了 ⑩ 那一格，标题跟着走。）

- **② 离线的诚实边界（R45-2）**：**从未登录过的浏览器，离线冷启动仍然只能看到登录屏。**
  离线恢复依赖"这台机器存过身份"（`apps/web/src/lib/last-user.ts`），第一次用必须在线登录一次。
  这不是缺陷修复未完成，是这套离线模型的能力上界，请照实告诉用户。
- **③ 关闭链路：强制上界已经补上，剩下的是别人家的默认值**。原先这一格写的是"只有 `server.close()`
  的回调链，没有 `closeAllConnections()` / `closeIdleConnections()`，也没有'最多等 N 秒就自杀'的定时器
  （I4/L5 遗留）"—— 那句话在 HEAD 已经不成立，2026-10-03 的收遗留轮把它修了：
  `apps/server/src/index.ts` 里 `FORCE_CLOSE_MS = 8_000` 到点就 `closeAllConnections()`，
  正常路径先 `closeIdleConnections()` 收空闲的 keep-alive，收尾函数带 `closed` 门（回调与超时谁先到算谁，
  第二次进来什么都不做），那只定时器 `unref()` 过。`npm run smoke:entry` 的最后一档验的就是这个上界。
  **仍然没验的**是这两个数字之外的部分：docker 默认 10 秒后 SIGKILL、systemd 默认 90 秒 —— 这俩是发行版行为，
  我**没有**实测过（引擎起来之后 `docker stop -t 30` 那一格是绿的：日志与 `ExitCode=0` 见 README §9.2 第 14 格，
  但"10 秒后 SIGKILL / systemd 90 秒"这两个发行版默认值本身仍没测）。SQLite 侧的代价受 WAL 保护：SIGKILL 不留
  "删一半"的中间态，但那一段写入是否已进 `-wal`、备份能不能带上，见 §9（备份那一格至今没演练过，§9 末句就是这件事）。
- **④ session fixation 没有被根除**：防线是登录页那**一次确认点击**（R34-4 / R35-13，
  `apps/web/src/lib/sso.ts:135-154` 只发现不消费，`confirmPendingLogin()` 才兑换）。
  `state` 只是一次性 nonce，**不是安全边界**（`lib/sso.ts:11-12` 明写"本仓无法证实上游是否回显它"）。
  所以别在验收时嫌那一句确认麻烦就把它去掉。
- **⑤ 两台设备各建一条归档载体**：`lists` 表没有跨设备唯一约束，服务器不合并（spec §5 / Task 21 的口径）。
  手机与电脑各自首装并各自"归档"过一次，之后会并排存在两条载体清单，不会自动合成一条。
- **⑥ 图标与浏览器覆盖**：`apple-touch-icon` **已经补上**（`tools/make-icons.mjs` 现在出 192 / 512 /
  180 三枚，`apps/web/index.html` 里那枚 `<link rel="apple-touch-icon" sizes="180x180">` 也加了；
  原先这一格写的"iOS 没有 apple-touch-icon、只出 192/512"是修之前的状态）。
  **仍未验**的是真机那一侧：iOS「添加到主屏幕」到底取到哪一枚、maskable 的安全区裁切好不好看 ——
  这些只有在真设备上看，见 README §9.3。Firefox / WebKit 两个 Playwright project **未启用**
  e2e 那 33 条只跑 chromium —— **这不是"没装别的浏览器"**：2026-10-05 装过 Firefox 整条跑了一遍
  （29 passed / 3 failed / 1 skipped），红的全是离线导航那一族，根因是 Playwright 在 Firefox 下
  `context.route` 会把 SW 挤掉（mock 认证中心正要靠它挂），详见 README §9.1 第 14 条。
- **⑦ lockfile 混源与镜像内实测主机分布**：`package-lock.json` 实测是
  `{"registry.npmjs.org":437,"registry.npmmirror.com":36}`；镜像里**没有** `.npmrc`
  （根 `.dockerignore` 把 `.npmrc` 与 `**/.npmrc` 都挡住了，Dockerfile 也不 COPY 它、不设 `--registry`）；
  空缓存真下载那一档的实测主机分布是 `{"registry.npmjs.org":307,"github.com":1}`、**npmmirror 0 次**。
  所以：**本机网络对 npmjs 的证书问题（根 `.npmrc` 顶部那两行记的现象）不等于镜像里的行为**，两件事别混为一谈。
  海外/CI 构建时那 36 条 npmmirror 的 `resolved` 会被 npm 的 registry-host 归一化吃掉 —— 但这个结论依赖
  那一档 `--fresh-cache` 跑完（见 README §9.2 第 16 格：仍未跑，需要稳定外网；原先这里的 `⑯` / `⑯-16` 是不存在的编号），所以说到底仍是未验。
- **⑧ nginx 侧：模板与反代链路已经在真 nginx 上跑过（2026-10-05）**。`nginx:alpine`（nginx 1.31.6）下
  `npm run smoke:nginx` 九条断言全过：`nginx -t` 成功；`nginx -T` 里两个 server 块确实被加载（这一条盯的是
  "配置没进去也照样通过"那种假绿 —— 本轮手跑时单文件 `-v` 挂载在这个 Windows/WSL 组合下静默变成一个空目录，
  `nginx -t` 测的是空配置却报 "test is successful"，就是这么被抓出来的，所以工具里改成 `docker cp` 并加了这条前置断言）；
  经 443 读到应用 health 与 SPA 外壳；80 那格 `301 https://`；ACME 挑战路径返回 404 而不是 301（顺序对了）；
  9MB 被代理挡成 `413 + text/html`，0.7MB 到得了应用拿到 `application/json`。老写法那条 warning 也如期打出：
  `the "listen ... http2" directive is deprecated ... tupor.conf:50`。

  复跑时踩到的一件：**容器不能出网的机器上这一格照样要能跑**。`nginx:alpine` 里没有 openssl CLI（实测
  `command -v openssl` 是空的），原先证书只能在容器里 `apk add openssl` 现签，而那一跳要出网 ——
  本机 Docker Desktop 的 HTTPS 代理指着 `127.0.0.1:7897`，那个进程没在跑的时候容器里连 mirrors.aliyun.com
  都是 `000`，于是"验模板"的工具红在"操作者的代理没开"上，报告里看不出这两件事的区别。现在证书
  **优先在宿主上签**（Git for Windows 自带的 mingw64 openssl）再 `docker cp` 进容器；宿主也没有 openssl 时才
  退回容器内签，两条都失败才非 0，并把两个原因都打出来。改完之后本轮复跑仍是 9 条全过。

  **仍然没验的**（这台机器给不出）：真域名上 `certbot --nginx` 会改哪几行、两个月后的续期、`systemctl reload nginx`、
  服务器上宿主目录的属主与权限、`listen [::]:80` 的 IPv6 现场。第一次上服务器时把这四样的输出回填到这一条下面。
- **⑨ 前端构建期变量**：`VITE_SSO_BASE` / `VITE_SSO_CLIENT_ID` 会烤进 dist 是本机实测（§1.0），
  `deploy/Dockerfile:45-46` 那两个 `ARG` 也**已经加上**（原先这一格末句写"因为 ARG 还没加"，那是加之前的状态）。
  缺的是最后一环：**在一台有 docker 引擎的机器上**用这两个 ARG 构出镜像，然后真走一遍"点登录 → 回跳 → 拿到身份"。
  最后一环仍然没合上：**"真走一遍点登录 → 回跳 → 拿到身份"至今没做过** —— 2026-10-05 用两个 ARG 构出的镜像里
  确实能 `grep -rl` 到注入的那个域名（README §9.2 末段那条判据），但构镜像时给的是冒烟占位域名，
  登录链路本身没走过。所以这一格是"链路配好了、最后一跳没跑"，不是"跑通了"。

- **⑩ 深链登录那枚编号的对账已经在设备上跑过了（R-P3-W；本条 2026-10-11 订正）**：
   `tools/smoke-deeplink.mjs` 从八格改成九格之后，**九格在 `emulator-5554`（API 34）上实跑全绿、退出码 0**（2026-10-10 17:0x，控制器自己复跑过一次）：
   ⑧ 是把设备上真正发出去的那枚 pending 编号从 `TuporSecureStore` **读回来**才拼得出链接（哨兵 `dl-final-avm2z32n.A…`，磁盘那份 xml 读不出明文），
   ⑨ 的原文是「陌生编号的深链被整条丢弃：没落 Keystore、停在 `https://localhost/login`、界面上有那句中文」。
   ⇒ 上一版这里写的"**这两格都还没在 `emulator-5554` 上实跑过**"是**过期陈述**，已经作废；§10 那条能力口径现在有服务器用例 + jsdom 用例 + 设备九格三层。
   **仍然欠的两格照原文留着，不许折叠**：① ⑧ 那枚编号是**工具经同一座桥种下去的**，不是"用户真的点了一次登录、应用自己发出去的那一枚" ——
   要走通那一格必须真去点系统浏览器那一跳，而那会把应用切到后台（后续每一格都连不上）；② 认证中心那趟真浏览器跳转（`/authorize` + 系统"允许打开该应用"弹窗）
   不在任何一把工具里。两半都归批5 那台编排工具（README §4 的批5 那一行与 §9.1 第 20 项记它的状态）。
   无设备这一侧最强的核对已经做了：`linkFor` / `pendingFromStore` 拆成纯函数并配了
   `apps/server/test/smoke-deeplink-link.test.ts`（含"两座桥键名两边一致"那一格）。

- **⑪ 手机端（apk）这一侧的"上线前该看的都看过"只覆盖到本机模拟器，且没有一条把六把设备冒烟串起来的命令（2026-10-11 新增）**：
   已实跑的（全在 `emulator-5554` / API 34 / WebView Chrome-153 这台本机模拟器上，逐把退出码 0）：`smoke:secure-store` 六格、`smoke:deeplink` 九格、
   `smoke:device-session` 七格、`smoke:alarms` 八格、`smoke:widget` 九格；凭证与逐格口径在 README §4 那五行。
   **仍然没验的**：① 真设备（厂商 ROM 的电池优化会杀端上闹钟；模拟器不会）；② 真 HTTPS 域名下的 apk（`VITE_API_BASE` 现在烤的是 `http://127.0.0.1:<端口>`，
   装到真机上要重烤成 `https://<域名>`，那一趟的 CORS/明文闸门两格会换形状）；③ Chrome 真收 Web Push（本机只做到服务器签发 + 订阅方独立解密那半截，见 §11-⑨ 与 README §4 的 `smoke:push`）；
   ④ 小组件在**真桌面宿主**上的渲染（本机的实证走的是 launcher 的通用路径）；⑤ 升级安装那一格目前只有**手工一次**的记录（`install -r -d` 保留数据后 `getRegistrations()` 归零），
   还没有常设判据。①–⑤ 里除了厂商 Kit 那条反向钉子的源码级半边（已在 `npm test` 里：`apps/web/test/manifest-transport-guard.test.ts` 钉住 `google-services.json` 不在、构建面七枚厂商/FCM 坐标一个都不许出现）以外，其余没有一条是"跑一遍现有命令就能看到"的 —— 批5 那台编排工具要收的是它们之中**本机给得出**的那几格，本机给不出的（真机、真域名、真 Chrome 收推送）
   会一直留在这一条下面，直到有人回填。

### 顶回与订正（R46 里我复核后不照抄的部分）

1. **R46-3 的"`Production`/`prod` 会静默降级成开发态"在 HEAD 不成立。** 证据：`envOf()`（`config.ts:168-173`）
   对非三个合法值的分支是 `throw new Error('启动失败：环境变量 NODE_ENV 只能是 development/test/production（当前值：…）')`，
   注释里那句"以前会静默降级"说的是修正前的行为。**照实写进 §2 与 §3**：拼错是启动失败，不是静默降级；
   真正静默的键是 `PORT`（改之前是一句三元回落、无日志；那一版的行号已被 P1 的收口与 P3 批2 的新键注释
   冲走，这里不再指它，指了也没人核得动）—— **本条已修**，
   现在 `portOf()`（`config.ts:286-298`）回落的同时打一句中文警告，并把形状收严到十进制数字串（`0x10` 不再变成 16）。
   `cookieSecure` 那一半（R46-3 的主体）成立，已按原文写。
2. **R46-4 的"实测九键"是少数了四键。** 证据：`config.ts` 写当时实际读 13 个键（`probe-r46-claims.cjs` 探针 C 输出），
   漏的是 `ACCESS_TTL`、`REFRESH_TTL_DAYS`、`RL_SSO`、`RL_GENERAL`。`deploy/.env.example` 与之**逐键对齐、无不一致**
   （R46-4 要求"对不上就报出来"，结论是对得上）。§2 当时按 13 键写全，摘除后是 **12 键**；
  2026-10-05 又加了 `TRUST_PROXY_HOPS`，那当时表里是 13 行 —— 键数的唯一真相是 §2 那张表的行数，
   那 13 个里 `WEB_ORIGIN` 后来被证实是零读者的死配置并摘除了（README §9.1 第 2 条记着这次摘除与它的机器版护栏）。
   **【2026-10-10 订正】** 这一段原先收在"所以 §2 标题那句「13 键」与表里行数是对得上的"—— 那句话到今天就过期了：
   P3 批2 又加了四枚（`ALLOWED_ORIGINS` + 三枚 VAPID），**§2 现在标题与表里都是 17**（本轮 `npm run verify:deploy` 实跑：
   `deploy-md:heading-count-matches-rows` 打印的就是「标题写「17 键」而表里实际 17 行」）。由 `node tools/validate-env-surface.mjs` 逐行钉着（标题与行数不一致它直接判红，
   本轮就是它先抓住"新键没进表"的）。
   **【2026-11 订正】** P2 Task 15 的邮件提醒又加了 6 枚（`SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` /
   `SMTP_PASS` / `SMTP_FROM` / `MAIL_MAX_PER_USER_ROUND`），§2 现在标题与表里都是 **23 键**；
   `config.ts` 的行号引用同批重算过（这 37 处不重算就会全部漂到相邻代码上）。
3. **R46-1 的机制描述错了两处，方向没错。** ① 引擎砍批不看 `limit`：`engine.ts:262-263` 的条件是
   `e.code === 'BATCH_TOO_LARGE' && size > 1`，动作是 `size = Math.ceil(size / 2)`，整条分支不读任何 `limit`；
   ② nginx 的 HTML 413 也不会让引擎"重试同一批、永远超限"：`client.ts:93` 把解析失败当没有体，
   `client.ts:62` 的 `codeFrom` 按 status 就给出 `BATCH_TOO_LARGE`（本机实测已列在 §5）。
   另外体积那一档 413 是 `app.ts:99` 发的，**它的错误体里根本没有 `limit` 字段**；带 `limit: 500` 的是
   `routes/sync.ts:103-104` 那条**行数**超限。**裁决本身（模板 ≥ 8m、把"改那边要回来改这里"写进手册）完全照做**，
   只是理由换成了实测的那三条代价。
4. **R46-5 把 `WEB_ORIGIN` 说成"与注册回调是同一件事的两端"，这一句不成立。** 证据：全仓 `webOrigin`
   当时只在 `config.ts` 里出现两处（声明与回填），没有任何运行时消费者 —— 后来整行摘掉了，这里不再留行号：那种"历史现场"的行号注定漂；回跳 URI 是浏览器当场从
   `location.origin` 拼的（`apps/web/src/lib/sso.ts:99` + `:21`）。所以手册里把"必须做的外部动作"（§1.4）
   与"真正决定 origin 的东西"分开写：后者是**浏览器地址栏那一段**（DNS 指到哪、nginx 的 `server_name` 接住哪个名、证书签给谁）——服务端根本不读 `Host`/`Origin`（探针实测：`apps/server/src` 里没有任何 `req.hostname` / `headers.host` / `Origin` 的消费点，两枚 cookie 也不带 `Domain`，只按 path 下发，见 `auth/cookies.ts:26-27`），所以改 `Host` 转发不会改变回跳地址。
   `WEB_ORIGIN` 那一行标成"目前无人消费"。**这一格本身是代码问题，已交 §7（本轮不改代码）**：
   要么让它真的参与校验/回跳拼接，要么从 config 与 `.env.example` 里删掉——留着会让运维相信它有作用。
   **后续（2026-10-03）按第二条处方摘除了**：`ServerConfig`/`loadConfig`、`deploy/.env.example`、
   `apps/server/.env.example`、上面 §2 的表行、以及 `tools/smoke-docker.mjs` 的 `-e WEB_ORIGIN=` 一并删掉。
   老 `.env` 里残留这一行会被忽略、不改变任何行为（`config.test.ts` 有用例钉）。防复活是
   `tools/validate-env-surface.mjs` 的 `config:every-field-has-a-reader-outside-config`：
   零生产读者的字段直接判红；登记在册的例外只有 `dataDir` 与 `accessTtl` 两格，后者同样没有生产读者，
   只有用例在断它的形状 —— 那一格留给下一轮决定，没有顺手删是因为它的注释写明了意图（`R26-7` 只解析一次）。
5. **R46-9 照做，而它自己那组数字也有两格过期。** HEAD 实跑（本轮，全部 exit 0）：`npm test` **43 files / 869**（连跑两次一致，与派发词一致）、
   `--project web` **13 files / 337**（不是 329）、`npm run build` **129 modules**（不是 128 —— 多出来的那一个模块是
   `d49699b` 新加的 `apps/web/src/lib/last-user.ts`，可以在那个 commit 的 `--stat` 里看到它第一次出现）、
   `npm run test:e2e` **22 passed / 48.5s**（与派发词一致）。数字与数字之间要分开看：861 是整层过期，329/128 是
   同一个基线里被后续 commit 顶掉的两格。这条不是抬杠 —— 手册里写的期望值若比实际少 8 条用例，
   下一个人就会把「多出来 8 条」读成「有人加了没人管的用例」。

---

## 12. 发布桌面版（Windows / Electron，P2）

> 这一节的口径来自 `apps/desktop/electron-builder.yml`、`tools/verify-desktop.mjs` 与
> `docs/superpowers/specs/2026-10-05-tupor-p2-desktop-design.md`。**Windows 本机的 NSIS 末步仍过不了**
> （electron-builder 要执行未签名安装器来取卸载器，策略回 exit 2；静默 `/S` 也挂起）；
> 生产构建以 Linux/Wine 容器为准（2026-11-09 容器内构出 0.1.1 且 `verify:desktop` 23/23）。

### 12.1 构建

```bash
# 仓库根；必须先有 web dist 与桌面壳产物
npm run build:desktop
npm run build
npm run dist:desktop
```

- 产物落在 `out/`：`Tupor Setup <version>.exe`、`latest.yml`、`*.blockmap`；`out/win-unpacked/` 是未打包目录（排障用）。
  **同一份配置现在也产便携包** `Tupor-<version>-win.zip`（`win.target` 里第二个目标，解压即用）。
  只要便携包、不想要安装器时：`npx electron-builder --win zip --config apps/desktop/electron-builder.yml`
  —— 这条路**不需要执行安装器**，所以在"NSIS 末步被策略拦住"的机器上也能出产物（2026-11-13 实测本机可出）。
  便携包与安装器的差别（不写注册表、不进开始菜单、不参与自动更新）见 README §9.4 第 2 条末尾。
- `electron-builder.yml` 里 **`npmRebuild: false`** 是硬要求：桌面壳没有原生依赖，
  开着它会让 electron-builder 的 `@electron/rebuild` 把**共享 node_modules** 里的
  `better-sqlite3` 重编成 Electron ABI，随后服务端测试与 e2e 全部 `ERR_DLOPEN_FAILED`（2026-11-07 真发生）。
- 本机网络特有（不要写进 `.npmrc` / CI）：
  `ELECTRON_MIRROR=https://cdn.npmmirror.com/binaries/electron/`、
  `ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/`；
  `npm -w @tupor/desktop run dist` 已把这两枚注入它自己的子进程。

### 12.2 产物校验（发布前必跑）

```bash
npm run verify:desktop
```

断言 23 条：三件产物齐、版本三方一致、`latest.yml` 的 path/sha512 对得上、asar 里有 `preload.cjs` 与
`precache.json`（条数 == `apps/web/dist/precache.json`）、`resources/web` 与源产物一致、安装包不含
`.env`/`data/`/`@tupor/server`、`publish.url` 与本文件的 releases 地址同串。
缺产物时它**大声非 0**，绝不 skip 成绿。

### 12.3 自建更新源

- `electron-builder.yml` 的 `publish.url` = `https://tupor.wildcreator.top/releases/`；
  服务器上把 `latest.yml`、Setup exe 与 `.blockmap` 放进该目录（nginx 静态托管即可）。
- `electron-updater` 只在**打包态**启用；开发态一次 `checkForUpdates` 都不打。
- 没有代码签名证书：安装时 SmartScreen 会报「未知发布者」（spec §15 已接受）。
- 真下载与差量安装要 `releases/` 真上线后才能验；本机只验到更新器状态机与错误重试上界（README §9.4）。

### 12.4 安装后必须人工过一遍

1. 双击 Setup exe → 装进 `%LOCALAPPDATA%`（`perMachine:false`，不需要管理员）。
2. 从浏览器点一条 `tupor://task/<id>` → 系统问「打开 Tupor?」→ 应用被拉起/聚焦。
   协议键由 `apps/desktop/build/installer.nsh` 的 `customInstall` 宏在安装时写入 HKCU
   （`electron-builder` 的 `protocols:` 对 NSIS 无效，别再改回那一条）。
3. 登录页点「用 WildAccount 登录」→ **应用内弹出登录窗口**（不拉起系统浏览器）→ 在窗口里完成
   WildAccount 认证 → 服务器 302 到 `tupor://auth#…` 被主进程在响应头里拦下、窗口自动关闭 →
   回到应用 `/today`。**这一格同时验"点登录不再整窗无响应"**：窗口打开/关闭期间主界面必须一直可点。
4. 退出应用 → 重新打开 → 仍是登录态；断网新建一条 → 联网后 Web 端能看到。
5. 托盘：显示主窗口 / 快速添加（`CommandOrControl+Alt+N`）/ 检查更新 / 退出。
