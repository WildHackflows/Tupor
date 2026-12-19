import { formatDueLabel } from '@tupor/core'
import type { ServerConfig } from '../config.js'
import { findDueEmailReminders, markEmailReminderDelivered, type Db, type DueEmailReminder } from '../repos/items.js'
import { loadMailTransport, loadSmtpTransport, type MailLog, type MailMessage, type MailTransport, type SmtpSettings } from './mail-transport.js'
import { getSmtpSettings } from '../repos/smtp.js'
import { decryptSmtpPassword } from './smtp-secret.js'
import { EVERY_60S, createLoop, type ReminderLoop } from './reminder-loop.js'

/**
 * 服务端邮件提醒扫描器（P2 Task 15 / spec R-P2-9）。
 *
 * 三条纪律（定时器不 `unref` / `intervalMs <= 0` 只给 runOnce / 坏时钟不出队）自 2026-12-19 起
 * 住在共享骨架 `reminder-loop.ts`（四条投递器共用一份）；本文件只剩邮件特有的部分：
 * 两档 SMTP 的回落、单用户单轮限额，以及**以 `reminders.delivered_at` 为权威台账**。
 *
 * 与推送投递器最关键的一条差别：**`reminders.delivered_at` 在这里是权威台账**。
 * 推送那一路的真值在 `push_outbox`（客户端会按 LWW 写 `delivered_at`，R-P3-5），
 * 而邮件是服务器自己发的，客户端没有第二个真相；"这条发过没有"只认这一列，
 * 于是**进程重启不重发**靠的就是"发送成功才写它"（`mail-reminder.test.ts` 第 2 组用例）。
 * 也正因为这一列是服务器台账，P3 那条"客户端不能改 push 行的 delivered_at"的闸门
 * 本期扩到 `channel='email'`（`repos/sync.ts` 的 `deliveredAtTampered`）。
 *
 * 按 `users.timezone` 换算"今天/这一刻"的算法**只从 `packages/core` 取**（`formatDueLabel`，
 * 它内部走 `startOfDayInTz`/`dayKeyInTz`）：服务器里写第二份时区逻辑的代价是"同一封提醒，
 * 信里写的日期与界面上写的日期不是同一天"（跨日界那一格有用例钉着）。
 *
 * 数据面说明：本文件**一行 SQL 都没有**。到期候选与台账写入都住在 `repos/items.ts`
 * （`findDueEmailReminders` / `markEmailReminderDelivered`），与 `trash-janitor` / `reminder-dispatcher`
 * 同一条纪律：跨用户读法只许被进程内定时器调用，归属与墓碑判据留在仓库层，不交给调用方补。
 */

/** 缺省频率：每 60 秒一趟（与推送投递器同一档）。 */

/** 一轮的候选行形状由仓库层给（`DueEmailReminder`）；本文件不再定义第二份。 */

/**
 * 一轮的结果。全部是真实条数（R30-6 同一条纪律：不许有"打算做多少"那种数字）。
 * `failed` 那一格故意不存在：transport 抛错时 `runOnce` 是**拒绝**的（异常不吞），
 * 所以"本轮失败了几封"这个问题压根走不到返回语句 —— 库里的 `delivered_at IS NULL` 就是答案。
 */
export interface MailRound {
  /** 本轮查出来的到期候选条数（含被单用户上限挡下的）。 */
  candidates: number
  /** 真的发出去并写下 `delivered_at` 的封数。 */
  sent: number
  /** 被单用户单轮上限 M 挡下、留到下一轮的条数（**不是丢弃**）。 */
  deferred: number
  /** 邮件通道没启用（smtp 没配 / 没装 nodemailer / 停机之后），本轮什么都不做。 */
  disabled: boolean
  /** 到期候选里没有可用 SMTP（用户没配、全局也没配）：留在库里等配置好再发。 */
  noSmtp: number
  /** 停机之后被调用：一封都不发、也不写台账。 */
  stopped: boolean
  /** 上一轮还没跑完、这一轮直接跳过。 */
  overlapped: boolean
}

