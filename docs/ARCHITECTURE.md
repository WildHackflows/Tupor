# Tupor 架构评审与优化记录

日期：2026-12-18 起持续更新　范围：仓库根 `C:\Users\ASUS\OneDrive\Desktop\WildProject\Tupor`
性质：架构层只读评审 + 四轮定向深化（deepening）。

本文只写**结构性**结论，不重复 `WORKSPACE-READING.md` 的功能缺陷清单。措辞沿用
deep-module 词汇：**模块 / 接口 / 接缝 / 适配器 / 深度 / 杠杆 / 局部性**。

## 1. 架构现状（一句话）

一个本地优先、离线优先的三端任务同步应用：`packages/core` 是**三端唯一真相**（列注册表、校验、
LWW、时间、提醒语义、投影），`apps/server` 是**唯一真相源**（Express + SQLite），
`apps/web` / `apps/desktop` / `apps/android` 是三端外壳，通过 core 的
`StorageAdapter` 与 `SyncApi` 两个接缝接入同一套同步规则。

这个结构整体上已经是"深模块"形状：`lww.ts`、`protocol.ts`、`api/client.ts`、
`storage/adapter.ts` 都是"小接口 + 大量实现"，而且每条规则都只允许一份实现、被三端只读。
它的工程价值来自**单一真相**与**文档进断言**，不是靠覆盖率堆出来的。

## 2. 第一轮深化：提醒到期判据合并 + 到期索引

### 问题

`apps/server/src/repos/items.ts` 里，Web Push / ntfy / UnifiedPush 三条投递器的出队查询是
三份**几乎逐字相同**的 SQL，唯一的差别是 `push_outbox.channel`：

- `findDuePushReminders`
- `findDueNtfyReminders`
- `findDueUnifiedPushReminders`

这是典型的**浅模块重复**：同一条"哪条提醒该被投递"的判据被抄了三遍。`WORKSPACE-READING.md`
的 A4（邮件扫描器漏掉 `t.done_at IS NULL`）就是它最轻的一次漂移——判据一旦分散，任何一条少一个
条件，用户看到的是"同一个开关在不同通道上行为不同"。

另一个问题是读路径：`reminders` 此前只有 `(user_id, rev)` 一条索引，而两条到期扫描
（`findDueOutboxReminders` / `findDueEmailReminders`）每 60 秒各跑一次、都是**跨用户**按
`channel` + `remind_at <= now` 过滤——提醒表越大，每轮投递的全表扫描越贵。

### 做法

合并成一个深模块：

- 新增 `findDueOutboxReminders(db, { channel, now, minRemindAt, maxAttempts })`，
  `channel: 'push' | 'ntfy' | 'unifiedpush'` 参数化去重台账通道，其余判据只有一份实现。
- 把"任务仍然活着且未完成"这串条件抽成单一来源 `LIVE_TASK_PREDICATE`，
  同时被推送三通道与邮件扫描器 `findDueEmailReminders` 复用，从结构上消除 A4 那类再漂移的可能。
- 三条投递器（`reminder-dispatcher` / `ntfy-reminder-scheduler` /
  `unifiedpush-reminder-scheduler`）改为调用这一个函数，各自传自己的通道。
- 迁移 008 给 `reminders` 加一条**部分索引** `idx_reminders_channel_due ON (channel, remind_at)
  WHERE deleted_at IS NULL`：列序对应"channel 等值 + remind_at 范围"，`WHERE` 把永不参与投递的
  墓碑行排除在索引之外；邮件与推送的 `channel` 值不同但列序相同，一条索引覆盖两条查询。

### 为什么是"深化"而不是"加层"

- 接缝没有变：函数仍在 `repos/items.ts`（业务表数据面的归属/墓碑纪律不变），
  跨用户读法仍只许被进程内定时器调用，`ownership.test.ts` 的导出面评审更新为新名字。
