import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  ALLOWED_COLUMNS, MAX_PAGE, SYNCED_TABLES, stripServerOnly, uuidv7,
  type PullResponse, type SyncedTable, type SyncRow,
} from '@tupor/core'
import { startMockAuthCenter } from './helpers/mock-auth-center.js'
import { startTestServer, type TestServer } from './helpers/test-server.js'
import { nextRev, rowColumns, writeRow } from '../src/repos/items.js'

/**
 * Task 19 后半段：`GET /api/sync/pull` —— 增量拉取（spec §6 第 2 步「返回 rev > since 的行，含墓碑」）。
 * 前半段（push）的用例在 `sync-push.test.ts`，这里只写 pull 这一侧。
 *
 * 这一批用例各自钉住一条会出线上事故的纪律：
 * - **H20 / R27-12**：分页读法住在 `repos/items.ts`（带 `user_id = ?` + `rev > ?` + `LIMIT ?` +
 *   只出白名单列）。结构守卫拦不住 `SELECT * FROM ${table}`（插值的表名不在 120 字符窗口里），
 *   所以"只出白名单列"靠下面那条**逐表比较列序**的用例，不靠运气。
 * - **`effective_updated_at` 必须下发**：客户端 `stripServerOnly()` 要在落库前把它剥掉，而它本身是
 *   下一轮 LWW 的比较基准。漏了这一列，两台时钟不一致的设备会拿 `client_updated_at` 自己比，永久分叉。
 * - **`rev` 允许空洞**（配额回滚、被存储约束打回的行都会消耗序号）：分页只能假设"单调"，
 *   不许假设"连续" —— 所以有一条真造空洞的走页用例。
 * - **`has_more` 与 `next_rev` 能被客户端当水位线用**：`engine.ts:347-352` 的循环是
 *   「`next_rev > since` 才推进、`has_more` 为真就再跳」，两者同时不成立就是原地打转撞 `PAGE_GUARD`。
 * - **表集合 = `SYNCED_TABLES` 一张不漏**（brief Step 4 第 1 条）：漏一张 = 那张表的删除永远同步不下来。
 * - **R27-11 / H29**：未登录与垃圾凭据一律 401 + `AUTH_EXPIRED`（与 push 同一条 `requireAuth` 出口）。
 *
 * 不 mock 数据库（真 better-sqlite3 临时文件库），不 stub SSO；种库走 `repos/items.ts` 的 `writeRow`
 * + `nextRev`（R27-1 的播种纪律），只有需要验"push 写进去的东西能不能被 pull 读回来"时才打 push。
 */

const ALICE = '101'
const ROOT = '1'
const HOUR = 3_600_000
const DAY = 86_400_000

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
 * 夹具与观测面
 * ------------------------------------------------------------------ */

type Wire = Record<string, unknown>
type Entry = { table: SyncedTable; row: Wire }

const taskRow = (user = ALICE, over: Wire = {}): Wire => ({
  id: uuidv7(), user_id: user, list_id: uuidv7(), parent_id: null, title: '任务', note: '',
  due_at: null, all_day: true, priority: 0, done_at: null, sort_order: 1024, repeat_rule: null, repeat_from: null,
  rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null, ...over,
})
const listRow = (user = ALICE, over: Wire = {}): Wire => ({
  id: uuidv7(), user_id: user, name: `L-${uuidv7()}`, color: '#3366ff', icon: 'list', sort_order: 1, archived_at: null,
  rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null, ...over,
})
const tagRow = (user = ALICE, over: Wire = {}): Wire => ({
  id: uuidv7(), user_id: user, name: `g-${uuidv7()}`, color: '#ff8800',
  rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null, ...over,
})
const linkRow = (user: string, task_id: string, tag_id: string, over: Wire = {}): Wire => ({
  id: `${task_id}|${tag_id}`, user_id: user, task_id, tag_id,
  rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null, ...over,
})
const reminderRow = (user: string, task_id: string, over: Wire = {}): Wire => ({
  id: uuidv7(), user_id: user, task_id, remind_at: Date.now() + HOUR, delivered_at: null, channel: 'local',
  rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null, ...over,
})
/** 日程（2026-12-16）：不引用任何别的行，所以不需要 task/list 的 id。 */
const eventRow = (user = ALICE, over: Wire = {}): Wire => ({
  id: uuidv7(), user_id: user, uid: `uid-${uuidv7()}`, title: '会', note: '', location: '',
  start_at: Date.now() + HOUR, end_at: Date.now() + 2 * HOUR, all_day: false,
  source: 'local', calendar_name: '个人', remind_minutes: null, android_event_id: null,
  rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null, ...over,
})

