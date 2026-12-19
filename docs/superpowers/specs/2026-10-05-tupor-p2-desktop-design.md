# Tupor P2 桌面端（Windows）— 切片设计

日期：2026-10-05　分支：`feat/tupor-p2`（工作树 `.worktrees/feat-tupor-p2`，基线 = `4215812`）
上游：`docs/superpowers/specs/2026-09-30-tupor-design.md` §8.2 / §9 / §11 的 P2 行
状态：设计已定，全部关键格子有本机实测支撑（§2），可开工

---

## 1. 本期交付 / 不做

| 内容 | 决定 | 出处与备注 |
| --- | --- | --- |
| Electron 壳（主进程 + preload + 复用 `apps/web` 构建产物） | **做** | 上游 §8.2 |
| 托盘常驻、关窗口=最小化、窗口位置尺寸记忆 | **做** | 上游 §8.2 |
| 全局快捷键 `Ctrl+Alt+N` 弹快速添加小窗 | **做**（形状见 R-P2-6） | 上游 §8.2 |
| 开机自启 | **做，但默认关**，设置页里用户主动打开才写注册表 | R-P2-7 |
| 深链登录交接（`tupor://`）+ `safeStorage` 存凭据 | **做** | 上游 §4 第 68–70 行 |
| 本地通知 + 提醒排期（`notified_keys` 去重） | **做**，跨车道依赖并发车道的 core `reminder.ts` | R-P2-4 |
| NSIS 安装包（一键、x64、无签名） | **做** | 上游 §2 决策 9、§15 |
| `electron-updater` 自建 feed | **做**，本机用 `http://127.0.0.1:<free>/releases/` 假源验到 `update-available` | R-P2-8 |
| 服务端邮件提醒（上游 §9 第 186 行把它列在 P2） | **做扫描器 + 可插拔 transport**，真 SMTP 发送那一格记进 §10 欠账 | R-P2-9 |
| macOS / Linux 包、Microsoft Store、代码签名 | **不做** | 上游 §16 的"应用市场上架"；签名见 §10 |
| 桌面小组件 / 任务栏 WebView | **不做** | 上游 §8.3 的小组件只属安卓 |
| 第二份存储实现（桌面专用 SQLite） | **不做**，理由见 R-P2-1 | 推翻上游 §8.1 那一行 |
| 服务器 CORS 白名单（`ALLOWED_ORIGINS`）为桌面而加 | **不做**，桌面不是跨源（R-P2-2）；那一格仍由 P3 的 apk 需要 | 订正上游 R-P3-3 的适用范围 |

---

## 2. 本机 spike 实测（下面每条裁决的地基）

spike 目录 `C:/Users/Wildcreator/Desktop/tupor-p2-spike`（不进仓，收尾由控制器删除）。Electron 44.5.1 + electron-builder 26，
全部经 npmmirror 下载（本机 `registry.npmjs.org` 证书坏、`github.com` 不通：实测 `curl https://github.com/… → 000`）。

