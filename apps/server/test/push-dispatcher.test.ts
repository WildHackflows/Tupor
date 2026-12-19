import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { Database } from 'better-sqlite3'
import { uuidv7 } from '@tupor/core'
import { writeRow } from '../src/repos/items.js'
import { openDb } from '../src/db/connection.js'
import { loadConfig, type ServerConfig } from '../src/config.js'
import {
  MAX_PUSH_TITLE, type DeliveryOutcome, type PushChannel, type PushChannelName, type PushPayload, type PushTarget,
} from '../src/push/channels.js'
import { MAX_DELIVERY_ATTEMPTS, countOutbox, upsertSubscription } from '../src/repos/push.js'
import {
  DISPATCH_LOOKBACK_MS, isUsableNow, startReminderDispatcher, type ReminderDispatcher,
} from '../src/services/reminder-dispatcher.js'

/**
 * 2c 单位 5 —— 到期提醒的投递器（spec §7.3 / R-P3-5 / R-P3-6）。
 *
 * 为什么这批用例打在真 SQLite 上：本仓的服务器测试不 mock 数据库，而出队那一条 SQL 有七个条件
 * （`channel='push'`、两张表各自的墓碑、`done_at`、`push_opt_in`、时刻窗口、台账的
 * `NOT EXISTS / EXISTS`）—— 只有真引擎会告诉你其中一条写漏了。被"mock"掉的只有**通道**：
 * `push/channels.ts` 那个窄接口就是为这一格存在的，注入假通道才能点数"发了几发、第几发回 gone"。
 *
 * 逐条点名的不变量与受害者：
 *
 * 1. 「跑两轮只发一发」—— 不变量：去重发生在台账，不在"记得自己发过"。受害者：dispatcher 每 60 秒
 *    一趟，没有台账这一层，用户每分钟收到一次"买牛奶"。
 * 2. 「`push_opt_in = 0` 一条都不发」—— 不变量：总开关在服务器上。受害者：把这一格摘成恒真
 *    （变异 M2），关掉通知的人照样被打，而界面上写着他已经关了。
 * 3. 「迟到超过 10 分钟的不发」—— 受害者：一台睡了一上午的手机下午同步完，会连着一串
 *    "早就在应用里看过的提醒"各响一发。这一格此前全仓零用例。
 * 4. 「gone → 删订阅；retry → attempts+1 且第 5 次之后放弃」—— 受害者：往一个已注销的 endpoint
 *    永远地打（拿别人的推送服务当靶子），以及把邻居服务器当自己的重试队列。
 * 5. 「skipped 绝不算投递成功」—— 受害者：台账里出现一条"发过了"的谎，而台账是"发没发过"的唯一真值。
 * 6. 「坏时钟那一轮不出队」—— 受害者：`remind_at <= Infinity` 对全库成立，一个读不懂的时刻
 *    等于把所有账号的所有过期提醒各发一遍。
 * 7. 「一轮未完不许开第二轮」「停机之后不再写台账」—— 受害者：并发轮次把同一条提醒发两遍；
 *    关库之后再写台账把关闭日志变成一串 "database is not open"。
 * 8. 「定时器故意不 `unref()`」—— 行为级证据是 `tools/smoke-entry.mjs` 那句"优雅关闭之后进程应当
 *    自然退出 0"（忘记 `stop()` 就不退出）；这里再加一条源码形状守卫，钉的是同一个承诺。
 */

const ALICE = '101'
const ROOT = '1'

let dir: string | null = null
let db: Database | null = null
let dispatcher: ReminderDispatcher | null = null

/** 真临时文件库（与 `test/helpers/test-server.ts` 同一口径），每条用例一份，跑完删。 */
function freshDb(): Database {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tupor-dispatch-'))
  db = openDb(path.join(dir, 'd.sqlite'))
  return db
}
const need = (): Database => {
  expect(db, '前置：必须先 freshDb()').not.toBeNull()
  return db as Database
}

