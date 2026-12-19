# Tupor P2 桌面端（Windows）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按 `docs/superpowers/specs/2026-10-05-tupor-p2-desktop-design.md` 交付 Windows 桌面端一期：
Electron 壳（`app://tupor` 本地协议 + 主进程 API 反代 + safeStorage 凭据库 + `tupor://` 深链登录交接）、
托盘与全局快捷键快速添加、到点的本地通知、`/auth/native` 那条服务器深链路由（`windows` 与 `android` 共用）、
服务端邮件提醒扫描器，以及 NSIS 安装包与 `electron-updater` 自建 feed。

**Architecture:** 桌面壳只是**壳**：界面与数据面 100% 复用 `apps/web` 的构建产物与 `packages/core`（R-P2-1，不换存储层、
不引第二份 SQLite）。主进程只住四样东西 —— 协议与静态服务、API 反代（令牌只在这里出现）、壳层体验（托盘/快捷键/窗口记忆/更新器）、
到点响铃。渲染进程 → 主进程只有一条 IPC 契约（`apps/desktop/src/ipc.ts`），三组消息，不许各写字符串。

**Tech Stack:** Electron 44.5.1（主进程 node 24.21.0 / Chromium 152，spec §2 M1）、TypeScript ESM、vitest（第五个 project `desktop`）、
`playwright` 的 `_electron`（本机 `node_modules/playwright` 已在）、electron-builder 26 + NSIS、electron-updater。

**本仓的执行纪律（每个任务都适用，比计划正文更优先）：**

1. 所有构建/测试都在工作树 `.worktrees/feat-tupor-p2`（分支 `feat/tupor-p2`，基线 `4215812`）里跑，命令一律 `cd` 进去。
   **不要**在 `.worktrees/feat-tupor-p1` 里写任何东西 —— 那条车道 2026-10-05 10:36–10:39 实测还在改
   `packages/core/src/{columns,schema,adapter,sqlite,types,reminder}.ts` 与 `apps/web` 的移动档。
2. TDD：先写会红的用例，**贴出红的那一行**，再实现。红不存在的任务不许提交。
3. 每个新写的断言都要做一次**具名变异**（破坏它 supposed 守的那条不变量），记录"红在哪条用例名上"；还原后 `cmp` 证字节一致。
4. 门禁：既有九条（`check:native` `lint` `typecheck` `test` `build` `smoke:entry` `test:e2e` `verify:deploy` `smoke:nginx`）
   从批 1 起**每批收尾连跑**；本期再加四条（`test:desktop` `build:desktop` `verify:desktop` `smoke:desktop`）。
   `npm test` 与 `test:desktop` 各连跑两遍要同数。
5. 提交信息中文；**不 push、不合并**，除非用户下令。
6. 文档里凡"跑过"的断言必须附实跑输出；跑不了的格子写进 spec §10 那张欠账表，不许折叠。
7. **计划正文本身要先证伪再派发**：任务里写的行号、函数名、缺省值，落地前在 HEAD 里核一遍；不符就把事实连同证据写回本文件
   （`R-P2-*` 块），别照抄。spec §2 那十四条实测是这份计划的地基，与代码冲突时**以复跑结果为准**。
8. **七项门禁一绿就先提交**，再做变异自证与报告（并发车道在 150 轮上限被硬切过一次，中断不留无主的工作树）。

---

## 批 1：壳层骨架跑起来（没有它，后面四批全悬空）

### Task 1: `apps/desktop` workspace 落地，并把门禁接到五 project

**Files:** 新建 `apps/desktop/package.json`、`apps/desktop/tsconfig.json`、`apps/desktop/tsconfig.test.json`、
`apps/desktop/src/main/paths.ts`、`apps/desktop/test/paths.test.ts`；改 `vitest.config.ts`（projects 加 `desktop`）、
根 `package.json`（scripts 加 `test:desktop`）、`eslint.config.js`（`apps/desktop/**` 那一档）、`.gitignore`（已有 `dist-electron/`、`release/`、`out/` 三行，核对锚定即可）。

- [ ] Step 1: 写红的用例 —— `apps/desktop/test/paths.test.ts`：断 `distDir()` 在**打包态**（`process.env.TUPO_DIST_OVERRIDE` 不设、
  `app.isPackaged` 走注入）返回 `<resources>/web`，在**开发态**返回仓库里的 `apps/web/dist`；断 `settingsFile()` /
  `tokensFile()` / `logHint()` 三个路径都从**同一个** `userData` 拼出来。跑 `npm run test:desktop` → 期望 `No test files found`
  或 module not found，**贴出那一行**。
- [ ] Step 2: 建 workspace 骨架 —— `apps/desktop/package.json` 形状照 `apps/web/package.json`（`"private": true`、`"type": "module"`、
  `"version": "0.1.0"` 与根版本由 Task 17 那条护栏钉住），依赖 `@tupor/core`（`"*"`）；devDependencies 装
  `electron@44.5.1`、`electron-builder@^26`、`electron-updater@^6`、`@types/electron` **不装**（Electron 自带类型）。
  装之前 `export ELECTRON_MIRROR=https://cdn.npmmirror.com/binaries/electron/`（本机 `registry.npmjs.org` 证书坏、GitHub 不通，
  spec §2 M12 实测只有这一条路），装完贴 `npx electron --version` 的输出。
- [ ] Step 3: `vitest.config.ts` 加第五个 project：`{ name:'desktop', environment:'node', include:['apps/desktop/test/**/*.test.ts'] }`。
  **注意**现有四 project 的 `include` 各自锚定了目录，新 project 不会抢别人的文件；但 `tsconfig.base.json` 的 `lib` 里没有
  Electron 的类型，`apps/desktop/tsconfig.json` 要 `extends` 它并加 `"types": ["electron"]`（或 `moduleResolution: bundler` +
  `module: node16`，二选一后要 `npm run typecheck` 真跑过再定）。
- [ ] Step 4: `eslint.config.js` 加 `files: ['apps/desktop/**/*.ts']` 一档：主进程**允许** `process`，但**禁** `window`/`document`/`localStorage`
  （`no-restricted-globals`）；`src/preload/**` 单独一档放回来。写完用 `npx eslint apps/desktop` 证这一档真的在管（见 Step 5 的变异）。
