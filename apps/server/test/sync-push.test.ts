import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { ALLOWED_COLUMNS, MAX_BATCH, SYNCED_TABLES, uuidv7, type SyncedTable } from '@tupor/core'
import { startMockAuthCenter } from './helpers/mock-auth-center.js'
import { startTestServer, type TestServer } from './helpers/test-server.js'
import { QUOTA } from '../src/db/connection.js'
import { countLive, writeRow } from '../src/repos/items.js'

/**
 * Task 19 前半段：`POST /api/sync/push` —— 全系统唯一写入口（`GET /api/sync/pull` 归后半段）。
 *
 * 这一批用例的存在理由，逐条对着 R27 的裁决（正文与裁决冲突时以裁决为准）：
 * - **R27-6**：额度只数"服务器还没有这个 id"的新行。所以"整批更新旧行"与"新增越界"两条必须各自存在，
 *   前者在正文那种"按批内行数累加"的写法下会撞 413（一个老用户改旧任务就同步停摆）。
 * - **R27-7 / H14**：`rejected` 是活路径。行级失败（校验不过 / 归属不符 / 存储约束打回）只拒那一行，
 *   其余照常提交；422 只留给批级结构问题。下面每一条 200-带内拒绝的用例都同时断"另一行真的写进去了"，
 *   否则把实现改回"整批 422"它就悄悄红了。
 * - **R27-9**：LWW 与幂等样本的 `client_updated_at` 一律取"此刻 ± 数小时"，落在 ±24h 带内 ——
 *   1970 年那种常量会被 `effectiveUpdatedAt` 双双降级成服务器时刻，冲突分支一次都不会走到。
 * - **R27-10 / H22**：行数 ≤ 500 但序列化后超 push 体积上限 → 413 `BATCH_TOO_LARGE`，
 *   而且这条上限只在 `/api/sync/push` 生效（整站仍是 2mb，用同一条 3MB 请求对照）。
 * - **R27-11 / H29**：401 复用 `unauthorized()` 的 `AUTH_EXPIRED`，写成 `INVALID_ROW` 会让引擎
 *   抢在 401 分支之前置永久墙。
 *
 * 不 mock 数据库（真 better-sqlite3 临时文件库），不 stub SSO（真 HTTP 打 mock-auth-center）。
 */

const ALICE = '101'
const ROOT = '1'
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
 * 夹具与观测面
 * ------------------------------------------------------------------ */

type Wire = Record<string, unknown>
/** 一行的线上形状（`SyncRow` 的运行时未验形态：`table` 这里只是字符串，交给服务器判）。 */
type Entry = { table: string; row: Wire }

const taskRow = (over: Wire = {}): Wire => ({
  id: uuidv7(), user_id: ALICE, list_id: uuidv7(), parent_id: null, title: '任务', note: '',
  due_at: null, all_day: true, priority: 0, done_at: null, sort_order: 1024, repeat_rule: null, repeat_from: null,
  rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null, ...over,
})
const listRow = (over: Wire = {}): Wire => ({
  id: uuidv7(), user_id: ALICE, name: `L-${uuidv7()}`, color: '#3366ff', icon: 'list', sort_order: 1, archived_at: null,
  rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null, ...over,
})
const tagRow = (over: Wire = {}): Wire => ({
  id: uuidv7(), user_id: ALICE, name: `g-${uuidv7()}`, color: '#ff8800',
  rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null, ...over,
})

const task = (over: Wire = {}): Entry => ({ table: 'tasks', row: taskRow(over) })
const list = (over: Wire = {}): Entry => ({ table: 'lists', row: listRow(over) })
const tag = (over: Wire = {}): Entry => ({ table: 'tags', row: tagRow(over) })
const reminder = (task_id: string, over: Wire = {}): Entry => ({
  table: 'reminders',
  row: { id: uuidv7(), user_id: ALICE, task_id, remind_at: Date.now() + HOUR, delivered_at: null, channel: 'local',
    rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null, ...over },
})
/** 日程（2026-12-16）：不引用别的行。 */
const event = (over: Wire = {}): Entry => ({
  table: 'calendar_events',
  row: {
    id: uuidv7(), user_id: ALICE, uid: `uid-${uuidv7()}`, title: '会', note: '', location: '',
    start_at: Date.now() + HOUR, end_at: Date.now() + 2 * HOUR, all_day: false,
    source: 'local', calendar_name: '个人', remind_minutes: null, android_event_id: null,
    rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null, ...over,
  },
})

const push = (rows: unknown[]) => srv.fetchJson('/api/sync/push', { method: 'POST', body: { rows } })

/** 直接读库：客户端说什么不算，落库的那一列才算。 */
const cellOf = <T,>(table: SyncedTable, column: string, id: string): T | undefined =>
  srv.db.prepare<[string], Record<string, T | undefined>>(`SELECT ${column} AS v FROM ${table} WHERE id = ?`).get(id)?.v
const countAll = (table: SyncedTable): number =>
  srv.db.prepare<[], { c: number }>(`SELECT COUNT(*) c FROM ${table}`).get()!.c
const idOf = (row: Wire): string => String(row.id)

const atOf = (jar: string): string => {
  const m = new RegExp('(?:^|; )tupor_at=([^;]*)').exec(jar)
  expect(m, `cookie jar 里应当有 tupor_at，实际：${jar}`).not.toBeNull()
  return decodeURIComponent(String(m![1]))
}

