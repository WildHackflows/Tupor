import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { startMockAuthCenter } from './helpers/mock-auth-center.js'
import { startTestServer, type TestServer } from './helpers/test-server.js'
import { deleteAllForUser, revokeAllForUser } from '../src/repos/sessions.js'
import { setTimezone, upsertFromSso } from '../src/repos/users.js'

/**
 * Task 17：Tupor 自有会话（滚动 refresh / 登出 / 吊销 / Path 收窄）+ R28 修复轮。
 * Task 18（R29-1）把探针 `GET /api/auth/me` 回收进正式端点，本文件全部改打 `GET /api/me`；
 * R29-2 补"web 登出不得牵连桌面端"，R29-3 把三条源码形状守卫从"语句计数"改成"函数体内的调用点"。
 *
 * 时钟一律走 `AppDeps.now` 注入接缝（H13）：计划正文那句
 * `UPDATE sessions SET expires_at = Date.now() - 1000` 测的是"数据被测试改过之后"，
 * 不是"服务器认得过期"，而且 Task 19 还要回头改同一批行。
 * 宽限期（R26-10，30 秒）两边都测：+29s 必须仍可用（并发轮转不许踢人），+30.001s 必须 401 且被吊销。
 *
 * R28 收紧后新钉住的四件事：
 * - 宽限期兑换**一次性**（R28-1）：一枚已被轮转走的 RT 最多救回一个输家，第三次兑换 401；
 * - 登出**按链**吊销（R28-2）：登出后该链一条活行都不剩，旧 RT 再兑换 401；
 * - 可疑复用只收**本链**（R28-3）：网络抖动重试不许牵连无关设备上的另一条链；
 * - `chain_id` 的血缘：一次登录 = 一条链，孩子与宽限期兄弟行继承父亲的链。
 */

const GRACE_MS = 30_000

let mock: Awaited<ReturnType<typeof startMockAuthCenter>>
let srv: TestServer
/** 可推进的假时钟：`now()` 交给服务器，`advance()` 由用例拧。JWT 走的是真实挂钟，所以推进假时钟不会把签名本身弄过期。 */
let clock: { now: () => number; advance: (ms: number) => void }

const startClock = (): typeof clock => {
  let t = Date.now()
  return { now: () => t, advance: (ms: number) => { t += ms } }
}

beforeEach(async () => {
  mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
  clock = startClock()
  srv = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', now: clock.now })
})
afterEach(async () => {
  const errs = (await Promise.allSettled([srv?.close(), mock?.close()])).filter((r) => r.status === 'rejected')
  if (errs.length) throw errs[0]?.reason
})

const valueOf = (jar: string, name: string): string => {
  const m = new RegExp(`(?:^|; )${name}=([^;]*)`).exec(jar)
  expect(m, `cookie jar 里应当有 ${name}，实际：${jar}`).not.toBeNull()
  return decodeURIComponent(String(m![1]))
}
const atOf = (jar: string): string => valueOf(jar, 'tupor_at')
const rtOf = (jar: string): string => valueOf(jar, 'tupor_rt')
const pair = (at: string, rt: string): string => `tupor_at=${encodeURIComponent(at)}; tupor_rt=${encodeURIComponent(rt)}`

const jwtPayload = (token: string): Record<string, unknown> => {
  const parts = token.split('.')
  expect(parts.length, `JWT 必须是三段式，实际开头：${token.slice(0, 24)}`).toBe(3)
  return JSON.parse(Buffer.from(String(parts[1]), 'base64url').toString('utf8')) as Record<string, unknown>
}

interface SessionRow { id: string; user_id: string; token_hash: string; platform: string; created_at: number; expires_at: number; last_used_at: number | null; revoked_at: number | null; rotated_to: string | null; chain_id: string; grace_claimed: number }
const SESSION_SELECT = `SELECT id, user_id, token_hash, platform, created_at, expires_at, last_used_at, revoked_at, rotated_to, chain_id, grace_claimed FROM sessions ORDER BY rowid`
const sessionsOf = (s: TestServer): SessionRow[] => s.db.prepare<[], SessionRow>(SESSION_SELECT).all()
const aliveOf = (s: TestServer): SessionRow[] => sessionsOf(s).filter((r) => r.revoked_at === null)
const sidOf = (jar: string): string => String(jwtPayload(atOf(jar)).sid)

