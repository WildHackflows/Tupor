import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { uuidv7 } from '@tupor/core'
import { startMockAuthCenter } from './helpers/mock-auth-center.js'
import { startTestServer, type TestServer } from './helpers/test-server.js'
import { QUOTA } from '../src/db/connection.js'
import { countLive, writeRow } from '../src/repos/items.js'
import { getUser, setTimezone } from '../src/repos/users.js'
import { sessionAlive } from '../src/repos/sessions.js'
import { verifyAccess } from '../src/auth/jwt.js'

/**
 * Task 18：`/api/me`（身份 + 用量 + 时区 + 注销物理删除）。
 *
 * 三条纪律决定了这里的写法（R27 / R29，逐条对着已落地代码核过）：
 * 1. **播种一律用 `repos/items.ts` 的 `writeRow` 直接种库**（R27-1）。计划正文用的是
 *    `POST /api/sync/push`，那是 Task 19 的产物，在这里必然 404 —— 于是 `usage` 恒 0、
 *    "越界必撞"与"含墓碑全部删除"双双退化成空断言。
 * 2. **"另一个用户"必须在同一个库里**（R27-2）。正文那句 `other = await startTestServer(...)`
 *    会 `mkdtemp` + 新 sqlite，测的是"两个互不相干的库互不相干"这句废话。这里第二个身份
 *    走 `mock.codeFor('u_root')` 的真登录 + `writeRow` 种库，同一张表里躺着两种归属。
 * 3. **注销要断到用户可观测那一侧**（R27-4 / R29-4）：除了"库里没有残留行（含墓碑）"，
 *    必须断手上那枚旧 AT 再打 `/api/me` 得 401；`user_seq` 没有外键，必须显式删并有用例钉住。
 *
 * 数据库不 mock（真 better-sqlite3 临时文件库）、SSO 不 stub（真 HTTP 打 mock-auth-center）。
 */

const ALICE = '101'
const ROOT = '1'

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
 * 夹具与观测helper
 * ------------------------------------------------------------------ */

const valueOf = (jar: string, name: string): string => {
  const m = new RegExp(`(?:^|; )${name}=([^;]*)`).exec(jar)
  expect(m, `cookie jar 里应当有 ${name}，实际：${jar}`).not.toBeNull()
  return decodeURIComponent(String(m![1]))
}
const atOf = (jar: string): string => valueOf(jar, 'tupor_at')
const rtOf = (jar: string): string => valueOf(jar, 'tupor_rt')
const pair = (at: string, rt: string): string => `tupor_at=${encodeURIComponent(at)}; tupor_rt=${encodeURIComponent(rt)}`

/** 该用户名下的行都会带上 `user_id` 这一列；注销之后每一张都必须是零。 */
const OWNED_TABLES = ['tasks', 'lists', 'tags', 'task_tags', 'reminders', 'calendar_events', 'devices', 'user_seq', 'sessions'] as const
type OwnedTable = typeof OWNED_TABLES[number]
const countFor = (s: TestServer, table: OwnedTable, userId: string): number =>
  s.db.prepare<[string], { c: number }>(`SELECT COUNT(*) c FROM ${table} WHERE user_id = ?`).get(userId)!.c
const countUsers = (s: TestServer, id: string): number =>
  s.db.prepare<[string], { c: number }>(`SELECT COUNT(*) c FROM users WHERE id = ?`).get(id)!.c
const aliveSessions = (s: TestServer, userId: string): number =>
  s.db.prepare<[string], { c: number }>(`SELECT COUNT(*) c FROM sessions WHERE user_id = ? AND revoked_at IS NULL`).get(userId)!.c

interface Footprint {
  tasks?: number; tombstones?: number; done?: number; lists?: number; tags?: number
  links?: number; reminders?: number; events?: number; devices?: number; seq?: boolean
}
interface Seeded { listIds: string[]; taskIds: string[]; tagIds: string[] }

/**
 * 把一个用户在各同步表 + `devices` + `user_seq` 上的"全套数据"种进**当前这个库**。
 * 全部走 `writeRow`（与 `ownership.test.ts` 同一套夹具纪律），不走任何 HTTP 写入口。
 * `rev` 只是这堆行之间的相对序号，注销路径不看它。
 */