/** 用 `writeRow` 直接种 n 行清单（R27-1 的播种纪律：不靠还没写出来的端点），返回它们的 id。 */
function seedLists(n: number): string[] {
  const ids: string[] = []
  srv.db.transaction(() => {
    for (let i = 0; i < n; i++) {
      const id = uuidv7()
      ids.push(id)
      writeRow(srv.db, 'lists', ALICE, listRow({ id, name: `seed-${String(i)}-${id}` }), 1, i + 1)
    }
  })()
  expect(countLive(srv.db, 'lists', ALICE), '前置：种下去的清单必须都是活跃行').toBe(n)
  return ids
}

/* ------------------------------------------------------------------ *
 * 接受 / 分配序号
 * ------------------------------------------------------------------ */

describe('POST /api/sync/push —— 接受与发号', () => {
  it('新行被接受，rev 由服务器按 per-user 递增分配；响应带 server_now 且三组结果齐备', async () => {
    const a = taskRow()
    const b = taskRow()
    const r = await push([{ table: 'tasks', row: a }, { table: 'tasks', row: b }])
    expect(r.status).toBe(200)
    expect(r.body.accepted).toEqual([
      { table: 'tasks', id: idOf(a), rev: 1 },
      { table: 'tasks', id: idOf(b), rev: 2 },
    ])
    expect(r.body.conflicts).toEqual([])
    expect(r.body.rejected).toEqual([])
    expect(r.body.clock_skew).toBe(false)
    expect(r.body.server_now).toBeGreaterThan(0)
    expect(Object.keys(r.body).sort(), 'PushResponse 的形状是冻结契约，不许多带也不许少带').toEqual(
      ['accepted', 'clock_skew', 'conflicts', 'rejected', 'server_now'])
    expect(countAll('tasks')).toBe(2)
    expect(cellOf<string>('tasks', 'user_id', idOf(a))).toBe(ALICE)
    expect(cellOf<number>('tasks', 'rev', idOf(a))).toBe(1)
  })

  it('rev 是 per-user 的：同一个库里的第二个账号从 1 开始，两个人的计数器互不夹号（R27-2）', async () => {
    // 另开一台测试服务器只是"两个互不相干的库"，测不出这件事（R27-2）—— 必须在同一张 user_seq 上。
    const aliceAt = atOf(srv.cookie)
    expect((await push([task(), task()])).body.accepted.map((x: Wire) => x.rev)).toEqual([1, 2])

    await srv.login(mock.codeFor('u_root'))
    const asRoot = await push([task({ user_id: ROOT })])
    expect(asRoot.status).toBe(200)
    expect(asRoot.body.accepted).toHaveLength(1)
    expect(asRoot.body.accepted[0].table).toBe('tasks')
    expect(asRoot.body.accepted[0].rev, 'root 的第一次 push 必须从 1 开始：共用计数器会让 pull 的水位线互相吞行').toBe(1)
    expect(String(asRoot.body.accepted[0].id)).toHaveLength(36)

    // alice 用换 jar 之前那枚 Bearer 接着推：她的序号接着自己的 2 往后走，不被 root 夹号。
    const asAlice = await srv.fetchJson('/api/sync/push', {
      method: 'POST', body: { rows: [task()] }, cookie: '', headers: { Authorization: `Bearer ${aliceAt}` },
    })
    expect(asAlice.status).toBe(200)
    expect(asAlice.body.accepted[0].rev, 'alice 的计数器只认她自己').toBe(3)
    expect(srv.db.prepare<[string], { n: number }>(`SELECT next_rev n FROM user_seq WHERE user_id = ?`).get(ROOT)!.n).toBe(1)
    expect(srv.db.prepare<[string], { n: number }>(`SELECT next_rev n FROM user_seq WHERE user_id = ?`).get(ALICE)!.n).toBe(3)
  })

  it('各同步表都走这同一个写入口（task_tags 用复合键，重复推不产生第二行）', async () => {
    const t = uuidv7()
    const g = uuidv7()
    const link = { table: 'task_tags', row: { id: `${t}|${g}`, user_id: ALICE, task_id: t, tag_id: g, rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null } }
    expect((await push([task({ id: t }), tag({ id: g })])).body.accepted).toHaveLength(2)
    expect((await push([link])).body.accepted).toHaveLength(1)
    const again = await push([{ table: 'task_tags', row: { ...link.row, client_updated_at: Date.now() + 1000, updated_at: Date.now() + 1000 } }])
    expect(again.body.accepted).toHaveLength(1)
    expect(again.body.conflicts, '同一台设备的幂等重发不该变成冲突').toHaveLength(0)
    expect(countAll('task_tags'), '复合主键 (task_id, tag_id) 上重复推同一对 = 更新，不是第二行').toBe(1)

    const rem = reminder(t)
    expect((await push([rem])).body.accepted).toHaveLength(1)
    expect(countAll('reminders')).toBe(1)
    const badChannel = await push([reminder(uuidv7(), { task_id: t, channel: 'sms' })])
    expect(badChannel.status, 'channel 不在 local/email/push 里是行级问题（core 的校验器先挡住）：只拒那一行').toBe(200)
    expect(badChannel.body.rejected[0].error).toContain('channel')
    expect(countAll('reminders'), '被拒的那一行不许留下半行数据').toBe(1)

    // 日程（2026-12-16）：走同一个入口，行级校验也走同一份 `VALIDATORS`。
    const ev = event()
    expect((await push([ev])).body.accepted).toHaveLength(1)
    expect(countAll('calendar_events')).toBe(1)
    // 缺 `uid` 是行级问题：只拒那一行，不整批 422。
    const badEvent = await push([{ table: 'calendar_events', row: { ...ev.row, id: uuidv7(), uid: '' } }])
    expect(badEvent.status).toBe(200)
    expect(badEvent.body.rejected[0].error).toContain('UID')
    expect(countAll('calendar_events'), '被拒的那一行不许留下半行数据').toBe(1)
  })

  it('删除是一次普通更新；恢复 = 把 deleted_at 置空再推（墓碑不占额度但占行）', async () => {
    const a = taskRow()
    expect((await push([{ table: 'tasks', row: a }])).body.accepted).toHaveLength(1)
    const del = await push([{ table: 'tasks', row: { ...a, deleted_at: Date.now() + 1000, client_updated_at: Date.now() + 1000, updated_at: Date.now() + 1000 } }])
    expect(del.body.accepted).toHaveLength(1)
    expect(cellOf<number>('tasks', 'deleted_at', idOf(a))).not.toBeNull()
    expect(countLive(srv.db, 'tasks', ALICE), '墓碑不占额度，但那一行确实还在库里').toBe(0)
    expect(countAll('tasks')).toBe(1)

    const back = await push([{ table: 'tasks', row: { ...a, deleted_at: null, client_updated_at: Date.now() + 2000, updated_at: Date.now() + 2000 } }])
    expect(back.body.accepted).toHaveLength(1)
    expect(cellOf<number>('tasks', 'deleted_at', idOf(a))).toBeNull()
    expect(countLive(srv.db, 'tasks', ALICE)).toBe(1)
  })

  it('未登录与垃圾凭据一律 401 + AUTH_EXPIRED，绝不回 INVALID_ROW（R27-11 / H29）', async () => {
    const anon = await srv.fetchJson('/api/sync/push', { method: 'POST', body: { rows: [task()] }, cookie: '' })
    expect(anon.status).toBe(401)
    expect(Object.keys(anon.body.error).sort()).toEqual(['code', 'message'])
    expect(anon.body.error.code, '写成 INVALID_ROW 会让引擎抢在 401 分支之前置 blocked:invalid 永久墙').toBe('AUTH_EXPIRED')
    expect(/[一-龥]/.test(String(anon.body.error.message)), anon.body.error.message).toBe(true)
    expect(countAll('tasks'), '401 的这一次一个字节都不该动').toBe(0)

    for (const junk of ['', 'not.a.jwt', 'a.b.c']) {
      const r = await srv.fetchJson('/api/sync/push', { method: 'POST', body: { rows: [task()] }, cookie: '', headers: { Authorization: `Bearer ${junk}` } })
      expect(r.status, junk).toBe(401)
      expect(r.body.error.code, junk).toBe('AUTH_EXPIRED')
    }
    // 后半段的 /api/sync/pull 走的是同一条 requireAuth：401 的口径在两端必须一字不差（不是 429、不是 404+裸文本）。
    // pull 那一侧自己的用例在 `sync-pull.test.ts`，这一格钉的是"两个入口共用同一条 401 出口"。
    const pull = await srv.fetchJson('/api/sync/pull?since=0', { cookie: '' })
    expect(pull.status).toBe(401)
    expect(pull.body.error.code).toBe('AUTH_EXPIRED')
    expect(pull.body.error.code, '同步面上的 401 绝不许是 INVALID_ROW').not.toBe('INVALID_ROW')
  })
})