- 深度提高了：调用方从"记住三条 SQL 的差异"变成"传一个通道参数"，
  杠杆落在调用侧、局部性落在实现侧。
- 删掉的旧函数没有消费者，属于**死接缝**，直接移除，不保留"看起来还在"的空壳。

## 3. 第二轮深化：三项"广告了但没接线"的接缝

评审清单里有三处"契约/接口存在、但运行时没人用"的死接缝。它们共同的危险是**文档说谎**：
测试或注释声称链路存在，实际走到那里什么也不发生。

| 接缝 | 死法 | 接线方式 |
| --- | --- | --- |
| `wipeSession()`（`lib/secure-store.ts`） | 登出只删库不擦 Keystore，下一位用户冷启动会把上一位的 token 灌回内存 | `session.ts` 的 `signOut()` / `clearLocalAfterDeletion()` 各调一次，失败只留中文日志、不挡登出 |
| `unbindUnifiedPush()`（`lib/unified-push.ts`） | 登出不解绑，服务器仍会把提醒 POST 到上一位用户的 distributor endpoint | 同上两处，紧挨 `wipeSession()` |
| `LOCK_TIMEOUT`（`storage/errors.ts`） | 契约写明"引擎按此码退避"，引擎却只认 `SyncApiError`，存储锁超时被显示成"同步出现异常" | `scheduleBackoff` 按 `AdapterError.retryable` 分流，新增专属文案 `storageBusy`（与"服务器繁忙"分开） |
| 桌面 `focusTask` IPC | 主进程三处 `send`，preload 不转发、`DesktopFacade` 无方法、Web 侧零接收 | `preload.cts` 经 argv 通道名转发 → `native.ts` 加 `onFocusTask` → `main.ts` 接到后走与手机深链同一套 `applyTaskLink` |

前三条由 `engine-suite.ts`（LOCK_TIMEOUT 分流，两个适配器腿都跑）、`data.test.ts` 与
`session` 相关用例钉住；桌面那条由 `deeplink-parity.test.ts` 的"桌面深链与 core 逐项对账"钉住。

## 4. 核实后无需改动：`sync_log` 保留期

评审清单曾怀疑客户端本地表 `sync_log` 无界增长（引擎每次冲突 / 每行被拒 / 每轮异常都追加一行）。
核实结果：**装配层早已有 `trimSyncLog(keep = 1000)`**（`apps/web/src/stores/data.ts`），
接在每轮同步结束的 observer 里、排在"重读视图"之后执行；读法用契约里已有的 `tx.all` + 逐行
`delete`，core 一字不动，`data.test.ts` 有 4 条用例。它不是按时间裁而是按条数裁，所以
"停机一夜后的积压"不会被误删。结论：这条不需要新代码，只需把评审记录改对。

## 5. 前两轮验证（2026-12-18）

- `npm run typecheck`：通过。
- `npx eslint .`：通过。
- `npm test`：**138 文件 / 2043 条**全绿（core-node 26/429、core-idb 4/73、server 31/454、
  web 64/978、desktop 13/109）。
- 新增 `apps/server/test/find-due-outbox-reminders.test.ts`（6 例）：
  覆盖三通道各自出队、台账按通道互不吞行、补投与去重、完成/删除/关开关/窗口四类过滤，
  外加一条 `EXPLAIN QUERY PLAN` 护栏（到期扫描必须走 `idx_reminders_channel_due`；
  变异实测：`DROP INDEX` 后计划退回 `SCAN r`，断言红）。
- `npm run verify:deploy`：25 + 14 + 32 + 3 + 9 = 83 条护栏全部通过。

## 6. 第三轮深化（2026-12-19）：四条提醒投递器共用一份生命周期骨架

### 问题

`apps/server/src/services/` 下四条周期性投递器 —— Web Push（`reminder-dispatcher.ts`）、ntfy
（`ntfy-reminder-scheduler.ts`）、UnifiedPush（`unifiedpush-reminder-scheduler.ts`）、邮件
（`mail-reminder-scheduler.ts`）—— 各自手抄了同一段生命周期：