function seedFootprint(s: TestServer, userId: string, o: Footprint = {}): Seeded {
  const n = (k: keyof Footprint): number => {
    const v = o[k]
    return typeof v === 'number' ? v : 0
  }
  const listIds: string[] = []
  for (let i = 0; i < n('lists'); i++) {
    const id = uuidv7()
    listIds.push(id)
    // `writeRow` 只认 core 的白名单列；`user_id` 由第二个实参决定，负载里那个只是形状完整起见。
    writeRow(s.db, 'lists', userId, {
      id, user_id: userId, name: `L${String(i)}-${id}`, color: '#3366ff', icon: 'list',
      sort_order: i, archived_at: null, deleted_at: null, client_updated_at: 1, updated_at: 1,
    }, 1, i + 1)
  }
  const taskIds: string[] = []
  let rev = 100
  const pushTask = (deletedAt: number | null, doneAt: number | null): void => {
    const id = uuidv7()
    if (deletedAt === null) taskIds.push(id)
    writeRow(s.db, 'tasks', userId, {
      id, user_id: userId, list_id: listIds[0] ?? 'inbox', parent_id: null, title: `T${id}`, note: '',
      due_at: null, all_day: 1, priority: 0, done_at: doneAt, sort_order: 1, repeat_rule: null, repeat_from: null,
      deleted_at: deletedAt, client_updated_at: 1, updated_at: 1,
    }, rev, rev)
    rev++
  }
  for (let i = 0; i < n('tasks'); i++) pushTask(null, null)
  for (let i = 0; i < n('tombstones'); i++) pushTask(5, null)
  for (let i = 0; i < n('done'); i++) pushTask(null, 7)

  const tagIds: string[] = []
  for (let i = 0; i < n('tags'); i++) {
    const id = uuidv7()
    tagIds.push(id)
    // 标签名带 id 后缀：`uq_tags_user_name` 是部分唯一索引，重名的那一行会被判成"更新"而不是"新增"。
    writeRow(s.db, 'tags', userId, {
      id, user_id: userId, name: `g${String(i)}-${id}`, color: '#ff8800',
      deleted_at: null, client_updated_at: 1, updated_at: 1,
    }, rev, rev)
    rev++
  }
  const pick = (ids: string[], i: number, what: string): string => {
    const v = ids.length === 0 ? undefined : ids[i % ids.length]
    if (!v) throw new Error(`夹具：${what} 需要先生成对应的行`)
    return v
  }
  for (let i = 0; i < n('links'); i++) {
    const task = pick(taskIds, i, 'task_tags')
    const tag = pick(tagIds, i, 'task_tags')
    writeRow(s.db, 'task_tags', userId, {
      id: `${task}|${tag}`, user_id: userId, task_id: task, tag_id: tag,
      deleted_at: null, client_updated_at: 1, updated_at: 1,
    }, rev, rev)
    rev++
  }
  for (let i = 0; i < n('reminders'); i++) {
    const task = pick(taskIds, i, 'reminders')
    writeRow(s.db, 'reminders', userId, {
      id: uuidv7(), user_id: userId, task_id: task, remind_at: 1_000 + i, delivered_at: null, channel: 'local',
      deleted_at: null, client_updated_at: 1, updated_at: 1,
    }, rev, rev)
    rev++
  }
  for (let i = 0; i < n('events'); i++) {
    // 日程（2026-12-16）：注销必须连它一起物理删 —— 它是"用户的任务标题"级别的内容。
    writeRow(s.db, 'calendar_events', userId, {
      id: uuidv7(), user_id: userId, uid: `uid-${userId}-${String(i)}`, title: `E${String(i)}`, note: '', location: '',
      start_at: 1_000 + i, end_at: null, all_day: 0, source: 'local', calendar_name: '个人',
      remind_minutes: null, android_event_id: null,
      deleted_at: null, client_updated_at: 1, updated_at: 1,
    }, rev, rev)
    rev++
  }
  for (let i = 0; i < n('devices'); i++) {
    s.db.prepare(`INSERT INTO devices (id, user_id, platform, push_token, app_version, last_seen_at) VALUES (?, ?, 'web', NULL, NULL, 1)`)
      .run(`dev-${userId}-${String(i)}`, userId)
  }
  if (o.seq === true) s.db.prepare(`INSERT OR REPLACE INTO user_seq (user_id, next_rev) VALUES (?, ?)`).run(userId, 4242)
  return { listIds, taskIds, tagIds }
}

/** 读源码用（形状守卫）：与 `session.test.ts` 同一套粗粒度剥注释写法。 */
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
const sourceOf = (rel: string): string => strip(fs.readFileSync(path.join(SRC, rel), 'utf8'))

/* ------------------------------------------------------------------ *
 * GET
 * ------------------------------------------------------------------ */

describe('GET /api/me', () => {
  it('返回身份 + 用量 + 配额：空库时三项都是 0，quota 就是 QUOTA 那一份数字', async () => {
    const r = await srv.fetchJson('/api/me')
    expect(r.status).toBe(200)
    expect(Object.keys(r.body).sort()).toEqual(['usage', 'user'])
    // P3 批2：`user` 里多了 `push_opt_in` —— 它是 dispatcher 的总开关，界面必须以服务器为准
    // （本机 localStorage 显示"已开启"而服务器记着"关着"，是"通知怎么都不来"的第一种错法）。
    // 这是**契约加宽**而不是放松：其余四格仍然逐字相等，多一格同样红。
    expect(r.body.user).toEqual({ id: ALICE, username: 'alice', role: 'user', timezone: 'UTC', push_opt_in: false })
    expect(r.body.usage).toEqual({ tasks: 0, lists: 0, tags: 0, quota: QUOTA })
    expect(Object.keys(r.body.usage.quota).sort()).toEqual(['lists', 'tags', 'tasks'])
    // 取代 H27 那条探针的另一半理由：正式端点必须真的带用量，前端误用不会再拿到半份信息。
    expect(r.body.usage.tasks, '用量字段不许缺位（探针版就是缺这一格才被回收的）').toBeDefined()
  })

  it('用量按活跃行数：writeRow 直接种库 2 条 → 2（不经由 /api/sync/push，R27-1）', async () => {
    seedFootprint(srv, ALICE, { tasks: 2 })
    expect((await srv.fetchJson('/api/me')).body.usage).toEqual({ tasks: 2, lists: 0, tags: 0, quota: QUOTA })
  })

  it('用量口径与仓库层 countLive 逐字相同：墓碑不计、已完成照计、关联与提醒不参与三档', async () => {
    seedFootprint(srv, ALICE, { tasks: 3, tombstones: 2, done: 1, lists: 4, tags: 2, links: 2, reminders: 1, devices: 1, seq: true })
    const body = (await srv.fetchJson('/api/me')).body
    expect(body.usage).toEqual({ tasks: 4, lists: 4, tags: 2, quota: QUOTA })
    // 界面显示的用量与 push 侧的判定用的必须是同一个数字：两端各写一份迟早算出两个结果。
    expect(body.usage.tasks).toBe(countLive(srv.db, 'tasks', ALICE))
    expect(countFor(srv, 'tasks', ALICE), '墓碑确实躺在库里（"不占额度"不等于"不存在"）').toBe(6)
    expect(countFor(srv, 'task_tags', ALICE), '关联行有自己的行，但不进三档数字').toBe(2)
    expect(countFor(srv, 'reminders', ALICE), '提醒行同理').toBe(1)
    expect(Object.keys(QUOTA).sort(), '三档之外的表名不许偷偷混进用量').toEqual(['lists', 'tags', 'tasks'])
  })

  it('同一个库里两个用户：用量只数自己那一份（R27-2，另开一个测试服务器测不出这件事）', async () => {
    const aliceAt = atOf(srv.cookie)
    seedFootprint(srv, ALICE, { tasks: 1, lists: 3 })
    await srv.login(mock.codeFor('u_root'))
    seedFootprint(srv, ROOT, { tasks: 4, lists: 2, tags: 1 })

    expect(countFor(srv, 'tasks', ALICE), '前置：同一张 tasks 表里必须同时躺着两种归属').toBe(1)
    expect(countFor(srv, 'tasks', ROOT)).toBe(4)

    // root 用 jar 里现在这一枚（他刚登录），alice 用换 jar 之前留下的那枚 Bearer —— 两条通路各查一遍。
    const asRoot = await srv.fetchJson('/api/me')
    expect(asRoot.body.user).toEqual({ id: ROOT, username: 'root', role: 'superadmin', timezone: 'UTC', push_opt_in: false })
    expect(asRoot.body.usage).toEqual({ tasks: 4, lists: 2, tags: 1, quota: QUOTA })

    const asAlice = await srv.fetchJson('/api/me', { cookie: '', headers: { Authorization: `Bearer ${aliceAt}` } })
    expect(asAlice.status).toBe(200)
    expect(asAlice.body.user).toEqual({ id: ALICE, username: 'alice', role: 'user', timezone: 'UTC', push_opt_in: false })
    expect(asAlice.body.usage, 'alice 读到的如果是 root 的 4/2/1，就是归属过滤在 countLive 里漏了')
      .toEqual({ tasks: 1, lists: 3, tags: 0, quota: QUOTA })
  })

  it('不带头与带垃圾 Bearer 一律 401 + AUTH_EXPIRED（探针版被回收后，401 的唯一出口是 unauthorized()）', async () => {
    const anon = await srv.fetchJson('/api/me', { cookie: '' })
    expect(anon.status).toBe(401)
    expect(Object.keys(anon.body.error).sort()).toEqual(['code', 'message'])
    expect(anon.body.error.code, '写成 INVALID_ROW 会让同步引擎抢在 401 分支之前置一面不会自己消失的墙').toBe('AUTH_EXPIRED')
    expect(/[一-龥]/.test(String(anon.body.error.message)), anon.body.error.message).toBe(true)
    for (const junk of ['', 'not.a.jwt', 'a.b.c']) {
      expect((await srv.fetchJson('/api/me', { cookie: '', headers: { Authorization: `Bearer ${junk}` } })).status, junk).toBe(401)
    }
  })
})

