# Tupor · 待办

WildCommunity 全家桶里的一个多平台 Todo：**按用户隔离、无协作**，本地优先 + 服务端为唯一真相源。

当前版本 `0.1.1`。**生产已上线**：`https://tupor.wildcreator.top`（Docker + nginx + Let's Encrypt；部署事实见 `docs/DEPLOYED.md`）。
三端都已落在 `main`：

- **Web**（P1 + P4 五批 + P5）：九个视图 + 登录页，PWA 可安装 + 离线外壳；月历、统计、拖拽改期、番茄钟、导入导出、系统日历（CalDAV 镜像）。
- **Windows**（P2）：应用内登录窗、主进程 API 反代、safeStorage 凭据库、托盘 / 窗口记忆 / 开机自启、全局快捷键快速添加、到点通知、自动更新。
  `npm run smoke:desktop` 12/12 真跑通过；`verify:desktop` 23/23。安装包与便携 zip 在 `https://tupor.wildcreator.top/releases/`。
- **Android**（P3 批 1–5）：Capacitor 壳 + 自有 Java（Keystore / 深链 / 端上闹钟 / 只读小组件 / 系统分享 / 系统日历桥 / UnifiedPush）。
  端上闹钟与自建 Web Push，**一条厂商 Kit 都不接**。`npm run smoke:android` 十一格在模拟器上两次同数全绿。

本 README 里出现的每一条命令都在本机（Windows，node 24.20.0 / npm 11.19.0）真跑过；
**能跑到的都带着自己的退出码与实跑读数**，逐条贴在 §4 那张矩阵里，规模快照在 §6；
跑不动的、因环境未验的都原文留在 §4.1 与 §9，不折叠成"详见别处"。

---

## 1. 定位

任何持有 WildAccount 账号的用户登录后，拥有**自己独立的**任务数据：用户之间不共享、不协作、不指派，
登录只用来做两件事 —— 确认身份、跨设备同步。

三端交付：Web（已部署）、Windows exe（安装包 + 便携 zip + 自建更新源）、Android apk（侧载 + **端上闹钟与自建 Web Push，不接任何厂商 Kit**）。
三端读同一份数据、同一套校验与投影规则 —— 那一份住在 `packages/core`，服务端与三个外壳都只读它，不抄第二份。

设计文档：`docs/superpowers/specs/2026-09-30-tupor-design.md`（§1 定位、§11 阶段划分、§16 明确不做）。

**给用户看的产品介绍**在 `landing/`：`landing/index.html` 是零依赖单文件落地页（双击即开，也是线上发布的那份），
`landing/DESIGN.md` 是它的设计规范与文案口径。README 这一份是工程台账，不是营销页。

---

## 2. P1 已交付范围

| 层 | 内容 |
| --- | --- |
| `apps/server` | Express + `better-sqlite3`（WAL、`user_version` 迁移）；SSO 授权码兑换、Tupor 自有会话（`httpOnly + SameSite=Lax` 的双 cookie：AT 全站、RT 只发 `/api/auth`）、`sync/push` 与 `sync/pull`、回收站（30 天后由 janitor 物理清除）、三档配额（任务 20000 / 清单 1000 / 标签 500）、安全头与两档限流、账号注销＝物理删除含墓碑 |
| `apps/web` | Vue 3 + Vite SPA；浅色为默认、只在移动断点跟随系统深色；全中文（含空态与错误态）；七个视图 + 登录页；PWA 可安装 + 离线外壳（原生 Service Worker，不引 Workbox）；本地优先的 IndexedDB + 后台同步循环 |
| `apps/android`（P3 批4，`@tupor/android`） | Capacitor 8 的安卓壳，**自有代码是 Java**（只有装进来的 Capacitor 插件是 Kotlin）：五枚自有 `.java` —— `MainActivity`（装配那一趟）、`TuporSecureStorePlugin`（凭据落 AndroidKeystore，磁盘读不出明文）、`TuporDeepLinkPlugin`（`tupor://auth#…` 与 `tupor://task/<id>` 两类深链，按 `#` 手工拆、不用 `new URL()`）、`TodayWidgetProvider`（**只读 JS 写出的那份快照，不重算"今天"**）、`ShareActivity`（系统分享面板 → 只追加写 outbox，不碰网络）；`capacitor.config.json` + `res/xml/widget_today_info.xml` + 两份布局。**推送口径**：一条厂商 Kit 都不接，厂商通道在服务端是显式 no-op（口径原文见 §10 那一行的「推送口径」；构建面那半截由 `apps/web/test/manifest-transport-guard.test.ts` 钉着 —— 那枚能让 FCM 插件自动生效的 `google-services.json` 必须不在盘上）。守它的两把：`npm run check:native`（不需要设备）与五把设备冒烟 `smoke:secure-store` / `smoke:deeplink` / `smoke:device-session` / `smoke:alarms` / `smoke:widget`（缺 adb / 缺设备 / 缺 apk / 缺 JDK 一律大声非 0，绝不 skip 成绿） |
| `packages/core` | 数据模型与校验（服务端与客户端共用同一份规则，杜绝"本地存得进去、上传被拒"）、`StorageAdapter` 两套实现（SQLite / IndexedDB）、同步引擎（分批、LWW、退避、水位线、快照压缩）、视图纯计算（逾期 / 今日 / 今天完成 / 收集箱 / 按清单 / 按标签 / 子任务树 / 回收站 / 搜索 / 侧栏计数；三档"用量"由服务端 `/api/me` 现算，不在 core） |
| 部署产物 | `deploy/Dockerfile`（三阶段）、`deploy/docker-compose.yml`、`deploy/.env.example`、根 `.dockerignore`、`deploy/nginx-tupor.conf` |
| 常设工具 | `tools/` 下那一族（**件数不在这里写死** —— 它由 `readdirSync` 数，写死一次就开始漂，§7 与 §9.1 第 16 项各记了一次实例；逐件说明见 `tools/README.md`，跑法与判据见 §4），全部带断言、可复跑 |
| 上线手册 | `docs/DEPLOY.md` 十二节：§1 那批只有本人能做的外部动作（DNS / 目录 / certbot / WildAccount 登记 / `.env` / nginx / 启动与验收）、27 个环境变量、TLS 与两枚 cookie、`trust proxy` 的跳数前提、413 的两种来源、docker 与裸机两条路径、发布流程、回滚与备份 |

### 2.1 P4 第一批（同一分支上，`v0.1.0-p1` 之后）

| 能力 | 落在哪 | 口径 |
| --- | --- | --- |
| **重复任务** | `packages/core/src/repeat.ts`（语法 `every:<1..999>:<d\|w\|m\|y>`、按账号时区守恒墙钟的下一次发生、月/年从 `repeat_from` 锚点钳位、名字派生的发生 id）+ `apps/web/src/stores/data.ts`（勾一下生成下一次）+ 编辑器下拉与行上 ↻ 徽标 | 唯一解释处在 core：本地写入口与服务器 push 调同一份 `validateTask`，所以规则收紧双端同时生效。子任务不设重复、有规则必须有截止日与锚点 |
| **快速添加语法糖** | `apps/web/src/lib/quickadd.ts` + `QuickAdd.vue` | 认 `今天/明天/后天/大后天`、`周X/星期X/礼拜X`、`每天 每周 每N天`、`每周一…周日`、`!1..!4`、`#标签`；**词内不认指令**（「今天要做的」整句是标题），回车之前把"被理解成了什么"回显在输入框下面 |
| **全局快捷键 + 键位表** | `apps/web/src/lib/shortcuts.ts` + `ShortcutHelp.vue` + 设置页那一格 | `n` 主输入口、`/` 与 `Ctrl/⌘+K` 搜索、`1..7` 切七屏（第二批把 `6`=日历、`7`=统计补进了同一张表）、`?` 开关键位表、`Esc` 关；输入控件与输入法组合内不劫持，认不出的键不 `preventDefault` |
| **数据导出** | `apps/web/src/lib/export.ts` + 设置页 | JSON（整行原样、剥掉两个本地列）/ Markdown（按清单分组）/ CSV（含公式注入防线）。**导出的是这台设备的本地库**，含还没推上去的改动 —— 文件里与界面上都写着这一句 |
| 已记账遗留收掉 | `config.ts`（`PORT` 回落现在会警告，形状退回十进制串）、`index.ts`（关闭链抽出 `finishClose()` + 强制超时上界 + `closeIdleConnections()`）、`tools/make-icons.mjs` + `index.html`（`apple-touch-icon` 180×180） | 见 §9 第 4 与第 6 条的"已修"标注 |

### 2.2 P4 第二批（同一分支上，日历与统计）

| 能力 | 落在哪 | 口径 |
| --- | --- | --- |
| **月历视图** | `packages/core/src/calendar.ts`（`monthGrid` 一次成桶：每格带着 `start/end` 日界、`due`、`open`、`isToday`）+ `apps/web/src/views/CalendarView.vue` | 格子归属只认账号时区那一日（`startOfDayInTz` / `dayKeyInTz`），视图不自己数；**翻月传的是相对 `state.now` 的月偏移**，链式传锚点会把 31 号钳成 28 号后一路走偏。点一格是在原地展开那一天的任务，不跳路由 |
| **统计视图** | `packages/core/src/stats.ts`（`completionStats` / `doneRatio`，默认窗口 30 天、界面取最后 14 根柱）+ `apps/web/src/views/StatsView.vue` | 逾期判据与 `views.ts` 的 `overdueTasks` 同一句（严格早于今日 00:00），两屏不会一个说逾期一个说今天；「未完成」那一列直接取 `sidebarCounts().lists`，与侧栏徽章不可能分叉。**没有「新增趋势」这一格**：`tasks` 表里没有 `created_at`（spec §5 那张表是权威），拿 `client_updated_at` 画出来是一条假曲线 —— 宁可少一栏 |
| 两处入口 | 侧栏「日历 / 统计」两格 + 路由 `/calendar` `/stats` + 快捷键 `6` `7`（同一张 `SHORTCUTS` 表，键位表浮层自动带上） | 视图总数从七个变成九个（加登录页共十个组件），`shell.test.ts` 那份「已装屏」清单与 e2e 的 landmark 计数同步跟上 |
| 两个 e2e 护栏缺陷修掉 | `mock-auth-center.ts`（新增 opt-in 的 `POST /api/mock/new-code`）+ `e2e-stack.ts`（不再预发码批）+ `e2e/helpers.ts`（一次登录现场领一枚）；`packages/core/src/sync/engine.ts`（`notifyLocalWrite` 在防抖窗口内补计 `pending`） | 前者治"一条红变成十几条红"：用例失败后 Playwright 换新 worker 进程，env 里那批码对新进程是同一份快照，它领到的正是上一个进程兑换过的码。后者治"顶栏那句已同步是假的"：`countPending` 此前只在一轮结束时跑，写完的那 2 秒里库里躺着脏行而徽章说好消息 —— §5.1 记了很久的「断网①」不稳定就是这两格叠出来的 |

### 2.3 P4 第三批（同一分支上，导入）

| 能力 | 落在哪 | 口径 |
| --- | --- | --- |
| **导入（JSON 那一档）** | `apps/web/src/lib/importplan.ts`（**纯规划器**：吃文件读数 + 本机读数，产出"要写哪些行、哪些为什么不写"）+ `stores/data.ts` 的 `applyImport`（一次 `adapter.tx`，全有或全无）+ 设置页那张卡 | 四种合并结果只按 `client_updated_at` 判（与 LWW 同源），**相等也跳过**；文件里的墓碑不写、本机已是墓碑的行也不被复活（删除那条路归回收站）；引用断裂**整份拒收**，不做"塞进收集箱"那种兜底；落库那一行 `user_id` 改挂当前身份、`rev` 归 0（服务器会拒"行归属与当前登录用户不一致"）；**同名标签不合并**，但预告里数出来告诉用户 |
| 两步走，确认之前一行都不写 | 同一张卡：选文件 → 预告（写几行 / 跳过几行 / 改挂几行 / 同名标签几个 / 导入后有几条活任务）→「确认导入」 | 少这一格，导入就是一次用户看不见后果的批量写。失败那一句说的是"一行都没落"，因为落库确实是一发事务 |
| 额度数字不在客户端复写 | 预告只报"导入后本机有 X 条活任务"；真超了由 push 那面 `blocked: 'quota'` 的墙挡 | `MAX_IMPORT_ROWS = 5000` 限的是**浏览器**（长事务会把界面钉住），不是账号能存多少条 —— 抄一份 20000/1000/500 就是第三处会漂移的地方 |
| 只认 JSON | Markdown 与 CSV 拒收，界面把原因说出来 | 那两份是给人读的，字段边界不再可逆（标题里一个逗号就能改掉列的含义），拿它们当数据源等于让用户猜自己的数据 |
### 2.4 P4 第四批（同一分支上，日历上的拖拽改期）

| 能力 | 落在哪 | 口径 |
| --- | --- | --- |
| **拖一条到另一格 = 改期** | `apps/web/src/lib/reschedule.ts` 的 `dueForDrop`（算该写成什么）+ `CalendarView.vue` 的 `onDropDay`（谁被拖、落到哪格）+ `TaskRow/TaskList` 的 `draggable` 开关 | **一个新写路径都没加**：落点算完还是走 `patchTask`，校验、标脏、`nextStamp` 全在里面。少这一格，一次拖拽能生出两条待推送的行 |
| 搬的是墙钟时刻，不是毫秒差 | core 的 `sameWallTimeOnDay`（`packages/core/src/calendar.ts`） | 21:30 的事拖到明天还是明天 21:30。按"相距多少毫秒"搬的话，跨夏令时那两天会变成 20:30 / 22:30，界面上完全看不出不对 —— 只有到点提醒响起来那天才发现。钉住这一条的是**源日本身是 23 小时 / 25 小时**的那两天（`America/New_York` 2026-03-08 / 2026-11-01）；前面五条 DST 用例在两种算法下同值，不构成证据 |
| 只搬这一次发生 | 同上，`repeat_from` 一个字不动 | 带重复规则的行拖一次，下一次仍按序列锚点排。"整条序列换日子"归编辑器：两个语义挤在一个手势上，用户无法预期自己刚刚拖动了什么 |
| 手滑拖回原格什么都不写 | `onDropDay` 里 `task.due_at === due` 那一行 | 少这一句，"拖过去又拖回来"会让那条任务变脏、推一次，并在别的设备上留下一次毫无内容的 LWW 胜者 |
| 反馈：拖完把选中格挪过去 | `pickedKey.value = day.key` | 用户得看见"它去哪了"，否则那一天在面板里凭空少一条又找不到 |

**可达性边界（写清楚，不当缺陷藏着）**：HTML5 拖放只服务鼠标（spec §13.3）。键盘与触屏走既有那条路 ——
点开那一行 → 抽屉里的日期字段。界面上不加"长按可拖动"这类提示，也不把它写成"支持触屏"。

**测试分层里的一条反直觉（spec §13.4，实测得来）**：`dragstart` 里不调 `dataTransfer.setData()` 的拖拽
会被 Chromium 判成空拖直接取消，但**这一格在 e2e 里看不见** —— 删掉那三行、重建 `dist`、再跑
「日历上真拖一次」，Playwright 的合成拖拽照旧绿（它自己造 `DataTransfer`，不走浏览器那条策略）。
所以那条硬要求由 `apps/web/test/drag-reschedule.test.ts` 末那一格钉住：递一个记账的假 transfer，
断它被写入 `['text/plain', 那条的 id]` 且 `effectAllowed` 变成 `move`。**别把 e2e 全绿当成这一格的凭据。**
（同一件事在 §14.2 那一格是反过来的：把"刷新 = 重开这一轮"那种写法变异进去之后，
e2e 的「真浏览器里跑一轮」当场红 —— 那才是 e2e 该钉的东西，见 §5.4。）

### 2.5 P4 第五批（同一分支上，番茄钟：本机专注计时）

| 能力 | 落在哪 | 口径 |
| --- | --- | --- |
| **25 / 5 / 15 那张表** | `packages/core/src/pomodoro.ts`（时长、`nextPhase`、`phaseLabel`、历史投影）| 三端只读这一份。桌面壳与安卓壳各写一遍 25 分钟，迟早写出三种番茄；中文说法也只在这里（与 `repeatRuleLabel` 同族）|
| 一轮怎么跑 | `apps/web/src/stores/focus.ts`（`startRound` / `stopRound` / `tickFocus` / `loadFocus`）+ `views/FocusView.vue`（`/focus`，侧栏「专注」，快捷键 `8`）| **进度住在 `endsAt` 里，`setInterval` 只负责叫醒渲染**：浏览器把后台标签页的定时器节流到一分钟一次，靠每秒 `-1` 的写法切走十分钟回来还显示"还剩 25 分钟"，而那一轮早就过去了 |
| 只记完成的轮次 | `stopRound()` 一个字节都不写历史 | 「今天 N 轮」数的是完成，不是"按过几次开始"。少这一格，那一格数字就废了 |
| 一轮跑完不自动接下一轮 | `settle()` 里 `endsAt = null` | 自动接的话"切走 40 分钟回来该算几轮"这道题没有正确答案，而界面上会凭空多出没人跑过的轮次 |
| 补账落回那一轮自己的那一天 | `settle()` 两处都用 `endedAt`（记的那条 + 问"第 4 轮"的那个 `focusRoundsOnDay`）| 晚发现的账要落回它自己的那一天；拿发现时刻去数，昨天深夜那一轮会被数成"今天 0 轮"，而 `0 % 4 === 0` 成立 —— 用户回来看到的是"去长休息"。这一格是落地时**真红过**才定下来的 |
| 存在哪一格 | `localStorage`，键 `tupor:focus-history:<uid>`，值是 `{running, history}`，上限 400 条（写满丢最老的）| **没有新表、没有 schema 版本、没有服务端迁移**（spec §14.0 订正了 §11 那句旧判断）。与 `last-user.ts` 同族：尽力而为、绝不当前提，隐私模式里读写都抛，界面照常跑只是不记 |
| 按身份分键 + 登出带走 | `focusKey(uid)` 是唯一拼法；`stores/session.ts` 的 `signOut()` 与 `clearLocalAfterDeletion()` 各落一刀 `forgetFocus(uid)` | 「库没了，钥匙也必须没」那条隐私线的第三个落点。两个函数两处落点，各有一格用例（只测登出那一支的话，删掉注销那一支的调用照样全绿）|
| 到点不响 | 界面把"这一轮完了，去休息"换成活的读数 | 不出声、不弹系统通知 —— Web 端浏览器推送通知在 §2「明确不做」里，真到点提醒归 P2 那条链路 |

**可达性**：倒计时用 `role="timer"`，`aria-live` 只包阶段那一句（每秒播报是噪声，这一格有用例钉着）；
开始/停止是两枚真按钮，键盘走 `8`，没有新增手势。



**P1 里"有表有同步、没有下发通道"的一格要说清**：`reminders` 表与它的同步在 P1 就建好了（`ALLOWED_COLUMNS`（`packages/core/src/columns.ts:27-40`）），
但提醒的实际下发是 P2（本地通知 + 服务端邮件）与 P3（HMS 推送）—— 现在建一条提醒只会被存下来并同步走，不会有任何东西到点响。

### 2.6 P5（2026-12-16）：日程与 Nextcloud（CalDAV）

| 能力 | 落在哪 | 口径 |
| --- | --- | --- |
| **第六张同步表 `calendar_events`** | `packages/core/src/{columns,types,validation,events}.ts` + 两套存储适配器 + 服务端迁移 007 | 与 `tasks` 分开而不是复用：任务有完成态/子任务/清单归属，日程有 `start_at`/`end_at`/`location`/`uid` —— 塞进同一张表会让两侧的校验互相拖累，而 `done_at` 对一条日程没有语义。**不加配额档**（`QUOTA` 仍只有 tasks/lists/tags）：日程是外部日历的镜像，拿它卡额度等于让用户"删几条日程才能建任务" |
| **Nextcloud 登录与传输：交给 DAVx⁵** | 本仓**零代码** | 这是本条最要紧的取舍。DAVx⁵ 负责 CalDAV 的 PROPFIND 发现、ETag 乐观锁、iCalendar 解析、账号凭据保管；Tupor 只读写 Android 的 `CalendarContract`。代价是只覆盖安卓；换来的是**不写 CalDAV 客户端、不存第三方密码** |
| **系统日历桥** | `apps/android/.../TuporCalendarPlugin.java`（六方法）+ `apps/web/src/lib/calendar-bridge.ts` | 三条"不许"：不写只读日历、不在 `Events` 上改 `_SYNC_ID`/`DIRTY`（那是同步适配器的私有列）、不读 `CalendarContract` 之外的东西。权限缺失**中文拒绝**，绝不返回空数组（空数组会被上层读成"用户没有日程"） |
| **日程到点提醒 = 系统日历的 VALARM** | `CalendarContract.Reminders`（`MINUTES` = 提前量，0 = 开始时） | 到点是**系统日历 App** 在响，不是 Tupor。这补的正是 `apps/android/README.md` 那条边界：Tupor 被 ROM 杀掉之后它排的闹钟会跟着没，而系统日历不会被同一个理由杀掉 |
| **合并：`uid` 认身份 + 一字不差就不写** | `apps/web/src/lib/calendar-sync.ts`（纯规划器）+ `stores/data.ts` 的 `mergeSystemCalendar`（链尾第八刀） | 认身份靠 `uid`（iCalendar 的 `UID_2445`）而不是标题+时间，否则改个标题就变两条。业务字段全等就**一个字都不写** —— 少了这一句，每轮同步都把全部日程标脏重推。**系统里消失的日程不自动删**：时间窗、权限抖动都会让"读不到"发生，拿它当"被删了"，一次权限抖动就能清空用户的日程 |
| **日历屏合流显示** | `views/CalendarView.vue` + `components/EventEditor.vue` | 日程与任务**各算各的**、只共享 `dayKeyInTz` 那一句日界。不把日程塞进 `monthGrid`：那是给 `due_at` 单点写的投影，塞进去会让 `calendar.ts` 长出第二个概念模型。日程另画一枚小圆点，不加进 `d.open`（否则"待办 2 项"会变成"待办 4 项"） |

**仍欠的格子（照实写，不折叠）**：`CalendarContract` 的读写只在有 DAVx⁵ + 真 Nextcloud 的设备上才有意义，而本机
`adb devices` 为空、也没有 Nextcloud 账号 —— 所以这一族**没有任何设备级凭证**。`packages/core/test/events.test.ts`
与 `apps/web/test/calendar-sync.test.ts` 验的是纯函数那一半（日键分桶含 23/25 小时那两天、LWW 合并、写回判据）。
第一次在真机上跑时，请把"允许权限 → 立即同步 → 日历屏看见 Nextcloud 的会 → 到点系统日历弹出"这四步回填。

**同一批顺手修掉的一条**：`MainActivity.java` 此前**没有注册 `TuporPushPlugin`** —— `TuporPushPlugin.java`、
`TuporPushService.java`、清单里的 `<service>`、`build.gradle` 的 connector 依赖全都写了，唯独注册那一行缺了。
后果是 `lib/unified-push.ts` 的 `hasTuporPush()` 永假、`UnifiedPush.register()` 一次都没调过、整条后台推送链是死的，
而文档里写着它在跑。现已补上（判据：`smoke:secure-store` 报的"桥里有几枚插件"应当从 8 变 9）。

### 2.7 UI 修复：深色主题从未生效（2026-12-16）

**症状**：手机系统切深色，Tupor 仍是暖纸浅色。

**根因**：`styles/tokens.css` 与 `styles/theme.css` 的深色规则写的是 `:root[data-theme="auto"]`，
而 `data-theme` 一直只挂在 `#app-shell` 这个 `<div>` 上（`App.vue`）。`:root` 是 `<html>`，
那个属性**永远不在它身上** —— 于是 `@media (prefers-color-scheme: dark)` 那一整块从未命中。

**为什么三层测试都没抓到**，三处各自断的是"邻近指标"而不是后果：

| 层 | 断的什么 | 为什么空转 |
| --- | --- | --- |
| `smoke.test.ts` / `shell.test.ts` | `w.attributes('data-theme') === 'auto'` | 断的是**组件属性写没写**，不是 CSS 命不命中 |
| `mobile.spec.ts`（原有） | `matchMedia('(prefers-color-scheme: dark)').matches` | 断的是**浏览器**在深色模式，不是**页面**用了深色 |
| `tokens.css` 的注释 | 自称"唯一提供深色场景" | 注释不是判据 |

**修法两处**：`App.vue` 在挂载时把 `data-theme="auto"` 同步到 `document.documentElement`
（`#app-shell` 那个锚点保留 —— e2e 与既有用例读着它）；`mobile.spec.ts` 补一条**真判据**：
断 `getComputedStyle(document.body).backgroundColor === 'rgb(20, 18, 16)'` 且 `--bg === '#141210'`。
两条深浅色值差得远（`#f5f2ec` vs `#141210`），不会误判。

**同批清掉的两处 CSS 债**：`theme.css` 里 `@media (max-width: 380px)` 出现了三次、其中两块**逐字重复**，
删掉重复的那一份（规则本身保留）。

### 2.8 UI 修复：登录屏与授权确认屏没有真正居中（2026-12-16）

**症状**：登录卡片落在 `y≈200` 一带、还偏左；视口越矮越糟，手机横屏能把内容顶出可视区。

**根因：居中叠了三次。**

| 层 | 写了什么 | 后果 |
| --- | --- | --- |
| `#app-shell.public` | `justify-content: center`（纵向 flex） | 居中作用在**不撑满**的子项上 |
| `<main class="public-view">` | 没有 `flex: 1`（实测只有 459px 高） | 父容器的居中因此落偏 |
| `.login` | `margin: 12vh auto` | 竖直方向又叠了一次固定偏移 |

`12vh` 在 860 高的视口上是 103px —— 与 flex 居中叠起来，整块被推到 `y=200`。

**修法**：责任各归一处 —— `.public-view` 撑满（`flex: 1` + `display: grid` + `place-items: center`），
`#app-shell.public` 的 `justify-content` 撤掉（留着就是第三次叠加），`.login` 去掉 `12vh`、
宽度改成 `min(360px, calc(100% - 2 * var(--sp-4)))`（窄屏上让出父容器那圈内边距，
360 档不再贴边）。

**实测**（五档视口，`getBoundingClientRect` 的真实几何）：

| 视口 | 卡片宽 | 中心偏差 | 按钮高 | 横向溢出 |
| --- | --- | --- | --- | --- |
| 1280×860 | 360 | `dx=0 dy=0` | 44 | 0 |
| 1280×600（矮） | 360 | `dx=0 dy=0` | 44 | 0 |
| 390×844 | 342 | `dx=0 dy=0` | 44 | 0 |
| 360×640 | 312 | `dx=0 dy=0` | 44 | 0 |
| 844×390（横屏） | 360 | `dx=0 dy=0` | 44 | 0 |

1280×860 那两屏的现场截图（`getBoundingClientRect` 读数的同一趟取证）：
[授权确认屏](</docs/evidence/login-authorize-1280x860.png>)、[回跳确认屏](</docs/evidence/login-callback-1280x860.png>)。
两张图放在 `docs/evidence/` 而不是仓库根：根目录此前躺着 `out-authz.png` / `out-callback.png` 两个
没有任何引用的文件，既看不出是哪一屏、也没人知道该不该删 —— 取证产物要么被正文引用，要么不入库。

**为什么 jsdom 看不见**：`login.test.ts` 那些断言是 `w.text()` / `w.find()`，对"居中"一格都测不到。
所以判据只能放 e2e（`app.spec.ts` 新增 4 格：三档视口各一格 + 授权确认屏一格），
且**必须量矮视口**——1280×600 才是当初把内容顶出去的那个现场，只测正常档会让回归悄悄溜过去。

