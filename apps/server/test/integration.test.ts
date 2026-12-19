import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { QUOTA } from '../src/db/connection.js'
import { META_KEYS, uuidv7, type List, type MetaRow, type StorageAdapter, type SyncLogRow, type SyncStatus, type Task } from '@tupor/core'
import { createHttpSyncApi, type FetchLike } from '@tupor/core/api/client'
import { SyncEngine } from '@tupor/core/sync/engine'
import { openSqliteAdapter } from '@tupor/core/storage/sqlite'
import { startMockAuthCenter } from './helpers/mock-auth-center.js'
import { startTestServer, type TestServer } from './helpers/test-server.js'

/**
 * Task 21：core 同步引擎 × 真服务器的端到端合流 —— M4 的出口条件。
 *
 * 前面每个任务只能测自己那一侧：引擎测的是 `test/helpers/fake-server.ts`，而它**故意不复用
 * `decidePush`**（就是为了不自证），服务器侧则直接调 `applyPush`/`pullRows`。两侧各自成立、
 * 合起来仍然可能是错的。只有真 HTTP 跑一遍才钉得住：字段口径、`effective_updated_at` 的剥离、
 * rev 分配、水位线、401 续期、conflicts 的记账、413 砍批、5xx 不动队列。
 *
 * 三条写法要求，每条都对应一次真实缺陷，别"顺手改回去"：
 * ① 每台设备**自带凭据**（R30-9）。正文那版 `authToken: () => null` 一个 token 都不带，
 *    整条链在 `requireAuth` 上 401，而断言恰好也接受 401/空 —— 假绿。这里走 spec §4 的
 *    桌面通道：`platform=windows` 登录，凭据在响应体里，请求带 `Authorization`。
 * ② 时刻一律**注入**（R30-11）。挂钟余量（"留 5 秒""留 90 天"）测的是运气不是行为。
 * ③ `clockSkew` 这类一次性状态要经 `onStatus` 的**序列**观察（R30-10）：成功轮收尾会把它清回
 *    `false`（`engine.ts:193-197`），读最终态恒为 `false`。
 */

const DAY = 86_400_000
const USER = '101'

let mock: Awaited<ReturnType<typeof startMockAuthCenter>>
let srv: TestServer
let clock = 0
const now = (): number => clock

beforeEach(async () => {
  clock = Date.now()
  mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
  srv = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', now })
})

afterEach(async () => {
  // 两条都得关；一条抛错不许跳过另一条（一次失败红跑会泄漏一个 HTTP 服务与一个临时库目录）
  const errs = (await Promise.allSettled([srv?.close(), mock?.close()])).filter((r) => r.status === 'rejected')
  if (errs.length) throw errs[0]?.reason
})

const mk = (title: string, over: Partial<Task> = {}): Task => ({
  id: uuidv7(), user_id: USER, rev: 0, client_updated_at: now(), updated_at: now(), deleted_at: null,
  list_id: uuidv7(), parent_id: null, title, note: '', due_at: null, all_day: true, priority: 0,
  done_at: null, sort_order: 1024, repeat_rule: null, repeat_from: null, ...over,
})

interface Tokens { at: string; rt: string }

/** 桌面通道登录：只有 windows/android 才在响应体里给 token（spec §4；Web 只拿 cookie）。 */
async function loginDesktop(): Promise<Tokens> {
  const r = await srv.login(mock.codeFor('u_alice'), 'windows')
  const at = typeof r.body.access_token === 'string' ? r.body.access_token : ''
  const rt = typeof r.body.refresh_token === 'string' ? r.body.refresh_token : ''
  expect(at, '桌面登录必须在响应体里给出 access_token，否则这台设备无法自证身份').toBeTruthy()
  expect(rt, '同理 refresh_token；没有它就没有 401 之后的恢复手段').toBeTruthy()
  return { at, rt }
}

/** 真打一次 `/api/auth/refresh`：会真的轮转服务器上的会话行。 */
async function refreshTokens(t: Tokens): Promise<Tokens | null> {
  const res = await fetch(`${srv.baseUrl}/api/auth/refresh`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refresh_token: t.rt }),
  })
  if (res.status !== 200) return null
  const b = await res.json() as { access_token?: unknown; refresh_token?: unknown }
  return typeof b.access_token === 'string' && typeof b.refresh_token === 'string'
    ? { at: b.access_token, rt: b.refresh_token }
    : null
}