| # | 量到的事实 | 决定了哪条裁决 |
| --- | --- | --- |
| M1 | 主进程运行时是 `electron 44.5.1 / node 24.21.0 / chrome 152.0.7977.130` | §4 的 TS target 与 DOM 能力 |
| M2 | **`node:sqlite` 不存在**（`typeof require('node:sqlite').DatabaseSync === 'undefined'`） | R-P2-1：主进程没有零成本 SQLite |
| M3 | 自定义特权 scheme `app://tupor` 里：`location.origin === "app://tupor"`、`isSecureContext === true`、`crypto.subtle` 可用、`localStorage` 可用 | R-P2-2：本地协议能当"同源站点"用 |
| M4 | 页面里 `fetch('/api/ping', {credentials:'same-origin'})` **被主进程 `protocol.handle` 收到**，主进程注入 `authorization: Bearer …` 后转发假上游，页面拿到 200 与原 body | R-P2-2 的核心机制 |
| M5 | IndexedDB **跨进程重启存活**：同一 `--user-data-dir` 三次启动，计数 `prev=2 → next=3` | R-P2-1：桌面继续用渲染进程 IndexedDB |
| M6 | `safeStorage.isEncryptionAvailable() === true`，`encryptString→decryptString` 往返成立，密文 47 字节 | R-P2-3：凭据落 `%APPDATA%` 是密文而非明文 |
| M7 | `Notification.isSupported() === true`；主进程 `new Notification().show()` 成功；渲染进程里 `Notification.permission === 'granted'`（桌面不需要 Web 那套申请） | R-P2-4 |
| M8 | `globalShortcut.register('Ctrl+Alt+N')` 返回 true 且 `isRegistered` 为 true（本机没被别的程序占走） | R-P2-6 |
| M9 | `app.setAsDefaultProtocolClient('tupor')` **返回 true 且不需要管理员**，但它往 `HKCU\Software\Classes\tupor` 写的 command 是 `"\…\node_modules\electron\dist\electron.exe" "%1"`（实测留下残留，事后手工删除） | R-P2-5：**dev 跑起来不许注册协议**，只有安装包注册 |
| M10 | `requestSingleInstanceLock()` + `second-instance` 事件**能拿到** `"tupor://auth#sso_code=TEST123&state=nonce1"` 这一串 argv | R-P2-5 的交付通路 |
| M11 | `app.getLoginItemSettings()` 可读（返回 `openAtLogin:false`）；**spike 没调用写入**，用户的启动项一个字没动 | R-P2-7 |
| M12 | electron-builder 26 在 GitHub 完全不通的机器上打出 NSIS 包：`TuporSpike Setup 0.0.0.exe` 111,166,486 字节 + `.blockmap` 117,184 字节 + `win-unpacked/`，**只要** ① `ELECTRON_MIRROR`、② `ELECTRON_BUILDER_BINARIES_MIRROR` 指 npmmirror，③ `package.json` 里有 `main` 字段（缺了会报 `index.js was not found in app.asar`），④ `win.signAndEditExecutable:false` | R-P2-8；`latest.yml` 这次**没产出**（要配 `publish`，见 §10 第 3 格） |
| M13 | 上游 WildAccount 侧读源码核实：`redirectPrefix` 是**单值 + `startsWith` 明文比对**（`workspace2` 那份 `server/index.js` 的 1157–1161 行，认证中心侧、仓库外文件），授权页把 code 与 **`state` 一起回显**（同目录 `public/authorize.html` 的 88–102 行），而 Tupor 注册的前缀是 `https://tupor.wildcreator.top/`（`docs/DEPLOY.md:125`） | R-P2-5：深链交接不需要动 `clients.json`（订正 `README.md` §10 与 `docs/DEPLOY.md:143` 那句"必须先手工编辑 clients.json"） |
| M14 | 主进程里起的 `node:http` 假上游会让 `app.quit()` 之后进程不退出（spike 靠 30 秒看门狗 `process.exit` 才收） | §5 的关闭链：任何常设 handle 都要挂在 `before-quit` 上关 |
| M15 | 沙箱 preload（`sandbox: true`）里：`process.argv` **同步读得到** `additionalArguments`，`ipcRenderer.sendSync` 可用，而 `require('node:fs')` 报 `module not found: node:fs` | 壳层参数（`webOrigin` / `appVersion`）走 argv，首屏就要用的那一个不等 IPC 往返；eslint ⑧「preload 禁 node 内置」的前提由这条实测撑着 |
| M16 | `app://tupor` 下 SW **本来就不可用**：`getRegistrations()` 抛 `InvalidStateError`（"document is in an invalid state"），`register()` 报 `The URL protocol of the current origin ('app://tupor') is not supported` | 订正 §7 第 2 条原本写的判据：桌面不能拿"`getRegistrations()` 为空"当判据（那个调用自己会抛）。改成"重载一轮之后控制台不留那句注册失败"，它守的是"我们压根没去试"。**apk 那一侧不一样**：它的 origin 是 `https://localhost`，注册会真成功（P3 台账 §二 T2），所以这道门必须留在 `apps/web/src/lib/sw.ts` 里，不能因为"桌面反正抛"就撤掉 |
| M17 | 开发态 `app.getVersion()` 返回的是 **Electron 自己的版本**（本机 `44.5.1`），不是 `@tupor/desktop` 的 `0.1.0` | 版本号读自己那份 `apps/desktop/package.json`；这一串会显示在设置页与更新提示里，读错就是把壳层版本说成运行时版本 |
| M18 | 主进程**不能** import `@tupor/core` 的根入口：开发态它解析到 `src/index.ts` 那份 TS，Electron 里的 Node ESM 加载器报 `ERR_MODULE_NOT_FOUND .../packages/core/src/columns.js`；同一族事实的服务器侧是 `node apps/server/dist/index.js` 必须带 `--conditions=production`（Dockerfile 的 CMD 早写了这一条） | 壳层里那份数字（`LIMITS.title` = 500）各写一遍 + 用例外壳与 core 逐字节比对钉住；批 4 要用 core 的提醒模块得走深路径 import 或先拆成零平台依赖 |
| M19 | **`app.quit()` 挡不住拿不到单实例锁的那个进程继续干活**：它的 `whenReady()` 照样跑完，于是第二实例会去 `load()` 第一个实例**正在写**的凭据文件，读到半截就按坏文件删掉。症状极难查：第一个实例打了「凭据已写入 …（461 字节）」，而盘上根本没这个文件（`existsSync` 与 `readdirSync` 两边都说没有） | 单实例锁失败那一路必须 `app.exit(0)` 硬退出，在注册协议与算路径之前；这一格由 `smoke:desktop` 第 7、8 格钉住（变异：换回 `app.quit()` → 两格当场红） |
| M20 | 冒烟 profile 放在系统 Temp 时，「应用写成功了但工具查不到」还会再来一次（Temp 有清理与杀软动作） | profile 放到仓库里被 gitignore 的 `out/` 下：判据不该测操作系统对临时目录做了什么 |
| M21 | 「401 续期失败就清凭据」这句朴素规则会在并发下误伤：登录前那几发 401 各自排一次续期，它们的失败可以比深链登录**更晚**落地，于是把刚建立的新会话连文件一起清掉 | 清之前比一手上那枚 RT：`vault.refreshToken() === 我拿去续期的那一枚` 才清。用例是 `auth.test.ts > 续期失败只清"自己拿去续期的那一枚"` |
| M22 | accelerator 的写法在 Electron 44 上实测：`Ctrl+Alt+N` 与 `Ctrl+Plus` 都**注册得起来**，而官方文档只列 `Control`、也没有 `Plus`（一次探测里 `Control+Alt+N` 返回 false 是因为前一行已经把 `Ctrl+Alt+N` 占走了 —— 同一次注册里别连着测同一个组合） | 设置项只挡一眼是垃圾的值（空、`+` 收尾、`++`、超长），**真判据交给注册那一刻**，注册失败回落旧值并说给用户听。自己写一份文法白名单一定会把合法写法判死 |
| M23 | Playwright 的 `page.close()` 在 Electron 窗口上走 CDP `Target.closeTarget`，**绕过** 主进程的 `close` 事件：拿到的判据是「页面已销毁」，而用户点 × 走的是另一条路 | 「关窗口 = 最小化到托盘」那一格必须从 `app.evaluate(({ BrowserWindow }) => ...close())` 这一侧驱动，判据是 `isVisible() === false` 且 `isDestroyed() === false` |

