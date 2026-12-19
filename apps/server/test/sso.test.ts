import { createServer } from 'node:http'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { startMockAuthCenter } from './helpers/mock-auth-center.js'
import { startTestServer, type TestServer } from './helpers/test-server.js'

/**
 * Task 17：SSO 换会话（POST /api/sso/exchange）+ R28 修复轮的上游不可信面。
 *
 * 这一档只走真实链路：真 HTTP 打 `test/helpers/mock-auth-center.ts`（不 stub fetch）、
 * 真 better-sqlite3 临时文件库（不 mock 数据库）、真 express app。
 * 计划正文（R26-12）给的片段里有六条空断言/永真断言，这里逐条换成能真正区分的写法：
 * - 声称"只下发 cookie"就必须同时查库行与 JWT 载荷，而不是只看响应体里的 role；
 * - 声称"授权码 5xx 之后重试能成"就必须真的第二次兑换并断 200；
 * - 声称"不留会话行"就必须先断长度再断计数（空表上 `every` 恒真）；
 * - 声称"cookie 的 Path 缩小了可被打到的面"就必须模拟 path 匹配（见 session.test.ts）。
 * R28-5/6 补上今天零覆盖的上游分支：认证中心超时（`delayMs` 超过 8 秒 abort 线）、
 * 响应不是 JSON（网关 HTML）、上游 error 文案的长度上限（core `clean(x, 200)` 唯一规则源）、
 * 上游 user.id 形态非法（`10<1>` 绝不许归并成 `101`）。
 * 这些形态 mock-auth-center 造不出来（它的正确路径不返回 HTML/超长文案），
 * 用"临时起一个只回固定响应的 rogue server"打真实 HTTP，仍然不 stub fetch。
 */

let mock: Awaited<ReturnType<typeof startMockAuthCenter>>
let srv: TestServer

beforeEach(async () => {
  mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
  srv = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret' })
})
afterEach(async () => {
  const errs = (await Promise.allSettled([srv?.close(), mock?.close()])).filter((r) => r.status === 'rejected')
  if (errs.length) throw errs[0]?.reason
})

/** 取某一款 cookie 的整行（`名字=值; 属性=…`）。同名只有一条，多条时取最后一条（后来者覆盖是浏览器口径）。 */
const cookieLine = (lines: string[], name: string): string => {
  const hit = lines.filter((l) => l.startsWith(`${name}=`))
  expect(hit.length, `应当恰好有一条 ${name} cookie，实际：${JSON.stringify(lines)}`).toBe(1)
  return hit[hit.length - 1]!
}
const attrOf = (line: string, attr: string): string | null => {
  const m = new RegExp(`;\\s*${attr}=([^;]+)`, 'i').exec(line)
  return m ? String(m[1]).trim() : null
}
const cookieValue = (line: string): string => line.split(';')[0]!.split('=').slice(1).join('=')

/** 测试侧不调 `jsonwebtoken`：直接解三段式的中间那段，钉的是线上真正流转的 wire 格式。 */
const jwtPayload = (token: string): Record<string, unknown> => {
  const parts = token.split('.')
  expect(parts.length, `JWT 必须是三段式，实际开头：${token.slice(0, 24)}`).toBe(3)
  return JSON.parse(Buffer.from(String(parts[1]), 'base64url').toString('utf8')) as Record<string, unknown>
}
const atFrom = (lines: string[]): string => decodeURIComponent(cookieValue(cookieLine(lines, 'tupor_at')))

/** 读会话表：列名写死在字符串里，测试不碰仓库层的常量（否则实现写错、测试跟着错）。 */
interface SessionRow { id: string; user_id: string; token_hash: string; platform: string; app_version: string | null; created_at: number; expires_at: number; last_used_at: number | null; revoked_at: number | null; rotated_to: string | null }
const sessionsOf = (s: TestServer): SessionRow[] =>
  s.db.prepare<[], SessionRow>(`SELECT id, user_id, token_hash, platform, app_version, created_at, expires_at, last_used_at, revoked_at, rotated_to FROM sessions ORDER BY rowid`).all()