### 2.9 后端与 UI 收口：三处真缺陷 + 两处「最后一米」（2026-12-16）

这一批不是新功能，是**把已经写好的东西接到最后一米**，外加三处只在行为上才看得见的后端缺陷。
每一条的判据都是"用户可观测的后果"，不是"代码里写了某句"。

| # | 缺陷 | 根因 | 修法与判据 |
| --- | --- | --- | --- |
| 1 | **注销账号留下推送台账**（隐私线） | `push_outbox` 故意不带外键（004 号迁移的裁决：台账要能在用户行消失后仍可追查），于是 `DELETE FROM users` 的 CASCADE **带不走它**；而注销事务只删了业务行 + `sessions` + `devices` + `user_seq` + `users`。留下的孤儿行里有 `title`（用户的**任务标题原文**）与 `url` | `repos/push.ts` 新增 `deletePushDataForUser()`（三张推送表一次收干净），由 `routes/me.ts` 的注销事务调用。判据三条：三张表**都归零**、把 `foreign_keys` pragma 关掉后**仍然全空**（显式删除是唯一依据）、注销 root 之后 **alice 的三张表一条不少**（`WHERE user_id` 漏一处就是"一个人注销、另一个人的通知地址被删"） |
| 2 | **勾掉的任务到点仍收到邮件** | 邮件扫描器 `findDueEmailReminders` 少了 `t.done_at IS NULL` —— 而 push / ntfy / UnifiedPush 三条扫描器**都有**它。三个投递器读的是同一句"到期了没有"，少一个条件就是"同一个开关在不同通道上行为不同" | `repos/items.ts` 补上那一条。判据带**阳性对照**：已完成那条不发、未完成那条**照发**（否则"整条查询被写坏"也能绿）；另有"勾错再取消勾选，下一轮仍补发"一条，钉住 `done_at` 是每轮现读、不是永久封条 |
| 3 | **`ACCESS_TTL=0s` 能启动，而每次登录当场失效** | `/^(\d+)([smhd])$/` 收 `0s` → `accessTtlSeconds = 0` → JWT 的 `exp` 就是签发那一刻、cookie 的 `Max-Age=0`。进程起得来、启动日志一片正常，现场看起来像"密码不对" | `config.ts` 的 `ttlOf()` 补下界：`<= 0` 直接启动失败并回显原值。判据是**启动失败 + 中文点名**，且 `0s/0m/0h/0d` 四种写法都拒；阳性对照 `1s` 必须放行（否则"一律拒短时长"也能蒙过） |
| 4 | **日程抽屉 Esc 关不掉、时间换算是第二份实现** | `EventEditor` 与 `TaskEditor` 长得一模一样，但只有后者挂 `document` 上的 Esc 监听；时间字段又自己写了一段 `Intl` + `longOffset`（**一趟**校正），与 `lib/due.ts` 的两趟校正不是同一件事 | 补齐 `document` 监听 + 初始焦点给标题框；两个时间字段与头部那句时刻全部改走 `utcToWall`/`wallToUtc`。判据是"输入框里的串 == `utcToWall` 的输出"（含 DST 跳表那天），不是"等于某个字面量" |
| 5 | **日历上「新建日程」的落点按机器时区算** | 视图里自己写了一段"取 `longOffset` 再减分钟"，且**一趟**校正 | 改走 `wallToUtc`。判据刻意让**账号时区与机器时区不同**（机器是上海、账号设纽约）：落点必须是 `14:00Z`，变异成 `Date.parse` 会得到 `01:00Z` 并当场红 |

**第 4/5 条为什么必须用行为用例而不是读源码**：`calendar-entry.test.ts` 那几格断的是"按钮在不在"，
对"点下去之后算出来的是几点"一格都看不见。新增的 `event-editor.test.ts`（10 条）与 `calendar-stats.test.ts`
里那一条，判据全部落在"库里那一行的毫秒值"与"抽屉里那个输入框的串"上。

**变异实测（每条都真跑过）**：摘掉 Esc 监听 → 1 红；摘掉初始焦点 → 1 红；时间字段改回机器时区 → 3 红；
把字面 `**` 写回模板 → 1 红；把落点换成 `Date.parse` → 红在那句
「落点按机器时区算了：纽约账号建在当地 09:00 应该是 14:00Z」上。

**一处刻意没加的实现**：`EventEditor.save()` 一度想自己再判一次"结束必须晚于开始"。那是
`validateCalendarEvent` 里已有的规则（三端共用同一份中文），在界面里再写一遍等于给同一条规则开第二个家。
实测确认：把 UI 那一条加回去，用例**照样全绿**（它没在测那一格）；把它摘掉、同时把 core 里那条规则也摘掉，
用例才红。所以规则只留 core 一份。

### 2.10 继续优化：一屏卡死、一张表只涨不落、一个模块打不出包（2026-12-17）

这一轮的三个问题都不是"新功能没做"，而是**已有的东西在某个量级上会塌**。每一条都先量出现场、
再改、再用量复证；三处的判据都是读数或行为，不是"代码里写了某句"。

| # | 问题 | 现场（改之前） | 根因 | 修法与判据 |
| --- | --- | --- | --- | --- |
| 1 | **日历屏在几百条日程时整屏假死** | 500 条日程 + 42 格月历（`tools/zz-bench.mjs`）：一帧 **156 627 ms** | 两处叠乘：① `core/time.ts` 的 `tzOffsetMs` / `dayKeyInTz` 每次调用都 `new Intl.DateTimeFormat(…)`（实测构造比复用慢 **14.7 倍**：20000 次 2670ms → 182ms）；② 视图对 42 格各调两次 `eventsOnDay`、`monthEventCount` 再一遍，而 `eventsOnDay` 每次都要把**每一条**日程的日键重算一遍 | ① core 的三枚 formatter 各自按**归一化时区名**缓存（`OFFSET_FMT`/`DAY_FMT`/`CLOCK_FMT`）；② 新增 `indexEventsByDay` / `eventsOnDayFromIndex`（一次分桶 + 查表）。实测 **597 ms**（262×）。判据是 `events.test.ts` 的「分桶与逐日查逐格同源」：拿同一批数据两种算法各算一遍、逐格比 `id` 顺序，排序键或墓碑过滤改一点就红 |
| 2 | **`push_outbox` 只涨不落** | 全仓除注销路径外**没有一句** `DELETE FROM push_outbox` | 台账是"发过没有"的唯一防线，但没人给它定保留期。天天用提醒的账号一年攒几万行，`findDueOutboxReminders` 的 `NOT EXISTS` 每 60 秒扫一次、备份与迁移一直为历史行付代价 | janitor 增一档 `purgeSentOutbox`（保留期 `PUSH_OUTBOX_RETENTION_MS = 30 天`），与墓碑/会话**共用同一个 `now` 与同一道坏时钟守卫**。判据四条：已发+超期删、已发未超期留、**没发出去的无论多老都留**（删了会重发一条用户已收到的提醒）、恰好 30 天不删。变异实测：摘掉那一句 → 3 红；把条件改成 `sent_at < ? OR sent_at IS NULL` → 1 红 |
| 3 | **Android `:app` 模块打不出包** | `styles.xml` 的 `AppTheme` 引用 `@color/colorPrimary` / `colorPrimaryDark` / `colorAccent`，而 `colors.xml` 只有两枚 widget 色 | 三枚资源从来没定义过；AAPT 在 `processDebugResources` 就报 `resource color/colorPrimary not found`。旁证：`apps/android/android/app/build/` 一直是空的（只有插件模块有产物），说明本模块最近一次没构建成功过 | `colors.xml` 补三枚，取值与 `tokens.css` 的 `--accent` 同族（`#2563EB` / `#1D4ED8`）。`AppTheme` 只被清单的 `<application>` 用到，实际界面全是 WebView，所以这三枚只影响系统对话框与启动窗口一类原生外观 |

**为什么第 1 条以前没被发现**：同一个 `tzOffsetMs`，`monthGrid` 逐格算日界时一个月份视图只调 ~42 次，
完全够用；而日程那条链路（`eventsOnDay` → `dayKeysOfEvent`）对**每条日程的每一天**各调一次，
500 条 × 42 格就是两万次 —— 量级差三个数量级，同一个函数在两条路上是"毫无感觉"与"界面卡死"的差别。
这也说明**性能判据必须带数据量**：只测"3 条日程的月历能渲染"永远看不见它。

**顺带修掉的测试基座缺陷（否则这一轮什么都验不了）**：Node 22 之后全局多了 `localStorage` /
`sessionStorage`。在 Node 26 上 `localStorage` 是一个**存在但返回 `undefined`** 的 getter，而 vitest 的
`getWindowKeys` 对 `k in global` 为真的键**跳过不复制** jsdom 那一份 —— 于是 `window.localStorage`
是 `undefined`，`focus` / `session` / `settings` 三个文件的 **37 条**用例整片红，而它们本身一行都没错
（`.nvmrc` 钉的是 22，所以这个坑只在更新的 Node 上出现）。修法在 `apps/web/test/setup.ts`：
把 jsdom 的 `Storage` / `localStorage` / `sessionStorage` 三枚一起 `defineProperty` 回全局
（**连 `Storage` 一起换**是必须的：`secure-store.test.ts` 那两条 `vi.spyOn(Storage.prototype, 'setItem')`
否则会挂在另一个类的原型上，变成永远为真的空转）。判据是 `storage-global.test.ts` 三条，
断的是"写得进读得回 / `instanceof Storage` / spy 能被 `localStorage.setItem` 命中"。

---

**明确不做**（spec §16，全程没有预留入口）：协作与共享清单、任务指派、评论、附件、Web 端浏览器推送通知、
其他厂商推送通道、应用市场上架、多语言、Android 平板专属布局。

---

## 3. 快速开始

### 3.1 前置条件

- **Node >= 22**（`engines.node` 与 `tools/check-native.mjs:12` 都硬性要求；`.nvmrc` 钉的是 22，本机实跑 24.20.0）。
- `better-sqlite3` 的原生产物必须能加载 —— 装完依赖先跑 §3.2 那条自检，别先跑测试。
- npm 源：仓库根 `.npmrc` 已写 `registry=https://registry.npmmirror.com`（本机对 `registry.npmjs.org` 的证书校验会失败，
  `npm install` 因此**静默挂起**）。这份文件只服务本机开发，**不会**进 Docker 构建上下文（根 `.dockerignore` 挡住了它）。

### 3.2 装依赖并自检

```bash
npm ci                     # 干净安装（走仓库 .npmrc 那行 npmmirror）
npm run check:native       # Node 版本 + better-sqlite3 可用 + WAL 真生效
```

**Node 版本这一格 2026-12-16 有了一条新事实（踩过，记下来）**：

- `.nvmrc` 钉的是 **22**，`engines` 是 `>=22`，而 **Node 26 会让 `npm test` 的 web 腿整片红**。
  原因是 Node 26 起 Node 自己定义了 `globalThis.localStorage`，没有 `--localstorage-file` 时**它的值是 `undefined`**，
  而 jsdom 的 `window.localStorage` getter 正是委托给它 —— 于是两者一起变成 `undefined`，
  `focus` / `session` / `settings` / `secure-store` 四族共 40 余条用例当场
  `TypeError: Cannot read properties of undefined (reading 'clear')`。
  **这不是仓库的代码缺陷**：同一份代码在 Node 22 下 2023 条全绿（下面那段凭证就是它）。
- 本机 Node 26 上复跑的办法（不装第二个 Node）：`npx node@22 node_modules/vitest/vitest.mjs run`。
- **原生模块与 Node 版本绑定**：`better-sqlite3` 的 `.node` 是按某个 ABI 编的（Node 26 是 147、Node 22 是 127）。
  在 Node 26 上 `npm ci` 装出来的产物，拿到 Node 22 下会报
  `NODE_MODULE_VERSION 147 ... requires 127` —— 换 Node 跑之前先
  `npx node@22 node_modules/prebuild-install/bin.js`（在 `node_modules/better-sqlite3` 目录下跑）重取预编译产物。
  这条同样适用于 `npm run smoke:entry` / `test:e2e` / `smoke:push`（它们都真开库）。

`check:native` 通过时长这样（本机实跑）：

```
OK  node=22.20.0 better-sqlite3=12.11.1 sqlite=3.53.2 wal=on
```

> 诚实标注：这一格里我实跑的是 `npm ci --dry-run`（退出码 0，`up to date`，`node_modules` 306 项前后一致、`git status` 干净）。
> 完整 `npm ci` 没有跑——它会先删掉这份被上面全部命令依赖着的 `node_modules`，而本机 npm 开着 `allowScripts` 闸门
> （`npm ci --dry-run` 的输出里那三行 warn：`better-sqlite3@12.11.1 (install: node-gyp rebuild)`、两枚 `esbuild` 的 postinstall）。
> 全新安装的产物在这台机器上能否直接长出可用的原生模块，本文件**不作声明**——判据就是紧跟着的那条 `check:native`，它红了就是原生模块没就位。

### 3.3 起后端

```bash
cp apps/server/.env.example apps/server/.env
# 至少把这两枚填上（在 .env 里，不要提交）：
#   SSO_CLIENT_SECRET=<认证中心那枚只显示一次的 secret>
#   JWT_SECRET=<openssl rand -hex 32>
npm run dev:server
```

三枚键**没有缺省值**，留空或空串就是启动失败（`pick()`（`apps/server/src/config.ts:152`））：
`SSO_CLIENT_ID`、`SSO_CLIENT_SECRET`、`JWT_SECRET`。这是刻意的——少一个字符的密钥不算"用缺省值启动"。
只想把服务跑起来看看界面的话，本地填两个随便的长随机串就行；真要走登录就按下文 §3.5(b) 对齐那枚开发客户端。

启动成功（本机实跑，端口按 3.4 的说明选）：

```
Tupor 服务已启动 http://localhost:4310（development，反代跳数 1）
```

```bash
curl -i http://127.0.0.1:4310/api/health
# {"ok":true,"db":"up","user_version":3} + CSP / nosniff / referrer-policy / x-frame-options
```

> 我这一条实际打的是同一份 dev 实例换到空闲端口 4422 上的结果（本机 4310 当时被一个**不是我起的、也不是 Tupor** 的进程占着，
> 我没动它）；启动日志、health 的 JSON 形状与四枚安全头都是实跑输出。`user_version` 那个数字是当前迁移版本，新建库实测为 3。

`NODE_ENV` 不设时缺省 `development`：限流整个关掉、cookie 不带 `Secure`（`cookieSecure`（`config.ts:205`）与 `rateLimit`（`config.ts:211`））—— 那是 dev 的形状，别照搬进生产。
另外两条运维会踩的：`NODE_ENV=Production` 这类拼错是**启动即抛**（`envOf()`（`config.ts:168`）），不是静默降级；
而 `PORT` 设成非法值（`431O`、`0`、`70000`）会**回落到 4310 并打一句中文警告**（`portOf()`（`config.ts:295`）接在 `config.ts:152` 那一行上），见 §9 第 4 条。

### 3.4 起前端

```bash
npm run dev:web
```

本机实跑（5173 已被一个不是我起的进程占着时，vite 自己跳端口）：

```
Port 5173 is in use, trying another one...
  VITE v6.4.3  ready in 484 ms
  ➜  Local:   http://localhost:5174/
```

一个必须知道的写死项：`apps/web/vite.config.ts:7` 把 `/api` 代理到 `http://127.0.0.1:4310`。
**后端只有跑在 4310 时前端才打得到 API**。用 `PORT=` 把后端换到别的端口，前端那句 `/api` 依然打 4310 ——
本机实测：4310 上当时是一个**非 Tupor** 的进程（回包是 168 字节二进制、没有任何安全头），
dev:web 的 `/api/health` 原样把请求转给了它并拿到 200。这验的是"代理确实在转发"，不是"前后端通了"。

dev 下前端**不会**注册 Service Worker（`apps/web/src/lib/sw.ts:28` 的 `import.meta.env.PROD` 门），
所以"改了代码刷新看不到"这一类 SW 缓存问题在 dev 里不会发生。
apk（原生平台）里同样**不注册**，而且会把上一版代码留下的那一份离线缓存**注销掉**
（`apps/web/src/lib/sw.ts:36` 的原生门，读名单与逐条注销在 `unregisterStaleRegistrations()`）：
安装包的静态资源本来就在包里（Capacitor 把 `assets/public` 伺服在 `https://localhost`），那份缓存的
离线价值是零，换来的全是**跨 apk 版本的陈旧缓存** —— 症状是"升级了应用界面还是旧的，清数据才好"。
2026-10-10 在模拟器经 CDP 现量 `getRegistrations()` 回的是 `["https://localhost/"]`（真的注册上了），
所以"注销"那一半与"不再注册"同样必须做，只做前者对已有安装等于什么都没发生。
判据在 `apps/web/test/pwa.test.ts`（门、阳性对照、失败口径）与 `apps/web/test/cold-start-sw-cleanup.test.ts`
（装配那一趟：排在挂载之后、失败不成为未处理拒绝）；设备级那一格（apk 里名单应为空）归 P3 批5 的常设工具。

### 3.5 登录有两种现场，别混为一谈

**先说生产的三端形态（2026-11-09 起）**：网页是整页跳认证中心；桌面壳是主进程开一扇**应用内
`BrowserWindow`**（`apps/desktop/src/main/auth-window.ts`，不调 `shell.openExternal`、不依赖 `tupor://`
协议键）；apk 是应用内 **WebView**（`AuthWebViewActivity`，回跳在窗口内被拦下）。系统浏览器 + `tupor://`
深链只剩"从外部唤起应用"与旧壳回落。下面 (a)(b) 讲的是**本机开发/手工点登录**的现场，别和上面三条混了。

**(a) 只跑测试 —— 什么都不用准备。**
仓库里**没有**独立可执行的认证中心：那份 mock 只活在 `apps/server/test/helpers/mock-auth-center.ts`
（`startMockAuthCenter`，TS 测试助手）和 `apps/server/test/helpers/e2e-stack.ts`（Playwright 的 globalSetup 同进程拉起它）里。
所以：

- 服务端那 17 个测试文件里有 **10 个**（`sso` / `session` / `me` / `integration` / `security` / `trash` / `sync-push` / `sync-pull` /
  `clock-skew` / `mock-auth-center`）import 的就是这个 in-test mock，剩下的走真 SQLite 或纯函数；
- `npm run test:e2e` 那 33 条真 Chromium 用例里，"点登录 → 跳认证中心 → 带 `sso_code` 回跳 `/auth/callback` →
  点『用这个账号登录』 → 服务端兑换 → 真建任务"这一段是**完整走真的**，靠的就是同一个 mock；
- **不存在** `npm run dev:auth`、`node tools/dev-auth.mjs` 这类命令，别去找，也别顺手再写第二份 mock。

**(b) 要在浏览器里手工点登录 —— 必须有一个真的 WildAccount 开发客户端。**
1. 在认证中心后台（`https://login.wildcreator.top` → 管理 → 接入应用）注册一条 `id=tupor-dev`，
   回调前缀 `http://localhost:5173/`。上游是 `startsWith` 明文比对前缀，漂一个字（少 `/`、写成 `https`、域名拼错）
   的现场是"认证中心直接给一句英文错误，回不到 Tupor"。
2. 服务端那一侧填 `SSO_BASE_URL` / `SSO_CLIENT_ID=tupor-dev` / `SSO_CLIENT_SECRET=<那枚 secret>`。
3. 前端那一侧是**构建期**变量：`VITE_SSO_BASE` / `VITE_SSO_CLIENT_ID`（样例 `apps/web/.env.example`，
   不设时缺省 `http://localhost:4000` + `tupor-dev`，`apps/web/src/env.ts:10-11`）。dev 下 vite 会读它们，
   生产构建（含 Docker）必须在构建前就给定 —— 烤进 `dist` 之后运行期改不动。

注册动作的完整清单与四种配错现场在 `docs/DEPLOY.md` §1.4；那两枚 SSO 构建期变量的机理与"什么叫验对了"在 §1.0（含一条容易用错的判据：
产物里**搜不到** `tupor-dev` 不是有效信号，可靠信号是"你注入的那个值出现在产物里"）。口径钉一下：`apps/web/src/env.ts` 实际读的是
**四枚**构建期变量 —— `VITE_SSO_BASE`、`VITE_SSO_CLIENT_ID`、`VITE_API_BASE`（apk 用，见 §4 的 device-session 那一格）、
`VITE_VAPID_PUBLIC_KEY`；docker 那条路只往镜像里传前两枚（DEPLOY §1.0 写了这条边界）。本文件不重复那两份清单。

---

## 4. 命令矩阵（每一条都在本机实跑过）

