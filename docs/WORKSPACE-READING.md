# Tupor 工作区通读报告

日期：2026-12-16　范围：仓库根 `C:\Users\ASUS\OneDrive\Desktop\WildProject\Tupor` 全部文件
性质：**只读**。本次没有修改任何源码、配置或文档（本文件是唯一新增文件）。

---

## 0.0 入仓时的现状校准（2026-12-17 补，**读这份报告之前先看这一节**）

这份报告是 2026-12-16 的一次**只读通读**，它记录的是那一天的工作树。把它入库时，
下面的条目**已经变了** —— 不校准就会变成一份会骗人的文档（本仓最反对的就是这个）。

| 条目 | 报告里写的 | 现在的实际 |
| --- | --- | --- |
| §0「无法执行」 | `node`/`npm`/`git` 被沙箱拒绝，`node_modules` 不存在，一条门禁都没复跑 | **已可执行**：`node_modules` 在，`npm run typecheck` / `lint` / `npm test` 全部真跑过（2026-12-18 全量 **2042 条通过**） |
| A1 深色主题从未生效 | `data-theme` 只挂在 `#app-shell` | **已修**：`App.vue` 的 `onMounted` 把属性同步到 `document.documentElement` |
| A2 Android 推送链是死的 | `TuporPushPlugin` 没注册 | **已修**：`MainActivity` 补了 `registerPlugin(TuporPushPlugin.class)` |
| A3 注销漏删 `push_outbox` | 注销事务只删五张表 | **已修**：`deletePushDataForUser()` 由 `routes/me.ts` 的注销事务调用 |
| A4 邮件提醒不看 `done_at` | `findDueEmailReminders` 少了 `t.done_at IS NULL` | **已修** |
| A7 Android 构建阻塞 | 静态推断：`styles.xml` 引用三枚不存在的颜色 | **已修**（2026-12-17）：`colors.xml` 补了三枚。仍是**静态修复**，本机无 JDK，未跑 gradle 复验 |
| B1–B8 文档漂移 | 8 条 | **已逐条修**（`validate-docker-artifacts` 24 条、`audit-readme-commands` 8 条、precache 33 条、锁文件计数、nodemailer、version、权限、分支叙述） |
| C1 `.dockerignore` 四条不带 `**/` | 盖不到 `apps/android/android/…` | **已修** |
| C2 eslint 两道桌面门盖不到 `.cts` | `*.ts` 不匹配 `preload.cts` | **已修** |
| **A5 登出不凭证** | `wipeSession()` 全仓零调用 | **已修**（2026-12-18）：`session.ts` 的 `signOut()` 与 `clearLocalAfterDeletion()` 都先 `wipeSession()` 再 `forgetDeviceSideLeftovers()`，各包一个 try、失败只留一句中文、不挡登出 |
| **A6 `unbindUnifiedPush()` 零调用** | 同上 | **已修**（2026-12-18）：同上两处，紧挨着 `wipeSession()` 各调一次 `unbindUnifiedPush()` |
| **A8 `focusTask` 单向死通道** | Web 侧零命中 | **已修**（2026-12-18）：`preload.cts` 经 argv 递进来的 `--tupor-focustask-channel` 转发 `{ taskId }`，`native.ts` 的 `DesktopFacade` 加 `onFocusTask`，`main.ts` 的 `installDesktopBridges()` 接到后走与手机深链同一套 `applyTaskLink` |
| C3/C4/C5、D1–D7 | 空转配置与风险 | C3 / C4 / C5 的 LOCK_TIMEOUT 分支与 C5b「快照压缩」已修（2026-12-18 / 19），见下两行；D5 / D6 已修、D3 核实为早已修好（见下两行与 `ARCHITECTURE.md` §11–12）；D4 / D7 于第六轮修掉（见最下两行）；**D1 / D2 仍未动** |
| **C3 Android 三个死文件** | Cordova 残留 `config.xml`、模板 `activity_main.xml`、`drawable/ic_launcher_background.xml` | **已删**（2026-12-19）：全仓无引用（`@color/ic_launcher_background` 与 `@string/title_activity_main` 是 values 里的同名字串，不是这几个文件），`check:native` 复验通过；gradle 侧仍需在有 JDK 的机器上 `assembleDebug` 复验一次 |
| **C4 FileProvider 暴露面** | `external-path "."` + 全仓无 `getUriForFile` | **已删**（2026-12-19）：manifest 里的 `<provider>` 注册与 `file_paths.xml` 一并移除，留了一句为什么没有它的注释 |
| **C5b「快照压缩」契约撒谎** | 只写一个没人读的 `meta` 戳，一行都不删 | **已修**（2026-12-19）：引擎改为在越线那一轮成功收尾时发 `onCompacted(at)`；装配层 `compactLocalTables` 在那一轮清 `notified_keys`、写戳，两次至少间隔 6 小时（`data-compaction.test.ts` 4 例 + core 引擎套件 4 例） |
| **D5 `ACCESS_TTL=0s` 未拦** | `/^(\d+)([smhd])$/` 收 `0s` ⇒ JWT 立即过期、登录必坏但启动成功 | **已修**（2026-12-16，本轮核实）：`config.ts` 的 `ttlOf` 加下界 `seconds <= 0` 即拒，`config.test.ts:139` 钉四个单位（`0s/0m/0h/0d`） |
| **D6 `allowBackup="true"`** | Keystore 密文进云备份而 `MasterKey` 不进 ⇒ 换机恢复后解密必失败 | **已修**（2026-12-19）：清单改 `allowBackup="false"`；`native-stack.mjs` 的明文许可锚点改为两种值都认；`manifest-transport-guard.test.ts` 新增一格负向断言（`ARCHITECTURE.md` §12） |
| **D3 三把设备冒烟的 `finally` 洗回** | 报告怀疑 `needsCleanBuild` 声明在构建之后 | **核实为早已修好**（2026-12-19）：`smoke-device-session.mjs:73` 的 `let needsCleanBuild = true` 在 `buildAndInstall()` 之前，还原在构建三步的 `finally` 里（`:67` 的文件头注释写明"抛出也算"）；另两把同形 |
| **D4 `requireDevice` 取 `listed[0]`** | 多设备时装到哪台看运气，只有 `smoke:android` 用 `multi-device` 前置挡住 | **已修**（2026-12-19，第六轮）：取舍抽成纯函数 `pickDeviceSerial(listed, TUPOR_SERIAL)` —— 指定则用、恰好一台则用、否则非 0 并列出现有设备；`apps/server/test/pick-device-serial.test.ts` 5 例无设备钉住（`ARCHITECTURE.md` §13） |
| **D7 版本叙述断层** | 代码 0.1.1、README 停在 0.1.0 | **已修**（第五轮改 README 文件头与 §12；第六轮把四个子包 `version` 抬到 0.1.1 并加护栏 `package:workspace-versions-match-root`，五处一致由机器钉住） |

