import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { uuidv7 } from '@tupor/core'
import { startMockAuthCenter } from './helpers/mock-auth-center.js'
import { startTestServer, type TestServer } from './helpers/test-server.js'
import { writeRow } from '../src/repos/items.js'
import { MAX_DELIVERY_ATTEMPTS, countOutbox, findPendingOutbox, insertOutbox } from '../src/repos/push.js'

/**
 * 2c 单位 4 —— `push_outbox` 权威投递台账 + `delivered_at` 的客户端不可写。
 *
 * 这一批用例存在的唯一理由（spec §7.3 / R-P3-5）：**"这条推送发过没有"不能由客户端说**。
 * `reminders` 是同步表，那一列由客户端写、按 LWW 竞争；手机离线时本地那行还是 `delivered_at = NULL`，
 * 同步上来就会把服务器已经发过的推送复活成"没发过"。所以投递真值住在 `push_outbox`
 * 这张客户端碰不到的表里，去重键是 `UNIQUE(user_id, task_id, remind_at, channel)`。
 *
 * 逐条点名的不变量与受害者：
 *
 * 1. 「`insertOutbox` 撞唯一索引时回 `existing` 而不是抛」—— 不变量：dispatcher 每 60 秒一趟，
 *    同一条提醒每趟都出队，撞索引是**常态**。受害者：拿抛不抛错当判据的话，
 *    每一轮都会在这一条上炸掉整轮投递（其它人的提醒一起不发），而 NOT NULL / 外键那类真故障
 *    会被误判成"已经发过了"→ 那条提醒永远不发。
 * 2. 「`channel='push'` 的 `delivered_at` 提交值与库内值不同才拒」—— 不变量：口径窄到"不同"这一格。
 *    受害者（两个方向各有）：写成"出现该字段即拒"会一次红掉**六份既有夹具**
 *    （`me`/`ownership`/`sync-pull`/`sync-push`/`trash` 五个测试 + core 的 `engine-suite`，
 *    它们老实送的是与库内一致的 `null`）；写成"随便改"则离线手机一条 PUT 就把已发的推送复活。
 * 3. 「拒绝的形状是 `{table, id, error}`，中文在 `error` 里，没有 `code`」—— 不变量：
 *    `PushResponse` 是冻结契约（`packages/core/src/sync/protocol.ts`），而且**没有 `ok` 字段**。
 *    受害者：发明一个 `code` 或断一个 `body.ok`，客户端读到的就是 undefined，
 *    而这条活路径（R27-7：只拒那一行，其余照常提交）会变成整批停摆。
 * 4. 「被拒的行不写库、不占 `rev`」—— 受害者：占了号就等于对客户端宣布"这一格有新版本"，
 *    它把水位线推过去之后，那一行在其它设备上永远停在旧值。
 */

const ALICE = '101'
const HOUR = 3_600_000

let mock: Awaited<ReturnType<typeof startMockAuthCenter>>
let srv: TestServer

beforeEach(async () => {
  mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
  srv = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret' })
  await srv.login(mock.codeFor('u_alice'))
})
afterEach(async () => {
  const errs = (await Promise.allSettled([srv?.close(), mock?.close()])).filter((r) => r.status === 'rejected')
  if (errs.length) throw errs[0]?.reason
})

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

type Wire = Record<string, unknown>

/** 一行的线上形状：`delivered_at` 缺省 `null`，与既有六份夹具同一写法（口径 2 的阳性对照靠它）。 */
const reminder = (over: Wire = {}): { table: string; row: Wire } => ({
  table: 'reminders',
  row: {
    id: uuidv7(), user_id: ALICE, task_id: uuidv7(), remind_at: Date.now() + HOUR, delivered_at: null, channel: 'local',
    rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null, ...over,
  },
})

const push = (rows: unknown[]) => srv.fetchJson('/api/sync/push', { method: 'POST', body: { rows } })

const cellOf = (column: string, id: string): unknown =>
  srv.db.prepare<[string], Record<string, unknown>>(`SELECT ${column} AS v FROM reminders WHERE id = ?`).get(id)?.v

/** 用 `writeRow` 直接种一行 push 提醒（R27-1 的播种纪律：不靠端点自己造数据）。 */
function seedReminder(over: Wire = {}): Wire {
  const row: Wire = {
    id: uuidv7(), user_id: ALICE, task_id: uuidv7(), remind_at: Date.now() - 60_000, delivered_at: null, channel: 'push',
    rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null, ...over,
  }
  writeRow(srv.db, 'reminders', ALICE, row, Number(row.client_updated_at), 1)
  return row
}

const outboxOf = (userId: string, taskId: string, remindAt: number, channel = 'push') =>
  srv.db.prepare<[string, string, number, string], Record<string, unknown>>(
    `SELECT id, sent_at, attempts, last_error FROM push_outbox WHERE user_id = ? AND task_id = ? AND remind_at = ? AND channel = ?`,
  ).get(userId, taskId, remindAt, channel)

/* ------------------------------------------------------------------ *
 * 1. 台账的写入语义（仓库层）
 * ------------------------------------------------------------------ */