| 命令 | 验什么 | 本机结果 |
| --- | --- | --- |
| `npm run check:native` | Node >= 22、`better-sqlite3` 可加载、WAL 真生效、显式事务与 `user_version` 可写 | 退出码 0 |
| `npm run lint` | `eslint .` 全仓（含 `apps/web/public/sw.js` 与 `tools/*.mjs`） | 退出码 0，无输出 |
| `npm run typecheck` | 五腿：`tsc -b core+server` → `vue-tsc --noEmit` web → core / server 两份 test 工程 → `tsconfig.sw.json`（`apps/web/public/sw.js` 走 `checkJs`，此前它是全仓唯一没有静态检查的源码） | 退出码 0 |
| `npm test` | 128 个测试文件 / 1959 条用例（四个 core/server/web 腿：core-node 26/432、core-idb 4/73、server 33/471、web 65/983；真 SQLite + 真 IndexedDB 垫片 + jsdom）。**同一条 `npm test` 还跑第五个 project（desktop，13 文件 / 109 条，Node 纯逻辑）**，所以命令输出的总数是 141/2068；`npm run test:desktop` 可单独复跑那 109 条 | 退出码 0（**2026-12-19 在本机实跑**：`Test Files 141 passed` / `Tests 2068 passed`） |
| `npm run build` | typecheck + `vite build`（web dist）+ `tsc -b`（server dist） | 退出码 0，`✓ 172 modules transformed.` |
| `npm run smoke:entry` | 真起一个后端进程验启动入口那一层：就绪日志、`/api/health` 形状与安全头、404 契约、SPA 回退、端口占用的中文退出、SIGINT 优雅关闭、关闭的有界性（空闲连接毫秒级断开且退出 0） | 退出码 0，`OK  入口冒烟通过（… / SIGINT 优雅关闭 / 关闭有界：空闲连接毫秒级断开且退出 0）` |
| `npm run test:desktop` | 桌面壳的纯逻辑（第五个 vitest project）：IPC 契约、深链解析（与 core 的 `deeplink.ts` 逐项对账）、**应用内登录窗口（三层回跳拦截 / 编号比对 / 关窗与超时）**、凭据库、API 反代、设置/窗口状态、通知排期、快速添加、关闭链、更新器 | 退出码 0，`13 files / 109 tests` |
| `npm run typecheck:desktop` | `tsc -p apps/desktop/tsconfig.test.json`（src + test 一起查）；**故意不并进**根 `typecheck`：那条在 Docker 构建期跑，而镜像里不装 Electron | 退出码 0 |
| `npm run build:desktop` | `tsc -b apps/desktop`，产出 `apps/desktop/dist`（主进程 + preload；`preload.cts` 编成 `.cjs` 给沙箱用） | 退出码 0 |
| `npm run smoke:desktop` | **真 Electron + 真 `apps/web/dist` + 真后端**的 12 格：窗口与本地协议、Vue 挂载、preload 六枚窄口、SW 零注册、`/api` 反代 401、**应用内登录整跳**（点登录 → 主进程开登录窗口 → `/auth/native/start` → 认证中心桩 → `tupor://` 回跳在响应头里被拦下 → 密文落盘 → `/api/me` 200；不再经系统浏览器/第二实例）、到点提醒回执、快速添加落库且只一条、重启后仍是登录态且任务还在、关窗最小化、重放与伪造交接被拒 | 退出码 0，`12/12 格通过`（**2026-11-09 本机真 Electron 重跑**；应用内登录那一格实跑通过：编号、窗口内拦回跳、关窗、461 字节密文、`/api/me` 200、上游兑换 1 次） |
| `npm run smoke:mail` | 服务端邮件提醒的端到端冒烟：本地假 SMTP（只认 EHLO/MAIL FROM/RCPT TO/DATA/QUIT）+ 真 SQLite；断 DATA 里真有标题、Subject/收发件人、成功才写 `delivered_at`、第二轮（模拟重启）0 重发、缺 nodemailer 时中文停摆不崩 | 退出码 0，`OK  邮件提醒冒烟通过` |
| `npm run verify:desktop` | 桌面产物护栏（23 条）：Setup exe / latest.yml / blockmap 三件、版本三方一致、asar 内有 `precache.json` 且条数与 web dist 相等、resources/web 与源产物一致、安装包不含服务端与用户数据、publish URL 与文档同串。缺产物**大声非 0**，不 skip 成绿 | 2026-11-07 对 Linux/Wine 构建产物：**23/23**（Setup 118MB / latest.yml / blockmap 三件齐，版本三方一致，asar 与 resources 全过） |
| `npm run dist:desktop` | `electron-builder --config apps/desktop/electron-builder.yml`：win **NSIS 一键安装**（`perMachine:false`）**+ 便携 zip**（`Tupor-<version>-win.zip`，解压即用）、`npmRebuild:false`（不碰共享 node_modules 的原生模块）、generic publish 指向自建 `/releases/` | 本机 Windows 的 NSIS 末步仍非 0（执行未签名中间安装器被环境拦住）；生产构建改在服务器 `electronuserland/builder:wine` 容器里跑，产物 118MB 且 `verify:desktop` 23/23（见 §9.4 第 1 条）。**便携 zip 本机可直接出**：`npx electron-builder --win zip --config apps/desktop/electron-builder.yml`（不经安装器，2026-11-13 实测出 148MB 并跑通） |
| `npm run test:e2e` | Playwright：**两条 project —— chromium（`app.spec.ts`）与 mobile（`mobile.spec.ts`，390×844 + 深色 + coarse）—— 各写自己的 `testMatch`，两条文件集合不相交**；跑的是真 Chromium + 生产 dist + 真服务器 + in-test mock 认证中心 + 一次性 `DATA_DIR`（跑完自删）。**两格都只启 chromium，这是实测结论**：Firefox 跑过一轮，离线那一族三格被 Playwright 的 `context.route` 挤掉 SW（见 §9.1 第 14 条） | 退出码 0，`62 passed`（**2026-12-16 本机实跑**；比上一轮 +4 的是登录屏与授权确认屏的居中回归格，另 +1 是「深色主题真的生效」） |
| `npm run audit:mobile` | 手机端 UI 的多视口审计（真 Chromium + 生产 dist + 复用 e2e 栈）：5 视口（320×568 / 360×640 / 390×844 / 412×915 / 844×390）× 11 路由 + 抽屉/编辑器/快速添加/键位表四类弹层，7 类检测（横向溢出、元素越界、触摸目标 <44、输入框字号 <16、文字裁切、可点内容被遮挡、弹层超视口）。产物 `out/mobile-ui-audit.json` + 中文分组清单；有问题非 0，`--report` 只报告 | 退出码 0，`0 项`（89 状态 / 16181 元素 / 1593 可点 / 235 输入框，2026-11-09） |
| `npm run smoke:nginx`（= `node tools/smoke-nginx.mjs`） | 需要 docker 引擎 + 本地已有镜像 `tupor:0.1.0`（缺就指明怎么构）。应用容器不发布宿主端口，nginx 以 `--network container:` 进同一个网络命名空间，于是模板里那句 `proxy_pass http://127.0.0.1:4310` 测的是它真会走的路 | 退出码 0，`OK  真 nginx 9 条断言全过`（详见 §9.1-12） |
| `node tools/validate-docker-artifacts.mjs` | 四份部署产物 + `.dockerignore` 的 26 条静态护栏（不需要 docker 引擎；2026-10-05 起含「嵌套构建状态必须被忽略」与「smoke-docker 自己得传那两个 `--build-arg`」两条 —— 都是真引擎照出来的洞，2026-12-19 加「五个 workspace 清单的 version 必须等于根」一条，末条为自身条数自检） | 退出码 0，`26/26 条静态护栏通过` |
| `node tools/validate-env-surface.mjs` | 服务端配置面的三方对齐：`config.ts` 读的环境变量名 ↔ 两份 `.env.example` ↔ `docs/DEPLOY.md` §2 那张表；外加「`ServerConfig` 每个字段都有生产读者」与「表里每行的 `config.ts:行号` 引用指向写着那个键的那一行」，**再加两类散文计数**（README/DEPLOY 里每一处「N 个环境变量 / N 个键」必须等于 `config.ts` 现取的枚数；`apps/web/src/env.ts` 读的每一枚 `VITE_*` 都必须被文档点名 —— 漏点名那一枚的现场是"照文档配完 apk 打不到服务器"） | 退出码 0，`14/14 条配置面护栏通过`（由 `apps/server/test/env-surface.test.ts` 的 id 名单吃掉） |
| `npm run verify:deploy` | 一条命令把上面五件部署侧护栏串起来（**2026-12-19 现取**：docker 产物 26 条 + 配置面 14 条 + nginx 模板 32 条 + npm ci 布局 3 条 + README 与 docs 9 条 = 84 行 PASS，逐件单跑数出来的，不是把旧文档里的数相加），上线前复跑出口用的就是这一条。这组数每加一条护栏就会动，而**现在有护栏守着它**：每件工具末尾的 `self:check-count` 自检钉住自身条数，`docker-deploy` / `env-surface` / `readme-claims` 三份用例再钉 id 集合，增删检查而忘改 `EXPECTED_CHECK_COUNT` 会当场红（`validate-env-surface` 那两类散文计数护栏管的是环境变量枚数与每一枚 `VITE_*` 有没有被点名，管不到这一层）—— 要核就重跑这一条命令，别照着文档核 | 退出码 0 |
| `node tools/validate-nginx-template.mjs` | `deploy/nginx-tupor.conf` 的 32 条结构校验（不需要 nginx） | 退出码 0，`32/32 条结构校验通过` |
| `node tools/audit-readme-commands.mjs` | 本 README、`docs/**` 与 `tools/README.md` 的**九条**护栏：引用的每条命令都真实存在（否定句除外）、`package.json` 每个脚本都在矩阵里、"因环境未验"那一节还在、**正文里每一处根对/包根的 `路径:行号` 引用都指得到那个文件且行号在界内**（`docs/superpowers/plans/**` 除外 —— 那是当时的计划，允许指向"打算要建的文件"）、**写成 `名字()`（`路径:行号`）那种点名式引用，被指的那一段里必须真的有这个名字**（本轮加的：往 `config.ts` 插几行就能让十几处散文引用集体漂走，而"行号在界内"永远不红）、§4 矩阵与 §6 快照是同一组数字，**外加第七条：`tools/` 下每一枚 `.mjs` 都要被 `tools/README.md` 点名，而没有自己那一行的必须登记进工具的 `ROWLESS`（由来见 §9.1 第 16 项）；第八条：§6 那张逐腿表四腿（core-node / core-idb / server / web）相加必须正等于「合计」那一行与 §4 的 `npm test` 行** | 退出码 0，`9/9 条 README 护栏通过`（2026-10-11 本机现跑；加逐腿相加那条之前是 `7/7`，再之前是 `6/6`） |
| `node tools/validate-docker-npmci.mjs` | 按 Dockerfile 的 runtime 布局铺目录后真跑 `npm ci --omit=dev --dry-run`，并断"少一份 workspace manifest 时是静默少装而不是报错" | 退出码 0（默认档） |
| `npm run smoke:push`（= `node --import tsx tools/smoke-push.mjs`） | Web Push 端到端冒烟，**不需要外网也不需要真浏览器**：真服务器（真 SQLite + 一次性 `DATA_DIR` + 向系统要的空闲端口）→ mock 认证中心登录 → 打开 `push_opt_in` 总开关 → 订阅一个本地假 endpoint → 造一条落在窗口内的 `channel='push'` 提醒 → 跑一趟 dispatcher → 十三格：`Content-Encoding: aes128gcm`、**用订阅方私钥按 RFC 8291/8188 独立解出明文**（不是拿 `http_ece` 自解自）、`Authorization: vapid t=…, k=…` 的 ES256 签名验得过且 `aud` 等于 endpoint 的 origin、台账去重、迟到超窗口不发、开关关掉一条都不发（带阳性对照）、假 endpoint 回 410 只删那一条订阅、没配 VAPID 时启用名单为空 | 退出码 0，`OK  Web Push 冒烟通过（…独立解出明文且是 aes128gcm、VAPID 验签、台账去重、开关与窗口与 410 与无 VAPID 各按预期）`；两次连跑同数 |
| `npm run smoke:secure-store`（= `node tools/smoke-secure-store.mjs`） | **安卓凭据存储的真机冒烟**（P3 批4 / spec R-P3-2 那两格）。前置两样：一台 adb 设备/模拟器 + 已构出的 debug apk，缺任何一样都大声非 0 并打印下一步（绝不 skip 成绿）。它从 WebView 的 CDP 通道里真调 `Capacitor.Plugins['TuporSecureStore']`，六格：插件在桥里（钉的是 `@CapacitorPlugin(name=…)` 与 TS 那对**跨语言字面量**加 `MainActivity` 的注册位 —— 源码护栏钉得住字符串、钉不住运行时可达性）／两枚凭据写得进读得回且 `keys()` 恰是那两枚／`set` 传空值与 `get` 传空 key 都当场中文拒绝且不改动已有凭据／**`run-as cat shared_prefs/tupor_secure.xml` 既读不出值明文也读不出键名明文，并带一条「属于我们的条目 ≥2」的阳性对照**（没有它，「根本没落盘」会被读成通过）／`am force-stop` 杀掉再冷启那两枚原样回来（量的就是 `commit()` 不是 `apply()`，以及 Keystore 主密钥重启可解）／`clear()` 之后我们那几条归零 | 退出码 0，六行 `✓ 0 … ✓ 5` + `OK  TuporSecureStore 真机冒烟通过（…）`；两次连跑同数（**2026-10-10 复跑仍全绿**，本机 `emulator-5554` API 34、apk `9,068,449` 字节、那份 xml 落盘 1480 字节；桥里现在 **8 枚**插件，比 §十四 记的那 7 枚多了 `TuporDeepLink`）。两条变异实测有牙：把存储换成普通 `getSharedPreferences` → 红在「access_token 明文就躺在 xml 里」；`set` 只 `commit` 空编辑不发 `putString` → 红在 `keys()` 回来是空数组 |
| `npm run smoke:deeplink`（= `node tools/smoke-deeplink.mjs`） | 深链交接的真机冒烟（Task 24 的「模拟器真走一遍」＋判据③的端上那半段）。前置与 `smoke:secure-store` 同源（共用 `tools/webview-cdp.mjs`：adb + 已构出的 debug apk，缺了都大声非 0）。九格：普通冷启动既读不到 url **且私有存储里没有残留**（对照）／`am start -a VIEW -d "<深链>"` **不带 `-n`** 注入 → 说明 manifest 那条 VIEW+BROWSABLE+`scheme="tupor"` 过滤器真被系统解析到本应用（写死组件名就把这件事绕过了）／冷启动（`load()` 抓 intent）与运行中（`onNewIntent`）两条路径各一次，判据是"两条腿任一成立"（插件还认得 url，**或**应用自己已把它落进 Keystore —— 装配之后应用会先于本工具消费）／`clearLaunchUrl()` 之后归空（intent 活过进程重启，不清就是"登出后冷启被旧深链悄悄登回来"）／JS 侧 `openUrl` 事件真的发到／注入多条之后文档 URL 仍是 `https://localhost/login`（fragment 从不进页面地址）／`openExternal` 两条负例（`file://` 与空 url 都中文拒绝；正例故意不在设备上跑 —— 它会把应用切到后台，而这台模拟器的浏览器不是稳定夹具）／**⑧ 端到端：一条带这台设备那枚 pending 编号的深链 → 应用自己的 JS 把两枚落进 Keystore → 从那座桥读回原值，而磁盘那份 xml 里读不出明文，且那枚编号用过之后已作废**／**⑨ 反向：一枚陌生编号拼出来的合法形状深链 → 不落 Keystore、停在 `/login`、界面上真有一句中文（`不是这台设备发起的`）** | 退出码 0，九行 `✓ 1 … ✓ 9` + `OK  深链交接冒烟通过（…）`。**口径自 R-P3-W 起变了**：`state` 那一位现在是**端上生成的登录编号**，`⑧` 必须把应用真正发出去的那一枚从 `TuporSecureStore` 里读回来才拼得出算数的链接，手工 `${tag}.S` 那种假链接从此不被应用认出（②③⑤ 现在故意用陌生编号，只验"到得了"，它们落了盘反而是这一刀坏了）。✅ **2026-10-10 17:0x 本机 `emulator-5554`（API 34）九格全绿、退出码 0**（apk `5,952,596` 字节；⑧ 读回哨兵 `dl-final-avm2z32n.A…` 而磁盘那份 xml 读不出明文；⑨ 的原文是「陌生编号的深链被整条丢弃：没落 Keystore、停在 https://localhost/login、界面上有那句中文」）—— **这一格就是那条洞的直接对照**：同样合法的签名，只因为编号不是这台设备发出去的，现在进不去。**仍欠的一格也写在这里，不许悄悄消失**：⑧ 那枚编号是工具经同一座桥种下去的，不是「用户真的点了一次登录、应用自己发出去的那一枚」；要走通那一格必须真去点系统浏览器那一跳，而那会把应用切到后台（后续每一格都连不上），归 Task 26c / 批5 的 `smoke:android`；无设备那一侧最强的核对是 `apps/server/test/smoke-deeplink-link.test.ts` 钉住了 `linkFor`/`pendingFromStore` 两只纯函数与那座桥的键名两边一致。**这一把当场红出两个真缺陷**：① `getLaunchUrl()` 里那句"没缓存就回读 activity 的 intent"让 `clearLaunchUrl()` 成了空操作；② `parseAuthUrl` 原本按 `new URL().host` 判路由，而 apk 的 WebView 把 `tupor://auth#…` 解析成 `host="" / pathname="//auth"`，jsdom 却给 `host="auth"` —— **单测全绿、真机上永远"读不出凭据"**（logcat 里连一发 `set` 都没有）。**2026-10-10 在同一台模拟器上复量（WebView 已升 Chrome/153.0.8010.57），`new URL` 改回给 `host='auth'、pathname=''`** —— 结论加强而不是作废：两种引擎给过**相反**的答案，按 host 判跨版本不可靠，所以解析照旧按 `#` 手工拆（`parseDeeplink`，含 Task 26c 的 `tupor://task/<id>` 分岔）。两处都已改，且都由这条冒烟复跑到绿 |
| `npm run smoke:device-session`（= `node --import tsx tools/smoke-device-session.mjs`） | **整条登录链的真机端到端**（P3 批4 / 计划 Task 24 判据③ 的后半段：带着深链换来的 token 真打到服务器并走到 `/today`）。形状：宿主机用 tsx 起**真服务器 + mock 认证中心**（真 SQLite、一次性 `DATA_DIR`、`ALLOWED_ORIGINS=https://localhost`）→ `adb reverse` 把端口送进设备 → **构建期**把 `VITE_API_BASE=http://127.0.0.1:<端口>` 烤进 `dist-native`（设备文档 Origin 是 `https://localhost`，相对路径打不到服务器）→ 装 apk → `pm clear` 擦成白纸 → `am start` 注入深链 → CDP 看界面。七格：① 服务器现场签发的**真** token（三段式 + 落库）② 工具自己带 bearer 往 `/api/sync/push` 塞一条**只存在于服务器上**的任务（两行都收、零 `rejected`）③④ 两枚诊断把"打不到服务器"拆成两种病（宿主机 OPTIONS 预检 = `ALLOWED_ORIGINS` 没点名；页面侧 GET 仍 `Failed to fetch` = WebView 自己的明文/混合内容闸门）⑤ `pm clear` 后冷启停在 `/login`（阳性对照，没有它"界面本来就那样"也会绿）⑥ 注入深链 → 走到 `/today` **且清单屏真显出②那条标题**（内容级，不断"像登录了"）⑦ `force-stop` 不带深链冷启仍自动登录并拉回同一条 + 磁盘那份 xml 读不出真 JWT 明文 + `sessions`/`tasks` 服务器侧对账。为这一格要临时放松 Android 的两道闸门（`usesCleartextTraffic`、`allowMixedContent`），改的是**两份 tracked 文件**，还原写在构建三步的 `finally` 里 —— 抛出也算，末了再构一遍把盘上产物洗回与树一致（另外两把冒烟装的就是同一份 apk）。前置：一台 adb 设备 + JDK 21（`TUPOR_JDK_HOME`，与 `@tupor/android` 那条 `apk` 脚本用的是同一枚变量）+ 端口 4510 空闲（**构建期烤进产物，不许向系统要空闲端口**；`TUPOR_DEVICE_API_PORT` 可改数但会重新构 apk） | **2026-10-10 本机 `emulator-5554`（API 34）首跑：七格全绿，退出码 0** —— 那一格欠了三天的"带真 token 真打到服务器并走到 `/today`"从此有第一手凭证（`✓ 4  那条只存在于服务器上的任务，在设备的清单屏里显了出来（内容级…）`；两次 apk 构建都是 `9,068,449` 字节，跑完 `git status` 里那两份 tracked 安卓文件一字未改）。**但第一跑在 ⑦ 红过一次**（冷启进了 `/today` 却没拉回那条任务），第二跑不复现 —— 没归因就不写"已修"：那一格现在红的时候会自己打一行 `取证` + 一句**自动病名**（源码抽在 `tools/device-session-diag.mjs`，`#28`）：除了 path/token/me/rows/has，还带 `textContent`、`#app` 元素数、`readyState`、`visibilityState` 四枚 —— 于是"渲染断了"那一支再分成「没挂载」「没被绘制」「成了别的态」三句；本刀 12 格用例（两发是拿 stub 把那段浏览器代码真编译真跑）+ 五发变异 MG1–MG5 各具名红。**注意分寸**：当天在同一台模拟器上整条七格全绿、退出码 0，第三个根因**没有复现**，本条只到"红会自己分名"，没到"已查清" |
| `npm run smoke:alarms`（= `node --import tsx tools/smoke-alarms.mjs`） | **端上闹钟（通道 A）的真机冒烟**（P3 批4 / Task 25b，spec §7.1）—— 把 25a 只在 jsdom 里验过的那套接线在设备上钉死。形状与 `smoke:device-session` 同源（共用 `tools/native-stack.mjs`：临时放松两道 Android 闸门 → 构 → 装 → **字节级还原** → 跑完再洗回与树一致；真服务器 + mock 认证中心 + `adb reverse`），判据用 `node --import tsx` 直接 import `packages/core` 的 `notificationId`（与设备里跑的 `alarms.ts` 同一份实现）。**夹具先** `pm grant …POST_NOTIFICATIONS` + `appops set …SCHEDULE_EXACT_ALARM allow`（台账 T5：无头模拟器上 `requestPermissions()` 永远 pending，不这么做就会得出"通知功能坏了"的假结论）。八格：① 两枚权限**实测生效** —— `appops get` 回 `allow`、`dumpsys package` 里 `POST_NOTIFICATIONS: granted=true`、桥里 `checkPermissions.display=granted` 且 `checkExactNotificationSetting.exact_alarm=granted`、**这一次构建**的 merged manifest 里两枚都在（这就是计划缺陷 C 那条"断 merged manifest 里那两枚的来源"的**可执行版本**，原句读不出来，见计划 R-P3-X-1 的订正）② 深链登录之后设备真 pull 到工具从服务器侧塞的两条提醒（一条 75s 后到点、一条两小时之后；服务器 SQLite 里对账 2 行 `channel='local'`）③ 排上了 —— `dumpsys alarm` 里躺着 `origWhen == remind_at` 那两枚毫秒，且每发都是 `window=0 exactAllowReason=permission`（**Android 14 实测没有 `exact=true` 这个字面量**：照抄那句判据会是一条永远红的空判据）④ 条数对上 —— `LocalNotifications.getPending()` 的条数与 id 集合 == 设备库里 `meta.scheduled_reminders` 的枚数（**两边现取，一个数字都不写死**）⑤ 真发出 —— 到点之后 `dumpsys notification --noredact` 里有 `NotificationRecord(pkg=top.wildcreator.tupor id=…)`，那枚 id **等于** `notificationId(task_id, remind_at)`（跨语言去重键，不是本地自增），且同一毫秒那发闹钟已从 `dumpsys alarm` 消失（= 真被消费，不是还压着）⑥ 取消那一半 —— 服务端把没到点那条改成墓碑 → 「立即同步」→ 再排一次 → 那一枚从 `getPending`、从 `meta`、从 `dumpsys alarm` **三处一起消失**（25a §5.8 说的"设备丢了、表里还说排过"就在这兜死）⑦ 反向 —— **先排后撤**（`pm revoke POST_NOTIFICATIONS`），到点那发被系统消费掉而通知栏里查不到它；桥里读数是 `display=prompt` + `areEnabled=false`，**不是** `denied`（`denied` 在这座插件里是"用户明确拒过"那一档）⑧ **冷启动自己排上** —— 服务端再塞一条两小时之后的提醒，`force-stop` 之后只用 `am start` 打开一次、**一个按钮都不点**，那一枚要自己进 `dumpsys alarm`（`window=0 exactAllowReason=permission`）、进 `getPending`、进设备库的 `meta`。这一格在 25b 是红的，而**根因有两条**（`meta` 那一句分不出是哪一条，所以这一格现在红的时候自己打那一趟应用的 `Capacitor/Console`）：① 排程接在 `await wire(...)` 之后**太早** —— 那一刻第一轮 pull 还没把服务器那条提醒落进本地库，视图输入是空的 ⇒ 排了 0 条；补它的是 `stores/data.ts` 轮末观察者**链尾**那一刀（"一轮结束"的判据仍只有 `stores/sync.ts` 那一份）。② `LocalNotifications` 那座桥**只有 `/phone-setup` 那一屏会装**，冷启动落在 `/today` 时 `bridge` 是 null ⇒ 每一脚 `pluginCall('schedule')` 都抛「插件里没有 schedule 这一枚方法」；补它的是 `main.ts` 的 `initNativeSession()`（单独一个 try，不并进登录那一段）。两条各有一处的常驻用例钉着（`cold-start-alarms.test.ts` 与 `round-end-alarms.test.ts`）。缺设备 / 缺 apk / 缺 JDK / 端口被占 / 没 grant 一律**大声非 0 并给下一步**，绝不 skip 成绿 | 退出码 0，八行 `✓ 1 … ✓ 8` + `OK  端上闹钟真机冒烟通过（…）`（**2026-10-10 本机 `emulator-5554`（API 34），格⑧ 在这一刀转绿**：apk `9,069,020` 字节、设备库 `tupor-101`、到点那枚 `remind_at=1791616832976 → id=976983195`、`getPending 2 条 == meta 里 2 枚` 且 id 集合 `[976983195, 1274180253]`、到点那条记录 `NotificationRecord(0x0ade9ac3: pkg=top.wildcreator.tupor user=UserHandle{0} id=976983195`、⑥ 之后 `meta` 是空集、⑦ 的读数 `checkPermissions.display=prompt、areEnabled.value=false`、**⑧ 那一枚 `remind_at=1791624048747` 的原文是 `RTC #16: Alarm{7745244 type 1 origWhen 1791624048747 whenElapsed 18492983 top.wildcreator.tupor} → window=0 exactAllowReason=permission`，`meta` 是 `[1519985679]`（= `notificationId(task_id, remind_at)` 现算那枚），那一趟应用只打了一句 `console.error` 且不是闹钟那句（是「时区上报失败」—— 模拟器时区是 `GMT`，core 只认 IANA 名，见 §9 那条遗留）**；跑完 `git status` 里那两份 tracked 安卓文件一字未改）。**这台机器上踩到的四条坑写在工具文件头**：`appops set … ignore` 会把应用进程杀掉（反向格因此改用 `pm revoke`）、屏幕熄了之后 WebView 的 JS 计时器停摆（所以等待期间 `svc power stayon true` + 过点之后重新 attach）、`cancel()` 只对**没到点**的通知生效（响过的那条按插件口径留在 `getPending` 里）、换页之后不能立刻查 DOM（`attachReady` 只保证"桥在"） |
| `npm run smoke:widget`（= `node --import tsx tools/smoke-widget.mjs`） | **小组件跨进程只读那份快照的常设实证**（P3 批4 / Task 26c，R-P3-1 的验收格 —— 读不到就是裁决错了，**改裁决不改判据**）。形状与 `smoke:alarms` 同源（共用 `tools/native-stack.mjs` + `tools/webview-cdp.mjs`：临时放松两道闸门 → 构 → 装 → 字节级还原 → 跑完洗回与树一致；真服务器 + mock 认证中心 + `adb reverse`，端口 4512，`TUPOR_WIDGET_API_PORT` 可改数会重构 apk）。九格：① **这一次构建**的 merged manifest 里 receiver、APPWIDGET_UPDATE 过滤器、`android.appwidget.provider` meta-data、`@xml/widget_today_info` 四件都在 ② 深链登录 + 一整轮同步 ⇒ `run-as cat files/widget-snapshot.json` 读得出那份 JSON，`today` 的**逐行 id 序列**与工具用同一枚 `core.todayTasks` 从服务器行现算的一致（条数、id、timezone 全现取，一个不写死），且 `timezone` == 账号时区（工具在服务器侧把账号时区调成 `Asia/Shanghai`，设备是 `GMT` —— 账号时区赢才是 R-P3-Y-6 要的）③ 触发刷新 ⇒ logcat 的 `TuporWidget` 行里条数与逐行 id **== 文件里那一份**（跨进程对账，还带 bytes 对文件字节数）—— **这就是 R-P3-1 的验收格**④ 文件改成坏 JSON ⇒ 再触发：那行说降级（`fallback=bad_json today=0`），进程还在（pidof 读数 + crash buffer 干净，不许"没看到异常"当通过）⑤ 文件删掉 ⇒ 同一句降级、条数 0 ⑥ 那行的点击 URI `== tupor://task/<文件第一行 id>` 逐字符 ⑦ 服务端把第一条改墓碑 → 同步 → 再触发 ⇒ 那一行从**文件与小组件日志一起**消失（条数对账再来一次）⑧ 真注入 `tupor://task/<id>`（无头模拟器点不了桌面像素，注的是 PendingIntent 承载的同一枚 intent）⇒ 应用走到那条任务所在的清单屏并**标出那一行**（`[data-test="task-mark"]` 里就是那条的标题；跨引擎两份形状的输入用例在 `apps/web/test/widget-task-link.test.ts`）⑨ 界面上真点一次「退出」⇒ 那份文件被删（`run-as test -f` 回 1）—— Task 26b 那条 R-P3-Y-3 从此有设备侧对账。**两条本机实测硬形状**（工具文件头还有另外两条）：`am broadcast -a android.appwidget.action.APPWIDGET_UPDATE` 在 API 34 是受保护广播、**adb shell 发不出去**（`SecurityException … from unknown caller`；`cmd appwidget` 回"没有 shell 命令实现"）—— 工具用 receiver 上的自有动作 `top.wildcreator.tupor.action.REFRESH_WIDGET` 触发**同一条 onUpdate**，判据一字未松；文件缺失时 `exec-out run-as cat` **不非 0 抛出**而是把 `cat: …` 错误文本混进 stdout（"存在"的判据是 JSON 解析得出，否则整把冒烟红成一个假语法错）。缺设备 / 缺 apk / 缺 JDK / 端口被占一律大声非 0 并给下一步，绝不 skip 成绿；跑完自己把设备上那份文件清掉（幂等可重跑） | 退出码 0，九行 `✓ 1 … ✓ 9` + `OK  小组件跨进程只读真机冒烟通过（…）`（**2026-10-10 本机 `emulator-5554`（API 34，WebView 153.0.8010.57，设备时区 GMT）**：apk `9,069,325` 字节；② 那份 734 字节、today **3** 条且 id 序列与现算逐行相等、`timezone=Asia/Shanghai`；③ 验收格原文 `today=3 ids=[01a1255d-d3ff-…, 01a1255d-d405-…, 01a1255d-d405-…] bytes=734`；⑥ `tupor://task/01a1255d-d3ff-7ce1-b8a2-db58d084c56d` 逐字符；⑦ 墓碑那条从文件与日志一起消失 `3 → 2`；⑧ 走到 `/list/01a1255d-d3ff-79c5-…` 并标出「小组件冒烟 … · 今天晚些」；⑨ 登出后 `test -f` 回 1、下一次刷新 `fallback=missing today=0`）。**这一把当场红出一个 26b 的真缺陷**：写出侧 `rename` 传的 `fromDirectory` 在 Capacitor 8 的插件里**无人读**（源目录的参数名是 `directory`，`FilesystemMethodOptions.kt:17`），tmp 在 DATA 而 rename 按插件缺省目录找 ⇒「tmp does not exist」每轮都写不出去，jsdom 的显式桩量不到 —— 已修（`a648488`），② 之后的全绿是修后的复跑 |
| `npm run smoke:android`（= `node --import tsx tools/smoke-android.mjs`） | **apk 那几格的编排器**（P3 批5 / Task 28，R-P3-ZZ-1）。十一格 = 6 格 `kind:'tool'`（`apk-install` 直接调 `requireDevice` 把 `serial`/`apkSize` 当凭证；`secure-store`/`deeplink`/`device-session`/`alarms`/`widget` **按 `GRIDS` 顺序 spawn**，凭证是那五把工具自己打印的原话与退出码，编排器一行判据都不重写、不重跑把红洗成绿）+ 5 格 `kind:'native'`（`offline-write` 断网 force-stop 冷启新建一条、恢复网络同步后服务器库真有那一行；`share-send` SEND intent 落 outbox→确认→服务器多一行；`upgrade-first-frame` 盘上 apk `install -r -d` 两次后冷启 `getRegistrations()=0` 且首屏非空；`timezone-on-device` 设置页那句「不被认可是时区名」出现→改账号时区→`widget-snapshot.json` 的 timezone 跟着变；`no-vendor-kit` 读**这一次构建**的 merged manifest 与 `build.gradle` 依赖名单都不含八枚厂商/FCM 前缀（六枚厂商 + `com.google.android.gms` + `com.google.android.c2dm`），并断那把**开关** `google-services.json` 不在盘上（`app/build.gradle` 末段 `if (servicesJSON.text) apply plugin: …google-services…` 是模板自带的，扔进那枚 json 就会真的 apply —— 源码级同一件事由 `apps/web/test/manifest-transport-guard.test.ts` 钉））。前置闸门 `preconditionFailures`（纯、有单测）对 `no-device`/`multi-device`/`no-apk`/`no-jdk`/`port-busy` 五样各给一句互不相同的下一步，**本工具不管 AVD 生命周期**（R-P3-ZZ-2：`adb devices` 多于一条当场非 0，绝不 `adb emu kill`/起第二台/碰 4310）。阶段 A 那三把绑 4510/4512 顺序跑完才轮到阶段 B 起 4510 那台 `startServerStack`，跑完 `finally` 里 `close()` + `builder.wash()`。**它自己也被护栏兜着**（2026-10-11 被两件事教育之后加的）：每一次 CDP `evaluate` 带 30s 上界（实测有一格永久挂住 —— CPU 读数一动不动、日志不再长，**那种沉默比一条具名红危险得多**），外加 20 分钟总看门狗，到点打印"已记到第几格"再非 0；`TUPOR_ANDROID_GRIDS=<id,…>` 是**子集调试模式**，未跑的格子在汇总里点名、退出码固定 2，绝不当出口凭证。缺前置或任一格 FAIL ⇒ 非 0，绝不 skip 成绿 | 本机 `emulator-5554`（API 34 / WebView Chrome-153）**连跑两趟，两趟都是十一格全绿、退出码 0**（2026-10-11，控制器自己跑的 chainA/chainB，两次同数）。凭证是那五把工具**自己打印的原话**（编排器只收退出码与原文，一行判据都没重写）：`secure-store` 的 `✓ 3 …值与键名都读不出明文`、`deeplink` 的 `✓ 9 陌生编号的深链被整条丢弃…界面上有那句中文`、`device-session` 的 `✓ 4 那条只存在于服务器上的任务，在设备的清单屏里显了出来`、`alarms` 的 `✓ 5 到点真弹出了：NotificationRecord(pkg=top.wildcreator.tupor id=786094481)…`、`widget` 的 `✓ 3 验收格：logcat 那行 today=3 ids=[…] 与文件逐字符一致（bytes=734）`。四格 native 各证到：`offline-write`（断网 force-stop 冷启新建那条，恢复网络后服务器库 `SELECT` 到 count=1）、`share-send`（outbox 追加一条、字段名逐字同 `ShareOutboxEntry` → 确认屏里就是那条原文 → 点确认得到「已加到「收集箱」…」→ 服务器库 count=1）、`upgrade-first-frame`（同一枚 apk `install -r -d` 两次 = 升级安装，冷启后 `getRegistrations()=0` 且首屏非空、`visibilityState=visible`）、`timezone-on-device`（设置页那句「不被认可是时区名」出现 → 改 `America/New_York` → `files/widget-snapshot.json` 的 `timezone` 跟着变）；`no-vendor-kit` 读产物八枚前缀全 0 且 `google-services.json` 不在盘上。**这一格交付过程里红过三次、每一次的根因都不同，原样留在 §9.1 第 21 项与台账 38.8**（前两次是工具/文档自己的错：注入键拼成小写、判据写在会被 drain 划走的过路文件上；第三次是被我误判成"平台没 unparcel"）。
| `node tools/make-vapid.mjs` | 生成自建 VAPID 密钥对（只用 `node:crypto`）并**自证三条**：公钥 65 字节未压缩点（`0x04` 开头）、私钥折出来 32 字节裸 d、两枚逐字节配对。打印可粘进 `.env` 的四枚键（服务器三枚 + 前端 `VITE_VAPID_PUBLIC_KEY`） | 退出码 0；`--subject` 传非 `mailto:`/`https:` 形态时当场以 1 退出并说清 RFC 8292 只认这两种 |
| `node tools/make-icons.mjs --out <目录>` | 重新生成 PWA 图标（幂等；`--out` 写到别处以免碰 tracked 文件） | 退出码 0，产出的**三枚** PNG（192 / 512 / apple-touch 180）与 `apps/web/public/icons/` 里那三枚对得上（`pwa.test.ts` 按尺寸+像素比，不按字节比：换 zlib 版本不该把用例弄红） |
| `npm run dev:server` / `npm run dev:web` | 本地开发两端（见 §3.3–§3.4 的端口与代理前提） | 都起得来。`dev:server`：`/api/health` → 200 + `{"ok":true,"db":"up","user_version":3}` + 四枚安全头。`dev:web`：`/` 与 `/today` → 200 外壳；它那次 `/api/health` 的 200 是 **4310 上那个非 Tupor 进程**答的（代理确实在转发，见 §3.4），不算"前后端通了" |
| `npm run demo`（= `node --import tsx tools/demo.mjs`） | **本地 demo：一条命令起一个能真登录、数据持久的 Tupor**。与 `dev:server` 的差别只有一处但决定性：**自带 mock 认证中心**，所以"点登录 → 点同意 → 进今日"不需要外网、不需要真账号、不需要任何外部配置。数据落 `apps/server/data-demo/`（**持久**，关掉再开任务还在）；端口缺省 **4455**（本机 4310 实测被 QQ 的本地服务占过），mock 固定 4456 | 退出码 0（**2026-12-16 本机实跑**：`/api/health` → `{"ok":true,"db":"up","user_version":7}`；真 Chromium 走完整跳 `登录 → /authorize 同意 → /auth/callback → 用这个账号登录 → /today`，页面显示"已同步 alice"；快速添加 5 条、日历新建 1 条日程，日历屏读到「5 项任务 · 1 个日程在本月」）。**dist 必须是按它打印的命令构建的**——前端跳认证中心的地址是构建期烤进去的，启动时会核这一格 |
| `node tools/smoke-docker.mjs` | 构建镜像并验"容器健康 + SPA 托管 + 鉴权拦截 + 数据卷可写"。2026-10-05 有引擎那一轮跑到退出码 0（凭证见 §5.6 与 §9.2 末）；本轮复跑红在守护进程的 HTTPS 代理拒连，见 §4.1 那条前置 | 引擎 + 守护进程能出网 → 退出码 0；任一缺失 → **按设计大声非 0**，绝不 skip 成绿 |

