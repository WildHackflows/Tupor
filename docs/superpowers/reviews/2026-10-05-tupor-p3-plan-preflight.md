# P3 计划批2–批5 派发前证伪（只读审查，独立成文）

日期：2026-10-05 10:3x　审查者：另一个会话（写了 `docs/superpowers/plans/2026-10-05-tupor-p3-mobile.md` 那份计划，随后发现本工作树里有一条**并发车道正在执行批1 并同时在改这份计划**）
证据基线：HEAD `4be4498`（`feat/tupor-p1`）；所有"HEAD 实际"都读的是工作树里的落地文件，不是计划正文。

**为什么单独成文而不直接写进计划**：`2026-10-05-tupor-p3-mobile.md` 与 spec 此刻正被并发编辑（10:13 我提交时 1247 行，10:28 已是 1278 行，多出的是那条车道写的 `R-P3-P` / `R-P3-S` / `R-P3-T` 三块）。同一个文件两个写入者会互相覆盖，所以本文只做**事实与偏差的清单**，由计划的所有者一次性并入 R# 块。
**行号口径**：下文引计划的一律用 **Task 号 + Step 号**（计划已被插入 31 行，行号不可靠）；引落地代码的行号是 `4be4498` 上实测的，可以直接 `git show` 复核。

严重度标记：`【红】`照正文写下去某个提交当场红（护栏或 typecheck）；`【假】`正文对现有代码的断言不实；`【缺】`正文没交代、但落地时必须有的判据或前置。

---

## §0 先说最急的一条：批1 在途测试与计划的 API 已经分叉【假】

并行车道 10:13–10:16 落地的四份测试（仍是未跟踪状态）已经在用的导出名：

```
notificationId notifyKey planReminders upcomingReminders pruneNotifiedKeys
reminderAbsoluteId reminderRelativeId relativeOffsetOfReminderId
MAX_REMINDERS_PER_TASK MAX_RELATIVE_OFFSET_MINUTES
```
（出处：`packages/core/test/reminder.test.ts:2-6`）

计划正文定义的是另一套：Task 2 `remindOffsetMs`、Task 3 `rescheduleReminders`（计划 :321）、Task 4 `scheduleReminders({tasks, reminders, notified, now, horizonDays})`（计划 :355/:371）。对照结论：

- `notificationId` / `notifyKey` 两边**同名同签名**（`notificationId(taskId, remindAt)`），不用动。
- Task 4 的 `scheduleReminders` ≈ 在途的 `upcomingReminders`；Task 2+3 的"相对展绝对 + 改期联动"在在途实现里被**合成一个 `planReminders`**（编辑器输入 → 待写行），并配 `reminderRelativeId` / `relativeOffsetOfReminderId` 这对派生 id。
- 也就是说：**计划按三个函数写、车道按两个函数 + 派生 id 落地**。批1 落地后再照计划派发批4/批5，会拿到一份不存在的符号表（计划 Task 30 的自检清单 :1267 现号 1298 就点名了 `scheduleReminders`）。

车道那套"相对型判据只看 `id`，不看 `due_at - remind_at` 的分钟差"（`reminder.test.ts:18-20`、`:124-165`）是**更好的设计**，两点已替它核过：

1. 派生 id 用版本位 `f`（在途测试 :141 断"uuidv7 恒 7、`repeatOccurrenceId` 恒 5、相对型恒 f"）。`packages/core/src/validation.ts:46` 的 `UUID_RE = /^[0-9a-f-]{36}$/` **不检版本位**，`validateReminder` 对 `task_id` 用的也是同一条形状（`:138`）；已有先例 `packages/core/src/repeat.ts:135,139`（`repeatOccurrenceId` 就是靠这条"形状对、版本位不校"的空子做幂等 id 的）。所以派生 id **不会被服务器列白名单或校验拒掉**（`packages/core/src/columns.ts:25` 的 `ALLOWED_COLUMNS.reminders` 只列名不校验形状）。
2. 16 位装不下的提前量 `reminderRelativeId` 回 `null` 而不是回绕（在途测试 :158-164）——与"大声失败不回绕"的本仓纪律一致。