---

## 3. 裁决

> 写法沿用本仓惯例：一条裁决 = 结论 + 被推翻的旧说法 + 证据。**与上游 §8.1/§8.2 冲突处，本文件为准。**

**R-P2-1（存储不动，桌面用渲染进程 IndexedDB）** 桌面端**不引入 SQLite**，沿用 `apps/web` 现有的 `openIdbAdapter`。
被推翻的旧说法有两处：上游 §8.1 表里"Windows = SQLite（better-sqlite3，主进程持有，渲染进程走 IPC）"，以及
`README.md` §10 那句"桌面端不再重写存储层：`packages/core` 的 SQLite 适配器就是给 P2 复用的那一份"。
证据：① M2 —— Electron 44 主进程没有 `node:sqlite`，用 SQLite 就得把 `better-sqlite3` 按 Electron ABI 重编译，而它的
prebuild 只发在 GitHub Releases，本机 `curl github.com → 000`（M12 同源事实），这条依赖直接装不上；
② 上游给这一格的理由已经没了 —— 那句"与安卓同构"被并发车道 P3 的 **R-P3-1**（安卓也换回 IndexedDB，理由：WebView 里
IndexedDB 活得过 `force-stop`，实测在其台账 §二 T3）推翻，而"小组件跨进程只读 SQLite"那条需求上游 §8.3 写明只属安卓；
③ M5 实测 IndexedDB 在桌面跨重启存活。
连带义务：`StorageAdapter` 的实例数纪律（契约《串行化的边界》④"每个标签页/每个进程只有一个适配器实例"）必须由 R-P2-6
那个快速添加小窗满足 —— 见该条，它**不碰库**。