/** 六张表各一行（`task_tags` / `reminders` 引用前两张的 id）：表集合与列白名单的对照组。 */
function oneRowPerTable(user = ALICE): Entry[] {
  const t = taskRow(user)
  const g = tagRow(user)
  return [
    { table: 'tasks', row: t },
    { table: 'lists', row: listRow(user) },
    { table: 'tags', row: g },
    { table: 'task_tags', row: linkRow(user, String(t.id), String(g.id)) },
    { table: 'reminders', row: reminderRow(user, String(t.id)) },
    { table: 'calendar_events', row: eventRow(user) },
  ]
}

const push = (rows: Entry[]) => srv.fetchJson('/api/sync/push', { method: 'POST', body: { rows } })
const pull = (query = 'since=0', init: Parameters<typeof srv.fetchJson>[1] = {}) =>
  srv.fetchJson(`/api/sync/pull?${query}`, init)

/**
 * 把响应体收成 `PullResponse`：基座的 `body` 是 JSON 解出来的，取值处需要一次形态收窄，
 * 而不是把 `any` 写进类型标注（Global Constraints）。收不出来的形状一律抛错 —— 让"响应不是
 * PullResponse"红在用例里，而不是后面某一句 `undefined.length`。
 */
function pageOf(body: unknown): PullResponse {
  if (body === null || typeof body !== 'object') throw new Error(`响应体不是对象：${String(JSON.stringify(body))}`)
  const b = body as Record<string, unknown>
  if (!Array.isArray(b.rows)) throw new Error(`rows 不是数组：${String(JSON.stringify(b.rows))}`)
  if (typeof b.next_rev !== 'number' || typeof b.has_more !== 'boolean') {
    throw new Error(`PullResponse 的形状不对：${String(JSON.stringify(body))}`)
  }
  return { rows: b.rows as SyncRow[], next_rev: b.next_rev, has_more: b.has_more }
}

const revsOf = (p: PullResponse): number[] => p.rows.map((r) => Number(r.row.rev))
const keysOf = (p: PullResponse): string[] => p.rows.map((r) => `${String(r.table)}|${String(r.row.id)}`)

/** 直接数库：客户端说什么不算，库里有多少行才算。 */
const countAll = (table: SyncedTable): number =>
  srv.db.prepare<[], { c: number }>(`SELECT COUNT(*) c FROM ${table}`).get()!.c

/** 用仓库层种行：`rev` 一律由 `nextRev` 现场发号，于是空洞与真实 push 完全同形。 */
function seed(entries: Entry[], user = ALICE): number[] {
  const revs: number[] = []
  srv.db.transaction(() => {
    for (const e of entries) {
      const rev = nextRev(srv.db, user)
      revs.push(rev)
      writeRow(srv.db, e.table, user, e.row, Date.now(), rev)
    }
  })()
  return revs
}

/** 按页走完整个增量（客户端 `pullAll` 的同形循环），顺带验它依赖的那条不变量。 */
async function walk(queryLimit: string | null): Promise<{ keys: string[]; pages: number; last: PullResponse }> {
  const keys: string[] = []
  let since = 0
  let pages = 0
  let last: PullResponse = { rows: [], next_rev: 0, has_more: false }
  for (;;) {
    pages++
    // 客户端的 PAGE_GUARD 是 200 跳；这里给一个更小的数：走不完就是 bug，让它红而不是挂住。
    expect(pages, '分页没收敛：某一跳的 has_more/next_rev 组合让客户端原地打转').toBeLessThanOrEqual(50)
    const p = pageOf((await pull(`since=${String(since)}${queryLimit ?? ''}`)).body)
    // 客户端只在这两个字段上推进水位线，所以这条不变量必须对**每一跳**成立。
    expect(p.rows.length, '一页绝不许多给行').toBeLessThanOrEqual(MAX_PAGE)
    if (p.has_more) {
      expect(p.next_rev, `has_more 为真时水位线必须前进（第 ${String(pages)} 页）`).toBeGreaterThan(since)
      expect(p.rows.length, 'has_more 为真却不交出任何行 = 凭空跳过数据').toBeGreaterThan(0)
    }
    keys.push(...keysOf(p))
    since = p.next_rev
    last = p
    if (!p.has_more) break
  }
  return { keys, pages, last }
}

/* ------------------------------------------------------------------ *
 * 形状与首屏
 * ------------------------------------------------------------------ */