const emptyRound = (): MailRound => ({
  candidates: 0, sent: 0, deferred: 0, disabled: false, noSmtp: 0, stopped: false, overlapped: false,
})

export interface MailSchedulerOpts {
  /**
   * 投递口注入点。**生产不传**（走 `loadMailTransport(cfg)` 动态加载可选的 nodemailer）；
   * 用例传假口来点数，`null` 用来稳定复现"通道停摆"那一支。
   */
  transport?: MailTransport | null
  /** 解析投递口的接缝（缺省 = `loadMailTransport(cfg, log)`）。用例可在这里复现缺依赖。 */
  loadTransport?: (log: MailLog) => Promise<MailTransport | null>
  log?: MailLog
}

export interface MailReminderScheduler {
  /** 幂等：SIGINT 与 SIGTERM 同时到的时候停机路径可能被敲两次。 */
  stop(): void
  /** 跑一轮扫描与投递。`now` 是给用例的接缝（H13 同一条纪律），缺省 `Date.now()`。 */
  runOnce(now?: number): Promise<MailRound>
}

export function startMailReminderScheduler(
  db: Db, cfg: ServerConfig, intervalMs: number = EVERY_60S, opts: MailSchedulerOpts = {},
): MailReminderScheduler {
  const log: MailLog = opts.log ?? console
  /** 生命周期（停机 / 并发轮 / 坏时钟 / 定时器不 `unref`）住在共享骨架里；`stopped` 的语义与推送投递器同一条。 */
  const loop: ReminderLoop<MailRound> = createLoop<MailRound>({ label: '邮件提醒', log })

  /** 邮件通道停摆（配置缺失 / 缺 nodemailer）：之后每一轮安静地回 `disabled`，不空转、不抛。 */
  let channelDisabled = false
  /** 投递口只解析一次（动态 import 不该每分钟重试一次，也不该在缺依赖时每分钟喊一遍）。 */
  let transportResolved = false
  let transport: MailTransport | null = null

  /** 信的内容。`formatDueLabel` 是 core 里那一份（跨日界/夏令时/半小时时区都算它），本文件不算第二遍。
   *  它返回 `{ text, tone }`（界面要 tone 上色），信里只取 `text`。 */
  const buildMessage = (row: DueEmailReminder, moment: number, from: string): MailMessage => {
    const label = formatDueLabel(row.remind_at, false, moment, row.timezone).text
    return {
      to: row.email,
      // `from` 由 mail-transport 的适配层统一填（配置里那一枚），调度器只管内容与收件人。
      from,
      subject: `[Tupor] 提醒：${row.title}`,
      text: [
        `任务：${row.title}`,
        `提醒时间：${label}（时区 ${row.timezone}）`,
        `提醒编号：${row.reminder_id}`,
        '',
        '这条提醒来自 Tupor 的邮件通道。',
      ].join('\n'),
    }
  }

  const resolveTransport = async (): Promise<MailTransport | null> => {
    if (transportResolved) return transport
    transportResolved = true
    if (opts.transport !== undefined) {
      transport = opts.transport
    } else if (cfg.smtp !== null) {
      const loader = opts.loadTransport ?? ((l: MailLog): Promise<MailTransport | null> => loadMailTransport(cfg, l))
      transport = await loader(log)
    } else {
      // 没有全局 SMTP 不等于通道关闭：用户可能各自配了 SMTP。这里不置 `channelDisabled`，
      // 逐行解析用户设置；只有注入的 transport 显式为 null / 全局配置解析失败才停摆。
      transport = null
    }
    if (transport === null && (opts.transport === null || cfg.smtp !== null)) {
      channelDisabled = true
      // 只收定时器、不置停机标志：停摆之后每一轮仍要能回 `disabled`（而不是 `stopped`）。
      loop.disarm()
    }
    return transport
  }

  /**
   * 用户自定义 SMTP 的传输缓存：同一用户 + 同一 updated_at 只建一次。
   *
   * **只增不减的泄漏**：用户改了 SMTP 设置后，`updated_at` 变了，新 key 被加入 Map，
   * 但旧 key 的条目（含一个已建立的 nodemailer transport，可能持有连接池）永远留着。
   * 长期跑下来，每个改过 SMTP 的用户都多留一份 transport。修法：写入新 key 之前，
   * 把该用户所有旧 key 的条目删掉。
   */
  const userTransports = new Map<string, MailTransport | null>()
  const transportForUser = async (userId: string): Promise<{ transport: MailTransport | null; from: string }> => {
    const row = getSmtpSettings(db, userId)
    if (row === null) return { transport: null, from: '' }
    const key = `${userId}:${String(row.updated_at)}`
    if (!userTransports.has(key)) {
      // 写入新 key 之前，清掉该用户所有旧 key 的条目，避免 transport 泄漏。
      const prefix = `${userId}:`
      for (const oldKey of [...userTransports.keys()]) {
        if (oldKey.startsWith(prefix) && oldKey !== key) userTransports.delete(oldKey)
      }
      const settings: SmtpSettings = {
        host: row.host,
        port: row.port,
        secure: row.secure === 1,
        user: row.username,
        pass: row.password_enc === null ? null : decryptSmtpPassword(row.password_enc, cfg.jwtSecret),
        from: row.from_addr,
      }
      userTransports.set(key, await loadSmtpTransport(settings, log))
    }
    return { transport: userTransports.get(key) ?? null, from: row.from_addr }
  }

  const runOnce = async (at?: number): Promise<MailRound> => {
    const round = emptyRound()
    const moment = at ?? Date.now()
    // 启用条件排在生命周期门之前：通道停摆时每一轮安静地回 `disabled`，不占 `running`、不打并发日志。
    if (channelDisabled) {
      round.disabled = true
      return round
    }
    if (!loop.begin(moment, round)) return round
    try {
      const active = await resolveTransport()
      if (loop.isStopped()) {
        round.stopped = true
        return round
      }
      if (active === null && channelDisabled) {
        round.disabled = true
        return round
      }

      const due = findDueEmailReminders(db, moment)
      round.candidates = due.length
      if (due.length === 0) return round

      // 单用户单轮上限 M：按 `(user_id, remind_at, id)` 的顺序取每个用户最早的那几封，
      // 其余留在库里（`delivered_at` 仍为 NULL）下一轮继续。M 来自 config 且由这一行消费，
      // 否则 `config:every-field-has-a-reader-outside-config` 会把零读者键当场抓出来。
      const perUser = new Map<string, number>()
      const selected: DueEmailReminder[] = []
      for (const row of due) {
        const used = perUser.get(row.user_id) ?? 0
        if (used >= cfg.mailMaxPerUserRound) {
          round.deferred++
          continue
        }
        perUser.set(row.user_id, used + 1)
        selected.push(row)
      }

      for (const row of selected) {
        if (loop.isStopped()) {
          // 停机：剩下的不发了（下一轮/下次启动再来），台账也不写。
          round.stopped = true
          return round
        }
        // 用户自定义 SMTP 优先；没有就回落到全局（老部署），两者都没有则留库等配置。
        let sender = active
        let from = cfg.smtp?.from ?? ''
        if (opts.transport === undefined) {
          const own = await transportForUser(row.user_id)
          if (own.transport !== null) {
            sender = own.transport
            from = own.from
          }
        }
        if (sender === null) {
          round.noSmtp++
          continue
        }
        // **不 try/catch**：transport 的异常必须原样冒给调用方（"不吞"），
        // 而 `delivered_at` 只在下一行之后才写 —— 失败的那条下一轮会自动重来。
        await sender.send(buildMessage(row, moment, from))
        if (loop.isStopped()) {
          round.stopped = true
          return round
        }
        if (markEmailReminderDelivered(db, row.reminder_id, row.user_id, moment)) round.sent++
        else round.deferred++
      }
      return round
    } finally {
      loop.end()
    }
  }

  loop.arm(intervalMs, runOnce, (r) => {
    if (r.sent > 0 || r.deferred > 0) {
      console.log(`[mail] 邮件提醒投递一轮：发出 ${String(r.sent)}、延后 ${String(r.deferred)}（单用户单轮上限）`)
    }
  })
  return { runOnce, stop: () => loop.stop() }
}