/* ------------------------------------------------------------------ *
 * 逐行拒绝（R27-7 / H14）—— 关掉那条死路径
 * ------------------------------------------------------------------ */

describe('行级失败：200 带内逐行 rejected，其余行照常提交（R27-7）', () => {
  it('校验不过的那一行只拒它自己，同一批的合法行落库', async () => {
    const good = taskRow()
    const r = await push([{ table: 'tasks', row: taskRow({ title: '   ' }) }, { table: 'tasks', row: good }])
    expect(r.status, '整批 422 会让一行坏数据停掉整个账号的同步（H14）').toBe(200)
    expect(r.body.accepted).toEqual([{ table: 'tasks', id: idOf(good), rev: 1 }])
    expect(r.body.rejected).toHaveLength(1)
    expect(r.body.rejected[0]).toMatchObject({ table: 'tasks', id: expect.any(String), error: expect.stringContaining('标题') })
    expect(countAll('tasks'), '空标题那一行不许留下半行数据').toBe(1)
    expect(cellOf<string>('tasks', 'title', idOf(good))).toBe('任务')
  })

  it('行里 user_id 与登录者不一致 → 逐行 rejected，不是整批 422', async () => {
    const good = taskRow()
    const r = await push([task({ user_id: '999' }), { table: 'tasks', row: good }])
    expect(r.status).toBe(200)
    expect(r.body.conflicts).toEqual([])
    expect(r.body.rejected[0]).toMatchObject({ table: 'tasks', error: expect.stringContaining('归属') })
    expect(r.body.accepted).toEqual([{ table: 'tasks', id: idOf(good), rev: 1 }])
    expect(countAll('tasks')).toBe(1)
    expect(srv.db.prepare<[], { c: number }>(`SELECT COUNT(*) c FROM tasks WHERE user_id = '999'`).get()!.c).toBe(0)
  })

  it('别人顶用同一个主键 push：SQL 层的归属守卫把它变成那一行的 rejected，同批自己的行仍然写进去', async () => {
    const stolen = taskRow()
    expect((await push([{ table: 'tasks', row: stolen }])).body.accepted).toHaveLength(1)

    await srv.login(mock.codeFor('u_root'))
    const mine = task({ user_id: ROOT })
    const r = await push([{ table: 'tasks', row: { ...stolen, user_id: ROOT, title: '抢过来' } }, mine])
    expect(r.status, '顶名写入被仓库层判成单行失败：只许拒那一行').toBe(200)
    expect(r.body.accepted).toHaveLength(1)
    expect(r.body.rejected).toHaveLength(1)
    expect(String(r.body.rejected[0].error), 'RowWriteError 的中文文案直接回带，客户端按行记账').toContain('写入被拒')
    expect(cellOf<string>('tasks', 'title', idOf(stolen)), '别人的行一个字节都没改').toBe('任务')
    expect(cellOf<string>('tasks', 'user_id', idOf(stolen))).toBe(ALICE)
    expect(cellOf<string>('tasks', 'title', idOf(mine.row)), '同一批里 root 自己那一行必须真的提交').toBe('任务')
  })

  it('两台设备离线各建一个同名标签：撞唯一约束的那一行被拒，另一行照写（I-2）', async () => {
    const dup = tagRow({ name: '工作' })
    expect((await push([{ table: 'tags', row: dup }])).body.accepted).toHaveLength(1)
    const other = tagRow()
    const r = await push([tag({ name: '工作' }), { table: 'tags', row: other }])
    expect(r.status).toBe(200)
    expect(r.body.accepted).toEqual([{ table: 'tags', id: idOf(other), rev: expect.any(Number) }])
    expect(r.body.rejected[0].error).toContain('唯一约束')
    expect(countAll('tags'), '重名标签不许变成第二行').toBe(2)
  })

  it('被拒的行不占额度、不分配 rev：整批只有 accepted 那一行推进计数器', async () => {
    expect((await push([task({ title: '' }), task()])).body.accepted).toHaveLength(1)
    expect(srv.db.prepare<[string], { n: number }>(`SELECT next_rev n FROM user_seq WHERE user_id = ?`).get(ALICE)!.n).toBe(1)
    expect(countLive(srv.db, 'tasks', ALICE)).toBe(1)
  })
})

