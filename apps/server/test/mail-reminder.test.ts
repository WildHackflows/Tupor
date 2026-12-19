import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { Database } from 'better-sqlite3'
import { openDb } from '../src/db/connection.js'
import { loadConfig, type ServerConfig } from '../src/config.js'
import { applyPush } from '../src/repos/sync.js'
import { NODEMAILER_MISSING_NOTICE, loadMailTransport, type MailLog, type MailMessage, type MailTransport } from '../src/services/mail-transport.js'
import { startMailReminderScheduler, type MailReminderScheduler } from '../src/services/mail-reminder-scheduler.js'

/**
 * 服务端邮件提醒扫描器（P2 Task 15 / spec R-P2-9）。
 *
 * 与 `push-dispatcher.test.ts` 同一条纪律：**不 mock 数据库** —— 真实临时 SQLite 文件库 + 真迁移，
 * 只有"投递口"是注入的假 transport（`mail-transport.ts` 那个窄接口就是为这一格存在的：
 * 真 SMTP 凭证本机没有、`nodemailer` 至今不是依赖，见 spec §10 第 5 格）。
 *
 * 本文件逐条点名的不变量与受害者：
 *
 * 1. 「只发到点 + 未投递 + `channel='email'` 的行」—— 受害者：给 future 提醒先发一封、
 *    把 push/local 的提醒也发一遍、把墓碑行发出去。
 * 2. 「发送成功才写 `delivered_at`，重启不重发」—— 受害者：SMTP 成功之后不记台账，
 *    每 60 秒把同一封邮件再发一次（重启进程也一样，因为真值只在库里）。
 * 3. 「transport 抛错不写 `delivered_at`、不吞异常、修好之后补发」—— 受害者：把失败当成功写台账
 *    （用户永远收不到），或者吞掉异常让运维在日志里找不到原因。
 * 4. 「按 `users.timezone` 换算『今天/这一刻』」—— 受害者：UTC 服务器的机器时区拿到信里，
 *    跨日界那一小时里的两个用户看到同一个日期词。算法**只许**从 `packages/core` 的
 *    `formatDueLabel`/`startOfDayInTz` 那一家取，本文件不写第二份（跨日界用例钉着这一点）。
 * 5. 「单用户单轮最多 M 封」—— 受害者：一个用户的坏数据（或补录）把 SMTP 打满、
 *    别的用户一封都发不出去；M 必须来自 config（`config:every-field-has-a-reader` 会抓零读者键）。
 * 6. 「缺 `nodemailer` 时打一句中文并让通道停摆」—— 受害者：`ERR_MODULE_NOT_FOUND` 把进程带走，
 *    或者相反：静默当作没配置、运维以为邮件在发。
 * 7. 「定时器故意不 `unref()` + `stop()` 之后不再写」—— 受害者：忘写 `stop()` 进程退不出去
 *    （`tools/smoke-entry.mjs` 会红），以及关库之后还有一条在途写入。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

let dir: string | null = null
let db: Database | null = null
let scheduler: MailReminderScheduler | null = null

/** 真临时文件库（与 `push-dispatcher.test.ts` 同一口径），每条用例一份，跑完删。 */
function freshDb(): Database {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tupor-mail-'))
  db = openDb(path.join(dir, 'm.sqlite'))
  return db
}
const need = (): Database => {
  expect(db, '前置：必须先 freshDb()').not.toBeNull()
  return db as Database
}

afterEach(() => {
  scheduler?.stop()
  scheduler = null
  db?.close()
  db = null
  if (dir !== null) { fs.rmSync(dir, { recursive: true, force: true }); dir = null }
})

/** 一份"邮件通道配好了"的 env；真发信不在这里发生（transport 是注入的假口）。 */
const SMTP_ENV = {
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: '2525',
  SMTP_FROM: 'tupor@example.test',
} as const

const cfg = (over: Record<string, string> = {}): ServerConfig => loadConfig({
  NODE_ENV: 'test', JWT_SECRET: 'z'.repeat(48), SSO_CLIENT_ID: 'c', SSO_CLIENT_SECRET: 's',
  ...SMTP_ENV, ...over,
})