`npm run test:e2e` 排在 `npm run build` **之后**是硬约束：e2e 跑的是生产 `dist`
（`apps/server/test/helpers/e2e-stack.ts:134` 显式把 `WEB_DIST_DIR` 指到 `apps/web/dist`），
先 build 再 e2e，否则"跑的是生产 dist，不是 vite dev"那一条用例会红。

发布流程里这九条的位置与依赖顺序见 `docs/DEPLOY.md` §8。

`smoke:push` 验到的是"服务器真的发出去了、订阅方真的解得开"这一整段（见 `tools/README.md` 那一行的十三格清单）。
它**结构上给不出**的格子也请一并知道：真浏览器经真推送服务（Google/Mozilla 那套）收到一条通知、以及 apk 里收到通知 ——
前者要外网与浏览器自己的推送基础设施，后者在这台机器上根本不存在通路（apk 的 WebView 实测 `hasPush=false`，
`PushManager` 与 `Notification` 都没有，见 `docs/superpowers/specs/2026-10-05-tupor-p3-mobile-design.md` §7.4）。
这两格不属于"跑一条命令"的面，别拿本机绿当它们已过。

### 4.1 三条"因环境未验"的命令（前置条件写明，不删、不放行）

这三条**不是**跑不通的代码问题，也不许为了让清单全绿而从上面那张表里删掉，更不许把脚本改成"无引擎时返回 0"。
（2026-10-05 两次更新：① 真起了 docker 引擎那一轮，前两条跑到退出码 0 并把结果写进 §9.2；② 同一天晚些时候代理停摆，
`smoke:docker` 又跑不了了 —— 守护进程的 HTTPS 代理指着 `127.0.0.1:7897`，那进程没起来时任何 registry 请求都 refused，
`# syntax=docker/dockerfile:1` 就解析不出来。所以这一栏的前置其实有两条：**引擎 + 出得了网**。表还留着，
因为换一台没有引擎的机器，它们就该像原先那样大声失败。第三条（`--fresh-cache`）至今未跑。）

| 命令 | 要跑到退出码 0，需要什么 | 本机实测 |
| --- | --- | --- |
| `npm run docker:build` | ① docker 引擎（**2026-10-05 已起**：Docker Desktop，Linux 引擎 29.8.0）；② **必须带两个 `--build-arg`**：`npm run docker:build` 那条脚本不传参数，会**刻意构建失败**并打印正确命令（Task 35 那个 P0 的修法，正确命令见 `docs/DEPLOY.md` §1.0） | 两条都实跑了：不带参数 → 守卫 `exit 1` 并打印正确命令（就是设计行为）；带参数 → `✓ 151 modules transformed`（**那是 2026-10-05 那趟构的数**；本轮 `npm run build` 是 155，见 §6 快照 —— 这一格没跟着改是因为它记的是当时那一趟的现场，不是当前期望值），镜像 `tupor:0.1.0` 839MB。中间红过一次，是真缺陷，见 §9.2 末「引擎起来才看见的三个洞」 |
| `npm run smoke:docker`（= `node tools/smoke-docker.mjs`） | 需要 docker 引擎。它开头先探测 `docker info`，拿不到就非 0 退出并给下一步 | **2026-10-05 实跑退出码 0**：`OK  镜像可构建、容器健康、SPA 与 API 与鉴权拦截全部符合预期`。无引擎时那条中文大声失败也仍然算验过（本轮之前它就是这么红的）。这一轮同时修掉工具自己两个洞（不带 `--build-arg`、数据目录探针用了不显示点文件的 `ls`），见 §9.2 末 |
| `node tools/validate-docker-npmci.mjs --fresh-cache` | 依赖外网真下载（去掉 `--dry-run`，一次性空缓存下 156 个包 + `--loglevel http`）。默认档不需要网络已经能验布局 | 默认档退出码 0（见上表）。**`--fresh-cache` 2026-11-07 已真跑通**：空缓存、真下载、`--loglevel http`，退出码 0；
runtime 布局 171 包、故意少一份 workspace manifest 时 143 包（静默少装 28 个）；主机分布
`{"registry.npmjs.org":313,"registry.npmmirror.com":11,"cdn.npmmirror.com":11,"github.com":1}` ——
「镜像里没有 `.npmrc` 时 lockfile 里那 11+11 条镜像源仍可解析」这一条不再算未验 |

顺带一条同类的、这一轮已经消掉的：`deploy/nginx-tupor.conf` 原先只有那 31 条结构校验，
2026-10-05 起多了 `npm run smoke:nginx` —— 真 nginx 1.31.6 下把模板与整条反代链路跑一遍（需要引擎与本地镜像 `tupor:0.1.0`，
两者任一缺失都大声非 0，不 skip 成绿）。结果与仍没验到的部分在 §9.1-12 与 `docs/DEPLOY.md` §11-⑧。

---

## 5. P1 出口：九条命令的逐条退出码

2026-10-03 在本机一次连续跑完（顺序即下表；`build` 在 `test:e2e` 之前）。

| # | 命令 | 退出码 | 输出尾部 |
| --- | --- | --- | --- |
| 1 | `npm run check:native` | **0** | `OK  node=24.20.0 better-sqlite3=12.11.1 sqlite=3.53.2 wal=on` |
| 2 | `npm run lint` | **0** | `> eslint .`（无输出 = 0 error 0 warning） |
| 3 | `npm run typecheck` | **0** | 四腿：`tsc -b packages/core apps/server` && `vue-tsc --noEmit -p apps/web/tsconfig.json` && 两份 `tsc -p tsconfig.test.json` |
| 4 | `npm test` | **0** | `Test Files  43 passed (43)` / `Tests  869 passed (869)` / `Duration  38.60s` |
| 5 | `npm run build` | **0** | `vite v6.4.3 building for production...` `✓ 129 modules transformed.` `✓ built in 1.56s` |
| 6 | `npm run smoke:entry` | **0** | `OK  入口冒烟通过（就绪日志 / health 形状与安全头 / 404 契约 / SPA 回退 / 端口占用中文退出 / SIGINT 优雅关闭）` |
| 7 | `npm run test:e2e` | **0** | `22 passed (48.1s)`，前后各一行 `[e2e] 栈已就绪 http://127.0.0.1:4411（一次性 DATA_DIR=…）`、`[e2e] 栈已关闭，一次性目录已删除：…` |
| 8 | `node tools/validate-docker-artifacts.mjs` | **0** | `21/21 条静态护栏通过` |
| 9 | `node tools/validate-nginx-template.mjs` | **0** | `31/31 条结构校验通过` |

九条全 0。跑不了的三条在 §4.1，逐条写了为什么跑不了、以及需要什么前置。

### 5.1 P4 第一批之后的复跑（同一台机器，2026-10-03，顺序同上）

上面那张表是 `v0.1.0-p1` 的出口快照，**数字已经过期**（本期新增 5 个测试文件与 4 条 e2e）。
这一节是 P4 第一批落地之后的同一套命令的实跑尾部，两者都保留、各记各的时间点：

| # | 命令 | 退出码 | 输出尾部（实跑） |
| --- | --- | --- | --- |
| 1 | `npm run check:native` | **0** | `OK  node=24.20.0 better-sqlite3=12.11.1 sqlite=3.53.2 wal=on` |
| 2 | `npm run lint` | **0** | 无输出 |
| 3 | `npm run typecheck` | **0** | 四腿全过 |
| 4 | `npm test` | **0** | `Test Files  50 passed (50)` / `Tests  1007 passed (1007)` / `Duration  38.25s` |
| 5 | `npm run build` | **0** | `✓ 136 modules transformed.`（index chunk 162.03 kB / gzip 62.21 kB） |
| 6 | `npm run smoke:entry` | **0** | `OK  入口冒烟通过（就绪日志 / health 形状与安全头 / 404 契约 / SPA 回退 / 端口占用中文退出 / SIGINT 优雅关闭 / 关闭有界：空闲连接毫秒级断开且退出 0）` |
| 7 | `npm run test:e2e` | **0** | `26 passed (56.1s)` |
| 8 | `npm run verify:deploy` | **0** | docker 产物 21 + 配置面 11 + nginx 31 + npm ci 两档 + README 3 |
| 9 | `node tools/validate-nginx-template.mjs` | **0** | `31/31 条结构校验通过` |

上面第 7 条那句「一条红会级联成一串登录失败」的**既有的不稳定，本轮已经修掉了**，根因是两格缺陷叠出来的：

1. `countPending()` 此前只在一轮同步结束时跑，所以本地刚写完的那 2 秒防抖窗口里状态还是上一轮的
   `pending: 0` —— 库里明明躺着脏行，顶栏却写着「已同步」。用例等的就是这句话，于是它在改动还没推出去
   的时候就把网络断了，那一页因此多数出一条脏行（收集箱载体那条 `lists` 行也在里面，它是这台设备刚建的）。
   现在 `notifyLocalWrite()` 自己补一次计数（前面那道合并门保证一个窗口最多一发），并由两条引擎用例钉住：
   一条断"写完就能数出来"，另一条断"迟到一整轮的快照不许盖掉新一轮数出来的数字"—— 后者是先把一发
   `byIndex` 卡住、跑完整轮再放行才构造得出来（第一版探针只往 tasks 里写两行，迟到的数字正好等于 0，
   摘掉守卫也照样全绿，那是一次空转探针，已改成五张同步表各一行）。
2. 一条用例红掉之后 Playwright 会换新 worker 进程跑下一条（实测 `process.pid` 49540 → 31112、
   `TEST_WORKER_INDEX` 0 → 1），而授权码批次是 globalSetup 写进 `process.env` 的快照：新进程从数组末尾
   领到的正是上一个进程已经兑换掉的那一枚，于是 400「授权码无效或已过期」把一条红放大成十几条红。
   现在码由 mock 认证中心在要用的那一刻现场发（`POST /api/mock/new-code`，只有 e2e 那条栈开着这个端点；
   默认关着时它仍然与未知路径同罪 404，这条契约由 `mock-auth-center.test.ts` 的两条新用例钉着）。

同一轮里 e2e 的日历/统计那格也改了判据形状：整轮共用 `alice` 一个账号，今天这一格里有几条是前面用例
留下的，写死数字测的是数据集大小而不是功能；现在读的是**同一份会话状态上的增量**（走侧栏 SPA 路由，
不重载、不与 pull 赛跑），理由写在 `app.spec.ts` 的注释里。
---

### 5.2 P4 第二批（日历与统计）+ 两处 e2e 护栏之后的复跑（同一台机器，2026-10-03，顺序同上）

| # | 命令 | 退出码 | 输出尾部（实跑） |
| --- | --- | --- | --- |
| 1 | `npm run check:native` | **0** | `OK  node=24.20.0 better-sqlite3=12.11.1 sqlite=3.53.2 wal=on` |
| 2 | `npm run lint` | **0** | 无输出 |
| 3 | `npm run typecheck` | **0** | 四腿全过 |
| 4 | `npm test` | **0** | `Test Files  53 passed (53)` / `Tests  1059 passed (1059)` / `Duration  40.11s` |
| 5 | `npm run build` | **0** | `✓ 144 modules transformed.`（index chunk 162.78 kB / gzip 62.45 kB） |
| 6 | `npm run smoke:entry` | **0** | `OK  入口冒烟通过（就绪日志 / health 形状与安全头 / 404 契约 / SPA 回退 / 端口占用中文退出 / SIGINT 优雅关闭 / 关闭有界：空闲连接毫秒级断开且退出 0）` |
| 7 | `npm run test:e2e` | **0** | `27 passed (1.0m)`；其中「断网①」单独跑也是绿的（修根因之前它单跑稳定给 4 条脏行） |
| 8 | `npm run verify:deploy` | **0** | docker 产物 21 + 配置面 11 + nginx 31 + npm ci 两档（156 对 128 包）+ README 3 |
| 9 | `node tools/validate-nginx-template.mjs` | **0** | `31/31 条结构校验通过` |

> 第 4 条与第 7 条各连跑过两遍，第二遍与第一遍同数（`1059` / `27`）。

---

### 5.3 P4 第三批（导入）之后的复跑（同一台机器，2026-10-03 晚，顺序同上）

| # | 命令 | 退出码 | 输出尾部（实跑） |
| --- | --- | --- | --- |
| 1 | `npm run check:native` | **0** | `OK  node=24.20.0 better-sqlite3=12.11.1 sqlite=3.53.2 wal=on` |
| 2 | `npm run lint` | **0** | 无输出 |
| 3 | `npm run typecheck` | **0** | 四腿全过 |
| 4 | `npm test` | **0** | `Test Files  54 passed (54)` / `Tests  1095 passed (1095)` / `Duration  46.46s`（第二遍，第一遍 39.83s 同数） |
| 5 | `npm run build` | **0** | `✓ 145 modules transformed.`（index chunk 162.96 kB / gzip 62.49 kB） |
| 6 | `npm run smoke:entry` | **0** | `OK  入口冒烟通过（就绪日志 / health 形状与安全头 / 404 契约 / SPA 回退 / 端口占用中文退出 / SIGINT 优雅关闭 / 关闭有界：空闲连接毫秒级断开且退出 0）` |
| 7 | `npm run test:e2e` | **0** | `29 passed (1.2m)`（连跑两遍同数；新增的两格是"选文件 → 预告 → 确认 → 服务器对数"与"给人读的那两份不认"） |
| 8 | `npm run verify:deploy` | **0** | docker 产物 21 + 配置面 11 + nginx 31 + npm ci 两档（156 对 128 包）+ README 3 |
| 9 | `node tools/validate-nginx-template.mjs` | **0** | `31/31 条结构校验通过` |

两处只在这一批里冒出来的、值得记下来的现场：

- **新增一屏 UI 会把同屏的宽松定位器炸掉。** 导入那张卡里的 `<label>选择导出的那份 JSON` 让那个
  `<input type="file">` 在 Chromium 的无障碍树里也成了 button、名字里带着 "JSON"，于是导出那条 e2e 的
  `getByRole('button', { name: /JSON/ })` 当场 strict mode violation（命中两枚）。改法是写全无障碍名
  `JSON（给机器与备份）` —— 这不是测试的毛病被掩盖，是它真的说出了"这一屏有两个都自称 JSON 的按钮"。
- **README 是 CRLF。** 用 `.*$` 锚定的正则在它上面会**静默不匹配**（`.` 不吃 `\r`，没有 `m` 标志的 `$` 只认串尾），
  我第一版的 §10 那一行替换因此一个字都没改，而脚本没断言"内容真的变了"就混过去了。改文档的脚本从此都要
  带一条"改完必须与改前不同 + 回读确认"的断言 —— 与代码侧"变异必须被抓红"是同一条纪律。

### 5.4 P4 第四批（拖拽改期）+ 第五批（番茄钟）之后的复跑（同一台机器，2026-10-04，顺序同上）

| # | 命令 | 退出码 | 输出尾部（实跑） |
| --- | --- | --- | --- |
| 1 | `npm run check:native` | **0** | `OK  node=24.20.0 better-sqlite3=12.11.1 sqlite=3.53.2 wal=on` |
| 2 | `npm run lint` | **0** | 无输出 |
| 3 | `npm run typecheck` | **0** | 四腿全过 |
| 4 | `npm test` | **0** | `Test Files  57 passed (57)` / `Tests  1157 passed (1157)` / `Duration  47.59s` |
| 5 | `npm run build` | **0** | `✓ 151 modules transformed.`（index chunk 167.12 kB / gzip 64.02 kB） |
| 6 | `npm run smoke:entry` | **0** | `OK  入口冒烟通过（就绪日志 / health 形状与安全头 / 404 契约 / SPA 回退 / 端口占用中文退出 / SIGINT 优雅关闭 / 关闭有界：空闲连接毫秒级断开且退出 0）` |
| 7 | `npm run test:e2e` | **0** | `32 passed (1.4m)`（新增的三格：拖拽改期 1 格 + 专注 2 格） |
| 8 | `npm run verify:deploy` | **0** | docker 产物 21 + 配置面 11 + nginx 31 + npm ci 两档（156 对 128 包）+ README 3 |
| 9 | `node tools/validate-nginx-template.mjs` | **0** | `31/31 条结构校验通过` |

> 第 4 条与第 7 条各连跑过两遍，第二遍与第一遍**同数**（`1157` / `32 passed`；耗时 47.59s→43.28s 与 1.4m→1.3m）。
> 这一条不是排版：§5.3 之后门禁里出现过一次偶发的 `settings.test.ts` 红，那一格的根因与修法见下面第二条现场。

这两批里三处只在这一轮冒出来的、值得记下来的现场：

- **同一个"变异打哪儿"的问题，两层测试给的是相反答案，两格都得写进文档。** §13.4 那条（`dragstart` 不放
  `dataTransfer` 会被 Chromium 判空拖取消）删掉之后重建 dist、跑 e2e 的「日历上真拖一次」——**照旧绿**，
  因为 Playwright 自己造 `DataTransfer`，不走浏览器那条策略；那一格只能由组件层的假 transfer 钉住。
  反过来 §14.2 那条（进度住在 `endsAt`）把"刷新 = 重开这一轮"变异进去之后，e2e 当场红。
  两句都在设计文档里改了正文，判据是"这一格由哪一层看着"，不是"e2e 全绿"。
- **偶发红要能命名机制才算修完。** `settings.test.ts` 的「仍然跳 /login」在门禁里红过一次、单跑与连跑两轮全绿。
  机制是自造变异证死的：把 `landedAt` 的等待预算从 40 轮调到 5 轮，同一格当场以同一句话红 —— 那一等覆盖的是
  一发**真动态 import**（`LoginView` 懒块），耗时是磁盘与 CPU 争用的函数，而预算写成了轮次数。
  改法是预算换成墙上时间 2 秒，判据一个字没动；复证是把 `leaveDoing` 里的 `push('/login')` 删掉 → **4 条具名红**。
- **用例区分不了两种算法，就等于没有那条用例。** `sameWallTimeOnDay` 原有五格在"保时刻"与"保毫秒差"下同值，
  变异 d1 打上去全绿；补了**源日就是 23 小时 / 25 小时**的那两天（`America/New_York` 2026-03-08 / 11-01）才抓到。
  番茄钟这一批同族的两格：f2 第一次全绿是因为夹具没把指针钟推到"进门的那一刻"；f8 第一次全绿是因为
  坏值被 `loadFocus` 的补账顺手救回，断"endsAt 是 null"成了恒真。

---

### 5.5 「修复全部剩余问题」那一轮之后的复跑（同一台机器，2026-10-04，顺序同上）

这一轮的正文在台账 §八；它改的是护栏与文档，不改功能面。

| # | 命令 | 退出码 | 输出尾部（实跑） |
| --- | --- | --- | --- |
| 1 | `npm run check:native` | **0** | `OK  node=24.20.0 better-sqlite3=12.11.1 sqlite=3.53.2 wal=on` |
| 2 | `npm run lint` | **0** | 无输出（第一次跑红过一条：`smoke-entry.mjs` 里 `net` 成了未用 import —— 空闲端口那份抽走后它没有别的读者了） |
| 3 | `npm run typecheck` | **0** | 五腿全过（第 5 腿是新的 `tsconfig.sw.json`：`public/sw.js` 走 `checkJs`） |
| 4 | `npm test` | **0** | `Test Files  58 passed (58)` / `Tests  1162 passed (1162)` / `Duration  43.89s` |
| 5 | `npm run build` | **0** | `✓ 151 modules transformed.`（index chunk 167.15 kB / gzip 64.03 kB） |
| 6 | `npm run smoke:entry` | **0** | `OK  入口冒烟通过（就绪日志 / health 形状与安全头 / 404 契约 / SPA 回退 / 端口占用中文退出 / SIGINT 优雅关闭 / 关闭有界：空闲连接毫秒级断开且退出 0）` |
| 7 | `npm run test:e2e` | **0** | `32 passed (1.3m)` |
| 8 | `npm run verify:deploy` | **0** | docker 产物 21 + 配置面 11 + nginx 31 + npm ci 两档（156 对 128 包）+ README 5 |
| 9 | `node tools/validate-nginx-template.mjs` | **0** | `31/31 条结构校验通过` |

这一轮新增/加硬的四条护栏，每条都做过"撤掉就红"的取证：

- **`readme:file-line-refs-exist`**（`tools/audit-readme-commands.mjs`）—— 文档里每一处根对/包根的
  `路径:行号` 必须指得到那个文件、行号在界内。三支探针：行号越界 / 文件不存在 / 目录拼错，
  三样都把这一格打红，且 README 每次还原成原字节。
- **`readme:scale-numbers-agree`** —— §4 命令矩阵与 §6 规模快照必须是同一组数字（用例数、e2e 条数、
  构建模块数三对）。探针：把 §4 的 57 改成 56，这一格立刻报「§4=56 文件/1157 条，§6=57 文件/1157 条」。
  这一条的存在理由就是本轮撞见的现场：§6 已经 57/1157 而 §4 还留着上一批的 50/1007。
- **`sw.js` 进 `typecheck`**（`apps/web/tsconfig.sw.json`，`checkJs`）—— 两支探针：`caches.open(SHELL)`
  换成 `caches.open(42)` 报 TS2345、`caches.match` 拼成 `caches.math` 报 TS2551（还附带 "Did you mean 'match'"）。
- **入口名单与路由表对照**（`shell.test.ts`）—— 新增一屏而不进名单就红。探针 f18（把 `/focus` 那格删掉）
  与 f19（把路径拼成 `/focuss`）各打红一次，后者还同时被 `it.each` 那一格抓红。

两处**核对之后不成立**的指控也记在这儿，免得下一轮又当缺陷去"修"：

- "`accessTtl` 是零读者的死配置" —— `apps/server/src/auth/cookies.ts:26` 与 `auth/jwt.ts:24` 读的都是
  由它解析出来的 `accessTtlSeconds`；`validate-env-surface.mjs` 登记的豁免理由写得很明白（"给人读的形状，
  秒数另有 `accessTtlSeconds`"）。它是解析器的输入，不是没人要的值。
- "`tools/*.mjs` 没有未用变量护栏" —— 实测 `npx eslint --print-config tools/smoke-docker.mjs` 里
  `@typescript-eslint/no-unused-vars` 是 error，且一个临时探针文件（`const unusedProbe = 1`）当场被判红。
  本轮的 `net` 那条 lint 错正是这条护栏报出来的。

---
### 5.6 起了 docker 引擎那一轮之后（同一台机器，2026-10-05，顺序同上）

正文在台账 §九与 §9.2：那一轮真跑引擎，照出三个"没有引擎就不可能看见"的洞，全部已修并各有一条会红的护栏。

