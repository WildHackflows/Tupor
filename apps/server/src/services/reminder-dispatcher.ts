import type { ServerConfig } from '../config.js'
import { buildPushPayload, enabledChannels, type PushChannel } from '../push/channels.js'
import {
  deleteSubscriptionByEndpoint, listSubscriptions, markSubscriptionError, markSubscriptionSent,
} from '../repos/push.js'
// 出队那一条读的是业务表（`reminders` 联 `tasks`），按 `ownership.test.ts` 的结构守卫住在
// `repos/items.ts`；其余读的都是服务器专有表，住在 `repos/push.ts`。分层的这条线由那条守卫钉着。
import { findDueOutboxReminders } from '../repos/items.js'
import type { Db } from '../repos/items.js'
import { MAX_DELIVERY_ATTEMPTS, bumpOutboxAttempt, markOutboxSent } from '../repos/push.js'
import {
  EVERY_60S, createLoop, runOutboxRound, type OutboxDeliver, type OutboxRoundBase, type ReminderLoop,
} from './reminder-loop.js'
export { isUsableNow } from './reminder-loop.js'

/**
 * 到期提醒的推送投递器（P3 批2 / spec §7.3、R-P3-5、R-P3-6）。
 *
 * 生命周期（定时器不 `unref` / `intervalMs <= 0` 只给 runOnce / 坏时钟不出队）与"出队 → 插台账 →
 * 去重 → 写回"的循环体自 2026-12-19 起住在 `services/reminder-loop.ts`，四条投递器共用一份；
 * 本文件只剩 Web Push 特有的两件事：**通道 × 订阅的笛卡尔积投递**与**没订阅烧一次 attempts**。
 * 定时器不 `unref` 的理由（`tools/smoke-entry.mjs` 那句"优雅关闭之后进程应当自然退出 0"）写在那一头。
 *
 * 周期是**模块常量 + 参数注入**，不是第 18 枚环境变量：`tools/validate-env-surface.mjs` 要求每枚
 * `ServerConfig` 字段都有一个 `config.ts` 之外的读者，而豁免名单只有 `dataDir`/`accessTtl`
 * （R-P3-A2 记过这一格；做成 `config.pushIntervalMs ?? 60_000` 还会让"`??` 的缺省"与"config 的缺省"
 * 变成两套真相）。
 *
 * **投递的真值在 `push_outbox`，不在 `reminders.delivered_at`**（R-P3-5）：那一列由客户端写、
 * 按 LWW 竞争，手机离线时本地还是 `NULL`，同步上来会把已经发过的推送复活成"没发过"。
 * 所以"这条发过没有"只认台账的 `sent_at`，而台账的去重键 `UNIQUE(user_id, task_id, remind_at, channel)`
 * 是重复推送的唯一防线（用例在 `push-outbox.test.ts`，索引在迁移 004）。
 *
 * 本文件一行 SQL 都没有：数据面全部在 `repos/push.ts`（与 `trash-janitor` 同一条分层纪律）。
 */

/**
 * 迟到多久之内还发（spec §7.3 第 1 步的窗口下界）。
 * 超过这一格的老提醒**不发**：这一刻用户早就在应用里看过它了，迟到两小时的"买牛奶"是噪音
 * 而不是提醒。这一格现在有用例钉着（`push-dispatcher.test.ts`），此前它是全仓零覆盖的一格。
 */
export const DISPATCH_LOOKBACK_MS = 10 * 60_000

/** 一轮的结果。全部是真实条数，不许有"打算做多少"那种数字（R30-6 同一条纪律）。 */
export interface DispatchRound extends OutboxRoundBase {
  /** 订阅被推送服务判死（404/410）的次数 —— 每一次都删掉一条订阅。 */
  gone: number
  /** 通道显式跳过的次数（`vendor-kit` 的 no-op）：**绝不算投递成功**，台账里不写 `sent_at`。 */
  skipped: number
  /** 因为一个通道都没启用而本轮整体不发时的候选条数（spec §7.5"不许假装能推"）。 */
  noChannel: number
  /** 上一轮还在跑、这一轮直接跳过（并发轮次会把同一条提醒发两遍）。 */
  overlapped: boolean
  /** 停机之后这一轮没有继续（在途那一发回来也不写台账）。 */
  stopped: boolean
}

const emptyRound = (): DispatchRound => ({
  candidates: 0, queued: 0, deduped: 0, sent: 0, gone: 0, retry: 0, skipped: 0, noChannel: 0, overlapped: false, stopped: false,
})

export interface DispatcherLog {
  warn(msg: string): void
  error(msg: string): void
}

export interface DispatcherOpts {
  /**
   * 通道注入点。**生产不传**（走 `enabledChannels(cfg)`，于是 `vendor-kit.isEnabled()` 恒假这一格
   * 由 `push-channels.test.ts` 守着）；用例传一个假通道进来，才能点数"发了几发、第几发回 gone"。
   */
  channels?: PushChannel[]
  log?: DispatcherLog
}

export interface ReminderDispatcher {
  /** 幂等：SIGINT 与 SIGTERM 同时到时停机路径可能被敲两次。 */
  stop(): void
  /** 跑一轮投递。`now` 是给用例的接缝（H13 同一条纪律），缺省 `Date.now()`。 */
  runOnce(now?: number): Promise<DispatchRound>
}

