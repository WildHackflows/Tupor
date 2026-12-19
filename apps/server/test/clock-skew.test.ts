import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { uuidv7 } from '@tupor/core'
import { startMockAuthCenter } from './helpers/mock-auth-center.js'
import { startTestServer, type TestServer } from './helpers/test-server.js'

/**
 * push 侧的时钟保护（spec §6 明确要求进测试用例；R27-8 = H13 的落地形态）。
 *
 * 两条纪律来自裁决，不是风格问题：
 * 1. **边界一律用注入时钟按 `serverNow ± (24h ∓ 1s)` 构造**（R27-8）。用 `Date.now() - 24*DAY` 造边界时，
 *    服务器的 `serverNow` 只要比它晚几毫秒，`lww.ts:9` 那句 `>` 就把这一行判成 broken → `clock_skew=true`，
 *    那条 `toBe(false)` 恒红 —— 用例红的原因与实现无关，于是它守不住任何东西。
 * 2. **一次请求只取一次 `serverNow`**（R27-8 + Task 10 的 I-2 裁决 / R16）：同一个值同时喂
 *    `decidePush` 与 `writeRow` 的 `effective`。批内逐行取时刻，同一批的两行就落在两个比较基准上。
 *    这条由"会走的时钟"（每调一次就往前走一秒）那两条用例钉：两行的落库基准必须逐字相等、
 *    且等于响应里的 `server_now`；两批之间时刻故意错开，作对照。
 *
 * 注入的是 `AppDeps.now`（Task 17 建的那颗接缝），也就是 `requireAuth` 与会话签发共用的同一颗时钟，
 * 所以这里的登录、发号、比较全都跑在同一个虚拟时刻上。数据库仍是真 better-sqlite3。
 */

const DAY = 86_400_000
const MINUTE = 60_000
/** 一个固定的"服务器此刻"：2023-11-14T22:13:20.000Z，距任何真实时刻都超过 24h，
 *  所以"用 Date.now() 造出来的行"在这里一律是坏时钟 —— 边界用例必须逐字按 SERVER_NOW 摆。 */
const SERVER_NOW = 1_700_000_000_000
const ALICE = '101'

let mock: Awaited<ReturnType<typeof startMockAuthCenter>>
let srv: TestServer
beforeEach(async () => {
  mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
  srv = await startTestServer({
    ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret',
    now: () => SERVER_NOW,
  })
  await srv.login(mock.codeFor('u_alice'))
})
afterEach(async () => {
  const errs = (await Promise.allSettled([srv?.close(), mock?.close()])).filter((r) => r.status === 'rejected')
  if (errs.length) throw errs[0]?.reason
})

type Wire = Record<string, unknown>
const taskRow = (over: Wire = {}): Wire => ({
  id: uuidv7(), user_id: ALICE, list_id: uuidv7(), parent_id: null, title: '任务', note: '',
  due_at: null, all_day: true, priority: 0, done_at: null, sort_order: 1, repeat_rule: null, repeat_from: null,
  rev: 0, client_updated_at: SERVER_NOW, updated_at: SERVER_NOW, deleted_at: null, ...over,
})
/** 一行的"客户端自报时刻"：`updated_at` 跟着走，免得两条校验各报一次错。 */
const at = (t: number, over: Wire = {}): Wire => taskRow({ client_updated_at: t, updated_at: t, ...over })

const pushRows = (server: TestServer, rows: unknown[]) =>
  server.fetchJson('/api/sync/push', { method: 'POST', body: { rows } })
const push = (row: Wire) => pushRows(srv, [{ table: 'tasks', row }])

const effOf = (server: TestServer, id: string): number | undefined =>
  server.db.prepare<[string], { e: number }>(`SELECT effective_updated_at e FROM tasks WHERE id = ?`).get(id)?.e
const titleOf = (server: TestServer, id: string): string | undefined =>
  server.db.prepare<[string], { t: string }>(`SELECT title t FROM tasks WHERE id = ?`).get(id)?.t