/** 一轮里的一格时间基准（远离真实时钟，用例不依赖"今天是几号"）。 */
const NOW = 1_700_000_000_000

const at = (offsetMs: number): number => NOW + offsetMs

/* ------------------------------------------------------------------ *
 * 夹具（真 SQLite，不 mock）
 * ------------------------------------------------------------------ */

interface SeedUser {
  email?: string | null
  timezone?: string
}

function seedUser(id: string, opts: SeedUser = {}): void {
  const email = opts.email === undefined ? `${id}@example.test` : opts.email
  db = need()
  db.prepare(
    `INSERT INTO users (id, username, email, role, timezone, created_at) VALUES (?, ?, ?, 'user', ?, 1)`,
  ).run(id, id, email, opts.timezone ?? 'UTC')
}

function seedTask(id: string, userId: string, title: string): void {
  need().prepare(
    `INSERT INTO tasks (id, user_id, list_id, parent_id, title, note, due_at, all_day, priority, done_at,
                        sort_order, repeat_rule, repeat_from, rev, client_updated_at, updated_at,
                        deleted_at, effective_updated_at)
     VALUES (?, ?, 'list-1', NULL, ?, '', NULL, 1, 0, NULL, 1, NULL, NULL, 1, 1, 1, NULL, 1)`,
  ).run(id, userId, title)
}

interface SeedReminder {
  channel?: 'local' | 'email' | 'push'
  deliveredAt?: number | null
  deletedAt?: number | null
}

function seedReminder(id: string, userId: string, taskId: string, remindAt: number, opts: SeedReminder = {}): void {
  need().prepare(
    `INSERT INTO reminders (id, user_id, task_id, remind_at, delivered_at, channel,
                            rev, client_updated_at, updated_at, deleted_at, effective_updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, ?, 1)`,
  ).run(id, userId, taskId, remindAt, opts.deliveredAt ?? null, opts.channel ?? 'email', opts.deletedAt ?? null)
}

function deliveredAtOf(id: string): number | null {
  const row = need().prepare<[string], { delivered_at: number | null }>(
    'SELECT delivered_at FROM reminders WHERE id = ?',
  ).get(id)
  expect(row, `前置：reminders 里应该有 ${id}`).toBeDefined()
  return row?.delivered_at ?? null
}

interface FakeTransport {
  transport: MailTransport
  messages: MailMessage[]
}

/** 记录每一封的假投递口；`failWith` 非空时每次 `send` 都抛。 */
function fakeTransport(failWith?: Error): FakeTransport {
  const messages: MailMessage[] = []
  return {
    messages,
    transport: {
      send: async (message: MailMessage): Promise<void> => {
        if (failWith !== undefined) throw failWith
        messages.push(message)
      },
    },
  }
}

const start = (over: Record<string, string>, transport: MailTransport | null, intervalMs = 0): MailReminderScheduler => {
  scheduler = startMailReminderScheduler(need(), cfg(over), intervalMs, { transport })
  return scheduler
}

/* ------------------------------------------------------------------ *
 * ① 出队判据
 * ------------------------------------------------------------------ */

