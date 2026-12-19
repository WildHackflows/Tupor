import type { Db } from '../repos/items.js'
import { findDueOutboxReminders, type DuePushReminder } from '../repos/items.js'
import { MAX_DELIVERY_ATTEMPTS, bumpOutboxAttempt, insertOutbox, markOutboxSent } from '../repos/push.js'

/** 周期性出队投递器的共享骨架（2026-12-19，第三轮深化）。见同目录各投递器文件头。 */
export const EVERY_60S = 60_000

/** 墙上时钟下界 2000-01-01：`Infinity` 在 SQLite 比较里对全库成立，坏时钟等于给全库各发一遍。 */
const MIN_VALID_NOW = 946_684_800_000

export function isUsableNow(now: number): boolean {
  return Number.isFinite(now) && now >= MIN_VALID_NOW
}
/**
 * 周期性出队投递器的**共享骨架**（2026-12-19，第三轮深化）。
 *
 * 此前 Web Push / ntfy / UnifiedPush / 邮件四条投递器各自手抄了同一段生命周期：
 * `stopped` / `running` / 坏时钟守卫 / `setInterval`（故意不 `unref`）/ `stop()`，
 * 其中 ntfy 与 UnifiedPush 连"出队 → 插台账 → 去重 → 交给投递口 → 写回"的循环体也是逐字两份，
 * `MAX_ATTEMPTS = 5` 更是把 `MAX_DELIVERY_ATTEMPTS` 抄成了第二份真相。
 *
 * 这是典型的**浅模块重复**：同一条"一轮投递该怎么跑"的规则有四份实现，任何一条少守一个条件，
 * 用户看到的就是"同一条提醒在两个通道上一个会重复发、一个不会"。本轮把它收进这一个模块：
 *
 * - `createLoop`：生命周期。停机后不再跑、一轮未完不开第二轮、坏时钟不出队、定时器挂在事件循环上。
 * - `runOutboxRound`：出队投递循环体。Web Push / ntfy / UnifiedPush 三条**共用**这一份，
 *   各自只提供"对一条到期提醒、这个通道怎么发"的 `deliver`。
 *
 * 停机语义只有一条：**`stop()` 之后回来的在途投递不许再写台账**。`finishClose()` 里 `stop()` 排在
 * `db.close()` 之前，一条在途 `POST <endpoint>` 完全可能在句柄关掉之后才回来 —— 各投递器在 `deliver`
 * 里拿到的 `stopped` 就是同一个标志，不许各自再存一份。
 *
 * 为什么不让四条直接合成一条可配置的调度器：四条通道的"投递口"形状不同（Web Push 是通道 × 订阅
 * 的笛卡尔积、邮件有单用户限额与两档 SMTP 回落），硬统一会把差异摊成十几个布尔参数。
 * 这里只收**真的相同**的那一段，差异留在各自的 `deliver` 里。
 */

export interface LoopLog {
  warn(msg: string): void
  error(msg: string): void
}

/** 一轮被整体跳过时记在 `round` 上的两种原因（都不是失败，是设计好的出口）。 */
export interface LoopSkip {
  stopped?: boolean
  overlapped?: boolean
}

export interface ReminderLoop<R extends LoopSkip> {
  /** 当前是否已经 `stop()`。投递口在 `await` 之后要看的就是这一个标志。 */
  isStopped(): boolean
  /** 进一轮前过三道门（已停 / 并发 / 坏时钟）；返回 false 表示这一轮整体跳过，原因已记在 `round` 上。 */
  begin(now: number, round: R): boolean
  /** 一轮结束（无论正常返回还是抛出），只清 `running`。 */
  end(): void
  /** 挂定时器（`intervalMs <= 0` 时什么都不做：只给 `runOnce`，用例与手工触发走这一档）。 */
  arm(intervalMs: number, run: () => Promise<R>, onRound?: (r: R) => void): void
  /** 只收定时器、**不**置停机标志（邮件通道停摆那一档：之后每轮仍可手动 `runOnce`，只是不再自动跑）。 */
  disarm(): void
  /** 停机：置标志、清定时器。幂等。 */
  stop(): void
}