- [ ] Step 5: 根 `package.json` 加 `"test:desktop": "vitest run --project desktop"`，并把它写进 `README.md` §4 命令矩阵
  （护栏 `readme:every-script-documented` 会抓，漏了当场红）。
- [ ] Step 6: `npm run test:desktop` 与 `npm run typecheck` 与 `npm run lint` 全绿；把 `typecheck` 里补上的那一段
  （`tsc -p apps/desktop/tsconfig.json`）写进根 scripts 的 `typecheck` 串里。

**出口判据：** 五 project 齐、`test:desktop` 有用例在跑、三条门禁绿。
**具名变异：** ① 把 `paths.ts` 里打包态那条分支的 `web` 目录名改成 `dist` → 必须有**具名**用例红（证明它真在断目录名，
而不是断"路径非空"）；② 从 eslint 那一档删掉 `no-restricted-globals` 里的 `window`，在 `src/main/paths.ts` 里临时写一句
`window.foo = 1` → `npm run lint` 必须红（证明这一档不是空挂）。

### Task 2: `ipc.ts` —— 两端唯一的那份契约

**Files:** 新建 `apps/desktop/src/ipc.ts`、`apps/desktop/test/ipc-contract.test.ts`。

- [ ] Step 1: 写红的用例：断 `IPC` 常量表里恰好三组通道（`reminders:set` / `reminders:fired` / `quickAdd:text`，
  外加 `window:focusTask` —— 数量按这条断言为准，四个就是四个），且每条都有对应的 payload 类型守卫（`isScheduleItem`、
  `isQuickAddText`、`isTaskFocus`）；守卫要拒三种坏形状：`null`、数组、多带未知键。
- [ ] Step 2: 实现 `ipc.ts`：`export const IPC = { remindersSet:'tupor:reminders:set', … } as const`，
  payload 类型全部 `readonly`，守卫用 `typeof` + `Number.isFinite` + 长度上限（title 500 对齐 `validation.ts` 的 `title: 500`）。
- [ ] Step 3: 主进程与 preload 之后一律从这里 import 通道名（在 Task 3/9/12 的 Files 里点名），**不许**再出现字面量通道名。

**出口判据：** `test:desktop` 里那三条守卫用例 + 通道数量用例绿。
**具名变异：** 把 `isScheduleItem` 的 `Number.isFinite(at)` 删掉 → "一条 `at: NaN` 的排期项被拒"那条用例必须红；
把 `IPC.remindersFired` 的字符串值改一个字母 → preload 侧那条"通道名来自 `IPC`"的守卫用例必须红。

### Task 3: `scheme.ts` —— `app://tupor` 特权协议 + 静态服务 + SPA fallback

**Files:** 新建 `apps/desktop/src/main/scheme.ts`、`apps/desktop/src/main/main.ts`、`apps/desktop/test/scheme.test.ts`；
改 `apps/desktop/package.json`（加 `"main": "dist-electron/main/main.js"` —— **spec §2 M12 实测：缺这个字段 electron-builder 报 `index.js was not found in app.asar`**）。

- [ ] Step 1: 写红的用例（纯逻辑，不启 Electron）：`classifyRequest(pathname)` 的分流表 —— `/api/health` → `api`、
  `/` → `index`、`/today` → `fallback`、`/assets/index-abc.js` → `asset`、`/../etc/passwd` 与 `%2e%2e` 与
  绝对路径 `C:\Windows\…` → `reject`（**路径穿越是这一格的全部价值**，判据必须写成"resolve 之后的绝对路径必须仍以 dist 根为前缀"）。
- [ ] Step 2: 实现 `registerPrivilegedScheme()`（必须在 `app.whenReady()` **之前**调用，这条写成用例断顺序：把
  `protocol.handle` 的注册排到 ready 之后时，一条"ready 前必须已注册"的断言要红）与 `handleApp(request, deps)`：
  `asset`/`index` 走 `net.fetch(pathToFileURL(...))`，`fallback` 回 `index.html`，`api` 交给 Task 6 的代理（本期先返回 501 + 中文体），
  三类响应都带 `content-security-policy`（**复用** `apps/server/src/middleware/security.ts:5` 的 `CSP_HEADER` 那一个常量，
  别在桌面抄第二份；`@tupor/desktop` 要为此从 `@tupor/server` 引入 —— 若跨 app 引入不合适就把 `CSP_HEADER` 提到 `packages/core`，
  两条路都要在提交信息里写明选了哪条与为什么）。
- [ ] Step 3: `main.ts` 装配最小版：`requestSingleInstanceLock()` → `whenReady` → 注册 scheme → 开一个
  `new BrowserWindow({ webPreferences: { contextIsolation:true, nodeIntegration:false, sandbox:true, preload } })` →
  `loadURL('app://tupor/')`。`show:false` 留给测试，默认显示。
- [ ] Step 4: 手工起一次真窗口（`npx electron dist-electron/main/main.js`），截图或至少贴 `window.webContents.getURL()`，
  证明 `apps/web/dist` 真在本地协议里渲染出登录页（前提是 `npm -w @tupor/web run build` 已产出 dist）。

**出口判据：** `smoke:desktop` 的头两格（能起窗 + `location.origin === 'app://tupor'`）在本机真跑到；路径穿越那一格有用例。
**具名变异：** 把 `resolve` 后的前缀检查删掉，只留 `normalize` → "带 `%2e%2e` 的路径被拒"必须红；
把 `registerPrivilegedScheme()` 挪到 `whenReady().then()` 里面 → 顺序那条断言必须红（这条在真 Electron 上才是活的，
所以它必须同时有一条 `smoke:desktop` 的格子兜着，不能只靠单元层的假 `app`）。

### Task 4: `smoke:desktop` 工具骨架 —— 用 `_electron` 起真壳，逐格退出码

**Files:** 新建 `tools/smoke-desktop.mjs`、`tools/README.md`（补一节）；改根 `package.json`（script）、`README.md` §4 矩阵。