- `let stopped` / `let running` / `let timer` 三个状态变量；
- `runOnce` 开头的三道门：已停 → `stopped`，并发 → `overlapped`，坏时钟 → 不出队；
- `setInterval` 挂在事件循环上（故意不 `unref`），`stop()` 清定时器；
- `finally { running = false }`。

其中 ntfy 与 UnifiedPush 连**循环体**也逐字相同：出队 → `insertOutbox` → 撞唯一索引且台账有
`sent_at` 则 `deduped` → 交给投递口 → 写回 `sent_at` / `attempts+1`。两条还各写了一份
`const MAX_ATTEMPTS = 5`，把 `repos/push.ts` 的 `MAX_DELIVERY_ATTEMPTS` 抄成了第二份真相。

这是典型的**浅模块重复**：同一条"一轮投递该怎么跑"的规则有四份实现。任何一条少守一个条件
（例如 ntfy 忘了坏时钟守卫），用户看到的就是"同一条提醒在两个通道上一个会重复发、一个不会"。
`WORKSPACE-READING.md` §9 也登记了另一面：ntfy 与 UnifiedPush 两条投递器**没有任何行为用例**，
只在 `ownership.test.ts` 里被间接钉住出队读法的参数个数。

### 做法

新建深模块 `services/reminder-loop.ts`，只收**真的相同**的那一段，差异留在各投递器里：

- `createLoop({ label, log, firstRunImmediately? })`：拥有 `stopped` / `running` / 定时器。
  `begin(now, round)` 过三道门、`end()` 清 `running`、`arm()` 挂定时器、`disarm()` 只收定时器
  （邮件通道停摆那一档：之后每轮仍要能回 `disabled` 而不是 `stopped`）、`stop()` 停机。
  `isUsableNow` 与定时器不 `unref` 的理由也搬到这里，dispatcher 再导出一次，旧 import 不变。
- `runOutboxRound({ db, channel, lookbackMs, now, round, loop, deliver, urlOf, counts?, skipIf?, retryError })`：
  三条出队通道共用的循环体。`deliver` 只回答 `'sent' | 'retry' | 'skip'`，台账由循环体统一写；
  `counts` 让 UnifiedPush 按**端点数**（而不是提醒数）报 `sent`/`retry`；`skipIf` 承载
  "没端点不烧次数"。
- 四条投递器各剩自己的投递口：Web Push 是通道 × 订阅的笛卡尔积、**按发记账**（每一发成功就写
  `sent_at`、每一发失败就 `attempts+1`，`deliver` 自己写台账、循环体回 `'skip'` 不再碰）；
  ntfy 一次 POST；UnifiedPush 列本用户端点、任一成功即 `sent`；邮件不走 outbox 循环体，
  只复用 `createLoop`，保留它的两档 SMTP 回落与单用户单轮限额。
- 两份 `MAX_ATTEMPTS = 5` 删掉，统一用 `MAX_DELIVERY_ATTEMPTS`。

### 为什么不是"合成一条可配置的调度器"

四条通道的投递口形状不同：Web Push 按发记账、ntfy 是共享 topic、UP 按端点隔离、邮件有
单用户限额与 SMTP 回落。硬统一会把差异摊成十几个布尔参数 —— 那是把浅模块重复换成浅模块配置。
这里只抽**真的相同**的生命周期与循环体，接口保持窄：调用方要学的只有 `deliver` 一个回调。

### 判据

- 新增 `apps/server/test/channel-schedulers.test.ts`（12 例）：ntfy 与 UnifiedPush 各钉
  发一发写 `sent_at`、重跑去重、失败 `attempts+1` 第 5 次放弃、`push_opt_in=0`/已完成不出队、
  坏时钟不发、停机后不写台账；ntfy 另钉"未配置 ⇒ `disabled` 且台账不动"，UP 另钉
  "没端点不烧 attempts、装上 distributor 后同一条提醒仍能发出"与"一成一败 `sent:1 retry:1`"，
  外加一条"两条通道同一提醒各记一行台账"。