describe('mail-reminder：出队判据（真 SQLite）', () => {
  it('只发「到点 + delivered_at IS NULL + channel=email」的行：未到点 / 已投递 / push / local / 墓碑一条都不发', async () => {
    freshDb()
    seedUser('u1')
    seedTask('t-due', 'u1', '买牛奶')
    seedTask('t-future', 'u1', '还没到')
    seedTask('t-delivered', 'u1', '已经发过')
    seedTask('t-push', 'u1', '推送行')
    seedTask('t-local', 'u1', '本地行')
    seedTask('t-tomb', 'u1', '墓碑行')
    seedReminder('r-due', 'u1', 't-due', at(-60_000))
    seedReminder('r-future', 'u1', 't-future', at(60_000))
    seedReminder('r-delivered', 'u1', 't-delivered', at(-60_000), { deliveredAt: at(-50_000) })
    seedReminder('r-push', 'u1', 't-push', at(-60_000), { channel: 'push' })
    seedReminder('r-local', 'u1', 't-local', at(-60_000), { channel: 'local' })
    seedReminder('r-tomb', 'u1', 't-tomb', at(-60_000), { deletedAt: at(-70_000) })

    const f = fakeTransport()
    const round = await start({}, f.transport).runOnce(NOW)

    expect(f.messages.map((m) => m.subject), '只有那一封到点的 email 行该出队').toEqual(['[Tupor] 提醒：买牛奶'])
    expect(f.messages[0]?.to).toBe('u1@example.test')
    expect(f.messages[0]?.from).toBe('tupor@example.test')
    expect(f.messages[0]?.text, '信里必须有任务标题（假 SMTP 冒烟的判据同一条）').toContain('买牛奶')
    expect(round.sent).toBe(1)
    expect(deliveredAtOf('r-due'), '成功才写 delivered_at，且写的是本轮的时刻接缝（不是 Date.now）').toBe(NOW)
    expect(deliveredAtOf('r-future'), '没到点的不许被写').toBeNull()
    expect(deliveredAtOf('r-delivered'), '已经投递过的不许改它的旧台账').toBe(at(-50_000))
    expect(deliveredAtOf('r-push'), 'push 行的投递真值在 push_outbox，不许在 email 扫描器里写').toBeNull()
    expect(deliveredAtOf('r-local'), 'local 是端上自己的事，服务器不许写它').toBeNull()
    expect(deliveredAtOf('r-tomb'), '墓碑行不许发、更不许写').toBeNull()
  })

  it('任务已完成就不再发：勾掉的那条到点不许再收到邮件（2026-12-16 补的真缺陷）', async () => {
    // 这一格补的是三个投递器之间一处**行为分叉**：push / ntfy / UnifiedPush 三条扫描器都有
    // `t.done_at IS NULL`，邮件这条此前**漏了**。现场很具体：勾掉一条任务，到点仍然收到一封邮件，
    // 而且它会写 `delivered_at` —— 用户看到的是"同一个提醒开关在不同通道上行为不同"。
    freshDb()
    seedUser('u1')
    seedTask('t-done', 'u1', '已经做完的事')
    seedTask('t-open', 'u1', '还没做的事')
    // 只把第一条标成已完成：阳性对照（第二条必须照发）是这一格能不能打死"整条查询被写坏"的关键。
    need().prepare(`UPDATE tasks SET done_at = ? WHERE id = 't-done'`).run(at(-30_000))
    seedReminder('r-done', 'u1', 't-done', at(-60_000))
    seedReminder('r-open', 'u1', 't-open', at(-60_000))

    const f = fakeTransport()
    const round = await start({}, f.transport).runOnce(NOW)

    expect(f.messages.map((m) => m.subject), '已完成的那条不该发，未完成的那条必须照发').toEqual(['[Tupor] 提醒：还没做的事'])
    expect(round.sent).toBe(1)
    expect(deliveredAtOf('r-done'), '没发出去就不许记成已投递（记了它这辈子都不会再发，而用户其实只是完成了任务）').toBeNull()
    expect(deliveredAtOf('r-open')).toBe(NOW)
  })

  it('任务后来恢复成未完成：到点那一轮仍然发得出去（done_at 只是"此刻不发"，不是永久封条）', async () => {
    // 这一条守的是上一条的边界：`done_at` 的判断必须是**每轮现读**，不能在某处被缓存成
    // "这条提醒已经处理过"。勾错再取消勾选是很常见的一次误操作，而提醒不该因此丢掉。
    freshDb()
    seedUser('u1')
    seedTask('t1', 'u1', '手滑勾掉又取消')
    need().prepare(`UPDATE tasks SET done_at = ? WHERE id = 't1'`).run(at(-30_000))
    seedReminder('r1', 'u1', 't1', at(-60_000))

    const f = fakeTransport()
    const s = start({}, f.transport)
    expect((await s.runOnce(NOW)).sent, '已完成时一条都不发').toBe(0)
    expect(deliveredAtOf('r1')).toBeNull()

    need().prepare(`UPDATE tasks SET done_at = NULL WHERE id = 't1'`).run()
    expect((await s.runOnce(NOW + 60_000)).sent, '取消勾选之后下一轮必须补发').toBe(1)
    expect(f.messages).toHaveLength(1)
    expect(deliveredAtOf('r1')).toBe(NOW + 60_000)
  })

  it('用户没有邮箱：不发、也不把他记成已投递；补上邮箱之后下一轮能发出去', async () => {
    freshDb()
    seedUser('u1', { email: null })
    seedTask('t1', 'u1', '没邮箱的用户')
    seedReminder('r1', 'u1', 't1', at(-60_000))

    const f = fakeTransport()
    const s = start({}, f.transport)
    const first = await s.runOnce(NOW)
    expect(first.sent, '没有收件地址，一封都不该发').toBe(0)
    expect(f.messages).toHaveLength(0)
    expect(deliveredAtOf('r1'), '发不出去 ≠ 已投递：这一格写成"记一笔已发"就是永远不再发').toBeNull()

    need().prepare(`UPDATE users SET email = 'later@example.test' WHERE id = 'u1'`).run()
    const second = await s.runOnce(NOW + 60_000)
    expect(second.sent).toBe(1)
    expect(f.messages[0]?.to).toBe('later@example.test')
    expect(deliveredAtOf('r1')).toBe(NOW + 60_000)
  })
})