/* ------------------------------------------------------------------ *
 * 批级结构问题才走 422
 * ------------------------------------------------------------------ */

describe('批级结构问题：422 + INVALID_ROW，整批不写', () => {
  it('未知表名 → 422 并指名是哪一格（表名回显前过 clean，不原样搬进响应体）', async () => {
    const r = await push([{ table: 'sessions', row: taskRow() }, task()])
    expect(r.status).toBe(422)
    expect(r.body.error.code).toBe('INVALID_ROW')
    expect(/[一-龥]/.test(String(r.body.error.message)), r.body.error.message).toBe(true)
    expect(r.body.rejected[0]).toMatchObject({ index: 0, table: 'sessions', error: expect.stringContaining('未知的表') })
    expect(countAll('tasks'), '批级问题 = 一行都不写：半批状态是最难查的那种').toBe(0)
  })

  it('未知列名 → 422：白名单之外的列连被读一次的机会都不该有', async () => {
    for (const over of [{ is_admin: true }, { effective_updated_at: 1 }, { password: 'x' }]) {
      const r = await push([task(over)])
      expect(r.status, Object.keys(over)[0]).toBe(422)
      expect(r.body.rejected[0].error, Object.keys(over)[0]).toContain(Object.keys(over)[0])
    }
    expect(countAll('tasks')).toBe(0)
  })

  it('本地专用列 _dirty / _seq 出现在负载里 → 422（线上格式没有这两列）', async () => {
    for (const key of ['_dirty', '_seq']) {
      const r = await push([task({ [key]: 1 })])
      expect(r.status, key).toBe(422)
      expect(r.body.rejected[0].error, key).toContain(key)
    }
    expect(countAll('tasks')).toBe(0)
  })

  it('rows 不是数组 / 行不是对象 / row 不是对象 → 422；空数组是 200 零结果', async () => {
    for (const body of [{}, { rows: {} }, { rows: 'x' }, { rows: null }, { rows: { 0: {} } }]) {
      const r = await srv.fetchJson('/api/sync/push', { method: 'POST', body })
      expect(r.status, JSON.stringify(body)).toBe(422)
      expect(r.body.error.code, JSON.stringify(body)).toBe('INVALID_ROW')
    }
    for (const entry of ['nonsense', null, 42, [], { table: 'tasks' }, { table: 'tasks', row: 'x' }]) {
      const r = await push([entry])
      expect(r.status, JSON.stringify(entry)).toBe(422)
      expect(r.body.rejected[0].error, JSON.stringify(entry)).toBeTruthy()
    }
    // 客户端把"没有脏行"当正常状态：这一批必须安静地回 200，而不是把一个空轮次变成一面墙。
    const empty = await push([])
    expect(empty.status).toBe(200)
    expect(empty.body).toEqual({ accepted: [], conflicts: [], rejected: [], server_now: empty.body.server_now, clock_skew: false })
    expect(countAll('tasks')).toBe(0)
  })

  it('结构问题与行级问题的分界：同一批里既有未知列又有坏标题时，走 422 而不是一条 rejected', async () => {
    const r = await push([task({ is_admin: true }), task({ title: '   ' })])
    expect(r.status).toBe(422)
    expect(r.body.rejected).toHaveLength(1)
    expect(r.body.rejected[0].error).toContain('is_admin')
    expect(countAll('tasks')).toBe(0)
  })
})

/* ------------------------------------------------------------------ *
 * 413 的两个子码（不许合并）
 * ------------------------------------------------------------------ */