/* ------------------------------------------------------------------ *
 * PATCH（时区）
 * ------------------------------------------------------------------ */

describe('PATCH /api/me（IANA 时区，spec §5「今日边界按 users.timezone」的前提）', () => {
  it('写入合法 IANA 时区：200 回显规范名，响应体 / 库行 / GET 三处一致', async () => {
    const r = await srv.fetchJson('/api/me', { method: 'PATCH', body: { timezone: 'Asia/Shanghai' } })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true, timezone: 'Asia/Shanghai' })
    expect(getUser(srv.db, ALICE)!.timezone).toBe('Asia/Shanghai')
    expect((await srv.fetchJson('/api/me')).body.user.timezone, 'me 读的是当前库行，不是签发时的 JWT 快照').toBe('Asia/Shanghai')
  })

  it('UTC 是合法值：库里缺省就是它，不许让设置页存不回默认那一格', async () => {
    // 计划正文的 `IANA` 正则写的是 `{1,2}`（要求至少一段斜杠），那会把 `UTC` 判成 400，
    // 而 `migrations.ts` 的 `timezone TEXT NOT NULL DEFAULT 'UTC'` 就是它的缺省值 ——
    // 代码与库结构自相矛盾。这里按真实行为做：`{0,2}`，并在报告里记为对正文的偏离。
    setTimezone(srv.db, ALICE, 'Asia/Shanghai')
    expect(getUser(srv.db, ALICE)!.timezone, '前置：先离开默认值，否则"写回 UTC"这条是恒真').toBe('Asia/Shanghai')
    expect((await srv.fetchJson('/api/me', { method: 'PATCH', body: { timezone: 'UTC' } })).status).toBe(200)
    expect(getUser(srv.db, ALICE)!.timezone).toBe('UTC')
  })

  it('三段式与 Etc 那类带偏移量的名字都收，入库值 == 回显值，且自身还能再被 Intl 认一次', async () => {
    // 注意 `America/Argentina/Buenos_Aires` 会被 ICU 收成规范名 `America/Buenos_Aires`
    //（CLDR 的 canonical ID 就是它）。所以这里钉的不是"原样回显"，而是三件真实有效的事：
    // 收得下、入库值与回显值逐字相同、那个值本身仍是合法 IANA 名（Task 24 的日界计算要按它算）。
    for (const tz of ['America/Argentina/Buenos_Aires', 'Etc/GMT+8', 'Europe/London', 'Australia/Lord_Howe']) {
      const r = await srv.fetchJson('/api/me', { method: 'PATCH', body: { timezone: tz } })
      expect(r.status, tz).toBe(200)
      const stored = String(r.body.timezone)
      expect(getUser(srv.db, ALICE)!.timezone, `${tz} 入库的值必须与返回的逐字相同（否则截断或改写在悄悄发生）`).toBe(stored)
      expect((await srv.fetchJson('/api/me')).body.user.timezone, tz).toBe(stored)
      expect(() => new Intl.DateTimeFormat('en-CA', { timeZone: stored }), `${stored} 必须还能被解析回一个时区`).not.toThrow()
    }
    expect(getUser(srv.db, ALICE)!.timezone.length, '最长的入库值也不许超过列宽（超了就会被 clean() 静默截断）')
      .toBeLessThanOrEqual(64)
  })

  it('大小写不规范的输入被规范化成 IANA 规范名：同一个时区不许在库里以七八种写法共存', async () => {
    const r = await srv.fetchJson('/api/me', { method: 'PATCH', body: { timezone: 'asia/shanghai' } })
    expect(r.status).toBe(200)
    expect(r.body.timezone).toBe('Asia/Shanghai')
    expect(getUser(srv.db, ALICE)!.timezone).toBe('Asia/Shanghai')
  })

  it('IANA 里不存在的名字 → 400 + 中文错误体，那一列原样不动', async () => {
    for (const bogus of ['Mars/Olympus', 'Asia/Mars', 'UTC+8', 'Shanghai']) {
      const r = await srv.fetchJson('/api/me', { method: 'PATCH', body: { timezone: bogus } })
      expect(r.status, bogus).toBe(400)
      expect(Object.keys(r.body.error).sort(), bogus).toEqual(['code', 'message'])
      expect(r.body.error.code, bogus).toBe('INVALID_ROW')
      expect(/[一-龥]/.test(String(r.body.error.message)), `${bogus} 的文案必须中文：${String(r.body.error.message)}`).toBe(true)
    }
    expect(getUser(srv.db, ALICE)!.timezone, '被拒的输入绝不许落到那一列里').toBe('UTC')
  })

  it('注入型字符串被拒，users 表与那一行都完好', async () => {
    const hostile = "UTC'); DROP TABLE users;--"
    const r = await srv.fetchJson('/api/me', { method: 'PATCH', body: { timezone: hostile } })
    expect(r.status).toBe(400)
    expect(r.body.error.code).toBe('INVALID_ROW')
    expect(countUsers(srv, ALICE), '表还在、行还在：值一律走 ? 占位符，形态闸门只是第一道').toBe(1)
    expect(getUser(srv.db, ALICE)!.username).toBe('alice')
  })

  it('缺字段 / 空串 / 非字符串 / 数组 / 超长 / 四段一律 400，且不许变成 500', async () => {
    const badBodies: Record<string, unknown>[] = [
      {}, { timezone: '' }, { timezone: 42 }, { timezone: null }, { timezone: ['Asia/Shanghai'] },
      { timezone: true }, { timezone: 'A'.repeat(65) }, { timezone: 'Asia/Shanghai/Padding/Extra' },
      { Timezone: 'UTC' },
    ]
    for (const body of badBodies) {
      const r = await srv.fetchJson('/api/me', { method: 'PATCH', body })
      expect(r.status, JSON.stringify(body)).toBe(400)
      expect(r.body.error.code, JSON.stringify(body)).toBe('INVALID_ROW')
    }
    // 请求体不是对象时（express 的 json 解析照样放行）只能 400，不能因为读属性而 500。
    expect((await srv.fetchJson('/api/me', { method: 'PATCH', body: 'a string' })).status).toBe(400)
    expect((await srv.fetchJson('/api/me', { method: 'PATCH', body: [1, 2] })).status).toBe(400)
    expect(getUser(srv.db, ALICE)!.timezone).toBe('UTC')
  })

  it('时区改不到别人头上：同库第二个用户的 timezone 原样（写侧的归属过滤）', async () => {
    const aliceAt = atOf(srv.cookie)
    await srv.login(mock.codeFor('u_root')) // 真登录一次才会有 root 的 users 行（users 是别的表的外键父）
    setTimezone(srv.db, ROOT, 'Asia/Tokyo')
    expect(getUser(srv.db, ROOT)!.timezone, '前置：root 那一列已经被改过').toBe('Asia/Tokyo')

    // alice 用换 jar 之前那枚 Bearer 打：她改的必须只是她自己那一行。
    const asAlice = await srv.fetchJson('/api/me', {
      cookie: '', headers: { Authorization: `Bearer ${aliceAt}` }, method: 'PATCH', body: { timezone: 'Europe/Paris' },
    })
    expect(asAlice.status).toBe(200)
    expect(asAlice.body.timezone).toBe('Europe/Paris')
    expect(getUser(srv.db, ALICE)!.timezone).toBe('Europe/Paris')
    expect(getUser(srv.db, ROOT)!.timezone, '一次 PATCH 改到别人的列 = 归属过滤在写侧漏了').toBe('Asia/Tokyo')

    // 反向：换成 root 动手（jar 里现在就是他），alice 那一列同样不许被带上。
    expect((await srv.fetchJson('/api/me', { method: 'PATCH', body: { timezone: 'Asia/Tokyo' } })).status).toBe(200)
    expect(getUser(srv.db, ROOT)!.timezone).toBe('Asia/Tokyo')
    expect(getUser(srv.db, ALICE)!.timezone).toBe('Europe/Paris')
  })

  it('未登录改不了时区，库行原样', async () => {
    const r = await srv.fetchJson('/api/me', { cookie: '', method: 'PATCH', body: { timezone: 'Asia/Shanghai' } })
    expect(r.status).toBe(401)
    expect(r.body.error.code).toBe('AUTH_EXPIRED')
    expect(getUser(srv.db, ALICE)!.timezone).toBe('UTC')
  })
})