/* ------------------------------------------------------------------ *
 * ②③ 成功才写 / 失败不吞
 * ------------------------------------------------------------------ */

describe('mail-reminder：发送成功才写 delivered_at；失败不写也不吞', () => {
  it('发送成功才写 delivered_at：同一轮跑两次、换一个调度器实例（模拟重启）都不重发', async () => {
    freshDb()
    seedUser('u1')
    seedTask('t1', 'u1', '重启不重发')
    seedReminder('r1', 'u1', 't1', at(-60_000))

    const first = fakeTransport()
    const s = start({}, first.transport)
    const round1 = await s.runOnce(NOW)
    expect(round1.sent).toBe(1)
    expect(deliveredAtOf('r1')).toBe(NOW)

    const round2 = await s.runOnce(NOW + 60_000)
    expect(round2.sent, 'delivered_at 已写，第二轮不该再发').toBe(0)
    expect(first.messages).toHaveLength(1)

    // 模拟进程重启：新调度器、新假口，读的是同一个库。
    scheduler?.stop()
    const afterRestart = fakeTransport()
    const s2 = start({}, afterRestart.transport)
    const round3 = await s2.runOnce(NOW + 120_000)
    expect(round3.sent, '重启之后也不许重发（真值只在库里，不在内存）').toBe(0)
    expect(afterRestart.messages).toHaveLength(0)
  })

  it('transport 抛错：不写 delivered_at、异常不被吞、修好之后下一轮补发', async () => {
    freshDb()
    seedUser('u1')
    seedTask('t1', 'u1', 'SMTP 会挂')
    seedReminder('r1', 'u1', 't1', at(-60_000))

    const boom = fakeTransport(new Error('SMTP 530 认证失败'))
    const s = start({}, boom.transport)
    await expect(s.runOnce(NOW), 'transport 的异常必须冒出来（吞掉 = 运维永远查不到为什么没发）')
      .rejects.toThrow('SMTP 530 认证失败')
    expect(deliveredAtOf('r1'), '发失败却写 delivered_at = 用户永远收不到这封信').toBeNull()

    scheduler?.stop()
    const healed = fakeTransport()
    const s2 = start({}, healed.transport)
    const round = await s2.runOnce(NOW + 60_000)
    expect(round.sent, '修好之后下一轮要补发').toBe(1)
    expect(healed.messages.map((m) => m.text)).toHaveLength(1)
    expect(healed.messages[0]?.text).toContain('SMTP 会挂')
    expect(deliveredAtOf('r1')).toBe(NOW + 60_000)
  })
})

/* ------------------------------------------------------------------ *
 * ④ 时区：唯一来源是 packages/core
 * ------------------------------------------------------------------ */