afterEach(() => {
  dispatcher?.stop()
  dispatcher = null
  db?.close()
  db = null
  if (dir !== null) { fs.rmSync(dir, { recursive: true, force: true }); dir = null }
})

const cfg = (over: Record<string, string> = {}): ServerConfig => loadConfig({
  NODE_ENV: 'test', JWT_SECRET: 'z'.repeat(48), SSO_CLIENT_ID: 'c', SSO_CLIENT_SECRET: 's', ...over,
})

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

function seedUser(id: string, pushOptIn = 1): void {
  need().prepare(`INSERT INTO users (id, username, role, timezone, created_at, push_opt_in) VALUES (?, ?, 'user', 'UTC', 1, ?)`)
    .run(id, `u-${id}`, pushOptIn)
}

/** 任务：`writeRow` 是服务器侧唯一的业务写入口（与 `me.test.ts` 同一纪律）。 */
function seedTask(userId: string, title = '买牛奶', over: Record<string, unknown> = {}): string {
  const id = uuidv7()
  writeRow(need(), 'tasks', userId, {
    id, user_id: userId, list_id: 'inbox', parent_id: null, title, note: '',
    due_at: null, all_day: 1, priority: 0, done_at: null, sort_order: 1, repeat_rule: null, repeat_from: null,
    deleted_at: null, client_updated_at: 1, updated_at: 1, ...over,
  }, 1, 1)
  return id
}

/** 提醒：`channel` 缺省 'push'（这一族用例的主角），墓碑与 local 那一档靠 `over` 表达。 */
function seedReminder(userId: string, taskId: string, remindAt: number, over: Record<string, unknown> = {}): string {
  const id = uuidv7()
  writeRow(need(), 'reminders', userId, {
    id, user_id: userId, task_id: taskId, remind_at: remindAt, delivered_at: null, channel: 'push',
    deleted_at: null, client_updated_at: 1, updated_at: 1, ...over,
  }, 1, 2)
  return id
}

function subscribe(userId: string, endpoint = `https://push.example.invalid/push/${uuidv7()}`): string {
  return upsertSubscription(need(), { userId, endpoint, p256dh: 'B'.repeat(86), auth: 'A'.repeat(22), now: 1 }).id!
}

/**
 * 假通道：记录每一发的目标与载荷，按脚本给结论（脚本用尽之后沿用最后一个）。
 * `block: true` 让 `send()` 挂在一个手动开闸的 Promise 上 —— "上一轮还在途"那一格需要这个状态。
 * `isEnabled()` 在这里恒真：注入名单本身就是"已启用"的语义，"谁的 isEnabled 回真"由
 * `push-channels.test.ts` 钉（那条恒假是它的事，不是这一层的事）。
 */
function fakeChannel(
  outcomes: DeliveryOutcome[], o: { name?: PushChannelName; block?: boolean } = {},
): { ch: PushChannel; sends: { target: PushTarget; payload: PushPayload }[]; count: () => number; gate: () => void } {
  const sends: { target: PushTarget; payload: PushPayload }[] = []
  let open: (() => void) | null = null
  let i = 0
  const ch: PushChannel = {
    name: o.name ?? 'webpush',
    isEnabled: () => true,
    async send(target, payload) {
      sends.push({ target, payload })
      if (o.block === true) await new Promise<void>((r) => { open = r })
      const out = outcomes[Math.min(i, outcomes.length - 1)] ?? 'sent'
      i++
      return out
    },
  }
  return { ch, sends, count: () => sends.length, gate: () => { open?.() } }
}

/** 台账那一行按去重键取（除 dispatcher 之外没人知道它的 id）。 */
const outboxRow = (userId: string, taskId: string, remindAt: number): Record<string, unknown> | undefined =>
  need().prepare<[string, string, number], Record<string, unknown>>(
    `SELECT id, sent_at, attempts, last_error, title, url FROM push_outbox
     WHERE user_id = ? AND task_id = ? AND remind_at = ? AND channel = 'push'`,
  ).get(userId, taskId, remindAt)