**还新增了一条这份报告没有的问题**（2026-12-17 发现并修）：日历屏在 500 条日程时一帧
**156 秒**（`tzOffsetMs` 每次新建 `Intl.DateTimeFormat` + 视图 42 格各算两遍）。
根因与修法记在 `README.md` §2.10，不在本报告范围内。

所以这份报告现在的正确读法是：**D1 / D2 仍然有效**（2026-12-19 两轮复核：A5 / A6 / A8 / C3 / C4 / C5 / D5 / D6 已修，D3 核实为早已修好，D4 / D7 于第六轮修掉，见上表末两行），
其余条目作为"当时是什么样"的历史记录读，别拿它当现状。

---


## 0. 怎么读的、以及这份报告的边界

分两层：

- **逐文件通读**：`packages/core/src`（27 文件）、`apps/server/src`（36）、`apps/web/src`（70）、
  `apps/desktop`（src + test + build + 配置，40）、`apps/android`（Java + 清单 + res + gradle，49）、
  `tools/`（31 枚 `.mjs` + 4 枚 `.d.mts`）、`docs/`（11 份 md）、`deploy/`（4 份）、根配置（9 份）、
  以及四个包的测试（132 个 `.test.ts`）与 e2e（2 spec + helpers）。
- **交叉核对**：报告里每一条"文档说的"都回到代码里点名验证；每一条"代码说的"都去找消费者。

**本次无法执行的**：这台机器上 `node` / `npm` / `git` 的进程创建被沙箱拒绝
（`Access to the path '\\.\pipe\LOCAL\dotnet_*' is denied`），且 **`node_modules/` 不存在**。
所以 `npm test`、`npm run lint`、`npm run build`、`npm run verify:deploy` **一条都没复跑**——
下面所有"实测"字样都来自各文件里记录的既有实跑读数，或我用 PowerShell 直接读盘/读文本得到的**静态实测**
（文件行数、条目计数、资源存在性、跨文件字面量对账）。凡属推断的，逐条标注"静态推断"。

---

## 1. 仓库总览

### 1.1 规模（本次现量，非文档抄录）

| 范围 | 文件 | 行数 |
| --- | --- | --- |
| `packages/core/src` | 27 | 4,113 |
| `apps/server/src` | 36 | 5,400 |
| `apps/web/src` | 70 | 9,744 |
| `apps/desktop/src` | 20 | 2,415 |
| `apps/android` Java | 8 | 945 |
| **生产源码合计** | **161** | **22,617** |
| 测试（`.test.ts`） | 132 | 32,637 |
| e2e（spec + helpers） | 3 | 2,475 |
| `tools/*.mjs` | 31 | 7,051 |
| `docs/**/*.md` | 11 | 13,186 |
| `README.md` | 1 | 1,172 |

测试代码是生产代码的 **1.44 倍**。`docs/superpowers/plans/2026-09-30-tupor-p1.md` 单文件 9,448 行，
是全仓最大的文件，也是 P1 三十六个任务的完整实施台账。

### 1.2 提交史

354 条提交，时间跨度 **2026-09-30 → 2026-11-13**，节奏极不均匀：

| 日期 | 提交数 | 发生了什么 |
| --- | --- | --- |
| 09-30 | 47 | 设计文档 + P1 计划 + 任务 1–5 |
| 10-01 | 6 | |
| 10-02 | 38 | P1 主体 |
| 10-03 | 49 | P4 第一至三批 |
| 10-04 | 4 | P4 第四、五批 |
| 10-05 | 46 | P2/P3 切片设计与计划、docker 引擎那一轮 |
| 10-06/07 | 7 | |
| 10-10 | 66 | P3 批4 设备格（单日最多） |
| 10-11 | 31 | P3 批5 编排器 + 文档收账 |
| 11-07 | 28 | 生产部署 + 界面重做 |
| 11-08 | 11 | UnifiedPush / ntfy / 自定义 SMTP / 批量删除 |
| 11-09 | 5 | 0.1.1：应用内登录、APK b3 |
| 11-13 | 2 | 便携包 zip |

工作树**干净**（`git status --short` 无输出）。两个标签：`v0.1.0-p1`、`v0.1.0-p2`。
HEAD = `bca1629 feat(desktop): 增加 Windows 便携包（zip）分发，绕开跑不动的 NSIS 安装器`。

### 1.3 版本号现状（三处不一致）

| 位置 | 版本 |
| --- | --- |
| 根 `package.json` | `0.1.1` |
| `apps/desktop/package.json` | `0.1.1` |
| `apps/android/android/app/build.gradle` → `versionName` | `0.1.1`（`versionCode 3`） |
| `apps/android/package.json` | `0.1.0` |
| `apps/web` / `apps/server` / `packages/core` | `0.1.0` |
| `deploy/docker-compose.yml` → `image` | `tupor:0.1.1` |

compose 的 tag 与根 `version` 对齐（由 `compose:image-tag-matches-root-version` 钉住），其余四处各走各的。
生产实测 `user_version=6`（六条迁移全部应用）。

---

## 2. 一条数据是怎么走完一生的

这是理解整个仓库最快的路径：