describe('mail-reminder：按 users.timezone 换算「今天/这一刻」（与 core 同源）', () => {
  it('跨日界那一格：同一个 remind_at，Asia/Shanghai 的用户看到「昨天 23:50」、UTC 的用户看到「今天 15:50」', async () => {
    freshDb()
    // now = UTC 2026-10-06 00:05（上海 10-06 08:05）；提醒 = UTC 2026-10-05 15:50（上海 10-05 23:50）。
    // 这一步是"投递稍晚一点"的真实形态：UTC 还在同一天，上海已经跨到第二天。
    const now = Date.UTC(2026, 9, 5, 16, 5)
    const remindAt = Date.UTC(2026, 9, 5, 15, 50)
    seedUser('sh', { timezone: 'Asia/Shanghai' })
    seedUser('utc', { timezone: 'UTC' })
    seedTask('t-sh', 'sh', '上海的牛奶')
    seedTask('t-utc', 'utc', 'UTC 的牛奶')
    seedReminder('r-sh', 'sh', 't-sh', remindAt)
    seedReminder('r-utc', 'utc', 't-utc', remindAt)

    const f = fakeTransport()
    await start({}, f.transport).runOnce(now)

    const mailFor = (to: string): MailMessage => {
      const m = f.messages.find((x) => x.to === to)
      expect(m, `应该给 ${to} 发一封`).toBeDefined()
      return m as MailMessage
    }
    const sh = mailFor('sh@example.test')
    const utc = mailFor('utc@example.test')
    expect(sh.text, '上海用户：提醒的当地日期已是昨天（10-05 23:50 vs 现在 10-06）').toContain('昨天')
    expect(sh.text).toContain('Asia/Shanghai')
    expect(utc.text, 'UTC 用户：同一刻还是同一天，所以是「今天 15:50」').toContain('今天 15:50')
    expect(utc.text).toContain('UTC')
    expect(sh.text, '同一个 remind_at 在两个时区里必须给出两个日期词（本用例就是"机器时区没有发言权"的那一格）')
      .not.toBe(utc.text)
  })
})

/* ------------------------------------------------------------------ *
 * ⑤ 单用户单轮上限 M（来自 config）
 * ------------------------------------------------------------------ */

describe('mail-reminder：单用户单轮最多 M 封（M 取自 config）', () => {
  it('M=2：一个用户三条到期只发最早两条、余下留到下一轮；另一个用户不受牵连', async () => {
    freshDb()
    seedUser('u1')
    seedUser('u2')
    seedTask('t1', 'u1', 'A1')
    seedTask('t2', 'u1', 'A2')
    seedTask('t3', 'u1', 'A3')
    seedTask('t4', 'u2', 'B1')
    seedReminder('r1', 'u1', 't1', at(-3000))
    seedReminder('r2', 'u1', 't2', at(-2000))
    seedReminder('r3', 'u1', 't3', at(-1000))
    seedReminder('r4', 'u2', 't4', at(-3000))

    const f = fakeTransport()
    const s = start({ MAIL_MAX_PER_USER_ROUND: '2' }, f.transport)
    const round1 = await s.runOnce(NOW)
    expect(round1.sent, 'u1 封顶 2 封 + u2 1 封 = 3 封').toBe(3)
    expect(round1.deferred, 'u1 第三条被上限挡下、留到下一轮（不是丢弃）').toBe(1)
    const subjects = f.messages.map((m) => m.subject)
    expect(subjects, '同用户按 remind_at 先到先发').toEqual([
      '[Tupor] 提醒：A1', '[Tupor] 提醒：A2', '[Tupor] 提醒：B1',
    ])
    expect(deliveredAtOf('r3'), '被上限挡下的那条不许被写成已投递').toBeNull()

    const round2 = await s.runOnce(NOW + 60_000)
    expect(round2.sent).toBe(1)
    expect(f.messages[3]?.subject).toBe('[Tupor] 提醒：A3')
    expect(deliveredAtOf('r3')).toBe(NOW + 60_000)
  })

  it('M 从 config 来：缺省 3，非法值启动失败（不是静默取别的数）', () => {
    expect(cfg().mailMaxPerUserRound, '缺省 3：一个坏数据用户最多打三发 SMTP').toBe(3)
    expect(cfg({ MAIL_MAX_PER_USER_ROUND: '2' }).mailMaxPerUserRound).toBe(2)
    expect(() => cfg({ MAIL_MAX_PER_USER_ROUND: '0' })).toThrow(/MAIL_MAX_PER_USER_ROUND/)
    expect(() => cfg({ MAIL_MAX_PER_USER_ROUND: 'abc' })).toThrow(/MAIL_MAX_PER_USER_ROUND/)
    expect(() => cfg({ MAIL_MAX_PER_USER_ROUND: '1001' })).toThrow(/MAIL_MAX_PER_USER_ROUND/)
  })
})