- `push-dispatcher.test.ts` 的源码形状守卫（"定时器不许 `unref`"）跟着定时器搬到 `reminder-loop.ts`。
- 重构过程中被用例当场抓出来的三处"差点抹平的差异"：Web Push 的 `queued` 计数、`skipped`
  按发计数、UP 的 `sent` 按端点计数 —— 这正是"先在旧接口上钉行为、再合并"的价值。

## 8. 验证（2026-12-19，第三轮）

- `npm run typecheck`：通过。
- `npx eslint .`：通过（0 问题）。
- `npm test`：**139 文件 / 2055 条**全绿（上一轮 138 / 2043，新增 12 条）。
- `npm run verify:deploy`：25 + 14 + 32 + 3 + 9 = 83 条护栏全部通过。

## 9. 第四轮深化（2026-12-19）：让「快照压缩」名实相符

### 问题

`SNAPSHOT_COMPACT_AT = 5000` 与 `meta.last_snapshot_compaction` 这一对契约广告了"dirty 超过 5000 触发本地快照压缩"
（spec §6、README §8），而实现是：`pushAll` 对满批本来就无条件多批推平，阈值分支**唯一**的效果是往 `meta`
写一个戳——一行都不删，戳也**没有任何读者**（README §8 自己承认）。与此同时，`notified_keys` 的 30 天清理
被挂在**每一轮**的轮末链上，与 spec §6.2 写的"快照压缩时顺带删"正好相反：广告的那一轮什么都不压，
没广告的每一轮都在压。

这是与 §3 同一族的**死接缝**，只是形态反过来：§3 是"接口在、没人调"，这一条是"接口被调了、里面是空的"。

### 做法

接缝的分工按"引擎判何时、宿主压什么"拆开：

- `SyncEngineDeps` 新增 `onCompacted?(at)`：`pushAll` 越线时只记下时刻（一轮只判一次），`run` 在**成功收尾**
  之后发一次；失败轮、配额/登录失效中止轮、未越线轮都不发。引擎不再写 `meta`。
- 装配层（`apps/web/src/stores/data.ts`）新增 `compactLocalTables(at)`：读戳 → 距上次不足
  `SNAPSHOT_COMPACT_MIN_GAP_MS`（6 小时）则跳过 → `trimSyncLog` + `pruneNotifiedKeys(at)` → 写戳。
  任何一刀失败则戳不动，下一次越线重跑（两刀判据都幂等）。
- 轮末链：`notified_keys` 那刀从"每轮"挪进压缩那一刀（`sync_log` 的按条数裁剪仍每轮跑，它是独立契约）。
  `sync.ts` 用 `noteCompacted` / `takeCompactedAt` 做一次性交接，`wire.ts` 把它挂到引擎的 `onCompacted` 上。
- 为什么是"真压缩"而不是"删常量"：`SNAPSHOT_COMPACT_AT` 与 spec §6、`protocol.test.ts` 的数字护栏、
  README §8 三处都写着它；删掉要同时改 spec 与三份文档，而"压缩"本身（清去重表、留痕）是有价值的动作。
  把它接上比把它拆掉便宜，而且顺手修正了"每轮都扫去重表"这个与 spec 相反的行为。

### 判据

- core 引擎套件（SQLite + IDB 两条腿各跑一遍）：越线一轮恰好发一次 `onCompacted`、未越线不发、失败轮不发、
  不设回调的宿主照常推平；旧断言"引擎写戳"改为"引擎**不**写戳"。
- `apps/web/test/data-compaction.test.ts`（4 例）：未越线轮去重表不动且不写戳；越线轮清 30 天前的键并写戳；
  间距门（1 小时 < 6 小时 ⇒ 跳过、戳不动）；第二刀抛错 ⇒ 戳不动、下一次越线重跑。