describe('时钟边界（±24h，含等号那一格）', () => {
  it('偏差恰好 24h 算正常：clock_skew=false，落库基准就是客户端自报的那个值', async () => {
    for (const skew of [-DAY, DAY]) {
      const row = at(SERVER_NOW + skew)
      const r = await pushRows(srv, [{ table: 'tasks', row }])
      expect(r.status).toBe(200)
      expect(r.body.clock_skew, `恰好 24${skew > 0 ? '超前' : '落后'}：等号那一格属于容忍带内（lww.ts 用的是 >）`).toBe(false)
      expect(r.body.accepted).toHaveLength(1)
      expect(effOf(srv, String(row.id)), '未降级时基准必须逐字等于 client_updated_at').toBe(SERVER_NOW + skew)
    }
  })

  it('超过 24h 一秒（超前与落后两个方向）→ clock_skew=true，落库基准换成服务器接收时刻', async () => {
    for (const skew of [DAY + 1000, -DAY - 1000]) {
      const row = at(SERVER_NOW + skew, { title: skew > 0 ? '超前的设备' : '落后的设备' })
      const r = await pushRows(srv, [{ table: 'tasks', row }])
      expect(r.body.clock_skew, `24h + 1s（${String(skew)}）必须触发保护`).toBe(true)
      expect(r.body.accepted, '保护不拒写：只是不拿客户端自报的值当比较基准').toHaveLength(1)
      expect(r.body.server_now).toBe(SERVER_NOW)
      expect(effOf(srv, String(row.id)), '库里的基准必须是服务器接收时刻，绝不许是客户端那个 24h+ 之外的值')
        .toBe(SERVER_NOW)
    }
  })

  it('一次请求里只要有一行越界就整批标 true，其余行照常接受', async () => {
    const good = at(SERVER_NOW - MINUTE)
    const bad = at(SERVER_NOW + 99 * DAY)
    const r = await pushRows(srv, [{ table: 'tasks', row: good }, { table: 'tasks', row: bad }])
    expect(r.status).toBe(200)
    expect(r.body.clock_skew).toBe(true)
    expect(r.body.accepted).toHaveLength(2)
    expect(effOf(srv, String(good.id)), '正常那一行不许被同批的坏时钟带上').toBe(SERVER_NOW - MINUTE)
    expect(effOf(srv, String(bad.id))).toBe(SERVER_NOW)
  })

  it('被逐行拒绝的那一行也按 serverNow 评时钟，并且不写库；修好内容之后同一台坏时钟设备仍能写进来（H14）', async () => {
    const broken = SERVER_NOW + 400 * DAY
    const row = at(broken, { title: '   ' })
    const r = await push(row)
    expect(r.status, '行级失败只拒那一行').toBe(200)
    expect(r.body.rejected).toHaveLength(1)
    expect(r.body.clock_skew, '坏时钟这件事对被拒的行同样要说出来：客户端据此提示用户，而不是继续自报未来时刻')
      .toBe(true)
    expect(effOf(srv, String(row.id)), '被拒的行一个字节都不许落库').toBeUndefined()

    // 同一台设备（时钟还是坏的）把内容改对之后再推：必须过得去。
    // 如果服务器把客户端自报的未来时刻当过基准，这台设备就会永久压制别人、也被自己的坏时钟永久卡住。
    const fixed = await push(at(broken, { id: String(row.id), title: '改对了' }))
    expect(fixed.body.accepted, '坏时钟设备不至于被永久拒绝：比较基准由服务器重打').toHaveLength(1)
    expect(effOf(srv, String(row.id))).toBe(SERVER_NOW)
    expect(titleOf(srv, String(row.id))).toBe('改对了')
  })
})

describe('serverNow 一次请求只取一次（R27-8 / H13）', () => {
  /** 每调一次就走一秒的时钟：批内多取一次就会在两行的落库基准上留下可见的差。 */
  const ticking = () => {
    const base = Date.now()
    let ticks = 0
    return { base, now: () => base + ++ticks * 1000 }
  }
  let tick: ReturnType<typeof ticking>
  let srv2: TestServer
  beforeEach(async () => {
    tick = ticking()
    srv2 = await startTestServer({
      ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', now: tick.now,
    })
    await srv2.login(mock.codeFor('u_alice'))
  })
  afterEach(async () => { await srv2.close() })

  it('同一批两行的落库基准逐字相同，且等于响应的 server_now；换一批就换一个时刻（对照）', async () => {
    const a = at(tick.base + 400 * DAY)
    const b = at(tick.base + 500 * DAY)
    const r1 = await pushRows(srv2, [{ table: 'tasks', row: a }, { table: 'tasks', row: b }])
    expect(r1.status).toBe(200)
    const s1 = r1.body.server_now as number
    expect(effOf(srv2, String(a.id))).toBe(s1)
    expect(effOf(srv2, String(b.id)), '批内再取一次时刻的话，这一行就会比 server_now 晚一秒').toBe(s1)

    // 故意错开：第二批落在另一个服务器时刻上，两批之间必须能分辨（否则"只取一次"这件事没有观测面）。
    const c = at(tick.base + 600 * DAY)
    const r2 = await pushRows(srv2, [{ table: 'tasks', row: c }])
    const s2 = r2.body.server_now as number
    expect(s2, '注入的时钟每调一次就走一秒：两批之间必须真的错开').not.toBe(s1)
    expect(effOf(srv2, String(c.id))).toBe(s2)
    expect(effOf(srv2, String(a.id)), '上一批的基准不许被这一批带上').toBe(s1)
  })

  it('坏时钟设备写不赢正常设备：超前 400 天的那一行只拿到服务器接收时刻', async () => {
    const wild = at(tick.base + 400 * DAY, { title: '疯时钟写的' })
    const first = await pushRows(srv2, [{ table: 'tasks', row: wild }])
    expect(first.body.accepted).toHaveLength(1)
    const s1 = first.body.server_now as number
    expect(effOf(srv2, String(wild.id)), '降级没发生的话，这里就是那个 400 天之后的值').toBe(s1)

    // 另一台正常设备（同一个账号）随后写入**同一行**：它的时刻在容忍带内、且晚于 s1 → 必须接受。
    const sane = at(s1 + 30 * MINUTE, { id: String(wild.id), title: '正常设备写的' })
    const second = await pushRows(srv2, [{ table: 'tasks', row: sane }])
    expect(second.body.accepted, '保护只保证"疯时钟不会占绝对优势"，而不是让它把过去时刻放大成未来').toHaveLength(1)
    expect(second.body.conflicts).toEqual([])
    expect(effOf(srv2, String(wild.id))).toBe(s1 + 30 * MINUTE)
    expect(titleOf(srv2, String(wild.id))).toBe('正常设备写的')

    // 反面对照：同一行再拿一个更旧的时刻推一次，必须被判冲突（否则上面那条"接受"是恒真的）。
    const stale = at(s1 + MINUTE, { id: String(wild.id), title: '倒回去的' })
    const third = await pushRows(srv2, [{ table: 'tasks', row: stale }])
    expect(third.body.conflicts).toHaveLength(1)
    expect(third.body.accepted).toHaveLength(0)
    expect(titleOf(srv2, String(wild.id))).toBe('正常设备写的')
  })
})
