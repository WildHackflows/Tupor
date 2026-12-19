import { openDB, type IDBPDatabase, type IDBPObjectStore, type IDBPTransaction } from 'idb'
import {
  ALLOWED_COLUMNS, LOCAL_COLUMNS, LOCAL_ONLY_TABLES, SYNCED_TABLES, type SyncedTable, type TableName,
} from '../columns.js'
import type { Row } from '../types.js'
import { META_KEYS, type AnyRow, type StorageAdapter, type Tx } from './adapter.js'
import { ADAPTER_MESSAGES } from './errors.js'
import { DEFAULT_LOCK_TIMEOUT_MS, createAdapterQueue } from './queue.js'
import { BOOLEAN_COLUMNS, IDB_STORES, WRITE_REQUIRED_COLUMNS, type IndexName } from './schema.js'

// 与 storage/sqlite.ts 跑同一套契约（test/helpers/adapter-factory.ts），行为口径逐条对齐。
// 三样东西现在只有一份，不再靠注释守"改一处必须改两处"：
// ① 串行化队列 + 死锁看门狗 → `storage/queue.ts`；② 用户可见文案 → `storage/errors.ts`；
// ③ 索引能力表与必填列表 → `storage/schema.ts`。
// 剩下的分叉只有驱动本身，以及下面写明的**跨实例隔离级别差异**（已写进契约，不在这里首次声明）。

/** 驱动层眼里的行：键是列名。boolean 列在 SQLite 里存 0/1、在 IndexedDB 里存 boolean，
 *  这点差别只允许留在库里 —— 读路径两端都交 boolean（见 hydrate）。 */
type Rec = Record<string, unknown>

/** 一次落地的原子单位：写一行，或物理删一行。 */
type PutOp = { kind: 'put'; table: TableName; id: string; row: Rec }
type DelOp = { kind: 'delete'; table: TableName; id: string }
type Op = PutOp | DelOp

/**
 * 本构建能理解的最高 schema 版本；库里比它高时 openDB 自己就以 VersionError 拒绝（对齐 SQLite 的 R9）。
 *
 * **新增一张 store 就必须把这里抬上去**（v1 → v2 是 `notified_keys` 那一次，spec §6.2 R-P3-4；
 * v2 → v3 是 `calendar_events` 那一次，2026-12-16）：
 * `upgrade` 回调只在版本号变化时跑，浏览器/apk 里已经存了旧版库的老用户如果拿同一个版本号开库，
 * 就永远得不到那个新 store —— 第一次记录"这条提醒我响过了"抛 `NotFoundError: notified_keys`，
 * 于是同一条提醒在同一台手机上反复响，而**新建库**的用例 100% 走不到这条路
 * （`idb-notified-keys-migration.test.ts` 造的就是那份 v1 库；SQLite 侧同一件事的护栏是
 * `sqlite.ts` 里那句"同步表与本地表每一次开库都补建一遍"）。
 *
 * v3 这一跳的现场：加 `calendar_events` 时 SQLite 侧先炸（`no such table: main.calendar_events`，
 * 因为建同步表那一步挂在 `storedVersion === 0` 的 gate 里），那一半已经改成每次补建；
 * 这一半靠抬版本号，`upgrade` 才会替老库把新 store 建出来。
 */
const VERSION = 3

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/
const SYNCED_SET: ReadonlySet<string> = new Set<string>(SYNCED_TABLES)
const LOCAL_SET: ReadonlySet<string> = new Set<string>(LOCAL_ONLY_TABLES)
// 索引能力表与主键列都取自 schema.ts 的 IDB_STORES：与 SQLite 共用一份来源，不许两端各写一张。
const INDEX_CAPS = new Map<TableName, ReadonlySet<IndexName>>(
  IDB_STORES.map((s): [TableName, ReadonlySet<IndexName>] => [s.name, new Set<IndexName>(s.indexes)]),
)
const KEY_PATH = new Map<TableName, 'id' | 'key'>(
  IDB_STORES.map((s): [TableName, 'id' | 'key'] => [s.name, s.keyPath]),
)
// 同步表可写的列 = columns.ts 的注册列 + 两列本地专用（与 sqlite.ts 的 WRITABLE_COLS 同源同口径）。
const WRITABLE_COLS = new Map<TableName, ReadonlySet<string>>(
  SYNCED_TABLES.map((t): [TableName, ReadonlySet<string>] => [t, new Set<string>([...ALLOWED_COLUMNS[t], ...LOCAL_COLUMNS])]),
)
const META_SCOPE: TableName[] = ['meta']