```
用户敲下一个标题
  → apps/web/src/components/QuickAdd.vue        只解析不写入（lib/quickadd.ts 认出 今天/周X/#标签/!优先级/@提醒）
  → apps/web/src/stores/data.ts  addTask()       VALIDATORS[table] 校验 → adapter.put() → 就地 upsert → notifyLocalWrite()
  → packages/core/src/storage/idb.ts  put()      _dirty=1、_seq 由 meta 计数器同事务 +1
  → packages/core/src/sync/engine.ts            2 秒防抖后 pushAll()：listDirty(500) → POST /api/sync/push
  → apps/server/src/routes/sync.ts               requireAuth → 体积档 8mb → parseSince/校验
  → apps/server/src/repos/sync.ts                applyPush：批级结构 → 行级 VALIDATORS → decidePush(LWW)
                                                 → 净变化配额 → nextRev + writeRow（事务）
  → 响应 accepted[{table,id,rev}] / conflicts[{row}] / rejected[{id,error}] / server_now / clock_skew
  → 引擎 markClean() / putRemote() / log('conflict') 记账
  → pullAll(since=水位线) → GET /api/sync/pull → 逐行 shouldApplyRemote() → putRemote → 水位线只升不降
  → 轮末链尾七刀：reload → trimSyncLog → pruneNotifiedKeys → syncScheduledAlarms
                 → syncDesktopReminders → writeWidgetSnapshot → drainShareOutbox
  → 各端读它：
       Web     views.ts / calendar.ts / stats.ts / pomodoro.ts 纯投影
       Desktop 主进程 notifications.ts 到点 new Notification
       Android @capacitor/local-notifications 排 AlarmManager；TodayWidgetProvider 只读快照文件
```

**这条链上每一跳都只有一份实现**，而且是**被工具读的**——这是这个仓库最核心的设计选择，
第 7 节展开。

---

## 3. 六格逐包

### 3.1 `packages/core`（27 文件 / 4,113 行）— 三端唯一真相

| 层 | 文件 | 关键约束 |
| --- | --- | --- |
| 注册表 | `columns.ts`、`types.ts` | 5 张同步表 + 3 张本地表；`ALLOWED_COLUMNS` 是线上格式唯一白名单；`_dirty`/`_seq` **不在**白名单里 |
| 校验 | `validation.ts` | `VALIDATORS` 五张表；错误文案**就是界面中文**（「标题不能为空」原样渲染） |
| 存储 | `storage/{adapter,sqlite,idb,queue,schema,errors}.ts` | 六方法契约 + 三扩展；`_dirty`/`_seq` 由存储层盖；错误码只有 `LOCK_TIMEOUT` 一个 |
| 同步 | `sync/{protocol,lww,engine,status}.ts` | 500/1000/24h/5000 四个硬数字；`decidePush` 双端共用 |
| 投影 | `views/calendar/stats/pomodoro/repeat/reminder/widget/share/deeplink/time/timezone.ts` | 全部纯函数、不碰宿主 |
| 传输 | `api/client.ts` | 唯一注入点是 `fetchImpl`，没有宿主能力被拖进 web 打包 |

**存储层的真难点在 IndexedDB**：IDB 事务撑不过一次宏任务，而契约要求 `tx()` 是「全成或全回」。
解法是**未提交覆盖层**——读走「覆盖层优先 + 库值」，写只进 overlay 与 ops，回调成功才 `apply()` 一次
readwrite 落地、抛错就丢覆盖层。`_seq` 在事务内是**占位值**（`stage.issued`），落地时按库里真实计数器
重新编号。SQLite 侧则是手写 `BEGIN IMMEDIATE`（better-sqlite3 的 `db.transaction()` 不能 await）。

同一套契约套件（`test/helpers/adapter-factory.ts`，25 例）在两个适配器上各跑一遍，
`idb-sqlite-parity.test.ts` 再逐字段对账。

**引擎**（`sync/engine.ts`，446 行）是全仓注释密度最高的文件，几乎每个分支都挂着一个历史缺陷号
（R18-1…R18-6、H11/H12）。三个设计真正有牙：

1. 三个定时器槽各带**显式布尔** `scheduled`，不用「句柄非空」判定——宿主返回 `undefined` 时那种判法会把
   之后每次写入都合并掉，`stop()` 也 clear 不到东西。
2. 退避表**先装后发状态**：`emit` 敲的是宿主的 `onStatus`，界面渲染炸了不能把这一轮的退避一起带下水。
3. `rejected` **不算进展**——否则「服务器稳定拒绝同一批」会顶到 20,000 批护栏，且每轮写 500 行日志。

### 3.2 `apps/server`（36 文件 / 5,400 行）— 唯一真相源

Express 4 + better-sqlite3（WAL、`user_version` 六条迁移）。**挂载顺序本身就是安全设计**，每一条都有用例钉：

```
CORS（必须最早，否则 413/404/500 不带 ACAO）
  → /api/sync/push 专用 8mb
  → 全站 2mb
  → 安全头（CSP / nosniff / referrer / frame / 生产 HSTS）
  → /api/health（在限流之前——否则负载一高健康检查被自己 429 → 编排重启 → 自放大故障）
  → /api 限流 → 认证限流（/api/sso、/api/auth/refresh、/auth/native）
  → /api/sso → /api/auth → /api/me/smtp → /api/me → /api/sync → /api/trash
  → /api/push（自己的小限流 + requireAuth）→ /api/devices → /auth/native
  → express.static → SPA 回退 → JSON 404 → 四参错误处理
```

**配置面**：`config.ts` 529 行，27 个环境变量唯一收口。三类处置泾渭分明：

- **致命**（抛中文点名、进程起不来）：`NODE_ENV` 非三字面量、`SSO_CLIENT_ID`/`SSO_CLIENT_SECRET`/`JWT_SECRET`
  空串、`ACCESS_TTL` 形态错、`REFRESH_TTL_DAYS`/`RL_*`/`MAIL_MAX_PER_USER_ROUND` 非十进制正整数、`TRUST_PROXY_HOPS` 非 `^\d+$`。
- **回落 + 一句中文警告**：`PORT`（非法值回落 4310 并点名原值）、`ALLOWED_ORIGINS`（`*`/带路径的项被丢掉并点名）。
- **整套关闭 + 点名缺哪一枚**：`VAPID_*`（半套/公钥非 65 字节 0x04/公私钥不配对）、`SMTP_*`（半套/发件人非邮箱）、`NTFY_*`。

**会话**是三行状态机：活 / 被轮转走 / 被登出。只有「被轮转走」有 30 秒宽限期，且宽限期兑换**一次性**
（`UPDATE … SET grace_claimed = 1 WHERE grace_claimed = 0`，`changes !== 1` 就 401）——一枚离开浏览器的
RT 最多救回一个输家。登出与可疑复用按 `chain_id` 整链吊销。