describe('Tupor 自有会话', () => {
  it('登录后 /api/me 只靠 cookie 就通：响应体不含 token 与 sid，且 users 行逐列可读', async () => {
    const login = await srv.login(mock.codeFor('u_alice'))
    expect(login.status).toBe(200)
    // 仓库层的列白名单必须与建表语句逐字对齐：响应体的键序 == PRAGMA 的列序，
    // 于是 `SELECT *`（多给出服务器内部列）与漏列都当场红。
    const cols = srv.db.prepare<[], { name: string }>(`PRAGMA table_info(users)`).all().map((c) => c.name)
    expect(Object.keys(login.body.user as Record<string, unknown>), 'users 白名单与 schema 漂移了').toEqual(cols)

    const me = await srv.fetchJson('/api/me')
    expect(me.status).toBe(200)
    // P3 批2 契约加宽：`user` 里多出 `push_opt_in`（dispatcher 的总开关，界面以服务器为准）。
    // 这一条断的仍是"响应体不含 token 与 sid"，逐列相等里多一格同样红。
    expect(me.body.user).toEqual({ id: '101', username: 'alice', role: 'user', timezone: 'UTC', push_opt_in: false })
    expect(JSON.stringify(me.body), 'me 不许把 token 或会话 id 送回前端').not.toMatch(/tupor_at|refresh_token|sid/)
  })

  it('无 cookie 无 Bearer → 401，错误体 {error:{code:AUTH_EXPIRED,message 中文}}', async () => {
    const r = await srv.fetchJson('/api/me', { cookie: '' })
    expect(r.status).toBe(401)
    expect(Object.keys(r.body.error).sort()).toEqual(['code', 'message'])
    expect(r.body.error.code).toBe('AUTH_EXPIRED')
    expect(/[一-龥]/.test(r.body.error.message), `错误文案必须中文：${r.body.error.message}`).toBe(true)
  })

  it('伪造与篡改的 token 一律 401：错签名、把 alg 换掉、Bearer 塞垃圾都不算登录', async () => {
    await srv.login(mock.codeFor('u_alice'))
    const good = atOf(srv.cookie)
    const tampered = `${good.slice(0, good.length - 4)}AAAA`
    const forged = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub: '1', sid: 'x', role: 'superadmin', username: 'root' })).toString('base64url')}.`
    for (const token of [tampered, forged, 'fake.sig.value', '']) {
      const r = await srv.fetchJson('/api/me', { cookie: '', headers: { Authorization: `Bearer ${token}` } })
      expect(r.status, `Bearer=${token.slice(0, 12)}… 不该被认成已登录`).toBe(401)
    }
    expect((await srv.fetchJson('/api/me', { cookie: '', headers: { Authorization: `Bearer ${good}` } })).status, '真 token 走 Bearer 必须能过').toBe(200)
  })

  it('refresh 滚动轮转：换发新 cookie、新 AT 的 sid 指向新会话、旧行被标成"已轮转走"', async () => {
    const login = await srv.login(mock.codeFor('u_alice'))
    const oldRt = rtOf(login.cookie)
    const oldSid = sidOf(login.cookie)
    const r = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {} })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true })
    expect(rtOf(r.cookie)).not.toBe(oldRt)
    expect(sidOf(r.cookie)).not.toBe(oldSid)

    const rows = sessionsOf(srv)
    expect(rows).toHaveLength(2)
    const [old, fresh] = rows
    expect(old!.id).toBe(oldSid)
    expect(old!.revoked_at, '轮转走的旧行必须留下吊销时刻（宽限期按它算）').toBeTypeOf('number')
    expect(old!.rotated_to, '旧行必须记住轮转到了哪一行（复用检测与链路吊销靠它）').toBe(fresh!.id)
    expect(old!.chain_id, '一次登录 = 一条链：首登行就是链根，chain_id 等于自己的 id（R28-2）').toBe(old!.id)
    expect(fresh!.chain_id, '轮转出的孩子必须继承父亲的 chain_id，否则登出按链收会漏掉赢家行').toBe(old!.chain_id)
    expect(old!.grace_claimed, '刚被轮转走的行还没动用宽限期名额').toBe(0)
    expect(fresh!.grace_claimed).toBe(0)
    expect(fresh!.id).toBe(sidOf(r.cookie))
    expect(fresh!.revoked_at).toBeNull()
    expect(fresh!.user_id).toBe('101')
    expect(fresh!.platform).toBe('web')
    expect(fresh!.expires_at - fresh!.created_at).toBe(srv.config.refreshTtlDays * 86_400_000)
  })

  it('并发滚动轮转不许把用户踢下线：同一枚旧 RT 敲两次都 200，之后两条会话都还能用（R26-10）', async () => {
    const login = await srv.login(mock.codeFor('u_alice'))
    const stale = pair(atOf(login.cookie), rtOf(login.cookie))
    // 两个标签页共用同一枚 cookie，各自遇到 401、各自敲一次 refresh（`client.ts:94-105` 每批只续一次）。
    // better-sqlite3 的语句是同步的，所以"先后各跑完一次"就是跨进程最坏交错在单进程里的等价形态。
    const a = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: stale })
    const b = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: stale })
    expect([a.status, b.status], '输家拿到 401 就会把整个端登出（needsRelogin）').toEqual([200, 200])
    expect(rtOf(b.cookie)).not.toBe(rtOf(a.cookie))
    expect(sidOf(a.cookie)).not.toBe(sidOf(b.cookie))
    for (const jar of [a.cookie, b.cookie]) {
      expect((await srv.fetchJson('/api/me', { cookie: jar })).status, '两条新会话都必须照常可用').toBe(200)
    }
    const rows = sessionsOf(srv)
    expect(rows).toHaveLength(3)
    expect(aliveOf(srv).map((x) => x.id).sort()).toEqual([sidOf(a.cookie), sidOf(b.cookie)].sort())
    expect(rows[0]!.rotated_to, '血缘只能有一个赢家：旧行的 rotated_to 指向第一次轮转出的那一行').toBe(rows[1]!.id)
    expect(rows[0]!.revoked_at).not.toBeNull()
  })

  it('宽限期是一次性的：同一枚旧 RT 第三次兑换 401，且已救回的会话不被牵连（R28-1）', async () => {
    const login = await srv.login(mock.codeFor('u_alice'))
    const stale = pair(atOf(login.cookie), rtOf(login.cookie))
    const a = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: stale })
    const b = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: stale })
    expect([a.status, b.status], '前两次：轮转赢家 + 宽限期救回一个输家').toEqual([200, 200])
    const c = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: stale })
    expect(c.status, '一枚被轮转走的 RT 最多救回一个输家；第三次兑换不许再mint（旧形态：连兑三次全 200）').toBe(401)
    expect(c.body.error.code).toBe('AUTH_EXPIRED')

    const [root, winner, sibling] = sessionsOf(srv)
    expect(root!.grace_claimed, '宽限期名额必须被第二次兑换用原子 UPDATE 占掉').toBe(1)
    expect([winner!.chain_id, sibling!.chain_id], '孩子与宽限期兄弟行都继承父亲的 chain_id').toEqual([root!.chain_id, root!.chain_id])
    expect(sessionsOf(srv), 'claim 失败只是"已经救过人"，不是攻击信号：不许吊销链条、不许多mint').toHaveLength(3)
    expect(aliveOf(srv)).toHaveLength(2)
    for (const jar of [a.cookie, b.cookie]) {
      expect((await srv.fetchJson('/api/me', { cookie: jar })).status, '已救回的赢家与兄弟会话必须照常可用').toBe(200)
    }
  })

  it('宽限期是有限度的：+29s 的旧 RT 仍可兑，+30.001s 的旧 RT 重放 401 且该链全部吊销', async () => {
    const login = await srv.login(mock.codeFor('u_alice'))
    const stale = pair(atOf(login.cookie), rtOf(login.cookie))
    const inside = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: stale })
    expect(inside.status).toBe(200)
    clock.advance(GRACE_MS - 1_000)
    const stillInside = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: stale })
    expect(stillInside.status, '宽限期之内重放旧 RT 就是并发轮转的常态，不许拒').toBe(200)

    clock.advance(1_001)
    const replay = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: stale })
    expect(replay.status, '超过宽限期的旧 RT 只可能已经被带出浏览器 —— 按可疑复用处理').toBe(401)
    expect(replay.body.error.code).toBe('AUTH_EXPIRED')
    expect(aliveOf(srv), '可疑复用必须把这条链整体吊销，而不只是这一次请求 401').toHaveLength(0)
    expect(sessionsOf(srv).every((r) => r.revoked_at !== null)).toBe(true)
    // 吊销是会话层的：账号本身没被锁，重新登录必须还能拿到新会话。
    expect((await srv.login(mock.codeFor('u_alice'))).status).toBe(200)
    expect(aliveOf(srv)).toHaveLength(1)
  })

  it('可疑复用只关本链：一次网络抖动不许把桌面端一起 401（R28-3）', async () => {
    const login = await srv.login(mock.codeFor('u_alice'))
    const stale = pair(atOf(login.cookie), rtOf(login.cookie))
    const desk = await srv.login(mock.codeFor('u_alice'), 'windows')
    const rotated = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: stale })
    expect(rotated.status).toBe(200)

    // 现场形态：web 的 refresh 响应丢失，客户端退避 60 秒后用同一枚旧 RT 重试（退避表 5/10/30/60/300s 全部 > 30s 宽限）。
    clock.advance(60_000)
    const retry = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: stale })
    expect(retry.status, '宽限期外的重试仍按可疑复用拒掉——这一点不变').toBe(401)

    const rows = sessionsOf(srv)
    expect(rows).toHaveLength(3)
    const [webRoot, deskRow, webWinner] = rows
    expect(deskRow!.chain_id, '桌面端是另一次登录 = 另一条链').not.toBe(webRoot!.chain_id)
    for (const r of [webRoot!, webWinner!]) expect(r.revoked_at, 'web 这条链上的每一行（含赢家）都必须死').not.toBeNull()
    expect(deskRow!.revoked_at, '旧写法 revokeAllForUser 会连桌面端一起吊销').toBeNull()
    const me = await srv.fetchJson('/api/me', { cookie: '', headers: { Authorization: `Bearer ${String(desk.body.access_token)}` } })
    expect(me.status, 'web 的一次丢包把桌面端也踢下线 = 比"被迫重新登录"严重得多的损失').toBe(200)
    const deskRefresh = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: { refresh_token: String(desk.body.refresh_token) } })
    expect(deskRefresh.status, '桌面端会话完全正常：滚动轮转照常可用').toBe(200)
    expect((await srv.fetchJson('/api/me', { cookie: rotated.cookie })).status, '但攻击链上的凭据必须全死').toBe(401)
  })

  it('登出：真的吊销当前会话、清掉两款 cookie，之后旧 AT 与旧 RT 都立刻失效', async () => {
    const login = await srv.login(mock.codeFor('u_alice'))
    const at = atOf(login.cookie)
    const rt = rtOf(login.cookie)
    const out = await srv.fetchJson('/api/auth/logout', { method: 'POST', body: {}, cookie: pair(at, rt) })
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true })
    const cleared = out.setCookies
    expect(cleared).toHaveLength(2)
    expect(cleared.join('\n')).toMatch(/(^|; )Path=\/;/)
    expect(cleared.join('\n')).toMatch(/Path=\/api\/auth;/)
    expect(cleared.map((c) => c.split(';')[0]).sort()).toEqual(['tupor_at=', 'tupor_rt='])

    const rows = sessionsOf(srv)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.revoked_at, '登出必须写下吊销时刻（丢掉 revokeSession 返回值时这里是 NULL）').not.toBeNull()
    expect(rows[0]!.rotated_to, '登出的行没有轮转目标：它不许被宽限期分支重新兑出来').toBeNull()
    expect((await srv.fetchJson('/api/me', { cookie: pair(at, rt) })).status, '登出后旧 AT 仍可访问 = 根本没吊销').toBe(401)
    expect((await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: pair(at, rt) })).status, '登出后旧 RT 仍可续期 = 根本没吊销').toBe(401)
    const again = await srv.fetchJson('/api/auth/logout', { method: 'POST', body: {}, cookie: pair(at, rt) })
    expect(again.status, '登出必须幂等：重复登出不能 500，也不能冒出会话行').toBe(200)
    expect(sessionsOf(srv)).toHaveLength(1)
  })

  it('登出按链吊销：带已被轮转走的旧 RT 登出，赢家行与宽限期兄弟行一起收，旧 RT 再兑换 401（R28-2）', async () => {
    const login = await srv.login(mock.codeFor('u_alice'))
    const stale = pair(atOf(login.cookie), rtOf(login.cookie))
    const winner = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: stale })
    expect(winner.status).toBe(200)
    const sibling = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: stale })
    expect(sibling.status).toBe(200)

    // 现场形态：输家标签页的 cookie 没跟上，登出带着已被轮转走的旧 RT + 它救回来的那条 AT 过来。
    const out = await srv.fetchJson('/api/auth/logout', { method: 'POST', body: {}, cookie: pair(atOf(sibling.cookie), rtOf(login.cookie)) })
    expect(out.status).toBe(200)
    expect(aliveOf(srv), '登出之后这条链必须一条活行都不剩（旧形态：只吊销一行，链上赢家行仍活）').toHaveLength(0)
    expect(sessionsOf(srv).every((r) => r.revoked_at !== null)).toBe(true)
    expect((await srv.fetchJson('/api/me', { cookie: winner.cookie })).status, '赢家侧的 AT 登出后仍可用 = 链没收全').toBe(401)
    expect((await srv.fetchJson('/api/me', { cookie: sibling.cookie })).status, '兄弟侧的 AT 登出后仍可用 = 链没收全').toBe(401)
    const replay = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: stale })
    expect(replay.status, '拿登出前的旧 RT 再兑换仍 200 = spec §4「服务端可吊销」直接失效').toBe(401)
    expect(sessionsOf(srv), '登出后的旧 RT 不 mint 新行').toHaveLength(3)
  })

  it('登出带的是库里查不到的 RT → 按 AT 的 sid 回退，同样整条链吊销（R26-8 × R28-2）', async () => {
    await srv.login(mock.codeFor('u_alice'))
    const rotated = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {} })
    expect(rotated.status).toBe(200)
    // RT 在库里没有对应行（脏 cookie / 别的库的 token）：主路径落空，回退必须接住，而且按链收。
    const out = await srv.fetchJson('/api/auth/logout', { method: 'POST', body: {}, cookie: pair(atOf(rotated.cookie), '0'.repeat(64)) })
    expect(out.status).toBe(200)
    expect(aliveOf(srv), '回退只收 sid 那一行 = 这条链的其他活行还活着满 60 天，而 cookie 已被清干净').toHaveLength(0)
    expect((await srv.fetchJson('/api/me', { cookie: rotated.cookie })).status).toBe(401)
  })

  it('web 登出不得牵连桌面端：登出只收这一条链，另一台设备的凭据与续期照常（R29-2）', async () => {
    const web = await srv.login(mock.codeFor('u_alice'))
    const webAt = atOf(web.cookie)
    const webRt = rtOf(web.cookie)
    const desk = await srv.login(mock.codeFor('u_alice'), 'windows')
    const deskAt = String(desk.body.access_token)
    const deskRt = String(desk.body.refresh_token)
    expect(sessionsOf(srv), '前置：web 与桌面各一行活会话').toHaveLength(2)
    expect(aliveOf(srv)).toHaveLength(2)
    expect(sessionsOf(srv)[0]!.chain_id, '两次登录 = 两条链：登出的收口范围就是按这个划的').not.toBe(sessionsOf(srv)[1]!.chain_id)

    const out = await srv.fetchJson('/api/auth/logout', { method: 'POST', body: {}, cookie: pair(webAt, webRt) })
    expect(out.status).toBe(200)
    expect((await srv.fetchJson('/api/me', { cookie: pair(webAt, webRt) })).status, '登出的那一端必须真的下来了').toBe(401)

    // 这一条钉的是复审实测过的缺口：把 `logout` 从"按链吊销"改成"按用户吊销"（revokeAllForUser），
    // 388 条用例与两条形状守卫**全不红**，而线上表现是"网页登出后手机和桌面立刻被踢下线"。
    const deskMe = await srv.fetchJson('/api/me', { cookie: '', headers: { Authorization: `Bearer ${deskAt}` } })
    expect(deskMe.status, '一次网页登出把桌面端也踢下线 = 比"被迫重新登录"严重得多的损失').toBe(200)
    expect(deskMe.body.user).toMatchObject({ id: '101', username: 'alice' })
    const deskRefresh = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: { refresh_token: deskRt } })
    expect(deskRefresh.status, '桌面端的滚动续期也不许被 web 的登出牵连').toBe(200)

    const webChain = sessionsOf(srv)[0]!.chain_id
    expect(sessionsOf(srv).filter((r) => r.chain_id === webChain).every((r) => r.revoked_at !== null),
      'web 那条链必须一条活行都不剩（吊销范围的另一半：不许只收一行）').toBe(true)
    const alive = aliveOf(srv)
    expect(alive, '桌面端必须还剩恰好一条活会话（旧行被轮转走、新行活着）').toHaveLength(1)
    expect(alive[0]!.chain_id, '活着的那一条属于桌面的链，不是 web 的').not.toBe(webChain)
  })

  it('revokeAllForUser 仓库层直测：跨链收掉该用户全部活行、不碰别人、幂等不覆盖吊销时刻（Task 18 注销路径消费）', async () => {
    await srv.login(mock.codeFor('u_alice'))
    await srv.login(mock.codeFor('u_alice'), 'windows')
    await srv.login(mock.codeFor('u_root'))
    expect(aliveOf(srv), '前置：alice 两条链各一行 + root 一行').toHaveLength(3)
    const t = clock.now()
    expect(revokeAllForUser(srv.db, '101', t), 'alice 的两条链各一行，跨链一起收').toBe(2)
    const alive = aliveOf(srv)
    expect(alive).toHaveLength(1)
    expect(alive[0]!.user_id, 'root 的会话不许被"吊销 alice 全部"牵连').toBe('1')
    const aliceRevokedAt = srv.db.prepare<[], { revoked_at: number }>(`SELECT revoked_at FROM sessions WHERE user_id = '101' ORDER BY rowid`).all().map((r) => r.revoked_at)
    expect(aliceRevokedAt, '吊销时刻写的是注入时钟，不是数据被测试改过之后的样子').toEqual([t, t])
    expect(revokeAllForUser(srv.db, '101', clock.now() + 1_000), '再敲一次不落任何行（AND revoked_at IS NULL）').toBe(0)
    const sameAgain = srv.db.prepare<[], { revoked_at: number }>(`SELECT revoked_at FROM sessions WHERE user_id = '101' ORDER BY rowid`).all().map((r) => r.revoked_at)
    expect(sameAgain, '已吊销行的时刻不许被第二次调用覆盖').toEqual([t, t])

    // 注销的第二步：吊销只是把凭据判死，行还留在表里 —— `deleteAllForUser` 才是物理删除那一句，
    // 它与 revokeAllForUser 的分工（以及"只删本人、已吊销的行也删"）在这里钉住。
    expect(srv.db.prepare<[], { c: number }>(`SELECT COUNT(*) c FROM sessions WHERE user_id = '101'`).get()!.c,
      '前置：吊销之后 alice 的两行还躺在表里（等这一步收走）').toBe(2)
    expect(deleteAllForUser(srv.db, '101'), '物理删除按用户收，含已吊销的历史行').toBe(2)
    expect(srv.db.prepare<[], { c: number }>(`SELECT COUNT(*) c FROM sessions`).get()!.c, 'root 那一行不许被牵连').toBe(1)
    expect(deleteAllForUser(srv.db, '101'), '再来一次就是零行：不报错也不动别人的').toBe(0)
    expect(deleteAllForUser(srv.db, '不存在的人'), '未知 id 什么都删不到').toBe(0)
  })

  it('upsertFromSso 对 user.id 只验形态：`10<1>` 绝不许归并到 `101` 覆盖它的 role（R28-6/H34）', async () => {
    upsertFromSso(srv.db, { id: '101', username: 'alice', email: 'alice@example.com', role: 'user' }, clock.now())
    expect(() => upsertFromSso(srv.db, { id: '10<1>', username: 'mallory', email: null, role: 'superadmin' }, clock.now()),
      'clean() 会去掉尖括号：`10<1>` 被削成 `101`，ON CONFLICT 直接把 alice 的 role 覆盖成 superadmin').toThrow(/不合法/)
    const alice = srv.db.prepare<[], { username: string; role: string }>(`SELECT username, role FROM users WHERE id = '101'`).get()!
    expect(alice, '被归并的受害者必须原样完好').toEqual({ username: 'alice', role: 'user' })
    expect(srv.db.prepare<[], { c: number }>(`SELECT COUNT(*) c FROM users`).get()!.c).toBe(1)
    // 合法形态照常通过：字母数字、下划线、连字符，边界 1..64。
    expect(upsertFromSso(srv.db, { id: 'A-b_9', username: 'ok', email: null, role: 'user' }, clock.now()).id).toBe('A-b_9')
    expect(upsertFromSso(srv.db, { id: 'x'.repeat(64), username: 'edge', email: null, role: 'user' }, clock.now()).id).toBe('x'.repeat(64))
    expect(() => upsertFromSso(srv.db, { id: 'x'.repeat(65), username: 'over', email: null, role: 'user' }, clock.now())).toThrow(/不合法/)
    expect(() => upsertFromSso(srv.db, { id: '', username: 'empty', email: null, role: 'user' }, clock.now())).toThrow(/不合法/)
  })

  it('refresh token 只以 sha256 落库：先断行数，再逐行比对全部已下发明文', async () => {
    const a = await srv.login(mock.codeFor('u_alice'))
    const b = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {} })
    expect(b.status).toBe(200)
    const plain = [rtOf(a.cookie), rtOf(b.cookie)]
    expect(plain[0]).toHaveLength(64)
    expect(plain[1]).toHaveLength(64)
    const rows = sessionsOf(srv)
    expect(rows, '空表上 every 恒真，所以先把行数钉死').toHaveLength(2)
    for (const r of rows) {
      expect(r.token_hash).toMatch(/^[0-9a-f]{64}$/)
      for (const p of plain) expect(r.token_hash, '库里出现明文 refresh token').not.toBe(p)
    }
    expect(JSON.stringify(rows).toLowerCase()).not.toContain(plain[0]!.slice(0, 16))
  })

  it('桌面端通路：Bearer 可用，带 body 的 refresh 不换发 cookie 且回三份 token', async () => {
    const login = await srv.login(mock.codeFor('u_alice'), 'windows')
    expect(login.setCookies, '桌面端凭据走深链回传，不该有 cookie').toEqual([])
    const me = await srv.fetchJson('/api/me', { cookie: '', headers: { Authorization: `Bearer ${String(login.body.access_token)}` } })
    expect(me.status).toBe(200)
    expect(me.body.user).toMatchObject({ id: '101', username: 'alice' })

    const r = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: { refresh_token: String(login.body.refresh_token) } })
    expect(r.status).toBe(200)
    expect(r.setCookies, '带 body 的是桌面端，不该被塞 cookie').toEqual([])
    expect(Object.keys(r.body).sort()).toEqual(['access_token', 'expires_in', 'refresh_token'])
    expect(r.body.expires_in).toBe(srv.config.accessTtlSeconds)
    expect(String(r.body.refresh_token), '轮转必须换发新的 refresh token').not.toBe(String(login.body.refresh_token))
    expect(String(r.body.refresh_token)).toMatch(/^[0-9a-f]{64}$/)
    expect((await srv.fetchJson('/api/me', { cookie: '', headers: { Authorization: `Bearer ${String(r.body.access_token)}` } })).status).toBe(200)
    expect((await srv.fetchJson('/api/me', { cookie: '', headers: { Authorization: `Bearer ${String(login.body.access_token)}` } })).status, '旧会话已轮转走').toBe(401)
  })

  it('到期判定认 expires_at（R26-11）：会话过期后未过签名的 AT 也立即失效，refresh 同样 401', async () => {
    const login = await srv.login(mock.codeFor('u_alice'))
    expect((await srv.fetchJson('/api/me')).status).toBe(200)
    clock.advance(srv.config.refreshTtlDays * 86_400_000 + 1)
    expect(jwtPayload(atOf(login.cookie)).exp, '前提：JWT 本身的过期是真实挂钟算的，这里没到').toBeGreaterThan(Math.floor(Date.now() / 1000))
    expect((await srv.fetchJson('/api/me')).status, 'AT 签名仍有效但会话行已到期，必须 401').toBe(401)
    const r = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {} })
    expect(r.status).toBe(401)
    expect(r.body.error.code).toBe('AUTH_EXPIRED')
  })

  it('RT 只发往 /api/auth：Path 属性 + 按 path 匹配后 /api/sso 与 /api/me 都带不上它（R26-12 的正解）', async () => {
    await srv.login(mock.codeFor('u_alice'))
    const at = atOf(srv.cookie)
    const rt = rtOf(srv.cookie)
    expect(rt).toHaveLength(64)
    // 服务器侧：两款 cookie 的 Path 是分开收窄的（直接看登录那次下发的原文）。
    const loginRes = await srv.raw('/api/sso/exchange', { method: 'POST', body: { code: mock.codeFor('u_alice') }, cookie: '' })
    const lines = loginRes.headers.getSetCookie()
    expect(lines).toHaveLength(2)
    expect(lines.find((l) => l.startsWith('tupor_at='))).toMatch(/;\s*Path=\//)
    expect(lines.find((l) => l.startsWith('tupor_rt=')), 'RT 的 Path 必须收窄到 /api/auth').toMatch(/;\s*Path=\/api\/auth/)
    // 宿主侧：真正的可被打到的面由 path 匹配决定 —— 这才是"只在 /api/auth 发送"的可观测形态。
    expect(srv.cookiesFor('/api/auth/refresh')).toContain(`tupor_rt=${encodeURIComponent(rt)}`)
    expect(srv.cookiesFor('/api/auth/logout'), '登出也在 /api/auth 作用域里：RT 必须带得上（探针已被 /api/me 取代，这里换成真实存在的第二个 /api/auth 端点）')
      .toContain('tupor_rt=')
    expect(srv.cookiesFor('/api/sso/exchange'), 'RT 被 /api/sso/* 收到就是白送一枚长效凭据').not.toContain('tupor_rt=')
    expect(srv.cookiesFor('/api/me')).not.toContain('tupor_rt=')
    expect(srv.cookiesFor('/api/health')).not.toContain('tupor_rt=')
    expect(srv.cookiesFor('/'), 'AT 全站都发（前端要它，且它是短命的）').toContain(`tupor_at=${encodeURIComponent(at)}`)
    // 反向对照：/api/authorize 不该被 Path=/api/auth 命中（前缀匹配必须是完整段）。
    expect(srv.cookiesFor('/api/authorize')).not.toContain('tupor_rt=')
    // 真的发一次：服务器在没有 RT 的路径上拿不到它。
    const probe = await srv.fetchJson('/api/sso/exchange', { method: 'POST', body: { code: mock.codeFor('u_root'), platform: 'windows' } })
    expect(probe.body.user.role).toBe('superadmin')
  })

  it('库里的会话行被外部吊销后，未过期的 AT 立刻失效（管理员下架路径）', async () => {
    await srv.login(mock.codeFor('u_alice'))
    expect((await srv.fetchJson('/api/me')).status).toBe(200)
    const n = srv.db.prepare(`UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL`).run(clock.now()).changes
    expect(n, '前置条件：必须真的有一行可吊销').toBe(1)
    expect((await srv.fetchJson('/api/me')).status).toBe(401)
    expect((await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {} })).status, '被登出的行没有 rotated_to，不许被宽限期兑回来').toBe(401)
  })

  it('refresh 缺凭据 / 只带 AT 不带 RT → 401，绝不误轮转别人的会话', async () => {
    const login = await srv.login(mock.codeFor('u_alice'))
    const onlyAt = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: `tupor_at=${encodeURIComponent(atOf(login.cookie))}` })
    expect(onlyAt.status).toBe(401)
    expect(aliveOf(srv)).toHaveLength(1)
    const empty = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: '' })
    expect(empty.status).toBe(401)
    expect(empty.body.error.code).toBe('AUTH_EXPIRED')
    expect(sessionsOf(srv)).toHaveLength(1)
  })

  it('setTimezone 改的就是 /api/me 回显的那一列（brief 的 Produces 里有它，就不能是零用例的死出口）', async () => {
    await srv.login(mock.codeFor('u_alice'))
    expect((await srv.fetchJson('/api/me')).body.user.timezone).toBe('UTC')
    setTimezone(srv.db, '101', 'Asia/Shanghai')
    expect((await srv.fetchJson('/api/me')).body.user.timezone, 'me 读的是当前库行，不是签发时的 JWT 快照').toBe('Asia/Shanghai')
    // 长度口径与 `clean()` 一致：过长的时区串被截断，而不是把语句撑坏或原样入库。
    setTimezone(srv.db, '101', 'x'.repeat(200))
    const truncated = srv.db.prepare<[], { timezone: string }>(`SELECT timezone FROM users WHERE id = '101'`).get()!.timezone
    expect(truncated).toHaveLength(64)
    // 归属过滤：拿着别人的 id 什么都改不到（这一行的值必须原样留着）。
    setTimezone(srv.db, '999', 'UTC')
    expect(srv.db.prepare<[], { timezone: string }>(`SELECT timezone FROM users WHERE id = '101'`).get()!.timezone).toBe(truncated)
    expect((await srv.fetchJson('/api/me')).body.user.timezone).toBe(truncated)
  })
})

/* ------------------------------------------------------------------ *
 * 仓库层纪律的结构守卫。
 * `users` / `sessions` 不在 `items.ts` 的业务表白名单里，所以 R25 那条"SQL 只住 repos/items.ts"
 * 的守卫管不到它们 —— 这两张表的表名列名只能自己钉死，值一律走 `?`。
 * ------------------------------------------------------------------ */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
/** 粗粒度剥注释（与 `ownership.test.ts` 同一套写法）：注释里出现的示例 SQL 不该被算成代码。 */
const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
const srcFile = (file: string): string => strip(fs.readFileSync(path.join(SRC, file), 'utf8'))
/** 从一段源码里捞 SQL 模板（反引号串里含 SQL 关键字的那些）。 */
const sqlIn = (text: string): string[] =>
  (text.match(/`[^`]*`/g) ?? []).filter((t) => /\b(SELECT|INSERT INTO|UPDATE|DELETE FROM)\b/i.test(t))