export function startReminderDispatcher(
  db: Db, cfg: ServerConfig, intervalMs: number = EVERY_60S, opts: DispatcherOpts = {},
): ReminderDispatcher {
  const log: DispatcherLog = opts.log ?? console
  const loop: ReminderLoop<DispatchRound> = createLoop<DispatchRound>({ label: '推送', log })

  /** 一个通道都没启用时逐轮说一句（spec §7.5：缺 VAPID 就整套 Web Push 不启用，且不许假装能推）。
   *  只在**真的有到期提醒**时开口 —— 每分钟无条件打一行会把日志里真正的话淹掉。 */
  const channelListOf = (): PushChannel[] => opts.channels ?? enabledChannels(cfg)

  const runOnce = async (at?: number): Promise<DispatchRound> => {
    const round = emptyRound()
    const now = at ?? Date.now()
    if (!loop.begin(now, round)) return round

    /**
     * 一发投递的处置：台账由 `runOutboxRound` 统一写，这里只管**订阅表**上各自该做的事与计数。
     *
     * 时间戳一律用**本轮那一个时刻**（`runOnce(now)` 的接缝，H13 同一条纪律），不用 `Date.now()`：
     * 一轮里取两次时刻，台账的 `created_at` 与 `sent_at` 就会来自两个基准，而"这条提醒什么时候发的"
     * 正是拿这两个数对照着看的（现场查重复推送时，差一个时钟源就查不出方向）。
     * 用例也因此能拧这一个旋钮，不必等真时钟走到 2023 年。
     */
    const deliver: OutboxDeliver = async (row, outboxId, moment) => {
      const targets = listSubscriptions(db, row.user_id)
      if (targets.length === 0) {
        // 没订阅 = 这一条无处可发。仍然 `attempts+1`：否则它会每轮被取出、每轮什么都不做，
        // 到第 5 次才放弃这一句承诺就成了空话（上限的意义是"不无限占着队列"）。
        // 文案要点名"没有订阅"，不走 `runOutboxRound` 的通用 `retryError`。
        bumpOutboxAttempt(db, outboxId, '该账号没有可用的推送订阅')
        return 'skip'
      }
      const channels = channelListOf()
      let sent = 0
      let gone = 0
      let skipped = 0
      for (const ch of channels) {
        for (const t of targets) {
          const payload = buildPushPayload({ task_id: row.task_id, title: row.title, remind_at: row.remind_at })
          const outcome = await ch.send(t, payload)
          if (loop.isStopped()) return 'skip'
          if (outcome === 'sent') {
            sent++
            // **按发记账**（与 ntfy / UP 按条记账不同）：每一发成功都写 `sent_at`，台账以最先成功的那一发为准。
            markOutboxSent(db, outboxId, moment)
            markSubscriptionSent(db, t.id, moment)
          } else if (outcome === 'gone') {
            gone++
            // 死订阅必须删掉：继续往一个 410 的地址打是拿别人的推送服务当靶子（spec §7.2）。
            deleteSubscriptionByEndpoint(db, row.user_id, t.endpoint)
            // gone 仍占一次 attempts（换新地址是端上的事，服务器不无限等）。
            bumpOutboxAttempt(db, outboxId, '订阅已失效（推送服务回 404/410），已删除该订阅')
          } else if (outcome === 'retry') {
            // 按发记账：每一发失败都 `attempts+1`，到上限后 `findDueOutboxReminders` 不再取它。
            bumpOutboxAttempt(db, outboxId, '本次投递未成功，稍后补投')
            markSubscriptionError(db, t.id, '本次投递未成功，稍后补投')
            round.retry++
          } else {
            skipped++
            // 显式 no-op：**什么都不写**。写 `sent_at` 就是在权威台账里留一条谎（R-P3-5）。
          }
        }
      }
      round.sent += sent
      round.gone += gone
      round.skipped += skipped
      // 台账已由上面按发写完；回 'skip' 让共享循环体不再碰 `push_outbox`。
      return 'skip'
    }

    try {
      // "没有可用通道"排在出队之前：它不写台账，只报数、只说一句（spec §7.5）。
      if (channelListOf().length === 0) {
        const n = findDueOutboxReminders(db, {
          channel: 'push', now, minRemindAt: now - DISPATCH_LOOKBACK_MS, maxAttempts: MAX_DELIVERY_ATTEMPTS,
        }).length
        round.noChannel = n
        if (n > 0) log.warn(`推送未启用（没有可用通道，通常是 VAPID 三枚键没配齐）：本轮 ${String(n)} 条到期提醒一条都没发，台账不留记录`)
        return round
      }
      return await runOutboxRound({
        db, channel: 'push', lookbackMs: DISPATCH_LOOKBACK_MS, now, round, loop,
        urlOf: (row) => `/task/${encodeURIComponent(row.task_id)}`,
        retryError: '本次投递未成功，稍后补投',
        deliver,
        // Web Push 的 sent/gone 是**投递次数**（通道 × 订阅），`deliver` 已经把它们加进 `round` 了，
        // 这里回 0 不让共享循环体再按"一条提醒"加一次。
        counts: () => ({ sent: 0, retry: 0 }),
      })
    } finally {
      loop.end()
    }
  }

  loop.arm(intervalMs, runOnce, (r) => {
    if (r.sent > 0 || r.gone > 0 || r.retry > 0 || r.noChannel > 0) {
      console.log(`[push] 投递一轮：发出 ${String(r.sent)}、失效 ${String(r.gone)}、待补 ${String(r.retry)}、无通道 ${String(r.noChannel)}`)
    }
  })
  return { runOnce, stop: () => loop.stop() }
}