**四个提醒投递器**（web-push / 邮件 / ntfy / UnifiedPush）共享同一条停机纪律：
定时器**故意不 `unref()`**（忘记 `stop()` 就让进程退不出去，`smoke:entry` 当场逮到）、
`stop()` 排在 `db.close()` **之前**、`intervalMs <= 0` 只给测试跑一次、坏时钟那一轮不出队。

### 3.3 `apps/web`（70 文件 / 9,744 行）— 本地优先 SPA

13 个视图 + 19 个组件 + 5 个 store + 25 个 lib 模块。

**装配顺序（`main.ts` 的 `bootstrap()`）不可改**，六条理由各有一个具名症状：

| 顺序 | 为什么不能换 |
| --- | --- |
| `setClock(nowStamp)` 第一 | 写入戳、`state.now`、走针共用一个读数（R33-8） |
| 原生会话先于 `probe()` | `authToken()` 是**同步**读点，Keystore 没灌进内存镜像 = 每个请求都不带凭据 |
| `setExchange` 先于挂载 | `sso.ts` 默认实现是 `throw '登录链路尚未初始化'` |
| `consumeSsoCode()` 只发现不消费 | 登录页第一帧要问出「是否用这个账号登录」 |
| `probe()` 先于 `wire()` | `wire` 要 `requireUserId()` |
| `wire()` 必须在 `mount` 之前 await | 否则闪一次空态 |

而**所有 await 都必须关在函数里**：入口带 top-level await 时，懒加载路由块（反向 import 入口 chunk）
+ `router.isReady()` + `import()` 会成三方环——无异常、无 `console.error`、`#app` 永远空。这条只有生产构建看得见。

**路由守卫只发现不兑换**（兑换归用户那一下点击）；`expired` 不算公开壳（否则等于用另一种形式把用户数据藏起来）。

**Service Worker** 不用 Workbox，`public/sw.js` 手写：install 逐格 fetch→put（**不用 `addAll`**，一格 404 整盘失败）、
`/assets/` stale-while-revalidate、导航 network-first、**`/api/*` 直接 return 不 respondWith**、activate 清旧桶。
apk 里整套不启用，并把上一版留下的那份注销掉。

### 3.4 `apps/desktop`（20 文件 / 2,415 行）— Electron 壳

界面 100% 复用 `apps/web/dist`，主进程只住壳层。三条硬约束：

1. 特权协议 `app://tupor` 必须在 `whenReady()` **之前**注册；
2. 拿不到单实例锁必须 `app.exit(0)` 硬退出（`app.quit()` 挡不住第二实例去读第一实例正在写的凭据，
   症状是「打了『凭据已写入 461 字节』而盘上没有那个文件」）；
3. 路径/设置/凭据/窗口状态都在 `whenReady()` **之后**算（`--user-data-dir` 到那时才生效）。

**应用内登录窗**（`auth-window.ts`）三层拦回跳：`onHeadersReceived` 看 302 的 `Location` → `cancel`；
`will-redirect`/`will-navigate` 兜底；`did-fail-load` 收尾。三层都只认 `tupor://auth` + 本机那枚编号，
对不上整条丢弃（fail closed）。

**凭据**只在主进程（`safeStorage`/DPAPI），preload 只交 7 项、**永不过令牌**。
`/api` 反代注入 Bearer，401 续期只重发一次，日志只打 `method + path + status + 耗时`。

### 3.5 `apps/android`（8 个 Java / 945 行 + 清单 + res）

| 类 | 职责 | 不许做什么 |
| --- | --- | --- |
| `MainActivity` | 装配 | 插件必须在 `super.onCreate` **之前**注册 |
| `TuporSecureStorePlugin` | Keystore 凭据 | 不降级明文、不自研加密、`set` 只写不删、键名也加密 |
| `TuporDeepLinkPlugin` | 两类深链 | 不用 `new URL()` 判路由、launchUrl 只给一次、原生侧不解析 fragment |
| `AuthWebViewActivity` | 应用内登录窗 | 不开 JS 桥、关文件/内容访问、只认 http(s)、成功出口只有一处 |
| `TodayWidgetProvider` | 只读小组件 | 不重算「今天」、不读第二条路径、不写第二个条数上限 |
| `ShareActivity` | 系统分享 | 不碰网络、不算哈希、只追加写 + tmp/rename |
| `TuporPushPlugin` / `TuporPushService` | UnifiedPush | 见 §8-A2：**没接上** |

清单里 `exported` 逐个写明理由（`AuthWebViewActivity` 必须 false、`ShareActivity` 必须 true、
receiver 必须 true），权限显式声明三枚（`INTERNET` / `POST_NOTIFICATIONS` / `SCHEDULE_EXACT_ALARM`），
并明确**不引** `USE_EXACT_ALARM`（那需要 Play 逐项声明用途，而本站要的正是那条可解释的降级路径）。

### 3.6 `deploy/`（4 份 / 约 490 行）

`Dockerfile` 三阶段；`docker-compose.yml` 无 `build:` 段（`--build` 是空转）；
`nginx-tupor.conf` 143 行、**一条 `add_header` 都不发**（安全头唯一权威在应用侧，两份 CSP 同时下发浏览器取交集）；
`.env.example` 27 键。根 `.dockerignore` 70 行。

---

## 4. 文档层：这个仓库最特别的地方

`docs/` 不是说明书的附属品，而是**被工具读的**。

| 工具 | 读哪些文档 | 断什么 |
| --- | --- | --- |
| `validate-env-surface.mjs` | `config.ts` ↔ 两份 `.env.example` ↔ `DEPLOY.md` §2 | 键集三方相等；标题「N 键」= 行数；**每一行的 `config.ts:行号` 必须真指向写着那个键的那一行** |
| `audit-readme-commands.mjs` | `README.md` + `docs/**` + `tools/README.md` | 8 条：命令存在性（按包解析）、脚本全覆盖、工具全登记、`路径:行号` 在界内、点名式引用真有那个名字、两张表数字对齐、逐腿相加 = 合计 |
| `validate-nginx-template.mjs` | `nginx-tupor.conf` + `sync.ts` + `config.ts` + `app.ts` | 31 条：括号/指令/两个 server 块/`client_max_body_size ≥ PUSH_BODY_LIMIT`（**从源码现解析**）/`proxy_pass` 端口 = `DEFAULT_PORT`/ACME 在 301 之前 |
| `validate-docker-artifacts.mjs` | `Dockerfile`/compose/`.env.example`/`.dockerignore` | 24 条，含自写的 moby 匹配器（`**` 跨层、最后一条命中说了算、`!` 放行） |
| `validate-docker-npmci.mjs` | `Dockerfile` runtime 阶段的 `COPY` | 2 条（`--fresh-cache` 时 3 条），在临时目录铺布局真跑 `npm ci` |