| # | 命令 | 退出码 | 输出尾部（实跑） |
| --- | --- | --- | --- |
| 1 | `npm run check:native` | **0** | `OK  node=24.20.0 better-sqlite3=12.11.1 sqlite=3.53.2 wal=on` |
| 2 | `npm run lint` | **0** | 无输出（修 `.dockerignore` 那一轮里曾红过一条：`smoke-entry.mjs` 的 `net` 成了未用 import —— 是 `@typescript-eslint/no-unused-vars` 报的） |
| 3 | `npm run typecheck` | **0** | 五腿全过 |
| 4 | `npm test` | **0** | `Test Files  58 passed (58)` / `Tests  1162 passed (1162)` / `Duration  61.37s`（第二遍同数：43–61s 波动，58/1162 不变） |
| 5 | `npm run build` | **0** | `✓ 151 modules transformed.`（index chunk 167.15 kB / gzip 64.03 kB） |
| 6 | `npm run smoke:entry` | **0** | `OK  入口冒烟通过（… / SIGINT 优雅关闭 / 关闭有界：空闲连接毫秒级断开且退出 0）` |
| 7 | `npm run test:e2e` | **0** | `32 passed (1.4m)` |
| 8 | `npm run verify:deploy` | **0** | docker 产物 **23** + 配置面 11 + nginx 31 + npm ci 两档（156 对 128 包）+ README 与 docs **5** |
| 9 | `node tools/validate-nginx-template.mjs` | **0** | `31/31 条结构校验通过` |
| 10 | `node tools/smoke-docker.mjs`（需要引擎，本轮第一次真跑） | **0** | `OK  镜像可构建、容器健康、SPA 与 API 与鉴权拦截全部符合预期` |
| 11 | `npm run docker:build`（不带参数，按设计） | **1** | 守卫打印正确命令后 `exit 1` —— 这一条**红了才是对的**，见 §4.1 |

两处这一轮才冒出来的现场：

- **`calendar-stats.test.ts` 的侧栏那一格也会偶发红**（全量并跑时 `点「专注」` 停在 `/stats`，单跑全绿）。机制与 §5.5 那条同源：
  等的是**懒加载路由块**，而预算写成"8 轮 flushPromises + setTimeout(0)"。改法同一条：换成墙上时间 2 秒；
  牙齿两边都证过 —— 把侧栏按钮接错路由（`go('/stats')`）它红，把预算调回 1 轮它复现当初那个红法，两份文件都按字节还原。
- 引擎那三处洞的取证在 §9.2 末（`.dockerignore` 的根级模式、`smoke-docker` 不带 `--build-arg`、数据目录探针用了不显示点文件的 `ls`）。

### 5.7 PWA 离线预缓存那一轮之后（同一台机器，2026-10-05，顺序同上）

正文在 §9.3（那条离线用例抓出来的产品缺陷、修法与三层判据）与台账 §十二。

| # | 命令 | 退出码 | 输出尾部（实跑） |
| --- | --- | --- | --- |
| 1 | `npm run check:native` | **0** | `OK  node=24.20.0 better-sqlite3=12.11.1 sqlite=3.53.2 wal=on` |
| 2 | `npm run lint` | **0** | 无输出 |
| 3 | `npm run typecheck` | **0** | 五腿全过。`tsconfig.sw.json` 那条腿当场拦下 `asUrlList` 的隐式 any；新增的 `apps/web/precache-plugin.ts` 也进了 `apps/web/tsconfig.json` 的 include（不然它就是下一份"没人检查的源码"） |
| 4 | `npm test` | **0** | `Test Files  59 passed (59)` / `Tests  1171 passed (1171)` / `Duration  44.22s`（第二遍 `39.04s`，59/1171 同数）；四腿分跑：core-node 17/293、core-idb 3/67、server 17/278、web 22/533 |
| 5 | `npm run build` | **0** | `✓ 151 modules transformed.`（index chunk 167.15 kB / gzip 64.03 kB），构建期另发 `dist/precache.json` 0.98 kB（29 条 = 15 js + 14 css，不含 `.map`） |
| 6 | `npm run smoke:entry` | **0** | `OK  入口冒烟通过（… / SIGINT 优雅关闭 / 关闭有界：空闲连接毫秒级断开且退出 0）` |
| 7 | `npm run test:e2e` | **0** | `33 passed`，连跑两遍同数（1.4m / 1.3m）—— 新增那一格就是 §9.3 的离线用例；把 SW 取清单的地址改成一个不存在的名，它当场红在 `app.spec.ts:1006` |
| 8 | `npm run verify:deploy` | **0** | docker 产物 **23** + 配置面 11 + nginx 31 + npm ci 两档（156 包对 128 包）+ README 与 docs **5** |
| 9 | `npm run smoke:nginx` | **0** | `OK  真 nginx 9 条断言全过`。证书那一步本轮起改成**宿主 openssl 签 + `docker cp`**，于是容器不出网也能跑（见 `tools/README.md` 那一行） |
| 10 | `npm run smoke:docker` | **1** | **本轮未复跑成**：引擎在，但 Docker Desktop 配的 HTTPS 代理 `127.0.0.1:7897` 那个进程没在跑 —— 守护进程任何 registry 请求都是 `connectex: No connection could be made`，`# syntax=docker/dockerfile:1` 解析不了，镜像构不出来（换成国内镜像站也一样，代理是守护进程级的）。跑通过一次的凭证在 §5.6 第 10 行；代理起来重跑这一条就行 |

这一轮三处现场，各记一笔免得下次重踩：

- **那份 vite 插件从 `vite.config.ts` 里挪进 `apps/web/precache-plugin.ts`，两个理由都是实测的**：
  ① 块注释里写 `apps/web/**/*.{ts,vue}` 会把注释**当场截断**（glob 里那两个字符就是注释终止符），
  esbuild 只留一句 `Unexpected "*"`；② 这份筛法要在测试里跑，而 `vite.config.ts` 有一句运行时
  `import { defineConfig } from 'vite'` —— jsdom 环境下它把 esbuild 拖进来并抛
  `new TextEncoder().encode("") instanceof Uint8Array is incorrectly false`。插件自己只用
  `import type { Plugin }`，编译期就没了，所以测试读得动它。
- **清单按 `fileName` 后缀筛，不按 `item.type`**：rollup 把 JS 产物记成 `chunk`、CSS 记成 `asset`
  （vite 的 css 插件是 emitFile 出来的），顺手写 `type === 'asset'` 会得到一份"全是 css、没有一块 js"的清单 ——
  这一条有变异凭证（§9.3 ②），不是猜想。
- **`landedAt` 三处收成 `apps/web/test/helpers/landed.ts` 一份**：第三处现场就是本轮全量并跑里真红的那格
  （`shortcuts.test.ts` 数字键切屏，`expected '今日' to be '标签'`，单跑全绿）。把共用垫片的预算调成 0
  再满载并跑，settings/calendar 三格当场以当初那句话红回来 —— 判据一个字没改，改的只是秒表。
### 5.8 trust proxy 跳数做成可配那一轮之后（同一台机器，2026-10-05，顺序同上）

正文在 §9 第 5 条与台账 §十三。**这一格修的是一个配置出口，不是一个新功能**：
`app.set('trust proxy', 1)` 从前是硬编码，前面加一层 CDN 就让全站共用一个防爆破桶，而运维只能改源码。

| # | 命令 | 退出码 | 输出尾部（实跑） |
| --- | --- | --- | --- |
| 1 | `npm run check:native` | **0** | `OK  node=24.20.0 better-sqlite3=12.11.1 sqlite=3.53.2 wal=on` |
| 2 | `npm run lint` | **0** | 无输出 |
| 3 | `npm run typecheck` | **0** | 五腿全过 |
| 4 | `npm test` | **0** | `Test Files  60 passed (60)` / `Tests  1177 passed (1177)` / `Duration  40.39s`（改完文档再跑一遍：37.80s，**60/1177 同数**）；四腿分跑：core-node 17/293、core-idb 3/67、server **18/284**、web 22/533 |
| 5 | `npm run build` | **0** | `✓ 151 modules transformed.` |
| 6 | `npm run smoke:entry` | **0** | `OK  入口冒烟通过（… / 关闭有界：空闲连接毫秒级断开且退出 0）` |
| 7 | `npm run test:e2e` | **0** | `33 passed`（缺省跳数就是 1，所以这一轮 e2e 不该也不会变形状） |
| 8 | `npm run verify:deploy` | **0** | docker 产物 23 + 配置面 **11**（键数 12→13，条数不变：新增那个键同时被两份 `.env.example`、§2 那一行与"每个字段都有读者"三面钉住）+ nginx 31 + npm ci 两档 + README 5 |
| 9 | `npm run smoke:nginx` | **0** | `OK  真 nginx 9 条断言全过` |
| 10 | `npm run smoke:docker` | **1** | 仍未复跑，原因与 §5.7 第 10 行同一件（守护进程那个 7897 代理没在跑，registry 出不去）。**所以"镜像里带不带这个新环境变量"至今未验**，`deploy/Dockerfile` 不需要改（它不逐键 ENV），但那一格要等代理回来 |

三条这一轮特有的，各记一笔：

- **§2 那张表的 `config.ts:行号` 整列会因往接口注释里加行而漂移**，这一轮就漂了 11 行，是
  `validate-env-surface.mjs` 的 `deploy-md:row-citation-mentions-its-own-key` 当场报出来的。修法不是"整体 +N"：
  本轮改成**每一格按语义重算**（该行首个引用 = 读那个键的那一行；校验它的助手另写成命名区间），
  重算脚本连同那一遍自验一起记在台账 §十三。按内容猜"平移几行"那次失败过一次，别再试。
- **三条变异各红点名**：把跳数焊回 `app.set('trust proxy', 1)` → 2 跳与 0 跳那两格红（**这一句当时只跑了 `trust-proxy.test.ts` 一个文件**；按整条 server 腿复测是 5 格红：那三格 + `env-surface.test.ts` 两格 —— 焊死之后 `trustProxyHops` 成了零读者，被"每个字段都要有生产读者"那条抓到。全腿口径见 §5.9 与台账 §十四），去掉 `=== 0 ? false`
  那层显式收窄 → 0 跳那格红，红的**不是分桶**（`0` 与 `false` 下 `req.ip` 同形）而是少了
  `express-rate-limit` 那一声 `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR`；`hopsOf` 换成 `positiveIntOf` →
  `config.test.ts` 那一格红（0 变成非法，运维就写不出"关掉 XFF 信任"这个动作）。三处都按字节还原。
- **真拓扑仍然没验**：本机没有 CDN 也没有第二跳，所以手册 §4 那句"两台不同出口的设备各自连打 7 次
  `/api/sso/exchange`，确认第 7 次才 429 且两人互不影响"还是只能人在服务器上做。
### 5.9 审查处置那一轮之后（同一台机器，2026-10-05，顺序同上）

上一轮（§5.7 / §5.8）交出去之后派了一次独立审查，报告回来 1 条 Critical + 5 条 Important + 一批 Minor。
逐条复现的处置写在台账 §十四；这一节记门禁与**其中两条"文档写得比实现的覆盖面满"的订正**。

| # | 命令 | 退出码 | 输出尾部（实跑） |
| --- | --- | --- | --- |
| 1 | `npm run check:native` | **0** | `OK  node=24.20.0 better-sqlite3=12.11.1 sqlite=3.53.2 wal=on` |
| 2 | `npm run lint` | **0** | 无输出 |
| 3 | `npm run typecheck` | **0** | 五腿全过 |
| 4 | `npm test` | **0** | `Test Files  60 passed (60)` / `Tests  1179 passed (1179)` / `Duration  40.17s`；四腿：core-node 17/293、core-idb 3/67、server 18/284、web **22/535** |
| 5 | `npm run build` | **0** | `✓ 151 modules transformed.` |
| 6 | `npm run smoke:entry` | **0** | `OK  入口冒烟通过（… / 关闭有界：空闲连接毫秒级断开且退出 0）` —— 就绪日志这一行现在带**反代跳数**（`（test，反代跳数 1）`），断言同步改了 |
| 7 | `npm run test:e2e` | **0** | `33 passed（1.3m）`，连跑两遍同数 —— 条数没变，但离线那一格从跳 1 屏变成跳 10 屏 |
| 8 | `npm run verify:deploy` | **0** | docker 产物 23 + 配置面 11 + nginx 31 + npm ci 两档 + README 与 docs **6**（新加的那条：点名式 `路径:行号` 必须指着那个名字） |
| 9 | `npm run smoke:nginx` | **0** | `OK  真 nginx 9 条断言全过`（ACME 那条判据从"不是 301"收紧成"必须是 4xx"：`000` 以前也算过，那是把"nginx 根本没听"读成"顺序对了"） |
| 10 | `npm run smoke:docker` | **1** | 仍未复跑，原因同 §5.7 / §5.8 那一行（守护进程的 7897 代理拒连，registry 出不去） |

两条"文档比实现的覆盖面满"的订正，值得单独记：

- **§9.3 那句"三层守着"当时只守住了 1/10 屏**（审查 C1）。复现：从 `dist/precache.json` 删掉 `CalendarView`/`StatsView`
  四条 → 整条 e2e 仍 `33 passed`。修法是让离线那一格逐屏跳，判据不需要文案：懒加载块下不来时
  那次 dynamic import reject 会让导航整个中止，pathname 停在上一屏。修完同一条变异红在「离线进 /calendar 那一屏」。
- **ASSETS 桶只增不减**（审查 I4）：桶名一直是 `tupor-assets-v1`，而每次发版换的是文件名里的 hash，
  旧 hash 永远留在桶里。现在 install 按**当轮清单**回收多余的格子，并配一格"清单 404 时不许回收"
  （dev 现场桶里那是正当的 runtime 缓存）。两条变异：删掉回收那四行 → 1 格红；把回收挪到 404 早退之前 → 4 格红。

审查里**核过不成立**的指控也记一笔，免得下轮照着修：§2 那 13 行的行号引用并没有指到注释段（逐条命中读取行）；
`accessTtl` 不是零读者；`tools/*.mjs` 有 `@typescript-eslint/no-unused-vars`（探针文件名带点会被 eslint 默认忽略，
第一次探针因此假绿 —— 这条也算工程事实）；"各红点名"的条数按**整条腿**复测后与文档一致（插件变异 2 / 1 红）。
---
## 6. 当前测试规模
2026-10-11 在 P3 批5 的 Task 28（`smoke:android` 编排器 + `tools/android-grids.mjs` 纯模块，新增 `apps/server/test/smoke-android-grids.test.ts` 6 格）与文档车道（新增 `manifest-transport-guard.test.ts` 5 格、三处各补格子）合流之后整条腿 `npm test` 实跑的快照 = **111 文件 / 1787 条**（更早的十余份快照在 §5、§5.1–§5.9，都留着，各记各的时间点）。**下面那张逐腿表本轮被第八条护栏接住过一次**：`web` 那一行一直写着 52 / 893，而同节上一句写的是 53/903 —— 第⑤条只对齐 §4 与 §6 的头号数、从不核四行相加，所以表错了很久而 `verify:deploy` 一直是绿的。现在 `readme:per-leg-sums-equal-total` 钉住"四腿相加 = 合计 = §4 那行"，把 `web` 改回 53/903 那一发实测**只有第⑧条红、第⑤条照旧绿**（这就是它存在的理由）。
**server 腿**由这一刀单独 +1 文件 / +6 条（`smoke-android-grids.test.ts`，无设备也能跑），其余三腿这一刀的 Files 一个字没碰；
下表逐腿读数：core-node 26/432、core-idb 4/73、server 33/471、web 65/983 —— 四个 project 的和正等于合计 128/1959；桌面壳另计 13/109（`test:desktop`），每一腿都是 `npx vitest run --project <腿>` 单独跑出来的。2026-12-18 架构调优（三条出队 SQL 合并为 `findDueOutboxReminders` + `reminders` 到期部分索引 + `LOCK_TIMEOUT` 按码分流 + 登出擦凭据/解绑推送/桌面跳转通道接线）后实跑：**138 文件 / 2043 条全绿**。
每一腿都是 `npx vitest run --project <腿>` 单独跑出来的，不是从总数里倒推：

| 范围 | 命令 | 文件 | 用例 |
| --- | --- | --- | --- |
| `core-node`（Node + 真 SQLite） | `npm test` | 26 | 432 |
| `core-idb`（IndexedDB 垫片 + jsdom） | `npm test` | 4 | 73 |
| `server`（真 SQLite + in-test mock 认证中心） | `npm test` | 33 | 471 |
| `web`（Vue SFC + jsdom） | `npm test` | 65 | 983 |
| **合计** | `npm test` | **128** | **1959** |
| 端到端（两条 project 都跑真 Chromium —— `app.spec.ts` 在 1280×720、`mobile.spec.ts` 在 390×844 深色 coarse；只启用 chromium 的原因见 §9.1 第 14 条） | `npm run test:e2e` | 2 spec | **62 passed（2026-12-16：56 条既有 + 1 条「深色主题真的生效」（§2.7）+ 4 条登录屏/确认屏居中回归（§2.8，含 1280×600 矮视口那一档））** |
| Docker 产物静态护栏 | `node tools/validate-docker-artifacts.mjs` | — | **26 条** |
| 配置面护栏 | `node tools/validate-env-surface.mjs` | — | **14 条**（本轮加的两类散文计数：文档里的「N 个环境变量 / N 个键」与每一枚 `VITE_*` 是否被点名） |
| nginx 模板结构校验 | `node tools/validate-nginx-template.mjs` | — | **32 条** |
| README 与 `docs/**` 护栏 | `node tools/audit-readme-commands.mjs` | — | **9 条**（引用存在性、两张表数字对齐、`tools/` 那枚登记完备性，加上"点名式 `路径:行号` 必须指着那个名字"这一条 —— 它是被 `config.ts` 插行导致十几处散文引用集体漂走逼出来的） |
| 前端构建规模 | `npm run build` | — | **172 modules transformed**（index chunk 200.63 kB / gzip 75.83 kB，2026-10-11 批5 R-P3-Z2 之后整条腿重跑 —— 这一刀**没新增源文件**：模块数一字不动，`apps/web/src/lib/secure-store.js` 早就在图里、新增的只是一条 import 边，涨的 0.31 kB / 0.11 kB gzip 全是 `lib/sw.ts` 里注销那一脚的代码（注释不进产物）；构建期另发一份 `dist/precache.json`，1062 字节 / **32 条 = 16 js + 16 css** —— 现取自读 `apps/web/dist/precache.json`，不是从模块数倒推。模块数 163 → 165 → 168 是两跳：165 那跳是 Task 26b 新加的两枚源文件，168 那跳是 Task 27 新加的三枚 —— `apps/web/src/lib/share-dedup.js`（从那一屏**真提取**出来的那份去重口径）、`apps/web/src/lib/share-outbox.js`、`packages/core/src/share-outbox.js`（outbox 的条目形状与文件名，跨语言契约，经 core 根入口进图）。其中 26b 那两枚是`packages/core/src/widget.js` 经 `core/src/index.ts` 那行 re-export 进图（这正是 R-P3-Y-8 预告的连带后果），`apps/web/src/lib/widget-snapshot.js` 被 `stores/data.ts` 那条轮末链 import。precache 条数一字不动 —— 那份快照写的是应用私有目录 `files/widget-snapshot.json`，不是 dist 资产。index chunk 从 190.01 kB 涨到 191.97 kB 的就是这两处；vite 把一枚 `.vue` 记成 script 与 style 两枚模块那一条口径照旧） |

**移动断点已验 —— 只限 Web 端，且是 computed/rect 级**。这批第一次在 390×844 + `pointer: coarse` 的真 Chromium 里把触摸目标**量出来**（`e2e/mobile.spec.ts` 的「触摸目标按类实测」，判据按类遍历而不是挑三个好的量，见计划 R-P3-V-4）：

- 粗指针档实测**最小边长 44.00px，属于「顶栏按钮」这一类**（那一枚是 `button.burger｜打开菜单`，共量 111 枚，六类各自的最小值都是 44.00px：顶栏按钮 / 侧栏清单项 / 编辑器按钮 / 行主点击区 / 行内开关 / 编辑器通道单选。侧栏那一类从 9 枚涨到 **10 枚**是批4 Task 25a 往侧栏尾部加了「手机通知」那一枚入口 —— 它吃的是同一条 `@media (pointer: coarse)` 规则）。
- 同一轮阳性对照（把 `--touch-min` 置 0 再量一遍）：这 111 枚**全部**是靠这枚变量才到 ≥44 的，各类的自然值是 35.69 / 33.69 / 35.69 / 21.69 / 13 / 13 px —— 也就是"本来全都够大"这种空转在这一档不成立，删掉任何一类的 `min-height` 都会红在具名那一类上。
- 桌面档（同一份 dist、fine pointer + 1280×720 的另一台上下文）实测 35.69 / 33.69 / 21.69 / 13 px，`min-height` 仍是初值 —— `@media (pointer: coarse)` 之外一条都没生效，桌面排版没被撑坏。批3 补格之后同一台上下文里另有一格钉设置页（`.settings button`=35.69px、`.settings input[type="text"]`=34.14px、`.settings input[type="file"]`=35px，三格的 `min-height` 都读回初值）。
- 显式豁免只有**一条**且真被命中：`.picker input[type="checkbox"]`（TagPicker 的标签芯片，实测 13×13px）—— 它的点击目标其实是整枚 `.chip`，而样式住在子组件作用域里，本轮 Files 不含 TagPicker。
- **设置页那一类已在批3 补格升级成真判据**（`mobile.spec.ts` 的「设置页那一类补成真判据」，取景 `.settings`）：粗指针档量到 9 枚（7 枚 `.settings button` + 2 枚 `.settings input`），**实测最小边长 44.00px，属于「设置页按钮」这一类**（那一枚是 `button｜立即同步`）；「设置页输入格」这一类的最小值同样是 44.00px。两类各有一枚真是靠 `--touch-min` 才到 ≥44 的 —— 置 0 后的自然最小值是 **35.69px（设置页按钮）/ 34.14px（设置页输入格）**。这一类的显式豁免名单**实测为空**：`.settings` 里每一枚可点元素都到了 44，没有需要点名豁免的（名单机制照旧挂着，重叠与死条目两条护栏都在跑；上面那条 `.picker` 芯片仍是全仓唯一一条真豁免）。
- **2026-11-09 把"未纳入断言的屏"整批收了**：新增 `npm run audit:mobile`（5 视口 × 11 路由 + 四类弹层，7 类检测，产物 `out/mobile-ui-audit.json`）。首轮全量 **499 条**（高 237 / 中 251 / 低 11），去重后是 6 类真实缺陷：① 长串标题（分享 URL）把主区撑到 **1434px**（级联 194 条越界）；② 390 档顶栏搜索框被挤到约 80px、中心点被提交按钮压住（11 屏全中）；③ 触摸目标 <44（标签行 29.7、回收站 31.7/35.7、翻月 20.4×27.7、360 月历格子 40.8、专注 27.7/38、搜索 40、下载 36、清单设置 31.7、键位表关闭 27.6、快速添加 34、SMTP 22、日历「全天」30）；④ 输入框字号 12–14px（108 条，iOS 聚焦会放大）；⑤ 任务编辑器控件 37–40.8px / 14px；⑥ 回收站行长标题挤爆一行。修完重跑 **0 项**（89 状态 / 16181 元素 / 1593 可点 / 235 输入框），并新增 7 条 e2e 回归格钉实测值。**/phone-setup 也在这一轮普查里**，不再是"没量过"。
- **仍欠的真机项**（审计量不到）：iOS Safari 的"聚焦不放大"只按 16px 门槛修过、没真机复验；`env(safe-area-inset-*)` 在无刘海环境读数为 0，安全区仍只由既有 e2e 注入值覆盖；Android WebView 的 edge-to-edge 与横屏键盘遮挡没验；844×390 按既有 `max-width:767px` 断点走桌面两栏（没有改断点）。
- apk / 真机侧**一个字都没验**：本机 `adb devices` 为空，也没起模拟器；上面这些只有 Web 端 computed/rect 级证据。`--touch-min` 在 WebView 里吃不吃得到，属于批5 `smoke-android` 那一格。

**这些数字只是规模快照，不是断言**，而且会随任务继续增长。任何一处对不上都以实跑输出为准 ——
尤其是 `npm test` 自己那两行 `Test Files` / `Tests`。写在这里是为了让"覆盖面有多大"有个起点，不是留一份会过期的台账。

---

## 7. 仓库结构

P2 并回之后这里是**六格**：`apps/server` + `apps/web` + `packages/core` + `apps/android`（Capacitor 壳，自有代码是 Java）+ `apps/desktop`（Electron 壳，P2）+ `deploy/` 与 `tools/`；`packages/ui` 仍未建。
本节**不重抄文件数与用例数** —— 那类数字的唯一来源是 §6 那一份快照；本轮就是抓到 §7 里三处计数还停在 P1 时期（`server/test` 写 18/284、`web/test` 写 22/535、`e2e/` 写 33 条），改指针比改数字值钱。