**R-P2-2（传输：主进程反代，令牌永不进渲染进程，服务器不用为桌面开 CORS）**
桌面把整站起在自定义特权协议 `app://tupor`（M3），并在主进程的 `protocol.handle` 里分流：
`/api/*` → 转发到 `TUPO_API_BASE`（缺省 `https://tupor.wildcreator.top`）并注入 `authorization: Bearer <AT>`；
其余路径 → 读本机 `apps/web/dist` 的产物，未命中的路径回落 `index.html`（M4 连 SPA fallback 一起量到 200）。
于是：渲染进程发的还是**同源相对路径** + `credentials:'same-origin'`（`apps/web/src/lib/api.ts:48-56`，那句 `credentials` 在 :52），
`core` 的 `HttpDeps.baseUrl/credentials/authToken` 三个口子这一期**仍然不用动**（它们是给 P3 的跨源形状留的）；
CSP 也一字不改 —— `connect-src 'self'`（`apps/server/src/middleware/security.ts:10`）里的 `'self'` 在桌面就是 `app://tupor`。
被推翻的说法："桌面必须加 CORS 才能连线上 API"——**不成立**，桌面不是跨源；`ALLOWED_ORIGINS`（P3 的 R-P3-3）那一格
只为 apk 存在，本期的 `apps/server` 侧不为桌面加任何 CORS。
401 处理住在反代里：主进程收到 401 → 用 RT 调 `/api/auth/refresh` → 成功就带着新 AT **重发一次**再回给渲染进程；
再失败才把 401 透出去（与 `core/api/client.ts` 的 `onUnauthorized` 同形，但**只做一层**，见 R-P2-3 的续期唯一入口）。

**R-P2-3（凭据只在主进程）** `tupor://auth#…` 收到的 `access_token` / `refresh_token` 由主进程落
`safeStorage` 加密的 `%APPDATA%\Tupor\tokens.enc`（M6），渲染进程**任何时刻都拿不到令牌**：preload 只暴露
`platform`、版本号、`webOrigin`、快速添加回执这几样，不含令牌。
推论三条，都必须有用例：① 登出/注销 = 令牌文件删掉 + 反代内存镜像清掉 + 渲染进程照现有 `dropLocalDb` 清库；
② 冷启动时主进程先异步把令牌读进内存镜像，反代取的是内存镜像（`authToken` 那类同步形状，别在请求路径里 await 解密）；
③ 续期只有反代这一个点（对齐 `apps/web/src/lib/api.ts:22-28` 的 R33-6"续期只有这一个点"）。

**R-P2-4（提醒：渲染进程算排期，主进程只管响）** 排期语义、`notification_id`、`notifyKey`、`notified_keys` 的读写
全在渲染进程（core + `apps/web`），主进程只做三件事：收一份"未来要响的清单"、到点 `new Notification`、把"这条我弹过了"
回执给渲染进程让它写 `notified_keys`。IPC 契约窄成两条：`reminders:set(items)`（全量替换，`{key, at, title, body, taskId}`）、
`reminders:fired(key)`。理由：库里只有渲染进程能读（R-P2-1），而"到点弹"这件事不需要数据；两条通道谁负责什么，按 M7 定。
**跨车道依赖**：`packages/core/src/reminder.ts` 与 `notified_keys` 那张本地表是并发车道（P3 批1）**此刻正在写、还没提交**的
东西（2026-10-05 10:36–10:39 实测 `reminder.ts` 22,826 字节未跟踪 + `columns.ts`/`schema.ts`/`sqlite.ts` 被同一车道改着），
本期把这格排在**批 4**，开工前先确认它已进 `feat/tupor-p1`；`setTimeout` 的 `> 2^31-1 ms` 溢出用"分段续睡"解决，
不许写成"到 24.8 天以上的提醒就不管"。