describe('GET /api/sync/pull —— 响应形状与首屏', () => {
  it('空账号：rows 空、has_more=false、next_rev 原样等于 since，响应体恰好三个键', async () => {
    const r = await pull('since=0')
    expect(r.status, '端点没挂上就是 404+SERVER，这条必须红在状态码上').toBe(200)
    expect(Object.keys(r.body).sort(), 'PullResponse 是冻结契约：不许多带也不许少带').toEqual(['has_more', 'next_rev', 'rows'])
    const p = pageOf(r.body)
    expect(p.rows).toEqual([])
    expect(p.has_more).toBe(false)
    expect(p.next_rev, '没有增量时水位线不许凭空推进：推进它就等于把还没下发的行跳过').toBe(0)

    // 不带 since = 首屏（客户端第一次登录、本地水位线还不存在时就是这个形态）。
    const bare = pageOf((await srv.fetchJson('/api/sync/pull')).body)
    expect(bare.rows).toEqual([])
    expect(bare.next_rev).toBe(0)
    expect(bare.has_more).toBe(false)
  })

  it('六张同步表一张不漏：pull 的表集合与 SYNCED_TABLES 完全一致（漏一张=那张表的删除永远同步不下来）', async () => {
    const entries = oneRowPerTable()
    expect((await push(entries)).body.accepted).toHaveLength(entries.length)

    const p = pageOf((await pull()).body)
    expect(p.rows, '六张表各一行，pull 必须一张不少地给回来').toHaveLength(6)
    expect([...new Set(p.rows.map((r) => r.table))].sort(), '表集合必须逐字等于 core 的 SYNCED_TABLES')
      .toEqual([...SYNCED_TABLES].sort())
    for (const table of SYNCED_TABLES) {
      expect(p.rows.filter((r) => r.table === table), `${table} 这一张在 pull 的读法里被漏掉了`)
        .toHaveLength(1)
    }
    expect(p.has_more).toBe(false)
    expect(p.next_rev).toBe(6)
  })

  it('每一行的列集合逐字等于服务器白名单，并带 effective_updated_at（客户端 stripServerOnly 的契约）', async () => {
    const stamp = Date.now() - HOUR
    const entries = oneRowPerTable()
    for (const e of entries) await push([{ table: e.table, row: { ...e.row, client_updated_at: stamp, updated_at: stamp } }])

    const p = pageOf((await pull()).body)
    expect(p.rows).toHaveLength(6)
    for (const r of p.rows) {
      const row: Wire = r.row
      expect(Object.keys(row), `${r.table}：列序必须逐字等于 rowColumns（写成 SELECT * 就在这一格红）`)
        .toEqual(rowColumns(r.table))
      expect(row.effective_updated_at, `${r.table}：缺了这一列，采纳服务器版本的设备下一轮还是输`)
        .toBe(stamp)
      // 客户端那一侧的实际读法：剥掉服务器独占列之后必须正好剩下 core 的白名单，一列不多一列不少。
      expect(Object.keys(stripServerOnly(row)).sort(), r.table).toEqual([...ALLOWED_COLUMNS[r.table]].sort())
    }
    expect(Object.keys(p.rows[0]!.row), '本地专用列绝不该从服务器漏出去').not.toContain('_dirty')
  })

  it('疯时钟那一行下发的是服务器认的基准，不是客户端自报的 client_updated_at', async () => {
    const crazy = taskRow(ALICE, { client_updated_at: Date.now() + 400 * DAY })
    expect((await push([{ table: 'tasks', row: crazy }])).body.clock_skew).toBe(true)

    const row = pageOf((await pull()).body).rows[0]!.row
    expect(Number(row.client_updated_at), '自报值原样带回去，服务器不偷偷改写客户端给的列').toBe(Number(crazy.client_updated_at))
    expect(Math.abs(Number(row.effective_updated_at) - Date.now()), '但比较基准是降级后的服务器接收时刻')
      .toBeLessThan(60_000)
  })
})

/* ------------------------------------------------------------------ *
 * 增量、空洞与墓碑
 * ------------------------------------------------------------------ */