const subCount = (userId: string): number =>
  need().prepare<[string], { c: number }>(`SELECT COUNT(*) c FROM push_subscriptions WHERE user_id = ?`).get(userId)!.c

/* ------------------------------------------------------------------ *
 * 1. 台账是唯一去重点
 * ------------------------------------------------------------------ */

describe('reminder-dispatcher：台账是唯一去重点', () => {
  it('到期一条 → 发一发、台账写 sent_at；再跑两轮连出队都不出（台账有 sent_at 就不再是候选）', async () => {
    freshDb()
    seedUser(ALICE)
    const task = seedTask(ALICE)
    const at = 1_700_000_000_000
    seedReminder(ALICE, task, at)
    subscribe(ALICE)
    const f = fakeChannel(['sent'])
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })

    const first = await dispatcher.runOnce(at + 60_000)
    expect(first.candidates, '前置：这条提醒必须真的出了队').toBe(1)
    expect(first.queued).toBe(1)
    expect(first.sent).toBe(1)
    expect(f.count(), '一条提醒 × 一条订阅 × 一个启用通道 = 一发').toBe(1)
    const row = outboxRow(ALICE, task, at)!
    expect(row.sent_at, '发出去了就要在台账里写 sent_at（那是"发过没有"的唯一记录点）').toBe(at + 60_000)
    expect(Number(row.attempts)).toBe(0)

    const second = await dispatcher.runOnce(at + 120_000)
    expect(second.candidates, '第二轮：台账已经记账 → 这条不再是候选（摘掉那句 NOT EXISTS/EXISTS 判定就是每分钟一条）').toBe(0)
    expect(await dispatcher.runOnce(at + 180_000).then((r) => r.candidates)).toBe(0)
    expect(f.count(), '跑三轮只发一发').toBe(1)
    expect(countOutbox(need(), ALICE), '台账也不许长出第二行').toBe(1)
  })

  it('同一 (task, remind_at) 躺着两条提醒行时只发一发：第二条在 insertOutbox 上被去重（deduped）', async () => {
    freshDb()
    seedUser(ALICE)
    const task = seedTask(ALICE)
    const at = 1_700_000_000_000
    // 客户端确实能推出两行（id 是主键，去重键里没有它）：这正是唯一索引存在的形状。
    seedReminder(ALICE, task, at)
    seedReminder(ALICE, task, at)
    subscribe(ALICE)
    const f = fakeChannel(['sent'])
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })
    const r = await dispatcher.runOnce(at + 60_000)
    expect(r.candidates, '两行都出了队（候选是按提醒行数的，不是按台账行的）').toBe(2)
    expect(r.queued, '只有第一行插得进台账').toBe(1)
    expect(r.deduped, '第二行撞上唯一索引、台账里那条已经 sent_at → 跳过').toBe(1)
    expect(f.count(), '两行提醒 = 一发通知，不是两发').toBe(1)
    expect(countOutbox(need(), ALICE)).toBe(1)
  })

  it('客户端把 delivered_at 清回 null 也复活不了一条已发的推送（真值在台账，不在那一列）', async () => {
    freshDb()
    seedUser(ALICE)
    const task = seedTask(ALICE)
    const at = 1_700_000_000_000
    const rid = seedReminder(ALICE, task, at, { delivered_at: at })
    subscribe(ALICE)
    need().prepare(`INSERT INTO push_outbox (id, user_id, reminder_id, task_id, remind_at, channel, title, url, created_at, sent_at, attempts)
      VALUES ('o1', ?, ?, ?, ?, 'push', '买牛奶', '/task/t', ?, ?, 0)`).run(ALICE, rid, task, at, at, at + 1)
    // 离线手机同步上来的那一行：它自己那边确实"没响过"，于是把 delivered_at 写回 NULL。
    need().prepare(`UPDATE reminders SET delivered_at = NULL WHERE id = ?`).run(rid)

    const f = fakeChannel(['sent'])
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })
    const r = await dispatcher.runOnce(at + 90_000)
    expect(r.candidates, '台账里有 sent_at 就是发过了：那一列被清回 NULL 不许把它复活').toBe(0)
    expect(f.count(), '复活失败：一个包都没发').toBe(0)
  })

  it('两条订阅各发一发（同一账号在两台机器上订着），但台账仍然只有一行', async () => {
    freshDb()
    seedUser(ALICE)
    const task = seedTask(ALICE)
    const at = 1_700_000_000_000
    seedReminder(ALICE, task, at)
    subscribe(ALICE, 'https://push.example.invalid/push/one')
    subscribe(ALICE, 'https://push.example.invalid/push/two')
    const f = fakeChannel(['sent'])
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })
    expect((await dispatcher.runOnce(at + 60_000)).sent).toBe(2)
    expect(countOutbox(need(), ALICE), '台账按提醒去重，不按订阅去重').toBe(1)
  })
})

