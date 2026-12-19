import { ADAPTER_MESSAGES, AdapterError } from './errors.js'

/**
 * 两个适配器共用的**实例内串行化队列 + 死锁看门狗**（契约 R1，见 `storage/adapter.ts`）。
 *
 * 上一轮这份代码在 `sqlite.ts` 与 `idb.ts` 里各写了一份（逐字节相同），注释写着"改一处必须改两处"，
 * 但没有任何东西在守。提取到这里之后：语义只有一份，两端各自只是"往队列里塞自己那套 job"。
 *
 * 为什么必须有看门狗（R1 ③）：队列兜不住唯一一个送不到的调用 —— 在 `tx()` 的回调里用适配器句柄
 *（而不是传进来的 `Tx`）调任何入口 = 自己等自己。识别不了它是**契约的形状**，不是某一端的偷懒：
 * 同一份 core 代码必须能在没有异步上下文追踪的浏览器侧满足，所以问不出"这次调用是不是从当前回调里
 * 发出来的"，只能等超时后大声失败。
 *
 * 本文件必须平台无关：只用 `setTimeout`/`clearTimeout` 这两个两端都有的全局，不 import Node 内置
 *（web 打包会把这里带进浏览器 bundle）。
 */

/** 一次入口调用在实例队列里最多**等待**多久（毫秒），超过就按死锁拒掉它。 */
export const DEFAULT_LOCK_TIMEOUT_MS = 2_000

/**
 * 一条实例内 promise 队列。`close()` 之类的生命周期收尾由调用方自己的 job 负责，
 * 关闭标记归队列持有 —— 因为"关了之后进来的入口一律拒"这条判断必须发生在**轮到执行**的那一刻，
 * 而不是调用那一刻（否则排在还没跑完的写入之后的 close 就管不到它们了）。
 */
export interface AdapterQueue {
  /**
   * 把工作挂到队列尾部；等待超过 `lockTimeoutMs` 时由看门狗拒掉它（并放弃这个槽位）。
   * `afterCloseOk` 只给 `close()` 用：关完之后再关是 no-op（幂等，R7），不该被"已关闭"挡住。
   */
  queued<T>(entry: string, job: () => T | Promise<T>, afterCloseOk?: boolean): Promise<T>
  /** 是否已被 `markClosed()` 置位（适配器的 `Tx` 句柄活性检查也读它）。 */
  isClosed(): boolean
  /** 置位关闭标记；由适配器的 `close()` 在自己那个槽位里调用。 */
  markClosed(): void
}

/**
 * 看门狗报的那条死锁错误。带 `code = 'LOCK_TIMEOUT'` 与 `retryable`（T6-m1）：
 * 排队送不到是**瞬时**状况（别的调用方回滚/提交之后就通了），Task 11 按码退避重试，
 * 不必匹配这句中文。
 */
const deadlockError = (entry: string, lockTimeoutMs: number): AdapterError => new AdapterError(
  'LOCK_TIMEOUT',
  `死锁：入口 ${entry} 在适配器队列里等了超过 ${String(lockTimeoutMs)}ms 还没轮到执行。` +
  '它大概是在 tx() 的回调里被调用的 —— 那次事务正等它返回，而它排在这次事务后面，永远送不到。' +
  '回调里请改用传进来的 Tx 句柄 t，不要用适配器本身',
)

export function createAdapterQueue(lockTimeoutMs: number = DEFAULT_LOCK_TIMEOUT_MS): AdapterQueue {
  // tail：实例内一条 promise 队列。所有公开入口，**包括 `tx()` 自己**，都挂在它后面，所以一次 tx 的
  // 临界区里插不进别的入口，而别处进来的读写只是等它提交/回滚之后再跑（不插队、不报错）。
  let tail: Promise<unknown> = Promise.resolve()
  let closed = false
  // 队列尾部只用来串顺序，错误由各调用点自己接：这一句把"上一个 job 失败"变成"不影响下一个 job"。
  const swallow = (e: unknown): unknown => e

  const queued = <T>(entry: string, job: () => T | Promise<T>, afterCloseOk = false): Promise<T> => {
    let started = false
    let givenUp = false
    let watchdog: ReturnType<typeof setTimeout> | undefined
    const stopWatchdog = (): void => {
      if (watchdog !== undefined) clearTimeout(watchdog)
      watchdog = undefined
    }
    const run = (): T | Promise<T> => {
      // 轮到它了：看门狗只管"排队等待"这一段，执行多久不归它（事务回调可以合法地跑得久）。
      stopWatchdog()
      started = true
      if (closed && !afterCloseOk) return Promise.reject(new Error(ADAPTER_MESSAGES.closed))
      // 调用方已经被看门狗拒过：槽位什么都不做，免得那次写入落在调用方早已放弃的语义上。
      if (givenUp) return Promise.reject(deadlockError(entry, lockTimeoutMs))
      return job()
    }
    const next = tail.then(run, run)
    tail = next.then(swallow, swallow)
    const waited = new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => {
        if (started) return
        givenUp = true
        reject(deadlockError(entry, lockTimeoutMs))
      }, lockTimeoutMs)
    })
    return Promise.race([next, waited])
  }

  return {
    queued,
    isClosed: (): boolean => closed,
    markClosed: (): void => { closed = true },
  }
}