- [ ] Step 1: 先写"没有 Electron 就大声非 0"那一格：照 `tools/docker-probe.mjs` 的 `requireDaemon()` 形状写
  `requireElectron()` —— 找不到 `node_modules/electron/dist/electron.exe` 就 `console.error('缺前置：…')` + `exit(1)`，
  **绝不 `exit(0)` 装绿**（本仓反复付学费的那条）。
- [ ] Step 2: 用 `import { _electron as electron } from 'playwright'` 起 `apps/desktop`（`executablePath` 取
  `require('electron')` 导出的路径，`args:['dist-electron/main/main.js']`），跑两格：窗口标题含 `Tupor`、
  `await win.evaluate(() => location.origin)` === `app://tupor`。
- [ ] Step 3: 每次跑都走 `tools/free-port.mjs` 拿端口（**不许写死端口**：本机 4310 上现在有一个非 Tupor 进程占着，
  台账里记过这件事）；把"起 apps/server + mock 认证中心"复用 `apps/server/test/helpers/e2e-stack.ts` 的 `startE2EStack()`。
- [ ] Step 4: 逐格打印 `PASS/FAIL + 中文原因 + 退出码`，末尾 `process.exit(失败格数 ? 1 : 0)`。

**出口判据：** `npm run smoke:desktop` 在本机退出码 0，且把 `apps/desktop` 的 `main.ts` 里那句 `loadURL` 注释掉时它**当场红**。
**具名变异：** 删掉 `loadURL` 那一行 → 期望具名格 FAIL；把 `requireElectron()` 的 `exit(1)` 改成 `return` →
"缺前置必须非 0"那条必须红。

### Task 5: 桌面 seam —— SW 不注册、登录跳转的 origin、PWA 安装提示那一格

**Files:** 改 `apps/web/src/lib/sw.ts`、`apps/web/src/lib/sso.ts`、`apps/web/src/components/AppShell.vue`
（或安装提示实际所在的那个组件，派发前先 grep 定位）、`apps/web/src/env.ts`；新建 `apps/web/src/lib/native.ts`、
`apps/web/test/native.test.ts`；改 `apps/desktop/src/preload/preload.ts`。

- [ ] Step 1: 写红的用例：`native.ts` 的 `desktopFacade()` 在没有 `window.__tuporDesktop` 时返回 `null`（Web 档一字不变），
  有时返回带 `platform:'windows'` 与 `webOrigin` 的对象；`registerServiceWorker()` 在原生壳里**第一句就 return**，
  用例断 `container.register` 一次没被调用（spec §2 M3 + P3 的 T2：桌面也有 `navigator.serviceWorker`，不 gate 就真注册上）。
- [ ] Step 2: `authorizeUrl(base, clientId, state, opts?)` 加**第 4 个可选参数**
  `opts?: { redirectOrigin?: string; redirectPath?: string }`：Web 档缺省仍是 `location.origin + '/auth/callback'`
  （`apps/web/src/lib/sso.ts:96-102`，写死那格在 :99），桌面档传 `webOrigin` + `/auth/native`。
  两条用例各守一档：Web 档的现有断言不许变弱（改弱就是破坏既有回归），桌面档断 `redirect_uri` 落在
  `https://tupor.wildcreator.top/auth/native` 上，**且断它不以 `app://` 开头**（这条是整条链成立的前提：
  WildAccount 的 `redirectPrefix` 是 `https://tupor.wildcreator.top/`，`app://tupor` 会被它当场拒掉）。
- [ ] Step 3: `env.ts` 不新增变量（桌面的 `webOrigin` 来自 preload，不来自构建期 env —— 一份 dist 两端用是 R-P2-1 的连带义务）。
  安装提示那一格：只在 `desktopFacade()` 为 null 时渲染那句话；用例断桌面档下它不存在。
- [ ] Step 4: `preload.ts` 用 `contextBridge.exposeInMainWorld('__tuporDesktop', {…})`，字段只有
  `platform` / `appVersion` / `webOrigin` / `onQuickAddText(cb)` / `scheduleReminders(items)` / `notifyFired(key)` / `focusTask(id)`，
  通道名一律来自 Task 2 的 `IPC`；**不含任何令牌**（R-P2-3，这一格在 Task 7 用变异钉）。

**出口判据：** `test:e2e` 全绿（Web 档一字未变）、`test:desktop` 绿、`smoke:desktop` 里加一格"桌面档 SW 注册数为 0"。
**具名变异：** 把 `registerServiceWorker` 里那句原生壳早退删掉 → 新用例必须红；把 `authorizeUrl` 的第 4 参默认值写成
`location.origin`（也就是让桌面档也走 `app://tupor`）→ "redirect_uri 不以 `app://` 开头"那条必须红。

---

## 批 2：认证链路与主进程 API 反代

### Task 6: `api-proxy.ts` —— 同源相对路径变成带 Bearer 的跨进程请求

**Files:** 新建 `apps/desktop/src/main/api-proxy.ts`、`apps/desktop/test/api-proxy.test.ts`；改 `scheme.ts`（把 501 那一格接上）。

- [ ] Step 1: 写红的用例（注入假 `fetch` 与假 vault）：① 对 `/api/*` 的请求，转发出去的 URL 是
  `<apiBase>/api/…` 且 `authorization` 头是 `Bearer <vault 里那枚>`；② 渲染进程发来的 `cookie` 与 `origin` 头**不许**被转发；
  ③ 401 → 调 `refresh` → **带新令牌重发一次** → 把第二次的响应还给渲染进程；④ refresh 也失败 → 401 透出且 vault 被清空；
  ⑤ 一次 401 **只重发一次**（第二次仍 401 就大声失败，不许循环 —— 对齐 `apps/web/src/lib/api.ts:23` 那句 R33-6"续期只有这一个点"（装配点在 :33））。
- [ ] Step 2: 实现：`proxyApi(request, deps)`，只接受 GET/POST，`body` 全文缓冲（同步协议体最大 500 行 JSON，
  上游有 413 护栏，**不在桌面重发明**）；`content-type` 只回 `application/json`；日志只打 `method path status 耗时`，
  **不打 body、不打 Authorization**（这一格写成用例：给 logger 注入假实现，断言整条日志里搜不到那枚令牌子串）。