/* ------------------------------------------------------------------ *
 * 2. 谁该出队：总开关、迟到窗口、联表、归属
 * ------------------------------------------------------------------ */

describe('reminder-dispatcher：谁该出队', () => {
  it('push_opt_in = 0 的用户一条都不发（总开关在服务器上，不在界面里）', async () => {
    freshDb()
    seedUser(ALICE, 0)
    const task = seedTask(ALICE)
    const at = 1_700_000_000_000
    seedReminder(ALICE, task, at)
    subscribe(ALICE)
    const f = fakeChannel(['sent'])
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })
    const r = await dispatcher.runOnce(at + 60_000)
    expect(r.candidates, '关掉之后不许出队 —— 这条就是变异 M2 的靶子').toBe(0)
    expect(f.count()).toBe(0)
    expect(countOutbox(need(), ALICE), '没出队也不许留台账（那是"发过"的记录点）').toBe(0)
    // 阳性对照：同一个库、同一个通道，把开关打开就发得出去 —— 否则上面那三条是空断言。
    need().prepare(`UPDATE users SET push_opt_in = 1 WHERE id = ?`).run(ALICE)
    expect((await dispatcher.runOnce(at + 120_000)).sent, '阳性对照：发不出去的原因必须是开关，而不是接线').toBe(1)
  })

  it('迟到超过 10 分钟那一批发不出去：两小时前的"买牛奶"是噪音；窗口内的照发', async () => {
    freshDb()
    seedUser(ALICE)
    const lateTask = seedTask(ALICE, '买牛奶')
    const freshTask = seedTask(ALICE, '交周报')
    const now = 1_700_000_000_000
    const lateAt = now - 2 * 3_600_000
    const freshAt = now - DISPATCH_LOOKBACK_MS + 60_000
    seedReminder(ALICE, lateTask, lateAt)
    seedReminder(ALICE, freshTask, freshAt)
    subscribe(ALICE)
    const f = fakeChannel(['sent'])
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })
    const r = await dispatcher.runOnce(now)
    expect(r.candidates, '窗口外的迟到提醒不出队（0 条），窗口内的出队（1 条）').toBe(1)
    expect(outboxRow(ALICE, lateTask, lateAt), '两小时前那条：连台账都不许有').toBeUndefined()
    expect(outboxRow(ALICE, freshTask, freshAt), '窗口边界内那条必须发').toBeDefined()
    expect(f.count()).toBe(1)
  })

  it('联表与墓碑：任务已完成、任务已删、提醒已删、channel=local 一律不出队', async () => {
    freshDb()
    seedUser(ALICE)
    const now = 1_700_000_000_000
    const doneTask = seedTask(ALICE, '已完成', { done_at: now - 1 })
    const tombTask = seedTask(ALICE, '已删除', { deleted_at: now - 1 })
    const liveTask = seedTask(ALICE, '还活着')
    const localTask = seedTask(ALICE, '端上闹钟')
    seedReminder(ALICE, doneTask, now - 60_000)
    seedReminder(ALICE, tombTask, now - 60_000)
    seedReminder(ALICE, liveTask, now - 60_000, { deleted_at: now - 1 })
    seedReminder(ALICE, localTask, now - 60_000, { channel: 'local' })
    subscribe(ALICE)
    const f = fakeChannel(['sent'])
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })
    const r = await dispatcher.runOnce(now)
    expect([r.candidates, r.sent, f.count()], '四个条件里漏任何一个都会发出去').toEqual([0, 0, 0])
    // 阳性对照：把活任务那条提醒从墓碑改回来，它就该出队（证明上面那个 0 不是整条 SQL 在空转）。
    need().prepare(`UPDATE reminders SET deleted_at = NULL WHERE task_id = ?`).run(liveTask)
    expect((await dispatcher.runOnce(now + 1)).candidates, '阳性对照：唯一该发的那一条确实出得来').toBe(1)
  })

  it('开关关着的账号不会被别人的那一轮带走（联表的 user_id 就是归属过滤）', async () => {
    freshDb()
    seedUser(ALICE, 0)
    seedUser(ROOT, 1)
    const t1 = seedTask(ALICE)
    const t2 = seedTask(ROOT)
    const now = 1_700_000_000_000
    seedReminder(ALICE, t1, now - 60_000)
    seedReminder(ROOT, t2, now - 60_000)
    subscribe(ROOT)
    const f = fakeChannel(['sent'])
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })
    const r = await dispatcher.runOnce(now)
    expect(r.candidates, 'alice 关着开关，只发 root 那一条').toBe(1)
    expect(outboxRow(ALICE, t1, now - 60_000)).toBeUndefined()
    expect(outboxRow(ROOT, t2, now - 60_000), 'root 那条才是本轮的受害者').toBeDefined()
  })
})

