import Database from 'better-sqlite3'
import {
  ALLOWED_COLUMNS, LOCAL_COLUMNS, LOCAL_ONLY_TABLES, SYNCED_TABLES,
  type SyncedTable, type TableName,
} from '../columns.js'
import type { Row } from '../types.js'
import { META_KEYS, type AnyRow, type StorageAdapter, type Tx } from './adapter.js'
import { ADAPTER_MESSAGES, AdapterError } from './errors.js'
import { DEFAULT_LOCK_TIMEOUT_MS, createAdapterQueue } from './queue.js'
import {
  BOOLEAN_COLUMNS, CLIENT_INDEXES, IDB_STORES, LOCAL_TABLE_DDL, WRITE_REQUIRED_COLUMNS,
  clientTableDdl, type IndexName,
} from './schema.js'

/** 驱动层眼里的行：键是列名，值是 SQLite 的五种存储值（boolean 已被压成 0/1）。 */
type Rec = Record<string, unknown>

/** 本构建能理解的最高 schema 版本。库里的比它高就不许继续读写（R9）。 */
const SUPPORTED_USER_VERSION = 1

/** `openSqliteAdapter` 的可选参数。 */
export interface SqliteAdapterOptions {
  /**
   * 一次入口调用在实例队列里最多**等待**多久（默认 2000ms，见 `storage/queue.ts`），超过就按死锁大声失败（R1）。
   * 做成可注入的唯一原因：契约里那条"回调里误用适配器句柄"的用例不该真的等满两秒。
   */
  lockTimeoutMs?: number
}

/**
 * 客户端的 `busy_timeout`：**几百毫秒**，不是旧的 5000（服务端那条连接是 Task 14 的独立决定）。
 * 理由：better-sqlite3 是同步驱动，这段等待会把整个事件循环堵住 —— 连同一个线程里的 JS 定时器
 * 都跑不起来，而 Task 11 是从 UI 线程驱动这个适配器的。5 秒的窗口等于"别人写库时界面卡死 5 秒"。
 * 所以窗口只留够跨过另一次短暂写入的量，真撞上长时间占锁（同一文件上的第二个实例、另一个标签页
 * 背后的另一个进程）就快速抛 SQLITE_BUSY，交给同步层（Task 11 的 SyncEngine）去退避重试 ——
 * 那一层的退避表还不存在，所以这里不许假设它有。
 */
const CLIENT_BUSY_TIMEOUT_MS = 250

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/
const SYNCED_SET: ReadonlySet<string> = new Set<string>(SYNCED_TABLES)
const LOCAL_SET: ReadonlySet<string> = new Set<string>(LOCAL_ONLY_TABLES)
// 索引能力表就取自 schema.ts 的 IDB_STORES：两端共用一份，SQLite 侧不许自行放宽或收紧，
// 否则"一端能查、另一端抛错"这种漂移契约测试根本抓不到。
const INDEX_CAPS = new Map<string, ReadonlySet<IndexName>>(
  IDB_STORES.map((s): [string, ReadonlySet<IndexName>] => [s.name, new Set<IndexName>(s.indexes)]),
)
// 同步表可写的列 = columns.ts 的注册列 + 两列本地专用。服务器独占列（effective_updated_at 那一类）
// 在这一层就被拒，不用等它拼进 SQL。
const WRITABLE_COLS = new Map<string, ReadonlySet<string>>(
  SYNCED_TABLES.map((t): [string, ReadonlySet<string>] => [t, new Set<string>([...ALLOWED_COLUMNS[t], ...LOCAL_COLUMNS])]),
)

const isSynced = (table: TableName): table is SyncedTable => SYNCED_SET.has(table)
/**
 * 主键列名取自 `schema.ts` 的 `IDB_STORES`（与 idb.ts 的 `keyPathOf` 同一个来源，两端不许各写一张表）：
 * `meta` 与 `notified_keys` 以 `key` 为主键，其余（含全部同步表）以 `id` 为主键。
 * 漏一张就会拿 `WHERE id = ?` 去查那张表 —— SQLite 侧报 `no such column: id`，而那只在第一次读时才发现。
 */
const KEY_COL = new Map<TableName, 'id' | 'key'>(
  IDB_STORES.map((s): [TableName, 'id' | 'key'] => [s.name, s.keyPath]),
)
const keyCol = (table: TableName): string => KEY_COL.get(table) ?? 'id'