- [ ] Step 3: 超时：转发要有上界（缺省 20s），超时回 `status: 0` —— 必须是 0 而不是 5xx，因为
  `packages/core/src/api/client.ts` 的不变量①"fetch 本身失败 → `status: 0`（真离线）"是按 0 分流的；
  写成 502 会把"桌面连不上服务器"错报成"服务器繁忙"，用户会盯着一个不存在的服务器等退避。

**出口判据：** 上面⑤条各有用例；`smoke:desktop` 加一格"未登录时 `/api/me` 401 透出，登录后 200"。
**具名变异：** 把超时那条的 `status: 0` 改成 `status: 502` → 断"离线被判成真离线"的用例必须红；
把 401 重发的次数门删掉 → "一次 401 只打两发请求"那条必须红（数 fetch 调用次数）。

### Task 7: `token-vault.ts` —— safeStorage 加密落盘，令牌永不出主进程

**Files:** 新建 `apps/desktop/src/main/token-vault.ts`、`apps/desktop/test/token-vault.test.ts`。

- [ ] Step 1: 写红的用例（`safeStorage` 与 `fs` 都注入假的）：① `save()` 之后落盘的内容**不是**明文（假 encrypt 返回
  `Buffer.from('ENC:'+plain)`，断文件内容含 `ENC:` 且**不含**那枚 refresh token 原文）；② `load()` 冷启动把内容读进内存镜像，
  之后的 `accessToken()` 是**同步**返回（`api-proxy` 在请求路径里不能 await 解密）；③ 文件被改成半截 JSON / 版本字段不认识 →
  `load()` 返回 null 且**删掉坏文件 + 中文留痕**，不许把主进程弄崩；④ `clear()` 之后内存与文件都没有。
- [ ] Step 2: 实现 + 一条真机格：`smoke:desktop` 里在跑完一次真登录后读那个文件，断它前 8 字节不是 `access`/`tupor` 开头
  （spec §2 M6 量到 `safeStorage` 可用、密文 47 字节；这条格把"密文"从推断变成断言）。
- [ ] Step 3: 登出接线：渲染进程现有的登出（`apps/web/src/stores/session.ts` 的登出 → `api('/api/auth/logout')`）
  会经反代透出去，主进程在**同一格**收到 `clear` 的信号 —— 用一条 IPC（复用 Task 2 的通道表，若要加第四组通道就同步改数量断言）。
  桌面登出必须同时做到：服务器链吊销（既有逻辑）+ 本地令牌文件删 + 本地库删（既有 `dropLocalDb`）。
  用例断这三件**都**发生，缺一件就红；连带一条 `apps/server/test/session.test.ts` 既有护栏的引用（R29-2"web 登出不得牵连桌面端"）。

**出口判据：** 四+一条用例绿，真机那一格在 `smoke:desktop` 里跑过。
**具名变异：** 把 `save()` 改成明文 `JSON.stringify` 落盘 → ①与真机格都必须红；把 ③ 的"坏文件删除"删掉 →
断"下一次启动不会读到同一份坏文件"那条必须红。

### Task 8: 服务器 `GET /auth/native` —— 深链交接的服务器那一跳（`windows` 与 `android` 共用）

**Files:** 新建 `apps/server/src/routes/native.ts`、`apps/server/test/native-auth.test.ts`；改 `apps/server/src/app.ts`
（挂载点**必须**排在 `:74` 的 `express.static` 与 `:75` 的 SPA catch-all **之前**，spec §R-P2-5 的硬约束）。

- [ ] Step 1: 写红的用例（真 `better-sqlite3` 临时库 + `startTestServer`，**不 mock 数据库**）：
  ① `GET /auth/native?platform=windows&sso_code=<真码>&state=<nonce>` → 302，`Location` 以 `tupor://auth#` 开头，
  fragment 里三件齐（`access_token`/`refresh_token`/`expires_in`）+ `state` 原样回显；
  ② 响应**不含** `set-cookie`（原生端不该拿到 cookie，`routes/sso.ts` 的 web 分岔那条纪律的反面）；
  ③ `platform` 缺失或 `=web` 或 `=ios` → 400 + 中文错误体，且**不签会话**（断 `sessions` 表行数没变）；
  ④ `state` 缺席 → 400（桌面拿不到可校验的那一枚，宁可不给）；
  ⑤ code 无效/已用过 → 400 + `AUTH_EXPIRED`，且第二次用同一枚 code 再来**也是** 400（一次性由 mock 认证中心的
  `codes.delete` 保证，见 `apps/server/test/helpers/mock-auth-center.ts:109-110`）；
  ⑥ 限流：`/auth/native` 必须落进"防爆破"那一档（对齐 R28-4 的分桶，`app.ts:47-48` 那两个 `app.use`；
  新路由不在 `/api/*` 前缀下，**要显式挂**，别指望继承 —— 这条就是审查最容易抓的"绿了但没测到"的格子）；
  ⑦ 挂载位置：`GET /auth/native` 不能被 SPA catch-all 吞掉（断它返回 302 而不是 200 + `text/html`），
  并且**未知路径仍然 404 JSON**（`app.ts:81` 那条 R24-2 的口径不许漂）。
- [ ] Step 2: 实现：兑换复用既有 `exchangeSsoCode` + `upsertFromSso` + `issueSession(db, uid, platform, appVersion, config, now)`
  + `signAccess`（`routes/sso.ts:57-59` 那三行是同一套动作，**不许**复制第二份 —— 抽成一个 `issueNativeSession()` 供两处调用的话，
  必须同时让 `sso.test.ts` 的既有用例保持绿，不许改弱它们）。
  `Cache-Control: no-store`；错误体沿用 `{error:{code,message}}` 的形状，`code` 只从 `AUTH_EXPIRED`/`SERVER` 里取
  （R20/R24-2 那面墙的口径）；日志里令牌打码（`Authorization` 那格同 Task 6 的纪律）。
- [ ] Step 3: 深链 fragment 里的 `access_token` 与 `refresh_token` 用 `encodeURIComponent`，且 fragment 只在 302 的
  `Location` 上出现一次（`res.redirect` 会把它写进 body 吗？—— 用真 supertest 断 body 为空串，防"令牌被抄进 HTML 与访问日志"）。

