import type { SyncedTable, TableName } from '../columns.js'
import type { MetaRow, NotifiedKeyRow, Row, SyncLogRow } from '../types.js'
import type { IndexName } from './schema.js'

// 契约模块：只有类型、常量与共享错误类型，不含任何宿主绑定。具体实现见 storage/sqlite.ts 与 storage/idb.ts
// （两者都不从 index.ts re-export，免得 web 打包时被拖进 better-sqlite3）。
// `AdapterError` / `AdapterErrorCode` 的取值与文案表住在 storage/errors.ts（两个适配器共用同一份），
// 这里 re-export 是给调用方的：认错误码只该从契约模块拿，不必知道内部还有个 errors.ts。
export { ADAPTER_MESSAGES, AdapterError, type AdapterErrorCode } from './errors.js'
export { LOCAL_COLUMNS } from '../columns.js'
export type { TableName } from '../columns.js'
export type { IndexName } from './schema.js'

/**
 * 任意一张本地可寻址的表的行。`get` / `put` / `byIndex` 与 `Tx` 的入口收这个联合，
 * 而不是只包同步表的 `Row` —— 否则本地表（`MetaRow` / `SyncLogRow` / `NotifiedKeyRow`）在类型上根本不可表示，
 * 调用方只能给 `put('meta', …)` 塞一次 `as unknown as Row` 的谎（审查 R9 附带修正）。
 * 同步语义仍然只在 `Row` 那一侧：`changesSince` / `listDirty` / `putRemote` / `markClean`
 * 收 `SyncedTable` + `Row`，本地表不参与脏标记与增量（`notified_keys` 是本地表，见 spec §6.2 R-P3-4：
 * 一张被误当同步表的去重表会把 30 天的弹窗记录塞进上行负载）。
 */
export type AnyRow = Row | MetaRow | SyncLogRow | NotifiedKeyRow

/**
 * 事务句柄。全表读只在这里有（`t.all()`），接口本身不加第七个数据入口
 * —— progress.md 的 6↔23 裁决：Task 23 的 reload() 走 `tx((t) => t.all())`。
 *
 * R10 同样是裁决而不是缺陷：这里**不**给"原子地应用一批服务器行"开口子。
 * pull 阶段逐行 `putRemote` 不要求原子（服务器行幂等，原子单位是"页 + 水位线"），
 * 加了只会让两端实现再次分叉。
 *
 * `get` / `all` 必须与非事务读走同一条归一化路径（R11）：事务内外读到不同形状，
 * Task 11 压批时才会炸。契约测试对这两条路径各有一条断言。
 *
 * 句柄的 `put` / `del` 与普通入口同一条规则：`meta` 的 `seq` 行是保留行（R2 的计数器），
 * 事务里也改不动它。回调里要读写数据就用这个句柄 —— 从回调里用适配器本身会自死锁，
 * 由 `lockTimeoutMs` 看门狗大声失败（见 StorageAdapter 的 R1 ③）。
 *
 * 句柄只在**它所属的那次事务里**有效：那次事务提交 / 回滚 / 随 `close()` 结束之后再拿它做任何事，
 * 四个方法都必须以中文错误失效（R1 ⑤）。理由就是 R1 ② 的反面：句柄不进实例队列，过期继续用等于
 * 绕开串行化，那笔读写会落进此刻别人正开着的那次事务里，而调用方以为它属于自己那一次。
 * 契约里那条「事务句柄过了它那次事务就失效」锁的是这件事，两端都必须过。
 *
 * 从 `get` / `all` 拿到的 `_seq` 在 IDB 侧**提交之前是临时值**（见 StorageAdapter 的 R1 边界 ⑤）：
 * 事务内可以照它排序、照它判断先后，但别把它当水位线存起来 —— 水位线要在事务结束后重读。
 */
export interface Tx {
  get<T extends AnyRow>(t: TableName, id: string): Promise<T | undefined>
  put<T extends AnyRow>(t: TableName, row: T): Promise<void>
  del(t: TableName, id: string): Promise<void>
  all<T extends AnyRow>(t: TableName): Promise<T[]>
}

