import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { SYNCED_TABLES, uuidv7, type SyncedTable, type SyncRow } from '@tupor/core'
import { startMockAuthCenter } from './helpers/mock-auth-center.js'
import { startTestServer, type TestServer } from './helpers/test-server.js'
import { PUSH_OUTBOX_RETENTION_MS, TRASH_RETENTION_MS } from '../src/db/connection.js'
import { countLive, rowColumns, writeRow } from '../src/repos/items.js'
import { issueSession, rotateSession, sessionAlive } from '../src/repos/sessions.js'
import { startTrashJanitor, type TrashJanitor } from '../src/services/trash-janitor.js'

/**
 * Task 20：回收站端点 + 30 天物理清除（含 janitor）。
 *
 * 这批用例各自钉住一条会出线上事故的纪律（R30 第 1-7 条，逐条对已落地代码核过）：
 * - **R30-7**：回收站列表**不复用 `rowsSinceRev`**。那张读法是为 pull 设计的，`rev > since` 对每一行
 *   都成立（于是活行也被列进"回收站"），页数又被 `MAX_PAGE` 卡死（于是"回收站里只有一千条"）。
 *   这里两条用例分别钉住这两个受害者：一条断"活行不许混进来"，一条断"1001 枚墓碑一次给全"。
 * - **R30-3 / H21**：`runOnce` 传给 `purgeExpiredTrash` 的 `beforeTs` 必须有守卫。实测
 *   `Infinity - TRASH_RETENTION_MS` 仍是 `Infinity`，而 better-sqlite3 绑 `Infinity` **不抛**：
 *   `DELETE ... WHERE deleted_at < Infinity` 会把**全库所有人**的墓碑一次清空；会话那一侧更糟，
 *   `expires_at <= Infinity` 连带把活会话全收走 = 全场登出。反证用例把"坏时钟一律清理 0 条"钉住，
 *   并在同一条里留一个正向对照 —— 否则"什么都没删"可能只是"根本没东西可删"的假保证。
 * - **R30-4 / H25**：janitor 还要清 `sessions` 里已吊销与已到期的行（Task 17/18 留下的孤儿）。
 *   另一半同样是事故：宽限期内的被轮转父行、活会话、未过期会话一行都不许被收走 ——
 *   收走了就是"两个标签页共用一枚 cookie 时，输家整个端被登出"（R26-10 / R28-1 那条裁决的原点）。
 * - **R30-6**：两条弱断言补牙 —— 401 必须断 `{error:{code:'AUTH_EXPIRED'}}`（写成 `INVALID_ROW`
 *   会让同步引擎抢在 401 分支之前置一面不会自己消失的墙），"不碰别人的行"必须断 `removed` 计数。
 * - **R30-2**：`index.ts` 里 `stop()` 排在 `db.close()` 之前。这一条真正的可观测面在
 *   `tools/smoke-entry.mjs`（清理定时器故意不 `unref`：忘记 stop 时进程不退出，那条 `exit 0` 断言就红），
 *   这里再加一条源码形状守卫，让"摘掉 stop / 调换顺序"在单测阶段就红。
 *
 * 数据库不 mock（真 better-sqlite3 临时文件库），SSO 不 stub；种库走 `repos/items.ts` 的 `writeRow`
 * （R27-1 的播种纪律），只有需要验"push 写进去的东西能不能被回收站读回来"时才打 push。
 */

const ALICE = '101'
const BOB = '2'
const DAY = 86_400_000

let mock: Awaited<ReturnType<typeof startMockAuthCenter>>
let srv: TestServer
const janitors: TrashJanitor[] = []

beforeEach(async () => {
  mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
  srv = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret' })
  await srv.login(mock.codeFor('u_alice'))
})

afterEach(async () => {
  // 每个用例里起过的清理器一律收干净：这里的 timer 是 ref 的（见 trash-janitor.ts 的注释），
  // 忘记 stop 不会"悄悄没事"，而是这个 worker 挂在事件循环上不退。
  for (const j of janitors) j.stop()
  janitors.length = 0
  const errs = (await Promise.allSettled([srv?.close(), mock?.close()])).filter((r) => r.status === 'rejected')
  if (errs.length) throw errs[0]?.reason
})

/* ------------------------------------------------------------------ *
 * 夹具与观测面
 * ------------------------------------------------------------------ */

type Wire = Record<string, unknown>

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
  id: uuidv7(), user_id: user, task_id, remind_at: Date.now() + 3_600_000, delivered_at: null, channel: 'local',
  rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null, ...over,
})
/** 日程（2026-12-16）：不引用别的行。 */
const eventRow = (user = ALICE, over: Wire = {}): Wire => ({
  id: uuidv7(), user_id: user, uid: `uid-${uuidv7()}`, title: '会', note: '', location: '',
  start_at: Date.now() + 3_600_000, end_at: Date.now() + 7_200_000, all_day: false,
  source: 'local', calendar_name: '个人', remind_minutes: null, android_event_id: null,
  rev: 0, client_updated_at: Date.now(), updated_at: Date.now(), deleted_at: null, ...over,
})

/**
 * 六张表各一枚墓碑 + 各一条活行（`task_tags` / `reminders` 引用前两表的 id）。
 * 活行那一半不是装饰：列表端点一旦改走 `rowsSinceRev`，混进来的就是它们。
 */
function seedFiveTombstones(): void {
  const t = taskRow(ALICE, { deleted_at: 5 })
  const g = tagRow(ALICE, { deleted_at: 5 })
  const lt = taskRow(ALICE)
  const lg = tagRow(ALICE)
  srv.db.transaction(() => {
    // `rev` 只是这一堆行之间的相对序号（列表端点不看它），但必须各不相同，
    // 免得哪天有人拿"按 rev 排序"来解释列表的顺序。
    let rev = 10
    const w = (table: SyncedTable, row: Wire): void => { writeRow(srv.db, table, ALICE, row, 1, rev++) }
    w('tasks', t); w('tags', g); w('lists', listRow(ALICE, { deleted_at: 5 }))
    w('task_tags', linkRow(ALICE, String(t.id), String(g.id), { deleted_at: 5 }))
    w('reminders', reminderRow(ALICE, String(t.id), { deleted_at: 5 }))
    // 日程（2026-12-16）也在清理名单里：漏了它，删掉的日程会在回收站里躺满 30 天且清不掉。
    w('calendar_events', eventRow(ALICE, { deleted_at: 5 }))
    w('lists', listRow(ALICE)); w('tasks', lt); w('tags', lg)
    w('task_tags', linkRow(ALICE, String(lt.id), String(lg.id)))
    w('reminders', reminderRow(ALICE, String(lt.id)))
    w('calendar_events', eventRow(ALICE))
  })()
}