**出口判据：** ⑦ 条各有具名用例；`npm run smoke:entry` 与既有 `verify:deploy` 仍绿（新路由会动 `app.ts` 行数 →
`docs/DEPLOY.md` §2 那张表的 `config.ts:N` 引用漂移由护栏 `deploy-md:row-citation-mentions-its-own-key` 抓，
按台账教训**逐格重算**，别猜"整体 +N"）。
**具名变异：** ① 把挂载点排到 `express.static` **之后** → ⑦ 那条必须红（这是本任务最贵的一格，它同时是"照正文抄就 404"的坑）；
② 把 `platform` 白名单换成"除 web 都收" → ③ 那条必须红；③ 去掉 `no-store` → 断响应头那条红。

### Task 9: `deep-link.ts` + `login.ts` —— `tupor://` 的接收、state 校验、外部浏览器那一跳

**Files:** 新建 `apps/desktop/src/main/deep-link.ts`、`apps/desktop/src/main/login.ts`、
`apps/desktop/test/deep-link.test.ts`、`apps/desktop/test/login.test.ts`；改 `main.ts`（单实例 `second-instance`、`will-navigate`）。

- [ ] Step 1: 写红的用例（纯函数，不碰 Electron）：`parseAuthHandoff(href)` 对
  `tupor://auth#access_token=A&refresh_token=B&expires_in=3600&state=S` 返回四件；对缺 `state`、缺 `refresh_token`、
  `expires_in` 不是十进制正整数、fragment 被写成 query（`?`）的四种输入各返回**具名**拒绝原因；
  `matchesExpected(state, expected)` 用**定长比较**且 `expected` 为空时**永远为假**（"没发起过登录却收到交接"必须丢）。
- [ ] Step 2: `parseTaskLink('tupor://task/<id>')` → 校验 id 形状（照 `packages/core` 的 `UUID_RE`，**派发前先读它**，
  别照抄这条正文），非法 id 丢弃并留中文日志。这一格与 P3 的小组件点击共用同一种链接形状，写清楚。
- [ ] Step 3: `login.ts`：在 `will-navigate` 上拦下跳出 `app://tupor` 的导航 → 只放行
  `https?://<SSO_BASE>/authorize?…` 与 `https://<webOrigin>/auth/native?…` 两种（其余一律 `preventDefault` + 不打开，
  防"任何一处 `location.href` 就把用户带进远程页面"）→ 从 URL 里取 `state` 记成"我等的那一枚"（一次性、有 TTL）→
  `shell.openExternal(url)`。用例断：① 非白名单 URL 不会到 `openExternal`；② `state` 被记下；③ 记下的那枚**只能被消费一次**。
- [ ] Step 4: `main.ts` 接线：`second-instance(_e, argv)` → 找 `tupor://` → 命中 auth 就 Task 7 的 vault `save()` 后
  `loadURL('app://tupor/today')`（窗口若被最小化到托盘要拉起 + `focus()`）；命中 task 就发 `window:focusTask`；
  首次实例冷启动时也要处理 `process.argv`（装机后从浏览器点深链、应用**没开着**的那条路，spec §2 M10 只证了 plumbing）。
- [ ] Step 5: `smoke:desktop` 加端到端一格：用 mock 认证中心的 `codeFor(userKey)` 现场发码 →
  `GET /auth/native?sso_code=…&state=nonce-1&platform=windows` 取到 302 的 `Location` →
  以第二实例身份把那串喂进去（`--` argv 或 `second-instance`，实现哪种写哪种）→ 断 `/api/me` 变 200、
  vault 文件存在且是密文、**换一枚 `state=nonce-2` 再喂一次必须不换登录态**（把"state 不符就丢"落到可观测面上）。

**出口判据：** 那一条 `smoke:desktop` 端到端格真跑过（这是 P2 认证链的整跳判据，单元层不算）。
**具名变异：** 把 `matchesExpected` 的"expected 为空永远为假"改成"为空就放行" → ③ 那条用例与 smoke 的最后一小格都要红；
把 `will-navigate` 的白名单去掉 → "任意远程 URL 不会 openExternal"那条红。

---

## 批 3：托盘、窗口、自启、全局快捷键

### Task 10: `settings.ts` —— 一份 settings.json，读—改—写，坏文件回落

**Files:** 新建 `apps/desktop/src/main/settings.ts`、`apps/desktop/test/settings.test.ts`。

- [ ] Step 1: 写红的用例：缺省 `{openAtLogin:false, minimizeToTray:true, apiBase:'https://tupor.wildcreator.top', webOrigin 同上, shortcut:'CommandOrControl+Alt+N'}`；
  只改一格时**其余格保留**（读—改—写整份，不是各写各的文件）；JSON 半截 / 类型错 / 未知键 → 回落缺省 + 中文留痕，
  且**不覆盖**成空文件（"用户的手改写坏了"与"我们没读到"要能区分）；`apiBase` 只收 `http(s)://` 且无 path
  （带 path 会把反代的拼接弄成两种语义）；`shortcut` 必须过 `accelerator` 形状校验（不合法就别注册，别抛）。
- [ ] Step 2: `smoke:desktop` 里加一格：改 `openAtLogin` 之后重启进程，读到的是改后的值（真文件往返）。

**具名变异：** 把"读—改—写整份"改成"只写变化的那一格（覆盖整份）" → "其余格保留"那条必须红。

### Task 11: `tray.ts` + `window-state.ts` —— 关窗口=最小化、位置尺寸记忆

**Files:** 新建 `apps/desktop/src/main/tray.ts`、`apps/desktop/src/main/window-state.ts`、
`apps/desktop/test/window-state.test.ts`；图标走 `tools/make-icons.mjs`（要产出 `.ico`，派发前先读那脚本确认它现在产什么）。

