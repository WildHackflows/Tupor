# Tupor P3 手机端 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按 `docs/superpowers/specs/2026-10-05-tupor-p3-mobile-design.md` 交付手机端一期：提醒的作者面与排期语义、零厂商 Kit 的三通道推送（端上闹钟 + 自建 Web Push + 快照唤醒重排）、移动断点补齐与移动 e2e project、Capacitor Android apk（深链换 token / Keystore 存 token / 小组件 / 分享接收），以及把 apk 验收脚本化的 `smoke:android`。

**Architecture:** Web 与 apk 共用 `apps/web` 这一套 Vue SPA（apk 是跑在 WebView 里、独立 Origin、认证走 Bearer 的本地优先客户端）；`packages/core` 是唯一规则源（提醒的展期、排期、`notification_id` 哈希、今日筛选），Kotlin 侧**只读**快照不重写语义；服务端只多三样：CORS 白名单、Web Push 投递（`push_outbox` 权威台账 + 可插拔 channel）、订阅与设备注册端点。

**Tech Stack:** TypeScript、Vue 3、Vite、vitest（4 project）、Playwright（新增移动 project）、Express + better-sqlite3、`web-push`（`aes128gcm`）、**Capacitor 8.5.2 + AGP 8.13.0 + 构建 JVM 21**（版本号是批4 spike 的落地读数，全文见 R-P3-ZZ2 第五节）、**自有安卓代码是 Java**（Kotlin 只在装进来的插件里）+ `@capacitor/local-notifications` 8.3.1 + `@capacitor/filesystem` 8.1.4 + `androidx.security`。

**本仓的执行纪律（每个任务都适用，比计划正文更优先）：**

1. 所有构建/测试都在工作树 `.worktrees/feat-tupor-p1` 里跑，命令一律 `cd` 进去。
2. TDD：先写会红的用例，**贴出红的那一行**，再实现。红不存在的任务不许提交。
3. 每个新写的断言都要做一次**具名变异**（破坏它 supposed 守的那条不变量），记录"红在哪条用例名上"；还原后 `cmp` 证字节一致。
4. 门禁九条（`check:native` `lint` `typecheck` `test` `build` `smoke:entry` `test:e2e` `verify:deploy` `smoke:nginx`）每批收尾连跑；`npm test` 与 `test:e2e` 各连跑两遍要同数。
5. 提交信息中文；**不 push、不合并**，除非用户下令。
6. 文档里凡"跑过"的断言必须附实跑输出；跑不了的格子写进 §11 欠账表，不许折叠。
7. **计划正文本身要先证伪再派发**：任务里写的行号、函数名、缺省值，落地前在 HEAD 里核一遍；不符就把事实连同证据写回本文件（`R#` 块），别照抄。

---

## R-P3-A：计划正文的派发前证伪（控制器处置，2026-10-05）

一份独立只读审查把本计划 **Task 2–30** 逐条对着 HEAD 的代码核了一遍，清单在
`docs/superpowers/reviews/2026-10-05-tupor-p3-plan-preflight.md`（35 条，每条附证据行号与可复跑的取证命令）。
按本仓纪律（第 7 条"计划正文本身要先证伪再派发"），控制器**逐条复跑过它的取证命令**再决定收不收；下面只写**收进正文的处置**，全文与原始证据看那份审查。

**已自己复跑证实的（不是照抄审查的结论）**：

| 审查项 | 复核方式与结果 |
| --- | --- |
| 3.4 `.gitignore` 四行全锚定仓库根 | `git check-ignore -v` 四条路径**全部 exit=1**（`assets/public`、`app/build`、`.gradle`、`android/build`）→ **推翻 spec §2 原本的说法**，spec 已订正为"四行一起改" |
| 2.1 生效视口不是 1280×800 | `node -e "require('playwright-core').devices['Desktop Chrome'].viewport"` → **`{1280,720}`**，`playwright.config.ts:43` 的 project 级 `use` spread 覆盖了 `:41` 那句 800（**从未生效**） |
| 1.1 `config:every-field-has-a-reader-outside-config` | 读 `tools/validate-env-surface.mjs:131-134`，`EXEMPT_FIELDS` 只有 `dataDir`/`accessTtl` → **Task 9 与 Task 10 必须同批提交**，只加字段必红 |
| 1.4 `TestServerOpts` 三键必填 | `apps/server/test/helpers/test-server.ts:19-22` 核实；正文那两句 `startTestServer({ allowedOrigins: … })` / `({})` 连 typecheck 都过不了 |
| 1.15 `isNativePlatform()` 不存在 | `grep -rn isNativePlatform apps/web/src packages/core/src` → **0 命中** |
| 2.7 `LIMITS.taskTitle` 不存在 | `packages/core/src/validation.ts:7` 是 `title: 500`，没有 `taskTitle` |
| 1.7 `devices` 与 `push_opt_in` 已在 001 | `apps/server/src/db/migrations.ts:19` / `:71` 核实 → 本期新增只有 `push_subscriptions` 与 `push_outbox` 两张表 |
| 3.8 `.env.example` 是**三份** | `ls` 核实：`apps/server/`、`apps/web/`、`deploy/` 各一份（`validate-env-surface` 只管 server+deploy 两份 + `config.ts` + DEPLOY 表） |
| 2.4 测试文件计数 | `ls apps/web/test/*.ts \| wc -l` = **23**（其中 `*.test.ts` 22 个），不是"22 个文件" |
| 1.13 六份夹具送 `delivered_at: null` | `grep -rln "delivered_at: null" apps/server/test packages/core/test/helpers` → `me/ownership/sync-pull/sync-push/trash/engine-suite` 六处 → 判据**只能**写成"提交值与库内值**不同**才拒"，写成"出现该字段即拒"会一次红掉六处 |

**收进正文的硬约束（派发时照这几条，不要再照 Task 原文的那几处）**：

1. **§0 的符号分叉**：在途的 `packages/core/test/reminder.test.ts:2-6` 用的是 `planReminders` / `upcomingReminders` / `pruneNotifiedKeys` / `notificationId` / `notifyKey` / `reminderAbsoluteId` / `reminderRelativeId` / `relativeOffsetOfReminderId` / `MAX_REMINDERS_PER_TASK` / `MAX_RELATIVE_OFFSET_MINUTES`，而 Task 2/3/4 正文写的是 `remindOffsetMs` / `rescheduleReminders` / `scheduleReminders`。**落地代码为准**（派生 id 那套判据更强，审查已核过 `validation.ts:46` 的 `UUID_RE` 不检版本位 + `repeat.ts:135,139` 的先例，所以派生 id 不会被列白名单或校验拒掉）。**批1 提交后由控制器一次性改写 Task 2/3/4 与 Task 30 的符号清单**；在那之前，任何派发词**不许**引用那三个不存在的符号。
2. **`【红】`那组都是 Files 清单不全**，逐条补 Files 即可、不改设计：Task 9+10 同批（见 1.1）；Task 11 的 Files 补 `apps/server/src/config.ts` 并把 DEPLOY §2 标题的键数改 13→16；Task 10 的 Files 补 `test-server.ts`；Task 13/15 的 Files 补 `apps/server/package.json` 与 `package-lock.json`（全仓 `web-push` 现在零命中）；Task 15 的 Files 补根 `README.md`（`readme:every-script-documented` 要求每个 script 进 §4 矩阵）；Task 16 要先有一步"加宽 `pwa.test.ts` 的 `fire()` 联合类型与 `selfShim`"（现在只有 `install|activate|fetch`，没有 `registration`/`showNotification`/`clients.matchAll`/`openWindow`）；Task 24 要规定 `authToken` 的**同步**形状（`client.ts:32` 是 `() => string | null`，`:79` 同步调用）—— 内存镜像 + 冷启先异步灌一次，否则"深链登录看着成功、其实 401 循环"。
3. **`【假】`那组要连证据改写**：1.5 的"404 也带 CORS 头"两种挂载顺序同绿、抓不到错位，判据换观测面（断 `OPTIONS` 不进 `apiLimiters`，或断上游 500 也带 ACAO）；1.8 的两处文件指错（refresh 在 `routes/auth.ts:37`，常量是 `config.refreshTtlDays` 不是 `REFRESH_TTL_DAYS`）；3.1 spec §4"服务器不用新增认证逻辑"要改成"底座复用，四条东西全是新增"，且 `app.ts:56-68` 只挂 `/api/*`，**新的 GET 深链路由必须排在 `:81` 那条 404 之前**；3.3 那份 `mock-auth-center.ts` **只认 `POST /api/token`，没有 `/authorize`、不发 302**，"authorize 那一跳"要么给它补 GET `/authorize`，要么原生侧自带假授权页；3.5 快照的数据源要显式声明是批1 的 `state.reminders`（`ViewInput` 不含 reminders，`export.ts` 那套走 `Blob`+`a.download` 落不了 `files/`，"复用导出写盘路径"不成立）；批3 的 2.5/2.6/2.9/2.14（`[data-test="app-topbar"]` 与 `[data-test="app-shell"]` 两个锚点 HEAD **不存在**、`data-inline` 零命中、两条 shortcut 不能都断含 `/today`、`menuOpen` 是 `AppShell.vue:26` 的局部 ref 不是 `ui.ts` 的既有状态）。
4. **`【缺】`那五格现在就是出口判据**：第二个 e2e project 会让 33 格变 66 格**串行**（`workers:1`），必须写预期时长与超预算怎么办；`(pointer: coarse)` 在 Playwright 里**没有媒体特性模拟**，只能 `matchMedia(...).matches` 实跑量，量不到就写"未验"；`delivered_at` 的"不同才拒"（见上表）；`/share-target` 路由必须插在 `router.ts:37` 那条 catch-all **之前**；`smoke:android` 归哪一档要写死 —— 接进 `verify:deploy` 就等于让没有安卓机的人必红，不接就照 `smoke:docker` 的先例（`tools/docker-probe.mjs` 的 `requireDaemon()` → `exit(1)`）写"前置 + 本机退出码 + 欠账表"。
5. **1.16 行号漂移**升成批2 的出口判据一句：改完 `config.ts`/`app.ts` 立刻重跑 `npm run verify:deploy`，同批把 README `:149/:167/:168/:169/:698/:703/:659` 与 DEPLOY §2 那 13 行的 `config.ts:N` 引用改齐。

**审查本身的一处流程事实要记下来**：它没有和正在改写本文件的并发车道抢同一个文件，而是**独立成文**（它实测本文件 10:13 是 1247 行、10:28 已 1278 行）。同一个文件两个写入者会互相覆盖 —— 以后凡"审查另一个会话正在改的文档"，就按这个形状做。
## R-P3-A2：第二批审查（Task 1–21 的符号、夹具与契约形状），控制器逐条在 HEAD 复跑后收录

来源同上一批（只读代理的第二轮），差别是这一轮命中的**几乎全是"照正文抄就编译不过 / 断言的形状不存在"**那一类。控制器抽了六条自己在 HEAD 上复跑证实（`adapter.ts` 的方法集、`protocol.ts:24-30` 的 `PushResponse`、`repos/sync.ts:166/171/235` 的 `rejected` 形状、`data.ts:31` 的 `StateTable` 与 `:189` 的 `commit()`、`DueText.vue:11` 的 props、`quickadd.ts:96-110` 的 kind 兜底链），**六条全中**，因此其余条目按同一可信度收录。派发任何任务前先读这一节，它与 Task 正文冲突时**以本节为准**。

**符号层（正文里的名字不存在）**：`tableColumns` → 实为 `ALLOWED_COLUMNS`（`columns.ts:20-26`，且它按 `SyncedTable` 取值，**结构上装不下本地表**）；`putLocal`/`getLocal`/`readMeta`/`writeMeta`/`rawPut` → 都没有，`StorageAdapter` 只有 `get/put/delete/byIndex/tx/changesSince/listDirty/markClean/close`（`adapter.ts:123-155`），而 `meta`/`sync_log` 用的**就是同一个 `put`/`get`**（`engine.ts:253`）；`commitReady`、`ReminderChannel`、`helpers/rows.ts`、`taskRow`、`makeTempDbFile`、`pullCount`、`parseQuick(text,{tz,now})` → 全部不存在或名字不对（真名 `parseQuickAdd(raw, now, tz)`，位置式；行夹具是 `mkTask`（`helpers/adapter-factory.ts:58`）；数远端行要用 `helpers.ts:226` 的 `pullAllRows`）。适配器构造子是**位置参数**：`openSqliteAdapter(file, userId, options)`、`openIdbAdapter(dbName, userId, options)`。`close?(): Promise<void>` 是**可选且异步**，不能裸调 `a.close()`。

**契约形状层（断言会落在不存在的字段上）**：`PushResponse` **没有 `ok`**；`rejected[]` 是 `{table, id, error}`（中文在 `error` 里），**没有 `code`**，也不许发明 `IMMUTABLE_FIELD`。`notified_keys` 的读回**不等于**写进去的形状：每次写都无条件追加 `_dirty`/`_seq`（`sqlite.ts:344`、`idb.ts:278`）且 hydrate 保留它们，所以 `get()` 回四列 —— 精确相等断言两端都红。列白名单**只在 `isSynced(table)` 时生效**，本地表不受列门控 ⇒ 正文那条"把 `at` 列名写错 → `WRITE_REQUIRED_COLUMNS` 那条红"的变异**打不中**（要写清楚它到底靠什么红）。

**装配层（批1b 的硬前置）**：`StateTable`（`data.ts:31`）是装载的门，不拓宽就 `allOf(a, 'reminders')` 编译不过；"reminders 不在 state 里"这句假话散在**三处**（`data.ts:30`、`data.ts:501`、`apps/web/test/data.test.ts:323` 及 `:322` 的标题），其中那条用例从不 `reload()`、**不会自己红**；快照压缩不在 `storage/queue.ts`（`SNAPSHOT_COMPACT_AT = 5000` 在 `sync/protocol.ts:15`，触发点 `sync/engine.ts:251-253` 只写 meta 戳不删行、也没有裸 SQL 入口，IDB 侧更跑不了 `DELETE FROM`），`notified_keys` 的 30 天清理照 `data.ts:172-181` 的 `trimSyncLog` 形状写；导入那边 `applyImport` 没有任何逐表代码、`importplan.ts:28` 的 `TABLES` 不含 `reminders` ⇒ **"照 task_tags 那一段写"没有指涉对象**，本期不动导入。

**界面层**：徽章只能落 `TaskRow.vue`（`DueText.vue:11` 的 props 是 `{due_at, all_day}`，没有 task id 就查不到提醒），照现成的 `data-test="repeat-badge"`（`TaskRow.vue:77`）那一族写；QuickAdd 的 kind 链**位置式且以 `tag` 兜底**（`quickadd.ts:96-103`），追加 `@` 候选若不给它独立一档就会被词边界守卫（`:106-110`）跳过，症状是"标题少一截、提醒没建、预告里看不见"——正是 `:14-19` 注释记过的那类缺陷，而 `@明天 9` 还与既有 `明天` 分支（`:39`）相撞；抽屉今天是**点里面任何一处就关**（`AppShell.vue:83` 的 `@click="menuOpen = false"`），加遮罩必须同时摘掉这个 handler，否则点清单行会把抽屉关掉；`#app-shell` 在 `App.vue:22` 而 `AppShell.vue` 是**多根模板**（`:80-89`），safe-area 那句要落到具体元素并把 `App.vue` 补进 Files；`data-theme="auto"` 已有**四条**用例守着属性存在（`smoke.test.ts:17-19`、`shell.test.ts:366-367`、`:403-404`、`:765-768` 源码字面量），**没人守的是深色那组色值本身**（`tokens.css:20-27` 的 hex 出现于 0 条测试）—— 移动 project 的 dark 档守的是这一格。

**服务端与推送**：`push_opt_in` 与 `devices` **已在迁移 001**（`migrations.ts:19`、`:71`），本期只加读者写者；spec §7.2 的 `POST /api/devices` 与**设备上限 50** 在正文里没人落地；`security.ts`（限流工厂 `:24-58`）不在任何 Files 里但 §7.2 要求给订阅端点单开一档；`config.pushIntervalMs` 既没登记又撞 `every-field-has-a-reader`（同 R-P3-A 第 2 条）；`UNIQUE(user_id, endpoint)` 对 `push_outbox` 是错的，它的去重键是 `(user_id, task_id, remind_at, channel)`；**`share_target` 用 `method: 'POST'` 必挂** —— 静态只发 GET（`app.ts:74`），POST 落进被 `smoke-entry.mjs:132-134` 钉住的 404 JSON，而 e2e 用 GET 导航测不到，改 `method: 'GET'` + query 模板。

**核对过、正文没写错的部分**（免得下一个人把同一批事实再怀疑一遍）：Task 1–21 里三处 `文件:行号` 引用（`columns.ts:6-7`、`schema.ts:41-52/68-93/107-116`、`data.ts:33-40`/`:93-120`/`:302-325`/`:480-505`）**全部落得住**；`ALLOWED_ORIGINS` 确实会是第 14 个键（`docs/DEPLOY.md:190` 的标题实写"13 键"、两份受管 `.env.example` 各 13 键，`validate-env-surface` 的标题计数 `:111`、表覆盖 `:107`、`config.ts:N` 漂移 `:121` 三条都实跑过）；`connect-src 'self'` 在 CSP 里、`securityMiddlewares` 挂在 `app.ts:37`（早于 health 与路由，所以新 `/api/push` 自动进 `apiLimiters`）、janitor 三条纪律（`trash-janitor.ts:16/51/56`）、`finishClose()` 先 `stop()` 再 `db.close()`（`index.ts:68-77`）—— 全部成立；`MIGRATIONS` 3 条且三个消费者都动态取数（`schema.test.ts:13`、`security.test.ts:27`、`smoke-entry.mjs:100-117`），追加 004/005 不撞任何计数断言；`sw.js` 只有 install/activate/fetch 三个 handler（`:84/88/97`）、manifest 无 `shortcuts`/`share_target`、`viewport-fit=cover` 有（`index.html:5`）而 `env(` 零命中、`tokens.css` 无 `--safe-*`/`--touch-min`、顶栏按钮约 30px（`AppTopbar.vue:53-56`）、`web-push` 全仓零命中、vitest 四个 project 与 `idb-` 前缀路由（`vitest.config.ts:8-9`）—— 全部成立。


---

## 文件结构（本期新增 / 修改的职责边界）

**`packages/core`（唯一规则源，新增 3 个文件）**

| 文件 | 只负责 |
| --- | --- |
| `src/reminder.ts` | 提醒的展期（相对→绝对）、改期重算、"未来 N 天该响的清单"排期、跨语言 `notification_id` 哈希、去重键 `<task_id>\|<remind_at>` 的构造与解析 |
| `src/widget.ts` | 小组件快照的形状与**纯投影**（输入 `ViewInput` + reminders + now + tz，输出那份 JSON 的内容），不做任何 IO |
| `src/columns.ts`（改） | `LocalTable` 加 `notified_keys`；`tableColumns` 不动（`reminders` 列已在） |
| `src/storage/schema.ts`（改） | `WRITE_REQUIRED_COLUMNS`、`LOCAL_TABLE_DDL`、`IDB_STORES` 三处登记 `notified_keys` |
| `src/index.ts`（改） | 导出两个新模块 |

**`apps/server`（新增 4 个文件 + 3 处改）**：`src/push/channels.ts`（窄接口 + `webpush`/`vendor-kit` 两个实现）、`src/push/dispatcher.ts`（照 `services/trash-janitor.ts` 形状）、`src/routes/push.ts`（subscribe/unsubscribe/devices）、`src/repos/push.ts`（订阅与 outbox 的读写）；改 `src/routes/sso.ts`（`devices` 打点 + `state` 深链交换）、`src/routes/me.ts`（`push_opt_in` setter）、`src/app.ts`（CORS 挂载位 + 新路由 + dispatcher 启停）。

**`apps/web`**：`src/components/ReminderEditor.vue`（新增，编辑器里那一块）、`src/lib/reminders.ts`（新增，Web 端订阅与排程接线）、`src/views/PhoneSetupView.vue`（新增，只在原生模式出现）、改 `stores/data.ts`（提醒写入口 + `state.reminders`）、`components/TaskEditor.vue`、`components/TaskRow.vue`/`DueText.vue`（徽章）、`lib/quickadd.ts`（`@` 语法糖）、`src/styles/tokens.css` + `base.css` + `AppShell.vue` + `AppTopbar.vue`（安全区、触摸目标、抽屉无障碍）、`public/sw.js`（`push` / `notificationclick`）、`public/manifest.webmanifest`（`shortcuts` + `share_target`）、`playwright.config.ts`（移动 project）。

**`apps/android`（本期新建）**：Capacitor 工程 + `MainActivity.kt`、`TuporSecureStore` 插件（Kotlin 6 方法）、`ReminderScheduler.kt`、`TodayWidgetProvider.kt`、`ShareActivity.kt`、`res/` 与两个 `AndroidManifest.xml`（debug 那份才开 cleartext）。

**`tools/`**：`make-vapid.mjs`、`smoke-push.mjs`、`smoke-android.mjs`（批5）；`validate-env-surface.mjs` 与 `validate-docker-artifacts.mjs` 随新键/新文件同步。

---

## R-P3-U：落地回写（2026-10-10 全仓完整性核验，控制器逐条在 HEAD `d27f856` + 未提交面取证）

`:46` 那条承诺（"批1 提交后由控制器一次性改写 Task 2/3/4 与 Task 30 的符号清单"）**一直没人做**。这一节就是那一次回写，
并且把后面四批正文里所有"照抄就会错"的地方一次列全。**规则：本节与上文任何一句冲突，以本节为准；本节每条都带证据行号。**

- **U1（最危险，Task 1 整节的哈希口径作废）**：正文 `:127-130`、`:156`、`:164-208` 教的是
  `sha256(...)` 前 4 字节大端 + `notificationIdAsync`/`sha264()` 那套。**落地不是它，也不可能是它**：
  实际是 **FNV-1a 32 位、逐 UTF-16 code unit、`(h >>> 0) & 0x7fffffff`**（`packages/core/src/reminder.ts:49` 的 `fnv1a`、`:85` 的 `notificationId`），
  全仓**没有** `notificationIdAsync`、没有 `sha256()` 这两个导出。批4 的原生侧（**现在是 Java，见 U7**）照正文实现 sha256、
  或把 FNV 的输入按 **UTF-8 字节** / **码位** 喂，都会算出不同的 id ⇒ **同一条提醒在手机上响两遍，界面上没有任何痕迹**。
  分辨这三种读法的正是向量表里**后三条非 ASCII**（`packages/core/test/reminder.test.ts:61-70` 九条，
  其中 `任务🔔|1700000000000` = **691723928**（UTF-16）/ 1340541604（UTF-8）/ 435969983（码位）；
  `:83-87` 的 `WRONG_READINGS` 把两种错口径的数字也当字面量写死了，报错时能自己说明错在哪一侧）。
  **原生侧实现必须逐条对齐这九条数字**，而不是对齐本节之前任何一段正文。
- **U2（`:46` 欠的那次符号回写）**：Task 2 标题与正文的 `remindOffsetMs` → 实名 `reminderRelativeId` /
  `reminderAbsoluteId` / `relativeOffsetOfReminderId`（`reminder.ts:183`）；Task 3 的 `rescheduleReminders` → **没有这个名字**，
  改期联动由 `planReminders`（`:251`）在展期时按派生 id 重算，绝对型不动；Task 4 的 `scheduleReminders` → `upcomingReminders`（`:397`）
  配 `ScheduledReminder`（`:376`）；清理是 `pruneNotifiedKeys`（`:434`）。常量：`MAX_REMINDERS_PER_TASK`（`:26`）、
  **`MAX_RELATIVE_OFFSET_MINUTES` 实际是 65535 而不是正文的 43200**（`:31`）。Task 30 的符号清单按本节改。
- **U3（Task 5）**：`putLocal`/`getLocal` 两个方法从未造（读写走 `tx`/`delete`，`apps/web/src/stores/data.ts:272`）；
  本地表实测 **3 张**（`packages/core/src/columns.ts:10`，`notified_keys` 是本批新增），同步表 5 张；计划的 `snapshot-compaction.test.ts` 未建。
  SQLite"每次开库重放本地表 DDL"的守卫用例有四条（`test/notified-keys-migration.test.ts:74/107`、`test/idb-notified-keys-migration.test.ts:77/98`）。
- **U4（三个 Files 条目按落地位置改写）**：Task 8 的 `apps/web/src/components/ReminderEditor.vue` **不存在**，
  提醒那一区是内嵌在 `TaskEditor.vue:39-54`（+ 逻辑 `:460`）；Task 11 的 `vapid.test.ts` **不存在**，VAPID 形状断言分散在
  `apps/server/test/config.test.ts:384/438/463/471` 与 `test/push-channels.test.ts:209/239/252`；Task 7 的 `reminders-sync.test.ts` **不存在**，
  `delivered_at` 的"不同才拒"正名用例在 `apps/server/test/push-outbox.test.ts:141/157/165（双向）/174/198`，实现是 `routes/sync.ts:179-229`。
  本节上方那张"`apps/web` 新增文件"清单里的 `src/lib/reminders.ts` 也从未以这个名字存在 —— 实际是 `apps/web/src/lib/push.ts`。
- **U5（Task 12）**：`users.push_opt_in` 不是新增 ALTER，而是**直接改了 001 那份建表语句**（`apps/server/src/db/migrations.ts:19`），
  所以迁移总数仍是 3 条、三个消费者都动态取数；四个端点的落点是 `routes/push.ts:134/161`（订阅）+ `:204`（devices）+ `PATCH /api/me`（`routes/me.ts:84-103`），SSO 打点在 `routes/sso.ts:60`。