/** 第二个身份只需要一行 `users`（外键父），不需要他的会话：避免动到 cookie jar。 */
const seedUser = (id: string): void => {
  srv.db.prepare(`INSERT OR IGNORE INTO users (id, username, role, timezone, created_at) VALUES (?, ?, 'user', 'UTC', 1)`).run(id, `u-${id}`)
}

/** 直接数库：客户端说什么不算，库里有多少行才算。 */
const count = (sql: string): number => srv.db.prepare<[], { c: number }>(sql).get()!.c
const rowCount = (table: SyncedTable, where = '1=1'): number => count(`SELECT COUNT(*) c FROM ${table} WHERE ${where}`)
/** 全库墓碑数（跨用户、跨五张表）：H21 那条反证用例的度量衡。 */
const tombstoneCount = (): number => SYNCED_TABLES.reduce((n, t) => n + rowCount(t, 'deleted_at IS NOT NULL'), 0)

const push = (rows: Wire[], table: SyncedTable = 'tasks') =>
  srv.fetchJson('/api/sync/push', { method: 'POST', body: { rows: rows.map((row) => ({ table, row })) } })

const trash = () => srv.fetchJson('/api/trash')
const purgeAll = () => srv.fetchJson('/api/trash/purge', { method: 'POST' })
const purgeOne = (table: string, id: string) =>
  srv.fetchJson(`/api/trash/${encodeURIComponent(table)}/${encodeURIComponent(id)}`, { method: 'DELETE' })

/** 把响应体收成 `SyncRow[]`：形状收不出来就抛，让"响应不是回收站列表"红在用例里而不是某句 `undefined.length`。 */
function rowsOf(body: unknown): SyncRow[] {
  if (body === null || typeof body !== 'object') throw new Error(`响应体不是对象：${String(JSON.stringify(body))}`)
  const rows = (body as { rows?: unknown }).rows
  if (!Array.isArray(rows)) throw new Error(`rows 不是数组：${String(JSON.stringify(body))}`)
  return rows as SyncRow[]
}

/** 读某一列（与 `sync-push.test.ts` 同一个写法）：主键不存在时返回 `undefined`，
 *  于是下面每一句 `toBe/toBeNull` 都会红，而不是把"行没了"读成一个合法的数值。 */
const cellOf = <T>(table: SyncedTable, column: string, id: string): T | undefined =>
  srv.db.prepare<[string], { v: T | undefined }>(`SELECT ${column} AS v FROM ${table} WHERE id = ?`).get(id)?.v
const sessionRow = (id: string): { id: string } | undefined =>
  srv.db.prepare<[string], { id: string }>(`SELECT id FROM sessions WHERE id = ?`).get(id)

const makeJanitor = (intervalMs: number): TrashJanitor => {
  const j = startTrashJanitor(srv.db, intervalMs)
  janitors.push(j)
  return j
}
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 读源码用（形状守卫）：与 `me.test.ts` / `session.test.ts` 同一套粗粒度剥注释写法。 */
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
const sourceOf = (rel: string): string => strip(fs.readFileSync(path.join(SRC, rel), 'utf8'))

/* ------------------------------------------------------------------ *
 * POST /api/trash/purge
 * ------------------------------------------------------------------ */