**R-P2-5（深链交接：浏览器停在 https 域，最后一跳由服务器 302 到 `tupor://`）**
时序：① 渲染进程要登录 → 主进程在 `will-navigate` 上拦下跳出 `app://tupor` 的那一跳，把 URL 里的 `state` 记成"我等的那一个"，
再 `shell.openExternal(url)`（上游 §8.2 那句"不加载远程 URL"由此成立：窗口里永远只有本地协议）；
② 用户在系统浏览器里登录 WildAccount → 回跳 `https://tupor.wildcreator.top/auth/native?sso_code=…&state=…&platform=windows`；
③ `apps/server` 新增这一条 **GET 路由**：验 `platform ∈ {windows, android}`，按现有 `exchangeSsoCode(...)` 兑换（`routes/sso.ts`
的 platform 分岔早就给原生端返回 body 里的令牌，不下 cookie），然后 `302 Location: tupor://auth#access_token=…&refresh_token=…&expires_in=…&state=…`，
响应带 `Cache-Control: no-store`，日志里令牌与 code 一律打码；
④ 已开着的主进程从 `second-instance` 的 argv 收到那串（M10），比对 `state` 与自己记下的那一个，不符就丢弃并界面提示"登录校验不匹配"。
证据链两条，值得记下来：**不需要**动 WildAccount 的 `clients.json` —— 它按 `startsWith` 比对单个前缀（M13），而注册前缀是
`https://tupor.wildcreator.top/`（`docs/DEPLOY.md:125`），`/auth/native` 天然落在前缀内；而"把 `tupor://` 直接注册成回调前缀"
那条路**走不通**，因为前缀是单值，换成深链就把 Web 端登录弄坏了。因此 `README.md` §10 与 `docs/DEPLOY.md:143` 那句
"P2 开工前必须先手工编辑 clients.json"要改掉（本期文档里订正）。
挂载位置是硬约束：`apps/server/src/app.ts:75` 那条 SPA catch-all（`app.get(/^\/(?!api).*/)`）会吞掉 `/auth/native`，
新路由必须排在 `express.static`（`:74`）**之前**。
另外 M9 那条坑写成一条纪律：`setAsDefaultProtocolClient` 在未打包状态下会把协议指向"我这个 electron.exe + 脚本"，
所以**dev 模式一律不注册**（本机实测留下 `HKCU\Software\Classes\tupor` 残留，spike 之后已删除），协议注册只由 NSIS 安装包做。

**R-P2-6（快速添加小窗不碰库）** 全局快捷键弹的是主进程自己造的**一个极简窗口**（本地字符串 HTML，不加载 SPA、
不打开 IndexedDB、不起第二个同步引擎），它只收一行文字并按回车/`Esc`，把文本经 IPC 交给主窗口，由主窗口走
**既有**的 `QuickAdd`/`stores/data.ts` 写入口落库。理由：R-P2-1 之后桌面只有一份库连接，而契约《串行化的边界》④
禁止第二个实例；"多窗口各开一个引擎"是上游没写、但落到这份代码里必炸的那一格。快捷键默认 `Ctrl+Alt+N`（M8 实测可注册），
被占用时界面要说"这个组合键已被系统或其他程序占用"，而不是静默失效。

**R-P2-7（开机自启默认关）** `setLoginItemSettings({openAtLogin})` 只在用户于设置页主动打开那一格时才调用；
缺省不动注册表。设置项持久化在 `%APPDATA%\Tupor\settings.json`（`{openAtLogin, minimizeToTray, apiBase, shortcut}`），
写入走"读—改—写整份"，任何一项解析失败都回落缺省并留一句中文。理由：改用户机器的启动项是**外部可见状态**，
spike 阶段连读都只读不写（M11）。