describe('POST /api/sso/exchange', () => {
  it('合法授权码 → 200：users 行 + sessions 行 + JWT 载荷三处对齐，且响应体里一个 token 都没有', async () => {
    const res = await srv.raw('/api/sso/exchange', { method: 'POST', body: { code: mock.codeFor('u_alice') } })
    const body: Record<string, unknown> = await res.json()
    const setCookies = res.headers.getSetCookie()
    expect(res.status).toBe(200)

    // ① Web 端的凭据只在 httpOnly cookie 里：前端 JS 读不到 token（spec §4）。
    expect(body.access_token, 'Web 端不许把 access token 放回响应体').toBeUndefined()
    expect(body.refresh_token, 'Web 端不许把 refresh token 放回响应体').toBeUndefined()
    expect(setCookies.length, 'web 登录应当下发 AT + RT 两款 cookie').toBe(2)
    for (const line of setCookies) {
      expect(line).toMatch(/HttpOnly/i)
      expect(line).toMatch(/SameSite=Lax/i)
      expect(line, '测试环境不该带 Secure').not.toMatch(/Secure/i)
    }
    expect(cookieLine(setCookies, 'tupor_at'), 'AT 的值是那张 JWT').toMatch(/^tupor_at=\S/)
    expect(cookieLine(setCookies, 'tupor_rt'), 'RT 是 32 字节十六进制').toMatch(/^tupor_rt=[0-9a-f]{64};/)

    // ② 响应体的 user 是本地库那一行，不是认证中心原样转发的对象。
    expect(body.user).toMatchObject({ id: '101', username: 'alice', role: 'user' })

    // ③ users 行：逐列查库（计划片段只断了响应体 role，那样 `upsertFromSso` 不写库也能过）。
    const users = srv.db.prepare<[], { id: string; username: string; email: string | null; role: string; timezone: string; created_at: number; last_login_at: number | null; push_opt_in: number }>(
      `SELECT id, username, email, role, timezone, created_at, last_login_at, push_opt_in FROM users ORDER BY rowid`).all()
    expect(users).toHaveLength(1)
    expect(users[0]).toEqual({
      id: '101', username: 'alice', email: 'alice@example.com', role: 'user',
      timezone: 'UTC', created_at: expect.any(Number), last_login_at: expect.any(Number), push_opt_in: 0,
    })
    expect(sessionsOf(srv)).toHaveLength(1)
    const sess = sessionsOf(srv)[0]!
    expect(sess.user_id).toBe('101')
    expect(sess.platform).toBe('web')
    expect(sess.app_version).toBeNull()
    expect(sess.revoked_at).toBeNull()
    expect(sess.token_hash).toMatch(/^[0-9a-f]{64}$/)

    // ④ JWT 载荷：sid 必须真的指向库里那一行（否则 `sessionAlive` 会把刚签发的 token 判死）。
    const p = jwtPayload(atFrom(setCookies))
    expect(p).toMatchObject({ sub: '101', sid: sess.id, role: 'user', username: 'alice', iss: 'tupor', aud: 'tupor-app' })
    expect(typeof p.exp).toBe('number')
    expect(Number(p.exp) - Number(p.iat)).toBe(srv.config.accessTtlSeconds)
    // ⑤ RT 只在库里留哈希，明文只出现在 cookie 里。
    expect(sess.token_hash).not.toBe(cookieValue(cookieLine(setCookies, 'tupor_rt')).slice(0, 64))
  })

  it('同一用户第二次登录：users 行不重复、last_login_at 前进、多出一条会话', async () => {
    await srv.login(mock.codeFor('u_alice'))
    const first = srv.db.prepare<[], { c: number; last: number }>(`SELECT COUNT(*) c, MAX(last_login_at) last FROM users`).get()!
    expect(first.c).toBe(1)
    const before = sessionsOf(srv).length
    await srv.login(mock.codeFor('u_alice'))
    const second = srv.db.prepare<[], { c: number; last: number }>(`SELECT COUNT(*) c, MAX(last_login_at) last FROM users`).get()!
    expect(second.c, '重复登录不许插出第二行 users').toBe(1)
    expect(second.last >= first.last, 'last_login_at 必须前进或持平（同毫秒是允许的）').toBe(true)
    expect(sessionsOf(srv)).toHaveLength(before + 1)
  })

  it('授权码一次性：第二次兑换 400，错误体 {error:{code,message}} 且 message 提到授权码，不再落任何行', async () => {
    const code = mock.codeFor('u_alice')
    expect((await srv.fetchJson('/api/sso/exchange', { method: 'POST', body: { code } })).status).toBe(200)
    const rowsBefore = sessionsOf(srv).length
    const again = await srv.fetchJson('/api/sso/exchange', { method: 'POST', body: { code } })
    expect(again.status).toBe(400)
    expect(again.body.error.code, 'R24-2：INVALID_ROW 会让同步引擎置一面不会自己消失的墙').not.toBe('INVALID_ROW')
    expect(again.body.error.code).toBe('AUTH_EXPIRED')
    expect(again.body.error.message).toContain('授权码')
    expect(/[一-龥]/.test(again.body.error.message), '用户可见文案必须中文').toBe(true)
    expect(sessionsOf(srv), '兑换失败不许留下会话行').toHaveLength(rowsBefore)
  })

  it('缺 code → 400 中文提示，一次都不打认证中心，也不落库', async () => {
    const before = mock.calls()
    const r = await srv.fetchJson('/api/sso/exchange', { method: 'POST', body: {} })
    expect(r.status).toBe(400)
    expect(r.body.error.message).toContain('授权码')
    expect(mock.calls(), '本地校验就没过，不该把脏请求转发给认证中心').toBe(before)
    expect(sessionsOf(srv)).toHaveLength(0)
    expect(srv.db.prepare<[], { c: number }>(`SELECT COUNT(*) c FROM users`).get()!.c).toBe(0)
  })

  it('应用凭据不符 → 502「联系管理员」，不把服务器配置问题伪装成用户错误，也不回显 secret', async () => {
    const bad = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'WRONG' })
    const r = await bad.fetchJson('/api/sso/exchange', { method: 'POST', body: { code: mock.codeFor('u_alice') } })
    expect(r.status).toBe(502)
    expect(r.body.error.message).toContain('凭据')
    expect(r.body.error.code, '502 归服务器侧，客户端才会走退避而不是置墙').toBe('SERVER')
    expect(JSON.stringify(r.body)).not.toContain('test-secret')
    expect(JSON.stringify(r.body)).not.toContain('WRONG')
    expect(sessionsOf(bad)).toHaveLength(0)
    await bad.close()
  })

  it('认证中心不可达 → 502「无法连接」，库里一行都没有（先断长度再断计数）', async () => {
    const dead = await startTestServer({ ssoBaseUrl: 'http://127.0.0.1:1', ssoClientId: 'x', ssoClientSecret: 'y' })
    const r = await dead.fetchJson('/api/sso/exchange', { method: 'POST', body: { code: 'whatever' } })
    expect(r.status).toBe(502)
    expect(r.body.error.message).toContain('无法连接')
    expect(r.body.error.code).toBe('SERVER')
    expect(sessionsOf(dead), '连接失败也没资格留下会话行').toHaveLength(0)
    expect(dead.db.prepare<[], { c: number }>(`SELECT COUNT(*) c FROM users`).get()!.c).toBe(0)
    await dead.close()
  })

  it('认证中心 5xx → 第一次 502，但 503 不消费授权码：同一枚码第二次兑换真的能成功', async () => {
    const flaky = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret', failTokenTimes: 1 })
    const s = await startTestServer({ ssoBaseUrl: flaky.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret' })
    const code = flaky.codeFor('u_alice')
    const first = await s.fetchJson('/api/sso/exchange', { method: 'POST', body: { code } })
    expect(first.status).toBe(502)
    expect(first.body.error.code).toBe('SERVER')
    expect(sessionsOf(s), '认证中心没发话，就不能先把会话写进去').toHaveLength(0)
    // 计划片段只断了 502 就收尾（R26-12）：`failTokenTimes` 存在的意义就是能被重试越过。
    const second = await s.fetchJson('/api/sso/exchange', { method: 'POST', body: { code } })
    expect(second.status, '503 那一档不该把授权码消费掉，否则用户重试永远登不进').toBe(200)
    expect(second.body.user).toMatchObject({ id: '101', username: 'alice' })
    expect(sessionsOf(s)).toHaveLength(1)
    await s.close()
    await flaky.close()
  })

  it('禁用账号 → 403 且透传认证中心文案，本地 users 行不落', async () => {
    const r = await srv.fetchJson('/api/sso/exchange', { method: 'POST', body: { code: mock.codeFor('u_banned') } })
    expect(r.status).toBe(403)
    expect(r.body.error.message).toContain('禁用')
    expect(r.body.error.code, '禁用是"再去登录也没用"，归认证类而不是服务器类').toBe('AUTH_EXPIRED')
    expect(srv.db.prepare<[], { c: number }>(`SELECT COUNT(*) c FROM users WHERE id = '999'`).get()!.c).toBe(0)
    expect(sessionsOf(srv)).toHaveLength(0)
  })

  it('角色只认认证中心返回值：前端塞 role=superadmin 在响应体、库行、JWT 载荷三处都无效', async () => {
    // 前端在同一个请求体里塞一个 role：它必须在这一层就被丢掉（spec §13「权限判断只用 /api/token 的 user.role」）。
    const login = await srv.fetchJson('/api/sso/exchange', { method: 'POST', body: { code: mock.codeFor('u_alice'), role: 'superadmin' } })
    expect(login.status).toBe(200)
    const setCookies = login.setCookies
    expect(login.body.user.role).toBe('user')
    expect(srv.db.prepare<[], { role: string }>(`SELECT role FROM users WHERE id = '101'`).get()!.role).toBe('user')
    expect(jwtPayload(atFrom(setCookies)).role, 'JWT 里的 role 也必须来自认证中心').toBe('user')
    // 库里被改成 admin 之后，refresh 重新签发的 AT 必须跟上库里的新值（角色不是永久快照）。
    srv.db.prepare(`UPDATE users SET role = 'admin' WHERE id = '101'`).run()
    const r = await srv.fetchJson('/api/auth/refresh', { method: 'POST', body: {} })
    expect(r.status).toBe(200)
    const fresh = jwtPayload(atFrom(r.setCookies))
    expect(fresh.role, '重签发的 AT 的 role 必须跟库里当前值一致').toBe('admin')
    expect((await srv.fetchJson('/api/me')).body.user.role).toBe('admin')
  })

  it('platform=windows → token 走响应体（P2 深链回传），一款 cookie 都不下发', async () => {
    const res = await srv.raw('/api/sso/exchange', { method: 'POST', body: { code: mock.codeFor('u_root'), platform: 'windows', app_version: '1.2.3' } })
    const body: Record<string, unknown> = await res.json()
    expect(res.status).toBe(200)
    expect(res.headers.getSetCookie(), '桌面端凭据走深链回传，绝不该落进浏览器 cookie').toEqual([])
    expect(typeof body.access_token).toBe('string')
    expect(typeof body.refresh_token).toBe('string')
    expect(body.refresh_token).toMatch(/^[0-9a-f]{64}$/)
    expect(body.user).toMatchObject({ id: '1', role: 'superadmin' })
    expect(body.expires_in).toBe(srv.config.accessTtlSeconds)
    const sess = sessionsOf(srv)
    expect(sess).toHaveLength(1)
    expect(sess[0]).toMatchObject({ platform: 'windows', app_version: '1.2.3', user_id: '1' })
    expect(sess[0]!.token_hash).not.toBe(body.refresh_token)
  })

  it('未知 platform 归一到 web：既不 500，也写不进 CHECK 之外的值', async () => {
    const res = await srv.raw('/api/sso/exchange', { method: 'POST', body: { code: mock.codeFor('u_alice'), platform: 'ios<td>' } })
    expect(res.status).toBe(200)
    const sess = sessionsOf(srv)
    expect(sess).toHaveLength(1)
    expect(sess[0]!.platform).toBe('web')
    expect(res.headers.getSetCookie().length).toBe(2)
  })

  it('access 寿命只有一个来源：ACCESS_TTL=5m 时 cookie Max-Age、expires_in、JWT exp-iat 三者一致（R26-7）', async () => {
    const s = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', accessTtl: '5m' })
    expect(s.config.accessTtl, 'ACCESS_TTL 原样透传，config.test.ts 钉的是这个').toBe('5m')
    expect(s.config.accessTtlSeconds).toBe(300)

    const web = await s.raw('/api/sso/exchange', { method: 'POST', body: { code: mock.codeFor('u_alice') } })
    const webCookies = web.headers.getSetCookie()
    expect(attrOf(cookieLine(webCookies, 'tupor_at'), 'Max-Age'), 'AT cookie 的寿命必须跟 ACCESS_TTL 换算一致').toBe('300')
    const webAt = jwtPayload(atFrom(webCookies))
    expect(Number(webAt.exp) - Number(webAt.iat), 'JWT 自身寿命必须同源').toBe(300)
    // RT 的寿命是另一个旋钮（refreshTtlDays），不许被 ACCESS_TTL 带跑。
    expect(Number(attrOf(cookieLine(webCookies, 'tupor_rt'), 'Max-Age')), 'RT 的 Max-Age 必须由 refreshTtlDays 算').toBe(s.config.refreshTtlDays * 86_400)

    const desk = await s.fetchJson('/api/sso/exchange', { method: 'POST', body: { code: mock.codeFor('u_alice'), platform: 'windows' } })
    expect(desk.body.expires_in, '响应体里的 expires_in 必须是同一个来源，不是 900 字面量').toBe(300)
    const deskAt = jwtPayload(String(desk.body.access_token))
    expect(Number(deskAt.exp) - Number(deskAt.iat)).toBe(300)
    const refreshed = await s.fetchJson('/api/auth/refresh', { method: 'POST', body: { refresh_token: String(desk.body.refresh_token) } })
    expect(refreshed.body.expires_in, 'refresh 给出的 expires_in 也同源').toBe(300)
    await s.close()
  })

  it('Secure 前缀与 HSTS 头跟着 cookieSecure 走（H23：这个分支此前零覆盖）', async () => {
    const secure = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', cookieSecure: true })
    const res = await secure.raw('/api/sso/exchange', { method: 'POST', body: { code: mock.codeFor('u_alice') } })
    const lines = res.headers.getSetCookie()
    expect(lines).toHaveLength(2)
    for (const line of lines) expect(line, '生产口径：cookie 必须 Secure').toMatch(/Secure/i)
    expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains')
    expect(secure.config.cookieSecure).toBe(true)
    await secure.close()
    // 反向对照：默认（非安全上下文）既不带 Secure 也不带 HSTS，否则上面那条断言等于恒真。
    const plain = await srv.raw('/api/health', { cookie: '' })
    expect(plain.headers.get('strict-transport-security'), 'HSTS 只能在 cookieSecure 时出现').toBeNull()
  })

  it('两个认证路由必须挂在两层限流之后：真路由存在时连打仍然出 429（R26-2）', async () => {
    const limited = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', rateLimit: { sso: 2, general: 1000 } })
    const out: number[] = []
    for (let i = 0; i < 5; i++) out.push((await limited.fetchJson('/api/sso/exchange', { method: 'POST', body: { code: mock.codeFor('u_alice') }, cookie: '' })).status)
    expect(out.slice(0, 2), `前两次必须真的走到路由（实际：${out.join(',')}）`).toEqual([200, 200])
    expect(out.slice(2), `第 3 次起必须被防爆破窗口拒掉（实际：${out.join(',')}）`).toEqual([429, 429, 429])
    const refresh: number[] = []
    for (let i = 0; i < 3; i++) refresh.push((await limited.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: '' })).status)
    expect(refresh.filter((s) => s === 429).length, '/api/auth 与 /api/sso 共用同一个防爆破窗口').toBeGreaterThan(0)
    await limited.close()
  })

  it('分桶：防爆破窗口不打到 /api/me 与 logout，它们落 general 计量（R28-4）', async () => {
    // 多标签用户开机就是几发 me + 登出；让它们进防爆破桶（生产缺省 6/5min），
    // 一次探针风暴就把"我还活着吗"变成 429，效果等于把正常用户看起来成未登录。
    const tight = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', rateLimit: { sso: 2, general: 1000 } })
    await tight.login(mock.codeFor('u_alice'))
    for (let i = 0; i < 5; i++) {
      const me = await tight.fetchJson('/api/me')
      expect(me.status, `第 ${String(i + 1)} 次 me 不许被防爆破窗口拒掉`).not.toBe(429)
    }
    for (let i = 0; i < 3; i++) {
      const out = await tight.fetchJson('/api/auth/logout', { method: 'POST', body: {} })
      expect(out.status, '登出（含幂等重放）不许被防爆破窗口拒掉').not.toBe(429)
    }
    const refresh: number[] = []
    for (let i = 0; i < 4; i++) refresh.push((await tight.fetchJson('/api/auth/refresh', { method: 'POST', body: {} })).status)
    expect(refresh.filter((s) => s === 429).length, `/api/auth/refresh 仍必须留在防爆破桶里，覆盖面不许因挪桶变窄（实际：${refresh.join(',')}）`).toBeGreaterThan(0)
    await tight.close()

    // 反向：me 挪出防爆破桶 ≠ 不限流——它归 general 计量，超阈值照样 429。
    const general = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', rateLimit: { sso: 1000, general: 3 } })
    await general.login(mock.codeFor('u_alice'))
    const a = await general.fetchJson('/api/me')
    const b = await general.fetchJson('/api/me')
    expect([a.status, b.status].every((s) => s !== 429), 'general=3 时第 2、3 发（exchange 占第 1 发）还不许被拒').toBe(true)
    const c = await general.fetchJson('/api/me')
    expect(c.status, 'me 落 general 桶：超阈值照样 429').toBe(429)
    await general.close()
  })
})