/* ------------------------------------------------------------------ *
 * SMTP 配置面
 * ------------------------------------------------------------------ */

describe('mail-reminder：smtp 配置面的三态', () => {
  it('全空 = 通道不启用（null，不吭声）；齐全 = 对象；半套/形态不对 = null + 一句中文点名', () => {
    expect(cfg({ SMTP_HOST: '', SMTP_PORT: '', SMTP_FROM: '' }).smtp, '一个键都没设 = 本机常态，不启用也不喊').toBeNull()
    const full = cfg({ SMTP_USER: 'u', SMTP_PASS: 'p' })
    expect(full.smtp).toEqual({ host: '127.0.0.1', port: 2525, user: 'u', pass: 'p', from: 'tupor@example.test' })

    const warns: string[] = []
    const orig = console.warn
    console.warn = (m: unknown): void => { warns.push(String(m)) }
    try {
      expect(cfg({ SMTP_USER: 'only-user' }).smtp, 'SMTP_USER/SMTP_PASS 半套 = 不启用').toBeNull()
      expect(cfg({ SMTP_FROM: '' }).smtp, '缺 from 就发不出去 = 不启用').toBeNull()
      expect(cfg({ SMTP_FROM: 'not-an-email' }).smtp, 'from 形态不对 = 不启用').toBeNull()
      expect(cfg({ SMTP_PORT: '0' }).smtp, '端口不在 1..65535 = 不启用').toBeNull()
    } finally {
      console.warn = orig
    }
    expect(warns.join('\n')).toContain('邮件提醒通道本次不启用')
    expect(warns.join('\n'), '半套那一发要点名缺哪一枚').toContain('SMTP_PASS')
    expect(warns.join('\n'), 'from 形态不对那发要点名 SMTP_FROM').toContain('SMTP_FROM')
  })
})

/* ------------------------------------------------------------------ *
 * ⑥ nodemailer 缺失：中文提示 + 停摆不崩
 * ------------------------------------------------------------------ */

describe('mail-reminder：nodemailer 缺失时的中文停摆（不许崩）', () => {
  it('loadMailTransport：动态 import 失败 → null + 「没装 nodemailer，邮件通道关闭」，不是 ERR_MODULE_NOT_FOUND 冒出去', async () => {
    const warns: string[] = []
    const log: MailLog = { warn: (m): void => { warns.push(m) }, error: (): void => {} }
    const transport = await loadMailTransport(cfg(), log, {
      importModule: async (): Promise<unknown> => { throw new Error("Cannot find module 'nodemailer'") },
    })
    expect(transport).toBeNull()
    expect(warns.join('\n')).toContain('没装 nodemailer')
    expect(warns.join('\n')).toContain('邮件通道关闭')
    expect(NODEMAILER_MISSING_NOTICE).toContain('没装 nodemailer')
  })

  it('transport 解析为 null 时调度器停摆：不崩、不发、不写 delivered_at，且定时器被收掉', async () => {
    freshDb()
    seedUser('u1')
    seedTask('t1', 'u1', '没装 nodemailer 也不许崩')
    seedReminder('r1', 'u1', 't1', at(-60_000))

    const timeouts = (): number => process.getActiveResourcesInfo().filter((r) => /timeout/i.test(r)).length
    const before = timeouts()
    const s = start({}, null, 60_000)
    expect(timeouts(), '周期调度器必须挂在事件循环上（故意不 unref）').toBe(before + 1)
    const round = await s.runOnce(NOW)
    expect(round.disabled, '缺 nodemailer = 通道关闭，本轮各计数都是 0').toBe(true)
    expect(round.sent).toBe(0)
    expect(deliveredAtOf('r1'), '没发出去的东西不许记成已投递').toBeNull()
    expect(timeouts(), '停摆 = 定时器也收掉：不许每分钟空转喊话').toBe(before)

    const again = await s.runOnce(NOW + 60_000)
    expect(again.disabled, '停摆之后每一轮都安静地回 disabled，不许抛').toBe(true)
  })
})