/**
 * 驱动层那句"拿不到写锁"的判定。better-sqlite3 的错误带 `code`（`SQLITE_BUSY`，
 * 也可能是 `SQLITE_BUSY_RECOVERY` / `SQLITE_BUSY_SNAPSHOT` 这类扩展码），消息则固定是
 * `database is locked`。
 *
 * 只认**等一等就可能拿到锁**的那几个码：`SQLITE_BUSY` 与 `SQLITE_BUSY_RECOVERY`（热日志正在回滚）。
 * `SQLITE_BUSY_SNAPSHOT` 不算 —— 它的意思是"这次事务的 WAL 读快照已经被别的写者改掉了"，
 * 同一笔写原地重发拿到的还是同一个错误，唯一出路是回滚后重读；把它标成可重试，
 * Task 11 的退避循环就成了死循环。上一版用 `startsWith('SQLITE_BUSY')` 一把抓，错的正是这一点。
 * 判定必须**先按 code 分流、再落回消息**：BUSY_SNAPSHOT 的消息也是 `database is locked`，
 * 顺序反过来（或只匹配消息）就会把它重新算成可重试。其余错误（约束、语法、版本过高）
 * 一概不许被换成"可重试"。
 *
 * 导出只为让用例能把这一层分清单独钉住：`SQLITE_BUSY_SNAPSHOT` 要两条连接各自开事务才造得出来，
 * 而适配器自己的写路径是 `BEGIN IMMEDIATE`，压根走不到那个码。
 */
export const isBusyFailure = (e: unknown): boolean => {
  const code = (e as { code?: unknown } | null)?.code
  if (typeof code === 'string' && code.startsWith('SQLITE_BUSY')) return code !== 'SQLITE_BUSY_SNAPSHOT'
  return e instanceof Error && e.message.includes('database is locked')
}

/**
 * 把构造期撞上的写锁冲突换成契约口径的错误（交接项 T6-m4）：中文说明 + `code = 'LOCK_TIMEOUT'` +
 * `retryable = true`，与队列看门狗共用同一个码，所以 Task 11 只需要认一个码、不需要解析英文。
 * 非"锁"错误原样返回，让 R9 那条中文错误照常是它自己。
 * 驱动原错误留在 `cause` 上：包装不许把底层原因弄丢（查锁竞争时要看的正是 SQLITE_BUSY 那一句）。
 * 导出理由与 `isBusyFailure` 同：构造期每一步现在都在同一个翻译里，但"某一步漏在外面"这个 bug
 * 只在它恰好是第一个失败的步骤时才看得见，所以这一层的翻译规则本身要有直接的钉。
 */
export const asOpenFailure = (e: unknown, step: string): unknown =>
  (isBusyFailure(e)
    ? new AdapterError('LOCK_TIMEOUT', ADAPTER_MESSAGES.bootstrapBusy(step), { cause: e })
    : e)

/**
 * 把**运行期写路径**（`inWriteTx` 的 `BEGIN IMMEDIATE`、`tx()` 开事务）撞上的存储占用换成同一个口径。
 * 裁决：`retryable` 覆盖构造期**与**运行期两处，加上队列看门狗，一共三处都给
 * `AdapterError('LOCK_TIMEOUT')`。上一轮只做了构造期，运行期入口撞到别的实例持着写事务时仍然把
 * 驱动那句英文原样端给调用方 —— 而在"两个活实例共用一个存储"这个已被接受的配置里，
 * Task 11 真正会看到的就是那一句：没有码、没法按码退避。
 * 判定与构造期同一条（`SQLITE_BUSY_SNAPSHOT` 那一类不改写），`cause` 同样保留。
 */
export const asLockConflict = (e: unknown, op: string): unknown =>
  (isBusyFailure(e)
    ? new AdapterError('LOCK_TIMEOUT', ADAPTER_MESSAGES.runtimeBusy(op), { cause: e })
    : e)

/**
 * meta 里 `key='seq'` 那一行是 `_seq` 分配器（R2），只有实现自己能碰它。
 * 走普通入口改它 = 把分配器拨回已用过的值（`changesSince` 从此永久漏行，R2 的 bug 复发）；
 * 删它 = 之后每一次写入都取不到序号。两条都必须大声失败，所以在这里拦一道（`put`/`delete`
 * 与 `Tx.put`/`Tx.del` 都汇到下面这两个唯一写路径，契约里那条用例锁的就是这句话）。
 * 文案取自 `storage/errors.ts`：与 IndexedDB 端同一份，不再靠注释约定"改一处必须改两处"。
 */
const assertNotReservedSeqRow = (table: TableName, key: unknown): void => {
  if (table !== 'meta' || key !== META_KEYS.seq) return
  throw new Error(ADAPTER_MESSAGES.reservedSeq)
}

const seqOf = (row: Rec): number => {
  const v = row['_seq']
  return typeof v === 'number' ? v : 0
}

/**
 * 0/1 → boolean 的归一化只有这一处（progress.md 的 5↔6/7 裁决：业务层只见 boolean，
 * 适配器多一层映射）。六个读入口全走它，包括 `Tx.get` / `Tx.all`（R11：事务内外必须同形状）。
 */
const hydrate = (row: Rec): Rec => {
  for (const c of BOOLEAN_COLUMNS) if (c in row) row[c] = Boolean(row[c])
  return row
}

