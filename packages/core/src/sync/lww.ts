// 整行 LWW 的判定纯函数：客户端同步引擎（Task 11）与服务器 push 处理（Task 19）调的是同一份代码，
// 两端各写一套判定迟早会算出不同的胜者，所以这里必须是唯一来源、且不含任何宿主能力。
// 比较基准是 effective_updated_at（服务器独占列，不在 ALLOWED_COLUMNS 里，客户端永远提交不上来），
// 而不是行上的 client_updated_at —— 后者是设备自报的，不可信。
import { CLOCK_SKEW_MS } from './protocol.js'

/** 偏差恰好 24h 仍算正常（`>` 而非 `>=`）：这一格容差是给"客户端与服务器取时刻有毫秒级错位"留的。 */
export function isClockBroken(client_updated_at: number, server_now: number): boolean {
  return Math.abs(client_updated_at - server_now) > CLOCK_SKEW_MS
}

/** 时钟异常时改用服务器参考时刻（received_at 语义），防止某设备改时间后永久压制其他设备。 */
export function effectiveUpdatedAt(row: { client_updated_at: number }, reference: number): number {
  return isClockBroken(row.client_updated_at, reference) ? reference : row.client_updated_at
}

/**
 * 服务器对一次 push 的接受/拒绝判定。相等算接受：客户端幂等重发同一行不该被判成冲突，
 * 也不该把 `conflicts` 灌满幽灵条目。`serverRow.effective_updated_at` 必须是上一轮落库的**降级后**值，
 * 否则坏时钟设备声称的那个超前时间戳会一直留在比较基准里，把后面的正常写入全压死。
 */
export function decidePush(a: {
  serverRow: { effective_updated_at: number } | null
  incoming: { client_updated_at: number }
  server_now: number
}): 'accept' | 'reject' {
  if (!a.serverRow) return 'accept'
  return a.serverRow.effective_updated_at <= effectiveUpdatedAt(a.incoming, a.server_now) ? 'accept' : 'reject'
}

/**
 * 远端行是否覆盖本地行：本地脏（含未落盘的编辑）一律保持，等下一轮 push 再争（spec §6 第 3 步）。
 * `remote` 只是调用方的形状占位——判定刻意不看远端内容，故 `void` 掉以符 lint 的未使用参数口径。
 * 第二参数**可选**（H9 / R17）：Task 10 的用例仍写两参形式钉住"判定不看远端"，Task 11 的引擎单参调用，
 * 两边都不必为这个不参与判定的参数做强转。
 */
export function shouldApplyRemote(local: { _dirty?: number } | undefined, remote?: unknown): boolean {
  void remote
  return !local || local._dirty !== 1
}

/** 冲突只在"本地有脏行且远端推了同一行"时记账；本地没这行是首次落库，不是冲突。 */
export function shouldLogConflict(local: { _dirty?: number } | undefined): boolean {
  return !!local && local._dirty === 1
}