- [ ] Step 1: 写红的用例（假 `BrowserWindow`）：`shouldHideOnClose(minimizeToTray:true)` 为真且此时**不能** `app.quit()`；
  `minimizeToTray:false` 时关最后一扇窗要走真正的退出路径（Windows 默认"最后一扇窗关了就退应用"这条行为要显式接管，
  `window-all-closed` 里按设置分流）；托盘菜单至少有"显示主窗口 / 快速添加 / 检查更新 / 退出"四件，
  且"退出"调用 Task 14 的关闭链而不是 `process.exit`。
- [ ] Step 2: `window-state.ts`：`{x,y,width,height,maximized}` 的钳位 —— 副屏拔掉后存着的 `x` 在屏幕外，
  必须拉回主屏（判据：结果矩形与 `screen.getAllDisplays()` 的并集**有交集**）；`width/height` 有下限
  （小于最小可用尺寸会把界面弄成不可用，缺省下限写在用例里而不是代码魔数里）。
- [ ] Step 3: 保存时机：`close` 之前 + 每分钟兜底一次（崩掉也不丢），载入时校验形状再钳位再用。

**具名变异：** 把钳位那句删掉 → "存一个 `x=99999` 之后仍然可见"那条必须红。

### Task 12: `quick-add.ts` + 全局快捷键 —— 小窗不碰库（R-P2-6）

**Files:** 新建 `apps/desktop/src/main/quick-add.ts`、`apps/desktop/test/quick-add.test.ts`、
`apps/desktop/src/main/quick-add-page.ts`（内联那段极简 HTML 的唯一来源）。

- [ ] Step 1: 写红的用例：① 小窗的 `webPreferences` 里 `preload` **不注入**主窗口那一份（它不该有 `scheduleReminders` 这些能力），
  ② 小窗提交时走的通路只有 `quickAdd:text` 这一条 IPC，**没有任何**存储/API 通道（判据：假 IPC hub 记到的通道名集合恰为这一条），
  ③ 空文本与纯空白不提交，④ 主窗口不存在/尚未登录时提交要给中文回执"请先在主窗口登录"，不能静默丢弃，
  ⑤ 快捷键注册失败（被别的程序占用）要返回具名原因并让设置页说得出那句话（spec §2 M8 是"本机能量到能注册"，
  不等于别人机器上一定能）。
- [ ] Step 2: 主窗口侧接收：`quickAdd:text` → 走**既有**写入口（`apps/web/src/components/QuickAdd.vue` 背后那套
  `parseQuickAdd(raw, now, tz)` + `stores/data.ts`），**不许**在桌面另开一条建任务的路径；`apps/web` 侧新增一个
  "外部文本入队"的小口（`native.ts` 里），用例覆盖"未登录时入队不建任务也不报错崩界面"。
- [ ] Step 3: `smoke:desktop` 加一格：真按一次快捷键（`_electron` 侧调主进程的注册函数或直接触发 `quickAdd` 的提交通路，
  两种里选**能自动化**的那种并写明另一种没验）→ 主窗口的今日列表里出现那条任务，且**只出现一次**。

**出口判据：** 那"只出现一次"能证伪（把去重/清空逻辑删掉时必须红）。
**具名变异：** 给小窗注入主窗口那份 preload → ① 或 ② 必须红；把提交后的输入框清空那句删掉 → "同一句按两次回车会建两条"
那条红（这条要写成用例，别只写在注释里）。

---

## 批 4：提醒与本地通知（跨车道依赖：等并发车道的 core `reminder.ts` + `notified_keys` 落地）

> **派发前必做**：`git -C .worktrees/feat-tupor-p1 log --oneline -5` 确认批 1 已提交，并把它落地的
> `planReminders` / `upcomingReminders` / `notifyKey` / `pruneNotifiedKeys` / `notificationId` 的**真实符号名与签名**
> 抄进本文件（P3 台账 §R-P3-A 第 1 条点名过"正文符号与落地不一致"这一类坑）。没落地就跳批 5，本批往后挪。

### Task 13: 排期 → 主进程 → 到点响铃

**Files:** 新建 `apps/desktop/src/main/notifications.ts`、`apps/desktop/test/notifications.test.ts`；
改 `apps/web/src/stores/data.ts`（或提醒装载的那个位置，派发前 grep `state.reminders` 定它）、`main.ts`。

- [ ] Step 1: 写红的用例（假 timer + 假 Notification）：① `reminders:set` 全量替换语义 —— 换进去的集合之外的一条
  **必须被取消**（漏了这一步就是"用户删了提醒还在响"）；② 超过 `2^31-1 ms` 的那一条走"分段续睡"，
  断"总时长对得上且每一段都不超上限"；③ 到点调 `Notification` 一次并 `notifyFired(key)` 回执**恰好一次**；
  ④ 同一 `key` 再次排入不重复响（判据在 `notified_keys` 那一侧，由并发车道的 core 保证，桌面侧只测"排期不重复提交同一把 key"）；
  ⑤ 通知点击 → 发 `window:focusTask(taskId)` 且把窗口从托盘拉起。
- [ ] Step 2: 睡眠/唤醒补偿：`powerMonitor.on('resume')` 重算一次排期（spec §10 第 7 格写明"睡一夜真机"不验，
  但**算法**必须能补：判据 = 把 `now` 拨到唤醒后，那条已过点的提醒会被**立刻**补响而不是等明天）。
- [ ] Step 3: 渲染进程侧：登录后与每次 `state.reminders` 变化后算出"未来 N 天该响的清单"推给主进程；
  N 与上限（一次最多推多少条）都取自并发车道的 core 常量，**不许**在桌面写第二份魔数。

**具名变异：** 把"全量替换"实现成"只增不删" → ① 必须红；把分段续睡换成裸 `setTimeout(at - now)` →
② 那条（或它的溢出等价用例）必须红。

### Task 14: 关闭链（M14 逼出来的那一格）

**Files:** 改 `apps/desktop/src/main/main.ts`；新建 `apps/desktop/test/shutdown.test.ts`。

- [ ] Step 1: 写红的用例：给主进程注入可数的 handle 登记表（更新器 timer、快捷键、通知定时器、托盘、
  文件写入的 flush），断 `before-quit` 之后**每个都登记为已释放**，且顺序稳定；再断"某一步抛错不会阻断后面的步"
  （每步各自 try/catch + 中文留痕），最后断**每一步都有上界**（卡住那一步会在上界后继续，
  这条对齐 `d550100` 那次给 server 做的 `finishClose()` 形状）。