describe('POST /api/trash/purge（清空回收站 = 物理删除本用户全部墓碑）', () => {
  it('清空本用户的墓碑并返回条数，未删除的活行一行不动', async () => {
    const tomb = Array.from({ length: 3 }, () => taskRow(ALICE, { deleted_at: Date.now() }))
    const live = Array.from({ length: 2 }, () => taskRow(ALICE))
    expect((await push([...tomb, ...live])).body.accepted).toHaveLength(5)
    // 先证明"回收站里确实躺着 3 枚"，否则下面那句 removed=3 可能数的是别的东西。
    expect(rowCount('tasks', 'deleted_at IS NOT NULL'), '前置：三枚墓碑').toBe(3)

    const r = await purgeAll()
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true, removed: 3 })
    expect(rowCount('tasks', 'deleted_at IS NOT NULL'), '清空之后墓碑必须真的从库里消失').toBe(0)
    expect(rowCount('tasks'), '活行是 2 条，不是 5 条').toBe(2)
    expect(countLive(srv.db, 'tasks', ALICE)).toBe(2)
  })

  it('不碰别人的行：removed 只数本用户那一枚（R30-6：返回值不许被丢弃）', async () => {
    await push([taskRow(ALICE, { deleted_at: Date.now() })])
    seedUser(BOB)
    srv.db.transaction(() => {
      writeRow(srv.db, 'tasks', BOB, taskRow(BOB, { deleted_at: 5 }), 1, 1)
      writeRow(srv.db, 'lists', BOB, listRow(BOB, { deleted_at: 5 }), 1, 2)
      writeRow(srv.db, 'tags', BOB, tagRow(BOB, { deleted_at: 5 }), 1, 3)
    })()
    expect(rowCount('tasks', `user_id = '${BOB}' AND deleted_at IS NOT NULL`), '前置：bob 在 tasks 里也有可清的行').toBe(1)
    expect(tombstoneCount(), '前置：跨表算，bob 三枚 + alice 一枚').toBe(4)

    const r = await purgeAll()
    expect(r.body.removed, 'alice 这一次只该带走她自己那一枚').toBe(1)
    expect(rowCount('tasks', `user_id = '${BOB}'`), 'bob 的墓碑一行都不许被牵连').toBe(1)
    expect(rowCount('lists', `user_id = '${BOB}'`), '逐表清理也必须带归属').toBe(1)
    expect(rowCount('tags', `user_id = '${BOB}'`)).toBe(1)
    expect(rowCount('tasks', `user_id = '${ALICE}' AND deleted_at IS NOT NULL`)).toBe(0)
    expect(tombstoneCount(), '跨表算下来剩下的三枚全是 bob 的').toBe(3)
  })

  it('未登录 → 401 + AUTH_EXPIRED + 中文，一行都不许动（R30-6：只断状态码等于没断）', async () => {
    await push([taskRow(ALICE, { deleted_at: Date.now() }), taskRow(ALICE)])
    const before = rowCount('tasks')
    const anon = await srv.fetchJson('/api/trash/purge', { method: 'POST', cookie: '' })
    expect(anon.status).toBe(401)
    expect(Object.keys(anon.body.error).sort()).toEqual(['code', 'message'])
    expect(anon.body.error.code, '写成 INVALID_ROW 会让引擎抢在 401 分支之前置 blocked:invalid 永久墙').toBe('AUTH_EXPIRED')
    expect(anon.body.error.code).not.toBe('INVALID_ROW')
    expect(/[一-龥]/.test(String(anon.body.error.message)), anon.body.error.message).toBe(true)
    expect(rowCount('tasks'), '401 的这一次一个字节都不该动').toBe(before)
    expect(rowCount('tasks', 'deleted_at IS NOT NULL')).toBe(1)
  })

  it('回收站本来就空时 removed=0 仍然 200：清空是可重入的', async () => {
    await push([taskRow(ALICE)])
    expect((await purgeAll()).body).toEqual({ ok: true, removed: 0 })
    expect((await purgeAll()).body).toEqual({ ok: true, removed: 0 })
    expect(rowCount('tasks'), '活行不许被"再清一次"带走').toBe(1)
  })

  it('六张同步表都在清理名单里：一张不漏（漏一张 = 那张表的墓碑永不消失）', async () => {
    seedFiveTombstones()
    for (const table of SYNCED_TABLES) {
      expect(rowCount(table, 'deleted_at IS NOT NULL'), `前置：${table} 要有墓碑`).toBe(1)
      expect(rowCount(table), `前置：${table} 还要有一条活行`).toBe(2)
    }
    expect((await purgeAll()).body.removed).toBe(SYNCED_TABLES.length)
    for (const table of SYNCED_TABLES) {
      expect(rowCount(table, 'deleted_at IS NOT NULL'), `${table} 里还有墓碑`).toBe(0)
      expect(rowCount(table), `${table} 的活行被清空回收站带走了`).toBe(1)
    }
  })
})

/* ------------------------------------------------------------------ *
 * GET /api/trash
 * ------------------------------------------------------------------ */