**建议并入的 R# 文字**：批1 以落地代码为准（`planReminders` / `upcomingReminders` / `pruneNotifiedKeys` + 派生 id），计划的 Task 2/3/4 改写为"判据落在派生 id 上"的版本，符号清单同 §4 一并更新；`notificationId` 的跨语言向量表（在途测试 :52-59，六条字面量，含两条符号位为 1 的输入）要原样抄进批4 的 Kotlin 任务，作为**同一组数字的双端断言**。

---

## §1 批2（Task 9–16：`ALLOWED_ORIGINS`、CORS、VAPID、四个端点、`push_outbox`、`smoke:push`、SW）

| # | 正文断言 | HEAD 实际 | 判定 |
| --- | --- | --- | --- |
| 1.1 | Task 9 把 `allowedOrigins` 加进 `config.ts` 后单独提交 | `tools/validate-env-surface.mjs:132` 有一条 `config:every-field-has-a-reader-outside-config`：`ServerConfig` 的每个字段**必须在 `config.ts` 之外有读者**，豁免表只有 `dataDir`/`accessTtl`（`:134-135`）。光加字段、CORS 中间件还没上 → 当场红 | 【红】Task 9 与 Task 10 必须同批提交，或显式登记豁免并写明理由 |
| 1.2 | 正文把该护栏描述成"环境变量集合必须三处相等" | 那个工具是 **11 条检查**（`docs/DEPLOY.md:22` 的标题就写"11 条三方对齐"），除两份 `.env.example` 与 §2 表之外还包含 `deploy-md:row-citation-mentions-its-own-key`（每行必须写 `config.ts:N` 且该行提到自己的键名）与上面 1.1 那条 | 【假】"六处联动"这个说法要改成"11 条护栏里会被触发的哪几条 + 具体行号" |
| 1.3 | Task 11 的 `Files:` 只列 `deploy/.env.example`、`apps/server/.env.example`、`docs/DEPLOY.md` | `apps/server/src/config.ts` 不在列。三个 VAPID 键先进 example 与表 = 死配置，红 `env-example:*-has-no-dead-key` 与 `deploy-md:table-has-no-extra-row`；且 §2 每行必须引 `config.ts:N` | 【红】Files 补 `config.ts`，并把 §2 标题的"13 键"改成 16（`docs/DEPLOY.md:190` 实测是 13 键，`:211` 那句"两边都是这 13 个键"同步改） |
| 1.4 | Task 10 用例写 `startTestServer({ allowedOrigins: [...] })` 与 `startTestServer({})` | `apps/server/test/helpers/test-server.ts:19-22` 的 `TestServerOpts` 三个键（`ssoBaseUrl`/`ssoClientId`/`ssoClientSecret`）**必填**；`:65-70` 的 env 注入是逐键手写映射（现有可选通道：`accessTtl`、`trustProxyHops`、`rateLimit`）。照抄两句连 `typecheck` 都过不了 | 【红】Files 补 `test-server.ts`，正文加一步"给 opts 加 `allowedOrigins?: string[]` 并在 `:65` 那段映射里透传 `ALLOWED_ORIGINS`" |
| 1.5 | Task 10 Step 3「CORS 挂到 `securityMiddlewares` 之后不影响本用例，所以补一条"错误页与 404 也带 CORS 头"，挂错顺序时那条红」 | 404 在 `apps/server/src/app.ts:81`、限流在 `:48-49`，二者都在 `:37` 的 `securityMiddlewares` **之后**。CORS 无论挂 `:37` 前还是后，都早于 404 → 这条断言两种顺序同绿，抓不到"挂错位置" | 【假】顺序判据要换观测面（例如断 `OPTIONS` 预检**不进** `apiLimiters`，或断"上游 500 也带 ACAO"） |
| 1.6 | 沿 1.5 的挂载位 | `app.ts` 序列实测：`:35` push 专属 json → `:36` `express.json` → `:37` `securityMiddlewares` → `:42` health → `:48` `apiLimiters` → `:49` `authLimiters` → `:56-68` 路由 → `:74` static → `:81` 404 → `:82` 错误处理；全仓 `src/` grep `cors` 零命中。`security.test.ts:96-106` 钉着"429 必须带 CSP"（安全头早于限流）→ **新中间件不许挪 `:37`** | 成立，但这条既有用例应写进正文当"护栏叠加"提示 |
| 1.7 | Task 12「新迁移：两张表 + `users.push_opt_in`」 | `apps/server/src/db/migrations.ts:19` 已有 `push_opt_in INTEGER NOT NULL DEFAULT 0`，`:71-75` 已有 `CREATE TABLE devices (... last_seen_at INTEGER NOT NULL)`。本期真正新增的只有 `push_subscriptions`（+ Task 14 的 `push_outbox`） | 【假】迁移清单改成"两张新表 `push_subscriptions`/`push_outbox`；`devices` 与 `push_opt_in` 已在 001，只需给它们加读者" |
| 1.8 | Task 12「sso 登录与 refresh 顺带打点 `devices.last_seen_at`」+ 正文引用 `REFRESH_TTL_DAYS` | refresh 不在 `routes/sso.ts`（那文件只有 `:47` 一条 `r.post('/exchange')`），在 **`apps/server/src/routes/auth.ts:37`**；`auth/*.ts` 里没有 `REFRESH_TTL_DAYS` 这个常量，实际是 `config.refreshTtlDays`（`auth/cookies.ts:27`，env 名与上界在 `config.ts:110`/`:86`） | 【假】两处文件指错，符号名不存在 |
| 1.9 | Task 14 写 `config.pushIntervalMs ?? 60_000` | `ServerConfig` 现有 13 个字段（`config.ts:7-51`）里没有 `pushIntervalMs`，也没有任何 interval 类键 | 【红】加它就是**第二次**"六处联动"（1.3 那套护栏全适用），而且 `?? 60_000` 与 config 缺省是两套真相；建议要么正经做成配置项（含 Files 补 config/example/表），要么照 `trash-janitor.ts` 那样把周期写成模块常量 + 参数注入 |
| 1.10 | Task 13/15 用 `web-push` | 全仓（含根 `package-lock.json`）**零 `web-push`** 命中 | 【红】Files 必须补 `apps/server/package.json` 与 `package-lock.json`，并走既有纪律：`docker-deploy.test.ts:101` 与 `validate-docker-artifacts` 钉三份 workspace manifest 与锁一致；装依赖按本机规矩走 npmmirror |
| 1.11 | Task 15 新增 `npm run smoke:push`，Files 只列 `tools/README.md` + `package.json` | `tools/audit-readme-commands.mjs:55` 那条 `readme:every-script-documented` 要求**每个 script 都出现在根 README §4 矩阵** | 【红】Files 补 `README.md`（§4 那一行 + §4.1 若它需要前置条件） |
| 1.12 | Task 15「假 endpoint 自建、端口自取」 | `tools/free-port.mjs:16` 的 `freePort` 已是共用夹具（`smoke-entry.mjs:14`、`smoke-docker` 都在用）；自签证书只在 `smoke-nginx.mjs:100/116` 内联且未导出 | 【缺】正文应点名复用 `freePort`（这条正是本仓"别写死端口"的既有纪律）。车道在 R-P3-P 里已选 `generateRequestDetails()` + 本地 http，那 1.12 只剩"端口取自 `freePort`" |
| 1.13 | Task 7/14「服务器写入口拒绝客户端改 `channel='push'` 行的 `delivered_at`」 | 落地面核实：`packages/core/src/validation.ts:158,161` 原样收 `delivered_at`，`columns.ts:25` 把它放进白名单，判定发生在 `apps/server/src/repos/sync.ts:148 applyPush` 的阶段 B（`:166`/`:171` 的 `out.rejected.push({table, id, error})`，中文、多条用 `；` 连）。**既有用例有一批就是送 `delivered_at: null` 的**：`me.test.ts:138`、`ownership.test.ts:138`、`sync-pull.test.ts:76`、`sync-push.test.ts:73`、`trash.test.ts:85`、`packages/core/test/helpers/engine-suite.ts:51` | 【缺】判据必须写成"**提交值与库内值不同才拒**"（`null` vs 库内 `NULL` 相等 → 那批夹具不红）。写成"出现该字段即拒"会一次红掉六处夹具 |
| 1.14 | Task 16「`sw.js` 今天只有 install/activate/fetch 三个 handler」+ 用 `pwa.test.ts` 的 SW 垫片加格 | handler 数核实为三（`apps/web/public/sw.js:84,88,97`；预缓存只加了 `precacheAll`，没加 handler）。但 `apps/web/test/pwa.test.ts:251` 的 `fire(kind)` 是字面量联合 `'install'\|'activate'\|'fetch'`，`:336-349` 的 `selfShim` 没有 `registration`/`showNotification`/`clients.matchAll`/`openWindow`，`FiredEvent` 只有 `respondWith`/`waitUntil` | 【红】正文需先有一步"加宽垫片与 `fire` 的联合类型"，否则 Task 16 的第一条用例编译不过；Files 补 `apps/web/test/pwa.test.ts` |
| 1.15 | Task 16 的判据符号 `isNativePlatform()` | 全仓 `apps/web/src` + `packages/core/src` **零命中**；`apps/web/src/lib/` 现有 13 个文件里没有 platform 模块 | 【假】要么点名从 `@capacitor/core` 引 `Capacitor.isNativePlatform()`，要么在本仓新建那个 lib 并把它进 Files；注意车道在 R-P3-T 第 8 条已实测 apk 里 `hasSW=true hasPush=false`，"SW 在 apk 里要不要注册"这一格**必须**由这个判据决定，别留含糊 |
| 1.16 | 批2 任意位置引用 `文件:行号` | 计划 801–975 段实测**没有** `文件:行号` 形式的引用（只有 spec §号）。但反向风险成立：Task 9/10/13/14 一旦在 `config.ts` / `app.ts` 插行，README 的行号引用立刻漂并红两条护栏（`audit-readme-commands.mjs:150`、`:155`）——受影响的有 `README.md:149`（`config.ts:60-65`）、`:167`、`:168`、`:169`、`:698`、`:703`（`app.ts:30`）、`:659`（`app.ts:88`），DEPLOY §2 那 13 行的 `config.ts:N` 由 `validate-env-surface.mjs:121` 钉 | 【缺】正文应加一句"改完 `config.ts`/`app.ts` 立即重跑 `npm run verify:deploy` 并同步这些行号"，并把这一格列进批2 出口判据 |