/* ------------------------------------------------------------------ *
 * Step 2：email 并进「delivered_at 客户端改不动」的同一份闸门
 * ------------------------------------------------------------------ */

describe('mail-reminder：email 行的 delivered_at 客户端改不动（与 push 同一档）', () => {
  const RID = '00000000-0000-7000-8000-0000000000a1'
  const TID = '00000000-0000-7000-8000-0000000000a2'
  const REMIND_AT = at(-60_000)

  /** 客户端交上来的完整 reminders 行（形状过 `VALIDATORS.reminders`，LWW 用大一点的 client_updated_at 争胜）。 */
  const pushedRow = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: RID, user_id: 'u1', rev: 1, client_updated_at: NOW + 5_000, updated_at: NOW + 5_000,
    deleted_at: null, task_id: TID, remind_at: REMIND_AT, delivered_at: null, channel: 'email', ...over,
  })

  const push = (over: Record<string, unknown> = {}) =>
    applyPush(need(), 'u1', [{ table: 'reminders', row: pushedRow(over) }], NOW + 10_000)

  it('email 行：服务器已写 delivered_at 而客户端交 null → 被拒、库里的值不动、扫描器不重发', async () => {
    freshDb()
    seedUser('u1')
    seedTask(TID, 'u1', '离线端想复活的那封')
    seedReminder(RID, 'u1', TID, REMIND_AT, { deliveredAt: NOW })

    const outcome = push({ delivered_at: null })
    expect(outcome.rejected.map((r) => r.id), '已发的 email 行不许被离线那份 NULL 复活').toEqual([RID])
    expect(outcome.rejected[0]?.error).toContain('delivered_at')
    expect(deliveredAtOf(RID), '拒绝之后库里的台账必须原样').toBe(NOW)

    const f = fakeTransport()
    const round = await start({}, f.transport).runOnce(NOW + 20_000)
    expect(round.sent, '客户端改不动 delivered_at，所以扫描器不会重发').toBe(0)
    expect(f.messages).toHaveLength(0)
  })

  it('email 行：提交值与库内一致（都 null）→ 照常接受，不误伤守法客户端', () => {
    freshDb()
    seedUser('u1')
    seedTask(TID, 'u1', '守法客户端')
    seedReminder(RID, 'u1', TID, REMIND_AT, { deliveredAt: null })

    const outcome = push({ delivered_at: null })
    expect(outcome.rejected, '两侧同为 NULL 没有语义依据要拒（"不同才拒"这一条的另一半）').toEqual([])
    expect(outcome.accepted.map((a) => a.id)).toEqual([RID])
    expect(deliveredAtOf(RID)).toBeNull()
  })

  it('local 行一字不动：delivered_at 与库内不同照样接受（那是端上自己的闹钟事实）', () => {
    freshDb()
    seedUser('u1')
    seedTask(TID, 'u1', '端上自己的事实')
    seedReminder(RID, 'u1', TID, REMIND_AT, { deliveredAt: NOW, channel: 'local' })

    const outcome = push({ delivered_at: null, channel: 'local' })
    expect(outcome.rejected, 'local 通道不许被这条闸门牵连').toEqual([])
    expect(deliveredAtOf(RID), 'local 行按客户端交的值落库（LWW 范围内）').toBeNull()
  })

  it('push 行原有口径不回归：已发 → 客户端交 null 仍然被拒', () => {
    freshDb()
    seedUser('u1')
    seedTask(TID, 'u1', '推送行的老口径')
    seedReminder(RID, 'u1', TID, REMIND_AT, { deliveredAt: NOW, channel: 'push' })

    const outcome = push({ delivered_at: null, channel: 'push' })
    expect(outcome.rejected.map((r) => r.id)).toEqual([RID])
    expect(deliveredAtOf(RID)).toBe(NOW)
  })
})