describe('GET /api/trash（回收站列表：仓库层的墓碑读法，绝不复用 rowsSinceRev，R30-7）', () => {
  it('只出墓碑、不出活行，六张表都覆盖', async () => {
    seedFiveTombstones()
    const r = await trash()
    expect(r.status).toBe(200)
    const rows = rowsOf(r.body)
    expect(rows.map((x) => x.table).sort(), '墓碑必须逐表收齐，活行一条都不许混进来').toEqual([...SYNCED_TABLES].sort())
    for (const x of rows) {
      expect(x.row.deleted_at, `${x.table}：列表里出现了活行（说明它改走了 rowsSinceRev）`).not.toBeNull()
      expect(String(x.row.user_id)).toBe(ALICE)
    }
    // 反向对照：库里确实还有同样多的活行没被列出来（否则"只出墓碑"可能只是"什么都没出"）。
    expect(countLive(srv.db, 'tasks', ALICE)).toBe(1)
    expect(rowCount('tasks')).toBe(2)
  })

  it('每一行的列集合逐字等于白名单：这一条钉住"没写成 SELECT *"', async () => {
    seedFiveTombstones()
    const rows = rowsOf((await trash()).body)
    expect(rows).toHaveLength(SYNCED_TABLES.length)
    for (const table of SYNCED_TABLES) {
      const row = rows.find((x) => x.table === table)
      expect(row, `列表里少了 ${table}`).toBeDefined()
      expect(Object.keys(row!.row), `${table}：列集合/列序不许漂移`).toEqual(rowColumns(table))
    }
  })

  it('1001 枚墓碑一次给全：列表不受 rev 分页语义约束（R30-7 的另一半）', async () => {
    // `rowsSinceRev` 的 `ORDER BY rev LIMIT ?` 与 `rev > since` 是它的语义本体；
    // 拿它当列表用，这一千零一枚会变成"最多一千枚"，而界面上一切看起来正常。
    srv.db.transaction(() => {
      for (let i = 0; i < 1001; i++) {
        writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { id: uuidv7(), deleted_at: 5 }), 1, i + 1)
      }
    })()
    expect(rowCount('tasks', 'deleted_at IS NOT NULL'), '前置：1001 枚墓碑').toBe(1001)
    const rows = rowsOf((await trash()).body)
    expect(rows.filter((x) => x.table === 'tasks'), '一页 1000 的截断在这里就是"用户的回收站少了一条"').toHaveLength(1001)
    expect(new Set(rows.map((x) => String(x.row.id))).size).toBe(1001)
    expect((await purgeAll()).body.removed).toBe(1001)
  })

  it('按 deleted_at 倒序（界面"最近删的在最前面"的根据）', async () => {
    srv.db.transaction(() => {
      writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { id: 'old', deleted_at: 100 }), 1, 1)
      writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { id: 'mid', deleted_at: 200 }), 1, 2)
      writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { id: 'new', deleted_at: 300 }), 1, 3)
    })()
    expect(rowsOf((await trash()).body).map((x) => Number(x.row.deleted_at))).toEqual([300, 200, 100])
  })

  it('别人的墓碑一枚都读不到', async () => {
    seedFiveTombstones()
    seedUser(BOB)
    srv.db.transaction(() => {
      writeRow(srv.db, 'tasks', BOB, taskRow(BOB, { id: 'bob-tomb', deleted_at: 999 }), 1, 1)
      writeRow(srv.db, 'lists', BOB, listRow(BOB, { id: 'bob-list', deleted_at: 999 }), 1, 2)
    })()
    const rows = rowsOf((await trash()).body)
    expect(rows.every((x) => String(x.row.user_id) === ALICE), '归属过滤必须在仓库层，不在调用方的自觉里').toBe(true)
    expect(rows.some((x) => Number(x.row.deleted_at) === 999), 'bob 的墓碑漏进来了').toBe(false)
    expect(rowCount('tasks', `user_id = '${BOB}'`), '对照：bob 那两枚确实躺在库里').toBe(1)
  })

  it('未登录读不到回收站：401 + AUTH_EXPIRED（与 /api/me、/api/sync 同一条出口）', async () => {
    seedFiveTombstones()
    const anon = await srv.fetchJson('/api/trash', { cookie: '' })
    expect(anon.status).toBe(401)
    expect(anon.body.error.code).toBe('AUTH_EXPIRED')
    expect(Object.keys(anon.body.error).sort()).toEqual(['code', 'message'])
  })

  it('响应透出 retention_ms 与 server_now：剩余天数的数字只有服务器这一份来源（R40-3）', async () => {
    const now = Date.now()
    writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { id: 't-days', deleted_at: now - 10 * DAY }), now, 1)
    const before = Date.now()
    const r = await trash()
    const after = Date.now()
    expect(r.status).toBe(200)
    // `rows` 那一格不许被顺手改掉（客户端 `isTrashList` 与 `data.test.ts` 的桩都骑在它上面）。
    expect(rowsOf(r.body).map((x) => String(x.row.id))).toEqual(['t-days'])
    expect(r.body.retention_ms, '保留期原样透出 janitor 正在用的那份常量，界面与清除器读同一个数').toBe(TRASH_RETENTION_MS)
    expect(typeof r.body.server_now).toBe('number')
    expect(Number(r.body.server_now)).toBeGreaterThanOrEqual(before)
    expect(Number(r.body.server_now)).toBeLessThanOrEqual(after)
  })

  it('恢复 = 把 deleted_at 置空再 push（spec §6）：恢复之后列表里没有它，而 rev 与 effective_updated_at 照常推进', async () => {
    const a = taskRow(ALICE)
    const id = String(a.id)
    expect((await push([a])).body.accepted).toHaveLength(1)
    const bornRev = Number(cellOf<number>('tasks', 'rev', id))

    const delAt = Date.now() + 1000
    const del = await push([{ ...a, deleted_at: delAt, client_updated_at: delAt, updated_at: delAt }])
    expect(del.body.accepted).toHaveLength(1)
    const tombRev = Number(del.body.accepted[0].rev)
    expect(tombRev, '删除是一次普通更新：它也要占一个新序号').toBeGreaterThan(bornRev)
    expect(cellOf<number>('tasks', 'effective_updated_at', id), '删除那一轮已经写了比较基准').toBe(delAt)
    expect(rowsOf((await trash()).body).map((x) => String(x.row.id))).toEqual([id])

    const restoredAt = Date.now() + 2000
    const back = await push([{ ...a, deleted_at: null, client_updated_at: restoredAt, updated_at: restoredAt }])
    expect(back.body.accepted).toHaveLength(1)
    expect(cellOf<number>('tasks', 'deleted_at', id), '恢复就是把那一格置空').toBeNull()
    expect(Number(cellOf<number>('tasks', 'rev', id)), '恢复同样进 rev：别端的增量靠它').toBeGreaterThan(tombRev)
    expect(cellOf<number>('tasks', 'effective_updated_at', id), '恢复的比较基准按 push 的口径写（客户端自报值，坏时钟才降级成 server_now）')
      .toBe(restoredAt)
    expect(rowsOf((await trash()).body), '恢复之后它就不在回收站里了').toHaveLength(0)
    expect(countLive(srv.db, 'tasks', ALICE), '恢复的行重新占额度').toBe(1)
  })

  describe('server_now 与 push 走同一个时钟接缝（R40-3 / H13）', () => {
    const FIXED = 1_700_000_000_000
    let srv2: TestServer | null = null
    afterEach(async () => {
      const s = srv2
      srv2 = null
      if (s) await s.close()
    })
    it('注入时钟取的那一次就是响应里的 server_now，而不是 Date.now()', async () => {
      srv2 = await startTestServer({
        ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', now: () => FIXED,
      })
      await srv2.login(mock.codeFor('u_alice'))
      writeRow(srv2.db, 'tasks', ALICE, taskRow(ALICE, { id: 'sk', deleted_at: FIXED - 1000 }), FIXED, 1)
      const r = await srv2.fetchJson('/api/trash')
      expect(r.status).toBe(200)
      expect(rowsOf(r.body).map((x) => String(x.row.id))).toEqual(['sk'])
      expect(r.body.retention_ms).toBe(TRASH_RETENTION_MS)
      expect(r.body.server_now, 'server_now 必须是 AppDeps.now 取的那一次：与 push 同一口径，倒计时才不会各读各的钟').toBe(FIXED)
    })
  })
})

/* ------------------------------------------------------------------ *
 * DELETE /api/trash/:table/:id
 * ------------------------------------------------------------------ */