---

## §2 批3（Task 17–21：移动 project、safe-area、抽屉无障碍、触摸目标、安装提示）

| # | 正文断言 | HEAD 实际 | 判定 |
| --- | --- | --- | --- |
| 2.1 | 「今天 `playwright.config.ts` 只有 1280×800 一个 project」 | project 数=1 对（`:43` `[{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }]`），但**生效视口是 1280×720**：实跑 `require('playwright-core').devices['Desktop Chrome'].viewport` → `{"width":1280,"height":720}`，project 级 `use` 覆盖了顶层 `use.viewport`（`:41` 写的 800 从未生效）。顶层 `workers:1`(`:32`)、`fullyParallel:false`(`:33`)、`retries:0`(`:35`)、`timeout:60_000`(`:29`)、`expect.timeout:10_000`(`:30`)，且**没有 `webServer`**，靠 `globalSetup: '../server/test/helpers/e2e-stack.ts'`(`:44`) | 【假】数字订正；顺带说明"加 project 只需动 `:43` 一处"，正文 Step 1 那句"一次加两处"不成立 |
| 2.2 | 批3 全文没有 e2e 时长判据 | `apps/web/e2e/app.spec.ts` 实测 **33 格**，`workers:1` + `retries:0` + 单格 60s 上限。第二个 project 一加就变 66 格**串行**，四倍量级的现场（离线格、`setOffline` 四格 `:201/:514/:546/:1004`、`secondDevice` 两格 `:227/:310`）全双跑 | 【缺】必须写明"预期时长量到多少、超预算怎么办"，否则批3 的出口判据会被"跑得慢"误判成"回归" |
| 2.3 | 正文指望 `test.skip(browserName !== 'chromium')` 挡住不适用的格 | 那条 skip（`app.spec.ts:390`，IME 用例）按 `browserName` 判，而新 project 若也是 chromium 内核（`...devices['iPhone 13']` 的 `defaultBrowserType` 同样是 chromium），**skip 不生效**，IME 格会在移动视口重跑。唯一有效杠杆是正文另处提过的 `testInfo.project.name` | 【假】判据写成"按 `project.name` 排除"，并逐格点名哪些格子必须排除（IME / `secondDevice` / 离线族） |
| 2.4 | 「`apps/web/test` 那 22 个文件」 | 顶层 `.ts` = **23**（22 个 `*.test.ts` + `setup.ts`），加 `test/helpers/{identity,landed}.ts` = **25**。另 `playwright.config.ts:9` 的注释"vitest 那 40 多个"也已过期 | 【假】计数订正（本仓有"文档数字由护栏实跑核对"的既有纪律，README §6 那套） |
| 2.5 | Task 18 用 `[data-test="app-topbar"]`、`[data-test="app-shell"]` 当锚点 | 两个锚点 HEAD **都不存在**：顶栏是 `<header class="topbar">`（`AppTopbar.vue:39`，只有子按钮有 data-test：menu/search-box/help/settings/leave）；外壳是 `id="app-shell"`（`App.vue:22`），且 `padding-bottom` 不在 `AppShell` 而在其 `.body`/`.content` | 【红】要么改用既有锚点，要么先补 `data-test` 并同步 `shell.test.ts:765` 那条源码字符串锚点守卫（它断的是"源码含 `data-theme="auto"`"这类字面量，改锚点会牵动它） |
| 2.6 | Task 20 的 filter 里用 `data-inline` 排除行内元素 | `grep -rn "data-inline" apps/web packages` → **0 命中**，Step 2 也没说要加 | 【红】不加则该 filter 永远空转（"看起来有判据其实没测"这一类，本仓已反复印过） |
| 2.7 | Task 21 断 `LIMITS.taskTitle` | `packages/core/src/validation.ts:7`：`LIMITS = { title: 500, note: 20000, listName: 50, tagName: 30, color: 20, icon: 20, repeatRule: 50 }`，**没有 `taskTitle`** | 【假】改 `LIMITS.title` |
| 2.8 | Task 21 的新 `mobile.spec.ts` 用 `waitServerRows` | 它是 `e2e/app.spec.ts:39` 的**文件内 const**，`e2e/helpers.ts` 未导出（helpers 导出的是 `waitSynced`/`pullTasks`/`addTask`/`login` 等） | 【红】先把它提进 `e2e/helpers.ts` 再引用（这条正撞本仓"等服务器落数不能只 `waitSynced`"那条既有判据） |
| 2.9 | Task 21 要求 manifest 的两枚 `shortcuts` | 正文另处对**每条** shortcut 断 `url` 含 `/today`，与它自己要求的第二枚"快速添加"自相矛盾（`router.ts` 没有 `/quick-add`，快速添加是浮层不是路由） | 【假】判据按各自 url 断，别写统一子串 |
| 2.10 | Task 21 新建 `/share-target` 路由 | `apps/web/src/router.ts:23-37` 无这一格，且 `:37` 是 catch-all `/:any(.*)` redirect → **新路由必须插在它之前**，否则永远命中不了 | 【缺】正文学一句位置约束 |
| 2.11 | 「`index.html` 写了 `viewport-fit=cover`、有 manifest link」 | `:5` 原文 `width=device-width, initial-scale=1, viewport-fit=cover`；`<link rel="manifest" href="/manifest.webmanifest">` **在**（`:11`，由 `test/smoke.test.ts:24`、`test/pwa.test.ts:461` 守着）；`theme-color: #ffffff`(`:7`，`pwa.test.ts:433` 断它等于 `manifest.theme_color`)；`apple-touch-icon` 在(`:15`) | 成立（历史上"manifest link 不在"那句已在 P1 翻正，别再照旧文抄） |
| 2.12 | 「全工程 0 处 `env(safe-area-inset-*)`」「移动断点只有 767px 三处」「只有 `CalendarView` 写了 `min-height:44px`」 | 三条**全部实跑核过**：`grep -rn "safe-area" apps/web` → 空；`@media` 恰 3 处（`AppShell.vue:96`、`AppTopbar.vue:59`、`tokens.css:21`，全 767px，无 640/1023）；`min-height: 44px` 唯一一处 `CalendarView.vue:129`（其余 `min-height` 是 `AppShell.vue:93`=0、`FocusView.vue:97`/`StatsView.vue:92`=2px）；padding 6px 一档核实 `AppSidebar.vue:53`、`AppTopbar.vue:55/56`、`TaskEditor.vue:275/280`、`SettingsView.vue:392/395` | 成立 |
| 2.13 | 抽屉五缺（第二份侧栏 / 无遮罩 / 无 ESC / 无焦点陷阱 / 无 `aria-expanded`） | 五条全中：`AppShell.vue:83` `<AppSidebar v-if="menuOpen" class="drawer" @click="menuOpen = false" />` = 靠点自己关闭；`:95` `.drawer{position:fixed;inset:48px 0 0 auto;z-index:5}`；`:34-47` 的 `onKeydown` 只走 `resolveShortcut`，无 ESC；`AppTopbar.vue:40` burger 只有 `aria-label`，`aria-expanded` 全工程只在 `ListManager.vue:99`、`TaskRow.vue:79` | 成立。另附一条**给批3 松绑的事实**：`grep` `menu`/`burger`/`drawer` 在 `test/`、`e2e/` **0 命中**，抽屉当前零覆盖 → 改成遮罩关闭不会红既有用例 |
| 2.14 | Task 19 的 `Files:` 把 `src/stores/ui.ts` 列为 Modify | `menuOpen` 是 `AppShell.vue:26` 的**局部 ref**，`ui.ts` 里没有这一格（现只有 `editingId`/`showHelp`/`pendingFocusAdd`） | 【假】那是新增状态不是改既有；正文应说清"搬进 ui.ts"还是"留在组件内"，两者对无障碍四件的实现位置有影响 |
| 2.15 | 正文要 `colorScheme:'dark'` 一档 + "深色此前只由一条断属性存在的用例守着" | `App.vue:22` **硬编码** `data-theme="auto"`（src 内无第二处、无切换逻辑），深色只由 `tokens.css:21` 的 media query 给；守它的 `shell.test.ts:765-770` 断的是**源码字符串含 `data-theme="auto"`**（属性存在，非生效） | 成立（正文那句判断准确） |
| 2.16 | 「安装提示零命中」+ manifest 现字段 | `beforeinstallprompt`/`appinstalled`/`prompt(` 在 `src`、`test`、`e2e` 全 0 命中；`manifest.webmanifest` 实测 15 行（`name/short_name/description/start_url=/today/scope=//display=standalone/background_color/theme_color=lang=zh-CN/icons[192,512 "any maskable"]`），确无 `shortcuts`/`share_target` | 成立 |
| 2.17 | 正文用 `(pointer: coarse)` 自证移动形态 | Playwright 的 `isMobile`/`hasTouch` 只模拟视口与 touch 事件，**没有媒体特性模拟**，静态读代码也证不了 coarse=true | 【缺】这一格只能实跑量（`matchMedia('(pointer: coarse)').matches`），量不到就写"未验"，不许按既有文档口径写成"已覆盖" |