- [ ] Step 2: `smoke:desktop` 末尾一格：让应用自然退出并等它，**退出码必须是 0**；把托盘那句 `stop()` 删掉时这一格要能红
  （spec §2 M14 就是这条：不关 handle，`app.quit()` 之后进程还活着 —— 这一格在真进程上可观测，不是"看起来有覆盖"）。

**具名变异：** 删掉通知定时器的 `stop()` → 那格 `smoke:desktop` 红（先在本机证一次它能红，再补进文档；
台账里记过一条"外观测不到的分支别写假断言"的教训，这一条是**观测得到**的，因为它就是一条活着的 handle）。

---

## 批 5：邮件提醒、打包、更新、端到端与文档

### Task 15: 服务端邮件提醒扫描器（R-P2-9）

**Files:** 新建 `apps/server/src/services/mail-reminder-scheduler.ts`、`apps/server/src/services/mail-transport.ts`、
`apps/server/test/mail-reminder.test.ts`；改 `apps/server/src/config.ts`（新增 `smtp*` 字段，**同批**要动
`deploy/.env.example`、`apps/server/.env.example`、`docs/DEPLOY.md` §2 那张表的标题键数与行 ——
`validate-env-surface` 的六处联动，见 spec §6）、`apps/server/src/index.ts`（挂上调度器并接进 `finishClose()`）。

- [ ] Step 1: 写红的用例：① 到点且 `delivered_at IS NULL` 且 `channel='email'` 的行才发；
  ② 发送成功后写 `delivered_at`，**重启不重发**；③ transport 抛错 → 不写 `delivered_at`、不吞异常、下一轮再来；
  ④ 按 `users.timezone` 换算"那一天/那一刻"，跨日界那一格要有具名用例（与 `packages/core` 的
  `startOfDayInTz` 同源，不许在服务器写第二份）；⑤ 配额/速率：单用户单轮最多 M 封（防一个用户的坏数据把 SMTP 打满），
  M 来自 config 且有读者（`config:every-field-has-a-reader-outside-config` 那条护栏会抓没读者的键）；
  ⑥ **`nodemailer` 不在依赖里**：真 transport 用**动态 import**，缺依赖时打一句中文"没装 nodemailer，邮件通道关闭"
  并让调度器停摆而不是崩。
- [ ] Step 2: `delivered_at` 写入口扩档：把 `channel='email'` 并入"`channel='push'` 那档拒绝客户端改"的同一份判断，
  **判据形状必须是"提交值与库内值不同才拒"**（P3 审查实测：写成"出现该字段即拒"会一次红掉六份夹具）；
  `channel='local'` 一字不动。测试夹具里那一族的六处不许被牵连改弱。
- [ ] Step 3: `tools/smoke-mail.mjs`：本地假 SMTP（`node:net` 起一个只认 `EHLO/MAIL FROM/RCPT TO/DATA/QUIT` 的极小服务）
  跑一整轮，判据是"假 SMTP 真收到那条含任务标题的 DATA"；`verify:deploy` 里**不**接它（前置同 `smoke:docker` 的先例）。

**具名变异：** 把"发送成功才写 `delivered_at`"改成"发送即写" → ② 或 ③ 必须红；把 ⑥ 的动态 import 换成静态 import →
`npm run typecheck`/`build` 当场红（这条要记进文档，说明为什么是动态）。

### Task 16: `electron-builder` 与 NSIS 产物

**Files:** 新建 `apps/desktop/electron-builder.yml`、`apps/desktop/build/icon.ico`；改根 `package.json`
（`build:desktop`、`dist:desktop`）、`README.md` §4 矩阵。

- [ ] Step 1: 配置照 spec §2 M12 的四条实测：`publish: { provider:'generic', url:'https://tupor.wildcreator.top/releases/' }`
  （**不配就没有 `latest.yml`**）、`win.signAndEditExecutable: false`（无签名证书）、`nsis.oneClick: true` +
  `perMachine: false`（装 `%LOCALAPPDATA%`，不需要管理员）、`files` 里带上 web dist 与 `precache.json`。
- [ ] Step 2: 构建命令要把两个 mirror 写进**脚本本身**（`ELECTRON_MIRROR=`/`ELECTRON_BUILDER_BINARIES_MIRROR=`），
  本机 GitHub 不通（M12）；同时**不**把它们塞进 Docker 或 CI 的隐式环境（`.npmrc` 那一格的历史教训：本机特有的坑要标明）。
- [ ] Step 3: 跑一次 `npm run dist:desktop`，把产物大小、`latest.yml` 正文、`.blockmap` 是否产出**原样贴进** `task-16-report.md`
  （spike 那次是 111,166,486 字节 Setup exe + 117,184 字节 blockmap，无 `latest.yml`）。

**出口判据：** `verify:desktop`（Task 17）绿。

### Task 17: `tools/verify-desktop.mjs` —— 产物与版本一致性

**Files:** 新建 `tools/verify-desktop.mjs`；改根 `package.json`（`verify:desktop`）、`README.md`。

- [ ] Step 1: 断言集合（每件都要有"摘掉它谁会红"的答案）：① `out/` 里 Setup exe / `latest.yml` / `.blockmap` 三件齐；
  ② `latest.yml` 的 `version` == 根 `package.json` 的 `version` == `apps/desktop/package.json` 的 `version`
  （照 `validate-docker-artifacts.mjs` 的 `compose:image-tag-matches-root-version` 那一族的形状）；
  ③ asar 里存在 `precache.json` 且条数 > 0（`38a5e0c` 那条离线判据不许在打包这一层漂回去）；
  ④ `electron-builder.yml` 的 `publish.url` 与 `docs/DEPLOY.md` 里写的那条 releases 地址**是同一串**
  （文档与配置分叉是本仓 §9 那一族反复出现的老问题）；⑤ 安装包**不**包含 `.env`、`data/`、`node_modules/@tupor/server`
  （桌面不该带上服务端代码与用户数据）。

**具名变异：** 把 `latest.yml` 的 version 手改成另一个号 → ② 红；把 `precache.json` 从 `files` 里删掉 → ③ 红。