describe('DELETE /api/trash/:table/:id（彻底删除单条）', () => {
  it('只带走那一枚墓碑：同表其余墓碑与活行原样', async () => {
    const gone = taskRow(ALICE, { deleted_at: 5 })
    const kept = taskRow(ALICE, { deleted_at: 6 })
    const live = taskRow(ALICE)
    srv.db.transaction(() => {
      writeRow(srv.db, 'tasks', ALICE, gone, 1, 1)
      writeRow(srv.db, 'tasks', ALICE, kept, 1, 2)
      writeRow(srv.db, 'tasks', ALICE, live, 1, 3)
    })()
    const r = await purgeOne('tasks', String(gone.id))
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true, removed: 1 })
    expect(cellOf<number>('tasks', 'deleted_at', String(kept.id))).toBe(6)
    expect(cellOf<number>('tasks', 'deleted_at', String(live.id)), '活行当然还在（它本来就不在回收站里）').toBeNull()
    expect(rowCount('tasks')).toBe(2)
  })

  it('别人的墓碑、自己名下的活行、不存在的主键一律 404 且一行不动', async () => {
    seedUser(BOB)
    writeRow(srv.db, 'tasks', BOB, taskRow(BOB, { id: 'bob-tomb', deleted_at: 5 }), 1, 1)
    const mine = taskRow(ALICE, { id: 'alice-tomb', deleted_at: 5 })
    writeRow(srv.db, 'tasks', ALICE, mine, 1, 2)
    const live = taskRow(ALICE, { id: 'alice-live' })
    writeRow(srv.db, 'tasks', ALICE, live, 1, 3)

    const stolen = await purgeOne('tasks', 'bob-tomb')
    expect(stolen.status, '越权一律 404 而不是 403：spec §7「不泄漏该记录存在」').toBe(404)
    expect(stolen.body.error.code).toBe('NOT_FOUND')
    expect(stolen.body.removed, '被拒的这一次没有"删了 0 行还说成功"').toBeUndefined()
    expect(rowCount('tasks', `user_id = '${BOB}'`), 'bob 那一行没被动过').toBe(1)

    expect((await purgeOne('tasks', 'alice-live')).status, '活行不许从这个入口被物理删除（那是绕过 push 的 REST DELETE）').toBe(404)
    expect(rowCount('tasks', "id = 'alice-live'")).toBe(1)
    expect((await purgeOne('tasks', 'never-existed')).status).toBe(404)

    expect((await purgeOne('tasks', 'alice-tomb')).body).toEqual({ ok: true, removed: 1 })
    expect(rowCount('tasks', `user_id = '${BOB}'`), '收走自己那一枚的同时，别人的那一枚仍在').toBe(1)
  })

  it('未知表名 → 400 + 中文 INVALID_ROW，一句 SQL 都没执行', async () => {
    for (const hostile of ['sessions', 'users', 'TASKS', 'task_tags ', 'notes']) {
      const r = await purgeOne(hostile, '1')
      expect(r.status, hostile).toBe(400)
      expect(r.body.error.code, hostile).toBe('INVALID_ROW')
      expect(/[一-龥]/.test(String(r.body.error.message)), `${hostile} 的文案必须中文：${String(r.body.error.message)}`).toBe(true)
    }
    const injection = await purgeOne("users; DROP TABLE tasks--", '1')
    expect(injection.status).toBe(400)
    expect(count('SELECT COUNT(*) c FROM users'), '表名先过白名单才碰 SQL：注入串根本没进语句').toBe(1)
    expect(count('SELECT COUNT(*) c FROM tasks')).toBe(0)
  })

  it('未登录删不掉：401 + AUTH_EXPIRED，墓碑仍在', async () => {
    writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { id: 'tomb-1', deleted_at: 5 }), 1, 1)
    const anon = await srv.fetchJson('/api/trash/tasks/tomb-1', { method: 'DELETE', cookie: '' })
    expect(anon.status).toBe(401)
    expect(anon.body.error.code).toBe('AUTH_EXPIRED')
    expect(rowCount('tasks', 'deleted_at IS NOT NULL')).toBe(1)
  })
})

/* ------------------------------------------------------------------ *
 * janitor：30 天物理清除（R30-1/2/3）
 * ------------------------------------------------------------------ */

describe('回收站 30 天自动清除（startTrashJanitor.runOnce）', () => {
  it('runOnce 只清超期的墓碑，未过期与活行不动', () => {
    const now = Date.now()
    srv.db.transaction(() => {
      writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { id: 'old', deleted_at: now - TRASH_RETENTION_MS - 1000 }), now, 1)
      writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { id: 'new', deleted_at: now - 1000 }), now, 2)
      writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { id: 'live' }), now, 3)
    })()
    const j = makeJanitor(0)
    expect(j.runOnce(now)).toBe(1)
    expect(rowCount('tasks', "id = 'new'"), '未过期墓碑留着：30 天是保留期，不是即时删除').toBe(1)
    expect(rowCount('tasks', "id = 'live'")).toBe(1)
    expect(rowCount('tasks', "id = 'old'")).toBe(0)
    j.stop()
  })

  it('边界：恰好 30 天不算超期（严格小于）', () => {
    const now = Date.now()
    writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { id: 'edge', deleted_at: now - TRASH_RETENTION_MS }), now, 1)
    const j = makeJanitor(0)
    expect(j.runOnce(now)).toBe(0)
    expect(rowCount('tasks', "id = 'edge'")).toBe(1)
    // 正向对照：再过 1 毫秒它就没了 —— 否则上面那句 0 可能只是"删不动"。
    expect(j.runOnce(now + 1)).toBe(1)
    expect(rowCount('tasks', "id = 'edge'")).toBe(0)
    j.stop()
  })

  it('H21 反证：坏时钟一律清理 0 条，全库墓碑与活会话一行不少', () => {
    const now = Date.now()
    seedUser(BOB)
    srv.db.transaction(() => {
      // 跨用户跨表：守卫失效时受害者是**所有人**，不只是当前登录者。
      writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { id: 'a-old', deleted_at: now - TRASH_RETENTION_MS - 1000 }), now, 1)
      writeRow(srv.db, 'tasks', BOB, taskRow(BOB, { id: 'b-old', deleted_at: now - TRASH_RETENTION_MS - 1000 }), now, 1)
      writeRow(srv.db, 'tags', BOB, tagRow(BOB, { id: 'b-tag', deleted_at: 1 }), now, 2)
      writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { id: 'a-live' }), now, 2)
    })()
    const tombs = tombstoneCount()
    const tags = rowCount('tags')
    const tasks = rowCount('tasks')
    const sessions = count('SELECT COUNT(*) c FROM sessions')
    expect(tombs, '前置：三枚"beforeTs=+∞ 会全部当成超期"的墓碑').toBe(3)
    expect(sessions, '前置：登录会话在库里').toBeGreaterThanOrEqual(1)

    const j = makeJanitor(0)
    for (const bogus of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, 0, TRASH_RETENTION_MS - 1]) {
      expect(j.runOnce(bogus), `runOnce(${String(bogus)}) 必须清理 0 条`).toBe(0)
    }
    expect(tombstoneCount()).toBe(tombs)
    expect(rowCount('tags')).toBe(tags)
    expect(rowCount('tasks')).toBe(tasks)
    expect(count('SELECT COUNT(*) c FROM sessions'), '坏时钟不许把活会话一起收走').toBe(sessions)
    expect(count('SELECT COUNT(*) c FROM users')).toBe(2)

    // 正向对照：守卫放过的那个正常时刻确实删得动，上面那五句"没删"不是空话。
    expect(j.runOnce(now)).toBe(tombs)
    expect(tombstoneCount()).toBe(0)
    expect(rowCount('tasks', "id = 'a-live'"), '活行不在清理名单里').toBe(1)
    j.stop()
  })

  it('默认时刻就是 Date.now()：不传参数也照样清得动（index.ts 依赖的正是这一格）', () => {
    writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { id: 'old', deleted_at: Date.now() - TRASH_RETENTION_MS - 60_000 }), Date.now(), 1)
    expect(makeJanitor(0).runOnce()).toBe(1)
    expect(rowCount('tasks', "id = 'old'")).toBe(0)
  })
})