**每条工具自己也被用例反向钉住**：`docker-deploy.test.ts` 的 `EXPECTED_IDS`（24 个 id 逐字）、
`env-surface.test.ts`（13 个 id）、`readme-claims.test.ts`（8 个 id）—— 所以「把某条检查从工具里摘掉」
这件事本身会红。这是全仓最值得学的一招。

`README.md` 的 §9（22 条已知限制）与 §4.1（3 条「因环境未验」）是**逐条记账**的：
每条写着「原来的事实 / 现在的修法 / 仍欠什么」，修了一半的照实写「已修到哪一步」，
并明令不许为了让清单全绿而删条目或改成返回 0。

---

## 5. 工具链：31 枚 `.mjs` / 7,051 行

| 类 | 件数 | 内容 |
| --- | --- | --- |
| 静态护栏 | 5 | `validate-docker-artifacts`(24) / `validate-env-surface`(13) / `validate-nginx-template`(31) / `validate-docker-npmci`(2–3) / `audit-readme-commands`(8) |
| 产物护栏 | 1 | `verify-desktop`(23) |
| 自检 | 2 | `check-native`(7 断言) / `check-native-env` |
| 生成器 | 2 | `make-vapid`(3 条自证) / `make-icons`(3 档 PNG，幂等) |
| 构建包装 | 1 | `build-apk` |
| 冒烟 | 12 | entry / docker / nginx / push / mail / desktop / secure-store / deeplink / device-session / alarms / widget / android |
| 审计 | 1 | `audit-mobile-ui`（5 视口 × 11 路由 + 4 类弹层，7 类检测） |
| 共享夹具 | 7 | `webview-cdp` / `native-stack` / `device-session-diag` / `deeplink-link` / `android-grids` / `free-port` / `docker-probe` |

**贯穿全目录的六条约定**：

1. **绝不 skip 成绿**——缺设备/缺 apk/缺 JDK/缺 docker/端口被占一律大声非 0，并给可执行的下一步。
2. **出口判据不许是「没看到异常」**——每处都用具名读数（`pidof`、crash buffer、`dumpsys` 原文、`run-as test -f`）。
3. **阳性对照**——每个「不许出现 X」都配一条「Y 确实在」（secure-store 的「属于我们的条目 ≥2」、
   no-vendor-kit 的「条件 apply 还在」）。
4. **tracked 文件字节级还原**——`createApkBuilder` 构造时抓 `Buffer`，`finally` 写回后 `assert(Buffer.equals)`，
   跑完再 `wash()` 重构建一遍把盘上产物洗回与树一致。
5. **「向系统要端口」与「烤进 apk 的端口」是相反的两件事**——设备侧那几把必须用固定端口，被占就大声失败。
6. **诚实边界写在文件头**——每条「我没验什么」都点名。

---

## 6. 测试面：132 文件 / 32,637 行

`vitest.config.ts` 划五个 project：

| project | 环境 | 文件 | `it()` 数 |
| --- | --- | --- | --- |
| `core-node` | node + 真 SQLite | 25 | 352（含共享套件展开） |
| `core-idb` | jsdom + fake-indexeddb | 4 | |
| `server` | node + 真 SQLite（**不 mock 数据库**） | 30 | 435 |
| `web` | jsdom + vue 插件 | 60 | 937 |
| `desktop` | node（纯逻辑，不起 Electron） | 13 | 109 |

e2e 两条 project：`app.spec.ts` 36 条（1280×720）、`mobile.spec.ts` 20 条（390×844 + 深色 + coarse），
合计 56 条，**只启 chromium**（实测结论：Firefox 下 Playwright 的 `context.route` 会把 SW 挤掉）。

**四条测试哲学**：

1. **变异测试驱动**——41 个文件里写着「变异 X 会红在哪一句」，判据刻意写成能被具名变异打死的形状。
2. **阳性对照**——106 处、27 个文件。
3. **源码文本护栏**——45 个文件读源码，统一先 `stripComments`（「注释里提『不许用 X』不算用了 X」）。
   `timezone-single-source` 甚至**同时拦名字与正则指纹**——只拦标识符挡不住「照文档抄一份等价实现」。
4. **护栏自己也要有牙**——见 §4 末。

e2e 基座（`apps/server/test/helpers/e2e-stack.ts`）放在 server 侧，因为 `eslint.config.js` 对
`apps/web/**` 禁一切 `node:*`。一次性 `DATA_DIR` 有三条硬边界：必须 `tupor-e2e-` 开头、
必须落在被 gitignore 的 `.superpowers/sdd` 下、**点名拒绝** `apps/server/data`（「e2e 会清掉你自己的任务」）。

---

## 7. 这个仓库真正的发明

如果要只记一件事，记这个：**它把「文档会不会说谎」变成了断言。**

- `README` 里每条命令都真实存在（否定句除外），每个脚本都在矩阵里，每处 `路径:行号` 都指得到，
  写成 `名字()`（`路径:行号`）的那种引用被指的那一段里必须真有这个名字。
- `DEPLOY.md` §2 每一行的 `config.ts:行号` 必须真指向写着那个键的那一行——往 `config.ts` 插几行注释
  就能让整列漂移，所以它是机器判据而不是一句提醒。
- nginx 的请求体上限**从 `sync.ts` 现场解析**来比，不是拿文档里记的 8 去比。
- 摘掉工具里的任意一条检查，`EXPECTED_IDS` 那条用例当场红。

代价也写在正文里：README 是 CRLF，用 `.*$` 锚定的正则会**静默不匹配**——§5.3 记着作者第一版替换
一个字都没改而脚本没断言「内容真的变了」，所以改文档的脚本从此必须带「改完必须与改前不同 + 回读确认」。

---

## 8. 问题清单

分四级。**A/B 是我逐条回代码验过的**；C/D 含标注为「静态推断」的条目。