- `reminders.test.ts` 里两条钉旧口径（"每轮都清"）的用例改成"越线那一轮清"，行为意图不变。

### 验证（2026-12-19，第四轮）

- `npm run typecheck`：通过。`npx eslint .`：通过（0 问题）。`npm run verify:deploy`：83 条护栏全部通过。
- `npm test`：**140 文件 / 2062 条通过 + 3 条有意 skip**（新增 `data-compaction.test.ts` 4 例、core 引擎套件 4 例）。
  那 3 条 skip 是引擎套件里三条新越线用例在 **IDB 腿**上的副本：每条要灌 5001 行，fake-indexeddb 的
  `_dirty` 非唯一索引让它是行数平方级；它们钉的是引擎纯逻辑（与适配器无关），阈值行为本身仍由原来
  那条 5100 行用例在两条腿上各钉一遍。顺带的效果：全量测试从 380 秒降到 75 秒。

## 10. 第四轮另一条：C3 / C4（Android 死文件与 FileProvider 暴露面）

- 删 `res/xml/config.xml`（Cordova 模板残留，`<access origin="*"/>`）、`res/layout/activity_main.xml`
  （`BridgeActivity` 用库内布局）、`res/drawable/ic_launcher_background.xml`（`mipmap-anydpi-v26` 引用的是
  `values/` 里那份 `#FFFFFF`）—— 全仓无引用（grep 只命中 `@color/` 与 `@string/` 的同名项）。
- 删 manifest 里的 `FileProvider` 注册与 `file_paths.xml`：它把 `external-path "."`（整个外部存储根）暴露出去，
  而全仓没有一处 `getUriForFile`。没有消费者的提供器就是白送的攻击面。留了一句注释说明为什么没有它。
- 仍需在有 JDK 的机器上跑一次 `assembleDebug` 做 gradle 侧复验（本机无 JDK，`check:native` 只查 Node 侧）。

## 11. 后续仍值得做的架构项（按优先级）

以下都是**结构性**建议，未在本次改动中实施，供后续排期：

1. ~~**`WORKSPACE-READING.md` D 组**（部署与运维风险）：D5 `ACCESS_TTL=0s` 未拦、D3 三把设备冒烟的 `finally` 洗回~~
   —— **核实为已完成**（2026-12-19 复核）：D5 于 2026-12-16 由 `config.ts` 的 `ttlOf` 下界拦住（`config.test.ts:139` 钉着四个单位）；
   D3 的 `needsCleanBuild` 已声明在 `buildAndInstall()` 之前、还原在构建三步的 `finally` 里（`smoke-device-session.mjs:67-99`）。
   两条此前只是文档没跟上，见 §12 第 1 条。D6 已于第五轮修掉，见 §13。
2. **散文计数护栏推广到 `README.md` §4 / §6 以外的位置**：五件 `validate-*` 工具各有 `self:check-count` 自检，
   但 README 正文里其他"某文件 N 项"的数字仍靠人工对账。
3. **设置页读 `last_snapshot_compaction`**：现在这个戳终于有了读者（间距门），但 spec 原本还打算让设置页
   展示"上一次压缩的时刻"——这是一个纯展示项，不影响正确性。
4. ~~**四个子包的 `version` 抬到 `0.1.1`**：`apps/android/package.json`、`apps/web`、`apps/server`、`packages/core` 仍是 `0.1.0`。~~
   —— **已完成**（2026-12-19，第六轮 §13）：四个子包抬到 `0.1.1`，并加护栏 `package:workspace-versions-match-root` 钉住五处一致。

## 12. 第五轮深化（2026-12-19）：D6 `allowBackup` + 两处产品介绍漂移

### D6：`allowBackup="true"` 让备份携带一份打不开的密文