const sqlTemplates = (file: string): string[] => {
  const sql = sqlIn(srcFile(file))
  expect(sql.length, `${file}：一条 SQL 模板都没扫到，说明这条守卫在空转`).toBeGreaterThan(0)
  return sql
}

/**
 * 取某个函数那一段源码（R29-3：形状守卫锚**调用点**，不锚"文件里有几条这种语句"）。
 * 复审用 node 实证过两种假红：SQL 换行会让按整行匹配的正则脱靶；Task 20 的 janitor 只要新增一句
 * `SET revoked_at = ? WHERE expires_at < ?`，`toHaveLength(2)` 这类语句计数就会红在无关改动上。
 * 边界取"下一个顶层声明"，函数体里的缩进行不会被当成结束；SQL 匹配用 `[\s\S]` 也就换行免疫。
 */
const TOP_LEVEL = /^(?:export )?(?:function|const|let|interface|type) /m
function bodyOfFn(file: string, name: string): string {
  const src = srcFile(file)
  const at = src.search(new RegExp(`^(?:export )?function ${name}\\(`, 'm'))
  expect(at, `${file} 里找不到函数 ${name}：这条守卫已经在空转`).toBeGreaterThanOrEqual(0)
  const rest = src.slice(at + 1)
  const next = rest.search(TOP_LEVEL)
  return next === -1 ? rest : rest.slice(0, next)
}
/** 那个函数体内恰好一条某种形状的语句（"恰好一条"是相对于函数体，不是相对于整份文件）。 */
function oneSql(body: string, pattern: RegExp, what: string): string {
  const hits = sqlIn(body).filter((t) => pattern.test(t))
  expect(hits, `必须恰好一条：${what}（这条函数体里实际有 ${String(hits.length)} 条）`).toHaveLength(1)
  return String(hits[0])
}

