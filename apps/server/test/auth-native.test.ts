import { beforeAll, describe, expect, it } from 'vitest'
import { signState, verifyState, resetStateLedgerForTests, CLIENT_NONCE_MAX } from '../src/auth/native-state.js'
import { startMockAuthCenter } from './helpers/mock-auth-center.js'
import { startTestServer, TEST_JWT_SECRET, type TestServer } from './helpers/test-server.js'

/**
 * 深链登录交接 `GET /auth/native/{start,callback}`（spec §4 / 计划 Task 24）。
 *
 * 守的不变量：**"授权码 → token" 这一跳发生在我们服务器上，而 token 只能经深链的 fragment 交给应用**。
 * 受害者是拿到 `tupor://` 那台设备之外的人 —— 包括被一枚伪造 state 引导着、把别人的凭据
 * 写进自己 Keystore 的那台。
 *
 * 覆盖面按观测面说清（不许写成"整条登录链已验"）：本文件验的是**服务器这一半**，
 * 夹具是现成的 `mock-auth-center`。那份 mock 只认 `POST /api/token`，**没有** `/authorize` 页面、
 * 也不发 302，所以"浏览器里点同意 → 带着 code 回到 callback"那一跳在这里只断到
 * **`start` 交出去的 Location 形状**为止。真认证中心 + 真 HTTPS + 系统浏览器的 chooser 那一格
 * 记在 spec §11 的欠账表里，本文件不替它宣称已验。
 */

let mock: Awaited<ReturnType<typeof startMockAuthCenter>>

beforeAll(async () => {
  mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
})

const originOf = (s: TestServer): string => s.baseUrl.replace(/\/+$/, '')

const open = (allowedOrigins?: string[]): Promise<TestServer> =>
  startTestServer({
    ssoBaseUrl: mock.url,
    ssoClientId: 'tupor-dev',
    ssoClientSecret: 'test-secret',
    ...(allowedOrigins === undefined ? {} : { allowedOrigins }),
  })

/** 放行自己的 Origin，让 state 与授权码成为唯一的门。 */
const opened = async (): Promise<{ s: TestServer; origin: string }> => {
  const probe = await open()
  const origin = originOf(probe)
  await probe.close()
  return { s: await open([origin]), origin }
}

