import type { StorageAdapter } from '@tupor/core'
import { openIdbAdapter, type IdbAdapterOptions } from '@tupor/core/storage/idb'

/**
 * 本地库的连接管理（spec §5：一人一库，库名 `tupor-<uid>`）+ 本地写入的时间戳口径（R33-4）。
 *
 * 两件事都不属于别处：
 * ① **一条连接**。契约《串行化的边界》④ 的前提是「每个标签页 / 每个进程只有一个适配器实例」，
 *    所以切身份时先 `close()` 旧实例，绝不留第二条连接跟新实例抢同一个库。
 * ② **时间戳口径**。core 的 R6 把「删除时三个时间戳取 `Math.max(Date.now(), prev + 1)`」实现在两端的
 *    `delete` / `Tx.del` 里（`packages/core/src/storage/idb.ts`、`storage/sqlite.ts`），而 core 自 M3 起
 *    是冻结契约，不许为 web 加导出 helper —— 更新类写入要用的那半份只能住 `apps/web/src/lib/`。
 */

const DB_PREFIX = 'tupor'

/** 库名的唯一来源：建库与删库必须拼出同一个字符串，漂一个字符就是「删了个别的库」。 */
export function dbNameFor(userId: string): string {
  return `${DB_PREFIX}-${userId}`
}

/** 未登录 / 连接还没打开时给调用方的那句话（界面直接渲染；R33-7 禁掉 `!` 之后这是唯一出口）。 */
export const notReady = (): Error => new Error('本地数据库尚未就绪，请重新登录')

let adapter: StorageAdapter | null = null
let ownedBy: string | null = null

/** 手里这条连接属于谁：`signOut()` 在 `session.user` 已经丢掉时靠它把库名找回来（隐私线索，不是删库的默认参数）。 */
export function currentUserId(): string | null {
  return ownedBy
}

export function currentAdapter(): StorageAdapter | null {
  return adapter
}

/**
 * 取（必要时打开）这条身份的连接。同一身份复用同一个实例；换身份先把旧实例关掉再开新的。
 *
 * 关旧连接失败只留痕不阻断：那是一条已经不属于任何人的连接，让它把本次登录弄失败是本末倒置。
 */
export async function ensureAdapter(userId: string, options: IdbAdapterOptions = {}): Promise<StorageAdapter> {
  if (!userId) throw notReady()
  if (adapter && ownedBy === userId) return adapter
  const stale = adapter
  adapter = null
  ownedBy = null
  if (stale?.close) {
    await stale.close().catch((e: unknown) => {
      console.error('关闭上一位用户的本地数据库连接失败（不影响本次打开）：', e)
    })
  }
  const opened = await openIdbAdapter(dbNameFor(userId), userId, options)
  adapter = opened
  ownedBy = userId
  return opened
}

/**
 * 登出即清空该端本地库（spec §5 的登出行为，隐私线）。
 * 必须显式传 userId：删库是破坏性操作，只有调用方（登出 / 注销）知道此刻该删谁的库，不靠内部状态推断。
 *
 * 顺序就是这条裁决的全部内容：**先 `await adapter.close()`，再 `deleteDatabase`**。
 * 连接还开着的时候 `deleteDatabase` 只会走到 `onblocked`，而 `onblocked → resolve()` 等于把
 * 「根本没删成」化妆成「删完了」并正常返回 —— 同一浏览器上 A 登出、B 登录，B 看得到 A 的任务。
 * 所以 `onblocked` / `onerror` 一律 reject（中文），让调用方知道「本地没清干净」并把这句话讲出来。
 */
export async function dropLocalDb(userId: string): Promise<void> {
  const held = adapter
  adapter = null
  ownedBy = null
  // 不管这条连接当初是为谁开的，手里都得先放下：它是删库的唯一障碍。
  await held?.close?.()
  // 没有身份就没有库名可删（spec §5：未登录没有本地库）。连接已关，不会挡住下一次的版本升级。
  if (!userId) return
  await deleteDatabase(dbNameFor(userId))
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(new Error(`清空本地数据库失败：${request.error?.message ?? '未知原因'}`))
    request.onblocked = () => reject(new Error('本地数据库仍被另一个连接占用，未能删除；请关闭其它标签页或刷新后重新登录'))
  })
}

/**
 * 测试接缝：开一条**不带任何版本处理逻辑**的裸连接。
 * `idb` 的 `openDB` 在 `versionchange` 上会自动 `close()`，因此拿它永远测不到 `onblocked`；
 * 而 `dropLocalDb` 那句 `onblocked → reject` 是隐私线上唯一「别人还在读」的信号，必须有用例能走到它。
 * 调用方用完记得 `close()`：一条没人关的裸连接会把之后每一次删库都挡住。
 */
export async function openDatabase(name: string): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name)
    request.onsuccess = () => {
      // `IDBOpenDBRequest.result` 在 DOM 类型里是 `any`：先落到有类型的格子里再交出去，别把 any 带出这个函数。
      const connection: IDBDatabase = request.result
      resolve(connection)
    }
    request.onerror = () => reject(new Error(`打开本地数据库失败：${request.error?.message ?? '未知原因'}`))
  })
}

/**
 * 更新类写入的比较值：`Math.max(clock(), (cur.client_updated_at ?? 0) + 1)`（对齐 core 契约 R6，R33-4②）。
 *
 * 时钟必须来自调用方注入的那一个源（R33-8），所以这里是纯函数、不碰存储也不碰 `state`。
 * 手搓 `Date.now()` 的两个现场：
 * - 时钟落后的设备上比较值比原行更小 → 服务器 LWW 判负 → 改了等于没改；
 * - 「删完立刻恢复」时墓碑那一格已被实现抬成 `prev + 1`（可能已在墙上时钟之前），恢复若取墙上时钟
 *   就比它更小 → 恢复被吞，用户看着任务又躺回回收站。
 */
export function nextStamp(cur: { client_updated_at?: number }, clock: () => number): number {
  return Math.max(clock(), (cur.client_updated_at ?? 0) + 1)
}