describe('413 的两个子码：BATCH_TOO_LARGE 与 QUOTA_EXCEEDED', () => {
  it('超过 MAX_BATCH 行 → 413 + BATCH_TOO_LARGE + limit，一行都不写（客户端对半砍批）', async () => {
    const rows = Array.from({ length: MAX_BATCH + 1 }, () => task())
    const r = await push(rows)
    expect(r.status).toBe(413)
    expect(r.body.error).toMatchObject({ code: 'BATCH_TOO_LARGE', limit: MAX_BATCH })
    expect(/[一-龥]/.test(String(r.body.error.message)), r.body.error.message).toBe(true)
    expect(countAll('tasks')).toBe(0)
    // 恰好 MAX_BATCH 行必须在体积上限之内也能过：行数那一格是闭区间。
    const exact = await push(rows.slice(0, MAX_BATCH))
    expect(exact.status, `恰好 ${String(MAX_BATCH)} 行必须收得下`).toBe(200)
    expect(exact.body.accepted).toHaveLength(MAX_BATCH)
  })

  it('行数 ≤ 500 但序列化后超过 push 体积上限 → 413 + BATCH_TOO_LARGE（H22 的真服务器用例）', async () => {
    const cjk = (n: number): string => '写'.repeat(n)
    // 200 行 × 20,000 个汉字 ≈ 12MB：行数离 500 还远，纯靠字节撞上限。
    const fat = Array.from({ length: 200 }, () => task({ note: cjk(20_000) }))
    expect(fat.length).toBeLessThanOrEqual(MAX_BATCH)
    const r = await push(fat)
    expect(r.status).toBe(413)
    expect(r.body.error?.code, JSON.stringify(r.body?.error)).toBe('BATCH_TOO_LARGE')
    expect(countAll('tasks'), '体积超限是"没收下"，不是"收下一半"').toBe(0)

    // 对照一：同一种形状、约 3MB（100 行 × 10,000 字）必须收得下 —— 这是"push 有自己更高的一档"的
    // 唯一观测面：少了那条单独挂载，它会撞上整站的 2mb 而变 413。
    const mid = Array.from({ length: 100 }, () => task({ note: cjk(10_000) }))
    const ok = await push(mid)
    expect(ok.status, '3MB 的合法批必须在 push 这一档里过得去').toBe(200)
    expect(ok.body.accepted).toHaveLength(100)
    expect(cellOf<string>('tasks', 'note', idOf(mid[0]!.row)), '3MB 的负载必须真的被解析并落库，而不是被静默跳过').toHaveLength(10_000)

    // 对照二：同样 3MB 的体积打到别的端点仍然是整站那一档 2mb —— 上限的放大只发生在 push 上。
    const huge = await srv.fetchJson('/api/me', { method: 'PATCH', body: { timezone: 'A'.repeat(3_000_000) } })
    expect(huge.status, '整站不许被 push 那一档顺手放大').toBe(413)
    expect(huge.body.error.code).toBe('BATCH_TOO_LARGE')
  })

  it('额度只数新行：逼近上限时整批更新旧行绝不撞额度（R27-6）', async () => {
    const ids = seedLists(QUOTA.lists - 5)
    // 500 行**已存在清单的编辑**：正文那种"批内每行 +1"会算成 995 + 500 > 1000 → 413，
    // 于是客户端置起 blocked:'quota' 那面不会自己消失的墙、改旧数据的同步彻底停摆。
    const edits = ids.slice(0, 500).map((id, i) => list({ id, name: `改过-${String(i)}-${id}`, client_updated_at: Date.now() + i, updated_at: Date.now() + i }))
    const r = await push(edits)
    expect(r.status, '整批都是"服务器已经有这个 id"的更新：新增行数为 0，额度这一格不该参与判定').toBe(200)
    expect(r.body.accepted).toHaveLength(500)
    expect(r.body.rejected).toEqual([])
    expect(countLive(srv.db, 'lists', ALICE)).toBe(QUOTA.lists - 5)
    expect(cellOf<string>('lists', 'name', ids[0]!)).toBe('改过-0-' + ids[0]!)
  })

  it('逼近上限时新增越界必撞：到界放行、越一条就 413 + QUOTA_EXCEEDED，且整批回滚', async () => {
    seedLists(QUOTA.lists - 2)
    expect((await push([list(), list()])).body.accepted, '刚好到界那一行仍可写').toHaveLength(2)
    expect(countLive(srv.db, 'lists', ALICE)).toBe(QUOTA.lists)

    const seqBefore = srv.db.prepare<[string], { n: number }>(`SELECT next_rev n FROM user_seq WHERE user_id = ?`).get(ALICE)!.n
    const over = await push([list(), list()])
    expect(over.status).toBe(413)
    expect(over.body.error).toMatchObject({ code: 'QUOTA_EXCEEDED', limit_kind: 'lists', usage: QUOTA.lists, limit: QUOTA.lists })
    expect(/[一-龥]/.test(String(over.body.error.message)), over.body.error.message).toBe(true)
    expect(over.body.error.code, '413 底下这两个子码的控制流不同，绝不许合并').not.toBe('BATCH_TOO_LARGE')
    expect(over.body.accepted ?? [], '越界那一批必须整批回滚：半途塞进去会把账号卡在额度已满的中段').toEqual([])
    expect(countLive(srv.db, 'lists', ALICE), '413 之后行数不许变').toBe(QUOTA.lists)
    expect(srv.db.prepare<[string], { n: number }>(`SELECT next_rev n FROM user_seq WHERE user_id = ?`).get(ALICE)!.n,
      '回滚是整批的：连已经发出去的 rev 序号都要一起退回去，否则水位线会被一次没收下的批推进').toBe(seqBefore)
  })

  it('整批都是旧行的编辑时，额度满档也照样放行；而真正的超量批报 BATCH_TOO_LARGE 不报 QUOTA_EXCEEDED', async () => {
    const ids = seedLists(QUOTA.lists)
    // 用户已经在上限上：编辑既有行不新增任何一行，所以额度这一档根本不参与判定。
    const edits = ids.slice(0, 400).map((id, i) => list({ id, name: `满额还在改-${String(i)}-${id}`, client_updated_at: Date.now() + i, updated_at: Date.now() + i }))
    expect((await push(edits)).status).toBe(200)

    // 501 行的批在读库之前就被行数闸门挡掉：这时额度那一档连一次都没被评估。
    const big = await push(Array.from({ length: MAX_BATCH + 1 }, () => list()))
    expect(big.status).toBe(413)
    expect(big.body.error.code, '行数超限与额度越界是两个可重试性完全不同的分支').toBe('BATCH_TOO_LARGE')
    expect(countLive(srv.db, 'lists', ALICE)).toBe(QUOTA.lists)
  })

  it('tasks 档（20,000）：满额之后新增一行就是 413 QUOTA_EXCEEDED，limit_kind 是 tasks', async () => {
    srv.db.transaction(() => {
      for (let i = 0; i < QUOTA.tasks; i++) {
        writeRow(srv.db, 'tasks', ALICE, taskRow({ id: uuidv7(), title: `t${String(i)}` }), 1, i + 1)
      }
    })()
    expect(countLive(srv.db, 'tasks', ALICE), '前置：必须真的种满两万条活跃任务').toBe(QUOTA.tasks)
    const r = await push([task()])
    expect(r.status).toBe(413)
    expect(r.body.error).toMatchObject({ code: 'QUOTA_EXCEEDED', limit_kind: 'tasks', usage: QUOTA.tasks, limit: QUOTA.tasks })
    expect(countLive(srv.db, 'tasks', ALICE)).toBe(QUOTA.tasks)
    // 满额用户仍然可以删与改（那是他清空自己数据、把额度还回来的唯一路径）。
    const alive = srv.db.prepare<[string], { id: string }>(`SELECT id FROM tasks WHERE user_id = ? AND deleted_at IS NULL LIMIT 3`).all(ALICE)
    const tombstones = await push(alive.map((row) => task({
      id: row.id, title: 'x', list_id: '00000000-0000-7000-8000-000000000001',
      deleted_at: Date.now(), client_updated_at: Date.now() + 1000, updated_at: Date.now() + 1000,
    })))
    expect(tombstones.status, '额度已满也不能把"删除"一起关掉：那是用户还额度的唯一出路').toBe(200)
    expect(tombstones.body.accepted).toHaveLength(3)
    expect(countLive(srv.db, 'tasks', ALICE)).toBe(QUOTA.tasks - 3)
  }, 60_000)
})