- **U6（Task 14 + Task 29 一起作废半句）**：dispatcher 住在 `apps/server/src/services/reminder-dispatcher.ts`（不是 `push/dispatcher.ts`），
  `repos/push-outbox.ts` 未建、并入 `repos/push.ts`。**投递间隔没有配置键**：`const EVERY = 60_000`（`:40`），
  正文 Step 2 的 `PUSH_INTERVAL_MS` / `config.pushIntervalMs` 作废，理由写在 `:28` 的注释里（"config 的缺省"与"`??` 的缺省"会变成两份真相）。
  **连带 Task 29 `:1322` 那句"DEPLOY §2 表补 `PUSH_INTERVAL_MS`"必须一起删** —— 照它补就写出一枚没人读的死键，
  而 `tools/validate-env-surface.mjs:101` 的「多=例子列了没人读的键」会当场判红（这一格是自护的，别再照正文做）。
- **U7（批4 的语言与清单）**：本节上方那张清单写的是 `MainActivity.kt` / Kotlin 插件 / `ReminderScheduler.kt` / `TodayWidgetProvider.kt` / `ShareActivity.kt`
  与"两个 `AndroidManifest.xml`（debug 那份才开 cleartext）"。**落地全不是这个形状**：`apps/android/android/app/src/main/java/top/wildcreator/tupor/` 下是
  **三个 `.java`**（`MainActivity`、`TuporSecureStorePlugin`、`TuporDeepLinkPlugin`），全仓 `.kt` 数为 **0**，配置文件是 `capacitor.config.json`（不是 `.ts`），
  清单只有一份。cleartext/混合内容这两道闸门**不是靠第二份清单**，而是 `tools/smoke-device-session.mjs` 在跑那一格时临时改两份 tracked 文件、
  在 `finally` 里字节级还原、末了再构一遍洗回产物。Task 25 开工前还有一条必须知道：`POST_NOTIFICATIONS` 与 `SCHEDULE_EXACT_ALARM`
  目前**只由插件带进 merged manifest**，源清单 `AndroidManifest.xml:50` 只有 `INTERNET` —— 要排闹钟就得自己补声明，别指望插件带。
- **U8（Task 24 三条判据的现状与那笔新账）**：② "fragment 不进文档 URL"以**更强形状**成立（凭据从不进 `location`，
  所以没有 `replaceState` 那一格；凭证是 `tools/smoke-deeplink.mjs` 的 ⑥ + ①）；③ 只走通端上那一半，
  服务器那一跳由 `tools/smoke-device-session.mjs` 覆盖但**至今没有绿凭证**（见 README §4 那一格与台账 §十七）；
  ① "state 不匹配就不落 token"**端上无处可校** —— 落地的服务器那一跳是自己签 state、自己回显（`routes/auth-native.ts:96/106`）。
  **而 P2 桌面车道 `feat/tupor-p2` 把同一条深链做成了相反的形状**（`apps/server/src/routes/native.ts`：端上给 `state`、服务器只回显、无 `state` 就拒发），
  两边都往 `app.ts` 的同一个 `/auth/native` 前缀挂路由。并回前必须先裁决用哪一种口径（台账 §十七 记了这个裁决项），
  不要在两种实现共存的状态下照本节正文再写第三种。

---

## 批 1：提醒的数据与界面（没有它，后面四批全悬空）

出口判据（spec §10 批1）：两端契约套件跑过 `notified_keys`；编辑器建一条提醒 → 服务器 `reminders` 有行；`@18:30` 建的提醒带正确 UTC；**至少三处变异红在具名用例**。

### Task 1: `notification_id` —— 跨语言必须一致的那一个哈希（**本节哈希口径作废，照文首 R-P3-U 第 1 条实现**）

**Files:**
- Create: `packages/core/src/reminder.ts`
- Test: `packages/core/test/reminder.test.ts`

- [ ] **Step 1: 写红的用例**

```ts
// packages/core/test/reminder.test.ts
import { describe, expect, it } from 'vitest'
import { notificationId, notifyKey } from '../src/reminder.js'

/**
 * 这条哈希是 JS 侧排程与 Kotlin 侧排闹钟**共用**的 id 来源（spec §3）：
 * 两侧算出不同的 id，同一条提醒就会响两遍 —— 而"响两遍"在界面上没有任何痕迹。
 */
describe('notificationId：两侧同值的稳定哈希', () => {
  it('同一 (task_id, remind_at) 恒定，且落在 Android 要求的非负 32 位区间内', () => {
    const id = notificationId('0198f1c2-7f3a-7000-8000-000000000001', 1_762_300_800_000)
    expect(id).toBe(notificationId('0198f1c2-7f3a-7000-8000-000000000001', 1_762_300_800_000))
    expect(Number.isInteger(id), `必须是整数，实测 ${String(id)}`).toBe(true)
    expect(id).toBeGreaterThanOrEqual(0)
    expect(id).toBeLessThanOrEqual(0x7fff_ffff)
  })
  it('换一个 remind_at 就换一个 id（同一任务的第二条提醒不许覆盖第一条）', () => {
    const t = '0198f1c2-7f3a-7000-8000-000000000001'
    expect(notificationId(t, 1_762_300_800_000)).not.toBe(notificationId(t, 1_762_304_400_000))
  })
  it('向量钉死：Kotlin 侧照这段注释实现，改实现必须同时改这里', () => {
    // 【作废 —— 见文首 R-P3-U 第 1 条】落地不是 sha256，而是 FNV-1a 32 位、逐 UTF-16 code unit、
    //   `(h >>> 0) & 0x7fffffff`（`packages/core/src/reminder.ts:49,85`）。下面这两行留着只为记当时的想法：
    //   照它们实现（sha256 / UTF-8 字节 / 码位）都会算出不同 id ⇒ 同一条提醒在手机上响两遍，界面无痕迹。
    // 规则（写进 apps/android/README.md 与 Kotlin 注释，一字不差）：
    //   sha256(`${task_id}|${remind_at}`) 的前 4 字节按**大端**读成 uint32，再 & 0x7fffffff。
    expect(notificationId('00000000-0000-0000-0000-000000000000', 0)).toBe(1_041_366_140)
  })
})

describe('notifyKey：去重键的两端拼法', () => {
  it('是 `<task_id>|<remind_at>`，且能反解回两段', () => {
    const key = notifyKey('t1', 123)
    expect(key).toBe('t1|123')
    expect(key.split('|')).toEqual(['t1', '123'])
  })
})
```

- [ ] **Step 2: 跑它，确认是红**

Run: `npx vitest run --project core-node packages/core/test/reminder.test.ts`
Expected: FAIL —`Cannot find module '../src/reminder.js'`（模块还不存在）。**先确认这个红存在再往下写。**

- [ ] **Step 3: 最小实现**

```ts
// packages/core/src/reminder.ts
import { createHash } from 'node:crypto'

/**
 * 端上闹钟的 id。**必须与 Kotlin 侧算得一模一样**（spec §3）：
 * `sha256("<task_id>|<remind_at>")` 前 4 字节大端 → uint32 → `& 0x7fffffff`。
 * 掩掉最高位是因为 Android 的 notification id 与 Capacitor 的 `LocalNotification` 都吃**非负 Int32**；
 * 31 位空间对"一台设备上同时在排的提醒"（上界 14 天 × 8 条）足够，碰撞后果也只是两条提醒共用一条通知。
 *
 * 为什么不用 uuidv7 直接当 id：那是"每次新建一个"的语义，而这里要的是 `(task_id, remind_at)` 的**函数** ——
 * 重复排同一个 id 是覆盖，不是叠加（spec §7.1 通道 C 全靠这一条）。
 */
export function notificationId(taskId: string, remindAt: number): number {
  const digest = createHash('sha256').update(`${taskId}|${String(remindAt)}`).digest()
  return ((digest[0]! << 24) | (digest[1]! << 16) | (digest[2]! << 8) | digest[3]!) & 0x7f_ff_ff_ff
}

/** 去重表 `notified_keys` 的主键（R-P3-4）。`|` 分隔：task_id 是 uuid，不可能含 `|`。 */
export function notifyKey(taskId: string, remindAt: number): string {
  return `${taskId}|${String(remindAt)}`
}
```

> `node:crypto` 在 core 里是允许的：core 的 node 后端跑在 Node（`packages/core/test` 的 core-node 腿），而 `src/storage/idb.ts` 那侧**不许 import 它**。本文件只被 JS 排程与测试用；apk/Web 的运行时路径由 Task 6 的 `apps/web/src/lib/reminders.ts` 调它 —— 那会把这个模块打进浏览器包。**所以哈希不许用 `node:crypto`**：Step 4 换实现。

- [ ] **Step 4: 换成浏览器可用的实现（这一步不能省，否则前端打包直接炸）**

```ts
// packages/core/src/reminder.ts —— 顶部 import 删掉，改成下面这一段
/**
 * `sha256` 的**唯一**入口：Web 与 apk 走 `crypto.subtle`（异步），Node 侧测试走 `node:crypto` 的同步等价物。
 * 为什么两端都要：`notificationId` 是 JS 与 Kotlin 共同的契约，任何一端算错都会让同一提醒响两遍，
 * 而 `crypto.subtle` 在 jsdom 里不存在 —— 用例若只测 Node 那条，前端就没人核过。
 */
let subtleSha256: ((bytes: Uint8Array) => Promise<Uint8Array>) | null = null

export async function sha256(text: string): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle
  if (subtle !== undefined) {
    return new Uint8Array(await subtle.digest('SHA-256', new TextEncoder().encode(text)))
  }
  if (subtleSha256 === null) {
    const { createHash } = await import('node:crypto')
    subtleSha256 = async (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
  }
  return subtleSha256(new TextEncoder().encode(text))
}

/** 同步版本：只给 Node 侧（排程计算、测试、smoke 工具）用；浏览器路径一律用 `notificationIdAsync`。 */
export function notificationId(taskId: string, remindAt: number): number {
  // 与 async 版同一句取字节逻辑，靠 require 同步拿 node:crypto（Node-only 入口，打包方 apps/web 不会走到）。
  const { createHash } = require('node:crypto') as typeof import('node:crypto')
  const d = createHash('sha256').update(`${taskId}|${String(remindAt)}`).digest()
  return ((d[0]! << 24) | (d[1]! << 16) | (d[2]! << 8) | d[3]!) & 0x7f_ff_ff_ff
}

export async function notificationIdAsync(taskId: string, remindAt: number): Promise<number> {
  const d = await sha256(`${taskId}|${String(remindAt)}`)
  return ((d[0]! << 24) | (d[1]! << 16) | (d[2]! << 8) | d[3]!) & 0x7f_ff_ff_ff
}
```

用例补一条（钉住"异步版与同步版同值"，这条就是浏览器路径的护栏）：

```ts
  it('浏览器路径（async）与 Node 路径（sync）同值 —— apk/Web 排的就是同一批 id', async () => {
    const { notificationIdAsync } = await import('../src/reminder.js')
    const t = '0198f1c2-7f3a-7000-8000-000000000001'
    expect(await notificationIdAsync(t, 1_762_300_800_000)).toBe(notificationId(t, 1_762_300_800_000))
  })
```

- [ ] **Step 5: 跑测试到绿，并核 eslint 的 `no-require-imports`**

Run: `npx vitest run --project core-node packages/core/test/reminder.test.ts && npm run lint`
Expected: 用例全绿；lint 若报 `require` 相关规则，**不许 disable**：改用 Step 4 的 `await import('node:crypto')` 双函数结构（async 版是唯一入口，同步版只保留在 `packages/core/test` 与 `tools/` 里用），并把向量断言并入 async 版。

- [ ] **Step 6: 具名变异（至少一条）**

破坏：把 `& 0x7f_ff_ff_ff` 删掉 → 断言"落在非负 32 位区间"那格必须红（`toBeLessThanOrEqual`）。
破坏：把分隔符 `|` 换成 `:` → 向量那格必须红。
还原：`git checkout -- packages/core/src/reminder.ts`（或 `cmp` 比对备份），再 `npx vitest run --project core-node packages/core/test/reminder.test.ts` 复绿。

- [ ] **Step 7: 提交**

```bash
git add packages/core/src/reminder.ts packages/core/test/reminder.test.ts
git commit -m "feat(core): notificationId —— 端上闹钟 id 的跨语言哈希契约（含向量钉死）"
```

---

### Task 2: `remindOffsetMs` 与展期：相对提醒在写入时就变绝对时刻

> **⚠ 作废横幅（R-P3-ZZ2 第四节）**：下面这一段的 `expandReminderSpec` 与 `REMIND_NO_DUE` **都没有落地**，
> 盘上不存在这两个符号。相对型提醒缺截止日**不是抛异常**，而是 `planReminders` 返回的一条中文错误串
> （定义处 `packages/core/src/reminder.ts:251`，那句错误在 `:293`）。这一段留着是因为它是 2026-10-05 的推导现场，
> **不是实现指南** —— 要改提醒的口径请读 core 那份与 R-P3-A2 / R-P3-Y-6。

**Files:**
- Modify: `packages/core/src/reminder.ts`
- Test: `packages/core/test/reminder.test.ts`

- [ ] **Step 1: 写红的用例**

```ts
describe('展期：相对型在写入时展成绝对时刻（spec §6.1）', () => {
  it('offsetBeforeMs 认三种形状，别的形状大声失败', async () => {
    const { parseReminderSpec } = await import('../src/reminder.js')
    expect(parseReminderSpec({ kind: 'at', remind_at: 100 })).toEqual({ kind: 'at', remind_at: 100 })
    expect(parseReminderSpec({ kind: 'before', minutes: 20 })).toEqual({ kind: 'before', minutes: 20 })
    expect(() => parseReminderSpec({ kind: 'before', minutes: 0 })).toThrow('提前量必须是 1..43200 分钟的整数')
    expect(() => parseReminderSpec({ kind: 'whenever' })).toThrow('提醒形状只能是 at 或 before')
  })
  it('expandReminderSpec：before 落在有截止日的任务上 → due_at - N 分钟；没有截止日就是 no due 那条错', async () => {
    const { expandReminderSpec, REMIND_NO_DUE } = await import('../src/reminder.js')
    expect(expandReminderSpec({ kind: 'before', minutes: 20 }, 1_000_000)).toBe(1_000_000 - 20 * 60_000)
    expect(expandReminderSpec({ kind: 'at', remind_at: 5 }, 1_000_000)).toBe(5)
    expect(() => expandReminderSpec({ kind: 'before', minutes: 5 }, null)).toThrow(REMIND_NO_DUE)
  })
})
```

- [ ] **Step 2: 跑它确认红** — Run: `npx vitest run --project core-node packages/core/test/reminder.test.ts`；Expected: FAIL 点名 `parseReminderSpec` 未导出。

- [ ] **Step 3: 实现**

```ts
/** 提醒的"作者面"形状：要么绝对时刻，要么"截止前 N 分钟"。绝对/相对的判定只在这一处（spec §6.1）。 */
export type ReminderSpec = { kind: 'at'; remind_at: number } | { kind: 'before'; minutes: number }

/** 一条任务最多挂 8 条提醒：防误用，也给排期一个可算的上界。 */
export const REMINDERS_PER_TASK = 8
/** 提前量上界 30 天（分钟）。 */
export const REMIND_MAX_OFFSET_MINUTES = 43_200
/** 相对型挂在没有截止日的任务上 —— 界面按这句话摆文案。 */
export const REMIND_NO_DUE = '这条提醒要截止日才能算：先给任务填上到期时间'

export function parseReminderSpec(input: unknown): ReminderSpec {
  const src = Object(input) as Record<string, unknown>
  if (src['kind'] === 'at') {
    const at = src['remind_at']
    if (typeof at !== 'number' || !Number.isInteger(at) || at <= 0) throw new Error('remind_at 必须是正整数毫秒')
    return { kind: 'at', remind_at: at }
  }
  if (src['kind'] === 'before') {
    const m = src['minutes']
    if (typeof m !== 'number' || !Number.isInteger(m) || m < 1 || m > REMIND_MAX_OFFSET_MINUTES) {
      throw new Error(`提前量必须是 1..${String(REMIND_MAX_OFFSET_MINUTES)} 分钟的整数`)
    }
    return { kind: 'before', minutes: m }
  }
  throw new Error('提醒形状只能是 at 或 before')
}

/** 展成绝对 UTC 毫秒。`dueAt === null` 时相对型没有落点 —— 抛，不静默给"现在 + N 分钟"。 */
export function expandReminderSpec(spec: ReminderSpec, dueAt: number | null): number {
  if (spec.kind === 'at') return spec.remind_at
  if (dueAt === null) throw new Error(REMIND_NO_DUE)
  return dueAt - spec.minutes * 60_000
}
```

- [ ] **Step 4: 跑绿 + 提交**

```bash
git add packages/core/src/reminder.ts packages/core/test/reminder.test.ts
git commit -m "feat(core): 提醒形状与展期（相对型在写入点展成绝对时刻）"
```

- [ ] **Step 5: 变异** 把 `dueAt - spec.minutes * 60_000` 改成 `+` → 第一条 `expandReminderSpec` 断言必须红；把上界判断 `m < 1` 改成 `m < 0` → `minutes: 0` 那格必须红。

---

### Task 3: 改期联动 —— 任务 `due_at` 变了，相对型重算，绝对型不动

> **⚠ 作废横幅（R-P3-ZZ2 第四节）**：`rescheduleReminders` **不存在**（正文与测试块里那 6 处引用都作废）。
> 改期联动由 `planReminders`（`packages/core/src/reminder.ts:251`）在展期时按派生 id 重算，绝对型不动 —— 见 R-P3-A2 第 2 条。

**Files:**
- Modify: `packages/core/src/reminder.ts`
- Test: `packages/core/test/reminder.test.ts`

- [ ] **Step 1: 写红的用例**

```ts
describe('rescheduleReminders：改 due_at 之后哪些提醒该改写（spec §6.1）', () => {
  it('相对型跟着走、绝对型一动不动，两者都盖 client_updated_at 戳', async () => {
    const { rescheduleReminders } = await import('../src/reminder.js')
    const rows = [
      remindRow('r1', { remind_at: 1_000 }),                       // 绝对型
      remindRow('r2', { remind_at: 800 }),                          // 相对型（下面靠 spec 列认出它）
    ]
    const next = rescheduleReminders(rows, { oldDue: 1_000, newDue: 2_000, specOf: (id) => id === 'r2' ? { kind: 'before', minutes: 20 } : null, now: 5_000 })
    expect(next.find((r) => r.id === 'r1')!.remind_at, '绝对型不许被改期挪走').toBe(1_000)
    expect(next.find((r) => r.id === 'r2')!.remind_at, '20 分钟前 → 2000-1200000 不存在就取 2000 减 20 分').toBe(2_000 - 20 * 60_000)
    expect(next.find((r) => r.id === 'r2')!.client_updated_at).toBe(5_000)
    expect(next.find((r) => r.id === 'r1')!.client_updated_at, '没改的行不许多一个戳').not.toBe(5_000)
  })
  it('due_at 没变 → 一行都不该被改写（不产生多余 rev）', async () => {
    const { rescheduleReminders } = await import('../src/reminder.js')
    const rows = [remindRow('r1', { remind_at: 1_000 })]
    const next = rescheduleReminders(rows, { oldDue: 1_000, newDue: 1_000, specOf: () => ({ kind: 'before', minutes: 5 }), now: 9 })
    expect(next).toEqual(rows)
  })
})
```

`remindRow(id, over)` 是本文件已有的行夹具风格（照 `packages/core/test/repeat.test.ts` 里那份 `taskRow` 写：给全 COMMON 列，只让测试覆盖差异列）。

- [ ] **Step 2: 跑红**（`rescheduleReminders` 未导出）。

- [ ] **Step 3: 实现**

```ts
/** 与 `validation.ts` 的 `ReminderPatch` 同形状；这里不 re-export，避免 core 内部循环依赖。 */
export interface ReminderRow {
  id: string; user_id: string; rev: number; client_updated_at: number; updated_at: number
  deleted_at: number | null; task_id: string; remind_at: number; delivered_at: number | null
  channel: 'local' | 'email' | 'push'
}

/**
 * 改期联动：**规则只在这一处**（spec §6.1）。`specOf` 由调用方供给（行的 `remind_at` 是展平后的绝对值，
 * 相对型的"几分钟"存在本地 meta 里 —— 见 Task 5），所以 core 不去猜，只按注入的形状算。
 * 返回**该写回存储的那些行**（没变的一行都不返回，免得 commit 多出一次无谓 rev）。
 */
export function rescheduleReminders(
  rows: readonly ReminderRow[],
  opts: { oldDue: number | null; newDue: number | null; specOf: (id: string) => ReminderSpec | null; now: number },
): ReminderRow[] {
  if (opts.oldDue === opts.newDue) return []
  const out: ReminderRow[] = []
  for (const r of rows) {
    if (r.deleted_at !== null) continue
    const spec = opts.specOf(r.id)
    if (spec === null || spec.kind !== 'before') continue
    const at = opts.newDue === null ? null : opts.newDue - spec.minutes * 60_000
    if (at === null || at === r.remind_at) continue
    out.push({ ...r, remind_at: at, client_updated_at: opts.now, updated_at: opts.now })
  }
  return out
}
```

- [ ] **Step 4: 跑绿 + 变异**（把 `if (opts.oldDue === opts.newDue) return []` 删掉 → 第二条用例必须红；把 `spec.kind !== 'before'` 去掉 → 第一条里"绝对型不许被改期挪走"必须红）。

- [ ] **Step 5: 提交** `git commit -m "feat(core): 改期时相对提醒的重算规则（唯一来源）"`

---

### Task 4: 排期投影 —— 未来 N 天该响的清单，与"已完成/已删除不算"

> **⚠ 作废横幅（R-P3-ZZ2 第四节）**：`scheduleReminders` **不存在**。真实出口是 `upcomingReminders(v, opts)`
> （`packages/core/src/reminder.ts:397`），返回的 `ScheduledReminder`（`:376`）**已经带** `notification_id`（`:382`）—— 投影侧不许再算一遍。
> 同一节里的 `ReminderRow` 落地叫 `PlannedReminderRow`（`:201`），常量是 `MAX_REMINDERS_PER_TASK`（`:26`），不是裸名。

**Files:**
- Modify: `packages/core/src/reminder.ts`
- Test: `packages/core/test/reminder-schedule.test.ts`

- [ ] **Step 1: 写红的用例**

```ts
import { describe, expect, it } from 'vitest'
import { scheduleReminders } from '../src/reminder.js'
import { reminderRow, taskRow } from './helpers/rows.js'

/**
 * 排期是快照与端上闹钟唯一的输入（spec §3、§7.1 通道 C），所以三条"不该响"的判据必须在这里，
 * 而不是散到 Kotlin 里再写一遍 —— 那是"本地存得进去、上传被拒"那类两端漂移的通知版。
 */
describe('scheduleReminders', () => {
  const NOW = 1_762_300_800_000
  it('窗口内、未响过的排；窗口外与过期的不排', () => {
    const tasks = [taskRow('t1', { done_at: null, deleted_at: null })]
    const rows = [
      reminderRow('r1', { task_id: 't1', remind_at: NOW + 60_000 }),
      reminderRow('r2', { task_id: 't1', remind_at: NOW - 1 }),
      reminderRow('r3', { task_id: 't1', remind_at: NOW + 15 * 86_400_000 }),
    ]
    const got = scheduleReminders({ tasks, reminders: rows, notified: new Set(), now: NOW, horizonDays: 14 })
    expect(got.map((g) => g.task_id + '@' + String(g.remind_at))).toEqual(['t1@' + String(NOW + 60_000)])
  })
  it('已完成 / 在回收站里的任务一律不排（徽章与闹钟同一个口径）', () => {
    const tasks = [taskRow('done', { done_at: NOW }), taskRow('trash', { deleted_at: NOW }), taskRow('live')]
    const rows = ['done', 'trash', 'live'].map((id) => reminderRow(`r-${id}`, { task_id: id, remind_at: NOW + 1000 }))
    const got = scheduleReminders({ tasks, reminders: rows, notified: new Set(), now: NOW, horizonDays: 14 })
    expect(got.map((g) => g.task_id)).toEqual(['live'])
  })
  it('响过的（在 notified 集合里）不再排，`notification_id` 由 Task 1 那个函数给出', () => {
    const tasks = [taskRow('t1')]
    const rows = [reminderRow('r1', { task_id: 't1', remind_at: NOW + 1000 })]
    expect(scheduleReminders({ tasks, reminders: rows, notified: new Set(['t1|' + String(NOW + 1000)]), now: NOW, horizonDays: 14 })).toEqual([])
    const one = scheduleReminders({ tasks, reminders: rows, notified: new Set(), now: NOW, horizonDays: 14 })
    expect(one[0]!.notification_id).toBe(notificationId('t1', NOW + 1000))
  })
})
```

- [ ] **Step 2: 跑红**（`scheduleReminders` 未导出、`./helpers/rows.js` 的 `reminderRow` 待建）。

- [ ] **Step 3: 实现 + 夹具**

```ts
// packages/core/test/helpers/rows.ts 里补（这个文件已有 taskRow；只加下面这一段，别新起一份夹具）
export function reminderRow(id: string, over: Partial<ReminderRow> = {}): ReminderRow {
  return {
    id, user_id: 'u1', rev: 0, client_updated_at: 0, updated_at: 0, deleted_at: null,
    task_id: 't1', remind_at: 0, delivered_at: null, channel: 'local', ...over,
  }
}
```