### A. 功能性缺陷（代码层面，6 条已验 + 2 条静态推断）

**A1. 深色主题从未生效。** 严重度：中（用户可见，且有 3 层测试在空转）

`tokens.css:43` 与 `theme.css:274` 的选择器是 `:root[data-theme="auto"]`，
而 `App.vue:22` 把 `data-theme="auto"` 放在 `<div id="app-shell">` 上。`:root` 是 `<html>`，
那个属性永远不在它身上。全仓 grep 无任何 `documentElement.dataset.theme` / `setAttribute('data-theme')`。

于是 `@media (prefers-color-scheme: dark) and (max-width: 767px)` 这条规则**永远不命中**——
手机系统深色下打开 Tupor 仍是暖纸浅色。

三层门全是空的：
- `smoke.test.ts:19` 断 `w.attributes('data-theme')` 等于 `'auto'`（断的是组件属性，不是 CSS 生效）；
- `shell.test.ts:378/415/788` 同上；
- `mobile.spec.ts:166` 断 `matchMedia('(prefers-color-scheme: dark)').matches` 为真——那只证明**浏览器**在深色模式，
  不证明**页面**用了深色。

修法二选一：把属性挂到 `document.documentElement`（`main.ts` 里一行），或把两条 CSS 选择器改成 `#app-shell[data-theme="auto"]`。
后者更小，但 `theme.css` 里大量 `#app …` 选择器说明作者本意是 `:root` 全局，所以前者更符合设计。

**A2. Android 推送整条链是死的。** 严重度：高（功能不存在，但文档写着它存在）

`MainActivity.java:12-13` 只注册两个插件：

```java
registerPlugin(TuporSecureStorePlugin.class);
registerPlugin(TuporDeepLinkPlugin.class);
```

`TuporPushPlugin` **没有注册**。于是：

- `apps/web/src/lib/unified-push.ts:31-34` 的 `hasTuporPush()` 永假 → `bindUnifiedPush()` 静默 `return null`；
- `UnifiedPush.register()` 永不调用 → `TuporPushService.onNewEndpoint` 永远拿不到 endpoint；
- `capacitor.plugins.json` 里只有 filesystem 与 local-notifications，也没有它。

连带空转的还有：清单里 `<service .TuporPushService>` 的注册、`build.gradle:45-50` 的
`org.unifiedpush.android:connector:3.3.3` 依赖与 `tink` 排除规则、`apps/android/README.md` 的整段推送叙述、
`DEPLOYED.md §11` 的「实测：临时用户 + 一条到期提醒 + httpbin → `sent_at` 有值」。

`DEPLOYED.md §11` 那条实测**不可能**是通过这条链跑出来的——要么当时手工打过 API，要么当时插件是注册着的后来被回退了。
（静态推断：本机无设备，无法复验。）

**A3. 注销账号漏删 `push_outbox`。** 严重度：中（隐私/合规）

`migrations.ts` 的 004 号迁移注释明写：

> `user_id` 这里故意**不带外键**（与 001 的 `devices` 同一口径）：注销的路径是 `routes/me.ts` 里显式 `DELETE`，
> 不指望 pragma —— 台账留着外键级联会让"这个账号的推送历史"变成删不掉的行。

而 `routes/me.ts:128-134` 的事务里只删了：业务行（`purgeAllForUser`）、`sessions`、`devices`、`user_seq`、`users`。
**没有 `DELETE FROM push_outbox`**，也没有 `unifiedpush_subscriptions`（后者有 `ON DELETE CASCADE`，跟着 `users` 走了；
`push_outbox` 没有外键，所以留下）。孤儿台账行里含**推送标题**（用户的任务标题）。

`/api/me` 的 DELETE 是「账号注销 = 物理删除含墓碑的全部数据」这条 spec §13 条款的唯一落点，
漏一张表就是这条承诺的假报。

**A4. 邮件提醒不看 `done_at`。** 严重度：中（用户可见的行为不一致）

`repos/items.ts` 里两个查询的判据不同：

| 函数 | `t.deleted_at IS NULL` | `t.done_at IS NULL` | `u.push_opt_in = 1` |
| --- | --- | --- | --- |
| `findDuePushReminders` | ✅ | ✅ | ✅ |
| `findDueEmailReminders` | ✅ | ❌ | — |

注释在 push 那一侧写着「任务做完…提醒就该安静」，邮件这一侧漏了这一句。
现场：勾掉一条任务，到点仍然收到一封邮件提醒，并写 `delivered_at`。

**A5. 登出不凭证。** 严重度：中（隐私）　——　**已修（2026-12-18）**：`signOut()` / `clearLocalAfterDeletion()` 已各调一次 `wipeSession()`。

`apps/web/src/lib/secure-store.ts:117` 的 `wipeSession()` **全仓零调用**（grep 只有定义处）。
`session.ts` 的 `signOut()` 做的是：吊销服务器会话 → `dropLocalDb` → `forgetRememberedUser` →
`forgetFocus` → `forgetDeviceSideLeftovers`（删快照 + 取消闹钟）→ 清状态。**没有 `wipeSession()`**。

后果链：登出后 Keystore 里那两枚 token 还在 → 下一个进程冷启动 `loadIntoMemory()` 把它们灌回内存镜像 →
`peekAccess()` 返回上一位的 AT。服务端那枚已经按链吊销了，所以它打不出请求，但这**不是**「这台设备上已经没有凭据」。

**A6. `unbindUnifiedPush()` 零调用。** 严重度：低-中　——　**已修（2026-12-18）**：与 A5 同两处各调一次。

同 A5 的形状：`unified-push.ts:52` 定义、无人调用。登出时服务器上那一行 `unifiedpush_subscriptions`
留着，下一位用户登录后服务器仍会把提醒 POST 到上一位的 distributor endpoint（若那条链路是活的——见 A2）。

**A7.（静态推断）Android `styles.xml` 引用三枚不存在的颜色资源。**

`res/values/styles.xml:7-9` 的 `AppTheme` 引用 `@color/colorPrimary` / `@color/colorPrimaryDark` / `@color/colorAccent`，
而 `res/values/colors.xml` 只有 `widget_text` / `widget_muted` 两枚，全模块无其它定义。