/**
 * spec §8.1 的六个方法 + 同步引擎必需的扩展（扩展都走同一套行语义，不是第七种数据入口）。
 *
 * ## 串行化（R1）——两端都必须守的三条
 * ① 每个公开入口（含 `tx()` 自己，也含 `markClean(table, [])` 这种空批次）都排在**实例内**同一条
 *    promise 队列上（`storage/queue.ts` 的 `queued(entry, job)`，两端共用这一份实现）：
 *    `tx()` 与非事务入口都排队，并且**按到达顺序先进先出（FIFO）**——
 *    排在前面的那笔没跑完，后面的不许插队，也不许因为"后面的更轻"就先做。
 * ② `tx()` 真的开着期间，从别的调用方进来的读或写只是**等**这次事务提交/回滚，然后照常执行 ——
 *    既不静默加入它，也不当场抛错。静默加入的写会被别处的回滚带走，而调用方以为它已经落库了；
 *    当场抛错则把"后台同步与 UI 写入交错"这种正常情形变成了调用方没法处理的失败。
 *    两个独立调用方各自 `tx()`（哪怕第二个是跨过宏任务才发出的）同样是排队，不是互相抛错。
 * ③ 队列只兜住一个送不到的例外：在 `tx()` 的回调里用适配器句柄（而不是传进来的 `Tx`）调任何入口
 *    = 自己等自己。识别不了它是**契约的形状**，不是某一端的偷懒：同一份 core 代码必须能在没有异步
 *    上下文追踪的浏览器侧满足（IndexedDB 端与 web 打包都不许靠只有 Node 才有的机制问发起者），
 *    所以它是**看门狗**而不是检测：一次排队等待超过 `lockTimeoutMs`（默认 2000ms，构造时可注入小值）
 *    就以中文错误大声失败，并告诉调用方改用回调里传进来的 `Tx` 句柄。
 *    看门狗量的是"排队等待"而不是"执行时长"：已经开始跑的事务回调不会被它打断。
 *    回调里要用数据就走 `Tx` 句柄，那才是当前事务的一部分。
 *    看门狗抛的是 `AdapterError`（见 `storage/errors.ts`），带 `code = 'LOCK_TIMEOUT'`、
 *    `retryable = true`：**排队排不到是瞬时状况**，不是数据坏了 —— 占用者提交或回滚之后同一笔操作就通了。
 *    Task 11 的同步引擎按这个码决定"退避后重试"，不许再匹配那句中文（中文是给人看的，随时可能改措辞）。
 *
 *    **`retryable` 覆盖三处**（不只是看门狗，也不只是构造期）：
 *    a) 队列里排不到 —— 死锁看门狗（上面这条）；
 *    b) 构造期的初始化步骤 —— `openSqliteAdapter` 的 PRAGMA、`PRAGMA user_version` 的读、建表建索引、
 *       `meta.user_id`、`_seq` 计数器补建；这些跑在队列与看门狗**建立之前**，那时没有槽位可排（交接项 T6-m4）；
 *    c) **运行期的写路径** —— `put` / `putRemote` / `delete` / `markClean` 里那次 `BEGIN IMMEDIATE`，
 *       以及 `tx()` 的开事务与提交。同一个存储上有第二个活实例（另一个进程、另一条连接）占着写事务时，
 *       客户端几百毫秒的 busy_timeout 到点，驱动给的是一句英文 `SQLITE_BUSY`：本条契约要求它同样被换成
 *       `AdapterError('LOCK_TIMEOUT')` + `retryable = true`，**并把驱动原错误留在 `cause` 上**
 *       （包装不许把底层原因弄丢：Task 11 按码退避，排查时要看的是 cause）。
 *       这一处是"两个活实例"这个已被接受的配置里 Task 11 真正会撞到的那一类失败，所以它写在契约里、
 *       由共享契约那条用例守（见下），不只留在 SQLite 自己的测试里。
 *    反面同样算契约：**不可重试的锁不许标成 `retryable`**。`SQLITE_BUSY_SNAPSHOT`（这次事务的 WAL 读快照
 *    已被别的写者改掉）原地重发只会拿到同一个错误，唯一出路是回滚后重读，所以它既不是 `LOCK_TIMEOUT`
 *    也不许被包成可重试 —— 否则同步层的退避循环变成死循环。
 *    覆盖面被这三条用例钉住：共享契约的「运行期撞写锁同样给可重试的中文错误…」（两端都跑：
 *    撞锁会失败的那一端必须给包装后的错误 + `cause`，写直接落地的那一端必须落库且重发必成）、
 *    `sqlite-adapter.test.ts` 的「客户端 busy_timeout 是"快速失败"档…」（`cause.code === 'SQLITE_BUSY'`）
 *    与「SQLITE_BUSY_SNAPSHOT 不被当成可重试…」、以及「构造期的初始化写入…」「构造期读 user_version…」两条。
 *
 * ## 串行化的边界：两端的隔离级别**不同**（P1 已接受的偏离，不是待修的缺陷）
 * 上面三条说的是"一个实例内部"。跨实例这一层两端给不出同一种保证，必须写清楚，别让调用方按 SQLite 的
 * 口径去假设 IndexedDB：
 * ④ IndexedDB 侧的 `tx()` 是"未提交覆盖层 + 提交时一次 `readwrite` 事务原子落库"：
 *    实例内仍然串行、仍然是要么全成要么全回（这两条共享契约有用例），但它**不提供跨实例的快照隔离** ——
 *    SQLite 的 `BEGIN IMMEDIATE` 在事务开始就拿到写锁，另一个实例的写在这期间根本进不来；
 *    IDB 的快照读发生在回调执行期间，另一个实例如果在这之间提交过改动，这次事务看不见它，落地时按行后写覆盖
 *    （write skew / 后写覆盖，两边都不报错）。
 *    → **P1 的前提是"每个标签页 / 每个进程只有一个适配器实例"**（已写进计划的 Global Constraints 已知限制）。
 *    跨标签页并发写不在 P1 范围内：要做得上 `BroadcastChannel` 或一个锁管理器，或者交给服务端的 LWW 收敛。
 * ⑤ 因此在 IDB 侧，**通过 `Tx` 句柄观察到的 `_seq` 在提交之前只是临时值**：占位序号取号时用的是快照基线，
 *    落地那次事务会按库里真实的计数器重新编号。单实例时两者逐个相等；别的实例在期间提交过则整批往上抬。
 *    序号本身安全（绝不重复、绝不倒退，`_seq` 分配仍然住在存储里，R2），但**不许把事务内读到的 `_seq`
 *    当承诺用**（例如拿来当增量水位线）—— 要水位线就在事务结束之后重新读一次行。SQLite 侧不受这条影响
 *   （它的 `_seq` 在事务里就已经是最终值），所以这条同样是"一份 core 代码不许依赖"的差异。
 *
 * ## `_seq` 由存储分配（R2）
 * 序号不许存在 JS 变量里，必须取自存储内的计数器（SQLite 侧是 `meta` 里 `key='seq'` 的一行，
 * 与写入同一个事务里 `CAST(value AS INTEGER)+1`）。否则同一存储上的第二个实例、或重开的进程
 * 会发出比已存水位线更小的 `_seq`，`changesSince` 从此永久漏行。共享契约里有 reopen 用例守住这条。
 * 反过来说：那一行是分配器本身，`put` / `delete`（含 `Tx.put` / `Tx.del`）命中它必须大声失败 ——
 * 改写它等于把序号拨回已用过的值，删掉它等于之后每次写入都取不到序号。读它是允许的。
 *
 * ## 墓碑时间戳（R6）
 * `delete` 写墓碑时，三个时间戳必须取 `Math.max(Date.now(), (cur.client_updated_at ?? 0) + 1)`。
 * 只按墙上时钟写，在时钟落后的设备上会得到一个比被删那行更小的 LWW 比较值，
 * 冲突判定判给对端，删除就被"复活"。共享契约对这条有断言，Task 7 不许各写一套。
 */