```ts
/** 排期的一条输出：端上与快照都只认这四段。 */
export interface ScheduledReminder { notification_id: number; task_id: string; remind_at: number; title: string }

/**
 * `horizonDays` 是给通道 A 的上界（14 天，spec §9），不是"能排多远"的能力界。
 * `notified` 是本地 `notified_keys` 表读出来的键集合 —— 传集合而不是传 adapter，
 * 为的是这条投影在 Node、浏览器、测试三处同一个入口，不需要 mock 存储。
 */
export function scheduleReminders(input: {
  tasks: readonly Task[]
  reminders: readonly ReminderRow[]
  notified: ReadonlySet<string>
  now: number
  horizonDays?: number
}): ScheduledReminder[] {
  const horizon = input.now + (input.horizonDays ?? 14) * 86_400_000
  const live = new Map(input.tasks.filter((t) => t.done_at === null && t.deleted_at === null).map((t) => [t.id, t]))
  return input.reminders
    .filter((r) => r.deleted_at === null && live.has(r.task_id))
    .filter((r) => r.remind_at > input.now && r.remind_at <= horizon)
    .filter((r) => !input.notified.has(notifyKey(r.task_id, r.remind_at)))
    .map((r) => ({
      notification_id: notificationId(r.task_id, r.remind_at),
      task_id: r.task_id, remind_at: r.remind_at, title: live.get(r.task_id)!.title,
    }))
    .sort((a, b) => a.remind_at - b.remind_at || a.task_id.localeCompare(b.task_id))
}
```

- [ ] **Step 4: 跑绿 + 变异**（把 `done_at === null` 那条删掉 → 第二条用例红；把 `r.remind_at > input.now` 改成 `>=` 并去掉过期过滤 → 第一条红）。

- [ ] **Step 5: 提交** `git commit -m "feat(core): 提醒排期投影（14 天窗口 + 三处不该排的判据）"`

---

### Task 5: `notified_keys` 本地表 —— 两端契约套件各跑一遍（R-P3-4）

**Files:**
- Modify: `packages/core/src/columns.ts:6-7`
- Modify: `packages/core/src/storage/schema.ts:41-52,68-93,107-116`
- Modify: `packages/core/src/storage/idb.ts`（store 与索引登记处）
- Modify: `packages/core/src/storage/queue.ts`（快照压缩顺带清 30 天前的键）
- Test: `packages/core/test/idb-notified-keys.test.ts`、`packages/core/test/notified-keys.test.ts`

- [ ] **Step 1: 先写契约用例（两腿同一份文件）**

```ts
// packages/core/test/notified-keys.test.ts（core-node；文件名不含 idb- 前缀，故落 node 腿）
import { describe, expect, it } from 'vitest'
import { LOCAL_ONLY_TABLES, tableColumns } from '../src/columns.js'
import { LOCAL_TABLE_DDL, WRITE_REQUIRED_COLUMNS, IDB_STORES } from '../src/storage/schema.js'
import { openSqliteAdapter } from '../src/storage/sqlite.js'
import { makeTempDbFile } from './helpers/db.js'

/**
 * `notified_keys` 是**本地专用**表（R-P3-4）：三处登记必须同时存在，少一处就是"能读不能写"或反过来，
 * 而那两种都表现为"提醒响两遍"这种没有任何错误信息的形式。这一格与 IndexedDB 那条（idb- 前缀那份）
 * 断同一批事实 —— 契约套件本来就是这个形状，白捡两端一致性。
 */
const TABLE = 'notified_keys'

describe('notified_keys 的登记完整性', () => {
  it('在 LOCAL_ONLY_TABLES 里，列 = key + at，三处登记一处不缺', () => {
    expect(LOCAL_ONLY_TABLES).toContain(TABLE)
    expect(tableColumns[TABLE as keyof typeof tableColumns]).toEqual(['key', 'at'])
    expect(Object.keys(LOCAL_TABLE_DDL)).toContain(TABLE)
    expect(WRITE_REQUIRED_COLUMNS[TABLE as keyof typeof WRITE_REQUIRED_COLUMNS]).toEqual(['key'])
    expect(IDB_STORES.find((s) => s.name === TABLE), 'IDB 侧没登记：读会得到 undefined').toBeDefined()
  })
  it('SQLite 侧真建得出这张表并能按 key 幂等覆盖', async () => {
    const file = makeTempDbFile()
    const a = await openSqliteAdapter({ file, userId: 'u1' })
    await a.putLocal(TABLE, { key: 't1|100', at: 123 })
    await a.putLocal(TABLE, { key: 't1|100', at: 456 })
    expect(await a.getLocal(TABLE, 't1|100')).toEqual({ key: 't1|100', at: 456 })
    a.close()
  })
})
```

- [ ] **Step 2: 跑它确认红** — Run: `npx vitest run --project core-node packages/core/test/notified-keys.test.ts`；Expected: FAIL，`LOCAL_ONLY_TABLES` 里没有 `notified_keys`。

- [ ] **Step 3: 三处登记 + 本地读写口子**

```ts
// columns.ts
export type LocalTable = 'meta' | 'sync_log' | 'notified_keys'
export const LOCAL_ONLY_TABLES = ['meta', 'sync_log', 'notified_keys'] as const satisfies readonly LocalTable[]
// tableColumns 里给 LOCAL 表补一行：notified_keys: ['key', 'at']（若现有形状是"只列同步表"，
// 那就照 sync_log 那一行的既有形状加，别改形状 —— 落地时先读 columns.ts 全文再决定。）
```

```ts
// storage/schema.ts 的 LOCAL_TABLE_DDL 里加一条（照 sync_log 那条的写法：IF NOT EXISTS + 主键 + 索引）
  notified_keys: `CREATE TABLE IF NOT EXISTS notified_keys (
    key TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  );`,
// LOCAL_INDEXES（或 sync_log 索引所在的那个数组）里加：
  'CREATE INDEX IF NOT EXISTS idx_notified_keys_at ON notified_keys(at);',
// IDB_STORES 里加：{ name: 'notified_keys', keyPath: 'key', indexes: [] }
// WRITE_REQUIRED_COLUMNS 里加：notified_keys: ['key']
```

> `getLocal/putLocal` 若今天的 `StorageAdapter` 契约里没有（`meta`/`sync_log` 走的是别的口子），**不要新造第三种口子**：沿用 `meta` 用的那一对（`readMeta/writeMeta` 或 `rawPut`），并把它在 `storage/adapter.ts` 的契约里写明"`notified_keys` 与 `sync_log` 同为本地表，走同一对本地方法"。落地时先 `grep -n "sync_log" packages/core/src/storage/*.ts` 看那两条走的是哪扇门，跟着走。

- [ ] **Step 4: IndexedDB 那一腿**

```ts
// packages/core/test/idb-notified-keys.test.ts —— 名字带 idb- 才会落 core-idb 腿（vitest.config.ts 的 IDB_PATTERNS）
import { describe, expect, it } from 'vitest'
import { openIdbAdapter } from '../src/storage/idb.js'

describe('notified_keys（IndexedDB 侧）', () => {
  it('store 建得出来、按 key 覆盖、跨 reopen 读得回', async () => {
    const a = await openIdbAdapter({ name: 'tupor-test-notified', userId: 'u1' })
    await a.putLocal('notified_keys', { key: 't1|100', at: 1 })
    await a.putLocal('notified_keys', { key: 't1|100', at: 2 })
    expect(await a.getLocal('notified_keys', 't1|100')).toEqual({ key: 't1|100', at: 2 })
  })
})
```

- [ ] **Step 5: 跑两腿到绿**

Run: `npx vitest run --project core-node packages/core/test/notified-keys.test.ts && npx vitest run --project core-idb packages/core/test/idb-notified-keys.test.ts`

- [ ] **Step 6: 压缩顺带清理（不新开定时器）**

在 `storage/queue.ts` 既有的快照压缩入口里加一步：`DELETE FROM notified_keys WHERE at < now - 30 * 86_400_000`，并把"压缩一次之后 31 天前的键不在了"写成用例断言（`packages/core/test/snapshot-compaction.test.ts` 若已存在就加进去；不存在则新建，测试数据用现有的 5000 行阈值那条）。

- [ ] **Step 7: 变异三处**（各红点名）：把 `IDB_STORES` 那条删掉 → 第一条登记用例红；DDL 里删掉 `PRIMARY KEY` → SQLite 那条"覆盖"断言红（会变成两行或抛）；`at` 列名写错 → `WRITE_REQUIRED_COLUMNS` 那条红。

- [ ] **Step 8: 提交** `git commit -m "feat(core): notified_keys 本地表（两端契约套件登记完整 + 压缩顺带清 30 天）"`

---

### Task 6: 写入口进 `stores/data.ts`：`state.reminders`、`addReminder` / `patchReminder` / `removeReminder`

**Files:**
- Modify: `apps/web/src/stores/data.ts:33-40`（state）、`:93-120`（reload）、`:302-325` 附近（新增三个写入口 + 改期联动接线）、`:480-505`（导入与 purge 时的连带清理）
- Test: `apps/web/test/reminders.test.ts`

- [ ] **Step 1: 写红的用例（先只测"建一条 → 存储有行 + 服务器认"这条主链）**

```ts
import { beforeEach, describe, expect, it } from 'vitest'
import { addReminder, addTask, patchTask, reload, removeReminder, state } from '../src/stores/data.js'
import { loginAndBootstrap, must } from './helpers/identity.js'
import { notificationId } from '@tupor/core'

/**
 * 本期第一批的全部意义在这一格：P1/P4 期间 `reminders` 表、校验、同步全在，
 * 而**没有任何一处界面写得进去**（`grep` 全工程只有注释与回收站墓碑文案）。
 * 没有作者面，手机端无事可通知。
 */
describe('提醒的写入口（spec §6.0 订正的那条旧判断）', () => {
  beforeEach(async () => { await loginAndBootstrap('u1') })

  it('addReminder 之后 state 里有这一条，且行形状过 core 的 validateReminder', async () => {
    const task = await addTask({ title: '带提醒的任务', list_id: must(state.lists[0], '清单').id, due_at: Date.now() + 3_600_000 })
    const r = await addReminder(task.id, { kind: 'at', remind_at: task.due_at! + 60_000 }, 'local')
    expect(state.reminders.filter((x) => x.task_id === task.id)).toHaveLength(1)
    expect(state.reminders[0]!.remind_at).toBe(task.due_at! + 60_000)
    expect(r.channel).toBe('local')
  })

  it('相对型在写入时就展成绝对时刻（之后改 due_at 靠排期重算，不是存着"差多少分钟"）', async () => {
    const task = await addTask({ title: '相对提醒', list_id: must(state.lists[0], '清单').id, due_at: 1_000_000 })
    const r = await addReminder(task.id, { kind: 'before', minutes: 20 }, 'local')
    expect(r.remind_at).toBe(1_000_000 - 20 * 60_000)
  })

  it('没有截止日的任务上建相对提醒 → 中文那句抛到界面上，且不留半条记录', async () => {
    const task = await addTask({ title: '没有到期时间', list_id: must(state.lists[0], '清单').id })
    await expect(addReminder(task.id, { kind: 'before', minutes: 5 }, 'local')).rejects.toThrow(REMIND_NO_DUE)
    expect(state.reminders.filter((x) => x.task_id === task.id)).toHaveLength(0)
  })

  it('第 9 条被拒（上界防误用，也是 QuickAdd 与编辑器共用同一条判据的地方）', async () => {
    const task = await addTask({ title: '挤满提醒', list_id: must(state.lists[0], '清单').id, due_at: 5 })
    for (let i = 0; i < 8; i += 1) await addReminder(task.id, { kind: 'at', remind_at: 1_000_000 + i }, 'local')
    await expect(addReminder(task.id, { kind: 'at', remind_at: 2_000_000 }, 'local')).rejects.toThrow('一条任务最多 8 条提醒')
  })

  it('改 due_at 之后相对型跟着走、绝对型不动（复用 core 的唯一规则源）', async () => {
    const task = await addTask({ title: '会改期', list_id: must(state.lists[0], '清单').id, due_at: 2_000_000 })
    const abs = await addReminder(task.id, { kind: 'at', remind_at: 900 }, 'local')
    const rel = await addReminder(task.id, { kind: 'before', minutes: 10 }, 'local')
    await patchTask(task.id, { due_at: 3_000_000 })
    const after = (id: string) => must(state.reminders.find((x) => x.id === id), '提醒行')
    expect(after(abs.id).remind_at).toBe(900)
    expect(after(rel.id).remind_at).toBe(3_000_000 - 10 * 60_000)
  })

  it('删提醒走墓碑，不硬删（同步表一律软删，spec §6 的地基）', async () => {
    const task = await addTask({ title: '删一条提醒', list_id: must(state.lists[0], '清单').id, due_at: 5 })
    const r = await addReminder(task.id, { kind: 'at', remind_at: 1_000 }, 'local')
    await removeReminder(r.id)
    expect(state.reminders.find((x) => x.id === r.id)?.deleted_at, '软删标记没写上：同步会把它当活行推上去').not.toBeNull()
  })
})
```

- [ ] **Step 2: 跑它确认红** — `npx vitest run --project web apps/web/test/reminders.test.ts`，Expected: `addReminder is not a function` / `state.reminders` undefined。

- [ ] **Step 3: 实现**（要点，逐条落进 `stores/data.ts`，形状照本文件既有的 `addTask`/`patchTask`）

```ts
// state 里加一格（注释同时改掉第 30 行那句"reminders 归 Task 26 的提醒视图"—— 那是从未落地的旧判断）
export const state = reactive<{
  tasks: Task[]; lists: List[]; tags: Tag[]; taskTags: TaskTag[]; reminders: ReminderRow[]
  now: number; tz: string
}>({ tasks: [], lists: [], tags: [], taskTags: [], reminders: [], now: 0, tz: 'UTC' })

/** 相对型的"几分钟"存这里（本地表，不参与同步）：`reminders.remind_at` 永远是展平后的绝对值。 */
const SPEC_KEY = 'reminder-specs'

export async function addReminder(taskId: string, spec: ReminderSpec, channel: ReminderChannel): Promise<ReminderRow> {
  const task = await byId('tasks', taskId)
  if (task === undefined || task.deleted_at !== null) throw new Error('任务不存在')
  const live = state.reminders.filter((r) => r.task_id === taskId && r.deleted_at === null)
  if (live.length >= REMINDERS_PER_TASK) throw new Error(`一条任务最多 ${String(REMINDERS_PER_TASK)} 条提醒`)
  const at = clock()
  const remindAt = expandReminderSpec(spec, task.due_at)          // 相对型没截止日 → 抛 REMIND_NO_DUE
  const row = commitReady<ReminderRow>({
    id: uuidv7(at), user_id: requireUserId(), rev: 0, client_updated_at: at, updated_at: at, deleted_at: null,
    task_id: taskId, remind_at: remindAt, delivered_at: null, channel,
  })
  await writeSpec(row.id, spec)
  return commit('reminders', row, state.reminders)
}

/** 改期联动：**唯一入口**是 core 的 `rescheduleReminders`；这里只做"读形状 → 写回 → 排一次闹钟"。 */
async function rescheduleForTask(taskId: string, oldDue: number | null, newDue: number | null): Promise<void> {
  const rows = state.reminders.filter((r) => r.task_id === taskId)
  const changed = rescheduleReminders(rows, { oldDue, newDue, specOf: readSpec, now: clock() })
  for (const r of changed) await commit('reminders', r, state.reminders)
}
```

`patchTask` 里在 `commit('tasks', ...)` 之后加一行 `await rescheduleForTask(id, cur.due_at ?? null, next.due_at ?? null)`；`writeSpec/readSpec` 走 `notified_keys` 同一扇门（本地表，见 Task 5 的最后一注），键 `spec|<id>`。`reload()` 的 `Promise.all` 里加 `reminders` 一次读；`purgeTrash()` / `applyImport` 里对 `reminders` 的处理照 `task_tags` 那一段写（**跟着任务一起清，不留孤儿行**，spec §6.1 的"已完成/已删除不参与排期"才有意义）。`index.ts` 侧导出 `ReminderRow`/`ReminderSpec`/`REMIND_NO_DUE` 等（Task 1–5 已建）。

- [ ] **Step 4: 跑绿 + 全门禁四件套**（`npm test`、`typecheck`、`lint`、`build`）

- [ ] **Step 5: 变异四处**：`REMINDERS_PER_TASK` 判断改成 `>` → 第 4 条用例红；相对型不展平（把 `expandReminderSpec` 换成 `task.due_at ?? 0`）→ 第 2 条红；`patchTask` 里不接线 → 第 5 条红；`removeReminder` 走硬删 → 第 6 条红。

- [ ] **Step 6: 提交** `git commit -m "feat(web): 提醒的写入口与改期联动（订正 §6.0 那条『提醒链路已存在』的旧判断）"`

---

### Task 7: 服务器认这批行（含 `channel='push'` 的 `delivered_at` 拒改）

**Files:**
- Modify: `apps/server/src/repos/sync.ts`（push 判定处）
- Test: `apps/server/test/reminders-sync.test.ts`

- [ ] **Step 1: 写红的用例**

```ts
import { describe, expect, it } from 'vitest'
import { startTestServer } from './helpers/test-server.js'
import { reminderPush, pushRows } from './helpers/push-body.js'

/**
 * 两条判据，都是"服务器把状态交给最不可控的一方"这一格的守门（spec R-P3-5）：
 * ① 客户端提交的 `reminders` 行要真能落库（本期第一次有界面会写它）；
 * ② `channel='push'` 的行里 `delivered_at` 是**服务器的台账**，客户端改 → 该行 rejected，
 *    因为手机离线时本地那行还是 NULL，同步上来会把服务器已发的记录复活 → 重复推送。
 * `local` 通道不动这条：那是端上自己的 `notified_keys` 的事。
 */
describe('reminders 的服务器侧', () => {
  it('一条正常的提醒行被接受并落库，pull 再读回来一致', async () => {
    const srv = await startTestServer({ /* 既有形状 */ })
    const r = await srv.fetchJson('/api/sync/push', { method: 'POST', body: { rows: [reminderPush()] } })
    expect(r.body).toMatchObject({ ok: 1, rejected: [] })
    const got = pushRows(await srv.fetchJson('/api/sync/pull?since=0'))
    expect(got.filter((x) => x.table === 'reminders')).toHaveLength(1)
    await srv.close()
  })

  it('push 通道的 delivered_at 被客户端改动 → 该行 rejected + 中文原因', async () => {
    const srv = await startTestServer({})
    await srv.fetchJson('/api/sync/push', { method: 'POST', body: { rows: [reminderPush({ channel: 'push', delivered_at: 111 })] } })
    const r = await srv.fetchJson('/api/sync/push', { method: 'POST', body: { rows: [reminderPush({ channel: 'push', delivered_at: 222 })] } })
    expect(JSON.stringify(r.body), '客户端把服务器的投递台账改了还成功：那是重复推送的入口').toContain('delivered_at 由服务器记录')
    expect(r.body.ok).toBe(0)
    await srv.close()
  })

  it('local 通道的 delivered_at 仍然由端上说了算（不许把这条规则扩到 local）', async () => {
    const srv = await startTestServer({})
    const r = await srv.fetchJson('/api/sync/push', { method: 'POST', body: { rows: [reminderPush({ channel: 'local', delivered_at: 333 })] } })
    expect(r.body).toMatchObject({ ok: 1 })
    await srv.close()
  })
})
```

- [ ] **Step 2: 跑红**（第 2 条现在会 `ok:1` —— 服务器把客户端给的 `delivered_at` 照收，那就是重复推送的入口）。

- [ ] **Step 3: 实现**：在 `repos/sync.ts` 的 push 判定里，`table === 'reminders' && row.channel === 'push'` 时，与库内 `delivered_at` 比对，不同则 `rejected: [{ id, code: 'IMMUTABLE_FIELD', message: 'delivered_at 由服务器记录，客户端不许改（push 通道）' }]`，**不写这一行**（其它列同批拒，别做"部分接受"—— 一半进一半不进比全不进更难查）。

- [ ] **Step 4: 跑绿 + 变异**（把 `channel === 'push'` 去掉 → 第 3 条红；把 reject 改成"悄悄把 delivered_at 覆盖成库内值再收" → 第 2 条红，因为它断的是 `ok:0`）。

- [ ] **Step 5: 提交** `git commit -m "feat(server): push 通道的 delivered_at 是服务器台账（客户端改 → 整行 rejected）"`

---

### Task 8: 编辑器那块界面 + 徽章 + QuickAdd 的 `@` 语法糖

**Files:**
- Create: `apps/web/src/components/ReminderEditor.vue`
- Modify: `apps/web/src/components/TaskEditor.vue`、`apps/web/src/components/TaskRow.vue`（或 `DueText.vue`，取徽章实际该落的那一个）
- Modify: `apps/web/src/lib/quickadd.ts`
- Test: `apps/web/test/reminder-ui.test.ts`、`apps/web/test/quickadd.test.ts`（改）、`apps/web/e2e/app.spec.ts`（加 1 格）

- [ ] **Step 1: 组件用例（先红）**

```ts
// apps/web/test/reminder-ui.test.ts（节选；完整四格都在这个文件里）
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ReminderEditor from '../src/components/ReminderEditor.vue'
import { state } from '../src/stores/data.js'

/**
 * 三条不许商量的形状：① 空态有中文一句；② email 那一格**置灰 + 写明原因**（勾了什么都不会发生的复选框是骗人）；
 * ③ 徽章只在"有未响提醒"时出现（响过的还挂着铃铛，用户会以为还要提醒它）。
 */
describe('ReminderEditor', () => {
  it('没有提醒时空态是那句中文，而不是空白一块', () => {
    const w = mount(ReminderEditor, { props: { dueAt: 1_000_000, reminders: [] } })
    expect(w.text()).toContain('还没有提醒')
  })
  it('email 通道 disabled 且带"依赖服务器 SMTP 配置"这句话', () => {
    const w = mount(ReminderEditor, { props: { dueAt: 1_000_000, reminders: [] } })
    const email = w.get('[data-channel="email"]')
    expect(email.attributes('disabled')).toBeDefined()
    expect(w.text()).toContain('邮件提醒暂未开通')
  })
  it('徽章：有未响提醒才出现，内容带条数；全响过之后不出现', () => { /* 断 [data-test="reminder-badge"] 的 text 与存在性 */ })
})
```

- [ ] **Step 2: QuickAdd 语法糖用例（三种形状各建一条 `local` 提醒，且 UTC 对得上）**

```ts
  it('@18:30 / @明天 9 / @+20m 各建一条 local 提醒，绝对时刻按账号时区算', async () => {
    const parsed = parseQuick('@18:30 买牛奶', { tz: 'Asia/Shanghai', now: DAY_2026_10_05_T00_00Z })
    expect(parsed.title).toBe('买牛奶')
    expect(parsed.reminders).toEqual([{ kind: 'at', remind_at: expect.any(Number) }])
    // 判据用 core 的时区函数反算，别把期望的 epoch 写死成"我当时手算的那个值"。
    expect(dayKeyInTz(parsed.reminders[0]!.remind_at, 'Asia/Shanghai')).toBe('2026-10-05')
    expect(wallPartsInTz(parsed.reminders[0]!.remind_at, 'Asia/Shanghai').minute).toBe(30)
  })
  it('@+20m 是相对"现在"，与 due_at 无关：改期不该把它挪走（展平成 at 型）', async () => {
    const parsed = parseQuick('@+20m 喝水', { tz: 'UTC', now: 1_000_000 })
    expect(parsed.reminders).toEqual([{ kind: 'at', remind_at: 1_000_000 + 20 * 60_000 }])
  })
```

落点：`apps/web/src/lib/quickadd.ts` 的那一条正则串里加 `|@(\\+?\\d{1,4}m|\\d{1,2}:\\d{2}|明天 ?\\d{1,2})` 一档，`Kind` 加 `'remind'`，**解析结果只进 `parsed.reminders`**，写入由 `stores/data.ts` 的装配层做（与 `!3`/`#家` 同一处、同一个"只解析不写入"的纪律）。

- [ ] **Step 3: e2e 那一格（真浏览器里建一条提醒并刷新，徽章还在）**

```ts
  test('提醒的作者面：编辑器加一条 → 徽章出现 → 刷新之后还在（服务器真落库）', async ({ page }) => {
    await login(page)
    const title = unique('带提醒的任务')
    await addTask(page, title)
    await page.getByRole('button', { name: '提醒' }).first().click()
    await page.getByLabel('提前分钟').fill('5')
    await page.getByRole('button', { name: '保存' }).click()
    await expect(taskRow(page, title).locator('[data-test="reminder-badge"]')).toBeVisible()
    await waitSynced(page)
    await page.reload()
    await expect(taskRow(page, title).locator('[data-test="reminder-badge"]')).toBeVisible()
    expect(await pullCount(page, 'reminders'), '徽章只是本地态：刷新还在不代表服务器有这一行').toBeGreaterThan(0)
  })
```

（`pullCount(page, table)` 走既有的 `waitServerRows`/`pullTasks` 那一族；沿用它的判据纪律："等服务器落数不能只 `waitSynced`"。）

- [ ] **Step 4: 跑三处到绿**（`--project web` 两文件 + `npx playwright test --grep 提醒的作者面`）

- [ ] **Step 5: 变异四处**：徽章条件从"有未响"改成"有任何" → 第 3 条组件用例红；email 去掉 `disabled` → 第 2 条红；`@18:30` 的解析按机器时区算（去掉 `tz` 注入）→ QuickAdd 那条用 `dayKeyInTz` 反算的用例红；e2e 里删掉 `waitServerRows` 那一步 → 最后一格红。

- [ ] **Step 6: 提交** `git commit -m "feat(web): 提醒编辑器 + 徽章 + QuickAdd 的 @ 语法糖"`

---

## 批 2：服务端推送（CORS + Web Push + SW 接收）

出口判据（spec §10 批2）：`smoke:push` 在假 endpoint 上收到**可解密的 `aes128gcm`** 载荷且 VAPID 头正确；`push_opt_in=false` 时一条都不发；`ALLOWED_ORIGINS` 空 = 一个 CORS 头都不发；CSP 那条 `connect-src 'self'` 有断言说"它不影响 apk"。

### Task 9: `ALLOWED_ORIGINS` —— 六处联动的第一个（新环境变量）

