export const P1_PLAN_MARKER = 'tupor-p1'

export * from './columns.js'
export * from './types.js'
export * from './id.js'
export * from './validation.js'
export * from './time.js'
// 时区那一道形状闸门只许有一份（R-P3-Z 裁决 2）：服务端的 `PATCH /api/me` 与 Web 侧上报之前的筛
// 读的都是这里同一枚 `canonicalIanaTimezone`。它在 core 是因为两端都得拿到，不因为它是纯函数那么顺手 ——
// 抄第二份正则的代价是"服务器收了、端上也发了，而两份判断哪天开始不同意"。
export * from './timezone.js'
// 重复规则只有这一份解释处（语法 / 发生算法 / 中文文案 / 发生行的确定性 id）：
// web 的下拉与语法糖、server 的 push 校验、将来的桌面与安卓壳读的都是它。
export * from './repeat.js'
// 日历与统计是 P4 的两屏读侧投影：与 views.ts 同一套纪律（纯函数、日界只按传入 tz 算、
// 墓碑一个都不进），界面不自己数行，否则同一份数据两处口径迟早分叉。
export * from './calendar.js'
export * from './stats.js'
// 日程的读侧投影与写回判据（2026-12-16，CalDAV / Nextcloud）。与 `calendar.js` 同一族纪律：
// 纯函数、日界只按传入 tz 算、墓碑一个都不进 —— 日历屏把任务与日程合流显示时，两边分桶出自同一句日界。
export * from './events.js'
// 番茄钟的时长表与历史投影：25/5/15 这四个数字与"今天算哪一天"只有这一份，
// 桌面壳与安卓壳将来读的都是它（各写一遍迟早写出三种番茄）。
export * from './pomodoro.js'
export * from './views.js'
// 提醒的语义（展期 / 改期联动 / 未来窗口投影 / 跨语言 notification_id）只有这一份：
// 界面上的徽章、端上的闹钟、快照文件与批4 的 Kotlin 读的都是它。
// `reminder.js` 全是同步纯函数，不碰 crypto、不碰宿主能力，所以它能进 web 打包，也能被 Node 侧直接用。
export * from './reminder.js'
// 小组件快照的纯投影与那份文件的**跨语言名字**（`WIDGET_SNAPSHOT_FILE`）：写出侧在 web、读取侧在 Java，
// 两边取的是同一枚符号 —— 它属纯层（不碰宿主能力），按上面的约定走根入口，不许原生侧再拼一遍字面量。
// 连带后果（R-P3-Y-8）：这一行会把 `widget.js` 带进 web 的构建图，`build` 的模块数与 README §4/§6 的数字同批走。
export * from './widget.js'
// 系统分享那份 outbox 的文件名与条目形状（Task 27 / 判据 7）：写出侧在 Java、读取侧在 JS，
// 同一枚契约走根入口 —— 与上面 widget.js 那行同一族纪律，字面量漂移由源码级用例对账。
export * from './share.js'
// `tupor://` 深链的解析、编号生成与定长比对只有这一份（P3 批4 / P2 并流）：
// web 的登录回跳与桌面主进程读的是同一套形状，两份拆串逻辑各自漂的代价是"一端能登、另一端收不到"。
export * from './deeplink.js'
// 只 re-export 契约与建表描述：sqlite.js / idb.js 是平台绑定，web 打包绝不能被拖进去，
// 调用方按路径直接 import（@tupor/core/storage/sqlite）。
export * from './storage/adapter.js'
export * from './storage/schema.js'
// LWW 判定是双端共用的纯函数：Task 11 的引擎与 Task 19 的服务器 push 都从这里取同一份实现，
// 两端各写一套迟早算出不同胜者，所以判定函数必须走根入口、不许在 server 里另起一份。
export * from './sync/lww.js'
// R15：wire 类型与协议常量同样走根入口 —— Task 19（server）与 Task 23（web）都从 `@tupor/core`
// 取 SyncRow / PushResponse / PullResponse / SyncApiError / MAX_BATCH，缺这行就得写深路径 import。
// `SyncedTable` 只在 columns.ts 定义、由 protocol 再导出同一个符号，与上面的 columns.js 不是两个名字。
// **不得再加第二次** `./sync/protocol.js`（重复 `export *` 会 TS2308 歧义或静默遮蔽）。
export * from './sync/protocol.js'
// 状态形状与中文文案：三端的状态条只读 `SyncStatus`，文案漂移改这一处就三端一起生效。
export * from './sync/status.js'
// HTTP 客户端与它的依赖类型（`FetchLike`/`HttpDeps`）：Task 23 与桌面端都从根入口取 `createHttpSyncApi`，
// 它只有 `fetchImpl` 这个注入点，没有任何宿主能力被拖进 web 打包。
// engine.js 仍然不在这里：引擎由调用方按路径 import（lww.js 的判定函数已在上面导出）。
export * from './api/client.js'