/* ------------------------------------------------------------------ *
 * DELETE（注销 = 物理删除）
 * ------------------------------------------------------------------ */

describe('DELETE /api/me（spec §13「账号注销 = 物理删除含墓碑的全部数据」）', () => {
  it('注销把所有数据带走：各同步表 + devices + user_seq + sessions + users 行，墓碑也一样', async () => {
    seedFootprint(srv, ALICE, { tasks: 2, tombstones: 1, done: 1, lists: 1, tags: 1, links: 1, reminders: 1, events: 1, devices: 1, seq: true })
    // 先证明"真的种过"：空表上 `toBe(0)` 是恒真的（R26-12 同律）。
    for (const t of OWNED_TABLES) expect(countFor(srv, t, ALICE), `前置：${t} 必须有残留可删`).toBeGreaterThan(0)
    expect(srv.db.prepare<[string], { c: number }>(`SELECT COUNT(*) c FROM tasks WHERE user_id = ? AND deleted_at IS NOT NULL`).get(ALICE)!.c,
      '前置：回收站里必须真躺着一枚墓碑，否则"含墓碑全部删除"这句是空话').toBe(1)
    expect(countUsers(srv, ALICE)).toBe(1)

    const r = await srv.fetchJson('/api/me', { method: 'DELETE' })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true })

    for (const t of OWNED_TABLES) expect(countFor(srv, t, ALICE), `注销后 ${t} 仍有该用户的残留行（墓碑也算）`).toBe(0)
    expect(countUsers(srv, ALICE)).toBe(0)
    // 别的用户/别的表不受影响这件事由"只注销自己"那条钉，这里钉的是"一个字节都不许剩"。

    // 两枚 httpOnly cookie 只能由服务器给出删除指令：前端 JS 清不掉它们，
    // 而 Path 写错的作用域等于没清（现场表现是"注销完那枚 RT 还躺在浏览器里 60 天"）。
    expect(r.setCookies, '注销必须清掉 AT 与 RT').toHaveLength(2)
    expect(r.setCookies.map((l) => /;\s*Path=([^;]*)/.exec(l)?.[1]).sort()).toEqual(['/', '/api/auth'])
    expect(r.setCookies.map((l) => l.split(';')[0]).sort()).toEqual(['tupor_at=', 'tupor_rt='])
    const expiresOf = (line: string): number => {
      const m = /;\s*Expires=([^;]+)/i.exec(line)
      return m ? Date.parse(String(m[1])) : Number.NaN
    }
    expect(r.setCookies.every((l) => expiresOf(l) >= 0 && expiresOf(l) < Date.now()),
      '清除指令必须把 Expires 设在过去：空值 + 未来日期只是覆盖，不是删除').toBe(true)
  })

  it('注销后手上那枚旧 AT 再打 /api/me 得 401（用户可观测的那一侧，R29-4）', async () => {
    const at = atOf(srv.cookie)
    const rt = rtOf(srv.cookie)
    const desk = await srv.login(mock.codeFor('u_alice'), 'windows')
    const deskAt = String(desk.body.access_token)
    const deskRt = String(desk.body.refresh_token)
    expect(at).not.toHaveLength(0)
    expect(aliveSessions(srv, ALICE), '前置：注销前必须真有两条活会话（web + 桌面）').toBe(2)

    expect((await srv.fetchJson('/api/me', { method: 'DELETE' })).status).toBe(200)

    const after = await srv.fetchJson('/api/me', { cookie: pair(at, rt) })
    expect(after.status, '注销只删数据不吊销凭据 = 用户以为注销成功了，同步却还在跑').toBe(401)
    expect(after.body.error.code).toBe('AUTH_EXPIRED')
    expect(/[一-龥]/.test(String(after.body.error.message)), after.body.error.message).toBe(true)
    // 三档动作全部关死，注销不是"只挡住读"。
    expect((await srv.fetchJson('/api/me', { cookie: pair(at, rt), method: 'PATCH', body: { timezone: 'UTC' } })).status).toBe(401)
    expect((await srv.fetchJson('/api/me', { cookie: pair(at, rt), method: 'DELETE' })).status).toBe(401)
    // 跨端：桌面端那枚 Bearer 与它的 refresh token 同样判死（注销才该是全局动作，R29-2）。
    expect((await srv.fetchJson('/api/me', { cookie: '', headers: { Authorization: `Bearer ${deskAt}` } })).status).toBe(401)
    const refresh = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: { refresh_token: deskRt } })
    expect(refresh.status, '注销后旧 RT 仍可续期 = 账号都注销了还在给他发新会话').toBe(401)
    expect(refresh.body.error.code).toBe('AUTH_EXPIRED')
    expect(aliveSessions(srv, ALICE)).toBe(0)
  })

  it('注销的 401 不是签名过期：同一枚 AT 仍验得过，但 requireAuth 的两道库侧门都关着（R27-4）', async () => {
    // 台账说得很清楚："没有任何测试能抓到注销后仍然能 pull"—— 因为 pull 还不存在（Task 19 的端点）。
    // 这里把 pull 那一侧真正依赖的判据取出来直接钉：`requireAuth` 的三条必要条件里，
    // 签名那条**仍然成立**（否则这条 401 就成了"JWT 自己过期"的假保证），
    // 关掉它的是"会话行不在/已吊销"与"用户行不在"这两道 —— `/api/sync/pull` 挂上后走的是同一道门。
    const at = atOf(srv.cookie)
    const before = verifyAccess(at, srv.config)
    expect(before, '前置：注销前这枚 AT 必须验得过签名').not.toBeNull()
    await srv.fetchJson('/api/me', { method: 'DELETE' })

    const after = verifyAccess(at, srv.config)
    expect(after, 'access token 的 15 分钟窗口还在：401 不可能是签名造成的').not.toBeNull()
    expect(after!.sid, '载荷里的 sid 还是注销前那一行会话').toBe(before!.sid)
    expect(sessionAlive(srv.db, after!.sid, Date.now()), '第一道门：那一行会话已经不存在/已判死').toBe(false)
    expect(getUser(srv.db, after!.sub), '第二道门：users 那一行已经被物理删除').toBeUndefined()
    expect((await srv.fetchJson('/api/me', { cookie: `tupor_at=${encodeURIComponent(at)}` })).status).toBe(401)
  })

  it('删除半途失败时凭据已经先被判死：吊销排在事务之外（fail-closed）', async () => {
    // 这条才是 `revokeAllForUser` 被真正消费的行为级证据：成功注销时"旧 AT 401"由三道门同时保证，
    // 把这句摘掉照样绿（会话行已被物理删除）。让物理删除在某张表上炸掉、事务整体回滚，
    // 数据一行不少地留着，而会话必须已经是死的 —— 摘掉 `revokeAllForUser` 这里当场红。
    seedFootprint(srv, ALICE, { tasks: 2, lists: 1 })
    const at = atOf(srv.cookie)
    expect(aliveSessions(srv, ALICE), '前置：必须真有一条活会话').toBe(1)
    // 挑一张**必然在清理名单里**的表拆掉：`purgeAllForUser` 遍历 `SYNCED_TABLES` 时撞到它就会抛。
    // 用 `reminders` 而不是"第五张表"这种位置说法 —— 表的数量会变（2026-12-16 就加了第六张），
    // 而"哪张表被拆了"不会。
    srv.db.exec('DROP TABLE reminders') // 让 `purgeAllForUser` 循环到 reminders 时炸：事务回滚

    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await srv.fetchJson('/api/me', { method: 'DELETE' })
    const seen = logged.mock.calls.map((c) => String(c[0]))
    logged.mockRestore()

    expect(r.status, '半途失败是服务器故障，不是用户的输入问题').toBe(500)
    expect(r.body).toEqual({ error: { code: 'SERVER', message: '服务器内部错误' } })
    expect(seen, '未捕获异常必须留在服务器日志里（现场要能查到那半截失败）').toContain('未捕获异常')
    expect(countFor(srv, 'tasks', ALICE), '删了一半的账必须整体回滚：不许出现"账号没了但任务还在"').toBe(2)
    expect(countUsers(srv, ALICE)).toBe(1)
    expect(aliveSessions(srv, ALICE), '但凭据已经判死：吊销排在事务之外').toBe(0)
    expect((await srv.fetchJson('/api/me', { cookie: pair(at, '') })).status, '半途失败的注销不能把用户留在"还能同步"的状态里').toBe(401)
  })

  it('注销不指望 foreign_keys pragma：把它关掉之后仍然一行不剩（显式删除不是冗余）', async () => {
    // `connection.ts` 开着 `foreign_keys = ON`，所以 `DELETE FROM users` 的 CASCADE 会顺带带走
    // 各同步表与 devices/sessions —— 那意味着上面那条"全部归零"的用例**测不出**显式删除有没有被摘掉
    // （变异实测：把 `purgeAllForUser` 退化成只删墓碑，HTTP 侧 24 条全绿，只有仓库层用例红）。
    // 这一条把 pragma 关掉，让显式删除成为唯一的依据：连接参数是运维面（换驱动、别的入口建连接），
    // 注销这种"删干净"的义务不能建立在它一直开着上面。
    seedFootprint(srv, ALICE, { tasks: 2, tombstones: 1, lists: 1, tags: 1, links: 1, reminders: 1, events: 1, devices: 1, seq: true })
    for (const t of OWNED_TABLES) expect(countFor(srv, t, ALICE), `前置：${t} 必须有行`).toBeGreaterThan(0)
    srv.db.pragma('foreign_keys = OFF')
    try {
      expect((await srv.fetchJson('/api/me', { method: 'DELETE' })).status).toBe(200)
      for (const t of OWNED_TABLES) expect(countFor(srv, t, ALICE), `pragma 关掉后 ${t} 仍有残留：注销依赖了不该依赖的东西`).toBe(0)
      expect(countUsers(srv, ALICE)).toBe(0)
    } finally {
      srv.db.pragma('foreign_keys = ON')
    }
  })

  it('注销把推送三件一起带走：push_outbox 没有外键，级联带不走它（2026-12-16 补的真缺陷）', async () => {
    // 这一格补的是一个**隐私线**上的洞：`push_outbox` 故意没有外键（004 号迁移那段注释写着理由），
    // 所以 `DELETE FROM users` 的 CASCADE 根本带不走它。而注销事务此前只删了业务行 + sessions +
    // devices + user_seq + users —— 留下的孤儿台账行里含 `title`（用户的**任务标题原文**）与 `url`。
    // 判据必须是"那张表真的空了"，不是"代码里写了 DELETE"。
    seedFootprint(srv, ALICE, { tasks: 1, lists: 1 })
    const taskId = srv.db.prepare<[string], { id: string }>(`SELECT id FROM tasks WHERE user_id = ? LIMIT 1`).get(ALICE)!.id
    // 种一行台账 + 一条 Web Push 订阅 + 一条 UnifiedPush 端点：三张表各自有归属过滤，三句删除缺一句就漏一张。
    srv.db.prepare(
      `INSERT INTO push_outbox (id, user_id, reminder_id, task_id, remind_at, channel, title, url, created_at, attempts)
       VALUES (?, ?, ?, ?, ?, 'push', ?, ?, 1, 0)`,
    ).run('ob-alice', ALICE, 'rem-alice', taskId, 1_000, '买牛奶（这一行就是用户的任务标题）', '/today')
    srv.db.prepare(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, 1)`,
    ).run('sub-alice', ALICE, 'https://push.example.test/alice', 'p', 'a')
    srv.db.prepare(
      `INSERT INTO unifiedpush_subscriptions (id, user_id, endpoint, created_at) VALUES (?, ?, ?, 1)`,
    ).run('up-alice', ALICE, 'https://distributor.example.test/alice')
    const pushCounts = (): { outbox: number; subs: number; up: number } => ({
      outbox: srv.db.prepare<[string], { c: number }>(`SELECT COUNT(*) c FROM push_outbox WHERE user_id = ?`).get(ALICE)!.c,
      subs: srv.db.prepare<[string], { c: number }>(`SELECT COUNT(*) c FROM push_subscriptions WHERE user_id = ?`).get(ALICE)!.c,
      up: srv.db.prepare<[string], { c: number }>(`SELECT COUNT(*) c FROM unifiedpush_subscriptions WHERE user_id = ?`).get(ALICE)!.c,
    })
    expect(pushCounts(), '前置：三张表都要真种上，否则下面的 0 是恒真的').toEqual({ outbox: 1, subs: 1, up: 1 })

    expect((await srv.fetchJson('/api/me', { method: 'DELETE' })).status).toBe(200)
    expect(pushCounts(), '注销之后推送三件必须一张表都不剩：孤儿台账行里含用户的任务标题原文').toEqual({ outbox: 0, subs: 0, up: 0 })
  })

  it('推送三件也不指望 foreign_keys pragma：关掉之后仍然三张表全空（显式删除是唯一依据）', async () => {
    // 与上面那条同步表用例同一条理由：`ON DELETE CASCADE` 只是**恰好**开着的连接参数，
    // 而注销是"删干净"的义务。把 pragma 关掉之后，只有显式 DELETE 还站得住。
    seedFootprint(srv, ALICE, { tasks: 1, lists: 1 })
    srv.db.prepare(
      `INSERT INTO push_outbox (id, user_id, reminder_id, task_id, remind_at, channel, title, url, created_at, attempts)
       VALUES (?, ?, ?, ?, ?, 'push', ?, ?, 1, 0)`,
    ).run('ob-alice-2', ALICE, 'rem-2', 'task-x', 2_000, '周报', null)
    srv.db.prepare(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, 1)`,
    ).run('sub-alice-2', ALICE, 'https://push.example.test/alice2', 'p', 'a')
    srv.db.prepare(
      `INSERT INTO unifiedpush_subscriptions (id, user_id, endpoint, created_at) VALUES (?, ?, ?, 1)`,
    ).run('up-alice-2', ALICE, 'https://distributor.example.test/alice2')
    srv.db.pragma('foreign_keys = OFF')
    try {
      expect((await srv.fetchJson('/api/me', { method: 'DELETE' })).status).toBe(200)
      const left = srv.db.prepare<[string], { c: number }>(`SELECT COUNT(*) c FROM push_outbox WHERE user_id = ?`).get(ALICE)!.c
      expect(left, 'pragma 关掉后台账仍有残留：注销依赖了不该依赖的东西').toBe(0)
      expect(srv.db.prepare<[string], { c: number }>(`SELECT COUNT(*) c FROM push_subscriptions WHERE user_id = ?`).get(ALICE)!.c).toBe(0)
      expect(srv.db.prepare<[string], { c: number }>(`SELECT COUNT(*) c FROM unifiedpush_subscriptions WHERE user_id = ?`).get(ALICE)!.c).toBe(0)
    } finally {
      srv.db.pragma('foreign_keys = ON')
    }
  })

  it('只注销自己：同一个库里的第二个用户数据与会话一条不少（R27-2）', async () => {
    const aliceAt = atOf(srv.cookie)
    seedFootprint(srv, ALICE, { tasks: 1, lists: 1, tags: 1, links: 1, reminders: 1, events: 1, devices: 1, seq: true })
    await srv.login(mock.codeFor('u_root')) // jar 换成 root：现在动手注销的是 root
    const rootAt = atOf(srv.cookie)
    seedFootprint(srv, ROOT, { tasks: 5, lists: 2, tags: 3, links: 1, reminders: 2, events: 1, devices: 1, seq: true })
    expect(aliveSessions(srv, ROOT), '前置：root 有自己的活会话').toBe(1)
    const aliceBefore = OWNED_TABLES.map((t) => countFor(srv, t, ALICE))
    expect(aliceBefore.every((c) => c > 0), '前置：alice 名下每张表都要有行可被牵连').toBe(true)

    const out = await srv.fetchJson('/api/me', { method: 'DELETE' })
    expect(out.status).toBe(200)

    for (const t of OWNED_TABLES) expect(countFor(srv, t, ROOT), `注销后 root 的 ${t} 必须归零`).toBe(0)
    expect(countUsers(srv, ROOT)).toBe(0)
    expect((await srv.fetchJson('/api/me', { cookie: pair(rootAt, '') })).status).toBe(401)

    // 归属过滤的判据在写侧与删侧都得成立：root 的一次注销不许碰到 alice 的一个字节。
    expect(OWNED_TABLES.map((t) => countFor(srv, t, ALICE)), '别人的行被牵连删除 = 一次注销毁掉另一个账号').toEqual(aliceBefore)
    expect(countUsers(srv, ALICE)).toBe(1)
    const stillAlice = await srv.fetchJson('/api/me', { cookie: '', headers: { Authorization: `Bearer ${aliceAt}` } })
    expect(stillAlice.status, 'alice 的凭据不许被别人的注销吊销').toBe(200)
    expect(stillAlice.body.usage).toMatchObject({ tasks: 1, lists: 1, tags: 1 })
  })

  it('推送三件也按 user_id 收：注销 root 之后 alice 的台账、订阅、UP 端点一条不少', async () => {
    // 上面那条钉的是同步表；推送三张表是**另外的语句**，`WHERE user_id = ?` 漏一处就是
    // "一个人注销，另一个人的通知地址被删"—— 那种破坏在界面上完全看不见。
    seedFootprint(srv, ALICE, { tasks: 1, lists: 1 })
    // root 的 `users` 行要由登录建出来（夹具只写业务行，不写身份行），所以先登录再种。
    await srv.login(mock.codeFor('u_root'))
    seedFootprint(srv, ROOT, { tasks: 1, lists: 1 })
    const seed = (who: string): void => {
      srv.db.prepare(
        `INSERT INTO push_outbox (id, user_id, reminder_id, task_id, remind_at, channel, title, url, created_at, attempts)
         VALUES (?, ?, ?, ?, ?, 'push', ?, NULL, 1, 0)`,
      ).run(`ob-${who}`, who, `rem-${who}`, `task-${who}`, 1_000, `${who} 的标题`)
      srv.db.prepare(
        `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, 'p', 'a', 1)`,
      ).run(`sub-${who}`, who, `https://push.example.test/${who}`)
      srv.db.prepare(
        `INSERT INTO unifiedpush_subscriptions (id, user_id, endpoint, created_at) VALUES (?, ?, ?, 1)`,
      ).run(`up-${who}`, who, `https://distributor.example.test/${who}`)
    }
    seed(ALICE)
    seed(ROOT)
    const counts = (who: string): number[] => [
      srv.db.prepare<[string], { c: number }>(`SELECT COUNT(*) c FROM push_outbox WHERE user_id = ?`).get(who)!.c,
      srv.db.prepare<[string], { c: number }>(`SELECT COUNT(*) c FROM push_subscriptions WHERE user_id = ?`).get(who)!.c,
      srv.db.prepare<[string], { c: number }>(`SELECT COUNT(*) c FROM unifiedpush_subscriptions WHERE user_id = ?`).get(who)!.c,
    ]
    expect(counts(ALICE), '前置：alice 三张表各一行').toEqual([1, 1, 1])
    expect(counts(ROOT), '前置：root 三张表各一行').toEqual([1, 1, 1])

    // 此时 jar 已经是 root（上面那次登录），下面这一发注销的就是 root。
    expect((await srv.fetchJson('/api/me', { method: 'DELETE' })).status).toBe(200)

    expect(counts(ROOT), 'root 自己的三张表必须清空').toEqual([0, 0, 0])
    expect(counts(ALICE), 'alice 的推送三件被别人的注销带走了：`WHERE user_id` 漏了一处').toEqual([1, 1, 1])
  })

  it('未登录不能注销，也不许带走任何一行数据', async () => {
    seedFootprint(srv, ALICE, { tasks: 3, tombstones: 1, devices: 1, seq: true })
    const before = OWNED_TABLES.map((t) => countFor(srv, t, ALICE))
    const r = await srv.fetchJson('/api/me', { cookie: '', method: 'DELETE' })
    expect(r.status).toBe(401)
    expect(r.body.error.code).toBe('AUTH_EXPIRED')
    expect(OWNED_TABLES.map((t) => countFor(srv, t, ALICE)), '401 的这一次一个字节都不该动').toEqual(before)
    expect(countUsers(srv, ALICE)).toBe(1)
    expect(aliveSessions(srv, ALICE)).toBe(1)
  })

  it('挂载位置：/api/me 排在两层限流之后（general 超阈值照样 429，防爆破桶碰不到它）', async () => {
    const tight = await startTestServer({
      ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret',
      rateLimit: { sso: 2, general: 3 },
    })
    await tight.login(mock.codeFor('u_alice')) // exchange 占 general 的第 1 发
    expect((await tight.fetchJson('/api/me')).status, '第 2 发：阈值之内').toBe(200)
    expect((await tight.fetchJson('/api/me')).status, '第 3 发：刚好压线').toBe(200)
    const fourth = await tight.fetchJson('/api/me')
    expect(fourth.status, '/api/me 落 general 桶；被挪到两层限流之前就再也限不住它').toBe(429)
    expect(fourth.body.error.code).toBe('SERVER')
    expect(fourth.body.error.message).toBe('请求过于频繁，请稍后再试')
    // 反向：防爆破桶（sso=2）不该管到 /api/me —— 上面连着三发没被 429 就是证据。
    await tight.close()
  })
})