**Files:**
- Modify: `apps/server/src/config.ts`（第 14 个键）
- Modify: `deploy/.env.example`、`apps/server/.env.example`、`docs/DEPLOY.md` §2（表 + 标题键数）
- Test: `apps/server/test/config.test.ts`（改）、`apps/server/test/env-surface.test.ts`（自动覆盖）

- [ ] **Step 1: 写红的用例**

```ts
  it('ALLOWED_ORIGINS：逗号分隔、去空白去重、缺省空数组（空 = 一个 CORS 头都不发）', () => {
    expect(loadConfig(GOOD).allowedOrigins).toEqual([])
    expect(loadConfig({ ...GOOD, ALLOWED_ORIGINS: ' https://a.test,https://a.test , ' }).allowedOrigins)
      .toEqual(['https://a.test'])
    expect(loadConfig({ ...GOOD, ALLOWED_ORIGINS: '*,https://a.test' }).allowedOrigins,
      '通配是 SSRF 之外的第二个大门口：白名单不许出现 *').not.toContain('*')
  })
```

- [ ] **Step 2:** 跑红 → 实现（`originList(raw, 'ALLOWED_ORIGINS')`，丢掉不合规的条目并**打一句中文警告**，与 PORT 那格同口径）→ 三处样例与 §2 表补行（**表标题键数 +1，`validate-env-surface` 会盯着**）→ 跑绿。
- [ ] **Step 3:** 变异：去掉去重 → 第 2 断言红；允许 `*` → 第 3 断言红；只改 `config.ts` 不改 §2 表 → `deploy-md:table-covers-config` 红（这条不用手写，跑 `verify:deploy` 即可看到）。
- [ ] **Step 4: 提交** `git commit -m "feat(server): ALLOWED_ORIGINS（缺省空 = 不发 CORS 头，通配一律拒绝）"`

### Task 10: CORS 中间件 + "CSP 不影响 apk"这条认知钉住

**Files:** Create `apps/server/src/middleware/cors.ts`；Modify `apps/server/src/app.ts`（挂载位：**在 `securityMiddlewares` 之前**，理由写进注释）；Test `apps/server/test/cors.test.ts`

- [ ] **Step 1: 写红的用例（四条，逐条都是"少挂一层就静默不对"的那种）**

```ts
describe('CORS（apk 的 Origin 是跨源的）', () => {
  it('白名单命中：回精确 Origin + Vary: Origin + 允许 Authorization/Content-Type', async () => {
    const srv = await startTestServer({ allowedOrigins: ['https://localhost'] })
    const r = await srv.raw('/api/health', { headers: { origin: 'https://localhost' } })
    expect(r.headers.get('access-control-allow-origin')).toBe('https://localhost')
    expect(r.headers.get('vary')).toContain('Origin')
  })
  it('白名单为空 → 一个 CORS 头都不发（Web 同源部署行为一字不改）', async () => {
    const srv = await startTestServer({})
    const r = await srv.raw('/api/health', { headers: { origin: 'https://evil.test' } })
    expect(r.headers.get('access-control-allow-origin'), '缺省就发头 = 任何网页都能带 Bearer 打我们').toBeNull()
  })
  it('OPTIONS 预检：命中白名单回 204 + 允许的头；不在白名单回 405 而不是放行', async () => {
    /* 两条断言，中间别加 expect(…).not 以外的宽松判断 */
  })
  it('CSP 那条 connect-src 与 CORS 是两件事（写下来免得下一个人去改 CSP）', async () => {
    const srv = await startTestServer({ allowedOrigins: ['https://localhost'] })
    const r = await srv.raw('/api/health', { headers: { origin: 'https://localhost' } })
    expect(r.headers.get('content-security-policy')).toContain("connect-src 'self'")
    expect(r.headers.get('access-control-allow-origin')).toBe('https://localhost')
  })
})
```

- [ ] **Step 2:** 实现 `corsMiddleware(deps)`：精确匹配（**不做前缀、不做通配**，spec §12）、命中才发头、`Vary: Origin` 无条件发（不 Vary 会让缓存把 A 的响应给 B）。
- [ ] **Step 3:** 变异：`startsWith` 匹配 → 第 2 条红（`https://localhost.evil.test` 会命中）；把 `Vary` 去掉 → 第 1 条红；CORS 挂到 `securityMiddlewares` **之后**不影响本用例，所以额外加一条"错误页与 404 也带 CORS 头"的断言（挂错顺序时那条红）。
- [ ] **Step 4: 提交** `git commit -m "feat(server): 精确白名单的 CORS（缺省不发头），并钉住 CSP≠CORS 这一对"`

### Task 11: VAPID 生成工具 + 三个环境变量

**Files:** Create `tools/make-vapid.mjs`、`tools/README.md`（加一行）、Modify 两份 `.env.example` + §2 表（3 键）；Test `apps/server/test/vapid.test.ts`

- [ ] **Step 1:** 用例先红：`node tools/make-vapid.mjs` 的输出三行能贴进 `.env`，公钥是 base64url 的未压缩 P-256 点（65 字节、`0x04` 开头），私钥是 PKCS#8 DER 的 base64url；**同一句命令重跑两次给出不同密钥对**（不是硬编码）。
- [ ] **Step 2:** 实现（`crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })` + `createPublicKey({format:'jwk'})` 取 `x/y` 拼 `0x04||x||y`，再 base64url）。
- [ ] **Step 3:** 断言里把"私钥不出现在 stdout 之外的任何地方"写死：工具**只打印**，不写文件；`grep -rn "VAPID_PRIVATE_KEY" apps/server/src` 只允许 `config.ts` 一处读、`push/` 一处用。
- [ ] **Step 4:** 变异：把压缩点写成 `0x02` 前缀 → 长度/前缀断言红。
- [ ] **Step 5: 提交** `git commit -m "feat(tools): make-vapid.mjs —— 自建 VAPID 密钥（打印成品，不落盘）"`

### Task 12: `push_subscriptions` / `devices` / `users.push_opt_in` 的读写与四个端点

**Files:** Create `apps/server/src/repos/push.ts`、`src/routes/push.ts`；Modify `src/db/migrations.ts`（新迁移：两张表 + `users.push_opt_in`）、`src/routes/me.ts`（PATCH 加 `push_opt_in`）、`src/routes/sso.ts`（登录/refresh 顺带打点 `devices.last_seen_at`）；Test `apps/server/test/push-subscribe.test.ts`、`apps/server/test/devices.test.ts`

- [ ] **Step 1: 写红的用例（安全清单那三条全在这里）**

```ts
describe('POST /api/push/subscribe', () => {
  it('正常订阅 → 200 + 幂等 upsert（同一 endpoint 两次只有一行）', async () => { /* 行数断言 */ })
  it('endpoint 不是 https（或非测试白名单的 http）→ 400 中文，且不入库（这是 SSRF 门口）', async () => {
    for (const bad of ['http://evil.test/x', 'file:///etc/passwd', 'gopher://127.0.0.1:1', 'https://169.254.169.254/']) {
      const r = await srv.fetchJson('/api/push/subscribe', { method: 'POST', body: { endpoint: bad, keys: KEYS } })
      expect(r.status, bad).toBe(400)
    }
    expect(rows('push_subscriptions')).toHaveLength(0)
  })
  it('生产配置下 localhost / 10.0.2.2 白名单不生效（只在 test/dev 允许 http）', async () => { /* NODE_ENV=production 那一台服务器 */ })
  it('订阅数上限 20，第 21 个 409 + 中文；别人的订阅 id 一律 404（越权结构性注入）', async () => { /* 两条 */ })
})
describe('POST /api/push/unsubscribe', () => {
  it('删不掉的一律回 ok（幂等：410/404 都不该让端上重试打邻居）', async () => { /* */ })
})
describe('PATCH /api/me 的 push_opt_in', () => {
  it('它是推送总开关：置 false 之后 dispatcher 一行都不出队', async () => { /* Task 14 的联测在此断 */ })
})
```

- [ ] **Step 2:** 迁移写法照 `migrations.ts` 既有的 `user_version` 递增形状；两张表都带 `UNIQUE(user_id, endpoint)` 与每用户上限的计数查询。
- [ ] **Step 3:** 跑绿 + 变异四处（去掉 scheme 校验 → 第 2 条红；上限改成 `<` → 第 4 条红；`WHERE user_id` 漏掉 → 越权那格红；`NODE_ENV` 判断反了 → 第 3 条红）。
- [ ] **Step 4: 提交** `git commit -m "feat(server): 推送订阅与设备注册（endpoint 白名单 + 每用户上限 + push_opt_in 总开关）"`

### Task 13: `channels.ts` —— 窄接口、`webpush` 真实现、`vendor-kit` 显式 no-op

**Files:** Create `apps/server/src/push/channels.ts`；Test `apps/server/test/push-channels.test.ts`

- [ ] **Step 1:** 用例：接口形状 `{ name, send(target, payload): Promise<{ ok: true } | { ok: false; retryable: boolean; error: string }> }`；`channels` 数组里恰好 `['webpush','vendor-kit']`；`vendor-kit.send()` **不发包**、只回 `{ ok: true, skipped: 'vendor-kit 未接入' }` 并由调用方打一条 warn；断言"`vendor-kit` 不产生任何网络请求"（用一个假的 fetch 计数）。
- [ ] **Step 2:** 实现 `webpush`：`web-push` 的 `setVAPIDKeys` 在启动时一次性注入（**私钥不进日志**：错误对象里 `VAPID_PRIVATE_KEY` 出现即测试失败），`Content-Encoding` 由库给（断言在 Task 14 的解密那步量，不在这里靠读代码判断）。
- [ ] **Step 3:** 变异：给 `vendor-kit` 塞一个真 fetch → 计数断言红；把 `skipped` 文案删掉 → 日志断言红。
- [ ] **Step 4: 提交** `git commit -m "feat(server): 推送通道可插拔（webpush 真发 + vendor-kit 显式 no-op）"`

### Task 14: `push_outbox` + dispatcher（照 trash-janitor 三条纪律）

**Files:** Create `apps/server/src/push/dispatcher.ts`、`apps/server/src/repos/push-outbox.ts`；Modify `src/index.ts`（启停）、`src/db/migrations.ts`；Test `apps/server/test/push-dispatcher.test.ts`

- [ ] **Step 1: 写红的用例（唯一索引去重 / 5xx 退避 / 410 删订阅 / 台账不信 delivered_at / 时钟异常那一轮不出队）**

```ts
/**
 * dispatcher 的三条纪律是从 `services/trash-janitor.ts` 一字不改继承的：
 * setInterval 不 unref()（忘记 stop() 就让 smoke:entry 红）、intervalMs<=0 只跑一次给测试用、
 * 时钟异常那一轮不出队。第四到第六条才是本期新的：投递台账在服务器侧另有其名。
 */
describe('push dispatcher', () => {
  it('同一条提醒跑两轮只发一次（唯一索引 (user_id,task_id,remind_at,channel) 是唯一去重点）', async () => { /* 假 channel 计数 */ })
  it('5xx → attempts+1，第 6 次放弃并留 last_error（不无限重试打邻居服务器）', async () => { /* */ })
  it('410/404 → 删订阅 + 记账，别再往死订阅发', async () => { /* */ })
  it('客户端把 reminders.delivered_at 清成 NULL 也不复活已发的（台账在 push_outbox）', async () => { /* */ })
  it('push_opt_in=false 的用户一行都不出队（总开关在这里生效，不在界面里）', async () => { /* */ })
  it('intervalMs<=0：跑完一轮就自己停（测试用的那把钥匙，别留定时器）', async () => { /* */ })
})
```

- [ ] **Step 2:** 实现 + 迁移；`apps/server/src/index.ts` 里 `dispatcher = startDispatcher({ intervalMs: config.pushIntervalMs ?? 60_000, ... })`，`finishClose()` 里 `dispatcher.stop()`（顺序：在 `janitor.stop()` 旁边，**在 `db.close()` 之前**）。
- [ ] **Step 3:** 跑绿 + 变异五处（各对应上面五格之一）。
- [ ] **Step 4:** `tools/smoke-entry.mjs` 补一条"忘记 stop 会被自然退出逮住"的既有断言复用（不新写机制）：如果 `index.ts` 少 `stop()`，进程不许自然退出 —— 这一格在 §五 那批已有形状，这里只是确认新定时器**挂进了同一条链**。
- [ ] **Step 5: 提交** `git commit -m "feat(server): push_outbox 权威台账与 dispatcher（三条 janitor 纪律继承）"`

### Task 15: `tools/smoke-push.mjs` —— 假 endpoint + 自解密，判据是"能解出明文且是 `aes128gcm`"

> **R-P3-P（2026-10-05 控制器已在仓库外跑通，冲突时以本块为准；过程见台账 §二"推送那一格的实测"）**
>
> 候选库**不用换**：`web-push@3.6.7`（npmmirror 装得上）产出的就是 `Content-Encoding: aes128gcm`，`supportedContentEncodings={AES_GCM:'aesgcm', AES_128_GCM:'aes128gcm'}`，VAPID 是 `Authorization: vapid t=<JWT>, k=<65 字节>`、`alg=ES256`、`claims.aud` == endpoint 的 **origin**（`aud` 用 origin 而不是整条 URL —— 这条正好是"订阅地址被换走就拒发"的判据落点）。实测到三个会把人骗过去的坑，工具里必须照这个形状写：
>
> 1. **头的偏移**：载荷是 RFC 8188 的 `salt(16) | rs(4, 大端) | keyid_len(1) | keyid(65)`，`rs` 实测 4096。**把 `rs` 当 1 字节读**（最容易顺手写错的那种）会一路解到 GCM 报 `unable to authenticate data`，看着像密钥推错，其实偏移错 —— 先按 `body[20]===65 && body[21]===0x04` 断一下再往下解。
> 2. **明文尾部**：最后一块的定界符是 `0x02`、中间块是 `0x01`，后面跟**补零**（实测有一条 1 字节补零），所以是"从尾部找到那个 0x02 再切"，**不是**"砍掉最后一个字节"。
> 3. **假 endpoint 不能是 `http://` 交给库发**：`sendNotification()` 对明文 http endpoint 直接 `EPROTO ... wrong version number`（它只会拿 https 通道连）。生产 endpoint 永远 https，所以这不是产品缺陷，是夹具约束。两条可行路：用 **`generateRequestDetails()`**（不联网，返回 `{method, endpoint, headers, body}`）取到那份请求再由工具自己 POST 到本地 http 端口；或者自建自签 https 假 endpoint。**选前者**，并顺手断言 `TTL`/`Urgency`/`Topic` 三个头是我们真设过的那几个（Step 3 那句"不承诺没验过的头"照旧成立）。
> 4. 密钥推导按 RFC 8291 §3.4：`secret=ECDH(as_public, ua_private)` → `IKM=HKDF(salt=auth_secret, ikm=secret, info="WebPush: info"||0x00||ua_public||as_public, 32)` → `PRK=HMAC(消息盐, IKM)` → `CEK=Expand(PRK,"Content-Encoding: aes128gcm"||0x00,16)`、`NONCE=Expand(PRK,"Content-Type: application/octet-stream"||0x00,12)`，`nonce` 的计数器只改后 6 字节（单块时不变）。
> 5. **不许**用 `http_ece.decrypt()` 解自己库的产物当判据 —— 那只能证明"同一个实现自洽"，证明不了浏览器收得到。

**Files:** Create `tools/smoke-push.mjs`、`tools/README.md`（加一行）、`package.json`（`smoke:push`）；Test `apps/server/test/docker-deploy.test.ts`（若脚本清单在其中被钉）

- [ ] **Step 1:** 工具形状（大声、无静默 skip，与 `smoke-docker` 同一口径）：起一个本地 http 假 endpoint（`127.0.0.1:0`）→ 用 `web-push` 生成一对订阅密钥 → 直接调 `channels.webpush.send()` → 收下请求头与密文 → **用订阅私钥自己解**（`crypto.diffieHellman` + `HKDF` + `aes-128-gcm`，Node 原生可做，不引新库）→ 断言明文等于送出的 JSON、`Content-Encoding === 'aes128gcm'`、`Authorization` 是 `vapid t=…, k=…` 形状。
- [ ] **Step 2:** 跑它：Expected 第一次就红（库还没配好/键没接），把红的那一行贴进报告。
- [ ] **Step 3:** 通过之后加两条反例断言：`TTL=0` 的头、`urgency` 头不出现（不承诺没验过的头）。
- [ ] **Step 4:** 变异：把 `contentEncoding` 强制成 `'aesgcm'` → 工具红在"解不出明文"（**换库，不换判据**，spec §7.5 原话）。
- [ ] **Step 5: 提交** `git commit -m "feat(tools): smoke-push —— 假 endpoint 上自解密验 aes128gcm + VAPID 头"

### Task 16: Web 端接收 —— SW 的 `push` / `notificationclick` + 订阅接线 + 权限入口

**Files:** Modify `apps/web/public/sw.js`；Create `apps/web/src/lib/reminders.ts`；Modify `apps/web/src/views/SettingsView.vue`；Test `apps/web/test/pwa.test.ts`（加格）、`apps/web/test/push-subscribe-ui.test.ts`

- [ ] **Step 1: 垫片用例（`pwa.test.ts` 那台 `loadSw` 已有真跑形状，加 `pushManager`/`showNotification` 两个垫片）**

```ts
  it('push：页面可见时只更新角标不弹通知（前台抑制，载荷带 silent_if_focused）', async () => { /* 断 showNotification 未被调、setAppBadge 被调 */ })
  it('push：载荷带 tag=tupor-<task_id>，同一任务的多条通知互相覆盖而不是叠一摞', async () => { /* */ })
  it('notificationclick：已有窗口就聚焦，没有才 openWindow 到 data.deep', async () => { /* */ })
  it('数据不是我们拼的 HTML：payload 里带 <script> 也只是字符串（没有 HTML 就没有 XSS 面）', async () => { /* */ })
```

- [ ] **Step 2:** 实现 SW 两 handler；`lib/reminders.ts` 的订阅动作分三类中文失败（无权限 / 非安全上下文 / 浏览器不支持），**且 apk 模式下不注册**（判据：`isNativePlatform()` 为真时一次 `pushManager.subscribe` 都不调 —— 手机会响的原因是闹钟，不是推送）。
- [ ] **Step 3:** 设置页那一颗按钮的文案含"关掉也不影响手机端闹钟提醒"。
- [ ] **Step 4:** 变异：去掉前台抑制分支 → 第 1 条红；去掉 `tag` → 第 2 条红；native 判断反了 → 订阅计数红。
- [ ] **Step 5: 提交** `git commit -m "feat(web): SW 接收 Web Push（前台抑制 + tag 去重），设置页权限入口"

---

### 批 2 收尾（每批都做这一步）

- [ ] 九条门禁连跑，`npm test` 与 `test:e2e` 各两遍同数；把数字写进 README §6 与新的 §5.x 快照小节。
- [ ] 台账新开一节记本批的变异凭证与"核过不成立"的指控。
- [ ] `docs/superpowers/plans/` 里本计划若有 R# 订正，改文档不改记忆。

---

## R-P3-V：批3（Task 17–21）派发前证伪（控制器在 HEAD `779bb3d` 逐条 grep 过，2026-10-10）

六个靶点过了一遍。**规则同 R-P3-U：本节与上文批3 任何一句冲突，以本节为准；每条都带证据行号。**

### R-P3-V-1（Task 17）正文 Step 3 的「Expected: 1 passed」不成立
- **缺陷**：Step 1 只往 `projects` 里加一个 `mobile`，**没有 `testMatch`**。今天的 `apps/web/playwright.config.ts:44`
  是 `projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }]`，`testDir: ./e2e` 下现有 `app.spec.ts`（34 条）+ `helpers.ts`。
- **受害者**：`--project=mobile` 会把那 34 条 desktop 用例在 390×844 + 深色 + coarse 下**再跑一遍**（实际会是 35 而不是 1），
  整条 `test:e2e` 从 1.5m 变成约 3m；而 `AppShell.vue:96` 的 `@media (max-width: 767px)` 一生效，
  desktop 那批「侧栏可见 / 快捷键 / 逐屏跳离线」的断言会成片红 —— 实现者求绿最省事的动作是给既有用例加 `test.skip`，
  那就成了本仓禁的「把红改成不测」。
- **处方**：两个 project **各写自己的 `testMatch`**（chromium 用 `/app\.spec\.ts/`，mobile 用 `/mobile\.spec\.ts/`），两条集合不相交；
  desktop 那 34 条**一行都不许改**。同时把顶层 `use.viewport: { width: 1280, height: 800 }`（`:41`）**删掉或注释写明它被 project 级 `use` 覆盖** ——
  R-P3-A 已实测生效值从来是 `devices['Desktop Chrome']` 的 1280×720，那行 800 是「看着像配置其实是死字」。
- **判据**：`mobile.spec.ts` 里一条自证格从 `npx playwright test --list` 的 JSON 现取两个 project 各自的文件集合，
  断它们**不相交**且 mobile 那一侧只含 `mobile.spec.ts`；再断 `--project=mobile` 实跑的条数等于 `--list` 里 mobile 的条数（不写死数字）。
  既有的 R44-3 发现护栏（`e2e/app.spec.ts:68`）断的是 `unitFiles` 为空，与本次计数无关，别顺手改它。
- **变异**：摘掉 mobile 的 `testMatch` → 那条自证格当场红（35≠1），且 desktop 那批开始红；两个症状都要能复现。
- **文档连带**：新增 e2e 用例之后，README §4 与 §6 的 `34 passed` 必须**同一次提交**里改齐 ——
  `readme:scale-numbers-agree` 只比 §4 与 §6 是否同一组数，真数由 `npm run test:e2e` 的输出原文背书。

### R-P3-V-2（Task 18）两个选择器不存在，而真正的洞在抽屉的 `inset`
- **前置而非缺陷**：正文用例用 `[data-test="app-topbar"]` 与 `[data-test="app-shell"]`，而全仓现有 `data-test` 名单里**没有这两个**
  （`AppTopbar.vue`、`AppShell.vue` 都没挂）。必须与实现同一提交补上；好在漏挂会 timeout 响亮地红，不会假绿。
- **缺陷**：正文 Step 2 只把 `max(既有值, var(--safe-top))` 加在 **padding** 上，而 `AppShell.vue:95` 的抽屉是
  `position: fixed; inset: 48px 0 0 auto` —— 那 48px 是写死的顶栏偏移。安全区进了顶栏 padding 而抽屉的 `inset-top` 不动。
  **受害者**：刘海/挖孔机上侧边抽屉从状态栏底下开始画，第一行清单项被状态栏压住，而顶栏自己是好的，所以截图看不出来。
- **处方**：那一格改成 `inset: calc(48px + var(--safe-top)) 0 0 auto`（既有 48 不许丢），注释写明为什么是 `calc` 而不是 padding。
- **判据**：除正文的 padding 断言外，**再加一条**：注入 `--safe-top: 23px` 后抽屉 `getBoundingClientRect().top ≥ 48 + 23`；
  外加「`--safe-top: 0px` 时两者都等于既有值」的反证格。
- **变异**：只改 padding 不改 `inset` → 新加那条红；把 `max()` 换成 `var(--safe-top)` → 正文 Step 3 那条红。
- **不许外推的一句**：apk 上 `env(safe-area-inset-*)` 到底吃不吃得到，取决于 Android 侧 edge-to-edge 有没有开 —— **本机没量过**。
  批3 结束时文档只允许写「Web 端 computed 级已验」，不许写「apk 安全区已验」。

### R-P3-V-3（Task 19）Files 里的 `stores/ui.ts` 是多余的，别去那儿加第二份状态
- **缺陷**：抽屉开合是 `AppShell.vue:26` 的局部 `menuOpen`；`stores/ui.ts` 的导出面是
  `editingId` / `showHelp` / `pendingFocusAdd` / `openEditor`（`:15/:23/:39/:54`），**没有抽屉状态**。
- **受害者**：照正文去 ui.ts 新立一份 `drawerOpen`，外壳与 `AppTopbar` 各读各的，ESC 与遮罩谁先跑决定结果 —— 典型「两处都对、叠起来就坏」。
- **处方**：四件全在 `AppShell.vue` + `AppTopbar.vue` 内做，Files 去掉 `stores/ui.ts`；遮罩**复用仓库既有形状**
  （`ShortcutHelp.vue:12` 的 `Escape` 监听 + `:21` 的 `data-test="help-backdrop"` 那对），不新造第三种遮罩口径。
- **判据要能分辨两条路径**：今天 `AppShell.vue:83` 是 `@click="menuOpen = false"` 挂在 **`AppSidebar` 本身**上，
  「点导航项关」与「点遮罩关」两条都会关 —— ④ 必须断「**点遮罩**后抽屉消失且 `document.activeElement` 回到 burger」，
  不许写成「随便点哪儿都会关」这种两边都真的模糊形状。③（焦点回还）断 `activeElement`，别只断「没报错」。
- **变异**：遮罩 / ESC / 焦点回还 / `aria-expanded` 各摘一件，必须各红在具名那条；
  ESC 那条要额外证「抽屉关着时不留全局 keydown」（关掉后再按 ESC 不许还有处理器挂着 —— 用注册计数或 spy 断）。

### R-P3-V-4（Task 20）正文那条「遍历所有可点元素」会把断言掏空或把排版撑坏
- **缺陷**：Step 1 的选择器是 `button, [role=button], a, input[type=checkbox], input[type=radio]` 全域遍历，
  豁免只有 `data-inline` 与 `getClientRects().length > 0`。本仓今天的形状下会一次红掉一大片
  （`TaskRow` 那批只在 hover/focus 出现的图标按钮仍然有 client rect、清单色点、复选框、快捷键 kbd 之类）。
- **受害者**：两条都坏 —— 要么实现者把断言缩成「挑三个好的量」（**假覆盖**，本仓明令禁止），
  要么给所有按钮无条件 `min-height: 44px`，把桌面端的行密度与顶栏排版撑坏（窄视口没验到，宽视口先炸）。