`AndroidManifest.xml` 的 `<application android:allowBackup="true">` 会让 Android 云备份把应用私有目录带走，
其中包括 `TuporSecureStorePlugin` 写下的凭据密文。而加密它的 Keystore `MasterKey` **永远不进备份**。于是换机恢复后的现场是：
密文在、钥匙不在，解密必失败，用户被踢回登录页却不知道为什么。这类"启动成功但运行时坏"的形态与 D5 同族。

**做法**：清单改为 `allowBackup="false"`，并在清单里留一段注释说明为什么（不是"安全习惯"，而是这一条具体的失败链）。
代价是用户在新机上要重新登录一次 —— 这比交出一份打不开的密文便宜。

**被牵动的两处**（都是"锚点"而不是"策略"）：

- `tools/native-stack.mjs` 临时开明文许可时，此前以 `android:allowBackup="true"` 这一行作为插入锚点。
  改成匹配 `<application` 下一行的 `allowBackup="(true|false)"` —— 备份策略与"临时开 cleartext"本就无关，
  锚点不应绑在一个会变的策略值上。缩进按原行回填，CRLF 容忍照旧。
- `apps/web/test/manifest-transport-guard.test.ts` 此前用 `allowBackup="true"` 作"读到的是真清单"的阳性对照。改为：
  ① 阳性对照认 `allowBackup="false"`；② 新增一格负向断言"`allowBackup="true"` 不许回来"（带阳性对照）；
  ③ 钉住锚点正则两种值都认（将来有人把策略改回去，设备冒烟应在"找不到锚点"之外的地方红，而不是在本职之外的地方红）。

**未验**：gradle 侧（本机无 JDK），`check:native` 只查 Node 侧。清单改动是单属性翻转，`aapt` 不会因它报错；
但仍应在有 JDK 的机器上 `assembleDebug` 复验一次（与 §10 的 C3/C4 同一次）。

### 产品介绍漂移（不是代码，但同属"文档说谎"这一族）

| 处 | 漂在哪 | 改法 |
| --- | --- | --- |
| `README.md` 文件头 + §1 | 写着"版本 0.1.0""另外两端都不在 `main` 上""桌面壳住在 `feat/tupor-p2`"——三条都停在 2026-10-11 的世界 | 重写为三端现状（Web / Windows / Android 各一段，带版本、冒烟读数、下载地址），并把 `landing/` 的角色写清楚 |
| `README.md` §12 | "version 已经是 0.1.0" | 改为 0.1.1，并登记四个子包仍停在 0.1.0 的事实（不藏） |
| `landing/index.html` | 只有"打开 Tupor"没有下载入口；功能卡 6 张里"日程与提醒"写成"接系统日历"（实际只在 Android 成立）；月历 / 统计 / 番茄钟三项已交付能力一张卡都没有 | 首屏次按钮改为"下载 Windows / Android"；功能区 8 张卡（新增"日历与统计""番茄钟"，"日程与提醒"写明 Android + 系统日历）；新增 `#download` 区三张共边卡（Web / Windows / Android），四个直链逐个 `HEAD` 过（200，字节数与 `DEPLOYED.md` 一致）；`Landing.jsx` + `landing.css` + `DESIGN.md` 同步 |

**判据**：落地页在内置浏览器里跑 `DESIGN.md` §10 那条验收脚本 —— 无阴影 / 无渐变 / 圆角只用在该用的地方 `PASS`；
单 `h1` 单 `main`、8 张功能卡、3 张下载卡、页内锚点零死链、首屏 5 个元素全进入场动效、`lang="zh-CN"`。

### 验证（2026-12-19，第五轮）