describe('push_outbox 台账（仓库层）', () => {
  it('同一 (user, task, remind_at, channel) 第二次插回 existing 且不抛，库里仍只有一行；四轴各挪一格都插得进去', () => {
    const base = { user_id: ALICE, reminder_id: 'r-1', task_id: 't-1', remind_at: 1_700_000_000_000, channel: 'push', title: '提醒：买牛奶', url: '/task/t-1', now: 1_700_000_000_000 }
    const first = insertOutbox(srv.db, base)
    expect(first.created, '第一条必须是新插的').toBe(true)
    const second = insertOutbox(srv.db, { ...base, reminder_id: 'r-2' })
    expect(second.created, '撞唯一索引是常态：dispatcher 每 60 秒都会走到这一格').toBe(false)
    expect(second.row.id, '撞索引之后交回的必须是**原来那一行**，不是新 uuid（否则 dispatcher 会往一个不存在的台账行上写 sent_at）')
      .toBe(first.row.id)
    expect(countOutbox(srv.db, ALICE), '去重键一模一样就是这一行，多一行就是给同一个人发两遍').toBe(1)

    // 四轴各挪一格都必须插得进去：唯一索引少写任何一轴都会在这里红（而那种写法会让同一任务的
    // 第二条提醒永远发不出去，或把两个人的台账并成一行）。
    for (const [label, over] of [
      ['换用户', { user_id: 'other' }],
      ['换任务', { task_id: 't-2' }],
      ['换提醒时刻', { remind_at: 1_700_000_003_600 }],
      ['换通道', { channel: 'email' }],
    ] as const) {
      expect(insertOutbox(srv.db, { ...base, ...over }).created, `只换「${label}」的那一条必须插得进去`).toBe(true)
    }
    // ALICE 名下三格（换用户的那一条落在别人名下）：`countOutbox` 的归属过滤同一条纪律在这里也得成立。
    expect(countOutbox(srv.db, ALICE), 'ALICE 名下应有：原始一行 + 换任务 + 换时刻 + 换通道（去重键一模一样的那一次不算第二行）').toBe(4)
    expect(countOutbox(srv.db, 'other'), '换 user_id 的那一条必须落在别人名下，不许并到 ALICE 这里').toBe(1)
  })

  it('台账里 sent_at 为空且 attempts 未到上限的行才是"待发"：发过的与放弃的都不许再被取出来', () => {
    const mk = (n: number, remindAt: number) => insertOutbox(srv.db, {
      user_id: ALICE, reminder_id: `r-${String(n)}`, task_id: `t-${String(n)}`, remind_at: remindAt,
      channel: 'push', title: 'x', url: null, now: remindAt,
    }).row
    const pending = mk(1, 1_700_000_000_000)
    const sent = mk(2, 1_700_000_001_000)
    const exhausted = mk(3, 1_700_000_002_000)
    const overLimit = mk(4, 1_700_000_003_000)
    srv.db.prepare<[number, string]>(`UPDATE push_outbox SET sent_at = ? WHERE id = ?`).run(1_700_000_009_000, sent.id)
    srv.db.prepare<[number, string]>(`UPDATE push_outbox SET attempts = ? WHERE id = ?`).run(MAX_DELIVERY_ATTEMPTS, exhausted.id)
    srv.db.prepare<[number, string]>(`UPDATE push_outbox SET attempts = ? WHERE id = ?`).run(MAX_DELIVERY_ATTEMPTS + 3, overLimit.id)

    const ids = findPendingOutbox(srv.db, MAX_DELIVERY_ATTEMPTS).map((r) => r.id)
    expect(ids, '没发出去的必须还在名单上，否则一次网络抖动就把它永久吞掉').toContain(pending.id)
    expect(ids, 'sent_at 有值 = 台账已经记账，再取就是重复推送').not.toContain(sent.id)
    expect(ids, 'attempts 到达上限就放弃（不无限重试打邻居服务器）').not.toContain(exhausted.id)
    expect(ids).not.toContain(overLimit.id)
  })
})

/* ------------------------------------------------------------------ *
 * 2-4. `delivered_at` 的客户端不可写（走真 /api/sync/push）
 * ------------------------------------------------------------------ */