- **处方**：① `--touch-min` 只在 `@media (pointer: coarse)` 之内生效，桌面档不动；
  ② 断言按**类**遍历（行主点击区 / 顶栏按钮 / 编辑器按钮 / 侧栏清单项 / 开关与复选），
  豁免必须是**显式名单 + 每条一句理由**，不许拿 `getClientRects()` 这类通用过滤当豁免。
- **判据**：README 写的是**实测到的最小值与它属于哪一类**（正文 Step 3 那句保留）；
  并加一条阳性对照：粗指针档下确实有元素是被 `--touch-min` 撑到 ≥44 的（否则「本来全都够大」也算绿）。
- **变异**：摘掉某一类的 `min-height` → 用例红且点名是哪个元素/哪一类；把 `@media (pointer: coarse)` 去掉 →
  必须有一条 desktop 档用例红（否则说明桌面排版根本没人看着）。

### R-P3-V-5（Task 21）两处硬错，照抄就是「分享一条长文本，界面上什么都不发生」
- **① 常量名不存在**：正文 Step 3 写 `LIMITS.taskTitle`。真名是 **`LIMITS.title`**（`packages/core/src/validation.ts:7`：
  `{ title: 500, note: 20000, listName: 50, tagName: 30, color: 20, icon: 20, repeatRule: 50 }`）。
  写成 `LIMITS.taskTitle` 得到 `undefined`，`slice(0, undefined)` **不截断**，超长标题原样往下走，服务端另有 `clean` 那道门会拒
  ⇒ 现场是「点了分享，界面上什么都没发生」。
- **② `share_target` 的 method 正文还写着 `POST`**：R-P3-A2 的修2-12 只进了 brief 的修正节，**没回写计划**。
  SPA 静态只发 GET（`apps/server/src/app.ts:101` 是 `express.static`），POST 落到 `app.ts:108` 那条 JSON 404
  （`{ error: { code: SERVER, message: 接口不存在 } }`），而那条 404 由 `tools/smoke-entry.mjs` 钉着；e2e 是 GET 导航，永远测不到 POST。
  处方：`method: GET` + query 模板 `action: /share-target?title={title}&text={text}&url={url}`。
- **③ 别为一条分享搬整套导入规划器**：正文说「复用 P4 导入的先预告后落库形状」，那套是 `core/importplan.ts` 规划器 + `applyImport` 一次事务
  （为批量与冲突预览存在）。系统分享只有**一条**任务：「先预告」落在同一屏（显示将要建的标题与目标清单），
  落库走 `addTask`（`apps/web/src/stores/data.ts:397`，唯一写路径），**不许新发明第二条写路径**；去重按 `(title, 内容哈希)` 保留。
- **判据**：manifest 用例断 `method === 'GET'` 且 `action` 带 query 模板；一条 e2e 在窄视口 GET 打开 `/share-target` → 确认 →
  清单出现那一行 → `waitServerRows` 之后服务器也有（等法用 `e2e/helpers.ts` 的 `waitServerRows`，不许只 `waitSynced`）；
  超长标题那条断**截断后的长度等于 `LIMITS.title`**，不是「没报错」。
- **变异**：`method` 写回 POST → manifest 用例与那条 e2e 各红一格；`LIMITS.title` 写成 `LIMITS.taskTitle` → 长标题那条红；
  去掉去重 → 同一发分享建两条那条红。

### R-P3-V-6（批3 全批的边界）
- 批3 会碰：`SettingsView.vue`、`AppSidebar.vue`、`pwa.test.ts`、`AppTopbar.vue`、`AppShell.vue`、`tokens.css`、`base.css`、
  `router.ts`、`manifest.webmanifest`、`playwright.config.ts`、`e2e/*`。**不许碰**：`apps/android/**`、`apps/web/src/lib/native-login.ts`、
  `main.ts` 的原生装配段、`apps/server/**`（批4 正在收尾这些）。
- 每加一条 e2e / 每改一处 §4/§6 数字，同一次提交把 README 改齐（见 R-P3-V-1 末段）。
- 批3 出口判据（spec §10）：四格都有 **computed 级**判据；「移动断点已验」这句话第一次允许写进文档，但**只能写 Web 端**。

---

### R-P3-V 的三条自我订正（控制器，2026-10-10，批3 落地后回写 —— 其中两条是车道 B 顶回来的）

**订正①（V-5① 的"受害者"写错了，结论不变）**：我写的是"照 `LIMITS.taskTitle` 会得到 `undefined`，`slice(0, undefined)` 不截断，
超长标题原样往下走 ⇒ 分享一条长文本界面上什么都不发生"。**机制不对**：`packages/core/src/validation.ts:12` 是
`export function clean(s: unknown, max = 100)`，`undefined` 会落到**默认 100**，所以现场是**标题被吃成 100 字**；
而落库那一行另有 `clean(src.title, LIMITS.title)`（`:94`）补刀成 500。
⇒ 结论照旧（必须写 `LIMITS.title`），但**判据落点被这条改了**：只断"库里那行的长度"抓不到这个变异（两边都 ≤500 都合法），
**抓得到的是"预告那一格"的字数**。车道 B 的变异实测原文：`expected 100 to be 500`。

**订正②（V-5② 我自己的处方也有一处错）**：我写的是 `action: /share-target?title={title}&text={text}&url={url}` 那种
`{placeholder}` 模板 —— 那不是规范形状。落地按 W3C 的 `params` **对象**（`apps/web/public/manifest.webmanifest`：
`params: { "title": "title", "text": "text", "url": "url" }`），并由用例钉住 `Object.keys(params)` 恰为三格。
**计划正文 `:1288` 那句 `st.params.some((p) => p.name === 'text')` 是这一节的第三处错**（数组形状），作废。

**订正③（V-2 的测试手段在本仓不可用）**：正文与我 V-2 的处方都写"用 `page.addStyleTag()` 注入非零安全区变量"。
生产 CSP 是 `style-src 'self'`（`apps/server/src/middleware/security.ts:8`，本轮实测），而 e2e 跑的正是生产 dist ——
动态插入的 `<style>` 会被拒。落地改走 CSSOM（`documentElement.style.setProperty`），判据仍是 computed 级且**更严**
（`toBe(23)` 而不是正文的 `≥23`），并把"全 0 反证格"挪到注入**之前**读一次，这样少写一枚 `--safe-*` 声明会当场红。
**教训并入 R-P3-A 那一条**：裁决指向"打算怎么测"时也要先核工具链允不允许，不能只核代码。

**顺带记一条实测到的并发风险（批5 待办）**（**已收，2026-10-11，`#22`**：端口改成在 config 求值时从 `E2E_APP_PORT` 取、缺省 4411、非法当场抛；两条 e2e 已实测可同时跑、各 49 passed 退出码 0。判据与六发变异见 README §9.1 第 22 项与台账 §四十一。原文照留，因为它记的是"为什么当时只能串行"）：两条车道的 e2e 都写死 `E2E_PORT = 4411`（`playwright.config.ts:26`），
而 `apps/server/test/helpers/e2e-stack.ts:81` 的 `app.listen` 跑在 runner 自己的进程里 —— 并发跑整条 e2e 会三次撞上
`EADDRINUSE`。本轮的处置是**串行**；"这枚端口要不要改成向系统要空闲端口"要和批5 的 `smoke-android` 一起定，
不在并回这一刀里顺手改（改它要连 `VITE_API_BASE` 那类构建期烤死的口子一起理，见 `tools/smoke-device-session.mjs` 头部那条相反纪律）。

## R-P3-W：`/auth/native` 的 `state` 口径 —— 控制器拍板（2026-10-10），批5 出口前必须收

### 1. 事实（逐条 grep 到行，两种口径现在同时存在）
- **主车道（`feat/tupor-p1`）**：`apps/server/src/auth/native-state.ts:41-45` 的 `signState` payload 只有 `exp.nonce` 加一层 HMAC；
  `apps/server/src/routes/auth-native.ts:96` 由**服务器自己签**，`:129` 把同一枚原样回显进 fragment；
  端上 `apps/web/src/lib/native-login.ts` **没有任何可比对的值**。
  ⇒ 计划 Task 24 判据①「`state` 不匹配 → 不落 token」在这一侧**无处可校**（台账 §十五 记过这件事，一直没裁决）。
- **桌面车道（`feat/tupor-p2`）**：形状相反 —— 端上生成并暂存（`apps/desktop/src/main/main.ts:227-228` 的 `expectedState`），
  fragment 必须带 `state`（`deep-link.ts:36/:40`，缺就说人话拒），回来做**定长异或比对**（`deep-link.ts:48-52`）；
  服务器那侧 `apps/server/src/routes/native.ts:66-68` 无 `state` 直接不给深链。

### 2. 威胁与判定
`native-state.ts:14-20` 那条注释把签名/一次性/过期挡的东西写得很清楚：**网络侧伪造与重放**。
它挡不住 §十五 描述的那个形状 —— 第三方应用自己走完一遍 `start`/`callback`，拿到**它自己账号**的合法 `state` 与 token，
再把这条深链递给受害者的设备：签名有效、 nonce 未用过、没过期，主车道那侧**没有任何一环会说"这不是我发起的那一次登录"**。
后果是设备被登到别人账号上，界面上毫无异常（本机凭据不泄露，但清单里从此是别人的数据）。
**结论：主车道那版没有闭合这条；端上生成 + 本地暂存 + 回来比对（P2 那版）才闭合。**

### 3. 裁决：合并后只允许一种口径 = 端上生成 `nonce`、本地暂存、回来比对
主车道不是重写，是**加一环**：
1. `GET /auth/native/start` 收端上传来的 `nonce`（长度与字符集要有界，过 `core` 的 `clean`，不许自己再写一份清洗）；
2. 把它**编进签名 payload**（`signState(secret, now, clientNonce)` → payload 变 `exp.nonce.clientNonce`），
   校验顺序是"签名 → 过期 → 一次性 → clientNonce 一致"，任何一步不过都不发深链；
3. fragment 里回显的是 **`clientNonce`**（不是那串签名，签名进设备没有意义还会污染日志口径）；
4. 端上在发起那一跳**之前**把 `nonce` 存进内存 + `TuporSecureStore` 的一份 pending 记录（它必须活过系统浏览器那一趟，
   而"活过 force-stop"不是要求：进程被杀之后重发一次 `start` 就行，界面上写这句人话）；
   收到深链先比对，**不等就整条丢弃**，不许"照旧落 token 但记一句警告"。

### 4. 判据与变异（派发时照抄进 brief）
- ① 带正确 `nonce` 的深链 → 落 Keystore：`smoke:deeplink` 现有 ⑧ 那格形状不动，只是 fragment 多一个字段；
- ② 带**陌生 `nonce`** 的深链（工具自己造一条签名合法、`nonce` 不是应用发出去的那枚）→ **不落盘**、停在 `/login` 且有一句中文；
- ③ 同一枚 `nonce` 用过即作废：第二条同 `nonce` 的深链被拒；
- ④ 服务端用例：`start` 带超长/非法字符的 `nonce` → 400，且错误体 `code` 只能从**已定的那一档**里取
  （R20 / R24-2 的墙口径 —— 新造一个 code 等于给客户端添一面它不知道怎么消失的墙）。
- **变异**：把端上比对改成恒真 → ② 必红；把回显改回签名串 → ① 必红；把"消费掉 `nonce`"那步去掉 → ③ 必红。

### 5. 并回时的两条硬要求
1. 两条车道**都往 `app.ts` 同一个 `/auth/native` 前缀挂路由**（主车道 `app.ts:95`，桌面车道 `app.ts:77`）。
   合并只能留**一个**路由器（按本节形状）；桌面那个 `GET /auth/native` 要么并成 `callback` 的别名、要么删 ——
   **两种口径共存是最坏结果**：同一个前缀两条链，谁先匹配取决于挂载顺序，测试全绿而生产行为由装配顺序决定。
2. 桌面侧 `apps/desktop/src/main/main.ts:227` 用 `new URL()` 取 `state`。§十六 已经实测过非特殊 scheme 的 `//auth`
   在不同引擎里结果不同（apk 的 WebView Chrome 113 给 `host="" / pathname="//auth"`，jsdom/whatwg-url 给 `host="auth"`；
   **2026-10-10 在同一台模拟器上复量，WebView 升到 Chrome/153.0.8010.57 后 `new URL` 改回给 `host='auth'、pathname=''` ——
   两代引擎给过相反答案，结论加强：按 host 判跨版本不可靠**）。
   合并后桌面必须改用与 `apps/web/src/lib/native-login.ts` 同一套**按 `#` 手工拆**的写法，
   否则这一格会在某个 Electron/Chromium 版本上"静默收不到 state"，症状与 §十六 那格一模一样。

### 6. 边界
- 依赖 `native-login.ts` 与 `auth/native-state.ts`，与批3 在飞的文件不相交 ⇒ **等批3 落地后单独派**，别并进批3。
- 界面与文档要写实话：可以说"登录回跳会核对这一次登录的编号"，**不许**写成"能防任意第三方登录"
  （它防的是"把别人账号的会话塞进这台设备"，防不住用户自己在恶意站点上主动点开的完整登录流程）。

## 批 3：手机端界面补齐 + 移动 e2e project

出口判据（spec §10 批3）：移动 project 绿且**量到 ≥44px 的实测数字**（写进 README，不许写"约 44px"）；`env(safe-area-inset-*)` 生效由 computed padding 断言；抽屉能被 ESC 关掉。

### Task 17: 移动 project 先落地（后面四格全靠它当观测面）

**Files:** Modify `apps/web/playwright.config.ts`；Test `apps/web/e2e/mobile.spec.ts`（新建）

- [ ] **Step 1: 加 project（一次加两处，缺一个就会"看着启了其实没跑"）**

```ts
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    // R-P3-7：这四格补齐必须有窄视口的观测面。今天只有一个 1280×800 的 project，
    // "深色只在移动断点跟随系统"此前只由一条断 `data-theme="auto"` **属性存在**的用例守着。
    { name: 'mobile', use: { ...devices['Desktop Chrome'], viewport: { width: 390, height: 844 }, colorScheme: 'dark', isMobile: true, hasTouch: true } },
  ],
```

- [ ] **Step 2: `mobile.spec.ts` 先写一条"这个 project 真的在窄视口 + 深色下跑"的自证**（不成立就是配置没生效，而不是界面没问题）

```ts
  test('移动 project 的形状自证（视口 390、深色、coarse pointer）', async ({ page }) => {
    await login(page)
    const got = await page.evaluate(() => ({
      w: window.innerWidth,
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
      coarse: matchMedia('(pointer: coarse)').matches,
    }))
    expect(got.w, `视口不是 390，project 没吃到 viewport：${JSON.stringify(got)}`).toBe(390)
    expect(got.dark, 'colorScheme 没生效：那"深色跟随系统"这一格测的还是浅色环境').toBe(true)
    expect(got.coarse, 'isMobile 没生效：触摸目标那族断言测的是鼠标环境').toBe(true)
  })
```

- [ ] **Step 3:** Run `npx playwright test --config playwright.config.ts --project=mobile`；Expected: 1 passed。其余 desktop 专属格用 `test.skip(testInfo.project.name === 'mobile', '…')` 留在 desktop，理由写注释。
- [ ] **Step 4: 变异**：把 `viewport` 删掉 → 自证格红在"视口不是 390"。
- [ ] **Step 5: 提交** `git commit -m "test(e2e): 加移动视口 project，并自证它真的在 390/深色/coarse 下跑"`

### Task 18: 安全区域（`viewport-fit=cover` 写了但全工程 0 处 `env()`）

**Files:** Modify `apps/web/src/styles/tokens.css`、`base.css`、`src/components/AppShell.vue`、`AppTopbar.vue`、`TaskEditor.vue`；Test `apps/web/e2e/mobile.spec.ts`

- [ ] **Step 1: 写红的用例（用 computed style 断"生效"，不是断"文件里出现过 env()"）**

```ts
  test('安全区：刘海/手势条那一圈真的进了外壳的内边距（viewport-fit=cover 的配套）', async ({ page }) => {
    await login(page)
    // env() 在无安全区的模拟器上算出 0px，所以这里注入一对非零的 CSS 变量，断元素 padding 跟着变 —— 这才叫"吃到"。
    await page.addStyleTag({ content: ':root{--safe-top:23px;--safe-bottom:21px}' })
    const top = await page.locator('[data-test="app-topbar"]').evaluate((el) => Number.parseFloat(getComputedStyle(el).paddingTop))
    expect(top, '顶栏没吃到安全区').toBeGreaterThanOrEqual(23)
    const bottom = await page.locator('[data-test="app-shell"]').evaluate((el) => Number.parseFloat(getComputedStyle(el).paddingBottom))
    expect(bottom, '底栏/抽屉没吃到安全区').toBeGreaterThanOrEqual(21)
  })
```

- [ ] **Step 2:** 实现：`tokens.css` 里 `--safe-top: env(safe-area-inset-top, 0px)` 等四枚；各处 `padding-top: max(<既有值>, var(--safe-top))`（**既有值不许丢**，否则无刘海时反而变窄）。
- [ ] **Step 3:** 再加一条"没有安全区时仍是原来那个值"的断言（`--safe-top:0px` 时 padding 等于既有值）。
- [ ] **Step 4: 变异**：把 `max(...)` 换成 `var(--safe-top)` → 第 3 条红。
- [ ] **Step 5: 提交** `git commit -m "fix(web): 安全区落到外壳/顶栏/编辑器，并用 computed padding 钉住"`

### Task 19: 抽屉的无障碍四件（遮罩、ESC、焦点回还、`aria-expanded`）

**Files:** Modify `apps/web/src/components/AppShell.vue`、`AppTopbar.vue`、`src/stores/ui.ts`；Test `apps/web/test/shell.test.ts`（改）+ `mobile.spec.ts` 一格

- [ ] **Step 1: 四条断言**（① `aria-expanded` 随开合翻转；② ESC 关掉；③ 焦点进抽屉第一个可点、关掉后**回到 burger 按钮**；④ 遮罩点击关闭且遮罩 `aria-hidden="true"`）—— ③ 最容易漏，断 `document.activeElement`，别只断"没报错"。
- [ ] **Step 2:** 实现（ESC 监听挂在开合的 watch 上，抽屉关着时不许留全局 keydown）。
- [ ] **Step 3:** 变异四处，各对应一条断言。
- [ ] **Step 4:** e2e 补"390 视口下点遮罩能关、按 ESC 能关"。
- [ ] **Step 5: 提交** `git commit -m "fix(web): 移动抽屉补遮罩/ESC/焦点回还/aria-expanded"`

### Task 20: 触摸目标量出来（`--touch-min` + e2e 逐类实测，数字进 README）

**Files:** Modify `src/styles/tokens.css`、`AppSidebar.vue`、`AppTopbar.vue`、`TaskEditor.vue`、`SettingsView.vue`；Test `mobile.spec.ts`

- [ ] **Step 1: 写红的用例（遍历"可点元素"这一类，而不是挑三个好的量）**

```ts
  test('每一类可点元素都 ≥44px（实测数字要写进 README，不许写"约 44px"）', async ({ page }) => {
    await login(page)
    const small = await page.evaluate(() => {
      const sel = 'button, [role="button"], a, input[type="checkbox"], input[type="radio"]'
      return [...document.querySelectorAll(sel)]
        .filter((el) => el.getClientRects().length > 0 && !el.hasAttribute('data-inline'))
        .map((el) => {
          const r = el.getBoundingClientRect()
          return { t: (el.textContent ?? el.getAttribute('aria-label') ?? '?').trim().slice(0, 20), h: Math.round(r.height), w: Math.round(r.width) }
        })
        .filter((x) => x.h < 44 || x.w < 44)
    })
    expect(small, `不足 44 的可点元素：${JSON.stringify(small)}`).toEqual([])
  })
```

- [ ] **Step 2:** 实现：`--touch-min: 44px` + `min-height/min-width: var(--touch-min)`。
- [ ] **Step 3:** 跑，把**实际量到的最小值与它属于哪一类**写进 README（这一格是本期"移动 project 落地后才允许在文档里写手机端已验"的那一条）。
- [ ] **Step 4:** 变异：删掉某处 `min-height` → 用例红且点名是哪个元素。
- [ ] **Step 5: 提交** `git commit -m "feat(web): 触摸目标统一 44px（--touch-min），e2e 逐类量并记实测值"`

### Task 21: 安装提示 + manifest 的 `shortcuts` 与 `share_target`

**Files:** Modify `public/manifest.webmanifest`、`src/views/SettingsView.vue`、`AppTopbar.vue`、`src/lib/install-prompt.ts`（新）、`src/views/ShareTargetView.vue`（新）、`src/router.ts`；Test `apps/web/test/pwa.test.ts`（改）、`apps/web/test/install-prompt.test.ts`（新）、e2e 一格

- [ ] **Step 1: manifest 两份清单先写死形状**（用例读文件断，不靠人眼看）

```ts
  it('manifest 里有 shortcuts（今日 / 快速添加）与 share_target（text/plain → /share-target）', () => {
    const m = manifestDoc()
    const shortcuts = manifestArray('shortcuts')
    expect(shortcuts.map((s) => s.name)).toEqual(expect.arrayContaining(['今日', '快速添加']))
    for (const s of shortcuts) expect(s.url, `shortcut ${s.name} 没有站内 url`).toContain('/today')
    const st = manifestObject('share_target')
    expect(st.method).toBe('POST')
    expect(st.action).toBe('/share-target')
    expect(st.params.some((p) => p.name === 'text'), '系统分享正文没有入口').toBe(true)
  })
```

（`manifestArray/manifestObject` 照本文件既有的 `manifestIcons()` 收窄写法补 —— 同样不许 `any`。）

- [ ] **Step 2: 安装提示三态**：`beforeinstallprompt` 到达 → 入口出现；点 → `prompt()` → `accepted`/`dismissed` 各一句中文；从没触发过 → 入口**不出现**（不许留一个点了没反应的入口）。三态用例都靠手动 dispatch 那个假事件对象，不 mock 整个 window。
- [ ] **Step 3: `/share-target`**：`?title=&text=&url=` → 标题按 `LIMITS.taskTitle` 截、正文进 note → 给用户改标题/清单的机会（复用 P4 导入"先预告后落库"的形状）→ 走 `addTask`（唯一写路径）；去重按 `(title, 内容哈希)`。
- [ ] **Step 4:** e2e 一格：窄视口打开 `/share-target` → 确认 → 列表出现那一行 → `waitServerRows` 之后服务器也有。
- [ ] **Step 5:** 变异：去掉去重（同一发分享建两条）→ 那条断言红；manifest 的 method 写 GET 而路由按 POST 读 → 两处各红一格。
- [ ] **Step 6: 提交** `git commit -m "feat(web): 安装提示三态 + manifest shortcuts/share_target + 系统分享落地"`

---

## 批 4：`apps/android` 壳（Capacitor + Kotlin 原生四件）

> 这一批的版本与 Gradle 形状**不在计划里定死**（spec §10 末段明文）：Task 22 的 spike 先跑通 `assembleDebug`，把量到的组合写回本文件与 `apps/android/README.md`，后面各 Task 的 Kotlin 代码照 spike 结论落。