/* ------------------------------------------------------------------ *
 * 调用点形状守卫（R29-2/3：锚定"哪个调用点"，不锚"语句条数"）
 * ------------------------------------------------------------------ */

/** 取 `r.<verb>('/'` 到路由器 `return r` 之间的那一段源码。 */
function meHandlerOf(verb: 'get' | 'patch' | 'delete'): string {
  const src = sourceOf('routes/me.ts')
  const at = src.indexOf(`r.${verb}('/'`)
  expect(at, `源码里找不到 r.${verb}('/'…)：这条守卫在空转`).toBeGreaterThanOrEqual(0)
  const end = src.indexOf('return r', at)
  expect(end, `r.${verb} 之后找不到路由器的收尾：切片边界不成立`).toBeGreaterThan(at)
  return src.slice(at, end)
}

describe('注销与登出的调用点形状', () => {
  it('注销处理器：先 revokeAllForUser，再在同一个事务里物理删除，user_seq 与 devices 都在名单上', () => {
    const body = meHandlerOf('delete')
    const revoke = body.indexOf('revokeAllForUser(')
    const purge = body.indexOf('purgeAllForUser(')
    expect(revoke, '注销必须吊销该用户的全部会话：R29-2 说这是 revokeAllForUser 存在的唯一理由').toBeGreaterThanOrEqual(0)
    expect(purge, '注销必须走 items 仓库层的物理删除（业务表 SQL 只住 repos/items.ts）').toBeGreaterThanOrEqual(0)
    expect(body.indexOf('deleteAllForUser('), '会话行要显式删，不指望 foreign_keys pragma').toBeGreaterThanOrEqual(0)
    expect(revoke, '顺序：吊销必须排在物理删除之前（半途失败也要先把凭据判死）').toBeLessThan(purge)
    expect(body, 'user_seq 没有外键，CASCADE 带不走它').toMatch(/DELETE FROM user_seq WHERE user_id = \?/)
    expect(body, 'devices 同样显式删').toMatch(/DELETE FROM devices WHERE user_id = \?/)
    expect(body, 'users 行按主键删，值走占位符').toMatch(/DELETE FROM users WHERE id = \?/)
    expect(body, '物理删除必须包在一个事务里：一半成功一半失败就是谎报').toMatch(/\.transaction\(/)
  })

  it('登出的调用点仍然只按链收：绝不许换成 revokeAllForUser（R29-2 的另一半）', () => {
    // 行为级证据在 `session.test.ts > web 登出不得牵连桌面端`。这条是它的源码侧对照：
    // 谁把 logout 改成"按用户吊销"，这里与那条用例一起红，不用再等线上表现。
    const src = sourceOf('routes/auth.ts')
    const at = src.indexOf("r.post('/logout'")
    expect(at, '源码里找不到登出处理器').toBeGreaterThanOrEqual(0)
    const body = src.slice(at, src.indexOf('return r', at))
    expect(body).toContain('revokeChainByToken(')
    expect(body).toContain('revokeChainBySessionId(')
    expect(body, '登出牵连全端 = 网页登出后手机和桌面立刻被踢下线').not.toContain('revokeAllForUser(')
    expect(src, 'auth 路由器不许 import 按用户吊销那个函数（连入口都不给）').not.toContain('revokeAllForUser')
  })

  it('/api/me 的三条处理器都从 requireAuth 挂上来的 req.user 取身份，且本文件不发 INVALID_ROW 的 401', () => {
    for (const verb of ['get', 'patch', 'delete'] as const) expect(meHandlerOf(verb)).toContain('req.user')
    const src = sourceOf('routes/me.ts')
    expect(src, '401 的唯一出口是 auth/middleware.ts 的 unauthorized()：本文件不许自己写 401')
      .not.toMatch(/status\(401\)|AUTH_EXPIRED|unauthorized\(/)
    expect(src, '路由层不许出现业务表的裸 SQL（结构守卫在 ownership.test.ts，这里再钉一次调用点）')
      .not.toMatch(/(?:SELECT|INSERT INTO|UPDATE|DELETE FROM)\s+(?:tasks|lists|tags|task_tags|reminders)\b/)
  })
})