export interface LoopOpts {
  /** `intervalMs > 0` 时是否在挂定时器的同时**立刻跑首轮**（ntfy / UnifiedPush 原本就是这一档）。 */
  firstRunImmediately?: boolean
  /** 日志前缀，例如 `'推送'` / `'ntfy 提醒'`：每条生命周期日志都以它开头，运维一眼能分通道。 */
  label: string
  log: LoopLog
}

/**
 * 定时器故意不 `unref()`：`unref` 的定时器不把进程挂在事件循环上，于是"停机时忘了 `stop()`"
 * 在现场是看不见的 —— `tools/smoke-entry.mjs` 那句"优雅关闭之后进程应当自然退出 0"会一直绿。
 * 现在定时器是进程寿命的一部分：没 `stop()` 就不退出，冒烟脚本立刻红。
 */
export function createLoop<R extends LoopSkip>(opts: LoopOpts): ReminderLoop<R> {
  let stopped = false
  let running = false
  let timer: ReturnType<typeof setInterval> | null = null

  const arm = (intervalMs: number, run: () => Promise<R>, onRound?: (r: R) => void): void => {
    if (intervalMs <= 0) return
    if (opts.firstRunImmediately) {
      void run().then((r) => onRound?.(r)).catch((e: unknown) => { opts.log.error(`${opts.label}首轮失败：${e instanceof Error ? e.message : String(e)}`) })
    }
    timer = setInterval(() => {
      void run()
        .then((r) => onRound?.(r))
        .catch((e: unknown) => { opts.log.error(`${opts.label}本轮失败（未记账的下一轮会重试）：${e instanceof Error ? e.message : String(e)}`) })
    }, intervalMs)
  }

  return {
    isStopped: () => stopped,
    begin(now, round) {
      if (stopped) {
        round.stopped = true
        return false
      }
      if (running) {
        round.overlapped = true
        opts.log.warn(`上一轮${opts.label}还没跑完，本轮跳过（同时跑两轮会把同一条提醒发两遍）`)
        return false
      }
      if (!isUsableNow(now)) {
        opts.log.warn(`本轮跳过：读到的时刻不像是真的时钟（${String(now)}），${opts.label}一条都不发（坏时钟不许拿我们的进程往外发）`)
        return false
      }
      running = true
      return true
    },
    end(): void {
      running = false
    },
    disarm(): void {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    },
    stop(): void {
      stopped = true
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    },
    arm,
  }
}

/** 一轮出队投递的计数（三条出队通道共用的那一组；各自特有的计数加在各通道的 `round` 类型上）。 */
export interface OutboxRoundBase {
  candidates: number
  /** 本轮新插进台账的条数（撞唯一索引、台账已有 `sent_at` 的那条算 `deduped`，不算这里）。 */
  queued: number
  sent: number
  retry: number
  deduped: number
}

/**
 * 三条出队投递器（Web Push / ntfy / UnifiedPush）共用的循环体：出队 → 插台账 → 去重 → `deliver` → 写回。
 *
 * 判据只有一份实现，受害者是"同一条规则抄三遍、少一个条件就漂移"：
 * - 去重键 `UNIQUE(user_id, task_id, remind_at, channel)` 由 `insertOutbox` 的 `ON CONFLICT DO NOTHING` 撞；
 *   撞上且台账已有 `sent_at` ⇒ 这一条已发过，**跳过**（`deduped`），绝不二次投递；
 * - 撞上但台账没 `sent_at`（上一轮失败）⇒ 补投，`attempts` 沿用台账里那一行；
 * - `deliver` 回 `'sent'` ⇒ `sent_at` 落台账（"发过了"的唯一记录点）；回 `'retry'` ⇒ `attempts+1`，
 *   到 `MAX_DELIVERY_ATTEMPTS` 之后 `findDueOutboxReminders` 不再取它。
 * - `deliver` 回 `'skip'` ⇒ 这一轮什么都不写（UnifiedPush "没端点不烧次数"那一档）。
 *
 * 停机：`loop.isStopped()` 为真时立刻返回，`round.stopped` 置真 —— 在途那一发回来后**不写台账**。
 */