> **R-P3-S（2026-10-05 控制器 spike 已跑通，冲突时以本块为准；原始过程与逐条复现见台账 `2026-10-05-tupor-p3/progress.md` §二）**
>
> spike 落在仓库外的独立目录（`Desktop/tupor-p3-spike`，不进仓），**`assembleDebug` 真出了 apk**：`app-debug.apk` **4,289,576 字节**，`BUILD SUCCESSFUL in 3m47s`。量到的组合与四道本机特有的坑：
>
> 1. **版本**：`@capacitor/cli@8.5.2` 生成的工程 = **Gradle 8.14.3 + AGP 8.13.0 + minSdk 24 / compileSdk 36 / targetSdk 36**（`android/variables.gradle`）。npm 装 `@capacitor/{core,cli,android,local-notifications,filesystem}@8` = 101 个包、6 秒（npmmirror）。
> 2. **构建 JVM 必须 ≥21，Step 2 里那句"JDK 走 17"是错的**：Capacitor 8 的**每一个**模块都写死 `JavaVersion.VERSION_21`（实测位置：`node_modules/@capacitor/android/capacitor/build.gradle:66`、`@capacitor/filesystem/android/build.gradle:58`、`@capacitor/local-notifications/android/build.gradle:57`、生成的 `android/app/capacitor.build.gradle:5`）。用 JDK 17 跑，编译到 `:capacitor-android:compileDebugJavaWithJavac` 就死，报 **"Java compilation initialization error / 不支持的发布版本 21"**（那半句是 GBK 乱码，认不出来很正常，别当成 SDK 坏了）。**修法**：命令行加 `-Dorg.gradle.java.home="C:\Program Files\Android\Android Studio\jbr"`（本机实测该 JBR = OpenJDK **25.0.2**，Gradle 8.14.3 在它上面跑得动，且 `--release 21` 过）—— CLI 的 `-D` 优先级压得过用户级 `~/.gradle/gradle.properties` 里那个 `org.gradle.java.home=…jdk-17…`，**因此不需要、也不许改那个共享文件**；同理**不许**把这台机器的绝对路径写进仓库的 `gradle.properties`，它由 `tools/` 那个工具按 `-D` 传（发现顺序：环境变量 → Android Studio 的 jbr → 常见安装目录，找不到就中文报错退出，不静默跳过）。
> 3. **Gradle 分发包要从镜像取**：`services.gradle.org/distributions/gradle-8.14.3-all.zip` 在 JVM 里 **10 秒读超时**（`SocketTimeoutException: Read timed out`），而同一个 URL `curl` 是 200/307 —— **"curl 能过"不等于"JVM 能过"**，这本机就是这样。可用的：`https://mirrors.cloud.tencent.com/gradle/gradle-8.14.3-bin.zip`（实测 200 且真下下来跑起来了）。另：失败那次会在 `~/.gradle/wrapper/dists/**` 留 `*.part` + `*.lck`，不清掉不肯重下。
> 4. **`local.properties` 的 `sdk.dir` 写正斜杠**：`sdk.dir=C\:\Users\…`（单反斜杠）会被 Java Properties 把 `\U` `\A` `\L` 当转义吃掉，路径塌成 `C:UsersWildcreator…`，错误是 `SdkLocator.validateSdkPath` 里那句 GBK 乱码 `文件、目录或卷标语法不正确`。写 `sdk.dir=C:/Users/Wildcreator/AppData/Local/Android/Sdk` 就没这件事。
> 5. **`platforms;android-36` 本机原先没有**（只有 `android-34` 与 `android-37.0`，而 build-tools 36.0.0 有），2026-10-05 已装上。装它时 `.bat` 与 Git Bash 会**两层各拆一次** `;`，`sdkmanager.bat "platforms;android-36"` 只会回 `Package platforms not found`；能跑的调用是绕开这两层：`java -cp "<sdk>\cmdline-tools\latest\lib\*" com.android.sdklib.tool.sdkmanager.SdkManagerCli --sdk_root="<sdk>" "platforms;android-36"`。
> 6. 待量的两格仍未量：`location.origin` 那一串（Step 3）与冷启离线持久（Step 4）—— 这两条要装上模拟器才能说，不许照抄别人博客。模拟器侧本机已确认可用：`emulator -accel-check` 回 `WHPX(10.0.26300) is installed and usable`，AVD `Medium_Phone`（`target=android-34`、`hw.ramSize=2048`）在盘上；有效的无窗口启动参数是 `-no-window -no-audio -no-boot-anim -gpu swiftshader_indirect -no-snapshot-save`（`-net-delay` 那个名不存在，会当场 `unknown option` 退出）。
>
> **R-P3-T（同一台模拟器上量到的运行时事实，`app-debug.apk` 装进去真跑过；批4/批5 的判据照这一组写）**
>
> 7. **apk 的文档 Origin = `https://localhost`**（`console.log(location.origin)` → `adb logcat` 里 `Capacitor/Console` 那行抓到，`androidScheme` 默认 `https`）。`ALLOWED_ORIGINS` 的示例值就用它，别再猜 `http://localhost`。
> 8. **WebView 里有 Service Worker，但没有 Push、也没有 Notification**：同一行量到 `hasSW=true hasPush=false hasNotification=false`（AVD 是 Android 14 / WebView Chrome/113）。所以 spec §7.4 那句"apk 内不注册推送通道"不是省事，是**能力面就没有**；手机会响的唯一原因是原生闹钟。另一面要记住：**SW 在 apk 里是能注册的**，`register('/sw.js')` 那段要么按平台关掉，要么让它注册一个对 `https://localhost` 无意义的缓存 —— 二选一，不许含糊。
> 9. **IndexedDB 与 localStorage 在 force-stop 之后还在**（R-P3-1 的地基，实测不是推测）：上一轮写的 `writes=1` 在下一轮冷启读回来并涨到 `writes=2`，`boot` 时间戳也留下来了。判据的形状就是这条：写一条带自增计数的行 → `am force-stop` → 再启 → 读回来必须等于上一轮的值 +1。
> 10. **到点真弹出**：`LocalNotifications.schedule({id:123456, schedule:{at:+30s, allowWhileIdle:true}})` → `dumpsys alarm` 里出现 `*walarm*:<pkg>/com.capacitorjs.plugins.localnotifications.TimedNotificationPublisher`（1 wakeup），`dumpsys notification` 里出现 `NotificationRecord(pkg=… id=123456 importance=3 channel=default)`，logcat 在**目标秒**打 `Notifying listeners for event localNotificationReceived`。**这就是 `smoke-android` 那格的可机检判据**：三条都看（闹钟排上了 ≠ 通知发出了 ≠ 前端事件回了）。
> 11. **无头模拟器上 `requestPermissions()` 会永远 pending**（弹窗没人点），第一次跑就是这样：`notif_perm=` 那行根本没打出来、通知一条没发。测试夹具有两条路，选 ① ：①`adb shell pm grant <pkg> android.permission.POST_NOTIFICATIONS` + `adb shell appops set <pkg> SCHEDULE_EXACT_ALARM allow`（+ 可选 `dumpsys deviceidle whitelist +<pkg>`）；②用 UI 自动化点弹窗。走 ① 之后 `notif_perm={"display":"granted"}` 当场回来。顺带：`AppSettings importance` 从 `NONE` 变 `DEFAULT` 是"这条通知真被 post 过"的旁证。
> 12. `@capacitor/local-notifications@8.3.1` 上**没有 `pending()`**（实测 `LN.pending is not a function`）—— v8 的 API 名要读 `node_modules/@capacitor/local-notifications/definitions.d.ts` 再写，别照旧文档抄。插件在无打包器页面里也能拿到：`window.Capacitor.Plugins.{SystemBars,LocalNotifications,CapacitorCookies,WebView,Filesystem,CapacitorHttp}`。
> 13. 迭代速度（决定批4 能不能小步快跑）：`npx cap sync android` 之后**增量 `assembleDebug` 只要 6 秒**，首次全量 3m47s（含从镜像下 Gradle）。装完 `adb install -r` 秒级。所以批4 里"改 Kotlin → 装机 → 看 dumpsys"这一圈是可反复跑的，`smoke-android` 该按这个节奏写。
> 14. **分享接收这一格已在本机验通**（不必等批4 才有证据）：manifest 里给一个 `exported=true` 的 activity 挂 `action.SEND` + `category.DEFAULT` + `data mimeType=text/plain`，然后 `adb shell "am start -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT '买牛奶' -n <applicationId>/<全限定类名>"` → logcat 打回 `received text=买牛奶`（中文正文原样到）。两条坑：① **整串参数要在设备侧引号里** —— 直接在 Git Bash 里给带空格的值会被设备 shell 拆开，后半句被当成 `pkg=`，实测报 `unable to resolve Intent { … pkg=· }`；② 这条 `am start` 验的是**我们这一半**（intent 过滤 + 取 extra），系统 Chooser 那一半仍记进欠账。
> 15. **组件名一律用全限定名**，或把类建在 `applicationId` 那个包下：`android:name=".Foo"` 的解析基准是 **manifest package**（本机 spike 里就是 `applicationId`），类放在别的包下会**编过、装上、启动时**才报 `Error type 3: Activity class … does not exist`（实测踩到）。计划 Task 23–27 现在写的 `java/top/wildcreator/tupor/…` 与 `applicationId top.wildcreator.tupor` 一致 ✓；但 Kotlin 混用要先解决修-9（Capacitor 8 的 app 模板是 Java-only，`android/app/build.gradle:1` 只有 `com.android.application`）。
> 16. **R-P3-1（小组件读 JS 写的快照）的"读得到"这一半已实测，"写得对"那一半留着一个真 bug**：`android:process=":wprobe"` 的替身 receiver 跑起来后 pid=4326，与 WebView 的 2256 **不是同一个进程**、uid 相同（10191），它在 `/data/user/0/<pkg>/files/widget-snapshot.json` 上真找到了那个条目 —— **跨进程可读性成立，落点就是应用私有 `filesDir`**（外部目录 `getExternalFilesDir` 那边是 `MISSING`，说明 `Directory.Data` 走的是内部那份，批4 两侧别再猜）。**但同一个文件是 0 字节**：`Filesystem.writeFile({ path, data, directory: 'DATA' })` 在这种无打包器页面上被插件拒了参数 —— `OS-PLUG-FILE-0005 "The 'writeFile' input parameters aren't valid."`，`DOCUMENTS` 那一发同样拒，而且**文件是先创建成空、再失败的**。批4 **必须先把这一条查掉**再谈快照（真工程里 `import { Directory } from '@capacitor/filesystem'` 传枚举，很可能自动就好——但不许靠这句猜收工）。验收判据写成两条一起：写进去的字节数 == `JSON.stringify(快照).length`，**且**第二进程读回的是同一串。
> 17. **Capacitor 8 的 Android 端自己会注入 safe-area CSS**，本 spike 的裸页面里它连续失败三次：`Error injecting safe area CSS: TypeError: Cannot read properties of null (reading 'style')`（那页没有 `<meta name="viewport">`，而真 app 有 —— 所以这更像是"缺 viewport 就注入失败"）。这条对批3 既有用又有威胁：批3 按 spec §8 走 `env(safe-area-inset-*)`，而 apk 里 Capacitor 可能已经在做同一件事，**两边叠在同一个元素上就是两层 padding**。批4 落地时先看清它到底注入了什么（这段在 `@capacitor/android` 的编译产物里、`SystemBars` 那一族，JS 侧读不到源码，只能实测），再决定我们的 CSS 是否要让位。

### Task 22: Spike —— 出第一个 apk，并量出 apk 的文档 Origin

**Files:** Create `apps/android/**`（`npx cap add android` 生成后整理）、`apps/android/README.md`；Modify `.gitignore`（spec §2 点名那条）；**产出**：写回本计划的 R# 块（版本 + 实测 Origin）

- [ ] **Step 1: 先修 `.gitignore` 那行**（不修就会把整份 `cap sync` 产物提进仓）

```
- android/app/src/main/assets/public/
+ **/src/main/assets/public/
+ apps/android/android/app/build/
```

`agconnect-services.json` 那行**留着**（本期不接厂商 Kit，它是防止日后把 AGC 私钥提交上来的护栏）。
验证：`npx cap sync android && git status --short` → Expected: 只剩你有意改的那几行。

- [ ] **Step 2: spike 命令序列**（JDK 走 `~/.gradle/gradle.properties` 里已固定的 17，本期**不改**那个共享文件）

```bash
cd apps/android && npx cap add android
JAVA_HOME="C:/Users/Wildcreator/.workbuddy/binaries/jdk/jdk-17.0.20.1+1" \
  ./android/gradlew -p android assembleDebug --no-daemon
ls -la android/app/build/outputs/apk/debug/app-debug.apk
```
Expected: apk 存在且 > 3MB。把 Gradle / AGP / Capacitor 三个版本号从 `gradlew --version` 与 `build.gradle` 里**读出来**写进 `apps/android/README.md`（不写"最新"）。

- [ ] **Step 3: 量 Origin**（spec §5 明令不许猜）：页面里 `console.log(location.origin)` → `adb logcat -s chromium` 收那一串 → 写进 `apps/android/README.md`、`docs/DEPLOY.md` §2 的 `ALLOWED_ORIGINS` 行、两份 `.env.example` 的示例值；删掉临时日志。
- [ ] **Step 4: 冷启离线可用**：`adb install -r …` → AVD 开飞行模式 → 建一条任务 → 关应用再开，那条还在。命令与结果贴进本 Task 的执行记录（批5 会脚本化）。
- [ ] **Step 5: 提交** `git commit -m "chore(android): Capacitor 壳 spike —— 第一个 debug apk 与量出来的文档 Origin"`

### Task 23: `TuporSecureStore`（Keystore 支撑的 EncryptedSharedPreferences，JS 侧 6 方法）

**Files:** Create `apps/android/android/app/src/main/java/top/wildcreator/tupor/TuporSecureStorePlugin.kt`、`apps/web/src/lib/secure-store.ts`；Modify `MainActivity.kt`（注册插件）；Test `apps/web/test/secure-store.test.ts`
**判据（spec R-P3-2 两条都要）:** ① 强制停止再冷启登录态还在；② `run-as` 读 `shared_prefs/*.xml` **不含 token 明文**。

- [ ] **Step 1: JS 侧形状先定死**（Kotlin 照它实现）

```ts
export interface SecureStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
  clear(): Promise<void>
  keys(): Promise<string[]>
  has(key: string): Promise<boolean>
}
```

两条用例：① JS 不许把 token 落进 `localStorage`/`IndexedDB`（假 store 记录全部写入通道，断 token 只出现在 store 侧）；② 非原生环境下门面**不给** `SecureStore`，Web 继续走 cookie（不许出现"Web 端也去 import 插件"的运行时错）。
- [ ] **Step 2:** Kotlin：`AndroidKeysetManager`（`prefKeySet = 'tupor_keys'`）+ `EncryptedSharedPreferences.create(...)`，六个 `@PluginMethod`；value 为空一律 `remove`（**不许存空串冒充"有值"**）。
- [ ] **Step 3: 模拟器验两条**：`adb shell am force-stop top.wildcreator.tupor` → 重开仍登录；`adb shell run-as top.wildcreator.tupor cat shared_prefs/tupor_secure.xml | grep -c "$TOKEN"` → **0**。
- [ ] **Step 4: 变异**：换成 `getSharedPreferences(MODE_PRIVATE)` → 第二条判据立刻抓到明文。
- [ ] **Step 5: 提交** `git commit -m "feat(android): TuporSecureStore —— Keystore 支撑的 token 存储（run-as 证非明文）"`

### Task 24: 深链换 token（`/auth/native/*` + `tupor://auth#…` + 一次性 `state`）

**Files:** Create `apps/server/src/routes/native-auth.ts`、`apps/web/src/lib/native-login.ts`、`apps/server/test/native-auth.test.ts`；Modify `apps/server/src/app.ts`、`MainActivity.kt`（intent-filter + 深链桥）
**判据:** ① `state` 不匹配 → 不落 token、不入库、回中文错误页；② token 进 fragment 后 JS 立刻 `replaceState` 抹掉；③ 整条链在 mock 认证中心下走通到 `/today`。

- [ ] **Step 1: 服务器侧三条用例（真 HTTP + mock 认证中心，不 stub fetch）**

```ts
  it('GET /auth/native/start → 302 到认证中心，redirect_uri 是 native/callback，state 进一次性签名 cookie', async () => { /* */ })
  it('callback：state 不符 → 302 到 tupor://auth#error=state，且一次上游 exchange 都不发（计数断言）', async () => { /* */ })
  it('callback：正常 → 302 带 fragment，且三条附属事实同时成立', async () => {
    // ① fragment 不进服务器日志（捕获日志断言里没有那串）；② 同一发 state 用第二次即废；
    // ③ 上游按 platform:'android' 换 —— token 在**响应体**里，不是 cookie。
  })
```

- [ ] **Step 2:** 实现 + JS 侧 `native-login.ts`（收 fragment → 写 SecureStore → `history.replaceState` 到干净地址 → 继续 bootstrap）。
- [ ] **Step 3:** 模拟器真走一遍（含 `adb shell am start -a android.intent.action.VIEW -d "tupor://auth#…"` 的注入式验法），输出进执行记录。
- [ ] **Step 4: 变异**：去掉 `state` 比对 → 第 2 条红；exchange 用 `platform:'web'` → 第 3 条红。
- [ ] **Step 5: 提交** `git commit -m "feat(server,android): 深链换 token（一次性 state + fragment 抹除）"`

### Task 25: 端上闹钟与权限（通道 A + `/phone-setup` 三条卡片）

**Files:** Create `apps/android/.../AndroidManifest.xml`（`POST_NOTIFICATIONS`、`SCHEDULE_EXACT_ALARM`/`USE_EXACT_ALARM`）、`apps/web/src/views/PhoneSetupView.vue`、`apps/web/src/lib/alarms.ts`；Modify `router.ts`、`AppSidebar.vue`
**判据:** 到期真弹通知（`dumpsys notification` 里有那条）；三条权限任一缺失时卡片标红，不静默通过。

- [ ] **Step 1:** 排程接线：`alarms.ts` 用 Task 4 的 `scheduleReminders(...)` 与"上次已排的 id 集合"（存 `meta`）算**差集** —— 只排新增、只取消已响/已删；`@capacitor/local-notifications` 的 `id` **必须来自 `notificationId()`**（跨端一致，spec §3）。
- [ ] **Step 2:** `/phone-setup` 三卡片各两态用例（有/无权限，`check` 与 `request` 分开）；`canScheduleExactAlarms()` 为假时给"去系统设置"深链；电池优化那格退化为机型文案 —— 断"按钮与文案在"，**不断"设置成功"**（系统里发生的事本机不可控）。
- [ ] **Step 3:** 模拟器验：建一条 1 分钟后的提醒 → `adb shell dumpsys alarm | grep tupor` 有那条 → 到点后 `adb shell dumpsys notification --noredact | grep tupor` 有通知。命令与输出进执行记录。
- [ ] **Step 4: 变异**：`notification_id` 换成本地自增 → Task 26 的跨进程 id 比对红；去掉 `!granted` 分支 → 对应卡片用例红。
- [ ] **Step 5: 提交** `git commit -m "feat(android,web): 端上闹钟（通道 A）与 /phone-setup 权限引导"`

### Task 26: 快照写出 + 小组件跨进程只读（R-P3-1 的验收格）

**Files:** Create `packages/core/src/widget.ts`、`apps/android/.../TodayWidgetProvider.kt`、`res/layout/widget_today.xml`、`apps/web/src/lib/widget-snapshot.ts`；Test `packages/core/test/widget.test.ts`、`apps/web/test/widget-snapshot.test.ts`
**判据（spec §3 末段）:** JS 写出 → 强制刷新广播 → **从小组件进程**确认真读到那份 JSON。读不到就是裁决错了，**改裁决不改判据**。

- [ ] **Step 1: core 纯投影**（形状照 spec §3 那段字面量；内部只用既有 `todayTasks()` + `scheduleReminders()`，不在 Kotlin 里重写"今天"）。三条断言：① `today` 条数 = `todayTasks` 前 N，超出带 `truncated: true`（不许悄悄丢）；② `timezone` 是**账号时区**而不是设备时区（§9.1-8 那格"两种今天"的小组件版）；③ `reminders[].notification_id` 与 `notificationId(task_id, remind_at)` 同值。
- [ ] **Step 2:** 写出侧：`@capacitor/filesystem` 写 `files/widget-snapshot.json`（应用私有目录），时机 = **每个同步周期末尾**（`engine` 的 on-synced 回调，别新开定时器）；`isNativePlatform()` 为假时一次写都不发生。
- [ ] **Step 3:** 小组件侧只读 + 点击 `tupor://task/<id>`；文件缺失或 JSON 不合法时显示"打开 Tupor 同步一次"，不崩。
- [ ] **Step 4: 跨进程实证**

```bash
adb shell am broadcast -a android.appwidget.action.APPWIDGET_UPDATE -n top.wildcreator.tupor/.TodayWidgetProvider
adb shell run-as top.wildcreator.tupor cat files/widget-snapshot.json | head -c 200
adb logcat -d -s TuporWidget | tail -5
```
Expected: 两边条数一致。
- [ ] **Step 5: 变异**：小组件里改成自己按 `due_at` 现算"今天" → 在时区注入下条数断言红。
- [ ] **Step 6: 提交** `git commit -m "feat(android,core): 小组件读 JS 快照（R-P3-1 的跨进程实证）"`

### Task 27: 分享接收（`ShareActivity` → `share-outbox.json` → JS 经唯一写路径）

**Files:** Create `apps/android/.../ShareActivity.kt`、`apps/web/src/lib/share-outbox.ts`；Modify `AndroidManifest.xml`（`SEND` + `text/plain`）；Test `apps/web/test/share-outbox.test.ts` + e2e 一格
**判据:** 原生绝不直接调 API（spec §8.3）；重复分享同一篇不建两条。

- [ ] **Step 1:** 用例三条：drain 一条 → 建任务走 `addTask`；同一内容连 drain 两次只建一条（幂等键 = 内容哈希）；**建成功才从 outbox 删**（先删后建就是丢数据 —— 让 `addTask` 抛一次来验）。
- [ ] **Step 2:** Kotlin 只追加写文件（不碰网络）。
- [ ] **Step 3:** 模拟器：`adb shell am start -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT "分享的正文" -n top.wildcreator.tupor/.ShareActivity` → 应用里出现确认屏 → 列表有那一行。
- [ ] **Step 4: 变异**：把"建成功才删"倒过来 → 那条断言红。
- [ ] **Step 5: 提交** `git commit -m "feat(android,web): 系统分享接收（outbox 交给 JS 建，幂等去重）"`

---

## R-P3-X：批4 剩余三格（Task 25–27）派发前证伪（控制器在 HEAD `650a250` 逐条 grep 过，2026-10-10）

同样三条前置：本节优先于上文正文；每条"指向代码"的断言都在落地文件里 grep 到行；**没量过的不写成事实**。

### R-P3-X-1（Task 25 排程接线）三处引用不存在，权限与插件 API 名都不许照抄
- **缺陷 A**：正文 Step 1 用 `scheduleReminders(...)`。它**不存在**。真实出口是
  `packages/core/src/reminder.ts:397` 的 `upcomingReminders(v, opts)`（返回 `ScheduledReminder[]`，`:416` 已带
  `notification_id: notificationId(task_id, remind_at)`）与 `:251` 的 `planReminders`。
  **受害者**：实现者拿不到就自己再算一遍 `remind_at` ⇒ 端上、Web、服务端三份排程真相，而"提前多少算迟到"那一档
  （dispatcher 的窗口）只对服务端那一支成立。
  **处方**：`apps/web/src/lib/alarms.ts` **只消费 `upcomingReminders` 的输出**，不许自己算时刻。
  **判据**：一条用例断"`alarms.ts` 排出去的时刻集合 === `upcomingReminders(...)` 的集合"（同一份输入现取，不写死）。
  **变异**：在 `alarms.ts` 里改成按 `due_at - 5min` 现算 → 那条红。
- **缺陷 B**："上次已排的 id 集合存 `meta`" —— `meta` 的键是**闭合的 `as const` 名单**
  （`packages/core/src/storage/adapter.ts:168-171`，现四枚：`watermark`/`user_id`/`user_version`/`seq`/`last_snapshot_compaction`）。
  新增一枚必须同时改 `META_KEYS`。而 `validate-env-surface.mjs` 的"每个字段都得有人读"只管 `ServerConfig`，
  **不管 meta 键 ⇒ 这是一格没有护栏的自由区**。
  **处方**：键名 `scheduled_reminders`，值是 JSON 的 id 数组，写之前剪到与 `upcomingReminders` 的交集；
  **判据**：① 新键有生产读者（`alarms.ts` 真读到它，用例断"冷启动第二次不重复排同一批"）；② 一条"改任务提醒后排程跟着变"。
  **变异**：把剪集那一步去掉 ⇒ 取消那一半红（旧 id 永远留在表里，重复排程）。
- **缺陷 C（权限）**：源清单 `apps/android/android/app/src/main/AndroidManifest.xml:50` **只有 `INTERNET`**。
  `POST_NOTIFICATIONS` 与 `SCHEDULE_EXACT_ALARM` 现在只是 `@capacitor/local-notifications` 带进 merged manifest 的，
  **本应用自己没有声明** ⇒ 排程与弹通知在装机版上是"看运气"。**处方**：两枚写进源清单；
  `USE_EXACT_ALARM` **不引**（Android 13+ 上架要声明用途，且本仓的降级路径是"跳系统设置"），这条取舍要在清单注释里写一句。
  **判据**：两枚**可执行**的判据（2026-10-10 Task 25b 就地订正。原先这句写的是
  "`smoke:android`（批5）里一条断 merged manifest 里那两枚的**来源**是本应用而不是插件" —— **执行不了**：
  Gradle 的 manifest merger 把同名 `uses-permission` 合成一条，merged 清单里不保留"谁带的"，
  而 25a 报告 §5.5 实测过：改源清单之前盘上那份 merged 产物里那两枚**本来就在**（插件带进来的旧状态），
  所以那句话既判不出也伪不掉，照抄过去就是一格空转的判据）：
  ① **源清单**里有那两枚 —— `apps/web/test/alarms.test.ts` 的
  「装机版清单里的两枚权限来自本应用（缺陷 C，源码级）」钉着，25a 的变异 M11（删掉 `POST_NOTIFICATIONS`）与
  M12（把 `USE_EXACT_ALARM` 引回来）都实测红过具名用例；
  ② `npm run smoke:alarms` 的**格①**断这两枚在装机版上**实测生效**：`appops get` 回 `allow`、
  `dumpsys package` 里 `POST_NOTIFICATIONS: granted=true`、桥里 `checkPermissions.display=granted` 且
  `checkExactNotificationSetting.exact_alarm=granted`，外加**这一次构建**的 merged manifest 里两枚都在
  （合并结果确实带上了）；**格⑦**再断反向那一半 —— `pm revoke POST_NOTIFICATIONS` 之后
  `areEnabled()===false` 且到点那条在 `dumpsys notification` 里查不到。
- **缺陷 D（插件 API 名）**：真实方法面在 `node_modules/@capacitor/local-notifications/dist/esm/definitions.d.ts:75/90/104/196/202`
  —— `schedule` / `getPending` / `cancel` / `checkPermissions` / `requestPermissions`。
  **没有 `pending()`**（台账 T6 实测过），也**没有** `areNotificationsEnabled`（那是 Android 原生 API 的名字，不是这个插件的）。
  **判据**：任何新代码引用这五枚之外的方法名，用例里要能当场红（`alarms.ts` 的用例把插件做成显式桩，缺方法就抛）。
- **两条既有形状要复用，不要新造**：
  ① 门控用 `isNativePlatform()`（`apps/web/src/lib/secure-store.ts:41` 是唯一读者），并配一条
  "非原生一次调用都不发生"的用例（与 Task 16 的"apk 一概不订阅"同形状）—— 否则 jsdom 与 web e2e 会拿到 undefined 插件；
  ② 无头模拟器上 `requestPermissions()` **永远 pending**（台账 T5），所以设备侧夹具必须
  `pm grant top.wildcreator.tupor android.permission.POST_NOTIFICATIONS` +
  `appops set top.wildcreator.tupor SCHEDULE_EXACT_ALARM allow`；不这么做会得出"通知功能坏了"的假结论（T5 的原文教训）。