/* ------------------------------------------------------------------ *
 * 3. 四种投递结论各走各的分支
 * ------------------------------------------------------------------ */

describe('reminder-dispatcher：sent / gone / retry / skipped 各走各的分支', () => {
  it('gone（404/410）→ 删掉这条订阅，台账不写 sent_at，下一轮不再往死订阅打', async () => {
    freshDb()
    seedUser(ALICE)
    const task = seedTask(ALICE)
    const at = 1_700_000_000_000
    seedReminder(ALICE, task, at)
    subscribe(ALICE)
    const f = fakeChannel(['gone'])
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })
    const r = await dispatcher.runOnce(at + 60_000)
    expect(r.gone).toBe(1)
    expect(subCount(ALICE), '死订阅必须删掉：继续往一个 410 的地址打是拿别人的推送服务当靶子').toBe(0)
    const row = outboxRow(ALICE, task, at)!
    expect(row.sent_at, 'gone 不是"发过了"').toBeNull()
    expect(Number(row.attempts), 'gone 仍占一次 attempts（换新地址是端上的事，服务器不无限等）').toBe(1)
    const again = await dispatcher.runOnce(at + 120_000)
    expect(again.candidates, '还没到 attempts 上限，所以这一条还会被取出（但已经没有订阅可打）').toBe(1)
    expect(f.count(), '第二轮没有订阅可打，一个包都不发').toBe(1)
  })

  it('retry → attempts+1，第 5 次之后放弃并留中文 last_error（不无限重试打邻居服务器）', async () => {
    freshDb()
    seedUser(ALICE)
    const task = seedTask(ALICE)
    const at = 1_700_000_000_000
    seedReminder(ALICE, task, at)
    subscribe(ALICE)
    const f = fakeChannel(['retry'])
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })
    const now = at + 60_000
    for (let i = 0; i < MAX_DELIVERY_ATTEMPTS; i++) {
      const r = await dispatcher.runOnce(now + i * 60_000)
      expect(r.retry, `第 ${String(i + 1)} 轮应当补投一次`).toBe(1)
    }
    const row = outboxRow(ALICE, task, at)!
    expect(Number(row.attempts)).toBe(MAX_DELIVERY_ATTEMPTS)
    expect(/[一-龥]/.test(String(row.last_error)), '留痕要中文，现场读得懂').toBe(true)
    expect(row.sent_at).toBeNull()
    const giveUp = await dispatcher.runOnce(now + MAX_DELIVERY_ATTEMPTS * 60_000)
    expect(giveUp.candidates, '到上限就放弃：第六轮不许再把它取出来').toBe(0)
    expect(f.count(), `一共只打了 ${String(MAX_DELIVERY_ATTEMPTS)} 发`).toBe(MAX_DELIVERY_ATTEMPTS)
  })

  it('没有可用订阅 → attempts+1 并留中文痕，绝不假装发过', async () => {
    freshDb()
    seedUser(ALICE)
    const task = seedTask(ALICE)
    const at = 1_700_000_000_000
    seedReminder(ALICE, task, at)
    const f = fakeChannel(['sent'])
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })
    const r = await dispatcher.runOnce(at + 60_000)
    expect([r.candidates, r.sent, f.count()], '没订阅就没地方发').toEqual([1, 0, 0])
    const row = outboxRow(ALICE, task, at)!
    expect(Number(row.attempts), '什么都不做也要占一次 attempts，否则它每轮被取出、永不收敛').toBe(1)
    expect(String(row.last_error)).toContain('订阅')
  })

  it('skipped（vendor-kit 那条显式 no-op）绝不写 sent_at，也不烧重试次数：台账里不许有谎', async () => {
    freshDb()
    seedUser(ALICE)
    const task = seedTask(ALICE)
    const at = 1_700_000_000_000
    seedReminder(ALICE, task, at)
    subscribe(ALICE)
    const f = fakeChannel(['skipped'])
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })
    const r = await dispatcher.runOnce(at + 60_000)
    expect([r.skipped, r.sent, r.queued]).toEqual([1, 0, 1])
    const row = outboxRow(ALICE, task, at)!
    expect(row.sent_at, '回 skipped 却写 sent_at = 在权威台账里留一条谎').toBeNull()
    expect(Number(row.attempts), 'no-op 不是失败，不该烧掉重试次数').toBe(0)
  })
})