/* ------------------------------------------------------------------ *
 * R28-5/6：上游不可信面。这些形态 `mock-auth-center` 造不出来（它按 spec §4 的保真口径
 * 只回合法 JSON、只回短文案、只回合法 id），所以起一个"照本宣科回固定响应"的 rogue server——
 * 依然是真 HTTP、真 fetch，不 stub 任何一层。
 * ------------------------------------------------------------------ */

async function startRogueAuthCenter(status: number, contentType: string, body: string) {
  const server = createServer((_req, res) => {
    res.writeHead(status, { 'content-type': contentType })
    res.end(body)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${String(port)}`,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()) }),
  }
}

describe('认证中心上游分支（R28-5/6）', () => {
  it('认证中心超时（delayMs 超过 8 秒 abort 线）→ 502 中文「无法连接」，不留任何行', async () => {
    const slow = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret', delayMs: 9_000 })
    const s = await startTestServer({ ssoBaseUrl: slow.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret' })
    const r = await s.fetchJson('/api/sso/exchange', { method: 'POST', body: { code: slow.codeFor('u_alice') }, cookie: '' })
    expect(r.status, '上游 8 秒不作答就是不可达：挂着 promise 的处理器不许把用户无限等').toBe(502)
    expect(r.body.error.code).toBe('SERVER')
    expect(r.body.error.message).toContain('无法连接')
    expect(sessionsOf(s)).toHaveLength(0)
    expect(s.db.prepare<[], { c: number }>(`SELECT COUNT(*) c FROM users`).get()!.c).toBe(0)
    await s.close()
    await slow.close()
  }, 20_000)

  it('响应不是 JSON（网关插手的 HTML）→ 一律落回中文缺省文案，不漏 HTML 也不 mint 会话', async () => {
    const html = await startRogueAuthCenter(403, 'text/html', '<html><body>502 Bad Gateway</body></html>')
    const s = await startTestServer({ ssoBaseUrl: html.url, ssoClientId: 'x', ssoClientSecret: 'y' })
    const banned = await s.fetchJson('/api/sso/exchange', { method: 'POST', body: { code: 'whatever' }, cookie: '' })
    expect(banned.status).toBe(403)
    expect(banned.body.error.message, 'res.json() 解析失败必须交回缺省文案——绝不能把 undefined 当文案').toBe('账号已被禁用，请联系管理员')
    expect(JSON.stringify(banned.body)).not.toContain('<html')
    await s.close()
    await html.close()

    const okish = await startRogueAuthCenter(200, 'text/html', '<html>login ok</html>')
    const s2 = await startTestServer({ ssoBaseUrl: okish.url, ssoClientId: 'x', ssoClientSecret: 'y' })
    const nope = await s2.fetchJson('/api/sso/exchange', { method: 'POST', body: { code: 'whatever' }, cookie: '' })
    expect(nope.status, '200 但不是 JSON：身份不完整，拒掉，绝不 mint 会话').toBe(502)
    expect(nope.body.error.code).toBe('SERVER')
    expect(nope.body.error.message).toContain('不完整')
    expect(sessionsOf(s2)).toHaveLength(0)
    await s2.close()
    await okish.close()
  })

  it('上游 error 文案有长度上限：300 字被 core 的 clean(x, 200) 截到 200，尖括号照 core 规则剥掉（R28-5）', async () => {
    const long = await startRogueAuthCenter(403, 'application/json', JSON.stringify({ error: '禁'.repeat(300) }))
    const s = await startTestServer({ ssoBaseUrl: long.url, ssoClientId: 'x', ssoClientSecret: 'y' })
    const r = await s.fetchJson('/api/sso/exchange', { method: 'POST', body: { code: 'whatever' }, cookie: '' })
    expect(r.status).toBe(403)
    expect(r.body.error.message, '不截断的话，上游（或一个伪造的网关响应）能把几十 KB"文案"原样撑进 toast').toBe('禁'.repeat(200))
    await s.close()
    await long.close()

    const brackets = await startRogueAuthCenter(403, 'application/json', JSON.stringify({ error: `<script>alert(1)</script>账号已禁用 ${'尾'.repeat(250)}` }))
    const s2 = await startTestServer({ ssoBaseUrl: brackets.url, ssoClientId: 'x', ssoClientSecret: 'y' })
    const r2 = await s2.fetchJson('/api/sso/exchange', { method: 'POST', body: { code: 'whatever' }, cookie: '' })
    expect(String(r2.body.error.message)).not.toMatch(/[<>]/)
    expect(String(r2.body.error.message).length).toBeLessThanOrEqual(200)
    await s2.close()
    await brackets.close()
  })

  it('上游 user.id 形态非法（`10<1>`）→ 拒绝登录，users/sessions 一行都不落（R28-6）', async () => {
    const rogue = await startRogueAuthCenter(200, 'application/json',
      JSON.stringify({ access_token: 'opaque', user: { id: '10<1>', username: 'mallory', email: null, role: 'superadmin' } }))
    const s = await startTestServer({ ssoBaseUrl: rogue.url, ssoClientId: 'x', ssoClientSecret: 'y' })
    const r = await s.fetchJson('/api/sso/exchange', { method: 'POST', body: { code: 'whatever' }, cookie: '' })
    expect(r.status, 'id 形态不合就拒绝登录：归并进别人的行再覆盖 role，比拒绝登录严重得多').toBe(502)
    expect(r.body.error.code).toBe('SERVER')
    expect(r.body.error.message).toContain('不合法')
    expect(sessionsOf(s)).toHaveLength(0)
    expect(s.db.prepare<[], { c: number }>(`SELECT COUNT(*) c FROM users`).get()!.c).toBe(0)
    await s.close()
    await rogue.close()
  })
})
