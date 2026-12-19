import type { ServerConfig } from '../config.js'
import type { Db } from '../repos/items.js'
import {
  listUnifiedPushTargets, markUnifiedPushError, markUnifiedPushSent,
} from '../repos/push.js'
import {
  EVERY_60S, createLoop, runOutboxRound, type OutboxDeliver, type OutboxRoundBase, type ReminderLoop,
} from './reminder-loop.js'

/**
 * UnifiedPush 提醒投递器（2026-11-08，FluffyChat 同款：ntfy 作为 distributor）。
 *
 * 与 ntfy 全局 topic 那条的区别就是**隔离**：端点按 `user_id` 存，发送时只列这个用户的端点；
 * 一个 endpoint 只属于一个账号，服务器不会把别人的提醒发到你的设备上。
 *
 * 生命周期与"出队 → 插台账 → 去重 → 写回"的循环体住在 `reminder-loop.ts`（2026-12-19 第三轮深化）；
 * 本文件只剩端点选择与一次 POST。它比 ntfy 多一条语义：**没端点不烧重试次数**（`deliver` 回 `'skip'`）——
 * 用户可能过几分钟才装 ntfy / 完成自动绑定，记满 5 次会让这条提醒永远不再被取出。
 */

/** 迟到多久之内还发：与 Web Push / ntfy 同一档 10 分钟。 */
export const UP_LOOKBACK_MS = 10 * 60_000

export interface UnifiedPushRound extends OutboxRoundBase {
  noEndpoint: number
  stopped: boolean
  overlapped: boolean
}

const emptyRound = (): UnifiedPushRound => ({
  candidates: 0, queued: 0, sent: 0, retry: 0, deduped: 0, noEndpoint: 0, stopped: false, overlapped: false,
})

export interface UnifiedPushSchedulerOpts {
  send?: (endpoint: string, row: { task_id: string; title: string }) => Promise<boolean>
  log?: { warn(msg: string): void; error(msg: string): void }
}

export interface UnifiedPushScheduler {
  stop(): void
  runOnce(now?: number): Promise<UnifiedPushRound>
}

export function startUnifiedPushReminderScheduler(
  db: Db, _cfg: ServerConfig, intervalMs: number = EVERY_60S, opts: UnifiedPushSchedulerOpts = {},
): UnifiedPushScheduler {
  const log = opts.log ?? console
  const loop: ReminderLoop<UnifiedPushRound> = createLoop<UnifiedPushRound>({ label: 'UnifiedPush 提醒', log, firstRunImmediately: true })

  const sendDefault = async (endpoint: string, row: { task_id: string; title: string }): Promise<boolean> => {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Tupor 提醒',
          body: row.title,
          url: `/task/${encodeURIComponent(row.task_id)}`,
        }),
        signal: AbortSignal.timeout(10_000),
      })
      return res.ok
    } catch (e: unknown) {
      log.warn(`UnifiedPush 投递失败（${e instanceof Error ? e.message : String(e)}），这条提醒下一轮补投`)
      return false
    }
  }
  const send = opts.send ?? sendDefault

  /** 上一条投递里成功/失败的**端点数**：`counts` 读它决定 `sent`/`retry` 各加几（台账仍只记一行）。 */
  let lastOk = 0
  let lastFail = 0

  const deliver: OutboxDeliver = async (row, _outboxId, moment) => {
    const targets = listUnifiedPushTargets(db, row.user_id)
    if (targets.length === 0) return 'skip'
    let any = false
    let okCount = 0
    let failCount = 0
    for (const t of targets) {
      const ok = await send(t.endpoint, row)
      if (ok) {
        any = true
        okCount++
        markUnifiedPushSent(db, t.id, moment)
      } else {
        failCount++
        markUnifiedPushError(db, t.id, 'UnifiedPush 投递未成功')
      }
    }
    lastOk = okCount
    lastFail = failCount
    return any ? 'sent' : 'retry'
  }

  const runOnce = async (at?: number): Promise<UnifiedPushRound> => {
    const round = emptyRound()
    const now = at ?? Date.now()
    if (!loop.begin(now, round)) return round
    try {
      return await runOutboxRound({
        db, channel: 'unifiedpush', lookbackMs: UP_LOOKBACK_MS, now, round, loop,
        urlOf: (row) => `/task/${encodeURIComponent(row.task_id)}`,
        retryError: 'UnifiedPush 全部端点都未成功',
        deliver,
        // 一条提醒按端点计数（"发了几个端点"才是 UP 对外报的数），而不是按提醒数：sent 只计成功、retry 只计失败。
        counts: () => ({ sent: lastOk, retry: lastFail }),
        // 没端点：`deliver` 本来就回 'skip'，这里只负责把它记进 `noEndpoint`（对外报数用）。
        skipIf: (row) => {
          if (listUnifiedPushTargets(db, row.user_id).length === 0) {
            round.noEndpoint++
            return true
          }
          return false
        },
      })
    } finally {
      loop.end()
    }
  }

  loop.arm(intervalMs, runOnce, (r) => {
    if (r.sent > 0 || r.retry > 0) console.log(`[unifiedpush] 投递一轮：发出 ${String(r.sent)}、待补 ${String(r.retry)}`)
  })
  return { runOnce, stop: () => loop.stop() }
}