/* ------------------------------------------------------------------ *
 * ⑦ 定时器纪律 / 停机 / 并发 / 关闭链接线
 * ------------------------------------------------------------------ */

describe('mail-reminder：定时器纪律与关闭链', () => {
  it('定时器故意不 unref：intervalMs<=0 不留定时器，周期档留一条，stop() 必须收掉', () => {
    freshDb()
    const timeouts = (): number => process.getActiveResourcesInfo().filter((r) => /timeout/i.test(r)).length
    const before = timeouts()
    const s0 = start({}, fakeTransport().transport, 0)
    expect(timeouts(), 'intervalMs<=0 = 只要 runOnce，不许留定时器').toBe(before)
    s0.stop()
    const s1 = start({}, fakeTransport().transport, 60_000)
    expect(timeouts(), '改成 unref() 这一格立刻红：忘了 stop() 进程就退不出去（smoke-entry 靠这条逮）').toBe(before + 1)
    s1.stop()
    expect(timeouts(), 'stop() 必须把定时器收掉').toBe(before)
  })

  it('stop() 之后 runOnce 不再发、也不再写 delivered_at（关库之前的那条在途路）', async () => {
    freshDb()
    seedUser('u1')
    seedTask('t1', 'u1', '停机之后')
    seedReminder('r1', 'u1', 't1', at(-60_000))
    const f = fakeTransport()
    const s = start({}, f.transport)
    s.stop()
    const round = await s.runOnce(NOW)
    expect(round.stopped).toBe(true)
    expect(f.messages).toHaveLength(0)
    expect(deliveredAtOf('r1')).toBeNull()
  })

  it('上一轮还没跑完时第二轮直接跳过（并发轮次会把同一封邮件发两遍）', async () => {
    freshDb()
    seedUser('u1')
    seedTask('t1', 'u1', '慢慢发')
    seedReminder('r1', 'u1', 't1', at(-60_000))

    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const messages: MailMessage[] = []
    const slow: MailTransport = { send: async (m): Promise<void> => { await gate; messages.push(m) } }
    const s = start({}, slow)

    const first = s.runOnce(NOW)
    await new Promise((r) => setTimeout(r, 10))
    const second = await s.runOnce(NOW)
    expect(second.overlapped, '上一轮未完成时第二轮必须直接跳过（不是排队再发一遍）').toBe(true)
    release()
    const round = await first
    expect(round.sent).toBe(1)
    expect(messages).toHaveLength(1)
  })

  it('index.ts 把调度器接进监听成功之后，并在 finishClose() 里排在 db.close() 之前停', () => {
    const src = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'index.ts'), 'utf-8')
    expect(src, '调度器必须真的接进启动入口').toMatch(/startMailReminderScheduler/)
    // 找的是**调用那一行**（`mailer = startMailReminderScheduler(...)`），不是文件顶部的 import ——
    // import 在监听之前，拿它判"启动顺序"等于没判。
    const startAt = src.indexOf('mailer = startMailReminderScheduler(')
    expect(startAt, '调度器必须在启动入口里真的被调用（不是只 import 了）').toBeGreaterThan(-1)
    const listeningAt = src.indexOf(`server.once('listening'`)
    expect(listeningAt, '前置：index.ts 里有监听成功回调').toBeGreaterThan(-1)
    expect(startAt, '调度器要在监听成功之后才启动（端口起不来时不该先挂一条定时器）').toBeGreaterThan(listeningAt)
    const stopAt = src.indexOf('mailer?.stop()')
    expect(stopAt, '关闭链里必须停调度器').toBeGreaterThan(-1)
    const closeAfter = src.indexOf('db.close()', stopAt)
    expect(closeAfter, 'stop() 必须排在 db.close() 之前（否则在途轮次会在已关闭的句柄上写）').toBeGreaterThan(stopAt)
  })
})