- `node tools/check-native.mjs`：`OK  node=26.14.0 better-sqlite3=12.11.1 sqlite=3.53.2 wal=on`
- `npm run typecheck`：通过。`npx eslint .`：通过（0 问题）。
- `npm test`：**140 文件 / 2063 条通过 + 3 条有意 skip**（上一轮 2062；新增 `manifest-transport-guard` 的 `allowBackup` 一格）。
- `npm run verify:deploy`：25 + 14 + 32 + 3 + 9 = 83 条护栏全部通过。
- 注意：本次 `node` 取的是系统 `C:\Program Files\nodejs`（26.14.0）。AStudio 自带的 node 与 `better-sqlite3`
  的原生模块 ABI 不一致（`ERR_DLOPEN_FAILED`，147 vs 137），用它会连 `check-native` 都跑不起来 —— 那是环境问题，不是仓库问题。

## 13. 第六轮深化（2026-12-19）：D4 多设备取舍 + 子包版本一致性 + 落地页三张真实能力卡

### D4：`requireDevice` 盲取 `listed[0]`

六把设备冒烟共用 `tools/webview-cdp.mjs` 的 `requireDevice()`，它在 `adb devices` 列出多台 `device` 时
**直接取第一台**。只有 `smoke-android` 编排器用 `multi-device` 前置挡过这件事，其余五把
（secure-store / deeplink / device-session / alarms / widget）撞上两台设备就是"装到哪台看运气"——
而这正是 WORKSPACE-READING 把 D4 归为"风险与边界"的原因：它不是必现缺陷，是一次**静默的错设备**。

**做法**：把选择规则抽成纯函数 `pickDeviceSerial(listed, envSerial)`，`requireDevice` 只负责调它：

- `TUPOR_SERIAL` 给了且在列表里 → 用它（多设备时**唯一**确定的选择方式）；
- 没给、恰好一台 → 用它（与旧行为完全一致，单设备用户零感知）；
- 没给、多于一台 → 非 0 退出，列出现有设备并教怎么指定；
- `TUPOR_SERIAL` 给了但不在列表 → 非 0 退出（写错序列号比"两台挑一台"更该当场红）。

`listed` 现在只收 `device` 状态行并取第一列序列号（`offline` / `unauthorized` 不算"有设备"）。
编排器那道 `multi-device` 前置**保留**——它的价值是在 spawn 任何一把工具之前就给全下一步，与 `requireDevice`
自己那道拒绝不冲突。

**为什么是"抽纯函数"而不是"在 requireDevice 里加 if"**：取舍规则与 adb 无关，抽出来之后可以在**没有设备的机器上**
钉死（`pick-device-serial.test.ts` 5 例：恰好一台 / 多台未指定 / 多台且指定 / 指定但不在列表 / 零台）。
放在 `requireDevice` 里就只能靠真机验，而真机验恰好是这类"两台同时连着"最难凑出来的现场。
为它补了 `tools/webview-cdp.d.mts`（照 `android-grids.d.mts` 的形状，只声明纯函数，不声明有副作用的那一面）。

### 子包版本一致性（§11 第 4 条收账）

四个子包 `version` 停在 `0.1.0` 这件事，上一轮已经登记但没有护栏守——所以它和 README 的数字一样，
**只能靠人眼**。做法不是"改四个数就完"，而是让"五个清单的 `version` 必须等于根"成为一条机器判据：
`validate-docker-artifacts.mjs` 新增 `package:workspace-versions-match-root`，子包列表从根 `workspaces` 的 glob 现取
（`packages/*` / `apps/*`），不写死路径。先验红（改版本号之前：`不一致的子包=[core, android, server, web]`）、再验绿。
`EXPECTED_CHECK_COUNT` 25→26，`docker-deploy.test.ts` 的 id 集合同步，`verify:deploy` 83→84 行。

### 落地页：三张真实能力卡 + 一处验收脚本自身说谎

**三张新卡**（功能区 8 → 11）都是仓库里已交付、有用例守着、但此前**一张卡都没有**的能力：