/** `openIdbAdapter` 的可选参数，与 SQLite 侧同名同义（`lockTimeoutMs` 给看门狗用例注入小值）。 */
export interface IdbAdapterOptions {
  /**
   * 一次入口调用在实例队列里最多**等待**多久（默认 2000ms），超过就按死锁大声失败（R1）。
   * 做成可注入的唯一原因还是契约里那条"回调里误用适配器句柄"的用例不该等满两秒。
   */
  lockTimeoutMs?: number
}

const isSynced = (table: TableName): table is SyncedTable => SYNCED_SET.has(table)
/** meta 以 key 为主键，其余（含全部同步表）以 id 为主键；取自 IDB_STORES 的 keyPath，不另写一份。 */
const keyPathOf = (table: TableName): string => KEY_PATH.get(table) ?? 'id'

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
/** IndexedDB 交回的是结构化克隆：拷一份再改，绝不把内部快照直接递出去。 */
const toRec = (v: unknown): Rec | undefined => (isRec(v) ? { ...v } : undefined)
const toRecList = (rows: unknown[]): Rec[] => rows.map(toRec).filter(isRec)

const seqOf = (row: Rec): number => {
  const v = row['_seq']
  return typeof v === 'number' ? v : 0
}

/**
 * 0/1 与 boolean → boolean 的归一化只有这一处（与 sqlite.ts 的 hydrate 同一条口径：业务层只见
 * boolean）。六个读入口全走它，包括 `Tx.get` / `Tx.all`（R11：事务内外必须同形状）。
 */
const hydrate = (row: Rec): Rec => {
  for (const c of BOOLEAN_COLUMNS) if (c in row) row[c] = Boolean(row[c])
  return row
}

const castRow = <T>(row: Rec): T => row as unknown as T
/** 与 SQLite 的 `ORDER BY 主键`（BINARY collation）同口径：按码位比，不用 localeCompare。 */
const cmpStr = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0)

/**
 * idb 的泛型（DBTypes / StoreNames / Mode）只准待在下面这两个包装里：本文件其余部分与调用方
 * 都只看见"取一行、取全部、按索引取（+ 读写事务再加写一行、删一行）"这几个动作。
 *
 * 分读/写两份不是排面：`IDBPObjectStore` 的 `put` / `delete` 在类型上是
 * `Mode extends 'readonly' ? undefined : (…) | undefined`，用一个泛型 Mode 的包装函数就必须在
 * 调用点上再做非空断言。按模式分成两个具体类型，编译器就真的能保证"只读事务里没有写"。
 */
interface ReadOnlyStore {
  get(key: string): Promise<unknown>
  getAll(): Promise<unknown[]>
  /** 按索引取值：IDBObjectStore 上没有 getAllFromIndex（那是 idb 在 db 层加的快捷方法，
   *  而且 fake-indexeddb 根本没实现它），所以走 `store.index(name).getAll(range)`。 */
  getAllFromIndex(index: string, query: IDBKeyRange): Promise<unknown[]>
}
interface WriteStore extends ReadOnlyStore {
  put(value: unknown): Promise<unknown>
  delete(key: string): Promise<unknown>
}
interface ReadOnlyTxn {
  objectStore(name: string): ReadOnlyStore
  readonly done: Promise<unknown>
}
interface WriteTxn extends ReadOnlyTxn {
  objectStore(name: string): WriteStore
}

const storeOfRead = <M extends IDBTransactionMode>(
  store: IDBPObjectStore<unknown, TableName[], TableName, M>,
): ReadOnlyStore => ({
  get: (key: string) => store.get(key),
  getAll: () => store.getAll(),
  getAllFromIndex: (index: string, query: IDBKeyRange) => store.index(index).getAll(query),
})
const wrapRead = (tx: IDBPTransaction<unknown, TableName[], 'readonly'>): ReadOnlyTxn => ({
  objectStore: (name: string): ReadOnlyStore => storeOfRead(tx.objectStore(name as TableName)),
  done: tx.done,
})
const wrapWrite = (tx: IDBPTransaction<unknown, TableName[], 'readwrite'>): WriteTxn => ({
  objectStore: (name: string): WriteStore => {
    const store = tx.objectStore(name as TableName)
    return {
      ...storeOfRead(store),
      put: (value: unknown) => store.put(value),
      delete: (key: string) => store.delete(key),
    }
  },
  done: tx.done,
})