/* ------------------------------------------------------------------ *
 * 额度的记账单位是"本批对活跃行数的净变化"（R27-6 + Task 20 §6-2 + Task 21 的端到端复核）
 * ------------------------------------------------------------------ */

describe('额度按净变化记账：墓碑不占格、恢复占一格、同批的删除还一格', () => {
  /** 满额 + 一枚回收站里的墓碑 —— 只有"新建即墓碑不占额度"这一条成立时，这种状态才可能出现在真账号上。 */
  async function fullWithOneTombstone(): Promise<{ tomb: Wire; ids: string[] }> {
    const ids = seedLists(QUOTA.lists)
    const tomb = listRow({ deleted_at: Date.now() - HOUR, client_updated_at: Date.now() - HOUR, updated_at: Date.now() - HOUR })
    const seeded = await push([{ table: 'lists', row: tomb }])
    expect(seeded.status, '前置：满额账号收下这一行墓碑').toBe(200)
    expect(countLive(srv.db, 'lists', ALICE), '前置：活跃行数一格没变').toBe(QUOTA.lists)
    return { tomb, ids }
  }

  it('新建时就已经是墓碑的一行：满额账号照样收得下（它占回收站那一格，不占活跃行那一格）', async () => {
    seedLists(QUOTA.lists)
    const fresh = listRow({ deleted_at: Date.now(), client_updated_at: Date.now(), updated_at: Date.now() })
    const r = await push([{ table: 'lists', row: fresh }])
    expect(r.status, '离线时"建了又删"是日常操作：满额账号把它判成超额，换来的是整个账号的推送停摆').toBe(200)
    expect(r.body.accepted).toHaveLength(1)
    expect(countLive(srv.db, 'lists', ALICE)).toBe(QUOTA.lists)
    expect(cellOf<number>('lists', 'deleted_at', idOf(fresh)), '行确实落库了，不是被静默丢掉').not.toBeNull()
  })

  it('恢复墓碑 = 重新占一格：满额时 413 + QUOTA_EXCEEDED，而且整批回滚（Task 20 §6-2）', async () => {
    const { tomb } = await fullWithOneTombstone()
    const back = await push([{ table: 'lists', row: { ...tomb, deleted_at: null, client_updated_at: Date.now() + HOUR, updated_at: Date.now() + HOUR } }])
    expect(back.status, '墓碑本来不占额度，恢复成活行必须重新占一格，否则满额账号能靠"删了再恢复"把行数免费顶过上限').toBe(413)
    expect(back.body.error).toMatchObject({ code: 'QUOTA_EXCEEDED', limit_kind: 'lists', usage: QUOTA.lists })
    expect(countLive(srv.db, 'lists', ALICE)).toBe(QUOTA.lists)
    expect(cellOf<number>('lists', 'deleted_at', idOf(tomb)), '413 的那一批一行都不许落库').not.toBeNull()
    expect(cellOf<string>('lists', 'name', idOf(tomb)), '连没被额度挡住的那几列也不许写进去').toBe(String(tomb.name))
  })

  it('同一批里"恢复一条 + 删掉一条"净变化为 0：满额也推得平，活跃行数一格不多', async () => {
    const { tomb, ids } = await fullWithOneTombstone()
    const victim = ids[0]!
    const r = await push([
      { table: 'lists', row: { ...tomb, deleted_at: null, client_updated_at: Date.now() + HOUR, updated_at: Date.now() + HOUR } },
      // 沿用种下去时那个名字：这一格要的只是"把它删掉"，不是顺手改名。
      { table: 'lists', row: listRow({ id: victim, name: `seed-0-${victim}`, client_updated_at: Date.now() + HOUR, updated_at: Date.now() + HOUR, deleted_at: Date.now() + HOUR }) },
    ])
    expect(r.body.rejected, JSON.stringify(r.body.rejected)).toEqual([])
    expect(r.status, '用户删了一条、从回收站恢复了一条，用量数字一个都没变 —— 判成 413 就是一面每次重试都重新立起来的墙').toBe(200)
    expect(r.body.accepted).toHaveLength(2)
    expect(countLive(srv.db, 'lists', ALICE), '恢复占的那一格由刚删掉的那一条归还').toBe(QUOTA.lists)
  })

  it('同一个 id 在一批里出现两次：按最后一格的状态记账，不重复收费也不重复归还', async () => {
    seedLists(QUOTA.lists)
    const id = uuidv7()
    const base = listRow({ id })
    // 先"新建一条活行"（+1）再"把它删掉"（-1），同批：净 0。按条目数累加的写法在这里给出 413。
    const netZero = await push([
      { table: 'lists', row: { ...base, client_updated_at: Date.now() + HOUR, updated_at: Date.now() + HOUR, deleted_at: null } },
      { table: 'lists', row: { ...base, client_updated_at: Date.now() + 2 * HOUR, updated_at: Date.now() + 2 * HOUR, deleted_at: Date.now() + 2 * HOUR } },
    ])
    expect(netZero.status).toBe(200)
    expect(countLive(srv.db, 'lists', ALICE)).toBe(QUOTA.lists)
    expect(cellOf<number>('lists', 'deleted_at', id), '落库的必须是批里最后一格的状态').not.toBeNull()

    // 反过来（先墓碑后活行）净 +1：满额时越界一条，仍然要 413。
    const other = uuidv7()
    const ob = listRow({ id: other })
    const netOne = await push([
      { table: 'lists', row: { ...ob, client_updated_at: Date.now() + HOUR, updated_at: Date.now() + HOUR, deleted_at: Date.now() + HOUR } },
      { table: 'lists', row: { ...ob, client_updated_at: Date.now() + 2 * HOUR, updated_at: Date.now() + 2 * HOUR, deleted_at: null } },
    ])
    expect(netOne.status, '净 +1 就是一格真实占用，不许被同批里那条"先删掉"混成 0').toBe(413)
    expect(countLive(srv.db, 'lists', ALICE)).toBe(QUOTA.lists)
    expect(cellOf<number>('lists', 'deleted_at', other), '越界那一批整体回滚，两次写入一次都不留').toBeUndefined()
  })

  it('批里的"删除"被存储约束打回时，那一格没还回来的额度要把整批挡下', async () => {
    // 触发器是真实 SQLite 机制，不是 mock：让 victim 那一行的 UPDATE 必定撞约束，
    // 于是 C-2 按净变化扣掉的那一格其实没还回来。少了 C-3 之后的那次复核，
    // 同一批里被放行的"恢复"就会踩着这格没还的额度把活跃行数真的顶过上限。
    const { tomb, ids } = await fullWithOneTombstone()
    const victim = ids[0]!
    srv.db.exec(`CREATE TRIGGER t_probe BEFORE UPDATE ON lists WHEN OLD.id = '${victim}'
      BEGIN SELECT RAISE(ABORT, '测试：这一行的写入被存储约束打回'); END`)
    const r = await push([
      { table: 'lists', row: listRow({ id: victim, name: `seed-0-${victim}`, client_updated_at: Date.now() + HOUR, updated_at: Date.now() + HOUR, deleted_at: Date.now() + HOUR }) },
      { table: 'lists', row: { ...tomb, deleted_at: null, client_updated_at: Date.now() + 2 * HOUR, updated_at: Date.now() + 2 * HOUR } },
    ])
    expect(r.status, '被挡回的那一条欠了一格额度：整批必须回滚，而不是放行另一半').toBe(413)
    // 只断码与档位：这一处的 `usage` 读的是事务内、回滚前的那一瞬间（1001，也就是"这批本来会把账号
    // 留在哪儿"），而 C-2 那条读的是批前状态。两者都是各自判定式的真实左边，客户端分流只用 `code`
    // 与 `limit_kind`，界面显示的用量另有 `/api/me` 这一份权威来源。
    expect(r.body.error).toMatchObject({ code: 'QUOTA_EXCEEDED', limit_kind: 'lists' })
    expect(countLive(srv.db, 'lists', ALICE), '越界不许留下半批').toBe(QUOTA.lists)
    expect(cellOf<number>('lists', 'deleted_at', idOf(tomb)), '恢复那一格也一起回滚').not.toBeNull()
  })
})