### Task 18: 更新器 + 假 feed + 文档与合流

**Files:** 新建 `apps/desktop/src/main/updater.ts`、`apps/desktop/test/updater.test.ts`、`tools/fixtures/fake-releases/`；
改 `README.md`（§2 交付表、§4 矩阵、§9 限制清单、§10 那行"P2 未开始"要改）、`docs/DEPLOY.md`（releases 目录那一节 +
订正 `:143`/`:501` 那两句"必须手工编辑 clients.json"）、`docs/superpowers/specs/2026-09-30-tupor-design.md`
的 §8.1 那一行（R-P2-1 推翻它，要写回原文，别只在新文件里说）。

- [ ] Step 1: 写红的用例：① 更新器只在**打包态**启用（dev 下 `checkForUpdates` 一次都不打，
  不然每次 `npm run smoke:desktop` 都去线上拉 `latest.yml`）；② `update-available` → 托盘菜单/设置页那句话变化；
  ③ 下载失败 → 中文提示且**不**自动重试打满（重试次数有上界）；④ 用户没点"检查更新"时不弹模态打扰
  （缺省策略在实现前先定，写成用例钉住，别留给口头）。
- [ ] Step 2: 假 feed：`tools/fixtures/fake-releases/` 放一份 `latest.yml`（version 比当前高）+ 一个空壳 exe，
  `smoke:desktop` 里起一个 `127.0.0.1:<free>` 静态服务喂它，判据 = 真收到 `update-available` 且版本号 == 假源里那一串
  （spec §10 第 3 格：真下载与差量安装不在本期可验范围，这一格是它的**替代判据**，要在文档里写明替代了什么）。
- [ ] Step 3: 文档三件：README §10 表格里 P2 那一行从"未开始"改成实际交付口径（含"本期没做的那几格"），
  §9 限制清单**加**而不是折叠；`docs/DEPLOY.md` 新增"发布桌面版"一节（`dist:desktop` 产物放哪、`latest.yml` 必传、
  SmartScreen 那句"未知发布者"照上游 §15 原文写）；订正那句 `clients.json` 旧话（R-P2-5，附 M13 的证据行号）。
- [ ] Step 4: 合流预案（写进报告，不动手）：与 `feat/tupor-p1` 的冲突面在
  `README.md`、`vitest.config.ts`、`apps/web/src/lib/{sso,sw,native}.ts`、`apps/web/src/stores/data.ts` 六处；
  列清"谁的哪一版为准 + 合并后要复跑的门禁清单"。**合并与 push 都要用户下令。**

## R-P2-10：Task 8 落地补记（控制器，2026-10-05）

- **正文那句"抽一个 `issueNativeSession()` 供两处调用"没做**，理由是落地时看清了两条链的形状不同：
  `POST /api/sso/exchange` 把令牌放在**响应体**里给原生端，`GET /auth/native` 只放在 **302 的 Location fragment** 里；
  抽出来的公共部分只剩"落 users + 签会话 + 签 AT"三行，而这三行的**顺序**就是全部语义，
  复制它并不产生第二个真相源（`routes/sso.ts:57-59` 与 `routes/native.ts` 各有一段中文注释指着对方）。
  将来谁要合并，先证明有一条用例能抓到两处顺序分叉，否则就是为对称而对称。
- **正文没写、落地被抓到的一条**：`res.redirect(302, url)` 会往响应体写一句 `Found. Redirecting to <那串带令牌的 URL>`
  —— 用例原文 `expected 'Found. Redirecting to tupor://auth#ac…' to be ''`。凡是 Location 里带凭据的跳转都不许用它。
- **限流分桶比正文多一步**：`app.use(['/api/sso', '/api/auth/refresh', '/auth/native'], authLimiters(deps))` 一改，
  `apps/server/test/trash.test.ts` 那条按行首锚定的源码形状守卫当场红（它钉的是那一行的**原文**）。
  这是设计好的联动，不是脆弱：改挂载点的人必须同时看见那条守卫。
- 复跑凭证：`npx vitest run --project server` → 19 文件 / 297 条全绿；变异三条（挪挂载点、摘限流桶、改回 res.redirect）
  各自红在具名用例上，`app.ts` 每次按字节还原（`cmp` 过）。

---

## 附：本计划正文里已经核过的引用（派发时不必再怀疑，改动过就重跑）

| 引用 | 核法与结果 |
| --- | --- |
| `apps/server/src/app.ts:74` static、`:75` SPA catch-all、`:81` 404 JSON | 逐行读，成立 |
| `apps/server/src/routes/sso.ts:19` `PLATFORMS`、`:57-59` 签发三动作 | 逐行读，成立 |
| `apps/server/src/middleware/security.ts:5` `CSP_HEADER`（含 `:10` 的 `connect-src 'self'`） | grep 命中 |
| `apps/server/src/routes/auth.ts:31-37` refresh 认 `body.refresh_token` 并回 body 新令牌 | 逐行读，**桌面反代 401 续期就靠它，无需服务器改动** |
| `apps/web/src/lib/api.ts:23` 续期唯一入口（R33-6，函数在 :33）、`:52` `credentials:'same-origin'` | 逐行读，成立 |
| `apps/web/src/lib/sso.ts:96-102` `authorizeUrl`（写死 `location.origin` 在 :99） | grep + 读，成立 |
| `apps/web/src/lib/sw.ts:15` `registerServiceWorker()`（是 `async function`，不是 `export function`） | grep 命中 |
| `apps/server/test/helpers/mock-auth-center.ts:109-110` code 一次性 `codes.delete`、`:155` `codeFor()` | 逐行读，`smoke:desktop` 的发码通道用它 |
| `apps/server/test/helpers/e2e-stack.ts:123` `startE2EStack()` | grep 命中（不是 `apps/web/e2e/e2e-stack.ts`，那个路径不存在） |
| `vitest.config.ts` 四个 project | 读，本期变五个 |
| `node_modules/playwright` 存在（`_electron` 可用） | `ls` 实测 |
| `apps/desktop/src/...` 全部 | **尚不存在**，本计划就是它的形状 |