/**
 * 事务的统一收尾：**不管正常还是抛错，`done` 都必须被接住**。
 * 上一版只在末尾写 `await tx.done`，于是 `apply` / `ensureSnapshot` 在循环中途抛错时那条 `done`
 * 成了一个没人接的 rejection —— 真浏览器里写请求失败会 abort 整个事务（`done` 随之 reject），
 * Node 就报一条 unhandledRejection，而 SQLite 侧对应位置是"回滚干净再重抛"。
 * 这里把两种结束方式收在一处：成功等它提交，失败先把 `done` 排干（它的错误已经被调用方拿到了，
 * 事务级的错误只是同一件事的第二次报告，留着不接就是噪音），再原样抛原来的错误。
 */
const runIn = async <H extends ReadOnlyTxn, T>(tx: H, fn: (tx: H) => Promise<T>): Promise<T> => {
  try {
    const out = await fn(tx)
    await tx.done
    return out
  } catch (e) {
    await tx.done.catch(() => undefined)
    throw e
  }
}

/** 各表已有的最大 `_seq`：有 `_seq` 索引的走索引，没索引的（meta）全扫。用于补计数器行（R2）。 */
const readMaxSeq = async (handle: IDBPDatabase): Promise<number> => {
  let m = 0
  for (const s of IDB_STORES) {
    const names: TableName[] = [s.name]
    const rows = await runIn(wrapRead(handle.transaction(names, 'readonly')), async (tx) =>
      s.indexes.includes('_seq')
        ? toRecList(await tx.objectStore(s.name).getAllFromIndex('_seq', IDBKeyRange.lowerBound(0)))
        : toRecList(await tx.objectStore(s.name).getAll()))
    for (const r of rows) if (seqOf(r) > m) m = seqOf(r)
  }
  return m
}

/**
 * 打开一个 IndexedDB 适配器：浏览器与 `fake-indexeddb` 通用，只依赖全局 `indexedDB`，不碰 `window`。
 *
 * 与 `sqlite.ts` 逐条对应的四条实例内语义（口径见 `storage/adapter.ts` 的 R1/R2/R6）：
 * ① 每个公开入口（含 `tx()` 自己，也含 `markClean(table, [])`）都排在**实例内**同一条 promise 队列上。
 * ② `tx()` 真的开着期间，别处进来的读写只是等它提交/回滚，既不静默加入也不当场抛错。
 * ③ 从 `tx()` 回调里用适配器句柄（而不是传进来的 `Tx`）= 自己等自己 → 一次排队等待超过
 *    `lockTimeoutMs` 就以中文错误大声失败，并指回 `Tx` 句柄；看门狗量的是"排队等待"，不是"执行时长"。
 * ④ `_seq` 由 `meta` 里 `key='seq'` 那一行在**与写入所在的同一次真事务里**分配（R2），JS 侧不留副本；
 *    那一行是保留行：`put` / `delete` / `Tx.put` / `Tx.del` 命中它一律抛错，读它是允许的。
 *
 * IndexedDB 特有的一条（契约 R1 ②③ 与"tx 要么全成要么全回"在 IDB 上的落地方式）：一个 `readwrite`
 * 事务在所有请求排空后就被平台自动提交，**撑不过一次宏任务**，而契约要求 `tx()` 的回调可以跨宏任务
 * 持有这次事务、并且回滚时一行都不留。所以 `tx()` 不占用真事务，而是"覆盖层 + 一次落地"：回调期间的
 * 读走「库 + 未提交覆盖层」，写只进覆盖层；回调正常返回后整批改动在**一次** `readwrite` 事务里落地，
 * 回调抛错就丢掉覆盖层（一次落地都没有，别的连接从来没见过这些行）。排队与看门狗完全由上面 ①②③ 的
 * 队列负责，与真事务无关；序号在落地时按 ops 的提交顺序一次分配（跨表也不按表分组）。
 *
 * 已知代价（**写在契约里**：`storage/adapter.ts` 的「串行化的边界」④⑤，计划 R1 行同步镜像；
 * 这里只是它在本端的具体形状）：两个实例各自开着 `tx()` 时，覆盖层的快照读不到对方在这期间落地的改动，
 * 提交时按行后写覆盖（write-skew）；SQLite 侧靠 `BEGIN IMMEDIATE` 的写锁串行化，有跨实例快照隔离。
 * `_seq` 本身不会重复也不会倒退（落地时按库里真实计数器重新编号），漏的是行级别的并发写检测，
 * 所以 P1 的前提是"每个标签页 / 每个进程只有一个适配器实例"。
 * 另一条同源后果：`Tx` 句柄读到的 `_seq` 在提交之前是**占位值**（落地时才定稿），别拿它当水位线。
 */