---

## §3 批4–批5（Task 22–30：apk 壳、SecureStore、深链、闹钟、快照、分享、`smoke-android`、文档）

| # | 正文断言 | HEAD 实际 | 判定 |
| --- | --- | --- | --- |
| 3.1 | spec §4「服务器侧不用新增认证逻辑」 | 底座确实在：`routes/sso.ts:19` `PLATFORMS=['web','windows','android']`、`:60-66` 非 web 分支把 token 放响应体；`auth/cookies.ts:66 bearerOf()`；`auth/middleware.ts:55` `cookie[AT] ?? bearerOf(...)`；`routes/auth.ts:37-51` refresh 也认 body。**缺**：`/auth/native/start`、`/auth/native/callback` 两条 GET 302、`redirect_uri` 拼装、一次性签名 `state`（`src/auth/` 里没有任何 hmac/state 工具）、`tupor://…#fragment` 产出，以及 `app.ts` 挂载位——现 `:56-68` 只挂 `/api/*`，**新的 GET 深链路由若排在 `:81` 那条 404 JSON 之后会被吞掉** | 【假】措辞改成"底座复用，四条东西全是新增"，并在 Task 24 写死挂载顺序判据 |
| 3.2 | Task 24 假定 core 能从 SecureStore 直接取 token | `packages/core/src/api/client.ts:32` 是 `authToken?: () => string \| null`（**同步**），调用点 `:79 const token = deps.authToken?.() ?? null`，`:82` 塞进 `Authorization` | 【红】必须规定"内存镜像同步喂 + 冷启先异步灌一次"的形状，否则每个请求都拿不到 token（这是深链登录后"看着成功、其实 401 循环"的形状） |
| 3.3 | Task 24「用现成的 `apps/server/test/helpers/mock-auth-center.ts` 在宿主起一台，把 authorize 整跳验到底」 | `startMockAuthCenter()`（`:41`）确实是真 TCP（`:150 server.listen(0,'127.0.0.1')`，返回 `{url, codeFor, calls, close}`），e2e 栈也已在用（`helpers/e2e-stack.ts:137`）。但它 `respond()` **只认 `POST /api/token`**（`:150` 之后 `req.url !== '/api/token'` → 404），**没有 `/authorize`、没有 302、不发 `Location`**；`/authorize` 那一页是另一份实现（`apps/web/e2e/helpers.ts:111` 用 `route.fulfill` 现造，其 `:100` 注释明写"这个 helper 从来没有 /authorize 页面"），而 `apps/web` 禁 import node 侧 `.ts` | 【假】"authorize 腿"要么给 mock 加一条 GET `/authorize` → 302，要么在原生侧用例里自带假授权页；正文现在两样都没写 |
| 3.4 | spec §2 那条 `.gitignore` 提醒：「`android/build/`、`android/app/build/`、`android/.gradle/` 三行**不含斜杠**、任意深度都盖得住」 | 原文（`.gitignore` 行号即 HEAD）：`23 android/app/src/main/assets/public/`、`24 android/build/`、`25 android/app/build/`、`26 android/.gradle/`、`29 agconnect-services.json`、`5 release/`。**这四行全都含斜杠 → 全部锚定仓库根**。`git check-ignore -v` 实测：`apps/android/android/app/src/main/assets/public/x`、`apps/android/android/app/build/x`、`apps/android/android/.gradle/x`、`apps/android/android/build/x` **四条一律 exit=1（不被忽略）**，只有 `apps/android/agconnect-services.json`（命中 `:29`）与仓库根的 `android/app/build/x`、`release/x` 被忽略 | 【假】Task 22 Step 1 那两行新增不够，要**四行**（或直接改 `**/` 形式），并把"跑完 `cap sync` 后 `git status` 仍干净"当验收；这条车道已在 R-P3-S 里补了一半，仍漏 `.gradle/` 与 `android/build/` |
| 3.5 | Task 26 快照投影"内部只用既有 `todayTasks()` + `scheduleReminders()`" | `packages/core/src/views.ts:49 todayTasks(v: ViewInput): Task[]` ✓；`time.ts:64 wallPartsInTz`、`:75 composeWallInTz` ✓。但 `ViewInput`（`views.ts:7-13`）**不含 reminders 字段**，而 `packages/core/src/reminder.ts` 在 HEAD **不存在**（Task 4 未落地）；另外 `apps/web/src/lib/export.ts:70 buildJson(src)` 的 `ExportSource` 只管 tasks/lists/tags，**不含 reminders**，且它走 `Blob`+`a.download`（DOM 专属，落不了 `files/`） | 【假】快照的数据源必须显式声明为 Task 6 的 `state.reminders`（尚未落地）；符号名同 §0；"复用导出那条写盘路径"这个隐含假设不成立 |
| 3.6 | Task 25/26/27 的 `Files:` 写 `Modify MainActivity.kt`、`Modify AndroidManifest.xml` | `ls apps` 只有 `server`、`web`——`apps/android` **完全不存在**，全仓无 `capacitor.config.*`、无任何 `intent-filter`。这三处是 Modify 一个还不存在的文件 | 【缺】硬依赖 Task 22 的 `cap add android` 先落；并且这三条用了 `apps/android/.../` 省略号路径，**无法直接 `git add`**，要写成全路径 |
| 3.7 | Task 28「`smoke:android` 逐格退出码，无设备就大声非 0」 | `package.json` 现有 scripts：`dev:server`/`dev:web`/`test`/`test:e2e`/`typecheck`/`lint`/`build`/`check:native`/`smoke:entry`/`verify:deploy`（=`validate-docker-artifacts && validate-env-surface && validate-nginx-template && validate-docker-npmci && audit-readme-commands`）/`smoke:docker`/`smoke:nginx`/`docker:build`。**`smoke:*` 一个都不在 `verify:deploy` 里**；"无环境就大声失败"的现成实现是 `tools/docker-probe.mjs:28 requireDaemon()` → `:35 process.exit(1)`（`smoke-docker.mjs:4-7` 的注释就是这条纪律） | 【缺】正文必须点名 `smoke:android` 归哪一档：接进 `verify:deploy` 就等于让无安卓机的环境必红；不接则要按 `smoke:docker` 的先例写"前置 + 本机退出码 + 欠账表"，并按 1.11 补 README §4/§4.1 两行 |
| 3.8 | 正文多处写 `.env.example`「两份」 | 实测**三份**：`apps/server/.env.example`、`apps/web/.env.example`、`deploy/.env.example`（`validate-env-surface` 只管后两份 + `config.ts` + DEPLOY 表，但正文说"两份"会让人漏掉 web 那份） | 【假】措辞订正 |
| 3.9 | Task 23 用 `androidx.security` 的 EncryptedSharedPreferences | 与代码无关的一条，但 `dl.google.com` 可达已实测（车道 R-P3-S 的 spike 里 Gradle 依赖解析通过）。附一条**本仓纪律**：正文若写"实测某版本起只支持…"这种没在本机跑过的版本号，一律改成判据（车道在 R-P3-P 里对 `aes128gcm` 就是这么改的，可作范本） | 【缺】保持"不写没量过的数字"这条口径，Task 23 现在没有违反 |
| 3.10 | `apps/android/README.md` 与 `docs/DEPLOY.md` 要记 apk 构建组合 | 车道的 R-P3-S 已量到：Gradle 8.14.3 + AGP 8.13.0 + minSdk 24 / compileSdk 36 / targetSdk 36，`app-debug.apk` = 4,289,576 字节，`BUILD SUCCESSFUL in 3m47s`；构建 JVM 必须 ≥21（Capacitor 8 各模块写死 `VERSION_21`），修法 `-Dorg.gradle.java.home=<Android Studio jbr=OpenJDK 25.0.2>`，不动共享的 `~/.gradle/gradle.properties` | 成立（并入计划时注意：Task 22 Step 2 那句"JDK 走 17"是错的，车道已订正，别再抄回正文） |