/** better-sqlite3 只接 numbers/strings/bigints/buffers/null：undefined 归 null，boolean 归 0/1。 */
const bindValue = (v: unknown): unknown => {
  if (v === null || v === undefined) return null
  return typeof v === 'boolean' ? (v ? 1 : 0) : v
}

/** 打开一个 better-sqlite3 适配器。`file` 给 ':memory:' 或路径；构造时建表并把 user_version 置 1。
 *
 * 串行化（R1 ①②③）的实现住在 `storage/queue.ts`，两个适配器共用同一份，所以下面这段是**口径说明**、
 * 不是第二份实现；与 `storage/adapter.ts` 里「串行化（R1）」那三条逐字对应
 *（上一轮这两份文档各说各话，被复查点名为"契约广告了实现相反的行为"）：
 * ① 每个公开入口（含 `tx()` 自己，也含 `markClean(table, [])` 这种空批次）都排在**实例内**
 *    同一条 promise 队列上（FIFO）：`tx()` 与非事务入口都排队。
 * ② `tx()` 真的开着期间，从别的调用方进来的读写只是**等**这次事务提交/回滚，然后照常执行 ——
 *    既不静默加入它（那笔写会被别处的回滚带走），也不当场抛错。
 *    两个独立调用方各自 `tx()`（哪怕第二个是跨过宏任务才发出的）同样是排队，不是互相抛错。
 * ③ 队列只兜住一个送不到的例外：在 `tx()` 的回调里用适配器句柄（而不是传进来的 `Tx`）调任何入口
 *    = 自己等自己。识别不了它是契约的形状，不是这一端的偷懒：同一份 core 代码必须能在没有异步
 *    上下文追踪的浏览器侧满足（IndexedDB 端也得跑），所以不许依赖只有 Node 才有的机制问发起者。
 *    所以它是**看门狗**而不是检测：一次排队等待超过 `lockTimeoutMs`（默认 2000ms，见 options 参数）
 *    就用中文错误大声失败，并告诉调用方改用回调里的 `Tx` 句柄。那条错误是 `AdapterError`，
 *    `code = 'LOCK_TIMEOUT'`、`retryable = true` —— 排不到是瞬时状况，调用方（Task 11）按码退避重试。
 *    看门狗量的是"等待"而不是"执行"：已经开始跑的事务回调不会被它打断 —— 真要长时间持有事务的
 *    调用方要么在回调里用 `Tx` 做完，要么接受排在后面的入口按超时大声失败。
 *
 * 另一条实例内语义：④ `_seq` 由 `meta` 里一行计数器在写入的同一事务里分配（R2），JS 侧不留副本，
 * 所以同一个文件上的第二个实例、或重开的进程都不可能发出比已存水位线更小的序号；那一行不开放给
 * `put`/`delete`（见 assertNotReservedSeqRow）。
 * ⑤ 句柄的活性也算契约（与 idb.ts 的 assertLive 同一份文案）：`Tx` 的四个方法不进队列，所以过期
 * 句柄继续用会绕过串行化、把读写落进此刻别人正开着的那次事务 —— 每次事务发一个带序号的句柄，
 * 序号一 mismatch 就以中文错误失效。契约里那条"事务句柄过了它那次事务就失效"锁的就是这件事。
 *
 * 跨实例的隔离级别是 SQLite **有**而 IndexedDB **没有**的那一条（`BEGIN IMMEDIATE` 的快照）：
 * 差异与 P1 的"每标签页一个实例"前提写在 `storage/adapter.ts` 的「串行化的边界」，不在这里重复。
 */