```
Tupor/
  apps/server            Node + Express + better-sqlite3，唯一真相源，Docker 部署        ← P1 已交付
    src/index.ts           启动接线：读配置 → 开库（含迁移）→ 装配 express → listen；SIGINT/SIGTERM 优雅关闭
    src/config.ts          全仓唯一读服务端环境变量的地方（loadConfig，27 个键；空串=没设，无缺省的键空串致命；
                           `TRUST_PROXY_HOPS`、P3 的 `ALLOWED_ORIGINS` + 三枚 VAPID、P2 的五枚 SMTP + `MAIL_MAX_PER_USER_ROUND` 都在这里收口）
    src/app.ts             挂载顺序：push 体积档 → 全站 2mb → 安全头 → health → 两档限流 → 鉴权路由 → 静态与 SPA 回退 → 404 → 错误体
    src/auth/              cookies.ts（AT 全站 / RT 只发 /api/auth）、jwt.ts、middleware.ts（requireAuth）
    src/db/                connection.ts（WAL、QUOTA、TRASH_RETENTION_MS）、migrations.ts（user_version）
    src/middleware/        security.ts（CSP / nosniff / referrer / frame-options / 生产 HSTS）
    src/repos/             items.ts（活行读写）、sessions.ts（会话与 refresh 的 sha256）、sync.ts（push 判定与 rev 分配、pull 分页）、users.ts
    src/routes/            health、sso（exchange）、auth（refresh/logout）、me（GET/PATCH/DELETE）、sync（push/pull）、trash（列表/清空/单条恢复）
    src/services/          sso-client.ts（对上游换 token）、quota.ts、trash-janitor.ts
    test/                  文件数与条数见 §6 的 server 那一腿；helpers/mock-auth-center.ts + helpers/e2e-stack.ts 是全仓唯一的认证中心替身
  apps/web                Vue 3 + Vite SPA，PWA 可安装                                    ← P1 已交付
    src/views/             LoginView + 今日 / 收集箱 / 清单 / 标签 / 日历 / 统计 / 专注 / 搜索 / 回收站 / 设置（spec §10 那九个 + P4 第五批的专注）
    src/components/        AppShell / AppSidebar / AppTopbar / TaskList / TaskRow / TaskEditor / QuickAdd /
                           ListManager / ListSelect / TagPicker / SyncBadge / SyncLog / DueText / PriorityDot / EmptyState /
                           ShortcutHelp（P4 的键位表浮层，内容只读 lib/shortcuts.ts 的 SHORTCUTS）
    src/stores/            data.ts（视图状态 + 重复任务"勾掉一次排下一次"的装配层）、session.ts（会话状态机）、sync.ts（引擎接线）、ui.ts（抽屉与键位表两处 UI 状态）、focus.ts（P4 番茄钟：进度住在 endsAt 里，历史按身份分键落 localStorage）
    src/lib/               sso.ts（授权与回调）、api.ts、db.ts（IndexedDB 打开）、clock.ts、due.ts（墙钟↔UTC 两趟法）、
                           quickadd.ts（P4 标题语法糖：只解析不写入）、shortcuts.ts（全局键位与三条豁免）、
                           export.ts（P4 三档导出与 blob 下载）、importplan.ts（P4 导入的纯规划器：只算不写，落库在 stores/data.ts）、reschedule.ts（P4 拖拽改期：拖到那一格 due_at 该写成什么）、last-user.ts（离线身份恢复）、sw.ts（注册门）、wire.ts
    src/styles/            tokens.css + base.css（浅色默认、移动断点跟随系统深色）
    public/                manifest.webmanifest、sw.js（离线外壳：install 时按 dist/precache.json 预缓存懒加载块）、icons/（192/512 与 apple-touch-icon 180，纯色占位）
    precache-plugin.ts      vite 构建插件，产出上面那份清单（单独一个文件是因为 `vite.config.ts` 里那句运行时 `import { defineConfig } from 'vite'` 会把 esbuild 拖进 jsdom 测试环境）
    e2e/                   app.spec.ts（桌面 1280×720）+ mobile.spec.ts（390×844 深色 coarse）+ helpers.ts（登录三段拆分 + 现场发码）；条数见 §6 的端到端那一行；playwright.config.ts 在同级（端口从 `E2E_APP_PORT` 取、缺省 4411，两条车道可同时跑 —— 见 §9.1 第 22 项）
    test/                  文件数与条数见 §6 的 web 那一腿（jsdom）；helpers/landed.ts 是"等跳转落地"那一份共用垫片
  apps/desktop            Electron 壳（P2）：界面 100% 复用 apps/web/dist，主进程只住壳层那几样东西
    src/main/main.ts        装配：单实例锁 → 特权协议 → 窗口/托盘/快捷键/通知/快速添加/更新器 → 关闭链
    src/main/               scheme.ts（app://tupor 静态与 SPA）、api-proxy.ts（/api 反代，Bearer 只在主进程）、token-vault.ts（safeStorage）、
                            **auth-window.ts（应用内登录窗口：响应头/导航/失败加载三层拦 `tupor://auth` 回跳，不碰 shell、不依赖协议键）**、
                            deep-link.ts + pending-login.ts（tupor:// 解析与编号比对；待登录编号 10 分钟 TTL、读一次即作废）、electron.ts（CJS 取用口）、
                            tray.ts / window-state.ts / settings.ts / shortcut.ts / quick-add.ts / notifications.ts / updater.ts / shutdown.ts
    src/preload/            preload.cts（主窗口窄口：三信号 + 三座桥 + `startLogin`，绝无令牌）+ quick-add.cts（小窗独立 preload，只交一行文字）
    electron-builder.yml    NSIS 一键安装、`protocols: [tupor]`、`npmRebuild:false`、publish generic → `/releases/`
    test/                   纯逻辑 13 文件 / 109 条（`npm run test:desktop`，见 §6）
  packages/core           TS：模型 / 校验 / StorageAdapter / 同步引擎 / 视图计算            ← P1 已交付
    src/columns.ts         表与列的唯一注册表：5 张同步表 + 3 张本地表（`notified_keys` 是 P3 批1 加的）、ALLOWED_COLUMNS 列白名单
    src/deeplink.ts        `tupor://` 深链的唯一解析器 + 编号生成/定长比对 + 发起 URL（三端共用；桌面主进程因运行态不能 import core 而保留一份镜像实现，靠 test/deeplink-parity 对账）
    src/storage/           adapter.ts（契约）、sqlite.ts、idb.ts、schema.ts、queue.ts、errors.ts（可重试码口径）
    src/sync/              protocol.ts（MAX_BATCH 500 / MAX_PAGE 1000 / CLOCK_SKEW_MS 24h / SNAPSHOT_COMPACT_AT 5000）、
                           lww.ts（客户端与服务器调同一份判定）、engine.ts（分批、退避、水位线、压缩）、status.ts（BACKOFF_MS）
    src/api/client.ts      失败分类：BATCH_TOO_LARGE / QUOTA_EXCEEDED / INVALID_ROW / AUTH_EXPIRED / SERVER
    src/views.ts           纯计算：逾期 / 今日 / 今天完成 / 收集箱 / 按清单 / 按标签 / 子任务与树 / 回收站 / 搜索 / 侧栏计数
                           （三档"用量"不在这里，它由服务端 /api/me 现算：apps/server/src/routes/me.ts:51）
    src/repeat.ts          P4：重复规则的唯一解释处（every:<1..999>:<d|w|m|y> 语法、按 tz 守恒墙钟的下一次发生、
                           月/年从 repeat_from 锚点钳位、名字派生的发生 id）。语法糖与编辑器下拉读的都是这一份
    src/time.ts            日界与偏移（startOfDayInTz / endOfDayInTz / formatDueLabel）+ P4 提出的
                           wallPartsInTz / composeWallInTz（墙钟分量与两趟合成，重复任务与日期语法糖共用一份）
    src/calendar.ts        P4 日历月网格（整周补位、日界按传入 tz、格子上的未完成数与侧栏同源）
    src/stats.ts           P4 统计投影（每天完成/到期、完成率、最忙的一天；未完成数直接取 sidebarCounts）
    src/pomodoro.ts        P4 番茄钟：25/5/15 与"每 4 轮换长休息"那张表 + 历史的日界投影（focusRoundsOnDay /
                           focusByDay / focusStreak）+ 上限 400 的环形缓冲。时长与"今天算哪一天"只这一份
  deploy/                 Dockerfile（三阶段）、docker-compose.yml、nginx-tupor.conf、.env.example
  tools/                  逐件说明只在 `tools/README.md`（**件数这里不写死** —— 它是 `readdirSync` 数出来的，写死一次就开始漂，本轮 §2 那一行就是活的例子）。
                          这一族里最要紧的三类：护栏（`audit-readme-commands` 与四枚 `validate-*`）、设备侧共用夹具（`webview-cdp` / `native-stack` / `deeplink-link` /
                          `free-port` / `docker-probe`）、冒烟（entry / docker / nginx / push 四把不需设备的 + 批4 那五把需要设备的）
  docs/                   DEPLOY.md（上线手册）、superpowers/specs/（设计文档）、superpowers/plans/（P1–P4 各期的实施计划，含 P3 那份带 R-P3-* 裁决系列的）、superpowers/reviews/（审查报告）。
                          **注意**：SDD 的台账与逐任务报告住在 `.superpowers/`（被 `.gitignore:11` 挡着、**不进版本控制**），所以本文与 DEPLOY 里那些 `task-NN-report.md` 引用
                          在 clone 出来的仓库里**指不到文件** —— 引用它们的地方都同时把原文抄进了正文（§9.2、§9.3 就是这样），读不到文件不影响判据成立
  packages/ui             三端共用的 Vue 组件库                                            ← 未建（P2/P3 再看要不要抽）
  apps/desktop            Electron 主进程 + preload，复用 apps/web 构建产物                ← 在分支 `feat/tupor-p2` 上（11 条提交，未并回）
  apps/android            Capacitor 壳 + **Java** 原生（只有装进来的插件是 Kotlin），P3 批4 那四件都已落地并各有常设设备冒烟：
    capacitor.config.json    WebView 与原生桥的配置（`smoke:device-session` / `smoke:alarms` 会**临时**改它再字节级还原）
    android/app/src/main/java/top/wildcreator/tupor/
      MainActivity.java            装配那一趟（排在挂载之后；原生插件的单独安装也在这里）
      TuporSecureStorePlugin.java  凭据进 AndroidKeystore，磁盘那份 xml 读不出明文（`smoke:secure-store` 六格）
      TuporDeepLinkPlugin.java     `tupor://auth#…` 与 `tupor://task/<id>` 两类深链，按 `#` 手工拆、不用 `new URL()`（`smoke:deeplink` 九格）
      TodayWidgetProvider.java     只读 JS 写出的那份 `files/widget-snapshot.json`，**不重算"今天"**（`smoke:widget` 九格，验收格是组件那侧读到的条数与逐行 id 与文件相等）
      ShareActivity.java           系统分享面板 → 只追加写 outbox，不碰网络也不算哈希（真机对账归批5 那台编排工具）
    android/app/src/main/res/xml/  widget_today_info.xml（Cordova 模板残留的 config.xml 与无人使用的 file_paths.xml 已删除）+ 两份 widget 布局
    package.json             三枚脚本 `build:web` / `sync` / `apk` —— `apk` 从 2026-10-11 起走 `tools/build-apk.mjs`（Windows 与 POSIX 共用同一枚 `gradleInvocation`，见 §9.1 第 15 项）
                          **一条厂商推送 Kit 都不接**（HMS/FCM/小米/OPPO/vivo 一概不预埋，厂商通道在服务端是显式 no-op）。构建面那半截的源码级钉子是
                          `apps/web/test/manifest-transport-guard.test.ts`：`app/build.gradle` 那段"看到 `google-services.json` 就 apply"的开关，前提是盘上不能有那枚 json —— 现在它被钉住了（六发变异各有具名红） ← 在 `feat/tupor-p1` 上（未并回 `main`）
```

根目录还有：`vitest.config.ts`（四个 project 的划分与 `**/` 的 IDB 收录规则）、`tsconfig.base.json`、`eslint.config.js`、
`package.json`（workspaces 只含 `packages/*` 与 `apps/*`）、`package-lock.json`、`.npmrc`、`.nvmrc`、`.dockerignore`、`.gitignore`。

**依赖方向是单向的**：平台壳 → core/ui → 无平台依赖。`packages/core` 同时被 server 与客户端使用，
校验规则只写一遍，所以"本地存得进去、上传被拒"这类前后端规则漂移从源头就没有。

---

## 8. 架构要点

- **本地优先**：Web 端每次改动先落本机 IndexedDB 并立刻更新界面，后台同步循环再把 dirty 行推给服务器；
  断网时照常读写，界面顶栏显示"离线，N 条待同步"。服务器的 SQLite 是真相源，本机 IndexedDB 被浏览器清掉时重新登录即全量拉回。
- **唯一写入口**：所有数据写入都走 `POST /api/sync/push`，服务端**不提供 REST CRUD 端点**（spec §6）；
  本地那一侧对应的是 `StorageAdapter` 的唯一写入口，`_dirty` / `_seq` 由它盖（`packages/core/src/storage/adapter.ts` 与 `LOCAL_COLUMNS`，`packages/core/src/columns.ts:19`），
  单次 push 上限 500 行、超出自动切批，pull 一页 1000 行、超出走 `has_more` 续拉（`packages/core/src/sync/protocol.ts:9-11`）。
- **整行 LWW**：比较基准是服务器独占列 `effective_updated_at`（客户端永远提交不上来），不是设备自报的 `client_updated_at`；
  客户端与服务端调的是同一份判定函数 `decidePush`（`packages/core/src/sync/lww.ts:22-29`），两端各写一套迟早算出不同胜者。
  本地 dirty 行不会被远端覆盖（`shouldApplyRemote`，同文件 `:37-40`），下一轮再争。
- **24 小时时钟保护**：`|client_updated_at - server_now| > 24h` 判定时钟异常（`isClockBroken`，`lww.ts:8-10`），
  那一行改用服务器参考时刻参与比较（`effectiveUpdatedAt`，`lww.ts:13-15`），并在响应里带 `clock_skew: true`；
  防止某设备手动改时间后**永久压制**其他设备。
- **失败分类与退避**：断网/5xx 走 `BACKOFF_MS = 5s → 10s → 30s → 1m → 5m` 封顶（`packages/core/src/sync/status.ts:22`）；
  401 先用 refresh token 续期，续期失败才跳登录；**登录失效绝不清空本地数据**，只暂停同步。
  413 分两档：体积超限由 `app.ts:99` 发、行数超限由 `routes/sync.ts` 发，引擎只对 `BATCH_TOO_LARGE` 砍批，对 `QUOTA_EXCEEDED` 停手等配额窗口。
- **数据面口径**：回收站保留 30 天（`apps/server/src/db/connection.ts:12`）后由 janitor 物理清除；
  三档配额 20000 / 1000 / 500（同文件 `:9`，服务端唯一来源是 `services/quota.ts`）；dirty 总量越过 5000 那一轮会连续多批推平，
  并在该轮成功收尾时发 `onCompacted(at)`（`sync/engine.ts`，由 core 那套双适配器用例钉住）—— 引擎自己不压缩，
  压缩动作在 Web/桌面装配层（`apps/web/src/stores/data.ts` 的 `compactLocalTables`：轮末链里清 `notified_keys` 30 天前的键、
  写 `meta.last_snapshot_compaction`，两次压缩至少间隔 6 小时；`data-compaction.test.ts` 钉着）。
  以前这一位只是引擎写一个没人读的戳，压缩并不存在；
  越权面一律 404（他人 `task_id` / `list_id` / `tag_id` 不区分"不存在"与"不是你的"）。
- **离线外壳与身份记忆**：Service Worker 只缓存外壳与带 hash 的构建产物，**`/api/*` 在 `respondWith` 之前就让开**
  （缓存 API 就是第二份真相）；离线冷启动能不能直接进今日视图，取决于这台机器存过身份（`apps/web/src/lib/last-user.ts`）——
  这条能力的上界写在 §9 第 3 条。**apk 里这一套整个不启用**：原生平台不注册 SW，并把上一版留下的那一份注销掉
  （§3.4 末段与 `apps/web/src/lib/sw.ts:36`）—— 包内资源就是离线包，那份缓存只剩跨版本陈旧这一桩害处。

---

## 9. 已知限制（原文，不折叠成"详见 DEPLOY"）

### 9.1 前面每一格交下来的二十二条

1. **环境变量表那一格只有文字护栏 —— 已做成机器护栏。** 原来的事实照旧：从 §2 表里整行删掉 `REFRESH_TTL_DAYS`，
   `npm test`、`eslint`、那条 `docs 自检` 的 `node -e` **一个都不红**（`task-35-report.md` §5 M3 / §6-1）。
   现在这件事归 `tools/validate-env-surface.mjs`（在 `npm run verify:deploy` 里）：它钉的是
   `config.ts` 读的环境变量名 ↔ 两份 `.env.example` ↔ §2 那张表的键集三方对齐、标题那句「实测列全，N 键」
   与真实行数一致，以及**每一行的 `config.ts:行号` 引用必须真的指向写着那个键的那一行** ——
   最后这条不是装饰：摘掉 `WEB_ORIGIN` 那一格当场把两份文档里几十处行号冲漂移，而漂移正是此前没人看见的那类错。
   护栏本身由 `apps/server/test/env-surface.test.ts` 的 id 名单吃掉（从工具里摘掉任意一条检查，用例就红）。
2. **`WEB_ORIGIN` 是零消费者的死配置 —— 已摘除。** 原判据不变：`webOrigin` 全仓只出现在
   `apps/server/src/config.ts` 的接口与 `loadConfig` 两处，没有任何运行时代码读它；真正决定回跳 origin 的是
   浏览器地址栏那一段（`apps/web/src/lib/sso.ts` 当场拼 `${location.origin}/auth/callback`），服务端根本不读
   `Host`/`Origin`。后果是运维会相信"改了这个就等于声明了回调 origin"。现在它已从 `ServerConfig`、
   `config.ts` 的读取、两份 `.env.example`、`docs/DEPLOY.md` §2 的表行与 `tools/smoke-docker.mjs` 的 `-e` 参数里
   一并删掉；老部署的 `.env` 里残留这一行会被忽略、不改变任何行为（`config.test.ts` 那条
   「残留的赋值也不许影响任何字段」钉住）。防复活是 `config:every-field-has-a-reader-outside-config`：
   零读者的 `ServerConfig` 字段直接判红，登记在工具里的例外只有两格 —— `dataDir`（在 config.ts 内部参与
   `dbFile` 的构造）与 `accessTtl`（给人读的那份形状，秒数走 `accessTtlSeconds`）。**`accessTtl` 同样没有生产读者**，
   只有用例在断它的形状；要不要连它一起摘掉，留给下一轮决定。
3. **离线冷启动且这台设备从未登录过，仍然只能看到登录屏**（R45-2 的诚实边界）。
   离线恢复依赖"本机存过身份"（`apps/web/src/lib/last-user.ts`），第一次用必须在线登录一次。
   这不是修复未完成，是这套离线模型的能力上界——请照实告诉用户。
4. **`PORT` 设错会静默回落 4310，一句警告都不打 —— 已修。** 原判据照旧：`PORT=431O`（字母 O）、`PORT=0`、
   `PORT=70000` 都得到 4310；现场是"我明明设了 8080 怎么还在 4310"，而 nginx 按你写的端口反代就 502。
   它是那一族键里唯一一个"设了不生效也不说"的（键数以 §2 那张表的行数为准，这里不写死数字），与 `NODE_ENV`/`RL_*`/`ACCESS_TTL` 全都"大声拒绝"的口径不一致。
   现在 `portOf()`（`config.ts:295`）在回落的同时打一句中文警告（点名原值与落点），
   并把形状改用与 `REFRESH_TTL_DAYS` 同一条"先按十进制数字串收"的规则 —— 改之前 `Number('0x10')` = 16
   会**真的去监听 16 端口**，那是同一格里另一个没人说的故事（用例 `config.test.ts` 两条都钉住了）。
   仍然是回落而不是拒绝：dev 里端口写错不该让进程起不来，而 `NODE_ENV`/`ACCESS_TTL` 的错值会换来一个不安全的运行时。
5. **两跳反代的配置出口：2026-10-05 补上了，但真机那条链路仍未验。** 原先 `app.set('trust proxy', 1)` 是硬编码
   （`apps/server/src/app.ts:31`），前面再加一层 CDN 就让全站共用一个限流桶（`express-rate-limit` 的默认 keyGenerator
   就是 `req.ip`），爆炸半径是整个防爆破窗口，而运维没有任何出口 —— 只能改源码。现在是 `TRUST_PROXY_HOPS`
   （缺省 1 = 那份拓扑；0 = 一个代理都不信；只收十进制非负整数串且 ≤ 16）。"与认证限流一起重测"也从一句提醒
   变成用例：`apps/server/test/trust-proxy.test.ts` 断 0/1/2 三种跳数下桶落在哪个 IP（同样 4 发给出不同序列）。
   **仍然没验的是真拓扑**：本机没有 CDN 也没有第二跳，所以上线那一步（两台不同出口的设备各连打 7 次确认互不影响）
   还是要人在服务器上跑，见 `docs/DEPLOY.md` §4 与 §11。
6. **关闭链路没有强制超时 —— 已修，但要说清修到了哪一步。** 原来的现场：只有 `server.close()` → `janitor.stop()` → `db.close()`
   这条回调链，既没有 `closeIdleConnections()` 也没有"最多等 N 秒就自杀"的定时器，docker 宽限 10 秒后 SIGKILL、
   systemd 默认 90 秒，两者行为不同。现在 `index.ts:60-99` 是：`finishClose()` 一份收尾（`stop()` 仍排在 `db.close()` 之前，
   这条顺序由 `trash.test.ts` 的形状守卫钉着）+ 正常回调与强制超时两条路共用它 + 8 秒那一档 `closeAllConnections()`，
   定时器 `unref()` 过（不让它自己变成"事件循环里没人收的东西"），并且先 `closeIdleConnections()` 摘掉空闲 keep-alive。
   **两条诚实边界**：① 强制超时那一档在本应用**观测不到** —— 每个 handler 自己都有上界（`/api/sso/exchange` 等上游那条有 8s abort，
   SQLite 是同步驱动），实测发 chunked 半截正文或 `Content-Length` 缺正文的连接，`close()` 都当场回来；
   把它做成断言就是给一条触发不到的分支写假保证（与"关掉进程后 `-wal` 边车文件应当消失"那条被撤掉的断言同一类错法，
   见 `tools/smoke-entry.mjs` 里 `idleRunner` 的注释）。变异实测：摘掉那只定时器，`smoke:entry` 仍然全绿 —— 已知，不假装覆盖。
   它防的是**未来**会 pending 到底的 handler，P2 的服务端邮件 SMTP 是第一候选。② `server.closeIdleConnections()` 同样是
   **意图声明而不是被钉住的行为**：摘掉它，空闲连接仍是毫秒级断开（Node 18 起的 `close()` 自己就收 idle keep-alive）。
   `smoke:entry` 第 ④ 格因此断的是"关闭有界"这个契约（SIGINT 之后空闲连接 < 2s 内断且进程退出 0），不是那两句 API 的效果。
7. **session fixation 没有被根除**，防线是登录页那**一次确认点击**：`apps/web/src/lib/sso.ts:135-154` 只发现不消费回跳参数，
   `confirmPendingLogin()` 才真的兑换。`state` 只是一次性 nonce，**不是安全边界**（同文件 `:11-12` 明写"本仓无法证实上游是否回显它"）。
   所以别在验收时嫌那一句确认麻烦就把它去掉。
8. **两台设备会各建一条归档载体。** `lists` 表没有跨设备唯一约束，服务器也不合并（spec §5 / Task 21 的口径）——
   手机与电脑各自首装并各自"归档"过一次，之后会并排存在两条载体清单，不会自动合成一条。
9. **iOS 没有 `apple-touch-icon` —— 已补，真机仍未验。** `tools/make-icons.mjs` 现在出三档：
   192 / 512（manifest，`any maskable`）与 180×180 的 `apple-touch-icon.png`，`index.html` 挂上
   `<link rel="apple-touch-icon" sizes="180x180">`；`pwa.test.ts` 那组"link 挂着、文件真在盘上、尺寸与 sizes 一致、
   底色同源的 #2563eb"三条已扩到它。**仍未验的是**：iOS 真机「添加到主屏幕」实际取到的图标长什么样，
   以及 `maskable` 的各自主启动器安全区裁切（这一格与 §9.3 那 9 条同源，需要真设备）。
10. **Firefox / WebKit 默认不启用，但留了取证入口**：`E2E_FIREFOX=1 npx playwright test --project=firefox` 才挂 Firefox；默认门禁仍只跑 chromium（原因与 2026-11-07 复现见第 14 项）。WebKit 没有入口（本机未装）。
11. **lockfile 混源。** `package-lock.json` 的 `resolved` 实测是 `{"registry.npmjs.org":437,"registry.npmmirror.com":36}`。
    镜像里**没有** `.npmrc`（根 `.dockerignore` 挡住 `.npmrc` 与 `**/.npmrc`，Dockerfile 也不 COPY 它、不设 `--registry`），
    空缓存真下载那一档的实测分布是 `{"registry.npmjs.org":307,"github.com":1}`、npmmirror **0 次**——
    也就是说"本机 npm 对 npmjs 的证书问题"不等于"镜像里的行为"，两件事别混为一谈。但这个结论依赖 `--fresh-cache` 那一档跑完，
    而它本机卡死被杀（见 §4.1 第三条）。**2026-11-07 这一档真跑通了**（空缓存 + 真下载，退出码 0）：
    镜像里确实没有 `.npmrc`，`npm ci` 仍能从 `registry.npmjs.org` 取到 313 个包、镜像源 11+11 个、github 1 个 ——
    「海外/CI 构建时锁里那 36 条 npmmirror 的 resolved 会不会把构建绑死在国内源」的答案是**不会**，两件事不再混为一谈。
12. **nginx 侧已在真 nginx 上跑过（2026-10-05，`nginx:alpine` = nginx 1.31.6）**：`npm run smoke:nginx` 九条断言全过 ——
    `nginx -t` 成功、模板那两个 `server` 块确实被加载（这一条专门防"挂载静默失败→测了个空配置也通过"那种假绿）、
    经 443 反代读到应用 health 与 SPA 外壳、80 那格 `301 https://`、ACME 挑战路径**不**被 301（实测 404）、
    9MB 被代理挡成 `413 + text/html` 而 0.7MB 到得了应用拿到 `application/json`。
    **仍未验**的是这台机器给不出的部分：真域名上的 `certbot --nginx` 改写与两个月后的续期、`systemctl reload nginx`、
    服务器上宿主目录的属主与权限、`listen [::]:80` 那行的 IPv6 现场。原文见 `docs/DEPLOY.md` §11-⑧。
13. **前端构建期变量整条链路：2026-11-07 已在真镜像上验通**。原判据保留：`VITE_SSO_BASE` / `VITE_SSO_CLIENT_ID` 会烤进 `dist` 是本机实测（正反两组构建），
    `deploy/Dockerfile` 的 build 阶段也已加上两个 `ARG` + 非空守卫（缺任一个**构建当场失败**，这是 Task 35 那个 P0 的修法），
    `deploy/Dockerfile` 的 build 阶段也已加上两个 `ARG` + 非空守卫（缺任一个**构建当场失败**，这是 Task 35 那个 P0 的修法）。
    **本轮实跑**：用 `VITE_SSO_BASE=http://127.0.0.1:4598` / `VITE_SSO_CLIENT_ID=tupor-dev` 构镜像，容器运行期给
    `SSO_BASE_URL=http://host.docker.internal:4598`；本机 mock 认证中心 + 真 Chromium 走完
    `/login → SSO /authorize → /auth/callback → 确认 → /today`，`/api/me` 回来 `img-alice`、两枚 cookie 都在、
    授权码只兑换 1 次。**两点边界照实写**：① 容器用 `NODE_ENV=development` 跑（生产 `Secure` cookie 在
    `http://127.0.0.1` 上会被浏览器丢掉，这正是 §3 那条"http 下最贵的静默失败"；生产必须 HTTPS）；
    ② mock 认证中心是本机一次性脚本，不是线上 WildAccount。`docs/DEPLOY.md` §11-⑨ 末尾那句
    "因为 ARG 还没加"是 ARG 加上之前写的，已过期；§1.0 才是当前事实。
14. **e2e 只跑 Chromium 不是"忘了配"，是实测过一轮之后的选择。** 2026-10-05 装了 Firefox（`npx playwright install firefox`）
    把同一份生产 dist 整条跑了一遍：**29 passed / 3 failed / 1 skipped（2.0m）**；2026-11-07 用新入口
    `E2E_FIREFOX=1 npm -w @tupor/web run test:e2e -- --project=firefox` 复跑：**32 passed / 3 failed / 1 skipped（3.7m）**，
    三格红仍是同一族离线导航（见下），没有新增失败面。三格红的都是**离线导航**这一族
    （`page.reload()` 与 `page.goto()` 都抛 `NS_ERROR_OFFLINE`），而**根因在测试基座不在应用** —— 四支探针拆开的：
    不装 `context.route` 也不登录时，离线 `reload` 能成、页内 `fetch('/today')` 从缓存出 200；只装 `context.route`
    （mock 认证中心就是靠它挂的）而不登录，两者立刻变成 `NetworkError` / `NS_ERROR_OFFLINE` —— 也就是
    **Firefox 下 Playwright 的 route 拦截会把 SW 挤掉**，Chromium 不会。剩下那一格 skip 是中文输入法组合态：
    它靠 CDP 的 `Input.dispatchKeyEvent` 造事件，而 `newCDPSession` 只有 Chromium 有（这一格现在写成显式 skip，
    不再莫名红）。另有一格"取证通道"原先断的是 `log.console.length > 0`，那其实是 Chromium 的附带行为
    （未捕获异常在 Firefox 只走 `pageerror`）—— 改成页面自己 `console.warn` 一句点名，两边都成立。
    **仍未验**：真机 Firefox / Safari 下的离线刷新（本机的离线是模拟的）、以及 Android 上的 Firefox。**2026-11-07 复量**：同一结论仍在（`context.route` 与 SW 互斥），所以只把 Firefox 挂成 `E2E_FIREFOX=1` 的取证入口，不挂默认门禁；`mobile.spec.ts` 不进 Firefox（它量的是 390×844 + coarse 的观测面）。