describe('增量与水位线：rev > since 的行（含墓碑）', () => {
  it('rev > since：新行只在下一跳出现，空增量一次都不重发', async () => {
    const first = [
      { table: 'tasks' as const, row: taskRow(ALICE, { title: 'a' }) },
      { table: 'tasks' as const, row: taskRow(ALICE, { title: 'b' }) },
      { table: 'tasks' as const, row: taskRow(ALICE, { title: 'c' }) },
    ]
    expect((await push(first)).body.accepted).toHaveLength(3)

    const p0 = pageOf((await pull()).body)
    expect(revsOf(p0), '按 rev 升序：客户端拿最后一个当水位线').toEqual([1, 2, 3])
    expect(p0.next_rev).toBe(3)
    expect(p0.has_more).toBe(false)

    const later = [
      { table: 'lists' as const, row: listRow(ALICE, { name: 'L-新的' }) },
      { table: 'tasks' as const, row: taskRow(ALICE, { title: 'd' }) },
    ]
    expect((await push(later)).body.accepted).toHaveLength(2)

    const p1 = pageOf((await pull('since=3')).body)
    expect(keysOf(p1).sort(), '去掉 rev > ? 就会把上面三行也重发一遍')
      .toEqual(later.map((e) => `${e.table}|${String(e.row.id)}`).sort())
    expect(revsOf(p1)).toEqual([4, 5])
    expect(p1.next_rev).toBe(5)

    const p2 = pageOf((await pull('since=5')).body)
    expect(p2.rows, '水位线之后的空增量必须是空页').toEqual([])
    expect(p2.next_rev, '空页返回的 next_rev 必须等于送进来的 since').toBe(5)
    expect(p2.has_more).toBe(false)
  })

  it('rev 允许有空洞（配额回滚会留洞）：走页只认单调，不认连续，一行都不许被吞', async () => {
    // 真实形态：2~6 与 8~99 这些序号被"发出去又被回滚"的行消耗掉了（`items.ts` 的 `nextRev` 注释）。
    srv.db.transaction(() => {
      for (const [rev, title] of [[1, 'a'], [2, 'b'], [7, 'c'], [100, 'd']] as const) {
        writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { title }), 1, rev)
      }
    })()
    expect(countAll('tasks')).toBe(4)

    const walked = await walk('&limit=1')
    expect(walked.keys, '空洞不能吞掉任何一行，也不能把同一行发两次').toHaveLength(4)
    const seen = await pull('since=0&limit=1000')
    expect(revsOf(pageOf(seen.body))).toEqual([1, 2, 7, 100])
    expect(pageOf(seen.body).next_rev, '水位线取本页最大 rev，不是"连续到的那一格"').toBe(100)
    expect(pageOf(seen.body).has_more).toBe(false)
  })

  it('墓碑必须下发，并与活行混在同一页里（spec §6 第 2 步「含墓碑」）', async () => {
    const keep = taskRow(ALICE, { title: '留着' })
    const gone = taskRow(ALICE, { title: '删掉' })
    expect((await push([{ table: 'tasks', row: keep }, { table: 'tasks', row: gone }])).body.accepted).toHaveLength(2)

    const del = await push([{ table: 'tasks', row: { ...gone, deleted_at: Date.now() + 1000, client_updated_at: Date.now() + 1000, updated_at: Date.now() + 1000 } }])
    expect(del.body.accepted).toHaveLength(1)
    const delRev = Number(del.body.accepted[0].rev)

    const all = pageOf((await pull()).body)
    expect(all.rows).toHaveLength(2)
    const tomb = all.rows.find((r) => String(r.row.id) === String(gone.id))
    expect(tomb, '墓碑被滤掉 = 另一端删掉的东西在这台设备上永远复活').toBeDefined()
    expect(tomb!.row.deleted_at).not.toBeNull()
    expect(all.rows.filter((r) => r.row.deleted_at === null), '活行也必须在同一页里').toHaveLength(1)

    // 增量那一跳同样要带得动墓碑（客户端就是靠这一跳收到"删除"这件事的）。
    const inc = pageOf((await pull(`since=${String(delRev - 1)}`)).body)
    expect(keysOf(inc)).toContain(`tasks|${String(gone.id)}`)
    expect(inc.rows.find((r) => String(r.row.id) === String(gone.id))!.row.deleted_at, '墓碑的 rev 也参与增量').not.toBeNull()

    // 墓碑之后没有新东西：再一跳必须是空页。
    expect(pageOf((await pull(`since=${String(delRev)}`)).body).rows).toEqual([])
  })
})

/* ------------------------------------------------------------------ *
 * 归属与鉴权
 * ------------------------------------------------------------------ */