/** 手动重定向：这一族的判据就是那条 `Location`，跟随它等于把答案丢给 fetch 的默认行为。 */
const go = (s: TestServer, path: string, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(originOf(s) + path, { redirect: 'manual', headers })

/**
 * 端上自己生成的那枚 `nonce`（R-P3-W §3）。形状与 `apps/web/src/lib/native-login.ts` 的
 * `newClientNonce()` 同源：base64url、长度落在 `[16, CLIENT_NONCE_MAX]` 里。
 * 这里写成一枚常量而不是每次现生成，是因为下面每一格都要拿它去比对回显值。
 */
const CLIENT_NONCE = 'devnonce-0123456789ab'

describe('GET /auth/native/start', () => {
  it('Origin 不在 ALLOWED_ORIGINS 里 → 400 点名那枚环境变量，且不发 302', async () => {
    const s = await open()
    const res = await go(s, '/auth/native/start', { origin: 'https://evil.example' })
    expect(res.status, '没配白名单时深链登录必须不可用，而不是"照样发 authorize"').toBe(400)
    expect(res.headers.get('location'), '不许给一个来路不明的 Origin 签 state').toBeNull()
    expect(await res.text()).toContain('ALLOWED_ORIGINS')
    await s.close()
  })

  it('白名单命中 → 302 到认证中心，redirect_uri 指回本站的 callback，state 是四段签名串（第三段是端上那枚编号）', async () => {
    const probe = await open()
    const origin = originOf(probe)
    await probe.close()
    const s = await open([origin])
    const res = await go(s, `/auth/native/start?nonce=${CLIENT_NONCE}`, { origin })
    expect(res.status).toBe(302)
    const u = new URL(res.headers.get('location') ?? '')
    expect(u.origin + '/authorize', 'authorize 必须落在配置的那个认证中心上').toBe(mock.url.replace(/\/+$/, '') + '/authorize')
    expect(u.searchParams.get('client_id')).toBe('tupor-dev')
    expect(u.searchParams.get('response_type')).toBe('code')
    expect(u.searchParams.get('redirect_uri'), '授权码只能回到我们自己的 callback').toBe(`${origin}/auth/native/callback`)
    const state = u.searchParams.get('state') ?? ''
    expect(state.split('.')).toHaveLength(4)
    expect(Number(state.split('.')[0]), '第一段是过期时刻').toBeGreaterThan(Date.now())
    expect(state.split('.')[2], '端上那枚编号必须编进签名 payload，否则回跳时没人能认出它是谁发起的').toBe(CLIENT_NONCE)
    await s.close()
  })

  it('start 吃防爆破那一档桶：它是系统浏览器地址栏里的一跳，但也必须被限流管住', async () => {
    const s = await startTestServer({
      ssoBaseUrl: mock.url,
      ssoClientId: 'tupor-dev',
      ssoClientSecret: 'test-secret',
      rateLimit: { sso: 2, general: 1000 },
    })
    const origin = originOf(s)
    const codes: number[] = []
    for (let i = 0; i < 5; i++) codes.push((await go(s, '/auth/native/start', { origin })).status)
    expect(codes.filter((c) => c === 429).length, '防爆破桶没管到这一跳').toBeGreaterThan(0)
    await s.close()
  })
})

describe('GET /auth/native/callback', () => {
  it('state 缺失 / 乱填 / 签名不对 → 400，绝不发深链、也不写出会话', async () => {
    const { s, origin } = await opened()
    const bad = ['', 'x', '123.abcdef.abcdef', `${String(Date.now() + 60000)}.s0gV3m1T9pQrAbCdEf.junkjunkjunk`]
    for (const st of bad) {
      const res = await go(s, `/auth/native/callback?sso_code=abc&state=${encodeURIComponent(st)}`, { origin })
      expect(res.status, `state="${st}" 竟然过了`).toBe(400)
      expect(res.headers.get('location'), '失败的一跳不许把用户带去应用').toBeNull()
      const body = await res.text()
      expect(body).toContain('登录')
      expect(body).not.toContain('access_token')
    }
    const me = await s.fetchJson('/api/me')
    expect(me.status, '上面那一串失败里竟然写出了会话').toBe(401)
    await s.close()
  })

  it('state 过期 → 那句"放得太久"，与签名不对是两句不同的话', async () => {
    const { s, origin } = await opened()
    const stale = signState(TEST_JWT_SECRET, Date.now() - 20 * 60_000)
    const res = await go(s, `/auth/native/callback?sso_code=abc&state=${stale}`, { origin })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('放得太久')
    await s.close()
  })

  it('真授权码 + 合法 state → 302 tupor://auth#fragment；凭据只在 fragment，查询串一个都不带', async () => {
    const { s, origin } = await opened()
    const state = signState(TEST_JWT_SECRET, Date.now(), CLIENT_NONCE)
    const res = await go(
      s,
      `/auth/native/callback?sso_code=${encodeURIComponent(mock.codeFor('u_alice'))}&state=${state}`,
      { origin },
    )
    expect(res.status, '这一跳本该 302 到深链').toBe(302)
    const loc = res.headers.get('location') ?? ''
    expect(loc.startsWith('tupor://auth#'), loc).toBe(true)
    const frag = new URLSearchParams(loc.split('#')[1] ?? '')
    expect((frag.get('access_token') ?? '').split('.')).toHaveLength(3)
    expect((frag.get('refresh_token') ?? '').length).toBeGreaterThan(20)
    expect(Number(frag.get('expires_in'))).toBeGreaterThan(0)
    expect(frag.get('state'), '端上要靠这一枚自己发出去的编号确认是同一跳（签名串进设备没有意义）').toBe(CLIENT_NONCE)
    expect(loc, '完整签名串不许进深链：那是可重放凭据，会落进 logcat 与工具日志').not.toContain(state)
    expect(loc.split('#')[0], '查询串里不许出现凭据：它会进日志与 Referer').not.toMatch(/token|secret/i)
    expect(res.headers.getSetCookie?.() ?? [], '原生这一跳不发 cookie：凭据归 Keystore，不归 WebView 的 jar').toHaveLength(0)
    const rf = await s.fetchJson('/api/auth/refresh', { method: 'POST', body: { refresh_token: frag.get('refresh_token') } })
    expect(rf.status, '深链交出去的 refresh 换不来新 access，端上第一次心跳就会被踢回登录').toBe(200)
    expect(typeof (rf.body as { access_token?: unknown }).access_token).toBe('string')
    await s.close()
  })

  it('同一枚 state 用第二次必拒（重放），第二次不再吐凭据', async () => {
    const { s, origin } = await opened()
    const state = signState(TEST_JWT_SECRET, Date.now())
    const code = mock.codeFor('u_alice')
    const first = await go(s, `/auth/native/callback?sso_code=${encodeURIComponent(code)}&state=${state}`, { origin })
    expect(first.status).toBe(302)
    const second = await go(s, `/auth/native/callback?sso_code=${encodeURIComponent(code)}&state=${state}`, { origin })
    expect(second.status, 'state 被重放了').toBe(400)
    expect(second.headers.get('location')).toBeNull()
    expect(await second.text()).toContain('已经被用过')
    await s.close()
  })

  it('认证中心不认这枚码 → 中文错误页，Location 里没有一个字节的凭据', async () => {
    const { s, origin } = await opened()
    const state = signState(TEST_JWT_SECRET, Date.now())
    const res = await go(s, `/auth/native/callback?sso_code=made-up-code&state=${state}`, { origin })
    expect([400, 403, 502]).toContain(res.status)
    expect(res.headers.get('location')).toBeNull()
    const body = await res.text()
    expect(body).toContain('登录')
    expect(body.toLowerCase()).not.toContain('client_secret')
    await s.close()
  })
})

/**
 * R-P3-W §3：`/start` 收**端上生成**的 `nonce`，把它编进签名 payload，回跳时回显的是这一枚编号
 * 而不是那串签名。守的不变量是"这一次登录属于哪台设备，得由那台设备说了算"。
 *
 * 受害者：被第三方塞了一条 `tupor://auth#…` 深链的那台手机。对方自己走完 `start`/`callback`
 * 拿到的是**它自己账号**的合法凭据，签名有效、nonce 没用过、没过期 —— 端上没有第二份可比对的值时，
 * 那台手机就悄悄登在了别人账号上，清单里全是别人的数据，界面上没有任何异常。
 */
describe('端上那枚 nonce（R-P3-W：把 state 口径闭合成"谁发起的"）', () => {
  it('start 不带 nonce → 400，不发 302，错误体 code 落在已定的 INVALID_ROW 那一档', async () => {
    const { s, origin } = await opened()
    const res = await go(s, '/auth/native/start', { origin, accept: 'application/json' })
    expect(res.status, '没有端上编号时这一跳不该放行 —— 放行就等于洞还在').toBe(400)
    expect(res.headers.get('location'), '400 的一跳不许把用户送去认证中心').toBeNull()
    const body = (await res.json()) as { error?: { code?: string; message?: string } }
    expect(body.error?.code, '新造一个 code 等于给客户端添一面它不知道怎么消失的墙（R20 / R24-2）').toBe('INVALID_ROW')
    expect(String(body.error?.message)).toContain('编号')
    await s.close()
  })

  it('start 带超长 / 非法字符 / 清洗后变样的 nonce → 400，且一条 authorize 都不签', async () => {
    const { s, origin } = await opened()
    // 每一格都点名"为什么这一格值得钉"：这六种形状是清洗函数（`core` 的 `clean`）真正会分开处理的四类。
    const bad: Array<[string, string]> = [
      ['x'.repeat(CLIENT_NONCE_MAX + 1), '超过上界的编号会把签名 payload 撑成任意长'],
      ['n'.repeat(4000), '长度本身必须有界：清洗切出来的那一截不许被当成用户提交的值'],
      ['短', '太短的编号撞库成本太低'],
      ['含 空格 与 中文 的编号 1234', '字符集越界：它会原样进 logcat 与工具日志'],
      ['devnonce%20with%20space', '百分号不是 base64url 的字符'],
      ['<script>devnonce</script>', '清洗动过它 = 提交来的形状本来就不干净，一律拒'],
    ]
    for (const [nonce, why] of bad) {
      const res = await go(s, `/auth/native/start?nonce=${encodeURIComponent(nonce)}`, { origin, accept: 'application/json' })
      expect(res.status, `${why}（nonce="${nonce.slice(0, 24)}…" 竟然过了）`).toBe(400)
      expect(res.headers.get('location')).toBeNull()
      expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe('INVALID_ROW')
    }
    await s.close()
  })

  it('start 接受上界那一枚编号：边界是"收"还是"拒"要有个人钉着', async () => {
    const { s, origin } = await opened()
    const edge = 'a'.repeat(CLIENT_NONCE_MAX)
    const res = await go(s, `/auth/native/start?nonce=${edge}`, { origin })
    expect(res.status).toBe(302)
    const state = new URL(res.headers.get('location') ?? '').searchParams.get('state') ?? ''
    expect(state.split('.')[2]).toBe(edge)
    await s.close()
  })

  it('callback 的 fragment 只回显编号：把整段 fragment 拿出来读不出 HMAC 那一段', async () => {
    const { s, origin } = await opened()
    const state = signState(TEST_JWT_SECRET, Date.now(), CLIENT_NONCE)
    const res = await go(s, `/auth/native/callback?sso_code=${encodeURIComponent(mock.codeFor('u_alice'))}&state=${state}`, { origin })
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    const frag = new URLSearchParams(loc.split('#')[1] ?? '')
    expect([...frag.keys()].sort(), '回显哪几枚字段是口径的一部分，不许悄悄多塞').toEqual(['access_token', 'expires_in', 'refresh_token', 'state'])
    expect(frag.get('state')).toBe(CLIENT_NONCE)
    // 除编号本身之外，state 的每一段（过期时刻 / 服务器 nonce / HMAC 签名）都不许出现在深链里：
    // 签名串是一枚能拿去 `/callback` 再换一次凭据的东西，而 fragment 会落进 logcat 与工具日志。
    expect(loc, '完整签名串不许进深链').not.toContain(state)
    for (const seg of state.split('.')) {
      if (seg === CLIENT_NONCE) continue
      expect(loc, `深链里出现了签名字段 ${seg}`).not.toContain(seg)
    }
    await s.close()
  })

  it('有人改了 payload 里的编号却不重签 → bad-signature 挡在验签那一步，400 且不发深链', async () => {
    const { s, origin } = await opened()
    const state = signState(TEST_JWT_SECRET, Date.now(), CLIENT_NONCE)
    const parts = state.split('.')
    const tampered = [parts[0], parts[1], 'attacker-own-nonce-0000', parts[3]].join('.')
    expect(tampered, '夹具自己得真的改动了那一段').not.toBe(state)
    const res = await go(s, `/auth/native/callback?sso_code=${encodeURIComponent(mock.codeFor('u_alice'))}&state=${tampered}`, { origin })
    expect(res.status, '编号那一段是签过的：改它必须验签就挡').toBe(400)
    expect(res.headers.get('location'), '伪造的一跳不许把凭据交给设备').toBeNull()
    await s.close()
  })

  it('带编号的 state 用第二次照样拒：payload 形状改动没把服务器那侧的一次性改弱', async () => {
    const { s, origin } = await opened()
    const state = signState(TEST_JWT_SECRET, Date.now(), CLIENT_NONCE)
    const code = mock.codeFor('u_alice')
    const first = await go(s, `/auth/native/callback?sso_code=${encodeURIComponent(code)}&state=${state}`, { origin })
    expect(first.status).toBe(302)
    const second = await go(s, `/auth/native/callback?sso_code=${encodeURIComponent(code)}&state=${state}`, { origin })
    expect(second.status, 'state 被重放了').toBe(400)
    expect(second.headers.get('location')).toBeNull()
    expect(await second.text()).toContain('已经被用过')
    await s.close()
  })
})

/**
 * `verifyState` 的校验顺序（R-P3-W §3.2：签名 → 过期 → 一次性）。
 * 为什么单独一层测：`verifyState` 是那条链上唯一的验签点，它一旦把顺序写歪
 * （比如"消费掉 nonce"跑在验签之前），端上再稳也拦不住重放。
 *
 * 这里**不比编号**（控制器 2026-10-10 摘掉的正是那一格）：路由手里没有第二份编号 ——
 * 编号是设备交给浏览器那一趟生成的，`/callback` 只带得回签名串，而签名串里那一段自己跟自己比永远相等。
 * 给它加一个可选入参会得到一条生产上永远走不到的分支：设备上的现场红不到它，将来的改动也红不到它。
 * 真正可达的判据是另一条：**编号被签名锁住**，所以改它必然过不了验签；比对本身在端上
 * （`apps/web/src/lib/native-login.ts` 的 `nonceMatches`，那边的用例钉"不等就整条丢弃"）。
 */
describe('verifyState 的三步顺序与「编号被签名锁住」', () => {
  it('三步各红一次：坏签名 / 过期 / 重放；而改动编号本身必然落在坏签名上', () => {
    resetStateLedgerForTests()
    const now = 1_700_000_000_000
    const good = signState(TEST_JWT_SECRET, now, CLIENT_NONCE)
    expect(verifyState(TEST_JWT_SECRET, good, now)).toBe('ok')

    // 签名坏一位：验签必须排在最前，后面几步一次都不许走。
    const wrongSig = `${good}A`
    expect(verifyState(TEST_JWT_SECRET, wrongSig, now)).toBe('bad-signature')
    expect(verifyState(TEST_JWT_SECRET, good, now + 11 * 60_000)).toBe('expired')
    expect(verifyState(TEST_JWT_SECRET, good, now)).toBe('replayed')

    // 编号被签名锁住（R-P3-W §3.2 的真正落点）：第三方**改不动**这一趟是谁发起的。
    // 把 payload 第三段换成别的，必须落在 bad-signature 上，而不是'过了验签但编号不同'。
    resetStateLedgerForTests()
    const [expText, serverNonce] = good.split('.')
    const forged = `${expText}.${serverNonce}.someone-elses-nonce-0000000}`
    expect(verifyState(TEST_JWT_SECRET, `${forged}.${good.split('.')[3]}`, now), '改了编号竟然还过得了验签').toBe('bad-signature')
    expect(verifyState(TEST_JWT_SECRET, forged, now), '缺签名的伪造串必须算 malformed 或 bad-signature，不能是 ok').not.toBe('ok')
  })


  it('路由那一侧的形状（不带任何 expected）：合法 → 重放 → 老三段形状一律 malformed', () => {
    resetStateLedgerForTests()
    const now = 1_700_000_000_000
    const legacy = signState(TEST_JWT_SECRET, now)
    expect(verifyState(TEST_JWT_SECRET, legacy, now)).toBe('ok')
    expect(verifyState(TEST_JWT_SECRET, legacy, now)).toBe('replayed')
    expect(verifyState(TEST_JWT_SECRET, '123.abcdef.abcdef', now), '三段的老形状必须算 malformed').toBe('malformed')
    expect(verifyState(TEST_JWT_SECRET, `${now + 60_000}.s0gV3m1T9pQrAbCdEf.${'x'.repeat(43)}`, now), '旧口径（payload 里没有编号）不许继续被接受').toBe('malformed')
  })

  it('编号超上界的 state 算 malformed：不许把任意长的串回显进设备的 fragment', () => {
    resetStateLedgerForTests()
    const now = 1_700_000_000_000
    const fat = signState(TEST_JWT_SECRET, now, 'a'.repeat(CLIENT_NONCE_MAX + 1))
    expect(verifyState(TEST_JWT_SECRET, fat, now)).toBe('malformed')
  })
})