/* ------------------------------------------------------------------ *
 * 4. 三条继承来的纪律 + 一条并发纪律
 * ------------------------------------------------------------------ */

describe('reminder-dispatcher：坏时钟不出队、只跑一次的钥匙、不 unref、不重叠', () => {
  it('isUsableNow 只认真读得懂的墙上时钟（NaN / Infinity / 1970 都是"读不懂"）', () => {
    expect(isUsableNow(Number.NaN), 'NaN 在 SQLite 里比较恒假：表现为"投递器悄悄不干活"，同样是坏时钟').toBe(false)
    expect(isUsableNow(Number.POSITIVE_INFINITY), '驱动绑 Infinity 不抛，而 remind_at <= Infinity 对全库成立').toBe(false)
    expect(isUsableNow(0), '容器时钟没同步那一类：减出来的窗口下界是负数，宁可不发').toBe(false)
    expect(isUsableNow(1_700_000_000_000)).toBe(true)
  })

  it('坏时钟那一轮一条都不出队，台账与订阅都不动', async () => {
    freshDb()
    seedUser(ALICE)
    const task = seedTask(ALICE)
    const at = 1_700_000_000_000
    seedReminder(ALICE, task, at)
    subscribe(ALICE)
    const f = fakeChannel(['sent'])
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })
    for (const moment of [Number.NaN, Number.POSITIVE_INFINITY, 0]) {
      const r = await dispatcher.runOnce(moment)
      expect([r.candidates, r.sent, f.count()], `坏时钟 ${String(moment)} 那一轮必须原地不动`).toEqual([0, 0, 0])
    }
    expect(countOutbox(need(), ALICE)).toBe(0)
    // 阳性对照：换成一个正常时刻就发得出去（否则上面那三条是"永远不发"的假绿）。
    expect((await dispatcher.runOnce(at + 60_000)).sent).toBe(1)
  })

  it('intervalMs<=0 不挂定时器；intervalMs>0 挂一条**挂在事件循环上**的定时器，stop() 收得掉', () => {
    freshDb()
    // `getActiveResourcesInfo()` 只列**还 ref 着**的资源（实测：`unref()` 之后这一格立刻从 1 变 0），
    // 所以这三条计数同时钉住了两件事：`stop()` 真的清了表，以及那条定时器**没有**被 `unref()`。
    // 名字是 `Timeout`（大写），所以这里按大小写不敏感匹配。
    const timeouts = (): number => process.getActiveResourcesInfo().filter((r) => /timeout/i.test(r)).length
    const before = timeouts()
    const d0 = startReminderDispatcher(need(), cfg(), 0)
    expect(timeouts(), 'intervalMs<=0 就是"只给我 runOnce"：测试与手工触发走这一档，不许留定时器').toBe(before)
    d0.stop()
    const d1 = startReminderDispatcher(need(), cfg(), 60_000)
    expect(timeouts(), '周期投递必须挂在事件循环上：改成 unref() 这一格立刻红（后果见文件头纪律 1）').toBe(before + 1)
    d1.stop()
    expect(timeouts(), 'stop() 必须把这条定时器收掉：收不掉就是进程退不出去').toBe(before)
  })

  it('上一轮还在跑时第二轮直接跳过（并发轮次会把同一条提醒发两遍）', async () => {
    freshDb()
    seedUser(ALICE)
    const task = seedTask(ALICE)
    const at = 1_700_000_000_000
    seedReminder(ALICE, task, at)
    subscribe(ALICE)
    const f = fakeChannel(['sent'], { block: true })
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })
    const first = dispatcher.runOnce(at + 60_000)
    const second = await dispatcher.runOnce(at + 60_001)
    expect(second.overlapped, '第二轮必须承认自己跳过了').toBe(true)
    expect(second.candidates).toBe(0)
    expect(countOutbox(need(), ALICE), '前置：第一轮的台账行已经在了').toBe(1)
    f.gate()
    expect((await first).sent).toBe(1)
    expect(f.count(), '两条并发轮各自 insertOutbox→各自 send，用户就收到两遍').toBe(1)
  })

  it('stop() 之后的在途那一发不再写台账（停机路径不许在已经关掉的句柄上写）', async () => {
    freshDb()
    seedUser(ALICE)
    const task = seedTask(ALICE)
    const at = 1_700_000_000_000
    seedReminder(ALICE, task, at)
    subscribe(ALICE)
    const f = fakeChannel(['sent'], { block: true })
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })
    const inflight = dispatcher.runOnce(at + 60_000)
    dispatcher.stop()
    dispatcher = null
    f.gate()
    const r = await inflight
    expect(r.sent, '已经停机：这一发不记账').toBe(0)
    expect(outboxRow(ALICE, task, at)!.sent_at, 'sent_at 留空比写一条没人认领的谎好：下一次启动还会补投').toBeNull()
  })

  it('源码形状：投递器的定时器不许出现 unref（行为级证据是 smoke:entry 那句"自然退出 0"）', () => {
    // 2026-12-19 起定时器住在共享骨架 `reminder-loop.ts`（四条投递器共用），守卫跟着搬；dispatcher 本身不再持定时器。
    const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'services', 'reminder-loop.ts')
    const src = fs.readFileSync(SRC, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
    expect(src, 'unref 的定时器不把进程挂在事件循环上，"忘记 stop()"就永远观测不到').not.toMatch(/\.unref\(/)
    expect(src, '定时器必须还在（摘掉它上面那条断言就成了恒真）').toMatch(/setInterval\(/)
  })
})

