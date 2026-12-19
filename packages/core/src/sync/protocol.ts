// 同步协议的线上契约：服务器（push/pull 路由）、同步引擎（Task 11）与三端 stores 都按这里的
// 形状编码/解码，所以它必须平台无关——不 import 任何宿主能力，只 import 列注册表。
// 数字常量与 spec §6 逐字对齐（500/1000/24h/5000），Task 19 的服务器按同一组数字执法；
// 想改任何一个都要先回去改 spec，别在这里单方面漂移。
import { LOCAL_COLUMNS, type SyncedTable } from '../columns.js'
import type { Row } from '../types.js'

/** 单次 push 的行数上限；超出即 `BATCH_TOO_LARGE`（客户端自己切批，不是错误升级）。 */
export const MAX_BATCH = 500
/** 单次 pull 一页的行数上限；超出走 has_more 续拉，绝不塞进一页。 */
export const MAX_PAGE = 1000
/** 客户端/服务器时钟偏移容忍带；超出只置 clock_skew 提示，不拒写（LWW 比的是各自毫秒）。 */
export const CLOCK_SKEW_MS = 24 * 3600_000
/** 墓碑 + 历史行数超过它才触发快照压缩；低于它压缩纯属浪费。 */
export const SNAPSHOT_COMPACT_AT = 5000

/** 关联表代理键的复导出：SyncRow 的表名域以列注册表为唯一来源，此处不重复定义。 */
export type { SyncedTable }

export interface SyncRow { table: SyncedTable; row: Record<string, unknown> }

export interface PushRequest { rows: SyncRow[] }

export interface PushResponse {
  accepted: Array<{ table: SyncedTable; id: string; rev: number }>
  conflicts: Array<{ table: SyncedTable; id: string; row: Record<string, unknown> }>
  rejected: Array<{ table: SyncedTable; id: string; error: string }>
  server_now: number
  clock_skew: boolean
}

export interface PullResponse { rows: SyncRow[]; next_rev: number; has_more: boolean }

/**
 * push 失败的机器可读子码。与 storage/errors.ts 的 AdapterError 同一口径：
 * 客户端一律按 code 分支控制流，永不匹配中文文案。
 * 413 底下故意藏着两个码——`BATCH_TOO_LARGE`（重切批次立刻重发）与
 * `QUOTA_EXCEEDED`（停手等配额窗口）——这是对本机 spec 的修正，合并了就分不开控制流。
 */
export type PushErrorCode = 'BATCH_TOO_LARGE' | 'QUOTA_EXCEEDED' | 'INVALID_ROW' | 'AUTH_EXPIRED' | 'SERVER'

export class SyncApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: PushErrorCode,
    message: string,
    readonly detail?: unknown,
    /** 交给 `Error` 的第 5 个参数（`{ cause }` 那一类）：包装不许把底层原因弄丢，
     *  与 `storage/adapter.ts` 对 `AdapterError.cause` 的同一条要求对齐（交接项 H4）。 */
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'SyncApiError'
  }
}

/** 传输层的两端形状；实现方：客户端 fetch（Task 11）与服务器路由（Task 19）。 */
export interface SyncApi {
  push(rows: SyncRow[]): Promise<PushResponse>
  pull(since: number): Promise<PullResponse>
}

/** 本地专用列的查表集合：`LOCAL_COLUMNS` 仍是唯一来源，这里只把它换成 O(1) 判定。 */
const LOCAL_COLUMN_SET: ReadonlySet<string> = new Set<string>(LOCAL_COLUMNS)

/**
 * 剔除本地专用列（`LOCAL_COLUMNS` = _dirty/_seq）后返回**新对象**：线上格式不含它们（spec §6），
 * 且不得改写入参（调用方可能还持有同一行的引用，改了就是一次看不见的就地修改）。
 * 入参是 `T extends object` 而不是 `Record<string, unknown>`：本地的 `Row` 是 interface 联合、
 * 没有隐式索引签名，收 Record 会让引擎每次上送都要强转一次（交接项 H1，R17 的落地形态）。
 */
export function stripLocal<T extends object>(row: T): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [col, value] of Object.entries(row)) if (!LOCAL_COLUMN_SET.has(col)) out[col] = value
  return out
}

/**
 * 服务器独占列：本地库没有这些列，落库前必须剥掉，否则 SQLite 直接报 no such column
 * （`storage/{sqlite,idb}.ts` 的写入口对未登记列是大声失败的，不是静默忽略）。
 * `void` 那行只是让解构出的丢弃绑定不被 lint 记成未使用（与 validation.test.ts 的 `void client_updated_at` 同法）。
 */
export function stripServerOnly(row: Record<string, unknown>): Record<string, unknown> {
  const { effective_updated_at, ...rest } = row
  void effective_updated_at
  return rest
}

/**
 * 协议 → 存储的**唯一**收窄点（R17）：远端行的形状由服务器侧校验（Task 19 用同一份 `validation.ts`）保证，
 * 本函数只收窄类型、不校验也不复制字段。
 */
export function rowFromWire(row: Record<string, unknown>): Row {
  return row as unknown as Row
}