---

## §4 并入方式建议（给计划的所有者）

1. §0 那条最急，**批1 一落地就订正**（否则 Task 5 之后的派发词里全是死符号）。建议直接在 Task 2/3/4 头上各挂一个 `R-P3-N` 块，写"以落地代码为准 + 落地符号清单 + 为什么派生 id 判据更强（附 `validation.ts:46`/`repeat.ts:139` 两条证据）"。
2. `【红】` 七条（1.1、1.3、1.4、1.9、1.10、1.11、1.14、2.5、2.6、2.7、2.8、3.2）都是**Files 清单不全**或**照抄即编译不过**这一类，逐条补进对应 Task 的 `Files:` 就够，不改设计。
3. `【假】` 八条（1.2、1.5、1.7、1.8、1.15、2.1、2.3、2.4、2.9、2.14、3.1、3.3、3.4、3.5、3.8）是对现有代码/数字的断言不实，按本仓先例要**连同证据行号写回正文**。
4. `【缺】` 五格是判据缺失：e2e 时长翻倍（2.2）、`(pointer:coarse)` 只能实跑（2.17）、`delivered_at` 的"不同才拒"口径（1.13）、路由插入位置（2.10）、`smoke:android` 归哪档门禁（3.7）。
5. 行号漂移那一条（1.16）建议做成批2 出口判据里的一句："改 `config.ts`/`app.ts` 后 `verify:deploy` 必须绿，README 与 DEPLOY 的 `文件:行号` 引用同批改"。

## 附录 取证命令（都可只读复跑）

```bash
cd .worktrees/feat-tupor-p1
git rev-parse --short HEAD                       # 4be4498
grep -n "push_opt_in\|CREATE TABLE devices" apps/server/src/db/migrations.ts
grep -n "every-field-has-a-reader" tools/validate-env-surface.mjs
grep -n "authToken" packages/core/src/api/client.ts
grep -n "android\|release/" .gitignore
git check-ignore -v apps/android/android/app/build/x ; echo $?   # 1 = 没被忽略
node -e "console.log(require('playwright-core').devices['Desktop Chrome'].viewport)"  # {1280,720}
ls apps/web/test/*.ts | wc -l ; ls apps/android 2>/dev/null      # 23；后者不存在
```