export interface OutboxDeliver {
  /**
   * 对一条到期提醒、本通道的一次投递。返回 `'sent'` / `'retry'` / `'skip'`。
   * 实现里**不许**自己写 `push_outbox`（那是本函数的事），但可以写自己通道的订阅表（Web Push 的
   * `last_sent_at` / UP 的端点 error）。
   *
   * `sent` / `retry` 的**计数**由 `OutboxRoundOpts.counts` 决定每条记几次（缺省 1）——
   * UnifiedPush 一个用户可以有多个端点，"发了几个端点"才是它对外报的数；台账仍只记一行。
   */
  (row: DuePushReminder, outboxId: string, moment: number): Promise<'sent' | 'retry' | 'skip'>
}

export interface OutboxRoundOpts<R extends OutboxRoundBase & LoopSkip> {
  db: Db
  channel: 'push' | 'ntfy' | 'unifiedpush'
  lookbackMs: number
  now: number
  round: R
  loop: ReminderLoop<R>
  deliver: OutboxDeliver
  /** 一条被补投/新插进台账时的 `url`（通知点开落到哪个任务），三条通道同一口径。 */
  urlOf: (row: DuePushReminder) => string
  /** `deliver` 之外还要不要在这一条上继续（例如 Web Push 没订阅时烧一次 attempts 后跳过）。缺省继续。 */
  skipIf?: (row: DuePushReminder, outboxId: string) => boolean
  /**
   * 这一条分别给 `sent` / `retry` 加几（缺省各按 1 条计）。UnifiedPush 一个用户可有多个端点：
   * 一成一败时 `sent` +1、`retry` +1 —— 它对外报的数是"发了几个端点"，不是"几条提醒"。台账不受它影响。
   */
  counts?: (outcome: 'sent' | 'retry', row: DuePushReminder) => { sent: number; retry: number }
  retryError: string
}

export async function runOutboxRound<R extends OutboxRoundBase & LoopSkip>(o: OutboxRoundOpts<R>): Promise<R> {
  const due = findDueOutboxReminders(o.db, {
    channel: o.channel, now: o.now, minRemindAt: o.now - o.lookbackMs, maxAttempts: MAX_DELIVERY_ATTEMPTS,
  })
  o.round.candidates = due.length
  for (const row of due) {
    if (o.loop.isStopped()) {
      o.round.stopped = true
      return o.round
    }
    const inserted = insertOutbox(o.db, {
      user_id: row.user_id, reminder_id: row.reminder_id, task_id: row.task_id, remind_at: row.remind_at,
      channel: o.channel, title: row.title, url: o.urlOf(row), now: o.now,
    })
    if (!inserted.created && inserted.row.sent_at !== null) {
      o.round.deduped++
      continue
    }
    if (inserted.created) o.round.queued++
    const outboxId = inserted.row.id
    if (o.skipIf?.(row, outboxId) === true) continue
    const outcome = await o.deliver(row, outboxId, o.now)
    if (o.loop.isStopped()) {
      o.round.stopped = true
      return o.round
    }
    switch (outcome) {
      case 'sent': {
        markOutboxSent(o.db, outboxId, o.now)
        const c = o.counts?.('sent', row) ?? { sent: 1, retry: 0 }
        o.round.sent += c.sent
        o.round.retry += c.retry
        break
      }
      case 'retry': {
        bumpOutboxAttempt(o.db, outboxId, o.retryError)
        const c = o.counts?.('retry', row) ?? { sent: 0, retry: 1 }
        o.round.sent += c.sent
        o.round.retry += c.retry
        break
      }
      case 'skip':
        break
    }
  }
  return o.round
}