export async function openIdbAdapter(
  dbName: string,
  userId: string,
  options: IdbAdapterOptions = {},
): Promise<StorageAdapter> {
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const db: IDBPDatabase = await openDB(dbName, VERSION, {
    // 已存在的 store 只能从 upgrade 事务里取（`getObjectStore` 是 IDBTransaction 的方法，
    // IDBPDatabase 上没有 —— 计划里那句 `db.getObjectStore(...)` 编译不过）；
    // `createIndex` 也只在 'versionchange' 模式下才存在，这里正好是那个模式。
    upgrade(open, _oldVersion, _newVersion, tx) {
      for (const s of IDB_STORES) {
        const store = open.objectStoreNames.contains(s.name)
          ? tx.objectStore(s.name)
          : open.createObjectStore(s.name, { keyPath: s.keyPath })
        for (const idx of s.indexes) if (!store.indexNames.contains(idx)) store.createIndex(idx, idx)
      }
    },
  })

  // —— 建库阶段：补齐 user_id 与 _seq 计数器行。这两行由实现自己写，走的是保留校验之外的内部路径 ——
  // （SQLite 侧同一步是 `INSERT OR REPLACE INTO meta (key, value)`：_dirty 取默认 0、_seq 留 NULL，
  //  所以这里也写这两个值，两端 `get('meta', 'user_id' | 'seq')` 交出来的形状才逐字段相同。
  //  SQLite 那边给这一步加了 `LOCK_TIMEOUT` 护栏，因为同一文件上的第二个连接能让它抛 SQLITE_BUSY；
  //  运行期的写路径（`BEGIN IMMEDIATE`）也一样，那两处现在都由共享契约那条「运行期撞写锁同样给可重试的
  //  中文错误…」守着。IndexedDB 没有这一类错误：同一个库的多次 open 由平台排队，只有版本不同才走
  //  versionchange，运行期的写也不会"撞锁"（跨实例那一层的差别见契约的「串行化的边界」④），
  //  所以这里既不需要翻译，也不假装自己有那个风险 —— 那条用例在本端落的是"写直接落地"那一支。）
  await db.put('meta', { key: META_KEYS.user_id, value: userId, _dirty: 0, _seq: null })
  {
    // 计数器行只能往上抬、绝不往下压：老库没有这一行时（上一版把计数器放在 JS 里）从各表最大值补出来。
    const stored = toRec(await db.get('meta', META_KEYS.seq))
    const n = Number(stored?.['value'])
    const floor = Number.isInteger(n) && n >= 0 ? n : 0
    const max = await readMaxSeq(db)
    await db.put('meta', { key: META_KEYS.seq, value: String(Math.max(floor, max)), _dirty: 0, _seq: null })
  }

  // —— 串行化（R1：全量排队 + 死锁看门狗）——
  // 队列与看门狗的实现住在 `storage/queue.ts`，与 sqlite.ts **共用同一份**（上一轮是两份逐字节相同的
  // 拷贝，注释写着"改一处必须改两处"而没有任何东西守这句话）。语义（见 `storage/adapter.ts` R1 ①②③）：
  // 所有公开入口，**包括 `tx()` 自己**，都挂在同一条实例内队列上，所以一次 tx 的临界区里插不进别的入口，
  // 而别处进来的读写只是等它之后再跑（不插队、不报错）。
  // 那唯一送不到的调用（从当前 tx 回调里发起的）不靠识别、靠看门狗：契约必须能在没有异步上下文追踪
  // 的浏览器侧满足，所以问不出"这次调用是不是从当前回调里发出来的"，只能等超时；
  // 超时抛的是 `AdapterError`，`code = 'LOCK_TIMEOUT'`、`retryable = true`（Task 11 按码退避，不匹配中文）。
  const { queued, isClosed, markClosed } = createAdapterQueue(lockTimeoutMs)

  const assertKnownTable = (table: TableName): void => {
    if (!SYNCED_SET.has(table) && !LOCAL_SET.has(table)) throw new Error(ADAPTER_MESSAGES.unknownTable(String(table)))
  }

  /**
   * meta 里 `key='seq'` 那一行是 `_seq` 分配器（R2），只有实现自己能碰：改写它等于把序号拨回
   * 已经用过的值（changesSince 从此永久漏行），删掉它等于之后每次写入都取不到序号。`put` / `delete`
   * 与 `Tx.put` / `Tx.del` 都汇到 prepareWrite / deleteOne 这两个唯一写路径，所以一句就拦全。
   * 文案取自 `storage/errors.ts`：与 sqlite.ts 是同一个常量。
   */
  const assertNotReservedSeqRow = (table: TableName, key: unknown): void => {
    if (table !== 'meta' || key !== META_KEYS.seq) return
    throw new Error(ADAPTER_MESSAGES.reservedSeq)
  }

  /**
   * 行 → 落地形态：先验列名，再验必填列（R5：IndexedDB 没有 DDL，这一层就是它唯一的 NOT NULL），
   * 再验保留行，最后验白名单（未登记的列会悄悄落库、跟着一起被 push 上去）。顺序与 sqlite.ts 一致，
   * 四句文案也取自同一个 `storage/errors.ts`（两端各写一份时，parity 那条只能比关键词，比不出措辞漂移）。
   * `_seq` 先给占位值 0 —— 真正取值在 `apply` 里，与落地所在的同一次真事务里完成。
   */
  const prepareWrite = (table: TableName, row: unknown, dirty: 0 | 1): Rec => {
    assertKnownTable(table)
    const src = row as Rec
    for (const c of Object.keys(src)) if (!IDENT.test(c)) throw new Error(ADAPTER_MESSAGES.illegalColumn(c))
    for (const c of WRITE_REQUIRED_COLUMNS[table]) {
      if (src[c] === undefined || src[c] === null) {
        throw new Error(ADAPTER_MESSAGES.missingRequired(table, c))
      }
    }
    assertNotReservedSeqRow(table, src[keyPathOf(table)])
    if (isSynced(table)) {
      const allowed = WRITABLE_COLS.get(table)
      for (const c of Object.keys(src)) if (!allowed?.has(c)) throw new Error(ADAPTER_MESSAGES.unknownColumn(table, c))
    }
    return { ...src, _dirty: isSynced(table) ? dirty : 0, _seq: 0 }
  }

  const counterRow = (value: number): Rec => ({ key: META_KEYS.seq, value: String(value), _dirty: 0, _seq: null })

  /** 读计数器。必须在已经开好的那次真事务里调用，否则第二个连接能在中间插进来读到旧值。 */
  const readCounter = async (meta: ReadOnlyStore): Promise<number> => {
    const row = toRec(await meta.get(META_KEYS.seq))
    const n = Number(row?.['value'])
    if (!row || !Number.isInteger(n)) throw new Error(ADAPTER_MESSAGES.counterNotInteger)
    return n
  }

  const scopeOf = (ops: Op[], extra: TableName[]): TableName[] => {
    const set = new Set<TableName>(extra)
    for (const op of ops) set.add(op.table)
    return [...set]
  }

  /** 开一次事务跑完它，成功/失败都由 `runIn` 收尾（异常路径也要把 `done` 排干，见文件里 runIn 的注释）。 */
  const readTx = <T>(names: TableName[], fn: (tx: ReadOnlyTxn) => Promise<T>): Promise<T> =>
    runIn(wrapRead(db.transaction(names, 'readonly')), fn)
  const writeTx = <T>(names: TableName[], fn: (tx: WriteTxn) => Promise<T>): Promise<T> =>
    runIn(wrapWrite(db.transaction(names, 'readwrite')), fn)

  /**
   * 唯一的落地路径：一批改动 = **一次** readwrite 事务，取号与写行在同一次事务里（R2）。
   * 序号起点只认库里那一行：`readCounter` 读的就是这次 readwrite 事务自己持有写锁之下的值，
   * 期间别的实例提交过多少次都不会让这里发出比已存水位线更小的序号 —— **跨实例的保护是这次事务级
   * 读给的，不是靠调用方传下界**。上一版那个 `floor` 参数是惰性的（计数器只可能 ≥ 它），
   * 而它的注释把防线指在参数上，所以参数与那段注释一起删掉，不留指错方向的机制说明。
   * 序号按 ops 的顺序分配，所以一次事务里跨表的序号顺序 = 提交顺序（不按表分组）。
   */
  const apply = async (ops: Op[]): Promise<void> => {
    if (!ops.length) return
    // 只要有一条 put 就要取号，于是 meta（计数器行）必须一起进事务范围。
    const wantsCounter = ops.some((o) => o.kind === 'put')
    await writeTx(scopeOf(ops, wantsCounter ? META_SCOPE : []), async (tx) => {
      let counter = wantsCounter ? await readCounter(tx.objectStore('meta')) : 0
      for (const op of ops) {
        const store = tx.objectStore(op.table)
        if (op.kind === 'delete') {
          await store.delete(op.id)
          continue
        }
        counter += 1
        await store.put({ ...op.row, _seq: counter })
        await tx.objectStore('meta').put(counterRow(counter))
      }
    })
  }

  /** 清脏只是把标记抹掉：`_seq` 保持原值（与 SQLite 那句 `UPDATE ... SET _dirty = 0` 同口径）。 */
  const applyMarkClean = (table: SyncedTable, ids: string[]): Promise<void> => {
    const names: TableName[] = [table]
    return writeTx(names, async (tx) => {
      const store = tx.objectStore(table)
      for (const id of ids) {
        const row = toRec(await store.get(id))
        if (row) await store.put({ ...row, _dirty: 0 })
      }
    })
  }

  const readRow = async (table: TableName, id: string): Promise<Rec | undefined> => {
    assertKnownTable(table)
    const names: TableName[] = [table]
    const row = await readTx(names, async (tx) => toRec(await tx.objectStore(table).get(id)))
    return row ? hydrate(row) : undefined
  }

  const readAllFrom = async (table: TableName): Promise<Rec[]> => {
    assertKnownTable(table)
    const names: TableName[] = [table]
    const rows = await readTx(names, async (tx) => toRecList(await tx.objectStore(table).getAll()))
    return rows.map(hydrate)
  }

  const selectByIndex = async (table: TableName, index: IndexName, value: string | number): Promise<Rec[]> => {
    assertKnownTable(table)
    if (!INDEX_CAPS.get(table)?.has(index)) throw new Error(ADAPTER_MESSAGES.unsupportedIndex(String(table), index))
    const names: TableName[] = [table]
    // 索引里的顺序是"索引键 + 主键"，不是 _seq，所以排序要自己补上（SQLite 侧是 ORDER BY _seq）。
    const rows = await readTx(names, async (tx) =>
      toRecList(await tx.objectStore(table).getAllFromIndex(index, IDBKeyRange.only(value))))
    return rows.map(hydrate).sort((a, b) => seqOf(a) - seqOf(b))
  }

  const putOne = async (table: TableName, row: unknown, dirty: 0 | 1): Promise<void> => {
    const prepared = prepareWrite(table, row, dirty)
    const id = String(prepared[keyPathOf(table)])
    await apply([{ kind: 'put', table, id, row: prepared }])
  }

  /** 同步表的删除是"更新一行"（写墓碑并保持待推送），本地表才是物理删。 */
  const deleteOne = async (table: TableName, id: string): Promise<void> => {
    assertKnownTable(table)
    assertNotReservedSeqRow(table, id)
    if (!isSynced(table)) {
      await apply([{ kind: 'delete', table, id }])
      return
    }
    const cur = await readRow(table, id)
    if (!cur) return
    // R6：墓碑的时间戳不能只取墙上时钟。时钟落后的设备上 Date.now() 会比被删那行的
    // client_updated_at 更小，LWW 把冲突判给对端，删除就被"复活"了。
    const prev = typeof cur['client_updated_at'] === 'number' ? cur['client_updated_at'] : 0
    const ts = Math.max(Date.now(), prev + 1)
    const row = prepareWrite(table, { ...cur, deleted_at: ts, client_updated_at: ts, updated_at: ts }, 1)
    await apply([{ kind: 'put', table, id: String(row[keyPathOf(table)]), row }])
  }

  /**
   * 一次 `readwrite` 事务撑不过宏任务，所以 `tx()` 用覆盖层攒改动、回调返回后一次落地
   * （理由与**它买到的隔离级别**都写在契约里：`storage/adapter.ts` 的「串行化的边界」④⑤）。
   */
  interface Stage {
    ops: Op[]
    /** 未提交覆盖层：null = 这次事务里它被删掉了。 */
    overlay: Map<TableName, Map<string, Rec | null>>
    /** 计数器基线；undefined = 这次事务还没写过任何行，所以压根没去库里读它。 */
    snapshot?: number
    /** 快照期发出的最大占位序号：只用来给**事务内读**一个能自洽排序的临时值（契约边界 ⑤）。
     *  落地时序号在 `apply` 里按库里真实的计数器重新分配，所以单实例时占位与最终逐个相等、
     *  多实例时只会往上抬，绝不会重复或倒退。 */
    issued: number
    active: boolean
  }
  let liveStage: Stage | null = null

  const overlayFor = (stage: Stage, table: TableName): Map<string, Rec | null> => {
    let m = stage.overlay.get(table)
    if (!m) {
      m = new Map<string, Rec | null>()
      stage.overlay.set(table, m)
    }
    return m
  }

  /** 序号基线：写第一行时才去库里读一次，且只读事务开完就收 —— 不占着锁等回调。 */
  const ensureSnapshot = async (stage: Stage): Promise<number> => {
    if (stage.snapshot === undefined) {
      // readCounter 抛（计数器行被写坏成非整数）时事务也已经开出去了：走 readTx，让 done 有人接。
      stage.snapshot = await readTx(META_SCOPE, (tx) => readCounter(tx.objectStore('meta')))
    }
    return stage.snapshot
  }

  const stagePut = async (stage: Stage, table: TableName, row: Rec): Promise<void> => {
    const snapshot = await ensureSnapshot(stage)
    stage.issued = Math.max(stage.issued, snapshot) + 1
    const stamped: Rec = { ...row, _seq: stage.issued }
    const id = String(stamped[keyPathOf(table)])
    overlayFor(stage, table).set(id, stamped)
    stage.ops.push({ kind: 'put', table, id, row: stamped })
  }

  const stageDel = (stage: Stage, table: TableName, id: string): void => {
    overlayFor(stage, table).set(id, null)
    stage.ops.push({ kind: 'delete', table, id })
  }

  /** 事务内的读 = 覆盖层优先，其次才是库里的已提交值（回滚时这些行从来没落地过）。 */
  const readMerged = async (table: TableName, id: string, stage: Stage): Promise<Rec | undefined> => {
    const staged = stage.overlay.get(table)?.get(id)
    if (staged !== undefined) return staged ? hydrate({ ...staged }) : undefined
    return readRow(table, id)
  }

  const readAllMerged = async (table: TableName, stage: Stage): Promise<Rec[]> => {
    const path = keyPathOf(table)
    const byKey = new Map<string, Rec>((await readAllFrom(table)).map((r): [string, Rec] => [String(r[path]), r]))
    const staged = stage.overlay.get(table)
    if (staged) {
      for (const [id, row] of staged) {
        if (row) byKey.set(id, row)
        else byKey.delete(id)
      }
    }
    return [...byKey.values()].sort((a, b) => cmpStr(String(a[path]), String(b[path]))).map((r) => hydrate({ ...r }))
  }

  /**
   * 事务句柄：读写都落在当前那次 staged 事务的覆盖层上，**不进实例队列**（它本来就是事务的一部分）。
   * 代价是句柄一旦过期就绕过了队列的一切约束，所以这里自己查活性（Task 6 留下的交接项）：句柄所属
   * 的 staged 事务一旦提交 / 回滚 / 随 close 结束，四个方法一律以中文错误失效 —— 否则那笔写会悄悄
   * 落进此刻别人正开着的那次事务，而调用方以为它属于自己那一次。失效文案与 sqlite.ts 取自同一个常量。
   */
  const txHandle = (stage: Stage): Tx => {
    const assertLive = (): void => {
      if (stage.active && liveStage === stage) return
      throw new Error(ADAPTER_MESSAGES.staleTxHandle)
    }
    return {
      get: async <T extends AnyRow>(t: TableName, id: string): Promise<T | undefined> => {
        assertLive()
        const row = await readMerged(t, id, stage)
        return row ? castRow<T>(row) : undefined
      },
      put: async <T extends AnyRow>(t: TableName, row: T): Promise<void> => {
        assertLive()
        await stagePut(stage, t, prepareWrite(t, row, isSynced(t) ? 1 : 0))
      },
      del: async (t: TableName, id: string): Promise<void> => {
        assertLive()
        assertKnownTable(t)
        assertNotReservedSeqRow(t, id)
        if (!isSynced(t)) {
          stageDel(stage, t, id)
          return
        }
        // 同步表在事务里也是写墓碑，不是物理删（与 sqlite.ts 的 deleteRow 同一条口径）。
        const cur = await readMerged(t, id, stage)
        if (!cur) return
        const prev = typeof cur['client_updated_at'] === 'number' ? cur['client_updated_at'] : 0
        const ts = Math.max(Date.now(), prev + 1)
        await stagePut(stage, t, prepareWrite(t, { ...cur, deleted_at: ts, client_updated_at: ts, updated_at: ts }, 1))
      },
      all: async <T extends AnyRow>(t: TableName): Promise<T[]> => {
        assertLive()
        return (await readAllMerged(t, stage)).map((r) => castRow<T>(r))
      },
    }
  }

  const adapter: StorageAdapter = {
    async get<T extends AnyRow>(table: TableName, id: string): Promise<T | undefined> {
      return queued('get', async () => {
        const row = await readRow(table, id)
        return row ? castRow<T>(row) : undefined
      })
    },
    async put<T extends AnyRow>(table: TableName, row: T): Promise<void> {
      await queued('put', () => putOne(table, row, isSynced(table) ? 1 : 0))
    },
    async delete(table: TableName, id: string): Promise<void> {
      await queued('delete', () => deleteOne(table, id))
    },
    async byIndex<T extends AnyRow>(table: TableName, index: IndexName, value: string | number): Promise<T[]> {
      return queued('byIndex', async () => (await selectByIndex(table, index, value)).map((r) => castRow<T>(r)))
    },
    async tx<T>(fn: (t: Tx) => Promise<T>): Promise<T> {
      // 整个临界区占一个队列槽：回调里的读写走覆盖层，别处进来的读写排在它后面（不插队、不报错）。
      return queued('tx', async () => {
        const stage: Stage = { ops: [], overlay: new Map(), issued: 0, active: true }
        liveStage = stage
        try {
          const out = await fn(txHandle(stage))
          // 落地时序号一律以库里真实的计数器为准重新分配（R2）：期间没有别人提交时占位序号与落地序号
          // 逐个相等，别人提交过时整批按提交顺序往上抬，绝不发出重复或更小的 _seq。
          await apply(stage.ops)
          return out
        } catch (e) {
          // 回滚 = 丢掉覆盖层：一次落地都没有，别人从来没见过这些行。
          stage.ops.length = 0
          stage.overlay.clear()
          throw e
        } finally {
          stage.active = false
          if (liveStage === stage) liveStage = null
        }
      })
    },
    async changesSince<T extends Row>(seqFrom: number): Promise<Array<{ table: SyncedTable; row: T }>> {
      return queued('changesSince', () => {
        const names: TableName[] = [...SYNCED_TABLES]
        return readTx(names, async (tx) => {
          const gathered: Array<{ table: SyncedTable; rec: Rec }> = []
          for (const table of SYNCED_TABLES) {
            for (const r of toRecList(await tx.objectStore(table).getAllFromIndex('_seq', IDBKeyRange.lowerBound(seqFrom, true)))) {
              gathered.push({ table, rec: hydrate(r) })
            }
          }
          // 跨表按 _seq 全局排序，不是按表分组返回（契约那条用例锁的就是这件事）。
          return gathered
            .sort((a, b) => seqOf(a.rec) - seqOf(b.rec))
            .map(({ table, rec }) => ({ table, row: castRow<T>(rec) }))
        })
      })
    },
    async listDirty(limit = 500): Promise<Array<{ table: SyncedTable; row: Row }>> {
      return queued('listDirty', () => {
        const cap = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0
        if (!cap) return []
        const names: TableName[] = [...SYNCED_TABLES]
        return readTx(names, async (tx) => {
          const gathered: Array<{ table: SyncedTable; rec: Rec }> = []
          for (const table of SYNCED_TABLES) {
            for (const r of toRecList(await tx.objectStore(table).getAllFromIndex('_dirty', IDBKeyRange.only(1)))) {
              gathered.push({ table, rec: hydrate(r) })
            }
          }
          // limit 是跨表的全局上限（R4）：逐表截断会让一批 push 最多 5×500 行、被服务器整批 413 拒掉。
          return gathered
            .sort((a, b) => seqOf(a.rec) - seqOf(b.rec))
            .slice(0, cap)
            .map(({ table, rec }) => ({ table, row: castRow<Row>(rec) }))
        })
      })
    },
    async putRemote<T extends Row>(table: SyncedTable, row: T): Promise<void> {
      await queued('putRemote', () => putOne(table, row, 0))
    },
    async markClean(table: SyncedTable, ids: string[]): Promise<void> {
      // 空批次同样排队：不许在排队之前对空数组早退，否则"空批次能插队、非空批次不能"就成了两种结果。
      await queued('markClean', async () => {
        assertKnownTable(table)
        if (!isSynced(table)) throw new Error(ADAPTER_MESSAGES.localTableNotDirty)
        if (!ids.length) return
        await applyMarkClean(table, ids)
      })
    },
    async close(): Promise<void> {
      // 生命周期方法（R7）：幂等，且和其它入口排同一条队列，所以关在还没跑完的写入之后。
      // IDB 侧实现它的意义：连接一直开着会挡住后续版本升级（另一个标签页要升版本时会被永久 block）。
      await queued('close', () => {
        if (isClosed()) return
        markClosed()
        // 关的时候把还挂着的 staged 事务作废：过期句柄从此立刻走那句中文失效错误。
        if (liveStage) liveStage.active = false
        liveStage = null
        db.close()
      }, true)
    },
  }
  return adapter
}