- **`/phone-setup` 的路由位（这条已被 Task 25a 的 M9 顶回，我核依赖源码后订正）**：我原先写"必须注册在 catch-all 之前，否则'跳过去回到今日'是静默行为" —— **因果不成立**。vue-router 4 不按声明顺序匹配：`node_modules/vue-router/dist/vue-router.mjs:695` 的 `insertMatcher()` 经 `:870` 的二分插入，比较函数 `:554` `comparePathParserScore`，分数表 `:412-422`（`Static=40` / `Dynamic=20` / `BonusWildcard=−50`）⇒ 静态段永远先于 `/:any(.*)` 命中。实测把这一格挪到 catch-all **之后**，真导航与侧栏跳转仍然正确，只红那条显式顺序断言。
  **处置**：顺序断言保留（它有牙，防写法漂走），但理由改成"钉一致性"；行为判据落在"真导航一次并断落在这一屏"那一格。同族的 `/share-target` 注释（`router.ts:39`）犯了同一个错，一并改。本仓老教训第三次应验：**凡裁决写"X 现在会/不会这样"，框架行为必须查依赖源码，不能凭记忆。**
  而那是一个不会红的静默行为。三条卡片的判据按正文：**按钮与文案在**，不断"系统设置里真的改成了"（本机不可控）。
- **冷启动排程的落点（2026-10-10 Task 25c 就地订正，两处形状都被真机照出来过）**：
  ① **原处方不成立**。25b 实施书按本节写的字面位置是"在既有 `initNativeSession()` 之后调一次 `syncScheduledAlarms()`" ——
  那一句在 `probe()` **之前**，而 `apps/web/src/lib/alarms.ts:221` 在 `currentAdapter()` 为 null 时 `throw notReady()`，
  本地库是 `wire()` 才装起来的 ⇒ 照抄就是每次冷启抛一次没人看的异常，界面承诺照样落空。
  ② **搬到 `await wire(...)` 之后仍然不够**（25b 落地的那一版，`smoke:alarms` 的格⑧ 就是这一版红出来的）：
  那一刻第一轮的 `pull` 还没把服务器那条提醒写进本地库，`reminderInput()` 交出去的是空视图 ⇒ **排了 0 条**。
  根因不是"没接"，是**接早了**。
  ② **还有第二条独立的病，与落点无关（25c 在同一台设备上抓到的，`meta` 那一句把两条读成同一条）**：
  `LocalNotifications` 那座桥在 JS 侧只有一个装配点（`useNativeLocalNotifications()`），而 25b 时唯一的调用点是
  `apps/web/src/views/PhoneSetupView.vue:129` —— 冷启动落在 `/today`，那一屏从没进过 ⇒ `alarms.ts` 的 `bridge` 一直是 null
  ⇒ 后面每一脚 `pluginCall('schedule')` 都当场抛「LocalNotifications 插件里没有 schedule 这一枚方法」，
  一条排不出去、`meta` 一格不写。**修在装配层**：`main.ts` 的 `initNativeSession()` 里单独一个 try 把第三座桥装上
  （与 `useNativeSecureStore()` / `useNativeDeepLink()` 同一口径：桥不在是故障不是降级理由）——
  但**不并进登录那一段的 try**：通知插件缺失不该把 `loadIntoMemory()` / `startNativeLogin()` 一起跳过，
  更不该被那句「原生登录链路没接上」把人带去查 Keystore 与深链。钉它的用例：`cold-start-alarms.test.ts` 两条
  （装桥排在排程之前；装桥失败只让闹钟那一格红）+ `round-end-alarms.test.ts` 一条（原生但桥没装 ⇒ 轮末排 0 条、
  留下一句点名闹钟的中文、表里不写假账，装好之后下一轮真排上）。
  **最终处方（落点 = 轮末观察者链尾，`apps/web/src/stores/data.ts:863`）**：把排程追加到
  `apps/web/src/stores/data.ts:839` 那个**已登记**的轮末观察者的 promise 链**末尾**，吃的是 `reload()` 完成之后的那份视图输入。
  三条纪律跟着定死：
  - **一轮结束的判据只有 `apps/web/src/stores/sync.ts:54` 那一份**（`syncing` 的 `true→false` **跳变**，R33-9）：
    不许抢走那个单槽观察者（它由 `data.ts` 登记），也不许在别处再写第二份"一轮结束"（那是第二份真相），也不许新开定时器。
  - **为什么是"链尾"而不是"给 `sync.ts` 加第二个订阅者"**：顺序，不是偏好。观察者里那句是 `void reload()` ——
    发出去就不等；任何与它**并列**的订阅者都会跑在重读完成之前，读到的还是上一轮的 `state` ⇒ 0 条原地复现。
    链上的 `.then` 是那里唯一站在"新行已经落进 `state`"之后的位置。要让并列订阅者排队就得把观察者签名从
    `() => void` 改成可 await 的，那会把引擎同步 `emit` 那一头一起拖下水（`sync.ts:32-43` 的注释写明了为什么它是同步的）。
  - **`main.ts:108` 那一脚保留，但口径改成"兜底第一脚"**：它覆盖的是**这一轮同步根本没落地**那一支
    （离线冷启 / `probe()` 连服务器都没问到）—— 那时本地库里躺着上一次同步好的行，少了这一脚就没人排。
    与轮末那一刀同时生效不会排两遍：差集与 id 派生都住在 `alarms.ts`（`apps/web/test/alarms.test.ts`
    「冷启动第二次不重复排同一批」钉着），同一枚 id 在 Android 那边只覆盖自己。也不 `await` 挡挂载。
  **判据形状必须换**（这一格的本刀重点）：`cold-start-alarms.test.ts` 那种"被调用一次 + 顺序在 `wire()` 之后"
  在真机红的现场是**全绿**的 —— 它量不到"调用那一刻库里有没有那条"。判据一律断**后果**：
  最终真排出去的条数 ≥ 1、那一枚的 `id === notificationId(task_id, remind_at)`、且排程被敲的那一刻视图里已经有一条。
  落库的夹具走引擎 `pull` 的同一个写入口 `adapter.putRemote(...)`（落库而**不**进 `state`），
  于是"库里有了、界面还没读到"不是手搓的假状态。常驻用例：`apps/web/test/round-end-alarms.test.ts` 五条。
  **两条变异实测都有牙**（2026-10-10 本机实跑，各 4 条具名红）：M1 把触发点改回"只挂 `wire()` 之后"（摘掉链尾那一刀）、
  M2 把排程挪到与 `reload()` 并列的位置（第二个订阅者的等价形状）—— 两者都红在
  「等待超时：轮末那一脚没把服务器那条排出去（这就是格⑧ 红的形状）」上；M3 把那句失败中文去掉"闹钟"这个名字 →
  恰好 1 条红（失败口径那条）。设备侧的实证是 `npm run smoke:alarms` 的格⑧（`dumpsys alarm` 里那一发
  `window=0 exactAllowReason=permission` + `meta` 里那一枚派生 id）。

### R-P3-X-2（Task 26 写出时机）正文那个回调不存在，真接缝在 `stores/sync.ts`
- **缺陷**：正文 Step 2 写"时机 = engine 的 on-synced 回调"。`SyncEngine` 没有这种回调；
  引擎的公开面是 `packages/core/src/sync/engine.ts:29` 的 `onStatus?(s: SyncStatus)`（`:107` 发），
  Web 侧的接收者是 `apps/web/src/stores/sync.ts:54` 的 `onStatus()`，而 `stores/data.ts:22` 的注释已经把口径写死了：
  **"一轮同步结束 = `onStatus` 的 `syncing` 由真变假"**。
- **受害者**：按正文去找不存在的钩子，最省事的替代是"自己起个 setInterval 每 30s 写一次" ——
  小组件读到的是**任意时刻的半成品**，而 `pending > 0` 时写出去的那份"今天"是过期的，界面上看不出任何异常。
- **处方**：在 `onStatus` 里做 `syncing` true→false 的**边沿**触发一次写出；`isNativePlatform()` 为假时一次都不写；
  **不许新开定时器**（正文这条保留）。
  > **本条落点已被 R-P3-Y-1 订正**（2026-10-10，Task 25c 落地之后）：那条边沿在仓库里现在只有**一个**消费者
  > ——`stores/data.ts` 的轮末观察者链，链尾第一刀已经是端上闹钟（`data.ts:863`）。照抄"在 `onStatus` 里"这一句
  > 自己去接，就是发明第二份"一轮结束"判据，并且把一次文件写入挂进引擎的同步 `emit`。写出必须追加在**同一条链的链尾**。
- **判据**：① 一条用例数写出次数（跑一整轮 = 恰好一次；`pending` 非零时零次）；② `timezone` 取**账号时区**而不是设备时区
  （§9.1-8 那格"两种今天"的小组件版）；③ 小组件与文件的条数一致（跨进程实证）。
- **变异**：把边沿改成电平（每帧都写）⇒ 次数那条红；把账号时区改成设备时区 ⇒ ②红。
- **两条本仓硬约束**：
  ① 跨进程实证**必须提升成常设工具**：`tools/smoke-widget.mjs` + `npm run smoke:widget`，
  判据是"从小组件进程 logcat 读到的条数 == 文件里那条 JSON 的条数"，**断内容不断体积**，缺设备/缺 apk 都大声非 0。
  一次性把命令贴进报告等于没验（`.superpowers/` 在 `.gitignore` 里）。
  ② 小组件点击 `tupor://task/<id>` 要扩 `apps/web/src/lib/native-login.ts` 那条**判死 host** 的分支
  （注释里预告过这件事），**不许新写第二个解析器**，也**不许用 `new URL()`** —— §十六 实测过
  `tupor://auth#…` 在 apk 的 WebView 里是 `host="" / pathname="//auth"`，jsdom 给 `host="auth"`。
- **语言**：Files 里的 `TodayWidgetProvider.kt` / `ShareActivity.kt` 是 `.kt`，本仓安卓侧是 **Java**（全仓 0 个 `.kt`，见 R-P3-U 第 7 条）。

### R-P3-X-3（Task 27）系统分享已经有第二条入口了，必须与 Task 21 合流
- **事实**：今天 Web 侧的分享入口已经落地（Task 21）：manifest 的 `share_target`（GET）→ `/share-target`
  → **先预告后确认** → `addTask`（唯一写路径）→ 去重键 `(title, 内容哈希)`。原生 `ShareActivity` 是**第二条入口**。
- **受害者**：两条入口各写一套"确认屏 + 去重键"，就会出"同一篇内容从系统分享面板进两次建两条、
  从 PWA 分享进一次建一条"这类对不上账的行为，而两边单测各自都绿。
- **处方**：① `ShareActivity.java` **只追加写** `share-outbox.json`，不碰网络（spec §8.3）；
  ② JS 侧 drain 之后**复用 `ShareTargetView` 那一屏**（同一个组件、同一份去重函数），不许新造第二个确认屏或第二条写路径；
  ③ 去重函数**同源**：Task 21 那份提到 `apps/web/src/lib/` 的共享位置，两条入口都从那里读。
- **判据**：① drain 一条 → 建任务走 `addTask`；② 同一内容连 drain 两次只建一条；
  ③ **建成功才从 outbox 删**（先删后建 = 丢数据；让 `addTask` 抛一次来验）；
  ④ 源码级：`ShareActivity.java` 里不许出现 `HttpURLConnection`/`okhttp`/`fetch`（Java 侧没有测试跑手 ⇒ 这一格进 `smoke:android`，别只写注释）。
- **文档口径**：manifest 的 `SEND` 过滤器（系统分享面板 → 应用）与 `share_target`（PWA 分享目标）是两回事，
  README 里不许含糊成一句"分享已支持"；两条各自的入口与未验面分开写。
- **变异**：把"建成功才删"倒过来 ⇒ 那条红；去重键改回 `(title)` ⇒ 双建那条红。

## R-P3-Y：Task 26 派发前证伪（控制器在 HEAD `c73db13` 逐条核过，2026-10-10）

起因：25c 把"一轮结束"那条链改了形状（链尾多了端上闹钟那一刀），R-P3-X-2 的处方从那一刻起就不再是唯一写法。
下面每一条都在当前树上核过（括号里是取证落点）。

- **Y-1 写出落点 = 同一条轮末链的链尾，不是第二个订阅者**（已在 X-2 那条处方上打了订正指针）。
  25c 的 M2 变异就是这一格的实测：把排程与 `reload()` **并列** ⇒ 读到的还是上一轮的 `state` ⇒ 快照写出同样
  写出"上一轮的今天"，而且界面上完全看不出。三条禁令一起生效：不给 `sync.ts` 加第二个订阅者、
  不自己接 `engine.onStatus`、不新开定时器。链尾那一刀的隐私线 `stillOurs()` 直接复用（`data.ts:847-848`），
  不许再写一份归属判断。
- **Y-2 冷启动**不**补写**（与闹钟相反，理由必须写进代码注释）：闹钟排在系统侧、进程被杀就丢，所以 `main.ts:108`
  需要兜底第一脚；快照是**盘上的持久态**，冷启动再写一遍不改变内容，而那一脚读的时刻正是格⑧ 红过的那个"pull 还没落地"。
  **判据**：一条用例断冷启动那一路的写次数为 0。少了这条，下一个人会"照着 alarms 的样子对称地"补一脚，把 25c 刚填的坑再挖开。
- **Y-3 登出必须清快照 —— 这一格是本条的新增判据，不是可选优化**：`stillOurs()` 只保证"登出之后不再写"，
  **不删已经写出去的那份**。现场：A 在这台手机上登出 → B 登录 → 小组件继续显示 A 今天的任务标题。
  受害者与 `lib/db.ts` 那条 `onblocked` 线、`session.ts:196-199` 的 `forgetRememberedUser()` / `forgetFocus(uid)`
  是同一族（"库没了，钥匙与残留也必须没"）。落点**两处**：`signOut()`（`session.ts:173`）与
  `clearLocalAfterDeletion()`（同一跳的第二个落点，注释里已经写明这条纪律 `:215`）。
  判据：登出之后那份文件读不到（或删除后内容为空集）；**删失败只留一句中文、不挡登出**（与 `dropLocalDb` 同一口径）；
  浏览器里一次文件操作都不发生。
  **并把 25c 交回的"发现但不动 #2（登出后端上已排好的通知不会被取消）"并进这一格**：同一个受害者（下一个人在同一台设备
  上看见上一个人的提醒）、同一次清理动作就能一起解决（原生侧 `LocalNotifications.cancelAll()`，插件面确有此方法：
  `node_modules/@capacitor/local-notifications/dist/esm/definitions.d.ts:110`），拆成两刀反而各多一次装配。
  判据加一句：登出之后 `getPending` 为空**且** `meta.scheduled_reminders` 为空。
- **Y-4 Java 侧读的那条路径必须与 JS 写的那条同源**：实测 `Directory.Data` 在 Android 落 `context.getFilesDir()`
  （`node_modules/@capacitor/filesystem/android/src/main/kotlin/com/capacitorjs/plugins/filesystem/LegacyFilesystemImplementation.kt:54`
  那一行 `"DATA", "LIBRARY" -> return c.filesDir`）⇒ 原生侧读 `new File(context.getFilesDir(), "widget-snapshot.json")`，
  工具用 `adb shell run-as top.wildcreator.tupor cat files/widget-snapshot.json` 对账。
  **不许**用 `getExternalFilesDir` / `Directory.External*`（那是另一条路径，模拟器上看着能用，真机的权限面不同，
  而小组件进程读不读得到属于"到用户设备上才炸"那一类）。
- **Y-5 Files 里的 `.kt` 全部改 `.java`，路径写全**：本仓自有安卓代码是 Java（全仓 0 个 `.kt`，R-P3-U 第 7 条；
  Capacitor **插件**自身是 Kotlin 这一事实不改变我们的口径）。原生根是 `apps/android/android/`，
  正文那句 `apps/android/.../TodayWidgetProvider.kt` 会把人引向根本不存在的 `apps/android/app/`。
  全路径：`apps/android/android/app/src/main/java/top/wildcreator/tupor/TodayWidgetProvider.java`，
  外加 `res/layout/widget_today.xml`、`res/xml/widget_today_info.xml`（正文漏了这一份，没有它 `"<receiver>"` 的
  meta-data 指不到、`am broadcast` 那条命令永远"没反应"）与 `AndroidManifest.xml` 里的 `<receiver>`。
- **Y-6 正文那两个符号不存在**：`scheduleReminders()` 没有，真实导出是 `upcomingReminders(v, opts)`
  （`packages/core/src/reminder.ts:397`），返回的 `ScheduledReminder`（`:376`）里**已经带** `notification_id`（`:382`）
  ⇒ 投影侧不许自己再算一遍 id（算第二遍就是跨语言表之外的第四个口径）。"今天"只吃 `todayTasks(v)`（`packages/core/src/views.ts:49`）
  的输出；`timezone` 取 `ViewInput.tz`（账号时区），**不是** `Intl.DateTimeFormat().resolvedOptions().timeZone`
  —— 本机模拟器上那个值是 `GMT`（25c 报告 §8.3 实测），写成设备时区会让小组件与界面在每一天界线上不一致。
- **Y-7 `tupor://task/<id>` 扩的是 `native-login.ts` 那条已经判死 host 的分支**（`:71-89` 的 `parseAuthUrl` 与它上面那段
  "不用 `new URL()`"的实测注释）：沿用同一套按 `#` / `://` 手工拆的写法，**不许新写第二个解析器**。
  判据必须**跨引擎两份输入**都走到同一分支：jsdom 形状（`host='auth'`）与 apk WebView 形状（`host=''`、`pathname='//auth'`）
  —— §十六 那条实测就是为这一格存在的。
- **Y-8 连带义务（护栏会当场抓，别当成排版）**：新增 `npm run smoke:widget` 一条根 scripts ⇒
  `readme:every-script-documented` 立刻红，除非 README §4 矩阵同批加一行（这条护栏在 Task 25b 那一刀就是真抓过的）；
  §6 规模快照与 §4 的数字由 `readme:scale-numbers-agree` 对齐 ⇒ 文档那两处的数字必须来自**同一次整条腿实跑**。
  本期新增的**散文计数**（"小组件读到的条数 == 文件里那份的条数"这类数量说法）不进护栏，所以一律**现取**，不写死。

## R-P3-ZZ：批5（Task 28–30）派发前证伪（控制器在 HEAD `83922cd` 逐条 grep 过，2026-10-11）

- **ZZ-1 Step 1 那"八格"里有六格早已是常设工具，重抄一遍必漂**。逐格对账（正文 vs 盘上五把设备工具）：
  apk 存在 / 装得上 ⇒ `tools/webview-cdp.mjs` 的 `requireDevice`（`:57-97`，`:79-86` 缺 apk 就 die 并给构建命令，`:87` 就是 `install -r`）；
  深链换 token ⇒ `smoke-deeplink` 的 ⑧（这台设备发出去过的编号 → 两枚真落 Keystore）加 `smoke-device-session` 的 ①②（真服务器签的凭据真能用、请求真过鉴权）；
  token 非明文 ⇒ `smoke-secure-store` 六格；到期有通知 ⇒ `smoke-alarms` 八格；小组件跨进程读到快照 ⇒ `smoke-widget` 九格（③ 就是 R-P3-1 的验收格）。
  推论：**`smoke-android` 不许把这六格再实现一遍**。实现两份就是两口口径，而"W1 合并后 `smoke:device-session`/`smoke:alarms` 各红两格"就是这一族事故的真实现场。
  它是一台**编排器**：按顺序 spawn 已有工具、收集每把的**退出码**与**它们自己打印的输出片段**，汇总成一张 PASS/FAIL 表；每格的凭证必须是那把工具的原话，不许编排器替它复述。
  **真没被覆盖的只有五格**，它们才是本工具的实现部分（`grep -c 离线` 在五把设备工具里全为 0；`grep -l ACTION_SEND tools/smoke-*.mjs` 无命中）：
  ① 冷启**离线**可写 —— spec §1 那句"断网也能记"目前唯一的设备侧空白；
  ② 分享建任务 —— Task 27 只有 jsdom 单测加 `share-activity-literals.test.ts` 的字面量守卫，`SEND` intent 落到真机再走到确认屏那一趟**从未跑过**；
  ③ 跨版本升级安装后的第一帧 —— R-P3-Z2 的手工实测做过一次（`install -r -d` 保留数据后 `getRegistrations()` 归零、`controlled:false`），没有常设格；
  ④ 时区那一格 —— R-P3-Z 的"设备可见那半"至今挂在台账欠账上（设置页那句话 + 日界线在真机上）；
  ⑤ 反向钉住"一个厂商 Kit 都没接"（见 ZZ-5）。

- **ZZ-2 Step 2 的 `adb emu kill` 与同一句里那句"只杀自己起的进程"自相矛盾，照正文写会毁掉那台共享设备**。证据：五把工具全部只通过 `requireDevice` 碰设备，而它在 `adb devices` 为空时**只是 die 并打印那行现成的 emulator 命令**（`tools/webview-cdp.mjs:62-70`），从不自己起、也从不自已杀。
  若本工具自己 `emulator -avd Medium_Phone`，而共享的 `emulator-5554` 还活着，`adb devices` 就有两条，而 `requireDevice` 取的是 `listed[0]`（`:71`）—— **选到哪台不确定**；跑完再 `adb emu kill` 就把控制器那台长期设备关掉了。
  裁决：**本工具不管 AVD 生命周期**，前置沿用 `requireDevice` 那份（缺设备 → 非 0 + 下一步命令）；另新增一格：`adb devices` 里出现**多于一条** `device` 时当场非 0 并指名"这台工具只认唯一那台设备，请关掉多余的"。这一格不是洁癖 —— 它就是 ZZ-4 那条"门看着在、其实看不见代码"的正面挡箭牌。

- **ZZ-3 Files 行那句"Test 新增的 id 名单用例"在当前树里没有对应物**（`ls tools/` 现取 19 把 `.mjs`，没有任何 android 编排工具，也没有给它准备的用例）。可复用的先例是 `tools/deeplink-link.mjs` 加 `apps/server/test/smoke-deeplink-link.test.ts`：**把纯逻辑抽成可 import 的模块，设备侧只留调用**，于是"没有设备也能校形状"这一格真存在。照此办理：新建 `tools/android-grids.mjs`（纯：格 id 名单、每格由哪个工具/哪段输出证明、缺前置时的判据）与 `apps/server/test/smoke-android-grids.test.ts`，用例至少三条且**必须能红**：
  - 格 id 名单逐字相等（少一格、改一名都红）；
  - 名单里每格 `tool` 字段指向的文件真实存在（`fs.existsSync`）—— 指不到就红；
  - **反向对账**：`tools/smoke-*.mjs` 里"从 `./webview-cdp.mjs` import 了 `requireDevice`"的那个集合（当前恰为五把：alarms / deeplink / device-session / secure-store / widget。判据必须写成 `import … from './webview-cdp.mjs'` 的行形状，不能用裸 `requireDevice(` —— `tools/deeplink-link.mjs:3` 那句命中在注释里）等于名单里 `kind==='tool'` 的集合。**新加一把设备工具却忘了登记，这一格当场红。**
  Step 4 的变异跟着改成：把某一格改成 `process.exit(0)`、或把某把工具从名单删掉 ⇒ 上面第二/第三条具名红，而不是"看起来绿"。

- **ZZ-4 Step 3「探测复用 `tools/docker-probe.mjs` 的形状」指错了工具**：`docker-probe.mjs` 探的是 docker 引擎。设备侧那半的形状早已另有其人 —— `requireDevice`（缺 adb / 缺设备 / 未 boot / 缺 apk 四样各给不同的下一步）、`native-stack.mjs` 的 `requireFreePort`（`:48-57`）与 `jdkOrDie`（`:63-73`），三处都是"探测失败 → 打印下一步 → `exit 1`"。裁决：**直接 import 那三枚，不许新写第四枚探测**。

- **ZZ-5 用户那条硬约束（"推送不要先接入手机厂商 kit"）目前只有服务器侧的钉子，apk 侧是空的**。已有的：`apps/server/test/push-channels.test.ts` 守着"在册通道恰好只有 `webpush`/`vendor-kit`"（`:80-83`）、`vendor-kit.isEnabled()` 恒假（`:87`）、`send()` 一个包都不发（`:103`），源头在 `apps/server/src/push/channels.ts:28` 与 `:216-241`。
  没有的：**没有任何判据证明装进手机那枚 apk 里不存在厂商 SDK**。所以第 ⑤ 格的判据取"后果"不是"配置"，并且读的是**这一次构建的产物**：
  - `createApkBuilder().mergedManifest()`（`tools/native-stack.mjs:86-90`：读的是 `build/intermediates/**/merged_manifest*/AndroidManifest.xml`，不是源清单）里不得出现 `com.huawei.` / `com.xiaomi.` / `com.oppo.` / `com.vivo.` / `com.meizu.` / `com.google.firebase.` 的 service / activity / receiver / permission / meta-data；
  - `apps/android/android/app/build.gradle` 的依赖名单同样不含这些组；
  - 变异自证：往 `build.gradle` 临时加一行 `implementation 'com.huawei.hms:push:0.0.0'` 之类的假坐标 ⇒ 本格必须红（构不出来也算红，但不许把"gradle 失败"洗成 skip）。
  这条必须落在 `smoke-android` 而不是只跑 js 的 `npm test` —— 因为它的对象是 apk 产物。