export async function openSqliteAdapter(
  file: string,
  userId: string,
  options: SqliteAdapterOptions = {},
): Promise<StorageAdapter> {
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const db = new Database(file)
  // —— 构造期（建表 / meta.user_id / _seq 计数器补建）——
  // 这些写发生在队列与看门狗**建立之前**：那时还没有槽位可排，所以同一个文件上第二个实例撞上
  // 别的连接持写锁时，驱动只会给一句英文 `SQLITE_BUSY`（交接项 T6-m4）。下面这一层把这一类
  // "拿不到写锁"换成与看门狗同一个码（`LOCK_TIMEOUT`、可重试）的中文错误，其余错误原样抛 ——
  // R9 那句"数据库版本 … 高于…"必须还是它自己。构造期失败一律先 `db.close()`：没关的连接在
  // Windows 上会让临时目录删不掉（R7 讲的就是这个危害），测试跑一次泄漏一份。
  try {
    /** 一次构造期写入：只有"拿不到写锁"才换码，别的一律照原样抛出去。 */
    const bootstrap = <T>(step: string, job: () => T): T => {
      try {
        return job()
      } catch (e) {
        throw asOpenFailure(e, step)
      }
    }

    // 「同一存储上第二个实例」是契约保证的场景（R2/R3 的 reopen 用例）：撞上另一个连接持写锁时
    // 等一个**很短**的窗口再抛 SQLITE_BUSY —— 这段等待会堵住事件循环，所以宁可让同步层退避重试。
    // 取值理由与"服务端另算"见 CLIENT_BUSY_TIMEOUT_MS 的注释；契约证据在 sqlite-adapter.test.ts。
    // busy_timeout 排在最前面：后面三条 PRAGMA 与建表/补计数器都受这个窗口保护（先设才有超时可用）。
    bootstrap('设置连接的 PRAGMA（busy_timeout / WAL / foreign_keys）', () => {
      db.pragma(`busy_timeout = ${String(CLIENT_BUSY_TIMEOUT_MS)}`)
      db.pragma('journal_mode = WAL')
      db.pragma('foreign_keys = ON')
    })

    const userVersion = (): number =>
      db.prepare<[], { user_version: number }>('PRAGMA user_version').get()?.user_version ?? 0

    // R9：user_version 只是"要不要建表"的引导标记，不是迁移护栏。
    // 高版本的库被当成 v1 继续读写会直接毁数据，所以宁可开不起来。
    // 这一句读同样在 `bootstrap(...)` 里（上一轮它在 outer try 里、却在 bootstrap 外面，
    // 是构造期唯一一个还会漏英文的步骤）：库已经是 WAL 时 WAL 那一句不会失败，而另一个进程
    // 恰好在这两句之间抢走存储时，第一个撞上的就是这次读 —— 它漏出去的是 `SQLITE_BUSY` 那句英文。
    const storedVersion = bootstrap('读取库里的 user_version（判断要不要建表）', userVersion)
    if (storedVersion > SUPPORTED_USER_VERSION) {
      throw new Error(`数据库版本 ${String(storedVersion)} 高于本构建能理解的 ${String(SUPPORTED_USER_VERSION)}，拒绝按旧 schema 读写（请先升级应用）`)
    }

    /**
     * 本地表**每一次开库都补建一遍**，不看 `storedVersion`。
     * 这不是冗余，是 `notified_keys`（spec §6.2 R-P3-4）落地时踩到的那一格：`user_version` 已经是 1 的
     * 老库里表早就建好了，只在 `storedVersion === 0` 时建表的那句 gate 让新表永远不出现，
     * 第一次记录"这条提醒我响过了"就抛 `no such table: notified_keys` —— 而这条路径在**新建库**的
     * 用例里 100% 走不到（`notified-keys-migration.test.ts` 造的就是那份老库）。
     * `CREATE TABLE IF NOT EXISTS` 可重放，所以老行、老索引、`user_version` 一字不动
     * （那三件事各有用例钉着：老任务还在、老 sync_log 还在、`PRAGMA user_version` 仍是 1）。
     * 位置有两处讲究：① 排在**补建索引**那一步之前 —— 那批索引里有 `idx_sync_log_at` / `idx_sync_log_seq`，
     * 本地表还没建就建索引会直接 `no such table: sync_log`（实测踩过，整条 server 集成腿都开不了库）；
     * ② 排在 `meta.user_id` 与 `_seq` 计数器那两步之前 —— 后两步要往这些表里读/写（计数器还会扫 `MAX(_seq)`）。
     */
    bootstrap('补建本地表（老库里缺的那些）', () => {
      db.exec('BEGIN')
      try {
        for (const ddl of Object.values(LOCAL_TABLE_DDL)) db.exec(ddl)
        db.exec('COMMIT')
      } catch (e) {
        if (db.inTransaction) db.exec('ROLLBACK')
        throw e
      }
    })

    /**
     * 建同步表。**2026-12-16 改成每一次开库都跑**（原来挂在 `if (storedVersion === 0)` 里）。
     *
     * 原来那个 gate 与「补建本地表」那一步是同一个洞，只是当时没人踩到：`notified_keys` 落地时修的是
     * **本地表**那一半，而**同步表**那一半留着 —— 只要哪天往 `SYNCED_TABLES` 加一张表，老库就永远没有它，
     * 而紧接着的「补建索引」会在不存在的表上 `CREATE INDEX`，当场 `no such table`，**整个库开不了**。
     * 加第六张表 `calendar_events` 时它真的炸了（`notified-keys-migration.test.ts` 两条用例红的
     * 就是这一句 `no such table: main.calendar_events`）。
     *
     * `CREATE TABLE IF NOT EXISTS` 可重放，所以老行、老索引、`user_version` 一字不动。
     * `user_version` 只在真正新建时抬到当前版本：老库停在 1 是**正确**的（它不需要重建，
     * 而 `sqlite-index-migration.test.ts` 有一条用例专门钉"补建之后 user_version 仍是 1"）。
     */
    bootstrap('建同步表（老库里缺的那些）', () => {
      db.exec('BEGIN')
      try {
        for (const t of SYNCED_TABLES) db.exec(clientTableDdl(t))
        if (storedVersion === 0) db.pragma(`user_version = ${String(SUPPORTED_USER_VERSION)}`)
        db.exec('COMMIT')
      } catch (e) {
        // 半成品 schema 会把连接留在事务里，后续每个 BEGIN 都失败：回滚干净再抛。
        if (db.inTransaction) db.exec('ROLLBACK')
        throw e
      }
    })

    /**
     * 索引也**每一次开库都补建一遍**，同样不看 `storedVersion`（裁-3，2026-10-05）：它与上面那步是同一个洞、
     * 同一种修法。原来它挂在 `if (storedVersion === 0)` 里，于是**老库里后来新增的索引永远不会出现** ——
     * 这不是假想问题：`IDB_STORES` / `CLIENT_INDEXES` 这条线已经加过东西（`notified_keys`、`sync_log._seq`）。
     * 三条理由：
     * ① `CREATE INDEX IF NOT EXISTS` 本来就是幂等的，条件建它**没有任何收益**：16 条的重放在"索引已齐 +
     *    tasks 有 5 万行"的库上本机实测**中位 1.47ms**（better-sqlite3 12.11.1 / sqlite 3.53.2，
     *    七次依次 2.24 / 1.40 / 1.26 / 1.41 / 1.47 / 1.82 / 1.47 ms；已存在的索引只查目录，不重扫行）。
     *    省下这一毫秒半，换来的是"后来新增的索引对每一个老用户永远不生效"；
     * ② 缺索引**不报错**，只把查询换成全表扫描 —— 所以这一格的受害者不是崩溃，而是 `byIndex` 与增量 push
     *    每次都比预期慢，界面上毫无痕迹（R8 那句"声明了却不建 = 一次全表扫描"说的就是它）。
     *    守卫用例因此不能只查"库里有没有那个名字"，还要看 `EXPLAIN QUERY PLAN` 真用上了它；
     * ③ 建索引排在 `user_version = 1` **之后**是更安全而不是更危险：中途崩了就留下一座"表齐、索引缺"的库，
     *    下一次开库这一步把它补上（原来那一步与建表同事务，崩了会退回 v0 重建，两种都能自愈，但现在这条
     *    不需要猜自己崩在哪一半）。
     */
    bootstrap('补建索引（老库里缺的那些）', () => {
      db.exec('BEGIN')
      try {
        for (const idx of CLIENT_INDEXES) db.exec(idx)
        db.exec('COMMIT')
      } catch (e) {
        if (db.inTransaction) db.exec('ROLLBACK')
        throw e
      }
    })
    bootstrap('写入 meta 的 user_id 行', () => {
      db.prepare<[string, string], void>('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(META_KEYS.user_id, userId)
    })

    /**
     * 序号计数器（R2）：`meta` 里 `key='seq'` 的一行就是序号的唯一真相。
     * 建库/重开时只把它抬到「不低于库里已有的最大 _seq」，绝不往下压 ——
     * 老库没有这一行时（上一版把计数器放在 JS 里），从各表最大值补出来。
     * 全代码只有上面这次「补齐 _seq 计数器行」与下面的 `bumpSeq` 碰它：普通入口由 assertNotReservedSeqRow 拦住。
     */
    bootstrap('补齐 _seq 计数器行', () => {
      let m = 0
      for (const t of [...SYNCED_TABLES, ...LOCAL_ONLY_TABLES]) {
        const row = db.prepare<[], { n: number }>(`SELECT COALESCE(MAX(_seq), 0) AS n FROM ${t}`).get()
        if (row && row.n > m) m = row.n
      }
      db.prepare<[string, string], void>(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = max(CAST(meta.value AS INTEGER), CAST(excluded.value AS INTEGER))`,
      ).run(META_KEYS.seq, String(m))
    })
  } catch (e) {
    db.close()
    throw e
  }

  /** 取下一个序号。必须在写入所在的同一事务里调用，否则第二个连接能在中间插进来读到旧值。 */
  const bumpSeq = (): number => {
    db.prepare<[string], void>(`UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = ?`).run(META_KEYS.seq)
    const row = db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?').get(META_KEYS.seq)
    const n = Number(row?.value)
    if (!row || !Number.isInteger(n)) throw new Error(ADAPTER_MESSAGES.counterNotInteger)
    return n
  }

  // —— 串行化（R1：全量排队 + 死锁看门狗）——
  // 队列与看门狗的实现住在 `storage/queue.ts`，与 IndexedDB 端**共用同一份**：上一轮它在两个文件里
  // 各写了一遍（逐字节相同）、注释写着"改一处必须改两处"，而没有任何东西守那句话。
  // 语义（见本函数头的 ①②③）：所有公开入口，**包括 `tx()` 自己**，都挂在同一条实例内队列上，所以一次
  // tx 的临界区里插不进别的入口，而别处进来的读写只是等它提交/回滚之后再跑（不插队、不报错）。
  // 那唯一送不到的调用（从当前 tx 回调里发起的）不靠识别、靠看门狗：core 是平台无关代码，
  // 问不出"我是不是在这个回调里"（浏览器侧没有异步上下文追踪，web 包也得跑），
  // 所以排队等待超过 lockTimeoutMs 就大声失败，错误带 `code = 'LOCK_TIMEOUT'`（可重试）。
  const { queued, isClosed, markClosed } = createAdapterQueue(lockTimeoutMs)

  const assertKnownTable = (table: TableName): void => {
    if (!SYNCED_SET.has(table) && !LOCAL_SET.has(table)) throw new Error(ADAPTER_MESSAGES.unknownTable(String(table)))
  }

  /** 一条写入的原子单位 = 取号 + 落行（R2）。已经在 tx() 里时不再起 BEGIN：外层那次事务就是原子单位，
   *  回滚会把序号一起退回去（宁可留空洞，也不许发出比已存水位线更小的序号）。
   *  `op` 只进错误文案（给调用方看是哪一类写撞了锁）。**运行期**的锁冲突也在这里换成
   *  `AdapterError('LOCK_TIMEOUT')` + `retryable`（裁决 R1 ③）：别的实例持着写事务时，
   *  busy_timeout 几百毫秒到点，驱动给的是 `SQLITE_BUSY` 那句英文，而 Task 11 要的是能按码退避的形状；
   *  驱动原错误留在 `cause` 上，没有丢。 */
  const inWriteTx = (op: string, run: () => void): void => {
    if (db.inTransaction) {
      run()
      return
    }
    try {
      db.exec('BEGIN IMMEDIATE')
    } catch (e) {
      throw asLockConflict(e, op)
    }
    try {
      run()
      db.exec('COMMIT')
    } catch (e) {
      if (db.inTransaction) db.exec('ROLLBACK')
      // COMMIT 同样可能撞锁（WAL 检查点那一类）：同一个口径，且此时事务已经被回滚干净。
      throw asLockConflict(e, op)
    }
  }

  /** 唯一的写入口：put / putRemote / delete（墓碑）/ tx.put 全走它，脏标记与序号在这里一次落地。 */
  const putRaw = (table: TableName, row: unknown, dirty: 0 | 1, op = `写入 ${table}`): void => {
    assertKnownTable(table)
    const src = row as Rec
    // 顺序要紧：先验列名（恶意/拼错的键根本不该走到必填列那一步），再验必填列，再验保留行，再验白名单。
    // 四句文案全部取自 `storage/errors.ts`：IndexedDB 端没有 DDL，靠的就是同一张表 + 同样四句话。
    for (const c of Object.keys(src)) if (!IDENT.test(c)) throw new Error(ADAPTER_MESSAGES.illegalColumn(c))
    for (const c of WRITE_REQUIRED_COLUMNS[table]) {
      if (src[c] === undefined || src[c] === null) {
        throw new Error(ADAPTER_MESSAGES.missingRequired(table, c))
      }
    }
    assertNotReservedSeqRow(table, src['key'])
    if (isSynced(table)) {
      const allowed = WRITABLE_COLS.get(table)
      for (const c of Object.keys(src)) if (!allowed?.has(c)) throw new Error(ADAPTER_MESSAGES.unknownColumn(table, c))
    }
    const r: Rec = { ...src, _dirty: isSynced(table) ? dirty : 0, _seq: 0 }
    const cols = Object.keys(r)
    const key = keyCol(table)
    const stmt = db.prepare<Rec, void>(
      `INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map((c) => `@${c}`).join(',')})
       ON CONFLICT(${key}) DO UPDATE SET ${cols.filter((c) => c !== key).map((c) => `${c}=excluded.${c}`).join(',')}`,
    )
    inWriteTx(op, () => {
      r['_seq'] = bumpSeq()
      stmt.run(Object.fromEntries(cols.map((c): [string, unknown] => [c, bindValue(r[c])])))
    })
  }

  const readRow = (table: TableName, id: string): Rec | undefined => {
    assertKnownTable(table)
    const row = db.prepare<[string], Rec>(`SELECT * FROM ${table} WHERE ${keyCol(table)} = ?`).get(id)
    return row ? hydrate(row) : undefined
  }

  const readAll = (table: TableName): Rec[] => {
    assertKnownTable(table)
    return db.prepare<[], Rec>(`SELECT * FROM ${table} ORDER BY ${keyCol(table)}`).all().map(hydrate)
  }

  const selectByIndex = (table: TableName, index: IndexName, value: string | number): Rec[] => {
    assertKnownTable(table)
    if (!INDEX_CAPS.get(table)?.has(index)) throw new Error(ADAPTER_MESSAGES.unsupportedIndex(String(table), index))
    return db.prepare<[string | number], Rec>(`SELECT * FROM ${table} WHERE ${index} = ? ORDER BY _seq`).all(value).map(hydrate)
  }

  /** 同步表的删除是"更新一行"（写墓碑并保持待推送），本地表才是物理删。
   *  它自己不再开事务，所以既能在 tx() 里调用，也不会把外层事务搞乱。 */
  const deleteRow = (table: TableName, id: string): void => {
    assertKnownTable(table)
    assertNotReservedSeqRow(table, id)
    if (!isSynced(table)) {
      inWriteTx(`从 ${table} 物理删除一行`, () => { db.prepare<[string], void>(`DELETE FROM ${table} WHERE ${keyCol(table)} = ?`).run(id) })
      return
    }
    const cur = readRow(table, id)
    if (!cur) return
    // R6：墓碑的时间戳不能只取墙上时钟。时钟落后的设备上，Date.now() 会比被删那一行的
    // client_updated_at 更小，LWW 把冲突判给对端，删除就被"复活"了。
    const prev = typeof cur['client_updated_at'] === 'number' ? cur['client_updated_at'] : 0
    const ts = Math.max(Date.now(), prev + 1)
    putRaw(table, { ...cur, deleted_at: ts, client_updated_at: ts, updated_at: ts }, 1, `为 ${table} 写墓碑`)
  }

  // better-sqlite3 的 db.transaction() 回调里不能 await，所以手写 BEGIN/COMMIT/ROLLBACK。
  // 串行化现在完全由队列负责，所以这里只剩一条内部不变量：轮到 tx 的槽位执行时连接不该在事务里
  //（回调里再调 `tx()` 那种自死锁由看门狗报，不靠这句 —— 它压根没轮到执行）。
  // BEGIN/COMMIT 撞锁是**运行期**的存储占用（别的实例、别的进程），口径与 inWriteTx 同一条：
  // 换成 `AdapterError('LOCK_TIMEOUT')` + `retryable`，驱动原错误留在 `cause`（裁决 R1 ③）。
  const beginTx = (): void => {
    if (db.inTransaction) throw new Error('内部错误：这次事务轮到执行时连接已经在事务里了，队列没有串行化')
    try {
      db.exec('BEGIN IMMEDIATE')
    } catch (e) {
      throw asLockConflict(e, 'tx() 开始写事务')
    }
  }
  const endTx = (committed: boolean): void => {
    if (!db.inTransaction) return
    if (!committed) {
      db.exec('ROLLBACK')
      return
    }
    try {
      db.exec('COMMIT')
    } catch (e) {
      // 提交撞锁时事务还开着（SQLite 在 busy COMMIT 后不回滚）：调用方的 catch 会紧接着 endTx(false)
      // 把它回干净，所以这里只负责把错误换成同一个口径，不负责收尾。
      throw asLockConflict(e, 'tx() 提交写事务')
    }
  }

  const castRow = <T>(row: Rec): T => row as unknown as T

  // 事务句柄：直接调用同一批内部函数，不再走队列 —— 它本来就是当前事务的一部分。
  // 代价（R1 ⑤）：句柄一旦过期就绕过了队列的一切约束，所以每次事务发一个带序号的句柄、四个入口都
  // 先查活性。序号不匹配 = 那次事务已经落地/回滚，或连接已经关闭：此时继续用会把读写悄悄落进
  // 此刻别人正开着的那次事务（`putRaw` 见 `db.inTransaction` 为真就不自己 COMMIT，正是这个形状）。
  // 失效文案取自 `storage/errors.ts`：与 idb.ts 的 assertLive 是同一个常量，不再靠注释约定"改两处"。
  let txSeq = 0
  let liveTx = 0
  const makeTxHandle = (token: number): Tx => {
    const assertLive = (): void => {
      if (!isClosed() && token === liveTx && db.inTransaction) return
      throw new Error(ADAPTER_MESSAGES.staleTxHandle)
    }
    return {
      get: async <T extends AnyRow>(t: TableName, id: string): Promise<T | undefined> => {
        assertLive()
        const row = readRow(t, id)
        return row ? castRow<T>(row) : undefined
      },
      put: async <T extends AnyRow>(t: TableName, row: T): Promise<void> => {
        assertLive()
        putRaw(t, row, isSynced(t) ? 1 : 0)
      },
      del: async (t: TableName, id: string): Promise<void> => {
        assertLive()
        deleteRow(t, id)
      },
      all: async <T extends AnyRow>(t: TableName): Promise<T[]> => {
        assertLive()
        return readAll(t).map((r) => castRow<T>(r))
      },
    }
  }

  const adapter: StorageAdapter = {
    async get<T extends AnyRow>(table: TableName, id: string): Promise<T | undefined> {
      return queued('get', () => {
        const row = readRow(table, id)
        return row ? castRow<T>(row) : undefined
      })
    },
    async put<T extends AnyRow>(table: TableName, row: T): Promise<void> {
      await queued('put', () => { putRaw(table, row, isSynced(table) ? 1 : 0) })
    },
    async delete(table: TableName, id: string): Promise<void> {
      await queued('delete', () => { deleteRow(table, id) })
    },
    async byIndex<T extends AnyRow>(table: TableName, index: IndexName, value: string | number): Promise<T[]> {
      return queued('byIndex', () => selectByIndex(table, index, value).map((r) => castRow<T>(r)))
    },
    async tx<T>(fn: (t: Tx) => Promise<T>): Promise<T> {
      // 整个临界区占一个队列槽：BEGIN → 回调（用 Tx 句柄）→ COMMIT/ROLLBACK 期间没有别的入口能进来。
      // 第二个 `tx()`（哪怕跨过宏任务才发出去）排在它后面，不报错、也不插进这次事务。
      return queued('tx', async () => {
        beginTx()
        // 句柄与这次事务一一配对（R1 ⑤）：槽位结束时把活跃序号清零，旧句柄立刻失效。
        const token = ++txSeq
        liveTx = token
        const handle = makeTxHandle(token)
        try {
          const out = await fn(handle)
          endTx(true)
          return out
        } catch (e) {
          endTx(false)
          throw e
        } finally {
          liveTx = 0
        }
      })
    },
    async changesSince<T extends Row>(seqFrom: number): Promise<Array<{ table: SyncedTable; row: T }>> {
      return queued('changesSince', () => {
        const gathered: Array<{ table: SyncedTable; rec: Rec }> = []
        for (const t of SYNCED_TABLES) {
          const rows = db.prepare<[number], Rec>(`SELECT * FROM ${t} WHERE _seq > ? ORDER BY _seq`).all(seqFrom)
          for (const r of rows) gathered.push({ table: t, rec: hydrate(r) })
        }
        return gathered
          .sort((a, b) => seqOf(a.rec) - seqOf(b.rec))
          .map(({ table, rec }) => ({ table, row: castRow<T>(rec) }))
      })
    },
    async listDirty(limit = 500): Promise<Array<{ table: SyncedTable; row: Row }>> {
      return queued('listDirty', () => {
        const cap = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0
        const gathered: Array<{ table: SyncedTable; rec: Rec }> = []
        // 每张表各取前 cap 条已经够拼出全局前 cap 条（全局最小的 cap 个 _seq 必然都在
        // 各表自己的前 cap 条里），所以 LIMIT 传全局上限是安全的；跨表排序与截断在下面一次做完（R4）。
        for (const t of SYNCED_TABLES) {
          const rows = db.prepare<[number], Rec>(`SELECT * FROM ${t} WHERE _dirty = 1 ORDER BY _seq LIMIT ?`).all(cap)
          for (const r of rows) gathered.push({ table: t, rec: r })
        }
        return gathered
          .sort((a, b) => seqOf(a.rec) - seqOf(b.rec))
          .slice(0, cap)
          .map(({ table, rec }) => ({ table, row: castRow<Row>(hydrate(rec)) }))
      })
    },
    async putRemote<T extends Row>(table: SyncedTable, row: T): Promise<void> {
      await queued('putRemote', () => { putRaw(table, row, 0, `应用服务器行到 ${table}`) })
    },
    async markClean(table: SyncedTable, ids: string[]): Promise<void> {
      // 空批次同样排队：上一版它在入口包装之前就 `return` 了，于是"空批次能在事务开着时立刻成功、
      // 非空批次不行"这种不对称悄悄存在（复查点名的第 2 条）。现在它只是队列里的一个 no-op。
      await queued('markClean', () => {
        assertKnownTable(table)
        if (!isSynced(table)) throw new Error(ADAPTER_MESSAGES.localTableNotDirty)
        if (!ids.length) return
        const stmt = db.prepare<[string], void>(`UPDATE ${table} SET _dirty = 0 WHERE ${keyCol(table)} = ?`)
        inWriteTx(`清理 ${table} 的脏标记`, () => { for (const id of ids) stmt.run(id) })
      })
    },
    async close(): Promise<void> {
      // close 是生命周期方法、不是数据入口：幂等（重复关不报错），并且和其它入口排同一条队列，
      // 所以"关在某个还没跑完的写入之后"不会把还在队列里的工作丢掉。
      // 从 tx 回调里调它同样送不到 → 由看门狗大声失败，不再单独检查事务状态。
      await queued('close', () => {
        if (isClosed()) return
        if (db.inTransaction) db.exec('ROLLBACK')
        // 关之前那次事务留下的句柄也要失效：连接没了，它再写就是直接抛驱动层的英文错误。
        liveTx = 0
        markClosed()
        db.close()
      }, true)
    },
  }
  return adapter
}