interface Device { adapter: StorageAdapter; toks: Tokens; engine: SyncEngine; seen: SyncStatus[] }

/**
 * 一台"设备" = 真 SQLite + 真 SyncEngine + 真 HTTP + 自己的凭据。
 * `timer` 换成"只记录不触发"的桩：本文件要的是确定的那一轮；`armed` 是"退避确实被安排了"的观测面。
 */
async function device(fetchImpl?: FetchLike): Promise<Device> {
  const toks = await loginDesktop()
  const adapter = await openSqliteAdapter(':memory:', USER)
  const seen: SyncStatus[] = []
  const armed: number[] = []
  const engine = new SyncEngine({
    adapter,
    api: createHttpSyncApi({ baseUrl: srv.baseUrl, authToken: () => toks.at, ...(fetchImpl ? { fetchImpl } : {}) }),
    now,
    timer: { set: (fn, ms) => { armed.push(ms); return 0 }, clear: () => {} },
    onStatus: (s) => { seen.push({ ...s }) },
  })
  engine.onAuthExpired = async () => {
    const next = await refreshTokens(toks)
    if (!next) return false
    toks.at = next.at
    toks.rt = next.rt
    return true
  }
  return { adapter, toks, engine, seen }
}

/** 数 push 的 HTTP 次数：H22 那条要断"真的砍过批"，只断结果对是抓不到"上限被悄悄放宽"的。 */
function countingFetch(): { impl: FetchLike; pushes: () => number } {
  let n = 0
  const impl: FetchLike = async (input, init) => {
    const url = typeof input === 'string' ? input : 'url' in input ? String(input.url) : String(input)
    if (init?.method === 'POST' && url.endsWith('/api/sync/push')) n++
    return fetch(input, init)
  }
  return { impl, pushes: () => n }
}

const cleanTasks = (a: StorageAdapter) => a.byIndex<Task>('tasks', '_dirty', 0)
const serverCount = (like: string): number =>
  srv.db.prepare<[string, string], { c: number }>(`SELECT COUNT(*) c FROM tasks WHERE user_id = ? AND title LIKE ?`).get(USER, like)!.c
const watermarkOf = (a: StorageAdapter) => a.get<MetaRow>('meta', META_KEYS.watermark)