/* ------------------------------------------------------------------ *
 * janitor：投递台账的保留期（2026-12-17 补）
 * ------------------------------------------------------------------ */

/**
 * `push_outbox` 此前**只增不删**：全仓唯一一句 `DELETE FROM push_outbox` 在注销路径上。
 * 这一组钉的是"补上的那一句真的只删该删的"。
 *
 * 三个判据各自对应一种"删错了"的现场，缺任何一条都会让某个用户收到重复提醒或丢失台账：
 * ① 已发 + 超期 → 删（否则表只涨不落，`NOT EXISTS` 子查询与备份一直在为历史行付代价）；
 * ② 已发 + 未超期 → 留（运维要能查最近一个月发过什么）；
 * ③ **没发出去**（`sent_at IS NULL`）→ 无论多老都留 —— 删了它，dispatcher 会把同一条提醒
 *    再发一遍，而用户已经收到过一次了。这一条是整组里最要紧的。
 */
describe('投递台账保留期（push_outbox 不再只增不删）', () => {
  /** 直接插一行台账：`insertOutbox` 会去重，而这里要的正是"几个不同时刻的历史行"。 */
  const seedOutbox = (over: { sent_at: number | null; remind_at: number; user?: string }): string => {
    const id = uuidv7()
    const user = over.user ?? ALICE
    srv.db.prepare(
      `INSERT INTO push_outbox (id, user_id, reminder_id, task_id, remind_at, channel, title, url, created_at, attempts, sent_at)
       VALUES (?, ?, ?, ?, ?, 'push', '任务标题', NULL, ?, 0, ?)`,
    ).run(id, user, uuidv7(), uuidv7(), over.remind_at, over.remind_at, over.sent_at)
    return id
  }
  const outboxHas = (id: string): boolean =>
    count(`SELECT COUNT(*) c FROM push_outbox WHERE id = '${id}'`) === 1

  it('已发且超期的删掉；已发未超期与没发出去的都留着', () => {
    const now = Date.now()
    const old = now - PUSH_OUTBOX_RETENTION_MS - 60_000
    const fresh = now - 1000

    const staleSent = seedOutbox({ sent_at: old, remind_at: old })
    const freshSent = seedOutbox({ sent_at: fresh, remind_at: fresh })
    // 没发出去的那一行：比保留期还老，但 `sent_at IS NULL` —— 它是"还欠着"的账。
    const unsent = seedOutbox({ sent_at: null, remind_at: old })

    expect(count('SELECT COUNT(*) c FROM push_outbox'), '前置：三行台账').toBe(3)

    const j = makeJanitor(0)
    // 返回的条数里含这一条：`runOnce` 的返回值是"本轮真删了几行"，不许丢弃。
    expect(j.runOnce(now), '这一轮只该删掉那一行超期的已发台账').toBe(1)

    expect(outboxHas(staleSent), '已发 + 超期：必须删掉，否则这张表只涨不落').toBe(false)
    expect(outboxHas(freshSent), '已发但还在保留期内：运维要能查，不许删').toBe(true)
    expect(outboxHas(unsent), '没发出去的行无论多老都不许删 —— 删了就会把同一条提醒再发一遍').toBe(true)
  })

  it('边界：恰好保留期那一天不删（严格小于），再过 1 毫秒才删', () => {
    const now = Date.now()
    const edge = now - PUSH_OUTBOX_RETENTION_MS
    const id = seedOutbox({ sent_at: edge, remind_at: edge })
    const j = makeJanitor(0)
    expect(j.runOnce(now), '恰好 30 天不算超期').toBe(0)
    expect(outboxHas(id)).toBe(true)
    // 正向对照：再过 1 毫秒它就没了 —— 否则上面那句 0 可能只是"删不动"。
    expect(j.runOnce(now + 1)).toBe(1)
    expect(outboxHas(id)).toBe(false)
  })

  it('坏时钟一律不碰台账（与墓碑/会话共用同一道守卫）', () => {
    const now = Date.now()
    const id = seedOutbox({ sent_at: now - PUSH_OUTBOX_RETENTION_MS - 60_000, remind_at: now - PUSH_OUTBOX_RETENTION_MS - 60_000 })
    const j = makeJanitor(0)
    for (const bogus of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, 0, TRASH_RETENTION_MS - 1]) {
      expect(j.runOnce(bogus), `runOnce(${String(bogus)}) 不许删台账`).toBe(0)
    }
    expect(outboxHas(id), '坏时钟不是把投递台账抹掉的理由').toBe(true)
  })

  it('跨用户：别人的超期台账一起收（与墓碑那一条同一条口径）', () => {
    seedUser(BOB)
    const now = Date.now()
    const old = now - PUSH_OUTBOX_RETENTION_MS - 60_000
    const a = seedOutbox({ sent_at: old, remind_at: old })
    const b = seedOutbox({ sent_at: old, remind_at: old, user: BOB })
    expect(makeJanitor(0).runOnce(now), '两个用户的超期台账都该收').toBe(2)
    expect(outboxHas(a)).toBe(false)
    expect(outboxHas(b)).toBe(false)
  })
})