describe('POST /api/sync/push 的 delivered_at 闸门（R-P3-5：真值在台账，不在这一列）', () => {
  it('push 行：提交值与库内值不同 → 该行进 rejected，形状是 {table,id,error} 且中文，库里原样不动', async () => {
    const stored = seedReminder({ delivered_at: null })
    const id = String(stored.id)
    const r = await push([{ table: 'reminders', row: { ...stored, delivered_at: Date.now() } }])
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.accepted, '被拒的那一行不许算提交').toHaveLength(0)
    expect(r.body.rejected).toHaveLength(1)
    const rej = r.body.rejected[0]
    expect(Object.keys(rej).sort(), 'rejected 的形状是 {table,id,error}：没有 code，也不许发明 IMMUTABLE_FIELD').toEqual(['error', 'id', 'table'])
    expect(rej.table).toBe('reminders')
    expect(rej.id).toBe(id)
    expect(/[一-龥]/.test(String(rej.error)), `拒绝理由必须是给用户看的中文：${String(rej.error)}`).toBe(true)
    expect(r.body.ok, 'PushResponse 根本没有 ok 字段（断它是 undefined 的用例等于没断）').toBeUndefined()
    expect(cellOf('delivered_at', id), '被拒的提交绝不许落到那一列里').toBeNull()
  })

  it('push 行：提交值与库内值相同（两边都是 null）就受理 —— 六份既有夹具靠的就是这一格', async () => {
    const stored = seedReminder({ delivered_at: null })
    const r = await push([{ table: 'reminders', row: { ...stored, title_ignored: undefined, remind_at: Number(stored.remind_at) } }])
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.rejected, '把闸门写成"出现该字段即拒"会一次红掉六份老实送 delivered_at: null 的夹具').toHaveLength(0)
    expect(r.body.accepted).toHaveLength(1)
  })

  it('push 行的另一个方向也拒：离线手机把已经记过账的 delivered_at 清回 null（这正是"复活已发推送"那一拳）', async () => {
    const stored = seedReminder({ delivered_at: 1_700_000_000_500 })
    expect(cellOf('delivered_at', String(stored.id)), '前置：库内这一格有值').toBe(1_700_000_000_500)
    const r = await push([{ table: 'reminders', row: { ...stored, delivered_at: null } }])
    expect(r.body.rejected, '清回 null 与"改了值"是同一件事，必须同样被拒').toHaveLength(1)
    expect(/[一-龥]/.test(String(r.body.rejected[0].error))).toBe(true)
    expect(cellOf('delivered_at', String(stored.id)), '复活失败：库里的值一格都没动').toBe(1_700_000_000_500)
  })

  it('local 通道不受这条约束（那是端上自己的闹钟事实，端上另有 notified_keys）', async () => {
    const stored = seedReminder({ channel: 'local', delivered_at: null })
    const stamp = Date.now()
    const r = await push([{ table: 'reminders', row: { ...stored, delivered_at: stamp } }])
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.rejected, '把这条约束扩到 local 通道 = 端上再也记不了"我响过了"').toHaveLength(0)
    expect(r.body.accepted).toHaveLength(1)
    expect(cellOf('delivered_at', String(stored.id))).toBe(stamp)
  })

  it('被拒的那一行不占 rev：同一批里后一行的序号就是 1', async () => {
    const stored = seedReminder({ delivered_at: null })
    const tampered = reminder({ channel: 'push', delivered_at: Date.now() })
    const okRow = reminder({ channel: 'local' })
    const r = await push([{ table: 'reminders', row: { ...stored, delivered_at: 999_000 } }, tampered, okRow])
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const accepted = r.body.accepted as Array<{ id: string; rev: number }>
    expect(accepted.map((x) => x.id), '同批里守法的行照常提交（R27-7：rejected 是活路径，只拒那一行）')
      .toEqual([String(okRow.row.id)])
    expect(accepted[0]?.rev, '被拒的两行都不许消耗序号：占了号就是对客户端宣布"这格有新版本"，水位线推过去之后它永远停在旧值').toBe(1)
    expect(r.body.rejected).toHaveLength(2)
    expect(outboxOf(ALICE, String(tampered.row.task_id), Number(tampered.row.remind_at)), '被拒的行绝不许顺带写一条台账').toBeUndefined()
  })

  it('闸门也管 channel=email 的行：台账由邮件扫描器写，客户端不能把它复活成未发', async () => {
    // 2026-11 并流时口径扩宽（P2 R-P2-9）：email 那一档现在有投递方（服务端扫描器），
    // `delivered_at` 就是它"发过没有"的唯一台账；客户端推上来的 NULL 会变成重复邮件。
    // 判据仍是"提交值与库内值不同才拒"，所以守法客户端交同一个值照样通过。
    const stored = seedReminder({ channel: 'email', delivered_at: 456 })
    const tampered = await push([{ table: 'reminders', row: { ...stored, delivered_at: 123 } }])
    expect(tampered.body.rejected, '把 email 的 delivered_at 改小应当被拒').toHaveLength(1)
    expect(tampered.body.accepted).toHaveLength(0)

    const same = await push([{ table: 'reminders', row: { ...stored, delivered_at: 456 } }])
    expect(same.body.rejected, '提交值与库内值一致时不许拒（拒它就是没有语义依据的窄口子）').toHaveLength(0)
    expect(same.body.accepted).toHaveLength(1)
  })

  it('闸门不管 channel=local 的行：没有投递方，delivered_at 只是界面提示', async () => {
    const stored = seedReminder({ channel: 'local', delivered_at: null })
    const r = await push([{ table: 'reminders', row: { ...stored, delivered_at: 123 } }])
    expect(r.body.rejected, 'local 那一档没有服务器台账，不该被这条约束拦').toHaveLength(0)
    expect(r.body.accepted).toHaveLength(1)
  })
})