**R-P2-8（更新：generic feed，本机用假源验到 `update-available`）** `electron-updater` 的 feed 指向
`https://tupor.wildcreator.top/releases/`（上游 §8.2），本期验收判据是**本机起一个静态假源目录**（`tools/free-port.mjs` 要空闲端口）
放 `latest.yml` + 一个更高版本的空壳包，量到 `update-available` 事件与 `version` 对得上；真下载/安装/差量（`.blockmap`）
那一格记 §10。`publish` 必须配在 `build.publish`，否则 M12 那次实测**不产出 `latest.yml`**（只有 Setup exe 与 blockmap）。

**R-P2-9（邮件提醒：扫描器做，投递口做成可注入）** 上游 §9 把"服务端邮件"列在 P2。本期实现
`apps/server/src/services/mail-reminder-scheduler.ts`：按 `trash-janitor.ts` 那三条纪律（有界周期、停止即不再排、关闭链里 `stop()` 先于 `db.close()`）
每分钟扫 `reminders` 里 `channel='email'` 且 `delivered_at IS NULL` 且到点的行，按 `users.timezone` 换算，
投递走注入的 `transport` 端口（测试用假 transport），成功写 `delivered_at`。**真 SMTP 凭证本机没有、`nodemailer` 至今不是依赖**，
所以"真发出去一封"记进 §10 欠账；`nodemailer` 作为**可选 transport 实现**进代码但不进 `package.json`（缺依赖时给中文提示，
不是 `ERR_MODULE_NOT_FOUND` 崩进程）。
`delivered_at` 的写入口口径与并发车道对齐并**扩一格**：P3 的 R-P3 只写了"`channel='push'` 的行拒绝客户端改 `delivered_at`"，
本期把 `channel='email'` 并入同一档（服务器投递台账，LWW 不能让离线端把已发的复活），`channel='local'` 仍不动（那是端上自己的事，
端上有 `notified_keys`）。判据形状必须是"**提交值与库内值不同才拒**"—— P3 的审查实测过：写成"出现该字段即拒"会一次红掉六份夹具。

---

## 4. 架构与文件落点

```
apps/desktop/                     ← 本期新增，npm workspace `@tupor/desktop`
  src/main/
    main.ts            装配：单实例锁 → scheme → 窗口/托盘/快捷键/更新器的启动顺序与关闭链
    scheme.ts          registerSchemesAsPrivileged + protocol.handle（静态 + SPA fallback）
    api-proxy.ts       /api/* 反代：注入 Bearer、401→refresh→重发一次、日志打码
    token-vault.ts     safeStorage 读写 tokens.enc、内存镜像、清除
    deep-link.ts       tupor:// 解析（auth / task/<id>）、state 比对、second-instance 转交
    login.ts           will-navigate 拦截 + openExternal + 记 state
    tray.ts            托盘图标与菜单、关窗口=最小化
    window-state.ts    位置尺寸记忆（settings.json）
    quick-add.ts       全局快捷键 + 极简小窗（不碰库，R-P2-6）
    notifications.ts   reminders:set/fired、分段续睡、Notification 与点击聚焦
    updater.ts         electron-updater、feed、菜单那一句"检查更新"
    settings.ts        settings.json 的读—改—写与缺省回落
    paths.ts           userData / dist 目录的唯一来源（打包内外两条路径）
  src/preload/preload.ts   contextBridge：platform / version / webOrigin / quickAdd / reminders
  test/                    vitest project `desktop`（node 环境，纯逻辑 + 假 electron 注入）
  electron-builder.yml     appId / productName / nsis / publish / files
```

主进程与渲染进程之间**只有一条 IPC 契约**（`reminders:*`、`quick-add:text`、`window:focus-task`），
它必须写成一份共享的 `src/ipc.ts` 类型表，两端不许各写字符串。

## 5. 关闭链（M14 逼出来的一格）