describe('users / sessions 仓库层的 SQL 形状', () => {
  for (const file of ['repos/users.ts', 'repos/sessions.ts']) {
    it(`${file}：插值的只有大写常量，且 VALUES 里不许插值（值一律 ? 占位符）`, () => {
      for (const t of sqlTemplates(file)) {
        for (const hole of t.match(/\$\{[^{}]*\}/g) ?? []) {
          expect(hole, `${file}：SQL 里插了非白名单的东西 → ${hole}`).toMatch(/^\$\{[A-Z][A-Z0-9_]*\}$/)
        }
        expect(t, `${file}：VALUES 里出现插值 → ${t}`).not.toMatch(/VALUES\s*\([^)]*\$\{/)
      }
    })
  }

  it('轮转声明（claimAndMint 里那一条）是带 revoked_at IS NULL 的条件 UPDATE，并且检查 changes', () => {
    // 跨进程并发（多副本部署）时，两个实例会同时读到"这行还活着"。唯一的护栏就是这条
    // 条件 UPDATE 的 changes：不检查就等于让输家把一个已经被别人领走的会话当成自己轮转成功。
    const body = bodyOfFn('repos/sessions.ts', 'claimAndMint')
    const claim = oneSql(body, /UPDATE sessions SET[\s\S]*rotated_to = \?/, '轮转必须在一条语句里同时写 revoked_at 与 rotated_to')
    expect(claim).toMatch(/WHERE token_hash = \? AND revoked_at IS NULL/)
    // `changes` 必须在**同一个函数体**里被检查：整文件级搜 `.changes === 1` 是半个空断言
    //（把这里的检查删掉、别处留一句同形的，照样绿 —— Task 17 修复轮的 M5b 变异实测）。
    expect(body, 'claim 之后必须检查 .changes，否则条件 UPDATE 等于白写').toMatch(/\.changes\s*[!=]==?\s*1/)
  })

  it('宽限期名额（redeemRotated 里那一条）是带 grace_claimed = 0 的原子抢占 UPDATE，并且检查 changes（R28-1）', () => {
    // "读到时还没被领走 → 再 mint"是竞态写法：宽限期的名额必须靠这一条条件 UPDATE 抢，
    // `changes !== 1` 就是"这枚 RT 已经救过人了"。去掉检查 = 回到"连兑三次全 200"的旧形态。
    const body = bodyOfFn('repos/sessions.ts', 'redeemRotated')
    const claim = oneSql(body, /UPDATE sessions SET grace_claimed = 1/, '宽限期名额必须一条原子 UPDATE 抢占')
    expect(claim).toMatch(/WHERE token_hash = \? AND grace_claimed = 0/)
    expect(body, '抢占之后必须检查 .changes，否则条件 UPDATE 等于白写').toMatch(/\.changes\s*[!=]==?\s*1/)
  })

  it('吊销语句按函数各自锚定：revokeChain 按 chain_id、revokeAllForUser 按 user_id，两个登出入口自己不持有 UPDATE（R28-2/3 × R29-3）', () => {
    // 旧写法是"整份文件里 `SET revoked_at = ? WHERE` 必须恰好两条"。Task 20 的 janitor 一旦按到期时间
    // 补一句同类语句，那条计数就会红在一次与登出语义毫无关系的改动上 —— 现在各函数各钉各的。
    expect(oneSql(bodyOfFn('repos/sessions.ts', 'revokeChain'), /UPDATE sessions SET revoked_at = \?/, '按链吊销就这一条'))
      .toMatch(/WHERE chain_id = \? AND revoked_at IS NULL/)
    expect(oneSql(bodyOfFn('repos/sessions.ts', 'revokeAllForUser'), /UPDATE sessions SET revoked_at = \?/, '按用户吊销就这一条（注销路径消费）'))
      .toMatch(/WHERE user_id = \? AND revoked_at IS NULL/)
    // 两个登出入口必须"顺着链收"。它们哪天写成自己的一条 UPDATE（比如按行），就是 C1 那个
    // "登出走空、链上赢家行还活着"的破口复活 —— 行为级由上面两条登出用例钉，这里钉结构。
    for (const entry of ['revokeChainByToken', 'revokeChainBySessionId']) {
      const body = bodyOfFn('repos/sessions.ts', entry)
      expect(body, `${entry} 必须复用 revokeChain，不许自己拼一条吊销语句`).toContain('revokeChain(')
      expect(sqlIn(body).filter((t) => /UPDATE sessions SET revoked_at/.test(t)), `${entry} 不该持有第二条吊销语句`).toHaveLength(0)
    }
  })

  it('两张表的列名全部是小写下划线，且与建表语句逐字对齐（白名单不会指向不存在的列）', () => {
    for (const table of ['users', 'sessions']) {
      const cols = srv.db.prepare<[], { name: string }>(`PRAGMA table_info(${table})`).all().map((c) => c.name)
      for (const c of cols) expect(c, `${table}.${c}`).toMatch(/^[a-z_]+$/)
      const file = path.join(SRC, 'repos', `${table}.ts`)
      const src = strip(fs.readFileSync(file, 'utf8'))
      for (const c of cols) expect(src, `${table}.ts 里没有出现过列名 ${c}，白名单大概漏了它`).toContain(c)
    }
    expect(srv.db.prepare<[], { name: string }>(`PRAGMA table_info(sessions)`).all().map((c) => c.name)).toContain('rotated_to')
  })
})