describe('core 引擎 × server 端到端（M4 出口）', () => {
  it('A 建 5 条并同步 → B 全量拉到、服务器独占列被剥掉、两端水位线同一个数轴', async () => {
    const a = await device()
    for (let i = 0; i < 5; i++) await a.adapter.put('tasks', mk(`任务${i}`))
    await a.engine.syncOnce()
    expect(a.engine.status().pending, 'A 推完之后不该再有脏行').toBe(0)

    const b = await device()
    await b.engine.syncOnce()
    expect((await cleanTasks(b.adapter)).map((t) => t.title).sort())
      .toEqual(['任务0', '任务1', '任务2', '任务3', '任务4'])

    const got = (await b.adapter.get<Task>('tasks', (await cleanTasks(a.adapter))[0]!.id))!
    // 客户端 `stripServerOnly` 的契约：漏剥一列，`putRemote` 就会把本地库没有的列交给写入口，
    // SQLite 当场 "no column named effective_updated_at" —— 表现是"别人删了一条任务，我这台永久同步失败"。
    expect(Object.keys(got)).not.toContain('effective_updated_at')
    expect(got.rev, 'rev 由服务器分配，客户端只能收').toBeGreaterThan(0)
    const aw = Number((await watermarkOf(a.adapter))!.value)
    const bw = Number((await watermarkOf(b.adapter))!.value)
    expect(bw, 'B 的水位线必须落在 A 那条数轴上（push 分配的 rev 与 pull 的 next_rev 不同轴就是漏行）').toBeGreaterThanOrEqual(aw)
  })

  it('两端并发编辑同一任务：真服务器判 reject，输的一方采纳服务器版本并记一条冲突账', async () => {
    const a = await device()
    await a.adapter.put('tasks', mk('原始'))
    await a.engine.syncOnce()
    const id = (await cleanTasks(a.adapter))[0]!.id

    const b = await device()
    await b.engine.syncOnce()
    expect(await b.adapter.get<Task>('tasks', id), 'B 首同步就该拿到这一行').toBeDefined()

    // 两次编辑都落在 ±24h 带内（R30-9）：1970 那种常量会被 `effectiveUpdatedAt` 一起降级成
    // 服务器时刻，于是"谁赢"测的是到达顺序的运气，而不是 LWW 判定本身。
    clock += 10_000
    const base = (await a.adapter.get<Task>('tasks', id))!
    await a.adapter.put('tasks', { ...base, title: 'A 改的', client_updated_at: clock - 5_000 })
    await b.adapter.put('tasks', { ...(await b.adapter.get<Task>('tasks', id))!, title: 'B 改的', client_updated_at: clock })

    await b.engine.syncOnce()   // B 先推：服务器接受，effective_updated_at 抬到 clock
    await a.engine.syncOnce()   // A 后推：比较值早 5 秒 → 真 reject → conflicts 带回服务器版本

    const ta = (await a.adapter.get<Task>('tasks', id))!
    const tb = (await b.adapter.get<Task>('tasks', id))!
    expect(ta.title, 'push 被拒的一方必须采纳服务器版本（spec §6 第 5 步）').toBe('B 改的')
    expect(tb.title).toBe('B 改的')
    expect(ta.rev, '两端 rev 相同才算收敛').toBe(tb.rev)
    expect(a.seen.some((s) => s.conflicts === 1), '本轮冲突数必须报出来，否则界面上那句"N 条以服务器版本为准"没有来源').toBe(true)

    const logs = await a.adapter.tx(async (t) => t.all<SyncLogRow>('sync_log'))
    expect(logs.filter((l) => l.kind === 'conflict' && l.row_id === id), '冲突要留下一条可查的账').toHaveLength(1)
    expect(await a.adapter.listDirty(), '采纳服务器版本之后这一行不再待推送').toHaveLength(0)
  })

  it('离线攒 100 条 → 一次同步推平；/api/me 的用量与服务器行数交叉一致', async () => {
    const a = await device()
    for (let i = 0; i < 100; i++) await a.adapter.put('tasks', mk(`o${i}`))
    await a.engine.syncOnce()
    expect(await a.adapter.listDirty(), '推平之后不该留脏行').toHaveLength(0)
    expect(serverCount('o%')).toBe(100)
    const me = await srv.fetchJson('/api/me', { headers: { authorization: `Bearer ${a.toks.at}` } })
    // 两边同源（都走 countLive）：界面显示"还有余量"而提交被 413 拒掉，就是服务器在自相矛盾
    expect(me.body.usage.tasks, '界面用量必须等于服务器实际行数').toBe(100)
    expect(Number((await watermarkOf(a.adapter))!.value), '水位线推到最后一条 rev').toBeGreaterThanOrEqual(100)
  })

  it('设备时钟超前：降级到服务器时刻照样同步，且那句提示经 onStatus 看得到', async () => {
    const a = await device()
    for (let i = 0; i < 3; i++) await a.adapter.put('tasks', mk(`skew${i}`, { client_updated_at: clock + 24 * DAY + 1_000 }))
    await a.engine.syncOnce()

    expect(a.engine.status().pending, '超前时钟不该让数据推不上去').toBe(0)
    expect(serverCount('skew%'), '三行都要落到服务器').toBe(3)
    // 读最终态恒为 false（成功轮收尾会清掉），只有序列能证明"那一刻报过"
    expect(a.seen.some((s) => s.clockSkew), '必须报出过一次时钟偏移').toBe(true)
    expect(a.engine.status().clockSkew, '收尾态回到 false 是引擎的既定行为，不是丢了').toBe(false)
    expect(await a.adapter.tx(async (t) => t.all<SyncLogRow>('sync_log')), '时钟降级不是冲突，不该记冲突账').toHaveLength(0)
  })

  it('断网期间写入照常，恢复后一次同步全部送达且不重复', async () => {
    const toks = await loginDesktop()
    const adapter = await openSqliteAdapter(':memory:', USER)
    const offline = new SyncEngine({
      adapter,
      api: createHttpSyncApi({ baseUrl: 'http://127.0.0.1:1', authToken: () => toks.at }),
      now,
      timer: { set: () => 0, clear: () => {} },
    })
    for (let i = 0; i < 10; i++) await adapter.put('tasks', mk(`q${i}`))
    await offline.syncOnce()
    expect(offline.status().online, 'fetch 本身失败要认成"真离线"').toBe(false)
    expect(await adapter.listDirty(), '断网期间的写入一行都不许丢').toHaveLength(10)
    expect(serverCount('q%'), '对面端口上什么都没有').toBe(0)

    const back = new SyncEngine({
      adapter,
      api: createHttpSyncApi({ baseUrl: srv.baseUrl, authToken: () => toks.at }),
      now,
      timer: { set: () => 0, clear: () => {} },
    })
    await back.syncOnce()
    await back.syncOnce()   // 幂等：第二次不该把同一批再插一遍
    expect(await adapter.listDirty(), '恢复后一次同步就该推平').toHaveLength(0)
    expect(serverCount('q%'), '送达且不重复').toBe(10)
  })

  it('401 自动续期一次并重发成功（AT 所在会话行已被轮转吊销）', async () => {
    const counter = countingFetch()
    const toks = await loginDesktop()
    const adapter = await openSqliteAdapter(':memory:', USER)
    const seen: SyncStatus[] = []
    const engine = new SyncEngine({
      adapter,
      api: createHttpSyncApi({ baseUrl: srv.baseUrl, authToken: () => toks.at, fetchImpl: counter.impl }),
      now,
      timer: { set: () => 0, clear: () => {} },
      onStatus: (s) => { seen.push({ ...s }) },
    })
    engine.onAuthExpired = async () => {
      const next = await refreshTokens(toks)
      if (!next) return false
      toks.at = next.at
      toks.rt = next.rt
      return true
    }
    await adapter.put('tasks', mk('要续期'))
    // 先真的轮转一次：手上这枚 AT 所在的那一行随之被吊销，下一次请求必然 401。
    // 注意这里必须用**结构合法但已被吊销**的旧 AT，不能自己拼一个"看起来像坏了"的串：
    // HTTP 头的值只能是 Latin1，掺中文会让 fetch 在客户端就抛 TypeError，测的就不是 401 续期了。
    const staleAt = toks.at
    const rotated = await refreshTokens(toks)
    expect(rotated, '刷新通道自己得先是好的').not.toBeNull()
    toks.rt = rotated!.rt          // RT 换成新的（引擎要靠它续期），AT 留在已被吊销的那一枚上
    toks.at = staleAt

    await engine.syncOnce()
    expect(await adapter.listDirty(),
      `续期后重发就该推平；状态序列：${JSON.stringify(seen.map((s) => [s.message, s.needsRelogin, s.online]))}，push 次数：${String(counter.pushes())}`
    ).toHaveLength(0)
    expect(counter.pushes(), 'push 至少两趟：401 一次、续期后重发一次（spec §6 的 401 那一行）').toBeGreaterThanOrEqual(2)
    expect(engine.status().needsRelogin, '续期成功就不该把用户弹去登录').toBe(false)
    expect(seen.some((s) => s.needsRelogin), '续期成功的路径上不许闪过"重新登录"').toBe(false)
    expect(serverCount('要续期')).toBe(1)
  })

  it('登录彻底失效：只置 needsRelogin，绝不清空本地数据、绝不动队列', async () => {
    const a = await device()
    await a.adapter.put('tasks', mk('本地留着'))
    // 登出：整条链吊销（spec §4「服务端可吊销」），AT 与 RT 一起失效
    const out = await fetch(`${srv.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${a.toks.at}` },
      body: JSON.stringify({ refresh_token: a.toks.rt }),
    })
    expect(out.status, '登出必须成功才说明这条链真被吊销了').toBe(200)

    await a.engine.syncOnce()
    expect(a.engine.status().needsRelogin, 'spec §6：要提示重新登录').toBe(true)
    expect(await a.adapter.listDirty(), 'spec §6：登录失效绝不清空本地数据').toHaveLength(1)
    expect(a.seen.some((s) => s.needsRelogin)).toBe(true)
    expect(serverCount('本地留着'), '没重新登录之前服务器不该收到任何东西').toBe(0)
    expect(a.engine.status().blocked, '登录失效不是配额墙，也不是非法行墙').toBeNull()
  })

  it('一批 500 行超体积上限：真服务器 413 + BATCH_TOO_LARGE，引擎砍批后推平（H22）', async () => {
    const counter = countingFetch()
    const d = await device(counter.impl)
    // 500 行 × 6000 个 CJK ≈ 9MB：行数正好在 `MAX_BATCH` 内，体积却超了 push 那一档上限。
    // 这就是 `LIMITS.note` 20,000 字符（按字符截、CJK ×3）与整站 2mb 差三个数量级的现实形态。
    const big = '字'.repeat(6000)
    for (let i = 0; i < 500; i++) await d.adapter.put('tasks', mk(`big${i}`, { note: big }))
    clock += 1_000
    await d.engine.syncOnce()

    expect(await d.adapter.listDirty(), '砍批要能一路推到空').toHaveLength(0)
    expect(counter.pushes(), '只发一次就说明 413 那档没被触发（体积上限被悄悄放宽了）').toBeGreaterThan(1)
    expect(serverCount('big%'), '500 行都要送达').toBe(500)
    expect((await srv.fetchJson('/api/me', { headers: { authorization: `Bearer ${d.toks.at}` } })).body.usage.tasks).toBe(500)
    expect(d.engine.status().blocked, 'BATCH_TOO_LARGE 是可重试的，不许置任何墙').toBeNull()
  })

  it('Web 通道（只靠 cookie，不带 Bearer）也能同步与续期', async () => {
    // spec §4 的 Web 形态与桌面形态凭据通路完全不同：cookie 由服务器下发、Path 决定是否发出。
    // 这里整条链不读 `authToken`，全靠 `sessionFetch` 那一层"按 Path 发 cookie + 吸收 Set-Cookie"，
    // 所以它同时钉住两件事：① Web 用户真的能同步；② 401 续期之后新签发的凭据**进得来**
    // （少了吸收，整条链会一直 401，而 Bearer 那几台设备测不出来）。
    const web = await srv.login(mock.codeFor('u_alice'))
    // 服务器只在 platform=web 时下发 cookie、不给响应体 token（spec §4）。用桌面通道登录的话 jar 是空的，
    // 这条用例会红在 requireAuth 的 401 上，而不是红在我要证的"续期后新凭据进不进得来 jar"。
    const bodyKeys = Object.keys(web.body as Record<string, unknown>)
    expect(bodyKeys, 'Web 通道的响应体里不许出现任何 token（前端 JS 读不到才叫 httpOnly 会话）').not.toContain('access_token')
    expect(bodyKeys).not.toContain('refresh_token')
    expect(bodyKeys).toContain('user')
    const adapter = await openSqliteAdapter(':memory:', USER)
    const seen: SyncStatus[] = []
    const engine = new SyncEngine({
      adapter,
      // 不带 Authorization：`authToken: () => null` 就是"Web 端 JS 读不到 token"的那个形态
      api: createHttpSyncApi({
        baseUrl: srv.baseUrl,
        authToken: () => null,
        fetchImpl: async (input, init) => {
          const url = typeof input === 'string' ? input : 'url' in input ? String(input.url) : String(input)
          return srv.sessionFetch(url.startsWith(srv.baseUrl) ? url.slice(srv.baseUrl.length) : url, init ?? {})
        },
      }),
      now,
      timer: { set: () => 0, clear: () => {} },
      onStatus: (s) => { seen.push({ ...s }) },
    })
    engine.onAuthExpired = async () => {
      const res = await srv.sessionFetch('/api/auth/refresh', { method: 'POST', body: '{}' })
      if (res.status !== 200) return false
      await res.json()
      return true
    }

    await adapter.put('tasks', mk('走 cookie'))
    await engine.syncOnce()
    expect(await adapter.listDirty(), 'Web 通道一次同步就该推平').toHaveLength(0)
    expect(serverCount('走 cookie')).toBe(1)
    expect(engine.status().needsRelogin).toBe(false)

    // 再轮转一次，让手上那枚 AT 变旧：引擎必须靠 cookie 里的 RT 自己续回来
    const rotated = await srv.sessionFetch('/api/auth/refresh', { method: 'POST', body: '{}' })
    expect(rotated.status, '这条链上的刷新通道得先是好的').toBe(200)
    await rotated.json()
    await adapter.put('tasks', mk('续期后再推'))
    await engine.syncOnce()
    expect(await adapter.listDirty(), '凭据进不了 jar 的话这一行会永远留在本地').toHaveLength(0)
    expect(serverCount('续期后再推')).toBe(1)
    expect(seen.some((s) => s.needsRelogin), `不该弹登录，状态序列：${JSON.stringify(seen.map((s) => s.message))}`).toBe(false)
  })

  it('满额账号的额度账要精确到净变化：恢复墓碑占一格，同批删一条就还一格（Task 20 §6-2 + R27-6）', async () => {
    // 额度口径是**活跃行数**（`countLive` 只数 `deleted_at IS NULL`），所以一笔批单要按净变化算：
    // 新建一条墓碑 0、墓碑恢复成活行 +1、活行改成墓碑 -1。三个方向里任意一个数错，
    // 用户在真机上拿到的都是同一句假话："配额已满，同步已暂停"，而他实际用量恰好停在上限。
    // 这里全程走真引擎（本地写 → 500 行一批 → 413 → `blocked:'quota'` → 点重试），
    // 因为两侧各自的用例都碰不到这个组合：引擎只知道自己那面墙，服务器只知道自己那个 delta。
    const a = await device()
    const mkList = (id: string, name: string, over: Partial<List> = {}): List => ({
      id, user_id: USER, rev: 0, client_updated_at: now(), updated_at: now(), deleted_at: null,
      name, color: '#3366ff', icon: 'list', sort_order: 1024, archived_at: null, ...over,
    })
    const live = (): number =>
      srv.db.prepare<[string], { c: number }>('SELECT COUNT(*) c FROM lists WHERE user_id = ? AND deleted_at IS NULL').get(USER)!.c
    const tombs = (): number =>
      srv.db.prepare<[string], { c: number }>('SELECT COUNT(*) c FROM lists WHERE user_id = ? AND deleted_at IS NOT NULL').get(USER)!.c
    const reported = async (): Promise<number> =>
      (await srv.fetchJson('/api/me', { headers: { authorization: `Bearer ${a.toks.at}` } })).body.usage.lists

    const ids: string[] = []
    for (let i = 0; i < QUOTA.lists; i++) {
      const id = uuidv7()
      ids.push(id)
      await a.adapter.put('lists', mkList(id, `L${String(i)}`))
    }
    clock += 1_000
    await a.engine.syncOnce()
    expect(await a.adapter.listDirty(), '前置：种满 ' + String(QUOTA.lists) + ' 条要一次推平，否则后面每一步都站在沙子上').toHaveLength(0)
    expect(live(), '前置：库里真的到界了').toBe(QUOTA.lists)
    expect(await reported(), '/api/me 的用量与库里的活跃行数不许自相矛盾').toBe(live())

    // ① 离线"建了又删"的那一行：落库时就是一条墓碑，一个活跃行都不占 → 满额也必须收得下。
    //    数错这一格的话它永远推不上去，而那面墙停掉的是**整个账号**的推送（R18-5：blocked 期间不推）。
    clock += 1_000
    const ghost = uuidv7()
    await a.adapter.put('lists', mkList(ghost, '建了又删', { client_updated_at: clock, updated_at: clock }))
    await a.adapter.put('lists', mkList(ghost, '建了又删', { client_updated_at: clock + 1, updated_at: clock + 1, deleted_at: clock + 1 }))
    await a.engine.syncOnce()
    expect(await a.adapter.listDirty(), '新建即墓碑不该被额度挡：它占的是一格回收站，不是一格活跃行').toHaveLength(0)
    expect(a.engine.status().blocked, '这一步置起任何墙都是把合法批当超额').toBeNull()
    expect(live(), '活跃行数不许因为一行墓碑而增长').toBe(QUOTA.lists)
    expect(tombs()).toBe(1)

    // ② 把那一枚墓碑恢复成活行 = 重新占一格：满额时这一笔必须 413 + `blocked:'quota'`，而且整批回滚。
    //    （Task 20 §6-2 点名的破口正是漏了这一格 —— 那样账号能靠"删了再恢复"把活跃行数免费顶过上限。）
    clock += 1_000
    await a.adapter.put('lists', mkList(ghost, '建了又删', { client_updated_at: clock, updated_at: clock, deleted_at: null }))
    await a.engine.syncOnce()
    expect(a.engine.status().blocked, '恢复墓碑要占一格额度，满额时应当撞上配额墙').toBe('quota')
    expect(await a.adapter.listDirty(), '413 是不该动队列的：那一行还在本地等额度').toHaveLength(1)
    expect(tombs(), '整批回滚：服务器不能只把那一格翻过来一半').toBe(1)
    expect(live()).toBe(QUOTA.lists)

    // ③ 同一批里"删掉一条活行 + 恢复那一枚墓碑"净变化为 0 —— 完全合法，必须推得平。
    //    按条目数 +1 的老写法在这里给出 413：用户删了一条清单、从回收站恢复了一条，用量数字一个都没变，
    //    却换来一面每次重试都重新立起来的墙。`retryNow()` 就是界面上那颗"重试"（它先把墙清掉再跑一轮）。
    clock += 1_000
    const victim = ids[0]!
    await a.adapter.put('lists', mkList(victim, 'L0', { client_updated_at: clock, updated_at: clock, deleted_at: clock }))
    await a.adapter.put('lists', mkList(ghost, '建了又删', { client_updated_at: clock + 1, updated_at: clock + 1, deleted_at: null }))
    await a.engine.retryNow()
    expect(await a.adapter.listDirty(), '净变化为 0 的一批不该被额度挡住').toHaveLength(0)
    expect(a.engine.status().blocked, `配额墙不该在这一轮之后重新立起来；状态序列：${JSON.stringify(a.seen.map((s) => [s.blocked, s.message]))}`).toBeNull()
    expect(live(), '恢复占的那一格由刚删掉的那一条归还：总数一格不多').toBe(QUOTA.lists)
    expect(tombs(), '墓碑换了个人当').toBe(1)
    expect(await reported(), '/api/me 报的必须还是库里的真实活跃行数').toBe(live())

    // ④ 越界仍然挡得住：现在满额，而回收站里躺着 `victim` 那一枚墓碑 —— 单独恢复它就是 413。
    clock += 1_000
    await a.adapter.put('lists', mkList(victim, 'L0', { client_updated_at: clock, updated_at: clock, deleted_at: null }))
    await a.engine.syncOnce()
    expect(a.engine.status().blocked).toBe('quota')
    expect(live(), '被拒的那一批一行都不许落库').toBe(QUOTA.lists)
    expect(await reported()).toBe(QUOTA.lists)
  })

  it('服务器 5xx：退避、队列不动、不置永久墙，文案是"服务器繁忙"那句', async () => {
    const a = await device()
    await a.adapter.put('tasks', mk('等服务器回来'))
    // 真 500，不用测试后门：把表删掉 —— 服务器确实抛，形态等同"迁移/DDL 写坏了"
    srv.db.exec('DROP TABLE tasks')

    await a.engine.syncOnce()
    expect(await a.adapter.listDirty(), '5xx 不许动队列（spec §6）').toHaveLength(1)
    expect(a.engine.status().blocked, '5xx 走退避，不置那一面不会自己消失的墙').toBeNull()
    expect(a.seen.some((s) => s.message === '服务器繁忙，稍后自动重试'),
      `实际状态序列：${JSON.stringify(a.seen.map((s) => s.message))}`).toBe(true)
    expect(a.engine.status().online, '5xx 不是"真离线"，别报成"离线，N 条待同步"').toBe(false)
  })

  it('A 删除 → B 收到墓碑并落到本地；物理删除不进 rev', async () => {
    const a = await device()
    await a.adapter.put('tasks', mk('要删的'))
    await a.engine.syncOnce()
    const id = (await cleanTasks(a.adapter))[0]!.id

    const b = await device()
    await b.engine.syncOnce()
    expect(await b.adapter.get<Task>('tasks', id), 'B 先拿到活行').toBeDefined()

    await a.adapter.delete('tasks', id)
    expect((await a.adapter.get<Task>('tasks', id))!.deleted_at, '本地删除先写墓碑').not.toBeNull()
    await a.engine.syncOnce()
    const revBefore = Number((await watermarkOf(b.adapter))!.value)

    await b.engine.syncOnce()
    const tb = (await b.adapter.get<Task>('tasks', id))!
    expect(tb.deleted_at, '墓碑必须下发并落到 B（否则 B 永远显示一条已删的任务）').not.toBeNull()
    expect(Number((await watermarkOf(b.adapter))!.value), '墓碑也要推进水位线，不然下次还会重复拉它').toBeGreaterThan(revBefore)

    const trash = await srv.fetchJson('/api/trash', { headers: { authorization: `Bearer ${b.toks.at}` } })
    expect(trash.status, '回收站列表得能打开').toBe(200)
    // 行形状与 pull 同一种（`{table, row}`，Task 20 的 R30-7），所以 id 在 `row` 里而不是顶层
    expect(trash.body.rows.filter((r: { table: string; row: { id: string } }) => r.row.id === id),
      '服务器回收站里也该有它').toHaveLength(1)
  })
})