`before-quit` 里按序：停更新器 → 停快捷键（`globalShortcut.unregisterAll()`）→ 停通知定时器 → 关托盘 →
关所有窗口 → 落 `settings.json`（含窗口位置）；每一步都有上界，任何一步抛错都只留中文日志不阻断下一步。
spike 的教训（M14）：主进程里任何常设 handle（http server、interval、socket）没关，`app.quit()` 之后进程照样活着。
这条要有用例：假 handle 记账，断"关闭链把它关了"。

## 6. 门禁与常设工具

现有九条（`check:native` `lint` `typecheck` `test` `build` `smoke:entry` `test:e2e` `verify:deploy` `smoke:nginx`）
全绿是基线，本期新增：

- `npm run build:desktop` —— `tsc` 编主进程 + `electron-builder --dir`（不打安装包的快档，供 CI/本机冒烟用）
- `npm run test:desktop` —— vitest project `desktop`（不启真 Electron，纯逻辑；`vitest.config.ts` 从四 project 变五 project）
- `npm run smoke:desktop` —— `tools/smoke-desktop.mjs`：用 `playwright` 的 `_electron`（M1 证明 `node_modules/playwright` 在）
  起**真 Electron + 真 web dist + 真 apps/server + mock 认证中心**，跑出口判据那条"离线改 10 条 → 重启 → 联网 → Web 端一致"，
  逐格打退出码；没有 Electron 或起不来时**大声非 0**，不许 `exit(0)` 装绿（照 `tools/docker-probe.mjs` 的 `requireDaemon()` 先例）
- `npm run verify:desktop` —— `tools/verify-desktop.mjs`：断 `out/` 里 Setup exe、`latest.yml`、`.blockmap` 三件齐、
  `latest.yml` 的 `version` 与根 `package.json` 一致、asar 里带了 `precache.json`（`38a5e0c` 那条修的产品判据不许在打包这一层漂回去）

护栏的连带义务（本仓已知"六处联动"那一族）：新增 `TUPO_API_BASE`/`TUPO_UPDATE_FEED` 这类**桌面自己的**变量走
`apps/desktop` 的 settings/env，**不进** `apps/server` 的 `config.ts`，因此不撞 `validate-env-surface` 的键数断言；
而邮件提醒的 `SMTP_*` 是服务器变量，**必须**同步 `deploy/.env.example`、`apps/server/.env.example`、`docs/DEPLOY.md` §2
那张表的标题键数与行引用，否则 `config:every-field-has-a-reader-outside-config` 与表覆盖那条当场红。
新 script 必须进 `README.md` §4 矩阵（`readme:every-script-documented` 会抓）。

## 7. 界面：桌面要改的只有四格

1. `env` 里没有 `VITE_DESKTOP`：桌面靠 preload 注入的 `window.__tuporDesktop` 判定，`apps/web` 编译产物**与 Web 端同一份**（不分两条构建）。
2. Service Worker 不注册（`apps/web/src/lib/sw.ts:15` 的 `registerServiceWorker()` 加第三道门："原生壳里直接 return"）—— 依据是 M16 与并发车道给 apk 记的 **T2**：桌面与 apk 都有 `navigator.serviceWorker` 这个对象，不 gate 就会**每次都去试一把**；桌面上这把会抛（自定义协议不被支持），症状是控制台一句没人接的中文红字，apk 那边则真的注册上、真的开始拦。所以门留在 `sw.ts` 内部而不是各壳自己写（R42-2 的同一条理由）。
3. 登录按钮那一跳：`sso.ts` 的 `authorizeUrl()` 里 `redirect_uri` 现在写死 `location.origin + '/auth/callback'`（`apps/web/src/lib/sso.ts:96-102`（写死的那一格在 :99））；桌面要把 origin 换成 `TUPO` 的 `webOrigin` 并把路径换成 `/auth/native`。做成 `authorizeUrl(base, clientId, state, opts?)` 的**第 4 个可选参数**，Web 端行为一字不变（用例先红在"桌面档"上）。
4. PWA 安装提示那一格在桌面隐藏（`AppShell`/设置页里那句"装到桌面"对桌面用户是假话）。

## 8. 批次与出口判据（计划正文见 `docs/superpowers/plans/2026-10-05-tupor-p2-desktop.md`）