/* ------------------------------------------------------------------ *
 * janitor：H25 的会话收口
 * ------------------------------------------------------------------ */

interface SeededSessions { now: number; live: string; expired: string; revokedOld: string; revokedFresh: string; childFresh: string }

/**
 * 一次种齐四类会话行，全部走 `repos/sessions.ts` 的真函数（不 UPDATE 数据去伪造）：
 * - 活会话：beforeEach 那次真登录留下的那一行 + 手动签发的 `live`；
 * - 已到期：61 天前签发的 60 天 TTL 会话；
 * - 已吊销且过了 30 秒宽限期：拿"一分钟前"的时刻真轮转一次，父行 `revoked_at = now-60_000`；
 * - 刚被轮转走的父行（宽限期内）+ 它的孩子行：拿 `now` 真轮转一次。
 */
function seedSessions(): SeededSessions {
  const now = Date.now()
  const cfg = srv.config
  const live = issueSession(srv.db, ALICE, 'web', null, cfg, now)
  const expired = issueSession(srv.db, ALICE, 'windows', null, cfg, now - 61 * DAY)
  const old = issueSession(srv.db, ALICE, 'android', null, cfg, now - 60 * DAY)
  expect(rotateSession(srv.db, old.refreshToken, cfg, now - 60_000),
    '前置：一分钟前那次轮转必须真的发生（否则"父行被收走"是空话）').not.toBeNull()
  const fresh = issueSession(srv.db, ALICE, 'web', null, cfg, now)
  const rotatedFresh = rotateSession(srv.db, fresh.refreshToken, cfg, now)
  expect(rotatedFresh, '前置：宽限期内这一次轮转必须真的发生').not.toBeNull()
  return { now, live: live.id, expired: expired.id, revokedOld: old.id, revokedFresh: fresh.id, childFresh: rotatedFresh!.id }
}

describe('janitor 同时收走失效会话（H25：Task 17/18 留下的孤儿行）', () => {
  it('已吊销（过了宽限期）与已到期的行被收走，removed 数得清', () => {
    const s = seedSessions()
    expect(sessionAlive(srv.db, s.childFresh, s.now), '前置：宽限期孩子的链还活着').toBe(true)
    const j = makeJanitor(0)
    expect(j.runOnce(s.now), '这一轮只该收到期的那一行 + 过了宽限期的父行').toBe(2)
    expect(sessionRow(s.expired), '已到期的会话行必须被收走（H25）').toBeUndefined()
    expect(sessionRow(s.revokedOld), '过了宽限期的被轮转父行必须被收走（H25）').toBeUndefined()
    j.stop()
  })

  it('活会话与未过期会话一行都不许被收走，Cookie 侧仍然认这枚凭据', async () => {
    const s = seedSessions()
    const before = count('SELECT COUNT(*) c FROM sessions')
    const removed = makeJanitor(0).runOnce(s.now)
    // 先断"谁还该站着"，再数倒下了几个：变异实测把宽限期那道下界写掉时，
    // 如果先数数字，具名文案就被 `toBe(2)` 挡在后面，红是红了但说不出是哪一行被冤枉了。
    expect(sessionRow(s.live), '活会话被 janitor 收走 = 用户被踢下线').toBeDefined()
    expect(sessionRow(s.revokedFresh), '宽限期内的父行还承担着"救回输家标签页"，收不得').toBeDefined()
    expect(sessionRow(s.childFresh), '宽限期救回来的兄弟行是没过期会话，同样收不得').toBeDefined()
    expect(sessionAlive(srv.db, s.live, s.now)).toBe(true)
    expect(removed, '只该收到期的那一行 + 过了宽限期的父行').toBe(2)
    expect(count('SELECT COUNT(*) c FROM sessions'), '一行都不许多收').toBe(before - 2)
    // 用户可观测的那一侧：jar 里那枚 AT 靠的正是活会话，收走了这里就是 401。
    expect((await srv.fetchJson('/api/me')).status).toBe(200)
    expect((await trash()).status).toBe(200)
  })

  it('宽限期一过，同一枚父行下一轮就被收走；它救回来的兄弟行仍留着', () => {
    const s = seedSessions()
    const j = makeJanitor(0)
    const first = j.runOnce(s.now)
    expect(sessionRow(s.revokedFresh), '前置：宽限期内留着它，是为了那 30 秒里的输家标签页').toBeDefined()
    expect(first).toBe(2)
    expect(j.runOnce(s.now + 31_000), '宽限期之后的那一轮起，它只是孤儿行').toBe(1)
    expect(sessionRow(s.revokedFresh)).toBeUndefined()
    expect(sessionRow(s.childFresh), '兄弟行还没到期，收走它就是把人踢下线').toBeDefined()
    expect(sessionRow(s.live)).toBeDefined()
    j.stop()
  })
})

/* ------------------------------------------------------------------ *
 * janitor 的定时器与停机接线
 * ------------------------------------------------------------------ */