- **ZZ-6 Task 29 两处口径已过期**：
  ① 「§4 矩阵补 `smoke:push`/`smoke:android`」里的 **`smoke:push` 那一行早就在**（README §4 现有那一行写着"十三格"整段），照正文再补会写出重复行 —— 而 `readme:every-script-documented` 只拦缺失、不拦重复。本任务**只补 `smoke:android` 一行**。
  ② §9.1 标题那句"十四条"**不受护栏管**（`tools/audit-readme-commands.mjs:171-185` 只对齐 §4/§6 的文件数、用例数、e2e 条数与 build 模块数），所以那个计数得**手工对账**。本期新增的欠账目前**一条都不在 §9 里**，至少这五条要落进去并改掉"十四条"这个说法：`npm -w @tupor/android run apk` 在本机 cmd 下跑不动（`cd android && ./gradlew …` 是 POSIX 写法，`apps/android/package.json` 的 `apk` 脚本）、`tools:every-tool-documented` 缺位（本轮 `tools/README.md` 就静默漏过两行）、`widget-provider-literals.test.ts` 的字面量守卫仍缺指纹（那格在计划里明写"尚未实测"）、`smoke:device-session` 的偶红根因未收（第三个根因：页面不绘制，`text:""` 而 token/IndexedDB 全好）、R-P3-Z 的设备可见那半。
  ③ §7 那句「P1 只有 `apps/server` + `apps/web` + `packages/core` 三格；另外三格（`apps/desktop`、`apps/android`、`packages/ui`）还没建」（README:618）已确证是假话 —— 盘上 `apps/android` 有 Capacitor 工程、Java 原生四件与五把设备工具。改的时候注意 §9/§7 里指向代码的**新** `路径:行号` 都受第 6 条护栏管，写之前 `sed -n` 核一遍（`docs/superpowers/plans/**` 本身不在扫描范围，见 `tools/audit-readme-commands.mjs:72-80`）。

- **ZZ-7 Task 30 不许批量打勾**。盘上事实：本文件当前 **1 个 `- [x]` / 155 个 `- [ ]`**（`grep -c` 现取），而批1–4 早已落地并各自有台账凭证 ⇒ 这 155 个空格不是"没做"，是"做完没回写"。裁决：Task 30 的产物是**一份对账**，每个 `[ ]` 只允许三种结局 ——（**指针，2026-10-11 批5 收口时现取**：Task 28–30 逐格回写之后是 `- [x]`=**12** / `- [ ]`=**143**，行首口径 —— 只有行首那个才算框；用 `grep -o` 全文数会多算，因为模板第 3 行那句「Steps use checkbox (`- [ ]`) syntax」、本条自己、以及**这句指针**都在反引号里写了框的写法，所以这里故意不写增量数，只写取数口径：`^s*- [[ x]]`。这句话本身是裁决写下那一刻的盘上事实，不改写，只在这里标它已经被取代。）
  (a) 台账或盘上证据能指到**一次实跑的命令与退出码** ⇒ 打勾并在同一格留凭证指针；
  (b) 证据指不到 ⇒ 保持 `[ ]` 并点名欠哪一格；
  (c) 这条已被后续裁决作废 ⇒ 划掉并指向那条 `R#`。
  **禁止**用脚本一次性 replace 把 155 格刷绿。（不去加"计划复选框"的测试护栏：那会把文档断言变成测试面，成本大于收益；改为要求对账结论进台账，且 README §9 的点名欠账与之一致、两处数字写进同一条提交信息。）

**因此 Task 28 的正文这样改**：Step 1 = 编排已有六格 + 实现 ZZ-1 那五格真空白；Step 2 = 删掉 AVD 生命周期，换成 ZZ-2 那条"多设备当场非 0"；Step 3 = 指向 `requireDevice`/`requireFreePort`/`jdkOrDie`；Step 4 = 换成 ZZ-3 那三条具名红；Step 5 的提交信息照旧，但文件清单加 `tools/android-grids.mjs` 与那条 node 侧用例。
**Task 28 出口新增**：`npm run smoke:android` 在 `emulator-5554` 上**连跑两次同数**且退出码 0；缺设备 / 缺 apk / 缺 JDK / 多设备 / 端口被占**五种前置各跑一次**，全部非 0 且各自的下一步命令互不相同（不许五句同词）。

## 批 5：把 apk 那几格脚本化 + 文档与欠账

### Task 28: `tools/smoke-android.mjs` —— 逐格退出码，无设备就大声非 0

**Files:** Create `tools/smoke-android.mjs`；Modify `package.json`（`smoke:android`）、`tools/README.md`、README §4 矩阵与 §4.1；Test 新增的 id 名单用例
**出口:** 可重复跑；每格 `PASS/FAIL` 带**实跑输出片段**（不许只写"符合预期"）；缺前置 → 非 0 + 下一步命令，**绝不 skip 成绿**（与 `smoke-docker`/`smoke-nginx` 同口径）。

- [x] **Step 1:** 八格 = 批4 的手工验法（apk 存在、装得上、冷启离线可写、深链换 token、token 非明文、到期有通知、分享建任务、小组件跨进程读到快照）。**先写钉住 id 名单的那条用例**，再写工具。（**已做，口径按 R-P3-ZZ-1 改成十一格 = 6 格 spawn 已有工具 + 5 格 native**：先落 `tools/android-grids.mjs` + `apps/server/test/smoke-android-grids.test.ts`（A 逐字钉 id 名单，先红「Cannot find module」后绿 6/6），再落 `tools/smoke-android.mjs`。`npm run smoke:android` 本机 `emulator-5554`（API 34 / Chrome-153）**两次连跑都是十一格全绿、退出码 0（2026-10-11 chainA/chainB，控制器自己跑）**—— 六格 tool 的凭证是那五把工具自己打印的原话（`✓ 3 …读不出明文` / `✓ 9 陌生编号整条丢弃` / `✓ 4 那条只存在于服务器上的任务显了出来` / `✓ 5 到点真弹出了：NotificationRecord(id=786094481)` / `✓ 3 验收格 logcat 那行 today=3 ids=[…] 与文件逐字符一致 bytes=734`），四格 native 各证到（断网写入恢复后服务器 count=1 / outbox→确认屏→点确认→服务器 count=1 / 升级安装首帧 `getRegistrations()=0` 且 `visibilityState=visible` / 设置页那句话出现并改完 `timezone` 跟着进快照文件），`no-vendor-kit` 读产物八枚前缀全 0 且 `google-services.json` 不在盘上。**这一格交付里红过三次，三种根因（前两种是工具与文档自己的错，第三种才是产品缺陷）记在 README §9.1 第 21 项与台账 38.8**：注入键拼成小写 `android.intent.extra.text`（真实值是 `…extra.TEXT`）、硬判据写在会被 drain 划走的过路文件上、以及 `ShareTargetView` 把成功回执画在会被自己卸载的那块 `v-else` 里（这一条已用 jsdom 同形复现后修掉，见提交 `def64c0`）。）
- ~~**Step 2:** AVD 生命周期自理：`emulator -avd Medium_Phone …` → `adb wait-for-device` → 跑完 `adb emu kill`；只杀自己起的进程。~~（**作废，见 R-P3-ZZ-2**：本工具不管 AVD 生命周期，前置沿用 `requireDevice`；改成「`adb devices` 多于一条 device 当场非 0」那一格 `multi-device` —— `preconditionFailures` 里有它、用例 D 钉着它的专属下一步。）
- [x] **Step 3:** 探测复用 `tools/docker-probe.mjs` 的形状（探测失败打印下一步并 exit 1）。（**按 R-P3-ZZ-4 订正：不是 `docker-probe`（那探 docker 引擎）** —— 直接 import `requireDevice` / `requireFreePort` / `jdkOrDie` 那三枚，编排器不新写第四枚探测；缺前置的下一步一律出自纯函数 `preconditionFailures`。五种前置各实跑一次：no-device/no-apk/no-jdk/port-busy 均 **退出码 1、五句首句互不相同**（no-device 与 no-jdk 可组合出现）；multi-device 用假 serial 的两行喂 `preconditionFailures`（用例级，不真起第二台）。）
- [x] **Step 4: 变异**：`adb devices` 为空时改成 `process.exit(0)` → id 名单/退出码那条用例立刻红。（**按 R-P3-ZZ-3 换成具名红**：① 从 `GRIDS` 删一格 ⇒ 用例 **A** 红（`GRID_IDS … to deeply equal …`）+ **C** 红（registered vs found 集合不等）+ B 条数红（`expected 5 to be 6`）；② 把 `preconditionFailures` 改成 `return []` ⇒ 用例 **D** 红（`no-device 应当只产出一条失败: expected +0 to be 1`）+ **D2** 红。`cp -p` + `cmp` 逐字节还原、`git status` 回空。）
- [x] **Step 5: 提交**（用 `git commit -F`；消息 `feat(tools): smoke-android —— 编排五把设备工具 + 补齐离线/分享/升级/时区/无厂商 Kit 五格`，本计划的勾在同一条里）

### Task 29: 文档与欠账

- [x] README：§2 交付表加 apk 那一行；§4 矩阵补 `smoke:push`/`smoke:android`（每条要有本机实跑退出码；跑不动的进 §4.1 写清前置）；§6 换新规模；§7 里 `apps/android` 从"还没建"改成实际形状；§9 那份欠账清单里本期消掉的照实消、消不掉的（真机、真 HTTPS、Chrome 真收推送）点名保留（**本轮实际做法**：§9.1 从十四条扩到**二十条**，新增的六条就是 R-P3-ZZ 里点名的那批欠账；§2 加 `apps/android` 那一行；§7 那句"P1 只有三格、`apps/android` 还没建"按事实重写并把文件数改成指针 —— 见 `feat/tupor-p3-docs` 车道 729708c / 55e6fc8 / eb7a9b4 / 9474cbe / acef6eb，已随 `83c7dbe` 并入主车道；**本轮实跑读数**：合并后整条腿 `npm test` = 107 文件 / 1759 条（逐腿 24/389、4/72、26/395、53/903）、build 170 modules / index 198.66 kB / gzip 75.26 kB、precache 32 条、e2e 49 passed、九条门禁全 0；§9.1 最终是**二十一条**（不是二十条，第 21 项就是上面那次误诊的复盘）。）
- [x] DEPLOY：§2 表补本期新键（`ALLOWED_ORIGINS`、三枚 VAPID、~~`PUSH_INTERVAL_MS`~~ **这一枚作废，见 R-P3-U 第 6 条：间隔没有配置键，照它补会写出一枚死配置，`validate-env-surface.mjs:101` 会当场判红**），标题键数跟着走；§8 发布流程加"生成 VAPID + 给 apk 配 `ALLOWED_ORIGINS`"；§11 欠账表按 spec §11 那七行更新。（**已做**：§2 现为 17 键且 `npm run verify:deploy` 的 `deploy-md:heading-count-matches-rows` 与逐行 `config.ts:行号` 断言全 PASS，三份 `.env.example` 与之对齐 —— 唯 `docs/DEPLOY.md:630` 那段历史核账自称"§2 标题那句「13 键」"是旧话，已随本轮订正。）
- [x] `node tools/audit-readme-commands.mjs` 与 `npm run verify:deploy` 全绿（新增的每处 `路径:行号` 都受第 6 条管，写之前 `sed -n` 核一遍）。
- [x] 提交（**没按正文那一条 `-m` 单提交做**：文档车道四条 + 并回一条 `83c7dbe` + 终稿证据一条，全部用 `git commit -F`；理由与 R-P3-ZZ-6 同源 —— 一个提交只说一件事，才核对得动）

### Task 30: 计划自检（spec 覆盖 / 占位符 / 类型一致）

- [x] 逐格对照 spec：§1 做/不做表每项能指到 Task；§12 安全清单七条各有用例；指不到的补进清单。（**已做，2026-10-11**：两张对账表在 R-P3-ZZ2 第一、二节。§1 的 13 项全部有归宿，三个"不做"本来就不该有 Task；§12 七条里**只有第五条没有钉子** —— 已补 `apps/web/test/manifest-transport-guard.test.ts` 并施加六发变异自证，其中 M3 第一版护栏数得到注释里的 `assert`（去注释才有牙）。另外本轮顺手把"一个厂商 Kit 都不接"从只有服务器侧一半补上构建面那一半：`google-services.json` 那把开关必须不在盘上。）
- [x] 全文件搜 `TBD|待补|类似 Task|适当的错误处理`，有就地补齐。（**已做**：`grep -n` 现取只命中本条指令自己那一行，正文无占位符残留 —— R-P3-ZZ2 第三节贴了命令与结果）
- [x] 后批引用前批的符号（上面那一串）与定义处一字不差，以定义处为准。（**已做，但结论是"这一串里有七枚名字盘上不存在"**：`notificationIdAsync`、`scheduleReminders`、`rescheduleReminders`、`expandReminderSpec`+`REMIND_NO_DUE`、裸名 `ReminderRow`、裸名 `REMINDERS_PER_TASK` —— 逐个对照表与定义处行号在 R-P3-ZZ2 第四节，Task 2/3/4 三个小节各加了一条**作废横幅**指向定义处（不重写历史草稿，但不让下一个人再抄错：本轮写 R-P3-X-1 与 R-P3-Y-6 就是被这两处旧字面二次误导的）。存在的那几枚落点也逐枚现取，含一处形状迁移：`ReminderSpec` 现在住在 `apps/web/src/stores/data.ts:600` 而不是 core。）
- [x] 批4 spike 的版本号与实测 Origin **写回本文件**，否则下一个人拿到的还是没落地的草稿。（**已做**：R-P3-ZZ2 第五节集中写回 —— Capacitor `^8.5.2` / `@capacitor/filesystem` `^8.1.4` / `@capacitor/local-notifications` `^8.3.1`、AGP `8.13.0`、构建 JVM 21、`ro.build.version.sdk`=34（AVD `Medium_Phone`，WHPX 不是 KVM）、实测 Origin **`https://localhost`**、WebView `Chrome/113` → `Chrome/153.0.8010.57` 与那两次相反答案、设备时区读数 `GMT` / 偏移 `+00:00`。文件头 `**Tech Stack:**` 那句"版本由批4 的 spike 定"和"Kotlin +"也按事实改掉了。）

## R-P3-ZZ2：Task 30 计划自检对账（控制器 2026-10-11 在 `feat/tupor-p3-docs` 车道逐条 grep 与实跑，spec 指 `docs/superpowers/specs/2026-10-05-tupor-p3-mobile-design.md`）

### 一、spec §1「做与不做」13 项 → 指得到 Task（三项"不做"本来就不该有 Task）

| spec §1 那一行 | 指到 | 落地凭据（不是叙述，是盘上有的东西） |
| --- | --- | --- |
| Capacitor Android 壳（debug apk 侧载） | Task 22 / 23 | `apps/android/`（`capacitor.config.json` + `android/` 工程）；`npm run check:native`；五把设备冒烟都 `install -r` 那枚产物 |
| 桌面小组件（今日前 N 条，点击进任务） | Task 26a / 26b / 26c | `packages/core/src/widget.ts` + `apps/web/src/lib/widget-snapshot.ts` + `TodayWidgetProvider.java`；`npm run smoke:widget` 九格 |
| 分享接收（系统"分享到此应用"→ 建任务） | Task 27 | `ShareActivity.java` + `apps/web/src/lib/share-outbox.ts` + `share-dedup.ts`；真机那一格归批5 |
| 精确闹钟 + 通知权限 + 电池优化白名单引导 | Task 25a / 25b / 25c + Task 19/20 那三条卡片 | `apps/web/src/lib/alarms.ts`、`/phone-setup` 那一屏；`npm run smoke:alarms` 八格 |
| **HMS / AGC / `agconnect-services.json` 不做** | 裁决（R-P3-6 通道口径）+ 本期新增的钉子 | 服务端 `vendorKitChannel()` 显式 no-op（`apps/server/src/push/channels.ts:216-241`）+ `apps/server/test/push-channels.test.ts:80-103`；**构建面那半截此前是空的**，现由 `apps/web/test/manifest-transport-guard.test.ts` 钉住（见本节末"补上的那一格"） |
| **FCM / 小米 / OPPO / vivo 不做** | 同上 | 同上：那五枚坐标 + `com.google.firebase` + `com.google.android.gms` 在四份 gradle、清单与 `package.json` 里一个都不许出现 |
| 浏览器 Web Push（Push API + VAPID，自建密钥） | Task 11–16 | `apps/server/src/routes/push.ts`、`push/channels.ts`、`apps/web/src/lib/sw.ts`；`npm run smoke:push`（十三格）+ `tools/make-vapid.mjs` |
| **服务端邮件提醒 不做** | —— 正确地没有 Task | 全仓无 `nodemailer` 依赖（`grep -c nodemailer package.json` = 0） |
| 提醒的**数据与界面** | Task 1–10 | `packages/core/src/reminder.ts`（`planReminders` / `upcomingReminders` / `pruneNotifiedKeys`）+ 编辑器与列表徽章那两屏 |
| 移动断点补齐（安全区 / 44px / 抽屉无障碍 / 安装提示 / `shortcuts` 与 `share_target`） | Task 17–21 | `apps/web/test/` 里那批 mobile 用例 + `apps/web/e2e/mobile.spec.ts` |
| **Electron / Windows 端 不做** | —— 正确地没有 Task | 本分支不含 `apps/desktop`（它在 `feat/tupor-p2`） |
| **平板专属布局、多语言、应用市场上架 不做** | —— 正确地没有 Task | 全仓无 i18n 目录、无市场配置文件 |

⇒ **结论：这一格不需要补清单**，13 项全部有归宿；三个"不做"里只有厂商 Kit 那两项的**钉子**曾经只有服务器那一半，本轮补齐。

### 二、spec §12 安全清单七条 → 每条都有具名用例（第七列是本轮新加的）

| §12 那一行 | 钉它的用例 | 判据是"后果"还是"形状" |
| --- | --- | --- |
| `endpoint` 入库前校验 scheme/长度、拒内网（测试白名单在生产不生效） | `apps/server/test/push-subscribe.test.ts`（含那条「同一串 `http://127.0.0.1` 在 dev/test 收、在生产 400」） | 后果（生产 400） |
| `VAPID_PRIVATE_KEY` 只在环境变量，不进日志与错误体 | `apps/server/test/config.test.ts` + `push-channels.test.ts` | 后果 |
| SW 不拼 HTML | `apps/web/test/pwa.test.ts:1207-1216`（脏标题原样回到 `notifications[0].title` + 源码里不许出现 `innerHTML` 那一族） | 后果 + 源码形状 |
| `ALLOWED_ORIGINS` 精确匹配、不前缀、不通配 | `apps/server/test/cors.test.ts` + `config.test.ts`（`https://localhost.evil.test` 那一发） | 后果 |
| **cleartext 只在 debug；release 只允许 https** | **本轮新增** `apps/web/test/manifest-transport-guard.test.ts`：树里那份清单不许出现 `usesCleartextTraffic="true"`、`allowMixedContent` 必须是 `false`、`native-stack.mjs` 还原之后那两枚字节级 `assert` 必须还在（**去注释再数** —— 第一版没去注释，把 assert 注释掉照样数到 2 枚，护栏空转被抓出来）。release 那半**没有构建面**：仓库里没有 `network_security_config.xml`、也没有 `assembleRelease` 路径，所以那半截照原文留在未验清单里 | 源码形状 + 后果（那两枚 assert 摘掉=抛出时把放行留在树里） |
| 深链 `state` 一次性、比对失败不入库不落 token | `apps/server/test/auth-native.test.ts:65/100/116` + `apps/web/test/native-login.test.ts:396/405` + `smoke:deeplink` ⑨ | 后果（不落盘 + 界面那句中文） |
| 小组件与分享 outbox 在应用私有目录 | `apps/web/test/widget-provider-literals.test.ts`、`share-activity-literals.test.ts`、`widget-snapshot.test.ts` | 源码形状（`getFilesDir` vs `getExternalFilesDir`） |

⇒ **这一格需要补的只有一条**（§12 第五条），已补并施加六发变异自证（M1 cleartext、M2 mixedContent、M3 摘 assert、M4 冒出 release 配置面、M5 扔进 `google-services.json`、M6 插一枚 `firebase-messaging` 坐标 —— 每发**有且只有一条**具名红，其余四格保持绿；还原后四份文件与快照 `identical`）。

### 三、占位符扫描（正文要求就地补齐那一条）

命令与原文输出：`grep -n "TBD|待补|类似 Task|适当的错误处理" <本文件>` ⇒ **只命中这一条自检指令本身**（唯一一处"待补"是它让我搜的词）。正文没有占位符残留。

### 四、符号一致性：**七枚名字在盘上不存在**（表里六行，第一行是两个面），而正文与自检清单都还在引用它们

| 正文写的 | 盘上真的 | 定义处 |
| --- | --- | --- |
| `expandReminderSpec` / `REMIND_NO_DUE` | **都没有**：相对型没有截止日不是抛错，而是 `planReminders` 返回的一条中文错误串 | `packages/core/src/reminder.ts:251`（`planReminders`）与 `:293` 那句「这条"提前几分钟"的提醒没有落点：任务还没有截止日」（**是错误串，不是异常**） |
| `rescheduleReminders` | **没有**：改期联动由 `planReminders` 在展期时按派生 id 重算 | 同文件 `:251`；R-P3-A2 第 2 条（`:109-110`） |
| `scheduleReminders` | **没有**：投影出口是 `upcomingReminders(v, opts)`，返回的 `ScheduledReminder` 已带 `notification_id` | 同文件 `:397`；R-P3-Y-6（`:1691`） |
| `notificationIdAsync` | **没有**：只有同步那一枚（跨语言向量表钉的是 UTF-16 code unit 口径，不存在第二套） | 同文件 `:85`；R-P3-A2（`:100-102`） |
| `REMINDERS_PER_TASK`（裸名） | **没有**：常量是 `MAX_REMINDERS_PER_TASK`（=8） | 同文件 `:26` |
| `ReminderRow`（裸名） | **没有**：落地那枚叫 `PlannedReminderRow` | `packages/core/src/reminder.ts:201`（`export interface PlannedReminderRow extends ReminderInput`） |

处置（按 R-P3-ZZ-7 的 (c) 类：不重写历史，但**必须让下一个读者不会再抄错**）：Task 2 / 3 / 4 三个小节各加一条**作废横幅**指向定义处；`**Tech Stack:**` 那一行按落地事实改口径；本小节第四节成为符号清单的唯一对照表（Task 30 的第四条复选框因此可以打勾 —— 它要的"以定义处为准"就是这张表）。
剩下那几枚**确实存在**的名字，落点逐枚现取（这一格要的是"以定义处为准"，所以只列定义处、不列引用条数）：
`notificationId` = `packages/core/src/reminder.ts:85`；`notifyKey` = 同文件 `:64`；`WidgetSnapshot` = `packages/core/src/widget.ts:39`；
`ReminderSpec` **住在 web 装配层而不是 core** —— `apps/web/src/stores/data.ts:600`（正文把它排在 core，读正文时别去 core 找）；
`SecureStore` 落地是原生插件名 `TuporSecureStore`（`apps/web/src/lib/secure-store.ts:41` 的 `PLUGIN_NAME`）；
`ALLOWED_ORIGINS` = `apps/server/src/config.ts:154`（校验在 `originList()`，精确匹配由 `apps/server/test/cors.test.ts` 钉）。

### 五、批4 spike 的版本号与实测 Origin（Task 30 第四条要求的"写回本文件"）

- 构 apk 的依赖（现取 `apps/android/package.json`）：`@capacitor/core` / `@capacitor/android` / `@capacitor/cli` = `^8.5.2`，`@capacitor/filesystem` = `^8.1.4`，`@capacitor/local-notifications` = `^8.3.1`；AGP `com.android.tools.build:gradle:8.13.0`（`apps/android/android/build.gradle:10`），构建 JVM **必须 21**（Capacitor 8 各模块写死 `VERSION_21`）。
- **自有代码是 Java，不是 Kotlin**（R-P3-U7 / R-P3-Y-5）：五枚 `.java` 在 `apps/android/android/app/src/main/java/top/wildcreator/tupor/`；Kotlin 只出现在装进来的插件里。正文 `**Tech Stack:**` 那句"Kotlin +"已按事实改写。
- 设备侧实测面（`emulator-5554`）：`ro.build.version.sdk` = **34**（Android 14，AVD 名 `Medium_Phone`，`-gpu swiftshader_indirect`，`-no-window`；这台机器是 WHPX，加 `-enable-kvm` 会得到 "No accelerator found" 并立刻退出）。
- **WebView 的 Origin 是 `https://localhost`**（不是 `http://localhost`，也不是 `cap://`）—— 这一枚决定 `ALLOWED_ORIGINS` 填什么，也决定 CORS 那格为什么留空就会红。
- WebView 版本在本期**变过一次**：`Chrome/113`（批4 spike 当时的读数，正文只记到主版本号，见本节下方引用的那一行）→ **`Chrome/153.0.8010.57`**（2026-10-10 在同一台模拟器上复量的完整串）。两版对 `new URL('tupor://auth#…')` 给的是**相反**的答案（113：`host='' pathname='//auth'`；153：`host='auth' pathname=''`），所以解析按 `#` 手工拆这件事**不是风格选择而是跨版本判据**（R-P3-W §5、R-P3-Y-7）。
- 端上时区读数：这台模拟器的 `Intl...resolvedOptions().timeZone` 是 `GMT`，而设置页那条上报读到的偏移是 `+00:00` —— R-P3-Z 的活现场（形状闸门在 `packages/core/src/timezone.ts`）。

### 六、复选框怎么处置（R-P3-ZZ-7 的落地口径）

盘上事实：动手之前本文件是 **1 个 `[x]` / 155 个 `[ ]`**（`grep -c` 现取），而批1–4 早已落地并各自有台账节。逐条**复述**台账没有增量价值，反而会制造第二份会过期的账，所以：
- **step 级的 `[ ]` 保持不动**，它们的当前事实是**代码 + 那一串 R-P3-\* 裁决**（裁决就在本文件里，读得到）；
- **任务级对账**看两处：README §4 命令矩阵（每条都写了自己的实跑退出码与日期）与 README §10 的进度行（逐批点名"已落地"与"仍欠哪几格"）；
- **本 Task 30 自己的四条**逐条按上表打勾（每条都有本节里那行命令的输出作凭）；
- Task 28/29 的勾**留给实跑之后**（Task 28 由设备冒烟的退出码决定，Task 29 由合并后整条腿的数字决定 —— 现在就打勾就是把没跑写成跑过）。