export interface StorageAdapter {
  get<T extends AnyRow>(table: TableName, id: string): Promise<T | undefined>
  /** 缺 `WRITE_REQUIRED_COLUMNS` 里那些列的行必须被拒绝，不许写出一条读不回来的行（R5）。
   *  `meta` 的 `seq` 行是保留行（R2），走到这里必须大声失败。 */
  put<T extends AnyRow>(table: TableName, row: T): Promise<void>
  /** 同步表写墓碑（deleted_at + 保持待推送，时间戳口径见上面的 R6）；本地表物理删。
   *  `meta` 的 `seq` 行删不得（见上），`delete` 命中它同样必须抛。 */
  delete(table: TableName, id: string): Promise<void>
  byIndex<T extends AnyRow>(table: TableName, index: IndexName, value: string | number): Promise<T[]>
  /** 整个回调期间占住实例队列的一个槽：回调里的读写走句柄 `t`，别处进来的读写排在它后面。 */
  tx<T>(fn: (t: Tx) => Promise<T>): Promise<T>
  changesSince<T extends Row>(seq: number): Promise<Array<{ table: SyncedTable; row: T }>>

  // —— 同步引擎必需扩展（不增加第七种数据入口，都经由同一套行语义）——
  /**
   * 待推送队列。`limit` 是**跨表的全局上限**（按 `_seq` 全局排序后截断），不是逐表上限（R4）：
   * spec §6 的"单次上限 500 行"按总量算，逐表 limit 会让一批 push 最多 5×500 行、被服务器整批 413 拒掉。
   */
  listDirty(limit?: number): Promise<Array<{ table: SyncedTable; row: Row }>>
  /** 应用服务器行：`_dirty = 0`，不会被当成待推送。 */
  putRemote<T extends Row>(table: SyncedTable, row: T): Promise<void>
  /** push 被接受后清脏。空数组也是**一次排队的调用**（和其它入口一样排在实例队列里），
   *  不许在排队之前就 return —— 否则空批次能插队、非空批次不能，同一件事两种结果。 */
  markClean(table: SyncedTable, ids: string[]): Promise<void>

