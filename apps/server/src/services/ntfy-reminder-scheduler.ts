import type { ServerConfig } from '../config.js'
import type { Db } from '../repos/items.js'
import {
  EVERY_60S, createLoop, runOutboxRound, type OutboxRoundBase, type ReminderLoop,
} from './reminder-loop.js'

/**
 * ntfy 提醒发布器（2026-11-08，用户现场要求：默认 ntfy.sh + 全局 topic）。
 *
 * 为什么单独一条调度器、不塞进 Web Push 的 dispatcher：Web Push 的投递目标是 `push_subscriptions`
 * （每个浏览器一条），而 ntfy 是**一条共享频道**；两者的启用条件、失败语义、台账通道都不同。
 * 这里用同一张 `push_outbox`、但 `channel='ntfy'` 单独记账，两边互不干扰。
 *
 * 生命周期（停机 / 并发轮 / 坏时钟 / 定时器不 `unref`）与"出队 → 插台账 → 去重 → 写回"的循环体
 * 都住在 `reminder-loop.ts`（2026-12-19 第三轮深化），本文件只剩两件事：ntfy 的启用条件与一次 POST。
 *
 * 全局 topic 的隐私边界写在 `config.ts` 的 `NtfyConfig` 上：拿到 topic 的人能看到所有提醒标题，
 * 所以 topic 必须随机、只经登录后的 `/api/push/ntfy` 下发。
 */

/** 迟到多久之内还发：与 Web Push 同一档 10 分钟（更老的提醒是噪音）。 */
export const NTFY_LOOKBACK_MS = 10 * 60_000

export interface NtfyRound extends OutboxRoundBase {
  disabled: boolean
  stopped: boolean
  overlapped: boolean
}

const emptyRound = (): NtfyRound => ({
  candidates: 0, queued: 0, sent: 0, retry: 0, deduped: 0, disabled: false, stopped: false, overlapped: false,
})

export interface NtfySchedulerOpts {
  /** 投递口注入点；生产不传（走真 fetch）。用例传假口点数。 */
  send?: (row: DuePushReminderLike) => Promise<boolean>
  log?: { warn(msg: string): void; error(msg: string): void }
}

export interface NtfyReminderScheduler {
  stop(): void
  runOnce(now?: number): Promise<NtfyRound>
}

/** `send` 收到的行形状：与出队读法交回的 `DuePushReminder` 同构，这里只做结构类型、不跨层 import。 */
export interface DuePushReminderLike {
  reminder_id: string
  user_id: string
  task_id: string
  remind_at: number
  title: string
}

export function startNtfyReminderScheduler(
  db: Db, cfg: ServerConfig, intervalMs: number = EVERY_60S, opts: NtfySchedulerOpts = {},
): NtfyReminderScheduler {
  const log = opts.log ?? console
  const loop: ReminderLoop<NtfyRound> = createLoop<NtfyRound>({ label: 'ntfy 提醒', log, firstRunImmediately: true })

  /** 一条消息一次 POST；JSON 发布口在服务根，topic 放在 body 里（中文标题不进 header）。 */
  const sendViaNtfy = async (row: DuePushReminderLike): Promise<boolean> => {
    const n = cfg.ntfy
    if (n === null) return false
    try {
      const res = await fetch(n.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(n.token === null ? {} : { authorization: `Bearer ${n.token}` }),
        },
        body: JSON.stringify({
          topic: n.topic,
          title: 'Tupor 提醒',
          message: row.title,
          tags: ['alarm_clock'],
          priority: 3,
        }),
        signal: AbortSignal.timeout(10_000),
      })
      return res.ok
    } catch (e: unknown) {
      log.warn(`ntfy 发布失败（${e instanceof Error ? e.message : String(e)}），这条提醒下一轮补投`)
      return false
    }
  }

  const send = opts.send ?? sendViaNtfy

  const runOnce = async (at?: number): Promise<NtfyRound> => {
    const round = emptyRound()
    // 启用条件排在生命周期门之前：未配置时每一轮都安静地回 `disabled`，不占 `running`、不写日志。
    const now = at ?? Date.now()
    if (cfg.ntfy === null) {
      round.disabled = true
      return round
    }
    if (!loop.begin(now, round)) return round
    try {
      return await runOutboxRound({
        db, channel: 'ntfy', lookbackMs: NTFY_LOOKBACK_MS, now, round, loop,
        urlOf: (row) => `/task/${encodeURIComponent(row.task_id)}`,
        retryError: 'ntfy 发布未成功，稍后补投',
        deliver: async (row) => (await send(row) ? 'sent' : 'retry'),
      })
    } finally {
      loop.end()
    }
  }

  loop.arm(intervalMs, runOnce, (r) => {
    if (r.sent > 0 || r.retry > 0) console.log(`[ntfy] 投递一轮：发出 ${String(r.sent)}、待补 ${String(r.retry)}`)
  })
  return { runOnce, stop: () => loop.stop() }
}