| 批 | 内容 | 出口判据（必须具名可跑） |
| --- | --- | --- |
| 1 | 壳层骨架：workspace、scheme、静态服务、真 dist 起窗 | `test:desktop` 绿；`smoke:desktop` 的"窗口起来且标题栏是 Tupor、`location.origin === 'app://tupor'`"两格真跑到；九条门禁一字没红 |
| 2 | 认证：反代 + vault + 深链 + 服务器 `/auth/native` | 假认证中心 + 真 server 走完整跳：`state` 对上 → 令牌落盘是**密文**（`run-as`  equivalent = 读文件断言前 8 字节不是 `access`）→ `/api/me` 200；`state` 不符时令牌**不落盘** |
| 3 | 托盘 / 关窗最小化 / 窗口记忆 / 自启开关 / 快捷键小窗 | 快捷键小窗回车 → 主窗口里出现那条任务且**小窗没开库**（断 IPC 只传文本）；`openAtLogin` 缺省 false 且用例断"没调用写入" |
| 4 | 提醒与本地通知（等并发车道） | 排期到点 → 假 Notification 记账看到那条 title；回执 → `notified_keys` 有那把 key；同一 `(task_id, remind_at)` 再排一次**不响第二遍** |
| 5 | 打包 / 更新 / 端到端 / 文档 | `verify:desktop` 三件齐；假 feed 上量到 `update-available`；`smoke:desktop` 的"离线改 10 条 → 重启 → 联网 → Web 端全部一致"整条绿；README/DEPLOY 与 §10 欠账表同步 |

## 9. 与并发车道（P3）的接缝

- 本期**不动** `packages/core/src/storage/**`、`columns.ts`、`schema.ts`、`types.ts`（P3 批1 正在写的六份文件），
  也不动 `apps/web/src/views/**` 的移动断点那一族；需要它们的东西一律排在批 4，且开工前先 `git -C .worktrees/feat-tupor-p1 log` 确认已提交。
- `/auth/native` 与 `platform` 分岔：本期实现**同时支持 `windows` 与 `android`**（就是 `routes/sso.ts:19` 那三个值里的两个），
  好让 P3 的 Task 24 直接复用这一条路由而不是再写一份；这一点在计划正文里点名。
- 两条分支合并时预计冲突：`README.md`（§4 矩阵、§2 交付表）、`vitest.config.ts`（projects 列表）、
  `apps/web/src/lib/sso.ts`、`apps/web/src/lib/sw.ts`。合并策略在计划末尾那条"合流任务"里写。

## 10. 本期不可验的格子（欠账表，逐条写前置）

| # | 格子 | 缺的前置 |
| --- | --- | --- |
| 1 | 真 HTTPS 域上的深链整跳（`https://tupor.wildcreator.top/auth/native` + 真 WildAccount + 真浏览器弹"打开 Tupor?"） | 线上部署与 `clients.json` 里那条 `tupor` 记录在线；本机只有 mock 认证中心 |
| 2 | 装到 `%LOCALAPPDATA%` 之后 NSIS 写的那个 `tupor://` 键是否真把链接交给装好的 exe（M9/M10 只证了 plumbing） | 需要真双击一次安装包；本期用 `start tupor://…` 的替代判据 + 装机手测清单 |
| 3 | 更新的真下载与差量安装（`.blockmap`） | 需要 `releases/` 目录真上线；本期只验到假 feed 上的 `update-available` |
| 4 | SmartScreen"未知发布者"那一句的实际长相 | 无代码签名证书（上游 §15 已接受这一格） |
| 5 | 真发邮件 | SMTP 凭证；`nodemailer` 不进依赖 |
| 6 | macOS / Linux | 不在范围（§1） |
| 7 | 提醒 > 24.8 天那一段的分段续睡在**真机睡醒后**是否补响（Windows 睡眠/休眠期定时器不跑） | 需要真机睡眠一夜；本期用"醒来重算排期"的算法判据 + 假 timer 用例 |
| 8 | 未打包 dev 模式下的通知点击（M7 的 `Notification.isSupported()` 在打包后要复量一次） | 装机后复跑 `smoke:desktop` |