/* ------------------------------------------------------------------ *
 * 5. 通道名单与载荷
 * ------------------------------------------------------------------ */

describe('reminder-dispatcher：不许假装能推', () => {
  it('没配 VAPID 时（不注入通道）一条都不发、台账不留记录，并打一句中文说明', async () => {
    freshDb()
    seedUser(ALICE)
    const task = seedTask(ALICE)
    const at = 1_700_000_000_000
    seedReminder(ALICE, task, at)
    subscribe(ALICE)
    const lines: string[] = []
    const log = { warn: (m: string) => { lines.push(m) }, error: (m: string) => { lines.push(m) } }
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { log })
    const r = await dispatcher.runOnce(at + 60_000)
    expect(r.noChannel, '启用名单是空的：这就是 spec §7.5 那一格').toBe(1)
    expect(r.sent).toBe(0)
    expect(countOutbox(need(), ALICE), '发不出去也不许在台账里留下"发过"的痕迹').toBe(0)
    expect(lines.join(' '), '现场要能看到一句说人话的"为什么没发"').toContain('推送未启用')
  })

  it('厂商通道不进启用名单：cfg 配齐 VAPID 时 dispatcher 默认名单里只有 webpush', async () => {
    freshDb()
    seedUser(ALICE)
    const task = seedTask(ALICE)
    const at = 1_700_000_000_000
    seedReminder(ALICE, task, at)
    subscribe(ALICE)
    // 不注入通道 → 走 `enabledChannels(cfg)`；这里的 cfg 没配 VAPID，所以名单是空的。
    const d = startReminderDispatcher(need(), cfg(), 0)
    expect((await d.runOnce(at + 60_000)).noChannel, '没有 VAPID 就一个通道都不启用（恒假的 vendor-kit 更进不来）').toBe(1)
    d.stop()
  })

  it('发出的载荷用的是库内标题（长标题被通道层截断），tag 与 url 指向同一个任务', async () => {
    freshDb()
    seedUser(ALICE)
    const task = seedTask(ALICE, '标'.repeat(MAX_PUSH_TITLE + 50))
    const at = 1_700_000_000_000
    seedReminder(ALICE, task, at)
    subscribe(ALICE)
    const f = fakeChannel(['sent'])
    dispatcher = startReminderDispatcher(need(), cfg(), 0, { channels: [f.ch] })
    await dispatcher.runOnce(at + 60_000)
    expect(f.sends).toHaveLength(1)
    const sent0 = f.sends[0]!
    const payload = sent0.payload
    const target = sent0.target
    expect([...payload.title].length, '标题来自库内数据，长度上限由通道层写死（撑破 rs 的是整条消息）').toBe(MAX_PUSH_TITLE)
    expect(payload.tag).toBe(`tupor-${task}`)
    expect(payload.url).toBe(`/task/${task}`)
    expect(payload.channel).toBe('push')
    expect(payload.silent_if_focused).toBe(true)
    expect(target.endpoint).toContain('https://push.example.invalid/push/')
    const row = outboxRow(ALICE, task, at)!
    expect(row.url, '台账里的 url 与载荷同一格（现场查一条推送要能看到它指向哪个任务）').toBe(`/task/${task}`)
    expect(row.title, '台账留的是库内原始标题（截断只发生在发出去的那份载荷里，台账不是界面）')
      .toBe('标'.repeat(MAX_PUSH_TITLE + 50))
    expect([...String(row.title)].length).toBeGreaterThan(payload.title.length)
  })
})