| 卡 | 平台标签 | 证据 |
| --- | --- | --- |
| 桌面托盘与快捷键 | `Windows` | `apps/desktop/src/main/tray.ts` / `shortcut.ts` / `quick-add.ts`；`smoke:desktop` 12 格 |
| 系统分享进来 | `Web · Android` | PWA `share_target` → `/share-target`；安卓 `ShareActivity` → outbox → 同一屏；两条入口共用 `lib/share-dedup.ts` |
| 安卓桌面小组件 | `Android` | `TodayWidgetProvider.java` + `lib/widget-snapshot.ts` + `tupor://task/<id>` 深链 |

配套加了 `.card-tag`（平台标签）：能力只在某一端成立时**必须**挂，写平台名而不是"即将支持"。
第五轮给"日程与提醒"卡定的那条纪律（不把只在 Android 成立的写成三端都有），这次做成了可见的标签而不是只靠措辞。
11 张卡在 3 列网格里末行只有 2 张，用 `:nth-child(3n + 2)` 让最后一张跨满剩余列；2 列时跨满整行、1 列时回退。

**验收脚本自身说谎**：`DESIGN.md` §10 那条脚本用 `/btn|tag|pill/` 做圆角豁免，而 `.skip`（跳转链接）与
`.brand-mark`（品牌方块）一直是 8px 圆角、类名不在名单里 ⇒ 脚本对当前页面报 **2 处 `radius`**。
上一轮 §12 写的"验收脚本 PASS"在当时就不成立。两处都是 8px 主圆角的合法用法（§0 第 3 条），错的是豁免名单；
改为 `/btn|tag|pill|skip|brand-mark/`，并在脚本旁写明原因。

**规范与实现不一致的两处**（同属"文档说谎"）：§1 / §6.1 写按钮 `6px`，实现是 `8px`（且 `8px` 才是与 wildcreator
对齐的那个值）；§4 写 H4 "全大写"，而页面上 H4 全是中文、CSS 也没有 `text-transform`。两处都改规范去对齐实现——
实现是对的那一方（6px 是 DESIGN.md 早期草稿的残留，8px 才是品牌识别里点名的值）。

### 产品介绍的另一处收口

`README.md` §12 原有一句"四个子包仍停在 0.1.0"与一段重复残句（同一句话写了两遍）。改为登记新护栏，
残句删掉。`tools/README.md` 给 `webview-cdp.mjs` 那一行补上 `pickDeviceSerial` 与 `TUPOR_SERIAL` 的说明。

### 验证（2026-12-19，第六轮）

- `npm run typecheck`：通过。`npx eslint .`：通过（0 问题）。
- `npm test`：**141 文件 / 2068 条通过 + 3 条有意 skip**（上一轮 140 / 2063；新增 `pick-device-serial.test.ts` 5 例）。
  四腿单跑：core-node 26/432、core-idb 4/73、server 33/471、web 65/983（README §6 那张表按这组实跑数更正——
  上一轮写的 server 454 / web 978 与本轮实跑对不上，`per-leg-sums-equal-total` 只钉四腿相加等于合计，
  钉不到"每一腿自己的数"）。
- `npm run verify:deploy`：26 + 14 + 32 + 3 + 9 = **84 行 PASS**，0 FAIL。
- `node tools/audit-readme-commands.mjs`：9/9。
- 落地页：**真 Chromium**（仓库已装的 Playwright，1280 / 820 / 390 三档）跑 §10 验收脚本 → `PASS`；
  单 `h1` 单 `main`、11 张卡、4 个平台标签各在正确位置、页内锚点零死链、3 张下载卡 4 个直链、
  首屏 5 个元素入场、390 宽无横向溢出。**内置浏览器这一轮用不上**：它在本机走 SOCKS 代理，
  连 `127.0.0.1` 都被拦（`ERR_SOCKS_CONNECTION_FAILED`，两次同签名即停）；验收脚本是纯 DOM 检查，
  换 Chromium 跑结果等价，但"内置浏览器打不开本地回环"这件事本身是环境事实，记在这里。