describe('pull 的归属与鉴权', () => {
  it('未登录与垃圾凭据一律 401 + AUTH_EXPIRED，绝不 INVALID_ROW、绝不 404/500（R27-11 / H29）', async () => {
    const anon = await pull('since=0', { cookie: '' })
    expect(anon.status).toBe(401)
    expect(Object.keys(anon.body.error).sort()).toEqual(['code', 'message'])
    expect(anon.body.error.code, '写成 INVALID_ROW 会让引擎抢在 401 分支之前置 blocked:invalid 永久墙').toBe('AUTH_EXPIRED')
    expect(anon.body.error.code).not.toBe('INVALID_ROW')
    expect(/[一-龥]/.test(String(anon.body.error.message)), String(anon.body.error.message)).toBe(true)
    expect(anon.body.rows, '401 的错误体里不许混进数据面字段').toBeUndefined()

    for (const junk of ['', 'not.a.jwt', 'a.b.c']) {
      const r = await pull('since=0', { cookie: '', headers: { Authorization: `Bearer ${junk}` } })
      expect(r.status, junk).toBe(401)
      expect(r.body.error.code, junk).toBe('AUTH_EXPIRED')
    }
  })

  it('同一个库里的第二个账号：pull 只出登录者自己的行，别人的活行与墓碑一条都不漏', async () => {
    const aliceTask = taskRow(ALICE, { title: 'alice 的' })
    expect((await push([{ table: 'tasks', row: aliceTask }, { table: 'tasks', row: taskRow(ALICE, { title: 'alice 的 2' }) }])).body.accepted)
      .toHaveLength(2)
    const atMatch = /(?:^|; )tupor_at=([^;]*)/.exec(srv.cookie)
    expect(atMatch, 'cookie jar 里应当有 tupor_at').not.toBeNull()
    const aliceAt = decodeURIComponent(String(atMatch![1]))

    // 同一个库、同一个服务器里种第二个账号（R27-2：另开一台服务器测的是"两个互不相干的库"那句废话）。
    await srv.login(mock.codeFor('u_root'))
    const rootTask = taskRow(ROOT, { title: 'root 的' })
    expect((await push([{ table: 'tasks', row: rootTask }, { table: 'lists', row: listRow(ROOT, { name: 'root 的清单' }) }])).body.accepted)
      .toHaveLength(2)
    // 前置：库里确实有两个人的行，而且**两个人的首行 rev 同为 1**（`nextRev` 一人一个计数器）。
    // 少了这个前置，下面的隔离断言可能只是在验"rev 顺序碰巧错开"，去掉 user_id 过滤照样绿。
    expect(countAll('tasks'), '前置：两个人各持有任务行').toBe(3)
    expect(srv.db.prepare<[], { c: number }>(`SELECT COUNT(*) c FROM tasks WHERE rev = 1`).get()!.c,
      '前置：两个账号的行必须共用同一个 rev 值').toBe(2)

    const asRoot = pageOf((await pull()).body)
    expect(asRoot.rows).toHaveLength(2)
    expect(asRoot.rows.every((r) => String(r.row.user_id) === ROOT), 'root 读到了 alice 的行').toBe(true)
    expect([...new Set(asRoot.rows.map((r) => r.table))].sort()).toEqual(['lists', 'tasks'])
    expect(asRoot.next_rev, 'root 的水位线只数他自己的 2 行').toBe(2)

    // alice 用换 jar 之前那枚 AT 接着读：只看见自己的两行，不被 root 的号推进水位线。
    const asAlice = pageOf((await pull('since=0', { cookie: '', headers: { Authorization: `Bearer ${aliceAt}` } })).body)
    expect(asAlice.rows).toHaveLength(2)
    expect(asAlice.rows.every((r) => String(r.row.user_id) === ALICE), 'alice 读到了 root 的行').toBe(true)
    expect(asAlice.next_rev).toBe(2)

    // 别人的墓碑也不漏：root 删掉自己那一行，alice 的一跳里不许出现那条墓碑。
    await push([{ table: 'tasks', row: { ...rootTask, deleted_at: Date.now(), client_updated_at: Date.now() + 1000, updated_at: Date.now() + 1000 } }])
    expect(countAll('tasks'), '前置：root 的那一行变成了墓碑，行还在库里').toBe(3)
    const aliceAfterDelete = pageOf((await pull('since=0', { cookie: '', headers: { Authorization: `Bearer ${aliceAt}` } })).body)
    expect(aliceAfterDelete.rows).toHaveLength(2)
    expect(aliceAfterDelete.rows.every((r) => r.row.deleted_at === null), 'root 的墓碑被下发给了 alice').toBe(true)
    expect(aliceAfterDelete.rows.every((r) => String(r.row.user_id) === ALICE)).toBe(true)
  })

  it('注销之后，手上那枚旧 AT 再打 pull 得 401（不是"空增量"，用户看到的是账号已注销）', async () => {
    expect((await push([{ table: 'tasks', row: taskRow() }])).body.accepted).toHaveLength(1)
    expect(pageOf((await pull()).body).rows, '前置：注销前这一行读得到').toHaveLength(1)

    const atMatch = /(?:^|; )tupor_at=([^;]*)/.exec(srv.cookie)
    expect(atMatch, 'cookie jar 里应当有 tupor_at').not.toBeNull()
    const oldAt = decodeURIComponent(String(atMatch![1]))

    expect((await srv.fetchJson('/api/me', { method: 'DELETE' })).status).toBe(200)
    const after = await pull('since=0', { cookie: '', headers: { Authorization: `Bearer ${oldAt}` } })
    // R27-4 / R29-4：只断"库里没残留"是不够的 —— 注销之后 15 分钟内那枚 AT 的签名仍然有效，
    // 关掉它的必须是"会话行已吊销"与"用户行已删除"这两道门。回 200 空增量的话，用户看到的是"同步坏了"。
    expect(after.status).toBe(401)
    expect(after.body.error.code).toBe('AUTH_EXPIRED')
    expect(after.body.rows).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ *
 * 参数闸门：非法 since 是 400，不是 500，也不是兜底成 0
 * ------------------------------------------------------------------ */

describe('pull 的参数闸门', () => {
  it('since 非法（非数字 / 负数 / 小数 / 空串 / 超大 / 重复键）→ 400 + 中文错误体，绝不动库', async () => {
    expect((await push([{ table: 'tasks', row: taskRow() }])).body.accepted).toHaveLength(1)
    const seqBefore = srv.db.prepare<[string], { n: number }>(`SELECT next_rev n FROM user_seq WHERE user_id = ?`).get(ALICE)!.n

    const bad = ['abc', '-1', '1.5', '', ' ', '+1', '1e3', 'NaN', 'Infinity', '0x10', '99999999999999999999999', '1;DROP']
    for (const raw of bad) {
      const r = await pull(`since=${encodeURIComponent(raw)}`)
      expect(r.status, `since=${raw}`).toBe(400)
      expect(Object.keys(r.body.error).sort(), `since=${raw}`).toEqual(['code', 'message'])
      expect(r.body.error.code, `since=${raw}`).toBe('INVALID_ROW')
      expect(/[一-龥]/.test(String(r.body.error.message)), `since=${raw}：${String(r.body.error.message)}`).toBe(true)
      expect(r.body.rows, `since=${raw}：错误体不许混进数据字段`).toBeUndefined()
    }
    // 重复键会被 qs 解成数组：同样必须是 400，绝不能拿 `['1','2']` 去比 SQL。
    const dup = await pull('since=1&since=2')
    expect(dup.status).toBe(400)
    expect(dup.body.error.code).toBe('INVALID_ROW')

    expect(countAll('tasks'), '被拒的那一发一个字节都不该动').toBe(1)
    expect(srv.db.prepare<[string], { n: number }>(`SELECT next_rev n FROM user_seq WHERE user_id = ?`).get(ALICE)!.n).toBe(seqBefore)

    // 合法形态逐一收得下（边界含闭区间两端）。库里那一行的 rev 是 1，所以 since≥1 就是空增量。
    expect(pageOf((await pull('since=0')).body).next_rev).toBe(1)
    for (const ok of ['1', '3', String(Number.MAX_SAFE_INTEGER)]) {
      const r = await pull(`since=${ok}`)
      expect(r.status, `since=${ok}`).toBe(200)
      expect(pageOf(r.body).rows, `since=${ok} 之后没有新行`).toEqual([])
      expect(pageOf(r.body).next_rev, `合法的水位线必须原样推进，不许被兜底成 0`).toBe(Number(ok))
    }
  })

  it('limit 只是提示：非法退回默认页大小，合法值夹进 [1, MAX_PAGE]，一页永远不超 MAX_PAGE', async () => {
    const entries = oneRowPerTable()
    expect((await push(entries)).body.accepted).toHaveLength(6)

    const one = pageOf((await pull('since=0&limit=1')).body)
    expect(one.rows).toHaveLength(1)
    expect(one.has_more, '还有五行没发，has_more 必须为真').toBe(true)

    expect(pageOf((await pull('since=0&limit=0')).body).rows.length, '0 被夹成 1，而不是"零行 + has_more=true"的死循环').toBe(1)
    for (const junk of ['abc', '-3', '1.5', '99999999999999999999999']) {
      const p = pageOf((await pull(`since=0&limit=${encodeURIComponent(junk)}`)).body)
      expect(p.rows.length, `limit=${junk} 应当退回默认页而不是报错`).toBe(6)
      expect(p.has_more).toBe(false)
    }
    const huge = pageOf((await pull('since=0&limit=999999')).body)
    expect(huge.rows.length, '超过 MAX_PAGE 的请求被夹到 MAX_PAGE').toBeLessThanOrEqual(MAX_PAGE)
    expect(huge.rows).toHaveLength(6)
  })
})

/* ------------------------------------------------------------------ *
 * 真造超过一页的行
 * ------------------------------------------------------------------ */

describe('分页：一页装不下的极端首屏', () => {
  it('1200 行跨六张表：默认页大小逐页走到 has_more=false，一次不多一次不少、水位线严格单调', async () => {
    // 交错布点：六张表轮转消耗序号，于是"页边界"必然切在几张表的中间（这正是最容易被写错的形态）。
    const counts: Record<SyncedTable, number> = { tasks: 700, lists: 200, tags: 150, reminders: 100, task_tags: 50, calendar_events: 0 }
    const total = Object.values(counts).reduce((a, b) => a + b, 0)
    expect(total).toBeGreaterThan(MAX_PAGE)

    const buckets = new Map<SyncedTable, Entry[]>()
    for (const table of SYNCED_TABLES) {
      const rows: Entry[] = []
      for (let i = 0; i < counts[table]; i++) {
        if (table === 'tasks') rows.push({ table, row: taskRow(ALICE, { title: `t${String(i)}` }) })
        else if (table === 'lists') rows.push({ table, row: listRow(ALICE, { name: `L${String(i)}` }) })
        else if (table === 'tags') rows.push({ table, row: tagRow(ALICE, { name: `g${String(i)}` }) })
        else if (table === 'reminders') rows.push({ table, row: reminderRow(ALICE, uuidv7(), { remind_at: Date.now() + i }) })
        else if (table === 'calendar_events') rows.push({ table, row: eventRow(ALICE, { start_at: Date.now() + i }) })
        else rows.push({ table, row: linkRow(ALICE, uuidv7(), uuidv7()) })
      }
      buckets.set(table, rows)
    }
    const entries: Entry[] = []
    for (let round = 0; ; round++) {
      let any = false
      for (const rows of buckets.values()) {
        const e = rows[round]
        if (e !== undefined) { entries.push(e); any = true }
      }
      if (!any) break
    }
    expect(entries).toHaveLength(total)
    const revs = seed(entries)
    expect([...new Set(revs)].length, '前置：序号必须互不重复（nextRev 的发号性质）').toBe(total)

    const expected = entries.map((e) => `${e.table}|${String(e.row.id)}`).sort()
    const walked = await walk(null)
    expect(walked.keys.length, '走页收到的行数必须等于库里的行数：多了是重发，少了是漏行').toBe(total)
    expect([...new Set(walked.keys)].sort()).toEqual(expected)
    expect(walked.pages, `1200 行按 ${String(MAX_PAGE)} 一行至少两页`).toBe(2)
    expect(walked.last.has_more).toBe(false)
    expect(walked.last.next_rev).toBe(total)

    // 小页也走一遍：页边界切在表中间时同样不许漏行。
    const small = await walk('&limit=97')
    expect([...new Set(small.keys)].sort()).toEqual(expected)
    expect(small.keys.length).toBe(total)
  }, 120_000)

  it('一页恰好装满 MAX_PAGE 行时 has_more=false；多一行就必须为真（+1 那一格的观测面）', async () => {
    const exact = Array.from({ length: MAX_PAGE }, (_v, i) => ({ table: 'tasks' as const, row: taskRow(ALICE, { title: `t${String(i)}` }) }))
    seed(exact)
    const full = pageOf((await pull()).body)
    expect(full.rows).toHaveLength(MAX_PAGE)
    expect(full.has_more, '刚好装满一页却报 has_more=true，客户端会多打一跳拿回空页再撞水位线不动').toBe(false)
    expect(full.next_rev).toBe(MAX_PAGE)

    seed([{ table: 'tasks', row: taskRow(ALICE, { title: '多出来的一行' }) }])
    const over = pageOf((await pull()).body)
    expect(over.rows, '一页的行数上限就是上限，多一行也不塞进来').toHaveLength(MAX_PAGE)
    expect(over.has_more).toBe(true)
    expect(over.next_rev).toBe(MAX_PAGE)
    const tail = pageOf((await pull(`since=${String(MAX_PAGE)}`)).body)
    expect(tail.rows).toHaveLength(1)
    expect(tail.has_more).toBe(false)
    expect(countAll('tasks')).toBe(MAX_PAGE + 1)
  }, 120_000)
})

/* ------------------------------------------------------------------ *
 * 与 /api/me 的交叉验证（R27-1：两端都在了，才有真判据）
 * ------------------------------------------------------------------ */

describe('pull 与 /api/me 的用量同源', () => {
  it('pull 下发的活跃行数 == /api/me 的 usage；墓碑占行但不占额度，且只从 pull 这一侧看得见', async () => {
    // 全部走真端点：push 写进去，/api/me 报用量，pull 报内容 —— 三者对不上就是有一边在说谎。
    const entries = [
      taskRow(ALICE, { title: 'a' }), taskRow(ALICE, { title: 'b' }), taskRow(ALICE, { title: 'c' }),
    ]
    expect((await push(entries.map((row) => ({ table: 'tasks' as const, row })))).body.accepted).toHaveLength(3)
    const l = listRow(ALICE, { name: 'L-甲' })
    const g1 = tagRow(ALICE, { name: 'g-甲' })
    const g2 = tagRow(ALICE, { name: 'g-乙' })
    expect((await push([{ table: 'lists', row: l }, { table: 'tags', row: g1 }, { table: 'tags', row: g2 }])).body.accepted)
      .toHaveLength(3)

    const del = await push([{ table: 'tasks', row: { ...entries[2]!, deleted_at: Date.now(), client_updated_at: Date.now() + 1000, updated_at: Date.now() + 1000 } }])
    expect(del.body.accepted).toHaveLength(1)

    const me = await srv.fetchJson('/api/me')
    expect(me.status).toBe(200)
    const usage = me.body.usage as Record<'tasks' | 'lists' | 'tags', number>
    expect(usage).toMatchObject({ tasks: 2, lists: 1, tags: 2 })

    const p = pageOf((await pull()).body)
    const liveByTable = (table: SyncedTable): number =>
      p.rows.filter((r) => r.table === table && r.row.deleted_at === null).length
    expect(liveByTable('tasks'), 'usage 数的是活跃行，pull 里同一档必须一样多').toBe(usage.tasks)
    expect(liveByTable('lists'), 'usage 数的是活跃行，pull 里同一档必须一样多').toBe(usage.lists)
    expect(liveByTable('tags'), 'usage 数的是活跃行，pull 里同一档必须一样多').toBe(usage.tags)
    // 墓碑：占行、不占额度，而且**只有 pull 看得见**（/api/me 里没有它，Task 21 的界面因此不许自己数行）。
    expect(p.rows.filter((r) => r.row.deleted_at !== null), '那一枚墓碑必须仍在 pull 的页里').toHaveLength(1)
    expect(p.rows).toHaveLength(6)
    expect(countAll('tasks'), '墓碑仍然占 tasks 表的一行').toBe(3)
    // 两个数字必须同源：pull 比 usage 多出来的那一格**正好**是回收站里的那枚墓碑
    // （Task 20 的 janitor 清掉过期墓碑之后，两者就会并拢 —— 界面因此不许自己数第二遍行）。
    expect(p.rows.length - (usage.tasks + usage.lists + usage.tags), 'pull 与 usage 的差只可能是墓碑').toBe(1)
  })
})

/* ------------------------------------------------------------------ *
 * 源码形状：分页读法必须住在仓库层（H20 / R27-12 的机制那一半）
 * ------------------------------------------------------------------ */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
const sourceOf = (rel: string): string => strip(fs.readFileSync(path.join(SRC, rel), 'utf8'))
/** 取出某个导出函数的整段函数体（锚调用点，不锚语句计数 —— R29-3）。 */
const bodyOf = (src: string, name: string): string => {
  const m = new RegExp(`export function ${name}\\b[\\s\\S]*?\\n}`).exec(src)
  expect(m, `源码里找不到 export function ${name}：读法被挪走了？`).not.toBeNull()
  return String(m![0])
}

describe('pull 的源码形状', () => {
  it('分页读法住在 repos/items.ts：带归属、rev > ?、LIMIT ?、只出白名单列、不过滤墓碑（H20）', () => {
    const fn = bodyOf(sourceOf('repos/items.ts'), 'rowsSinceRev')
    expect(fn, '归属过滤不许交给调用方').toMatch(/user_id = \?/)
    expect(fn, '少了 rev > ? 每次 pull 都是全量重放').toMatch(/rev > \?/)
    expect(fn, '没有稳定顺序，水位线就会跳着漏行').toMatch(/ORDER BY rev/)
    expect(fn, '页上限必须走占位符：它是请求方可控的值').toMatch(/LIMIT \?/)
    expect(fn, 'SELECT * 会把白名单之外的形态一并漏出去（结构守卫对插值表名放行，拦不住这句）').not.toMatch(/SELECT \*/)
    expect(fn, '列名只可能来自那张白名单').toMatch(/rowColumns\(table\)/)
    expect(fn, '墓碑必须能下发：读法里不许出现 deleted_at 过滤').not.toMatch(/deleted_at/)
  })

  it('pull 的表集合取自 core 的 SYNCED_TABLES：第二份表清单就是漏表事故现场', () => {
    const pull = bodyOf(sourceOf('repos/sync.ts'), 'pullRows')
    expect(pull, '表集合必须遍历 core 的那份白名单，不许在这里另写一张').toMatch(/for \(const table of SYNCED_TABLES\)/)
    expect(pull, '仓库层的合并逻辑不许自己拼 SQL：读法在 items.ts').not.toMatch(/\b(?:SELECT|INSERT INTO|UPDATE|DELETE FROM)\b/)
    expect(pull, '合并层只调用分页读法这一个入口').toMatch(/rowsSinceRev/)
    // 两张登记表必须同源：`ALLOWED_COLUMNS` 少一张表，push 侧与 pull 侧就会各读一半。
    expect(Object.keys(ALLOWED_COLUMNS).sort(), 'core 的两张表登记表漂移了').toEqual([...SYNCED_TABLES].sort())
    const route = sourceOf('routes/sync.ts')
    expect(route, '路由不许直接 import 未过滤的读法：它只能经 pullRows').not.toMatch(/rowsSinceRev/)
  })
})