describe('janitor 的定时器与停机接线（R30-2）', () => {
  it('intervalMs > 0 会按周期自己跑一轮；stop() 之后不再跑，且 stop() 幂等', async () => {
    const now = Date.now()
    const expiredAt = now - TRASH_RETENTION_MS - 1000
    writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { id: 'auto-1', deleted_at: expiredAt }), now, 1)
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {})
    const j = startTrashJanitor(srv.db, 10)
    janitors.push(j)
    for (let i = 0; i < 200 && rowCount('tasks', "id = 'auto-1'") === 1; i++) await wait(10)
    expect(rowCount('tasks', "id = 'auto-1'"), '定时器必须自己把超期墓碑收走（不能只等人来敲 runOnce）').toBe(0)
    expect(logged.mock.calls.map((c) => String(c[0])).some((l) => l.includes('物理清除')), '清理动作必须在服务器日志里留痕').toBe(true)

    writeRow(srv.db, 'tasks', ALICE, taskRow(ALICE, { id: 'auto-2', deleted_at: expiredAt }), now, 2)
    j.stop()
    j.stop() // 幂等：停机路径可能被敲两次（SIGINT 与 SIGTERM 同时到）
    await wait(120)
    expect(rowCount('tasks', "id = 'auto-2'"), 'stop() 之后这一轮就不该再跑了').toBe(1)
    logged.mockRestore()
  })

  it('intervalMs = 0 只给出 runOnce，不挂任何定时器（测试基座的用法）', () => {
    const j = makeJanitor(0)
    expect(() => j.stop()).not.toThrow()
    expect(j.runOnce(Number.NaN)).toBe(0)
  })

  it('index.ts 的接线形状：监听成功之后才起清理器，stop() 排在 db.close() 之前', () => {
    const src = sourceOf('index.ts')
    const listen = src.indexOf(`once('listening'`)
    const start = src.indexOf('startTrashJanitor(')
    expect(listen, '找不到 listen 成功的回调：这条守卫在空转').toBeGreaterThanOrEqual(0)
    expect(start, 'index.ts 必须真的启动清理器（否则"30 天保留期"只是注释）').toBeGreaterThan(listen)
    expect(start, '就绪日志之前不许有别的输出：smoke:entry 断的是"第一行就是就绪日志"').toBeLessThan(src.indexOf('Tupor 服务已启动'))

    // P4 之后收尾链抽成了 `finishClose()`（正常回调与强制超时两条路共用一份），所以这两处的
    // 形状守卫也跟着挪：先钉"收尾函数里 stop() 在 db.close() 之前"，再钉"两条路都只走这一份"。
    const at = src.indexOf('const finishClose')
    expect(at, '找不到收尾函数：这条守卫在空转').toBeGreaterThanOrEqual(0)
    const shutdownAt = src.indexOf('const shutdown', at)
    expect(shutdownAt, '找不到优雅关闭处理').toBeGreaterThanOrEqual(0)
    const body = src.slice(at, shutdownAt)
    const stop = body.indexOf('.stop()')
    expect(stop, '停机路径必须调用 janitor 的 stop()：那句"定时器必须在 db.close 之前停"的承诺不能是空头').toBeGreaterThanOrEqual(0)
    expect(body.indexOf('db.close()'), 'db.close() 绝不许排在 stop() 之前：清理器会撞在已关闭的句柄上').toBeGreaterThan(stop)

    const shutdownBody = src.slice(shutdownAt, src.indexOf('for (const signal', shutdownAt))
    const routed = shutdownBody.split('finishClose(').length - 1
    expect(routed, '正常回调与强制超时两条路都必须走同一份收尾（数到的调用处不对）').toBe(2)
  })

  it('/api/trash 挂在两层限流之后，并且和 /api/me、/api/sync 一样过 requireAuth', () => {
    // 这条守卫读**原文件**而不是 `sourceOf()`：那套粗粒度剥注释会把 `app.ts` 注释里的 `/api/sso/*`
    // 当成块注释的起点，一路吃掉后面十行真代码（实测），于是 `indexOf` 永远 -1、守卫只会假红不会假绿。
    // 改成按行首锚定的正则，注释里出现的同名字样就匹配不上。
    const src = fs.readFileSync(path.join(SRC, 'app.ts'), 'utf8')
    const lineOf = (re: RegExp): number => {
      const m = re.exec(src)
      expect(m, `app.ts 里找不到挂载行 ${re.source}：这条守卫在空转`).not.toBeNull()
      return src.slice(0, m!.index).split('\n').length
    }
    const general = lineOf(/^[ ]*app\.use\('\/api', apiLimiters/m)
// P3 批4 往这一档桶里追加了 `/auth/native`（深链那一跳也要吃防爆破）。守卫放宽的只是数组长度，
    // 这一行仍必须存在且带 authLimiters —— 少了前缀或整行挪走，照样红。
    
    const bucket = lineOf(/^[ ]*app\.use\(\['\/api\/sso', '\/api\/auth\/refresh'(?:, '[^']*')\], authLimiters/m)
    const trashAt = lineOf(/^[ ]*app\.use\('\/api\/trash', requireAuth\(deps\), createTrashRouter\(deps\)\)/m)
    expect(trashAt, '回收站端点被挪到限流之前 = spec §13 那一格静默失效').toBeGreaterThan(general)
    expect(trashAt, 'general 桶必须在它前面，防爆破桶也不许绕过它').toBeGreaterThan(bucket)
  })

  it('routes/trash.ts 里没有业务表 SQL，也不自己写 401，身份只从 req.user 取', () => {
    const src = sourceOf('routes/trash.ts')
    expect(src, '数据面 SQL 只许住在 repos/items.ts')
      .not.toMatch(/(?:SELECT|INSERT INTO|UPDATE|DELETE FROM)\s+(?:tasks|lists|tags|task_tags|reminders)\b/)
    expect(src, '401 的唯一出口是 auth/middleware.ts 的 unauthorized()：本文件不许自己发 401')
      .not.toMatch(/status\(401\)|AUTH_EXPIRED|unauthorized\(/)
    expect(src, '兜一层 if (!req.user) 会把"摘掉 requireAuth 就红成 500"这条护栏拆掉')
      .toMatch(/req\.user!/)
    expect(src, '兜底 401 一律禁止').not.toMatch(/if \(!req\.user\)/)
  })
})