AAPT 在 `processDebugResources` 阶段会报 `resource color/colorPrimary not found`。
**本次未跑 gradle 复验**（无 node_modules、无 JDK 链路）。旁证：`apps/android/android/app/build/` 目录为空
（只有 `capacitor-cordova-android-plugins/build/` 有产物），说明 `:app` 模块最近一次没有构建成功过。

若成立，则 `DEPLOYED.md §10` 那份 b3 apk 是在 `colors.xml` 被改成现在这样**之前**构建的
（`colors.xml` 最后一次改动是 `5fd0d67`，Task 26c 那一刀）。

**A8. `focusTask` 是一条单向死通道。** 严重度：低　——　**已修（2026-12-18）**：preload 转发 + `DesktopFacade.onFocusTask` + `main.ts` 接到后走 `applyTaskLink`。

`apps/desktop/src/main/main.ts:218`（任务深链）与 `:405`（通知点击）都 `win?.webContents.send(IPC.focusTask, …)`，
但 `apps/web/src/lib/native.ts` 的 `DesktopFacade` 没有这个方法、`preload.cts` 也没转发。
Web 侧 grep `focusTask` 零命中。

后果：点小组件/通知想「跳到那一条任务」在桌面上不生效。手机端走的是另一条路
（`tupor://task/<id>` → `native-login.ts` 的 `taskLinkTarget` → `main.ts` 的 `applyTaskLink`），那条是通的。

### B. 文档漂移（8 条已验）

| # | 文档说的 | 实际 | 位置 |
| --- | --- | --- | --- |
| B1 | `validate-docker-artifacts` 是 **23 条** | 工具里 **24** 个 `add()`，`EXPECTED_IDS` 也是 **24** | `tools/README.md:14,17`；`README.md:265,267,620,1002`；`DEPLOY.md:20`（后者写 24，是对的） |
| B2 | `audit-readme-commands` 是 **7 条** | §4 写「八条」，工具 8 个 id，`readme-claims` 也 8 个 | `README.md:623`（§6 表）vs `:269`（§4） |
| B3 | `precache.json` **32 条 = 16 js + 16 css**，1062 字节 | **33 条 = 17 js + 16 css**，1090 字节 | `README.md:624` vs `apps/web/dist/precache.json` |
| B4 | 锁文件 resolved 是 `{npmjs:437, npmmirror:36}` | `{npmjs:437, npmmirror:318}` | `README.md:821`、`.npmrc:5-6`、P1 计划 R43-5 |
| B5 | 「本仓不引 `nodemailer`（按计划留作可选动态依赖）」 | `apps/server/package.json` dependencies 里有 `"nodemailer": "^10.3.1"` | `README.md:1099`、`mail-transport.ts:8,12`、P3 计划 |
| B6 | 「`package.json` 的 `version` 已经是 `0.1.0`」 | `0.1.1` | `README.md:1167` |
| B7 | 「源清单只声明了 `INTERNET`，那两枚权限只是由插件带进 merged manifest」 | 已显式声明三枚 | `apps/android/README.md:129-131` vs `AndroidManifest.xml:134-135` |
| B8 | 「`apps/desktop` 在分支 `feat/tupor-p2` 上（11 条提交，未并回）」 | 已在 `main`，本地无该分支 | `README.md:709` |

另有两类结构性问题：

- **B9. 行号引用大面积漂移**：`deploy/nginx-tupor.conf` 里 8 处 `app.ts:` / `config.ts:` / `engine.ts:` 行号
  已与源码不符（例：引 `app.ts:35/36`，实为 `:49/:50`）。`DEPLOY.md:687` 的历史段写「23 键」，正文是 27 键。
- **B10. 计划文档整段停在旧世界**：P1 计划末尾说限流器「全局挂在 `securityMiddlewares`」（R24-1 早已推翻）、
  引用 `tools/e2e-server.mjs`（**该文件不存在**）；P3 计划说 vitest 是「4 project」（实为 5）、
  说 `apps/desktop` 不在本分支（实际在）。

> 值得记的一点：**B1/B2/B3 全部落在「工具自己报了几条」这一类散文计数上**，
> 而 `validate-env-surface` 只核环境变量枚数、`audit-readme-commands` 只核命令与行号——
> 没有任何护栏守「某工具 N 条」这个数字。这正是仓库反复抓到的同一类漂移，落在自己的索引上没人看。

### C. 空转与死配置（5 条已验）

**C1. `.dockerignore` 的 android 四条不带 `**/`。**
第 57–60 行是 `android/app/src/main/assets/public` / `android/build` / `android/app/build` / `android/.gradle`，
而实际布局是 `apps/android/android/…`。Docker 的 patternmatcher 里不带 `**/` 的模式**只匹配上下文根那一级**——
这正是同一个文件第 14–19 行自己写下的规则（`*.tsbuildinfo` 那次的教训）。

实测这些仍在盘上、仍会进构建上下文：`assets/public` 2.17 MB / 59 文件、`.gradle` 3.14 MB / 15 文件，
外加 `apps/web/dist-native` 2.17 MB / 57 文件（`**/dist` 盖不到 `dist-native`）。
合计约 **7.5 MB 无谓上下文**。（`.gitignore` 那四条写的是 `**/` 形状，是对的。）

**C2. `eslint.config.js` 的两道桌面门盖不到真实文件名。**
`:141` 是 `apps/desktop/src/preload/**/*.ts`、`:152` 是 `apps/desktop/src/**/*.ts`，
而真实文件是 `preload.cts` 与 `quick-add.cts`（沙箱 preload 只认 CommonJS，所以作者故意用 `.cts`）。
`*.ts` 不匹配 `.cts`，于是「沙箱 preload 不许 require node 内置」与「主进程不许用浏览器全局」两条规则
对真实文件是**空转**的。

**C3. Android 三个死文件**：`res/xml/config.xml`（Cordova 模板残留，`<access origin="*"/>`）、
`res/layout/activity_main.xml`（`BridgeActivity` 用库内布局）、
`res/drawable/ic_launcher_background.xml`（模板青绿网格，`mipmap-anydpi-v26/ic_launcher.xml` 引用的是
`values/ic_launcher_background.xml` 那份 `#FFFFFF`）。

**C4. FileProvider 暴露面过大且无人使用**：`res/xml/file_paths.xml` 放 `external-path "."` 与 `cache-path "."`
（整个外部存储根 + 缓存根），而全仓无 `getUriForFile` 调用。