/* ------------------------------------------------------------------ *
 * LWW 与幂等（样本必须落在 ±24h 带内 —— R27-9）
 * ------------------------------------------------------------------ */

describe('LWW：比较基准是 effective_updated_at', () => {
  it('提交值比服务器旧 → 进 conflicts 并带回整条服务器行（含 effective_updated_at），服务器行不变', async () => {
    const t = Date.now()
    const a = taskRow({ client_updated_at: t - 2 * HOUR, updated_at: t - 2 * HOUR })
    expect((await push([{ table: 'tasks', row: a }])).body.accepted).toHaveLength(1)

    const r = await push([{ table: 'tasks', row: { ...a, title: '旧设备改的', client_updated_at: t - 3 * HOUR, updated_at: t - 3 * HOUR } }])
    expect(r.status).toBe(200)
    expect(r.body.accepted).toHaveLength(0)
    expect(r.body.conflicts).toHaveLength(1)
    const c = r.body.conflicts[0]
    expect(c.table).toBe('tasks')
    expect(c.id).toBe(idOf(a))
    expect(c.row.title, '回带的必须是服务器版本，不是客户端送来的那一份').toBe('任务')
    expect(c.row.rev).toBe(1)
    expect(c.row.effective_updated_at, '缺了这一列，采纳服务器版本的设备下一轮还是输（stripServerOnly 要在落库前剥掉它）')
      .toBe(t - 2 * HOUR)
    expect(cellOf<string>('tasks', 'title', idOf(a))).toBe('任务')
    expect(cellOf<number>('tasks', 'effective_updated_at', idOf(a)), '冲突不许把服务器基准改写').toBe(t - 2 * HOUR)
  })

  it('时间戳相等视为接受：幂等重发不产生假冲突，也不多出第二行', async () => {
    const t = Date.now() - HOUR
    const a = taskRow({ client_updated_at: t, updated_at: t })
    expect((await push([{ table: 'tasks', row: a }])).body.accepted).toHaveLength(1)
    const again = await push([{ table: 'tasks', row: { ...a, title: '任务', updated_at: t } }])
    expect(again.body.accepted).toHaveLength(1)
    expect(again.body.conflicts).toHaveLength(0)
    expect(again.body.accepted[0].rev).toBe(2)
    expect(countAll('tasks')).toBe(1)
  })

  it('更新的提交值正常接受：只有服务器基准更大时才判冲突', async () => {
    const t = Date.now()
    const a = taskRow({ client_updated_at: t - 5 * HOUR, updated_at: t - 5 * HOUR })
    await push([{ table: 'tasks', row: a }])
    const r = await push([{ table: 'tasks', row: { ...a, title: '新设备改的', client_updated_at: t - HOUR, updated_at: t - HOUR } }])
    expect(r.body.accepted).toHaveLength(1)
    expect(r.body.conflicts).toEqual([])
    expect(cellOf<string>('tasks', 'title', idOf(a))).toBe('新设备改的')
    expect(cellOf<number>('tasks', 'effective_updated_at', idOf(a))).toBe(t - HOUR)
  })
})