15. **`@tupor/android` 那枚 `apk` 脚本在这台 Windows 上跑不动 —— 已收（2026-10-11，`#27`）**。原来的事实照旧：那枚脚本原先写的是 `cd android && ./gradlew -Dorg.gradle.java.home="$TUPOR_JDK_HOME" assembleDebug --console=plain`，而 npm 在 Windows 上是拿 cmd 执行脚本的 —— `./gradlew` 不是 cmd 认得出的可执行名（要 `gradlew.bat`）、`$TUPOR_JDK_HOME` 也不会展开。它在 Linux/macOS 上一直是对的，在这里一直跑不动，而**没有任何一条门禁因此红过**：没人真跑它，`readme:no-ghost-commands` 只验"脚本名存在"、不验"这条脚本在本机跑得动"。
     **2026-11-07 补一条本机实测**：Android Studio 自带的 `jbr` 已经是 **Java 25**（class file 69），
   而 Gradle 8 跑不起来（`Unsupported class file major version 69`）；`TUPOR_JDK_HOME` 要指向 **JDK 21**
   （本机 `C:\Users\Wildcreator\.jdks\jbr-21.0.11`）。同一天还修了 `tools/native-stack.mjs` 的参数白名单：
   旧正则不允许反斜杠与 `~`，Windows 的 8.3 短路径 `C:\PROGRA~1\...` 会被判成"不被接受的字符"，
   三把设备冒烟一起起不来；现在放行反斜杠与 `~`，引号与 `& | < > ^ %` 仍然拒（`android-gradle-invocation.test.ts` ⑧ 钉着）。
   修法不是在文档里教人怎么绕，而是把那一跳搬进 Node：现在 `npm -w @tupor/android run apk`（= `node tools/build-apk.mjs [gradle 任务名]`），
    而"平台 → 可执行名 + 参数"只住在 `gradleInvocation()`（`tools/native-stack.mjs:103`）一枚函数里 —— 设备冒烟那台构建机与这条脚本从此同一份口径，
    由 `apps/server/test/android-gradle-invocation.test.ts` 的 ⑤⑥ 钉成"一处定义、两处调用，出现第三处 JVM 参数口径就红"。
    实跑（2026-10-11，本机 cmd 那条路径）：`BUILD SUCCESSFUL in 6s` + 155 个任务、退出码 0、`OK  apk = ……（9069325 字节）`；
    把 `TUPOR_JDK_HOME` 与 `JAVA_HOME` 都去掉那一发：退出码 1 + 三行下一步（不是静默跳过）。
    **两条比这一格本身更值钱的教训**：
    ① 这条命令**现在能原样写进文档**了 —— §9.1 第 19 项记过"一写出来就被 `no-ghost-commands` 判幽灵、只能改写成含糊说法"，那半截已随批5 的按包解析修掉，本条就是它的正向对照。
    ② 那七条新用例当时**全绿**，而 `tools/build-apk.mjs` 里有一个真语法错（我少写一个 `]`）—— 因为那些用例是 `readFileSync` 把工具当**文本**读，压根不进解析器。
    看得见那类错的是 `npm run lint`（原文 `35:38  error  Parsing error: ',' expected`，退出码 1；把那个 `]` 加回去就 0 —— 实测过这一对）。
    纪律：**"读源码断字符串"那种护栏旁边必须另有一条真解析/真执行那份源码的路径**；本仓不是没这条纪律，是我这次自己没照做（我先跑的是 vitest，不是 lint）。
16. **`tools:every-tool-documented` —— 已做成机器护栏（2026-10-11）**。原来的事实照旧：批4 收尾时 `tools/README.md` 静默漏了
    `smoke-widget` 与 `deeplink-link` 两行，而那时 `node tools/audit-readme-commands.mjs` 仍然 6/6 通过 —— 它只校"README 提到的都存在"，
    不校"盘上每个工具都被登记"（补记录是提交 `ed00f30`，它的消息自己就写着"这两处都没有护栏会红"）。
    **现在有机器兜着了**：那条判据拆成两半住进 `tools/audit-readme-commands.mjs` —— A 半「盘上每枚 `tools/*.mjs` 都要被那份索引点名」
    （漏一整份就红），B 半「只在别人那一行里被顺带提到、自己没有一行的，必须等于工具里登记过的 `ROWLESS` 那四枚」
    （照 `validate-env-surface.mjs` 的 `EXEMPT_FIELDS` 那套写法：豁免要看得见、可审，不是空白放行条）。
    id 已并进 `apps/server/test/readme-claims.test.ts:24-31` 的 `EXPECTED_IDS` —— 那条用例钉的是**集合**，所以"加了规则不登记"与"把规则摘掉"两边都红；
    实跑读数因此从 `6/6` 变成 `7/7`。**枚数现取，别照抄这句**：读数是 `node tools/audit-readme-commands.mjs` 的 `tools:every-tool-documented` 那行自己报的，本轮写到第八把工具时它是「tools/ 下 25 枚 .mjs 全被点名；没有自己那一行的 4 枚都已登记」。
    批5 正在再加两枚（`smoke-android.mjs` 与 `tools/android-grids.mjs`）—— 从那一条起，忘了登记会当场红，不再靠人查。
17. **小组件那侧那两串"三处复用"—— 已钉进 `npm test`（2026-10-11）**。原来它们只在一趟真机跑里才会红。事实：取证日志的 tag 与那一行的形状
    （`apps/android/android/app/src/main/java/top/wildcreator/tupor/TodayWidgetProvider.java:53` 的 `TAG = "TuporWidget"`、同文件 `:172` 起的 `snapshot bytes=… today=N ids=…`）被 `tools/smoke-widget.mjs:91-105` 的解析器逐字段依赖；
    刷新动作那枚 `top.wildcreator.tupor.action.REFRESH_WIDGET` 同时住在清单（`apps/android/android/app/src/main/AndroidManifest.xml:86`）、Java（`apps/android/android/app/src/main/java/top/wildcreator/tupor/TodayWidgetProvider.java:74`）与工具（`tools/smoke-widget.mjs:45`）三处。
    现有那份 `apps/web/test/widget-provider-literals.test.ts` 钉的是**快照文件名、`TASK_PREFIX`、目录来源、注册三件、不许重算"今天"**（都有效，且每格带阳性对照），
    但**没有钉这两串**。后果：改 Java 的日志措辞或改那枚 action，`npm test` 一片绿，只有 `npm run smoke:widget` 在设备上红 —— 而设备跑不是每次合并都跑。
    **现在有了**：`apps/web/test/widget-provider-literals.test.ts` 多两格（共 9 条，全绿）。日志那一格断的是**枚数指纹**而不是"含不含"——
    控制器实测过"包含"判据的空转：把成功型那条里的 `today=` 改名成 `count=`，因为空快照那条也写着 `today=`，只断包含照样绿，而设备上 `parseWidgetLine` 读不到行。
    五发变异各有且仅有一条具名红：W1 改 `TAG`、W2 改日志字段名、W3 改 Java 那枚 `REFRESH_ACTION`、W4 改工具那枚、W5 改清单里的过滤器；三份被动的文件事后 `cmp` 字节级一致。
18. **`npm run smoke:device-session` 有一格偶红，第三个根因未收。** 已排除的两条：① 深链里那枚编号必须是这台设备发出去过的（R-P3-W 之后工具改成现取，红过两格的那次已修）；
    ② 屏幕锁/息屏（`tools/webview-cdp.mjs` 的 `WebView.wake()` 已在两条启动路径里先醒屏，`svc power stayon` 也加了）。
    剩下的实测证据是**同一趟里 token / 会话 / IndexedDB 三项读数全好，而 `document.body.innerText` 是空串** —— 也就是"数据都在、页面没绘制"，不是逻辑错。
    频次：本机三连跑里出现 1 次；**2026-10-11 批5 的编排器又撞上一次**（同一份取证：`{token:len:291,me:200,idb.rows:1,idb.has:true,text:""}`，
    另有两次是纯环境抖动 —— `adb` 守护进程 `cannot connect to daemon at tcp:5037` 让 `smoke:deeplink` 根本没跑成判据）。
    **这一格没有洗成绿**：工具不加自动重试，红就报红；编排器也不重跑它（`smoke-android` 只收集那把工具自己的退出码与原话）。
    **部分已做**：批5 那台编排工具在**自己的** `upgrade-first-frame` 那一格里加了 `document.visibilityState` 与"轮询到真的画出内容为止"，
    实测那一次读到的是 `visible` ⇒ 说明"不可见导致不绘制"这一族是可以被判据区分出来的；
    **已做（2026-10-11，`#28`）**：取证那段从工具里抽成 `tools/device-session-diag.mjs`（`diagSource` 交源码、`classifyDiag` 是分名的纯函数），
    现在那一格红的时候除了屏幕原文，还会打出 `textContent`、`#app` 元素数、`readyState`、`visibilityState` 四枚，并**自己说一句病名** ——
    「DOM 有内容而页面没绘制」与「应用根本没挂载」与「渲染成了别的东西」从此是三句话，不用再靠人猜（这正是此前那一次红分不出来的地方）。
    **2026-11-07 复现（重启模拟器之后）**：同一格再次红在「DOM 有内容而页面没绘制」那一支 ——
    取证 `{path:"/list/…", token:"len:291", me:"200", rows:1, has:true, text:"", nodes:0, ready:"complete", vis:"visible"}`，
    自报病名「DOM 有内容而页面没绘制：textContent 有 1 字、innerText 空、visibilityState=visible、readyState=complete」。
    这与本轮修的工具顺序/路径问题无关，是模拟器渲染/可见性的第三类现场。**处置**：`smoke:device-session` 在
    第一次 40 轮等待仍看不到内容时，用一次 `screencap` 强制合成器出一帧、再等 40 轮；判据一字未改。
    **2026-11-07 随后整跑 `smoke:android` 拿到 11/11、退出码 0**（apk-install / secure-store / deeplink /
    device-session / alarms / widget / offline-write / share-send / upgrade-first-frame / timezone-on-device /
    no-vendor-kit 全 PASS）。仍欠的是跨零点日界、会注册 SW 的旧 apk 反例、用户真点登录那枚编号三格（§9.1-20/21）。
    **但第三个根因本轮没有复现**：这台 `emulator-5554` 上 `npm run smoke:device-session` 整条跑过，七格全绿、退出码 0（含那格 force-stop 冷启自动登录）
    ⇒ 本条**不许写成"已查清"**，写的是"下一次红会自己报病名"；本刀的牙在 `apps/server/test/device-session-diag.test.ts` 那 12 格里 ——
    其中两发是拿 stub 全局把那段浏览器代码**真编译真跑**（`ses  sions` 必须压成 `ses sions`；塌掉的写法得到 `te ion`），
    因为这段源码本轮之前一直**只在设备上被执行过**，而它里面确实有一个活了一轮的错：模板字面量里写 `/\s+/g` 会塌成 `/s+/g`，那句删的是证据里的字母 s，不是空白。
19. **`readme:no-ghost-commands` 看不见 `apps/*` 里的脚本名 —— 已修（2026-10-11），而且顺手收紧了。** 事实：`tools/audit-readme-commands.mjs:28-32` 的 `known` 只读根 + `apps/web` + `apps/server` + `packages/core` 四份 `package.json`，而根 `package.json:workspaces` 是 `["packages/*","apps/*"]` ⇒ `@tupor/android` 那三枚（`build:web` / `sync` / `apk`）全不在册。
    后果不是漏报而是**反过来咬文档**：本条第 15 项原本想写"把这条命令复制过去会红"，一写出来护栏就判那条 apk 命令是幽灵命令；只能改写成"那枚 `apk` 脚本"这种读起来含糊的说法（README §4 里 `smoke:device-session` 那一行现在就是这么绕的）。
    **现在的形状**：`known` 由 `packages/*` 与 `apps/*` 全部 workspace 的脚本名并上根那份构成（放宽那一半）；
    而带 `-w <包名>` 的那一条改成**按包解析**（收紧那一半）：包名不在册就报"这个包不在 workspaces 里"，包在册而脚本不在那个包里就报"里没有这条脚本" ——
    这种"张冠李戴"以前根本抓不到 —— 旧的 `known` 是四份文件的并集，把根那枚 `smoke:widget` 说成是 `@tupor/web` 的也会照样绿。
    四枚探针都现跑过（前两条是临时插进 §4 标题下面一行、跑完 `cmp` 回字节级一致）：
    把根那枚 `smoke:widget` 说成是 `@tupor/web` 的 —— 这种组合不存在 ⇒ 红；`@tupor/nosuch` 那个包不存在 ⇒ 红；
    而 `@tupor/android` 那枚 `apk` 与裸 `npm run smoke:widget` 两条真实命令 ⇒ 不再被误判（放宽的那半生效）。
20. **本期两条裁决的设备那半：一半已收、一半仍欠**。R-P3-Z（时区）—— **已收**（2026-10-11，批5 `smoke:android` 的 `timezone-on-device` 那一格）：
    设置页那句「不被认可是时区名」在真机上确实出现，改成 `America/New_York` 保存之后 `files/widget-snapshot.json` 里的 `timezone` 跟着变成那一枚
    （小组件是**另一个进程**，读的正是同一份文件 —— 这就是"账号时区赢过设备时区"在真机上的对账）。**日界线那一格仍未收**：跨零点的"今天"归属只有 jsdom 级判据，真机上没等过一次日界。
    **2026-11-07 复跑补记**：本机模拟器的 WebView 现在把设备时区报成合法 IANA 名 `UTC`（此前是 `+00:00`），
    所以「不被认可是时区名」那句**按产品语义不该出现**；`smoke:android` 的 `timezone-on-device` 判据已改成
    "读数合法就不出警告、改成 America/New_York 后快照 timezone 跟着变"，不再把环境变化当成产品回归。
    同一轮还修了 `smoke:widget` 的一个工具顺序坑：它原先在登录后直接改库、再整页导航去点同步，
    而整页重载会触发 `wire()` 的 `reportTimezone()` 把账号时区按设备（GMT）写回 UTC —— 现在改成
    "设置页保存 → 不重载 → 同页点同步"，`smoke:widget` 九格恢复全绿。
    R-P3-Z2（apk 里不注册 SW 并注销旧的那一份）—— 升级安装那趟**已做成常设格**（同一台工具的 `upgrade-first-frame`：盘上 apk `install -r -d` 两次 ⇒ 第二趟就是升级安装，
    冷启一次之后 `getRegistrations()=0` 且首屏有内容，还顺手记 `document.visibilityState`）；
    **仍欠的是反例那一枚**："装一份**会**注册 SW 的旧 apk 再升上来"目前需要临时改产品代码才造得出来，所以那半截没有常设判据。

21. **`share-send` 那一格在交付过程中红过三次，三种根因完全不同 —— 留这一条是因为前两种都是我自己造出来的**。
    ① **注入侧的键拼错**：`Intent.EXTRA_TEXT` 的真实值是 `android.intent.extra.**TEXT**`（全大写），而工具与我的手工探针写的都是小写
    `android.intent.extra.text`。症状极具欺骗性：`am` 报 `(has extras)`、`getExtras().size()` 回 1、`keySet()` 打出来看着完全一样，
    而四种读法（`Intent.getStringExtra` / `Bundle.getString` / `getCharSequenceExtra` / `getExtras().get`）**同时交出 null**。
    我据此判成"Android 的 Bundle 没 unparcel"，给 `ShareActivity` 写了一版假修法（先 `size()` 再读）并**把"设备上已验证"说成了结论** ——
    那句是假的：当时的凭证只有 `size=1` 这枚相邻读数，不是那条判据自己该打出来的原文。应用侧代码从头到尾没错（事后 `cp -p` 字节级还原，`cmp` 与 `git diff` 都空）。
    ② **判据形状错**：那份 outbox 是**过路文件**（应用一开就被 JS 侧 drain 认领划走），把硬判据写在"文件里读不读得到"上既偏离语义又必然撞竞态；
    现在硬判据是**后果**（确认屏里就是那条原文 → 点确认 → 服务器多一行），文件读到才顺便核字段名；并补了 SEND 之后 `force-stop` + 冷启那一脚
    （drain 只有轮末链尾与冷启动两个触发口，而 `.ShareActivity` 只把活着的 MainActivity 拉到前台）。
    ③ **这一种才是真产品缺陷**：`ShareTargetView` 把成功回执 `data-test="share-done"` 画在 `v-else`（预告那一块）**里面**，
    而"建成"这一步本身会把条目从 `pendingShares` 划走 ⇒ 那块连句子一起卸载，用户点完确认只看到「没有收到要分享的内容」。
    它在 jsdom 里同形复现（此前这一屏的用例走的全是 query 那一支，`hasQuery` 让 `hasContent` 恒真，所以没有任何一条踩过 outbox 这一支），两句结果搬出预告块之后才有回执。
    **收进来的教训**：负向断言与"阳性对照"都要先问"一个错误的实现能不能通过它"（本轮三次栽在同一形状上：数到注释里的 assert、`toContain` 命中定义、枚数不数次数）；
    而**声称"验证过"之前，凭证必须是那条判据自己打出的原文**。

22. **e2e 那台一次性服务器的端口：原先两条车道写死同一个 4411，同时跑第二台必 `EADDRINUSE` —— 已收（2026-10-11，`#22`）**。
    原来的事实：`playwright.config.ts` 里 `E2E_PORT = 4411` 是一个字面量，而 `listen` 发生在 runner 自己的进程里（没有 `webServer`，那台栈是 globalSetup 起的），
    所以两条车道同时跑整条 e2e 时第二台直接撞死 —— 本轮之前的处置是**串行**，代价是并发提效用不了。
    为什么这里能换、设备那几把不能换（两条口径相反且都必须）：这枚端口**没有烤进任何产物** —— 认证中心的 url 是运行时经 `E2E_SSO_MINT_URL` 交给用例的，服务器监听口也是运行时 `PORT` 给的；
    而 `smoke:device-session` / `smoke:widget` 那两把的端口是**构建期烤进 apk** 的 `VITE_API_BASE`，换个数就和盘上那份产物不是同一个地址，所以它们**不许**向系统要空闲端口。
    真正的硬约束是另一件事：**Playwright 先求值 config 再跑 globalSetup**，端口必须在 config 里定下来（那文件顶部第 ③ 条记着）。所以修法是"在 config 求值时取数"而不是"跑起来之后再要空闲口"：
    `E2E_APP_PORT` 给了就用、没给才 4411、非法值**当场抛** —— 不悄悄回落缺省，因为拿一个不在界面上的数跑完整条 e2e，交出去的证据全是错的。
    实跑（本机）：两条 e2e **同时**跑，A 用缺省 4411、B 用 `E2E_APP_PORT=4422` ⇒ 两趟各 `49 passed`、退出码都是 0，两座一次性 `DATA_DIR` 各自独立、各自收掉。
    用例两份（都是真执行，不是读源码断字符串）：`apps/web/test/e2e-port.test.ts` 5 条 —— 用 `tsx` 起子进程真 import 那份 config，读它**求值出来的** `E2E_PORT` / `use.baseURL` / 交回 env 的那枚，`abc` 与 70000 各要非 0；
    `apps/server/test/e2e-port-takeover.test.ts` 4 条 —— 把那台栈真起一次，撞在我自己占的端口上，读**抛出来的那句**（必须同时有端口号与 `E2E_APP_PORT=` 这条换法，且不许再叫读者去改文件），
    并复证失败路径与 teardown 都没在 scratch 里留下一次性目录。六发变异各具名红：MA 无视 env ⇒ ①③④；MB 非法值悄悄回落 ⇒ ④；MC 交回 env 的数写错 ⇒ ③；MD 那句换法退回"改 playwright.config.ts" ⇒ server ①；ME 栈永远用缺省口 ⇒ server ①–④；MF 失败路径不删一次性目录 ⇒ server ②③④。
    **顺手抓到一条空指针**：§7 文件地图那句"`E2E_PORT = 4411` 仍写死，见 §9.1 那一条欠账"指向的条目**从来不存在**（§9.1 当时 21 条里没有它，它只活在计划的批5 待办里）
    —— 正是本仓记过的那类"引用不指到具体编号就不落地"的账；本轮起它指到第 22 项，第 22 项也就此把这条账接住。
    **2026-11-07 已收**：两条车道的 `outputDir` 现在按 `E2E_APP_PORT` 分成 `…/port-4411` 与 `…/port-4422`，两边 trace/截图互不覆盖；判据是 `apps/web/test/e2e-output-dir.test.ts` **真起两个 Playwright 进程并行**各跑一格（`trace: on`），读 `testInfo.outputDir` 与盘上的 `trace.zip`，具名变异把 outputDir 改回静态目录时当场红。
### 9.2 docker 那 16 条：2026-10-05 起了引擎，逐条实测（原文来自 `task-33-report.md` §6）

这一节原来写着"一条都没跑"。现在除了第 16 格（用户没点它，见末段）全部有实跑结果；而且**引擎一上就照出三个静态护栏与单测都看不见的洞**（本节末）——
那正是"静态护栏只能证明文本之间的关系"这句话的实物版。镜像：`tupor:0.1.0`（839MB，本机保留着，要删就 `docker rmi tupor:0.1.0`）。

| # | 那一格 | 实测结果 |
| --- | --- | --- |
| 1 | `docker build` 是否成功 | ✔ 三个阶段退出码 0。不带 `--build-arg` 那条脚本按设计红（守卫 `exit 1` + 打印正确命令）。带参数**第一次**红在 `[build 6/6] RUN npm run build` —— 是真缺陷（洞 A），修好后复跑 `✓ 151 modules transformed` / `✓ built in 2.42s` |
| 2 | 上下文大小与 `.dockerignore` 的真实语义 | ✔ 上下文 `transferring context: 39.01kB`。另用一次性 alpine 探针把整个上下文 `COPY` 进去 `find`：`node_modules` / `dist` / `*.tsbuildinfo` / `.env` / `.npmrc` / `.git` / `data` **零命中**，而 `deploy/.env.example` 那条例外**真被放行**（我临时造的 `deploy/.env` 没进去）。模式现在是 34 条 |
| 3 | 两次 `apt-get` 在 `node:22-slim` 上装得上吗 | ✔ `deps` 阶段 `python3 make g++`、`runtime` 阶段再加 `curl`，都装上了（镜像能起、HEALTHCHECK 用得到 curl 即为证） |
| 4 | `npm ci` 在 node 22 / npm 10 下与本机 npm 11 行为是否一致 | ✔ 容器内实测 `v22.23.3` + `10.9.9`；全量与 `--omit=dev` 两次都完成，进程起得来、health 绿。此前"没覆盖"的这一格现在覆盖到了：**没跑出差异** |
| 5 | `better-sqlite3@12.11.1` 命中预编译还是走源码编译 | ✔ **预编译**：`node_modules/better-sqlite3/build/Release/` 里只有 `better_sqlite3.node`，没有 node-gyp 的中间物；容器内 `node --conditions=production` 里开库读 `pragma user_version` 正常。本机那条 `--ignore-scripts` 的差异在镜像里不存在（install 脚本正常执行） |
| 6 | `build` 阶段 `npm run build` 在容器内是否过 | ✔ 修掉洞 A 之后过（Linux 路径与权限都没问题）。它同时也是 `typecheck` 第 5 腿（`sw.js` 的 checkJs）第一次在**非本机**的 node 上跑通 |
| 7 | 容器能否启动：`--conditions=production` 真让 `@tupor/core` 落到 `dist` 吗 | ✔ 起来即证。实物：`ls /app` = `apps  data  node_modules  package.json  package-lock.json  packages`，而 `/app/packages/core/src` **不在镜像里** |
| 8 | `HEALTHCHECK` 真能转 `healthy` 吗 | ✔ 约 15 秒转 `healthy`（`--start-period=10s` 够：首启建库 + 跑迁移都在里面完成）。`curl` 在 22-slim 可用 |
| 9 | 容器里的 `GET /api/health` 与安全头 | ✔ 容器内与宿主机两条路都读到 `{"ok":true,"db":"up","user_version":3}`；四枚齐：`content-security-policy`（全文）、`x-content-type-options: nosniff`、`referrer-policy: same-origin`、`x-frame-options: DENY` |
| 10 | `/` 真托管 SPA 外壳吗 | ✔ `<div id="app">` 命中（工具取 `head -c 4000`；本机那个 780 字节偏移不适用于镜像产物，这一格读的是镜像里的产物） |
| 11 | 未知 `/api/*` 的 404 契约与未带会话的 `pull` | ✔ `HTTP 404` + `{"error":{"code":"SERVER","message":"接口不存在"}}` —— 与 R24-2 一致（code 必须是 `SERVER`：写成 `INVALID_ROW` 会让客户端置一面不会自己消失的墙）；`GET /api/sync/pull` 未带会话 ✔ 401 |
| 12 | 数据目录可写与**容器重建不丢** | ✔ 比原计划做得更实：在 bind mount 上写标记 → `docker rm` 掉容器 → 重新 `up -d`，标记文件与 `tupor.sqlite`（`user_version=3`）都还在。工具自己那一格还顺手暴露了洞 C |
| 13 | `docker compose up -d` 这条路径 | ✔ 起来了，`restart=unless-stopped`、healthcheck 继承镜像那一份（`docker inspect` 里 probe 就是 Dockerfile 那条 curl）都实测到。**两条新事实**：① `env_file: ./.env` 相对 compose 文件所在目录解析（`.env` 得放 `deploy/` 下）；② 多文件 `-f` 对 `ports` 是**追加不是替换** —— 我第一次想用第二个文件换宿主端口，compose 仍去 bind 原文件的 `127.0.0.1:4310` 并当场 `ports are not available`（本机 4310 被一个非 Tupor 进程占着，我没动它）。要换必须 `ports: !override` |
| 14 | `docker stop` 的 SIGTERM 优雅关闭 | ✔ `docker stop -t 30`：日志「收到 SIGTERM，正在关闭服务…」+「服务已关闭（在途请求已跑完）」，`.State.ExitCode=0`（PID 1 上 janitor 与 `db.close()` 链干净；`smoke-entry` 那格只证过本机 SIGINT，这一格补的是容器里 SIGTERM） |
| 15 | 镜像以 **root** 运行的副作用 | ◐ 容器内 `id` = `uid=0(root)`，bind mount 侧 `/app/data` 呈现 `root:root 777` —— **这只证到 Windows 宿主（Docker Desktop / WSL2 的权限翻译）**。Linux 服务器上 `mode: 0o700` 建目录与宿主属主的配合**仍未验**，别把这条当验过了 |
| 16 | `validate-docker-npmci.mjs --fresh-cache` 的完整输出 | ✗ **仍未跑**。用户这一轮只点了"起 Docker Desktop 补 16 格"，这一格需要的是稳定外网（且 task-33 那次 npm 卡死 15 分钟被杀的根因还没查）。默认档（不联网）仍然退出码 0 |

#### 引擎起来才看见的三个洞（都已修，且各有一条会红的护栏）

- **洞 A：`.dockerignore` 里 `*.tsbuildinfo` 只挡根那一级。** Docker 的 patternmatcher 里不带 `**/` 的模式**不匹配嵌套路径**，
  于是宿主上 `packages/core/tsconfig.tsbuildinfo` 那份陈旧的增量编译状态被 `COPY . .` 带进镜像，`tsc -b` 认定输出已是最新、
  **根本不产出 `packages/core/dist`**，容器里的 `vite build` 当场报
  `Rollup failed to resolve import "@tupor/core/sync/engine" from "/app/apps/web/src/lib/wire.ts"` —— 本机全绿、镜像红。
  修法：`**/*.tsbuildinfo`（并给 `*.mutbak` 也配上同样的双胞胎，否则嵌套的变异备份会跟着源码进镜像）。
  护栏：`dockerignore:nested-build-state-excluded` —— 撤掉那行双胞胎它就红（实测红过，且断的是**嵌套位置**）。