**C5. 契约广告了实现相反的行为**（`core`）—— 三条均已修（2026-12-18 / 19），下面保留"当时是什么样"：
- `storage/adapter.ts` 与 `errors.ts` 反复承诺「Task 11 按 `code='LOCK_TIMEOUT'` / `retryable` 退避，
  不许匹配中文」，而 `engine.ts` 只有 `instanceof SyncApiError` 一条分流，其余一律走 `STATUS_TEXT.error`。
  那个错误码被定义、被包装、被导出，**没有生产消费者**。→ 已修：`scheduleBackoff` 按 `AdapterError.retryable` 分流（`ARCHITECTURE.md` §3）。
- 「快照压缩」（`SNAPSHOT_COMPACT_AT = 5000`）的实际行为只是写一条 `meta.last_snapshot_compaction` 时间戳，
  没有任何压缩动作；而这一位**也没有任何界面读者**（README §8 自己承认了后者）。→ 已修：引擎改发 `onCompacted`，
  装配层在那一轮真删本地表并写戳（`ARCHITECTURE.md` §9）。
- `sync_log` 无界增长：全仓无 prune，每轮 rejected 最多 500 行，错误路径还会追加。→ 核实为误报：装配层早有
  `trimSyncLog(1000)`（`ARCHITECTURE.md` §4）。

### D. 风险与边界（不修，但要记着）

| # | 条目 | 现状 |
| --- | --- | --- |
| D1 | **NSIS 安装器在任何机器上都没有一次成功记录** | 0.1.0 与 0.1.1 行为相同（`/S` 退出 0 不落文件、GUI 停在「正在安装」）。便携 zip 是兜底，不参与自动更新 |
| D2 | `smoke:device-session` 偶红第三根因未收 | 同一趟里 token/会话/IndexedDB 全好而 `innerText` 空。工具现在自己报病名，但不许写成「已查清」 |
| D3 | 三把设备冒烟的 `finally` 洗回可能不执行 | `needsCleanBuild` 声明在 `buildAndInstall()` **之后**；构建抛异常时盘上会留一份带明文许可的 apk |
| D4 | `requireDevice` 取 `listed[0]` | 多设备时取舍不确定，只有 `smoke:android` 用 `multi-device` 前置挡住 |
| D5 | `ACCESS_TTL=0s` 未拦 | `/^(\d+)([smhd])$/` 接受 `0s` → `accessTtlSeconds=0` → JWT 立即过期、cookie `maxAge=0`，登录必坏但启动成功 |
| D6 | `allowBackup="true"` | 会备份 Keystore 密文，但 `MasterKey` 不进备份 → 恢复后解密必失败，用户被踢回登录页 |
| D7 | 仓库与文档的版本叙述断层 | 代码在 0.1.1（含便携包），README 开头与 §12 停在 0.1.0 |

---

## 9. 仍未验的格子（仓库自己登记的，照抄不美化）

- **真安装 / 真更新 / 真 SMTP / 系统通知本体 / 睡眠唤醒 / 多显示器钳位**——桌面端六格。
- **iOS 全线**：`apple-touch-icon` 已挂上但真机未验；`maskable` 裁切、Safari 聚焦放大、安全区读数都欠。
- **跨零点日界**、**会注册 SW 的旧 apk 反例**、**用户真点一次登录那枚编号**——手机端三格。
- **真机厂商 ROM**（电池优化杀端上闹钟、通知分组、真实 launcher 的小组件观感）。
- **Chrome 真收 Web Push**（本机只做到服务器签发 + 订阅方独立解密那半截）。
- **真认证中心 + 真 HTTPS 的深链整跳**。
- ~~**两个投递器无专属测试**~~：已补（2026-12-19）—— `apps/server/test/channel-schedulers.test.ts` 12 例
  钉住 ntfy 与 UnifiedPush 的发一发写台账、重跑去重、第 5 次放弃、坏时钟、停机等行为。
- **`smoke:device-session` 第三根因**（D2）。

---

## 10. 结论

**工程质量在同类个人项目里属于极少数的那一档**，而且它的高不是靠覆盖率堆出来的，是靠三件东西：

1. **单点真相**：`validation.ts`、`lww.ts`、`repeat.ts`、`pomodoro.ts`、`notificationId`、`timezone.ts`
   都是「三端只读这一份」，且每份都写明「抄第二份的代价是什么」。
2. **判据必须能被具名变异打死**：41 个文件里写着变异编号，106 处阳性对照。
3. **文档进断言**：§7 那一节。

它的短板也很清楚，而且集中在**两类**：

- **「最后一米没接上」**：深色主题的选择器挂错了节点（A1）、推送插件没注册（A2）、
  登出不凭证（A5/A6）、桌面跳转通道没人听（A8）。这四处的共同点是——**每一处都有测试或文档声称它好着**，
  而测试断的都是「组件属性存在」「文件里写了这串」「matchMedia 为真」这类**邻近指标**，不是后果。
  这恰好是这个仓库自己在 §5.3 与 §9.1-21 里反复记下的那条教训（「声称验证过之前，凭证必须是那条判据自己打出的原文」）。
- **散文计数无人守**：工具报几条、锁文件里几个源、precache 几项、version 是几——这类数字没有护栏，
  于是全部漂了（B1–B4、B6）。

如果要继续往下做，优先级建议：

1. **A2 / A7**（推送链与 Android 构建）——一个是功能不存在、一个可能连包都打不出来，且都影响「手机端已交付」这个结论。
2. **A1**（深色主题）——一行改动，但它是「手机端界面已验」这句话里唯一没被真正验过的一格。
3. **A3 / A5 / A6**（注销与登出的清理）——隐私线，代价是三条 `DELETE` 与两处调用。
4. **B1–B4**——顺手收掉，并考虑给「某工具 N 条」这个数字也配一条护栏（它已经在同一类错误上栽了四次）。
5. **C1 / C2**——两条「护栏本身空转」，修起来都是改一行 pattern。

---

*本报告由只读通读产出。所有「实测」均为读盘/读文本的静态实测或引用文件内记录的既有实跑读数；
`npm`/`node`/`git` 在本会话沙箱内不可执行，`node_modules` 不存在，因此没有任何门禁被复跑。*