/* ------------------------------------------------------------------ *
 * 调用点形状守卫（与 me.test.ts 同一套锚定方式：锚调用点，不锚语句计数）
 * ------------------------------------------------------------------ */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
const sourceOf = (rel: string): string => strip(fs.readFileSync(path.join(SRC, rel), 'utf8'))

describe('push 的源码形状', () => {
  it('路由层不发 401、不写业务表 SQL：401 的唯一出口是 auth/middleware.ts 的 unauthorized()', () => {
    const src = sourceOf('routes/sync.ts')
    expect(src, '本文件不许自己写 401：那会绕过 AUTH_EXPIRED 这条唯一出口（R27-11）').not.toMatch(/status\(401\)|AUTH_EXPIRED|unauthorized\(/)
    expect(src, '路由层不许出现业务表 SQL：要新读法就给仓库层加方法').not.toMatch(/\b(?:SELECT|INSERT INTO|UPDATE|DELETE FROM)\b/)
    expect(src, '本文件也不许 import 未过滤的读法').not.toMatch(/PRAGMA|sqlite_master/)
  })

  it('仓库层一行 SQL 都没有，而且一次 Date.now() 都不调（时钟只从 AppDeps.now 来，R27-8）', () => {
    const src = sourceOf('repos/sync.ts')
    expect(src).not.toMatch(/\b(?:SELECT|INSERT INTO|UPDATE|DELETE FROM)\b/)
    expect(src, '批内逐行取时刻会让同一批的两行拿到不同的比较基准').not.toContain('Date.now')
    const route = sourceOf('routes/sync.ts')
    expect(route, '路由里那次 now() 只许出现在写入口之前，绝不许在循环里').toMatch(/const serverNow = now\(\)/)
  })

  it('push 的白名单来自 core 的列注册表：一张不漏（pull 挂上时同样从这一处取）', () => {
    // 判据**派生自 `SYNCED_TABLES`**，不写死清单：写死的那一版在加第六张表时红得毫无信息量
    // （"expected [...] to deeply equal [五张]"），而它真正要守的是"两张登记表不许漂"。
    const tables = Object.keys(ALLOWED_COLUMNS).sort()
    expect(tables).toEqual([...SYNCED_TABLES].sort())
  })
})