- **洞 B：`tools/smoke-docker.mjs` 自己构建时不带那两个必需的 `--build-arg`。** 它撞在 Dockerfile 那道闸门上，
  红的形状看起来像"镜像坏了"，而坏的其实是工具。修法：build 调用补两个参数（默认值是明摆着的冒烟占位，
  可用 `SMOKE_VITE_SSO_BASE` / `SMOKE_VITE_SSO_CLIENT_ID` 覆盖）。护栏：`smoke-docker:passes-required-vite-sso-args`。
- **洞 C：数据目录那格用 `touch /app/data/.smoke-write && ls /app/data` 找探针。** `ls` 默认不列 `.` 开头的文件，
  探针文件写得进去却看不见，于是假红「数据卷不可写」—— 而它当场打印出来的 `tupor.sqlite` 三行其实是数据库已经建好的证据。
  修法：探针文件名不带点，并改成"写进去再 `cat` 读回内容"，判据落在内容上而不是列表上。

这三个洞合起来就是 §9.2 这一节存在的理由：**没有引擎时，`npm run verify:deploy` 那五件工具的 77 行 PASS（2026-10-11 现取：docker 产物 23 + 配置面 13 + nginx 31 + npm ci 2 + README 与 docs 8）与 1787 条用例可以一路绿，而镜像根本构不出来。**

顺带把 `docs/DEPLOY.md` §1.0 那条判据在镜像内测了一遍：`docker exec tupor grep -rl https://sso.example.test /app/apps/web/dist/assets/`
命中 `LoginView-*.js` 一枚 —— 注入的值真烤进产物了（兜底字面量同时还在，这正是那条判据为什么说"搜不到 dev 值"不算证据）。

### 9.3 PWA 那 9 条：两条已在 2026-10-05 由本机真 Chromium 收掉，其余仍要真机（`task-32-report.md` §6）

先说被收掉的两条。它们的凭证在 `apps/web/e2e/app.spec.ts:971` 那一组，走的是**真 Cache API**，
不是 `apps/web/test/pwa.test.ts` 那台垫片 —— 所以"缓存里有 ≠ 刷新时真从它那里出"这句话从此有了直接判据：

- **切 Offline 之后刷新真的进今日视图**：用例先自证 `navigator.onLine === false`（这一句不成立，
  后面每一条都可能是在线跑的，整格就成了空话），再断「今日」那一句，然后**在离线路径上**跳
  `/search?q=<那条标题>` 仍读得出那一行 —— 数据是从本机 IndexedDB 回来的。（判据为什么落在搜索屏：
  QuickAdd 的 `due_at` 是**机器时区那一天的末尾**，账号时区说"今天"可能还是昨天，那条任务合理地不属于
  今日那一屏 —— 这一格最初就红在这里，红的是判据选错了地方，不是外壳坏了。）
- **`skipWaiting()` + `clients.claim()` 的实际接管时序**：就是那句 `navigator.serviceWorker.controller !== null`。
  回到在线之后还能继续同步（`waitSynced`），否则"离线可用"只是把坏消息藏起来。

> **这一格落地时当场红，红出来的是产品缺陷**：SW 对 `/assets/` 是 stale-while-revalidate，一个懒加载路由块
> **只有在线访问过一次**才进得了缓存。于是离线点开一屏从没去过的路由，拿到的不是"降级可用"，而是
> `Unable to preload CSS for /assets/SearchView-xxxx.css` → 动态 import reject → 界面停在"正在载入…"。
> 修法是构建期产出 `dist/precache.json`（`apps/web/precache-plugin.ts`），install 时逐格塞进 assets 桶
> （`apps/web/public/sw.js` 的 `precacheAll()`）。三层各看着什么，别笼统说"e2e 覆盖了"：
> ① e2e 那一格 —— 真浏览器里离线跳路由，**而且逐屏都跳**（8 个无参路由 + 一个带参的 `/list/:id` + 先前的 `/search`）。
>    两种变异各有具名红：把 SW 取清单的地址改成一个不存在的名 → 红在 `apps/web/e2e/app.spec.ts:1006`；
>    从 `dist/precache.json` 里删掉 `CalendarView`/`StatsView` 那四条（29→25）→ 红在 `apps/web/e2e/app.spec.ts:1013`
>    那句「离线进 /calendar 那一屏」。**后一种正是审查复现出来的洞**：那一格原先只跳 `/search`，
>    删掉别屏的块整条 e2e 仍 33 全绿 —— 覆盖面 1/10，而文档写成了"这件事被三层守着"。
> ② `apps/web/test/precache-manifest.test.ts` 那 4 条 —— 清单的**筛法**：JS 块必须在、`.map` 与外壳那几枚不许在、
>    空 bundle 也发一份空数组。变异两种各红点名：按 `item.type === 'asset'` 筛（JS 其实是 `chunk`）→ 2 红；
>    正则带上 `map` → 1 红。
> ③ `apps/web/test/pwa.test.ts` 的 install 那一组（该文件现在 39 格）—— 垫片里**真跑** SW：清单每格进桶 /
>    清单 404 时 install 仍 resolve 且外壳照旧（dev 现场）/ 形状不对整份跳过 / 坏一格只丢那一格 /
>    **不在当轮清单里的旧 hash 被回收**（桶名一直是 `-v1`，不回收就是每次发版在用户磁盘上多留一份全量产物，
>    这条是审查 I4 点出的；配一格"清单 404 时绝不回收"，因为 dev 下桶里躺着的是正当的 runtime 缓存）；
>    外加一条源码护栏钉住「SW 取的地址 == 插件发的文件名」—— 这一对字面量分处两个文件，改一边不改另一边就是静默降级。

仍然没验的七条（这台机器给不出）：

- Chrome 是否真的出现**安装提示**（https 或 localhost + manifest + SW + 合法图标的整链路，要人眼看）。
- **SSO 回调那一跳**在真实网络下的表现：依据是读 `apps/web/src/lib/sso.ts` 里取 `location.search` 那一行
  + 垫片用例里"导航走 network-first"，真机弱网没走过。
- 安装后冷启动未登录 → 看到登录屏（R42-8 说的那句）。
- `purpose: "any maskable"` 在各自主启动器里的实际裁切安全区。
- iOS Safari：`apple-touch-icon` 已挂上（§9 第 9 条），真机「添加到主屏幕」实际取到哪张图仍未验——需要设备。
- 真机弱网 / 离线切换下 `install` 部分失败的现场（"跳过坏一格"现在由垫片 + 变异证明，真机现场仍无）。
- Task 32 那一步要求的"安装图标在真启动器上的观感"（另两项 activated / 离线刷新就是上面被收掉的那两条）。

### 9.4 P2 桌面端：本期没验到的格子（逐条写前置，不折叠）

1. **NSIS 安装包：已产出并 23/23（2026-11-07）**。本机 Windows 仍复现
   `ERR_ELECTRON_BUILDER_CANNOT_EXECUTE`（清理到 44G、改产物名、手动 `/S` 都无效，手动执行中间安装器也挂起），
   所以生产包改在**服务器 Linux + Wine 容器**里构建：
   `docker run --rm -v /opt/tupor/src:/project -v /opt/tupor/out-desktop:/output -w /project electronuserland/builder:wine bash -lc "npm run build:desktop && npm run build && npx electron-builder --win nsis --config apps/desktop/electron-builder.yml --config.directories.output=/output"`。
   产出 `Tupor Setup 0.1.0.exe`（118MB）、`.blockmap`、`latest.yml`；拉回 `out/` 后 `npm run verify:desktop` **23/23**。
   安装包已发布到 `https://tupor.wildcreator.top/releases/`，`latest.yml` 的 `path/sha512/size` 与 exe 逐项对上。
   Windows 本机 `npm run dist:desktop` 仍受"执行未签名中间安装器"策略限制；生产构建以 Linux/Wine 容器为准。
2. **真安装未验，且 2026-11-13 在本机摸到了"安装器根本不动"的现场（未归因，最高优先级）**：
   2026-11-09 在 Linux/Wine 容器里重新构出 `Tupor Setup 0.1.1.exe`（121,622,848 字节，
   sha256 `ed1e2e43af5d3115a4c6641b5bad68b18f30de7cf9d161029f1e011bca732d71`）、`.blockmap`、`latest.yml`，
   `verify:desktop` **23/23**；三件**已上传**到 `https://tupor.wildcreator.top/releases/`（旧 0.1.0 保留，
   `latest.yml` 已备份为 `latest.yml.0.1.0.bak-20261109`）。
   **本机（Windows 11 26300）实测三条**：① `/S` 静默跑：退出码 0，`%LOCALAPPDATA%\Programs\Tupor`
   始终不存在、卸载注册表项不存在、`HKCU\Software\Classes\tupor` 不存在；② 不带 `/S` 跑：窗口标题
   「Tupor 安装」出现，UI 里同时有「正在安装, 请稍后…」与「Tupor 无法关闭。请手动关闭它…」两段文本，
   但 **5 分钟以上不落一个文件、CPU 增量 0.06s、无任何子进程**；③ **同一个 0.1.0 安装包（早于本版所有改动）
   行为完全相同** —— 所以这不是 0.1.1 引入的回归，而是"NSIS 安装器在本机环境里跑不动"。
   已排除的现场：`%LOCALAPPDATA%\Programs` 可写、当前进程非管理员、Smart App Control 关闭
   （`VerifiedAndReputablePolicyState=0`）、Defender 实时保护关闭、安装器要求的那条 WMI 查询
   （`Get-CimInstance Win32_Process` + `Path.StartsWith($INSTDIR)`）528ms 返回"未找到"、包体完整
   （`latest.yml` 的 size/sha512 与上传件逐项一致）。**未做**：在标准 Windows 10/11 上重跑、在
   Wine 里跑安装器（服务器只剩 11G 可用，Wine 镜像解压放不下）。**结论**：安装路径至今在**任何**机器上
   都没有一次成功记录（0.1.0 也一样），这是当前最大的未验风险，必须在标准 Windows 上过一次。
   本机 `npm run dist:desktop` 仍在 NSIS 末步失败（electron-builder 要执行未签名安装器来取卸载器，
   同一条"安装器不动"的现场）——生产构建仍只能走 Linux/Wine 容器。
   **`tupor://` 协议键的注册方式在 2026-11-09 改正了**：`electron-builder` 的 `protocols:` **只被
   macOS / Linux / AppX 读取，NSIS 完全不读**（核实 `app-builder-lib` 的三个消费者之后删掉了原来那一段）。
   Windows 现在写两处：安装时 `apps/desktop/build/installer.nsh` 的 `customInstall` 宏（electron-builder
   按 `buildResources/installer.nsh` 自动收进来），运行期 `main.ts` 的 `setAsDefaultProtocolClient('tupor')`
   兜底。登录**不再依赖**协议键（应用内窗口不经过系统分发），它只负责从外部唤起应用。
   **2026-11-13 另测**：打包态调用 `setAsDefaultProtocolClient('tupor')` 在本机返回 `false` 且不落键
   （`isDefaultProtocolClient` 也是 false），所以"运行期兜底"在本机同样没生效 —— 未归因，
   但安装器那条 `customInstall` 才是主路径。
   **同日的兜底分发：便携包（zip）**。`win.target` 现在同时产 `nsis` 与 `zip`；产物
   `Tupor-0.1.1-win.zip`（148MB，sha256 `cb8a85a3…675881`）已上传到
   `https://tupor.wildcreator.top/download/Tupor-0.1.1-win.zip`，稳定别名
   `https://tupor.wildcreator.top/download/tupor-portable.zip`。**已实测**：解压到任意目录后双击
   `Tupor.exe`，主窗口 `Tupor · 待办` / `origin=app://tupor` 起得来，点登录后应用内窗口打开
   `login.wildcreator.top`，主窗口仍可响应 —— 也就是说"装不上"的机器上这条路是通的。
   **便携包的三条代价**（都写在这里，不许当成安装包）：① **不写注册表**，所以从浏览器点
   `tupor://` 不会唤起它（安装器那一份会写 `HKCU\Software\Classes\tupor`）；② **不进开始菜单/卸载列表**，
   升级就是"再解压一份覆盖"；③ **不参与自动更新** —— `electron-updater` 在 Windows 只认 NSIS 安装的那一份，
   便携版永远停在解压时的版本。
3. **真更新未验**：`releases/` 已上线 0.1.1（`latest.yml` / Setup / `.blockmap` 都能下载，公开 HEAD 200、
   `latest.yml` 的 size/sha512 与上传件逐项一致），但更新器的 `update-available` 还没在"已安装的 0.1.0 客户端"
   上跑过；真下载与 `.blockmap` 差量安装仍要一台装了旧版的 Windows。
   **便携包不参与自动更新**（见第 2 条末尾），所以这一格只对 NSIS 安装出来的那一份有意义。
4. **真发邮件未验**：本仓不引 `nodemailer`（按计划留作可选动态依赖），假 SMTP 只证了"契约 + 成功才写台账 + 重启不重发"；
   真 SMTP 的 STARTTLS/AUTH、退信与速率限制要真凭证。
5. **系统通知本体未验**：冒烟证的是"到点主进程回执一次 IPC、渲染进程收得到"；Windows 通知的弹出/点击/免打扰设置
   要真桌面会话；`Notification.isSupported()` 为假时我们只记日志并回执，不假装弹过。
6. **睡眠一夜后补响未验**：`powerMonitor.on('resume')` 重排 + 已过点立刻补响有算法用例，真机睡一夜没有。
7. **多显示器钳位未验**：`window-state.ts` 的"副屏拔掉后拉回主屏"有假 `screen` 用例，真机拔线没验。
8. **代码签名 / SmartScreen**：无证书，安装包会报"未知发布者"（spec §15 已接受）；装完后的实际提示长相未验。
9. **离线 10 条整链未验**：桌面冒烟覆盖的是"重启后仍是登录态、上一进程建的任务还在"；浏览器 e2e 覆盖离线读写与恢复，
   但"桌面断网改 10 条 → 重启 → 联网 → Web 端全部一致"这条整链没有单列成常设格（要停/起后端进程 + 跨进程对账）。
10. **应用内登录窗口：单测 + 真 Electron 冒烟 + 打包态实跑都过了，仍欠"真安装 + 真账号"一格**。
    2026-11-09 把登录从"系统浏览器 + `tupor://` 协议键"改成主进程自己开 `BrowserWindow`
    （`apps/desktop/src/main/auth-window.ts`）：`webRequest.onHeadersReceived` 看见 302 的 `Location` 就以 `cancel`
    结束那一跳，`will-redirect`/`will-navigate`/`did-fail-load` 是兜底；三层都只认 `tupor://auth#…` + 本机那枚编号。
    `test/auth-window.test.ts` 11 格把成功/编号不对/关窗/超时/重复点击/落盘失败/非 http(s) 跳转都钉住了。
    **三份实跑证据**：① `smoke:desktop` 真 Electron **12/12**（点登录 → 主进程开窗 → 服务器 302 被拦下并取消 →
    关窗 → 461 字节密文 → `/api/me` 200；无 `shell.openExternal`、无第二实例、无系统浏览器）；
    ② **打包态** `out/win-unpacked/Tupor.exe`（asar + `resources/web`，不是 dev dist）实跑：主窗口
    `origin=app://tupor`，点登录后应用内窗口真加载 `https://login.wildcreator.top/authorize.html?client_id=tupor…`，
    主窗口仍可响应（`1+1=2`）；
    ③ 本机用 Wine 容器构出 `Tupor Setup 0.1.1.exe`，`verify:desktop` 23/23；
    ④ **2026-11-13 复验 0.1.1 打包态**（本机 `electron-builder --dir` 现场构，asar + `resources/web`）：
    主窗口 `Tupor · 待办` / `origin=app://tupor`，点登录后应用内窗口加载
    `https://login.wildcreator.top/authorize.html?client_id=tupor&redirect_uri=https%3A%2F%2Ftupor.wildcreator.top%2Fauth%2Fnative%2Fcallback&state=…`，
    主窗口仍可响应（`1+1=2`）—— 与 0.1.0 的旧链路相比，浏览器一次都没被拉起。
    **仍欠**：一台**真安装**的 Windows 上用一个真 WildAccount 账号点一次登录并回到 `/today`。
    本机连安装器都跑不动（见第 2 条的三条实测），所以这一格只能在能跑安装器的机器上做。


---

## 10. P2 / P3 / P4 的进度（2026-11-07：P2 已并入集成分支）

| 期 | 内容 | 状态 |
| --- | --- | --- |
| P1 | server + web + 同步引擎 + SSO 登录 + Docker 上线产物 | **已交付**（本文件 §2、§5、标签 `v0.1.0-p1`，已 push） |
| P2 | Electron：主进程 API 反代 + safeStorage 凭据库 + **应用内登录窗口**（主进程开 `BrowserWindow` 走服务器 `/auth/native/start`+`callback`，拦 `tupor://auth` 回跳；`tupor://` 协议键补齐只作外部唤起兜底）+ 托盘/关窗最小化/窗口记忆/开机自启 + 全局快捷键与快速添加小窗 + 到点通知 + 服务端邮件扫描器 + 关闭链 + 更新器 + NSIS 打包产物与 `verify:desktop` | **功能面已并入 `feat/tupor-p1` 并全绿**：`npm run test:desktop` 13 文件 / 109 条；`npm run smoke:desktop` 12/12 真 Electron 实跑（2026-11-09 重跑，登录那一格是应用内窗口整跳；真安装待验，见 §9.4 第 10 条）；`npm run smoke:mail` 假 SMTP 全绿；`npm run typecheck` / `lint` / `npm test` / `e2e` 全过。**打包已产出**：Linux/Wine 容器构建出 118MB Setup + `.blockmap` + `latest.yml`，`verify:desktop` 23/23，已发布到 `/releases/`；2026-11-09 又构出 **0.1.1**（121,622,848 字节，含应用内登录与 NSIS 协议注册），`verify:desktop` 23/23，**已上传**；**仍欠真机格**：真安装/真更新/真 SMTP/通知外观/睡眠唤醒/多显示器逐条列在 §9.4 |
| P3 | Capacitor apk + **Java** 原生（端上闹钟、小组件、分享接收）+ 自建 VAPID Web Push + 移动断点补齐 | **已开工，未 push**：就在本分支 `feat/tupor-p1`（领先 `origin/main` 的条数**别在文档里写死** —— 现取用 `git rev-list --count origin/main..feat/tupor-p1`；本轮实证过这类散文计数没有任何护栏，写死一次就开始漂）。批1（提醒）与批2（服务端无厂商 Kit 的推送）已并回并合流；批4 落了 apk + Keystore 凭据库 + 深链交接 + 原生模式传输（`VITE_API_BASE` + bearer）+ **端上闹钟（通道 A）与 `/phone-setup` 三条权限卡片**（Task 25a/25b/25c：`lib/alarms.ts` 的差集排程 + 冷启动兜底那一脚 + `stores/data.ts` 轮末链尾那一刀 + 常设设备冒烟 `npm run smoke:alarms` 八格真机全绿），快照与小组件（Task 26 三刀：core 投影 `buildWidgetSnapshot` → 写出侧（先 tmp 再 `rename`，因为组件是**另一个进程**）→ `TodayWidgetProvider.java` 只读不重算；常设工具 `npm run smoke:widget` 九格真机全绿，那把验收格量的是"**从组件那侧读到的条数与逐行 id 与文件里那一份相等**"而不是体积）、系统分享接收（Task 27：`ShareActivity` 只追加写 outbox、不碰网络不算哈希，JS 侧 drain 后**复用 PWA 那一屏与同一份去重函数** —— 去重那三个符号是从 `ShareTargetView.vue` 真提取进 `apps/web/src/lib/share-dedup.ts` 的，两条入口从此同一把钥匙）都已落地。**批4 仍欠的三格照原文留着，不许当成已完成**：① `ShareActivity` 那条 `SEND` intent 的**真机对账没做**（归批5 的 `smoke:android`；JS 侧 drain／幂等／"建成功才划"都有具名用例，原生侧只有源码形状护栏 —— 而**那把护栏本来只按名字拦**，控制器 2026-10-10 用一段不含那些名字的裸 FNV 直接走过去，已补上两枚魔数与 `hashCode(` 三枚指纹，`b0ceba7`）；② `smoke:deeplink` 与 `smoke:widget` 的⑧ 那枚登录编号仍是**工具经同一座桥种下去的**，不是"用户真点一次登录、应用自己发出去的那一枚"；③ `npm run smoke:device-session` 有一格今天 5 跑红 2，已排除"工具手工假编号"与"无头模拟器睡屏不产 layout"两条，**第三条根因未定位**（该格现在红的时候自己打屏幕原文）；批3（移动断点五格：移动 e2e project + 安全区 + 抽屉无障碍四件 + 触摸目标 + 安装提示与系统分享）**已整批落地**（Task 17–21，十二发变异各有牙，其中控制器自己复现 M1/M2b/M2 三发）；**批5 已开两格**：apk 里那份离线缓存（不再注册 + 注销旧的那一份，升级安装已在真机量过）与时区那一格（设备读数不是 IANA 名时**不再白发那一跳**、设置页从只读改成**可选**，形状判断只留一份搬进 `packages/core/src/timezone.ts`，两端共用 —— 本机那台 Android 14 模拟器的 WebView 恰好给 `+00:00`，正是这条的活现场：改完之后那一趟启动的日志里再没有「时区上报失败」那句）。**批5 已落地**：`npm run smoke:android` 是十一格编排器（6 格 spawn 批4 那五把 + `apk-install`，5 格 native 补本机给得出的空白）。**2026-11-07 整跑 11/11、退出码 0**：修掉 widget/deeplink/timezone 三处工具顺序/判据坑，并给 `device-session` 的「DOM 有内容而页面没绘制」加了一脚强制出帧（判据未改）之后，十一格一次全绿；文档与护栏同批收账（README §2/§7/§9.1 十四条→二十二条、DEPLOY §8/§11-⑩⑪、`tools:every-tool-documented` 与 `no-ghost-commands` 按包解析两件护栏、`manifest-transport-guard` 把"一个厂商 Kit 都不接"钉到构建面）。仍然欠的照原文留在 §9.1 第 18/20/21 项（`smoke:device-session` 那一格偶红、跨零点日界没有真机读数、"会注册 SW 的旧 apk 升上来"那枚反例无常设判据）；**第 15 项已收**（2026-10-11：构 apk 那一跳从 shell 搬进 `tools/build-apk.mjs`，本机 cmd 路径真跑出 `BUILD SUCCESSFUL`，见那一项的实跑原文）。**推送口径**：一条厂商 Kit 都不接（HMS/FCM/小米/OPPO/vivo 一概不预埋），厂商通道在服务端是显式 no-op —— 见 `docs/superpowers/specs/2026-10-05-tupor-p3-mobile-design.md` 与计划的 R-P3 系列 |
| P4 | 重复任务、日历视图、番茄钟、统计、导入导出、快捷键补全 | **五批全部落地，本期 P4 收尾**：第一批 = 重复任务 / 快速添加语法糖 / 全局快捷键与键位表 / 数据导出（JSON、Markdown、CSV）；第二批 = **日历视图**与**统计**（侧栏入口 + 快捷键 `6` `7`）；第三批 = **导入**（只认 JSON 那一档，先预告后落库，口径见设计文档 §12）；第四批 = **日历上的拖拽改期**（一个新写路径都没加，落点算完走的还是 `patchTask`，口径见 §13）；第五批 = **番茄钟**（本机专注计时，历史落 `localStorage` 按身份分键，不新加表，口径见 §14）。见 §2.1–§2.5。**设计文档 §1 那张 P4 清单到这里没有未做的项** —— 仍欠的是 §9 那十三条限制与 §4.1 那三格"因环境未验"（要 docker 引擎、要真机、要稳定外网），不是功能没做完 |

各期开工前单独出一份实施计划（spec §11 写明了取舍：四期合一份计划会因前期结论变化而大面积返工）。
**P2/P3 都只需要核对一件事**：`clients.json` 里 `tupor` 的回调前缀能否容纳 `tupor://` 深链
（自助后台接口只收 `http(s)://`，必须手工编辑那个文件）。**原先这里写的第二件事——"华为 AGC 应用是否已建、
`agconnect-services.json` 是否已拿到"——已经作废**：2026-10-05 用户明令推送不接任何厂商 Kit，
所以本期没有任何外部账号前置需要本人去做；`.gitignore` 里那行 `agconnect-services.json` 留着只当护栏。

桌面端**不再重写存储层**：`packages/core` 的 SQLite 适配器就是给 P2 复用的那一份（spec §8.1）。

---

## 11. 进一步阅读

- 设计文档（数据模型、同步协议、API 面、三端形态、测试策略、安全清单、阶段划分、明确不做）：
  `docs/superpowers/specs/2026-09-30-tupor-design.md`
- P2 桌面端切片设计与实施计划（18 任务 / 五批；含 `/auth/native` 与 P3 并流时的口径裁决）：
  `docs/superpowers/specs/2026-10-05-tupor-p2-desktop-design.md` 与 `docs/superpowers/plans/2026-10-05-tupor-p2-desktop.md`
- P1 实施计划（36 个任务，含每个任务的验收与落地时的 R# 裁决）：
  `docs/superpowers/plans/2026-09-30-tupor-p1.md`
- 上线验收清单（域名/证书/WildAccount/服务器/桌面/邮件/Android 的勾选表与失败定位）：`docs/ACCEPTANCE.md`
- 上线手册（§1 那批只有你本人能做的外部动作、27 个环境变量、TLS 与 cookie、跳数与请求体上限、两条部署路径、发布流程、回滚与备份）：
  `docs/DEPLOY.md`
- 常设工具逐件说明（什么时候跑、断的是什么）：`tools/README.md`
- 架构评审与深化记录（四轮 deepening、每轮的判据与下一批待办）：`docs/ARCHITECTURE.md`
- 执行台账（每个任务的报告、顶回与订正、变异自证）：`.superpowers/sdd/2026-09-30-tupor-p1/task-*-report.md`
  ——注意这个目录被 `.gitignore` 挡住，只在工作树里存在，不在 clone 里。

---

## 12. 版本与标签

- `package.json` 的 `version` 是 `0.1.1`（2026-11-09：修正 NSIS 协议注册、补 320 档日历、产出安装包与 APK；
  便携 zip 分发随后补于 0.1.1 同一版本内）。这个值不只是元数据：`deploy/docker-compose.yml` 的 `image: tupor:0.1.1` 与它由
  `tools/validate-docker-artifacts.mjs` 的 `compose:image-tag-matches-root-version` 那条护栏钉在一起，
  想动 `version` 就必须同时动 compose 的 tag。
- **五个 workspace 清单的 `version` 一致**（2026-12-19）：`apps/web`、`apps/server`、`apps/android`、`packages/core` 此前停在 `0.1.0`，
  本轮抬到 `0.1.1`，并由同一条工具里新增的 `package:workspace-versions-match-root` 钉住（子包列表从根 `workspaces` 现取，
  不写死路径；新增一条护栏 ⇒ `EXPECTED_CHECK_COUNT` 25→26、`verify:deploy` 83→84 行）。`apps/android/android/app/build.gradle`
  的 `versionName 0.1.1` / `versionCode 3` 与根对齐。
- 交付标签：`v0.1.0-p1`（P1）与 `v0.1.0-p2`（P2 功能面并入主线）都已 push；`main` 与 `origin/main` 同一提交。
- 合并方式：`feat/tupor-p1`（P1+P3+P4+P2 集成分支）**快进合并**到 `main`，没有改写历史；`feat/tupor-p2` 是它的前身分支，保留在本地。