  /**
   * 可选的生命周期扩展（R7）：释放底层句柄 / 连接。IndexedDB 侧可以不实现。
   * 这不是第七种数据入口 —— 它不读写任何行。没有它，Windows 上未关闭的文件句柄会让
   * 临时目录删不掉（EPERM），测试跑一次泄漏一份。
   * 它排在同一条实例队列里（关在还没跑完的写入之后），幂等。
   */
  close?(): Promise<void>
}

/**
 * meta 表里约定好的几个键。`seq` 是 `_seq` 计数器的存放位置（R2）：存储里这一行是序号的唯一
 * 真相，不允许多一份 JS 副本。它本身属于本地表，所以永远不会被当成待推送。
 * 也正因为它是分配器，`seq` 是**保留行**：`put` / `delete` / `Tx.put` / `Tx.del` 命中它一律抛错，
 * 只有适配器自己在写入的同一事务里 `+1`（契约里那条"meta 的 seq 行是保留的"用例守的就是这件事）。
 *
 * 这张表是**键名的唯一来源**：引擎与设置页都不许再写字面量，否则两边各拼一次、漂了没人知道。
 * `last_snapshot_compaction` 是"上一次快照压缩发生在何时"的留痕，**引擎不再写它**：引擎只在 dirty
 * 总数越过 `SNAPSHOT_COMPACT_AT` 的那一轮成功收尾时发 `SyncEngineDeps.onCompacted(at)`（spec §6），
 * 真正删本地表、再把这个戳写进 `meta` 的是宿主（Web/桌面装配层 `apps/web/src/stores/data.ts` 的轮末链）。
 * 它的读者也只在那里：下一次收到 `onCompacted` 时先读戳，距上次不足 `SNAPSHOT_COMPACT_MIN_GAP_MS`
 * 就跳过 —— 否则一轮大同步之后每一次写通知都会再压一遍。
 *
 * `scheduled_reminders` 是 Task 25a 加的那一格：这台设备上"上一次已经排出去的 Android 通知 id 集合"
 * （JSON 的 int 数组，值来自 `notificationId(task_id, remind_at)`）。它是**本机事实**，
 * 与 `notified_keys` 同一族，所以只躺在本地 `meta` 里、绝不进待推送负载。
 * ⚠ 新增这一枚时全仓没有任何护栏会替我们喊"没人读它"（`validate-env-surface.mjs` 那条"每个字段都得
 * 有人读"只管 `ServerConfig`，不管 meta 键），所以判据自带：读者是 `apps/web/src/lib/alarms.ts`，
 * 凭证是 `apps/web/test/alarms.test.ts` 那条"冷启动第二次不重复排同一批"。
 */
export const META_KEYS = {
  watermark: 'watermark', user_id: 'user_id', user_version: 'user_version', seq: 'seq',
  last_snapshot_compaction: 'last_snapshot_compaction', scheduled_reminders: 'scheduled_reminders',
} as const
