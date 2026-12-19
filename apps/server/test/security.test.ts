import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { MIGRATIONS } from '../src/db/connection.js'
import { startMockAuthCenter } from './helpers/mock-auth-center.js'
import { startTestServer, type TestServer } from './helpers/test-server.js'

let mock: Awaited<ReturnType<typeof startMockAuthCenter>>
let srv: TestServer
beforeEach(async () => {
  mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
  srv = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret' })
})
afterEach(async () => {
  // 两个都必须关，且一个抛错不许带走另一个（审查 I5）：用例失败时 `await srv.close(); await mock.close()`
  // 这种顺序写法会跳过第二个，于是一次红就永久泄漏一个 HTTP 服务与一个临时库目录
  //（跑完 `%TEMP%` 里留下的 `tupor-srv-*` 就是上一轮失败漏的）。
  const errs = (await Promise.allSettled([srv?.close(), mock?.close()])).filter((r) => r.status === 'rejected')
  if (errs.length) throw errs[0]?.reason
})

describe('安全清单（spec §13）', () => {
  it('health 不需要登录，且不泄漏任何用户信息', async () => {
    const r = await srv.fetchJson('/api/health', { cookie: '' })
    expect(r.status).toBe(200)
    // 原来这里写死 `user_version: 1`：它顺带观测的是"迁移文件只有一条"。Task 17 按 R26-10 加第二条
    // 迁移（sessions.rotated_to）时它必红，而它真正要钉的是"探针把已应用的版本号报出来"。
    // "版本号 == 迁移条数"这件事由 `schema.test.ts` 守住，这里复用同一个来源而不是再抄一个数字。
    expect(r.body).toEqual({ ok: true, db: 'up', user_version: MIGRATIONS.length })
    expect(JSON.stringify(r.body)).not.toContain('alice')
  })
  it('CSP 严格：default-src self，无 unsafe-inline / unsafe-eval', async () => {
    const res = await srv.raw('/api/health', { cookie: '' })
    const csp = res.headers.get('content-security-policy')!
    expect(csp).toContain("default-src 'self'")
    expect(csp).not.toMatch(/unsafe-(inline|eval)/)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('referrer-policy')).toBe('same-origin')
    expect(res.headers.get('x-frame-options')).toBe('DENY')
  })
  it('不带 x-powered-by', async () => {
    expect((await srv.raw('/api/health', { cookie: '' })).headers.get('x-powered-by')).toBeNull()
  })
  it('未知接口 404，错误体统一 {error:{code,message}} 且中文', async () => {
    const r = await srv.fetchJson('/api/nope', { cookie: '' })
    expect(r.status).toBe(404)
    // R24-2：这条断言不许改成"code 随便给一个非空"。客户端认 INVALID_ROW，
    // 404 送它 = 引擎置 `blocked:'invalid'` 永久墙 + 每行记一条 sync_log，而 URL 配错跟用户数据无关。
    expect(r.body.error.code, '路由不存在的真实原因是 baseUrl/部署配错，按 R20 归 SERVER').toBe('SERVER')
    expect(r.body.error.message).toBe('接口不存在')
  })
  it('SSO 限流不许外溢到数据面与探针（R24-1）', async () => {
    // 原正文把 sso 限流器挂在全局，这条会直接红：生产缺省 sso=6 / 5 分钟，
    // 而引擎的兜底轮每 60 秒就发一次 pull —— 第一个用户就把全站打到 429，
    // 部署探针 GET /api/health 同窗被拒、容器被判死重启。
    const limited = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', rateLimit: { sso: 2, general: 1000 } })
    const codes: number[] = []
    for (let i = 0; i < 10; i++) codes.push((await limited.fetchJson('/api/health', { cookie: '' })).status)
    expect(codes, '健康检查被登录防爆破的窗口误伤').toEqual(codes.map(() => 200))
    // R28-8 → Task 19 后半段：这里原来断 `toEqual(sync.map(() => 404))`（拿"路由还不存在"当观测面），
    // 又一度退化成"匿名连打十发只看非 429"—— 那种写法连 401 都算通过，端点被摘掉也不会红。
    // pull 已经挂上，所以现在带着会话真打：sso 阈值只有 2，十发真数据面请求若吃了那一桶就会 429，
    // 而它们必须全部 200 并回得到 PullResponse 的字段（"数据面归 general 计量"这件事至此才有判据）。
    await limited.login(mock.codeFor('u_alice'))
    const sync: number[] = []
    const bodies: number[] = []
    for (let i = 0; i < 10; i++) {
      const r = await limited.fetchJson('/api/sync/pull?since=0')
      sync.push(r.status)
      bodies.push(Array.isArray(r.body.rows) ? r.body.rows.length : -1)
    }
    expect(sync.every((s) => s !== 429), `数据面只受 general 计量，不该吃 sso 阈值（实际状态码：${sync.join(',')}）`).toBe(true)
    expect(sync, 'pull 挂上之后这十发必须是真被服务的请求，不是 401/404').toEqual(sync.map(() => 200))
    expect(bodies.every((n) => n >= 0), '每一发都要拿得出 PullResponse 的 rows').toBe(true)
    await limited.close()
  })
  it('超阈值请求 /api/sso/exchange 返回 429（显式开启限流才测得到）', async () => {
    const limited = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', rateLimit: { sso: 3, general: 1000 } })
    const out: number[] = []
    for (let i = 0; i < 5; i++) out.push((await limited.fetchJson('/api/sso/exchange', { method: 'POST', body: { code: 'x' }, cookie: '' })).status)
    expect(out.filter((s) => s === 429).length).toBeGreaterThan(0)
    expect(out.slice(0, 3).every((s) => s !== 429)).toBe(true)
    await limited.close()
  })
  it('请求体过大不产生 500', async () => {
    const res = await srv.raw('/api/sso/exchange', { method: 'POST', body: { code: 'x'.repeat(4_000_000) }, cookie: '' })
    expect([400, 413]).toContain(res.status)
  })

  /**
   * 计划正文 Step 4 写的是"PASS（8 用例）"，但它给的片段只有 7 条 `it` —— 这是计划文本自身的算术错。
   * 这里补的第 8 条不是凑数：它钉的是**限流命中时用户看到的那一句**。`express-rate-limit` 的缺省
   * `message` 是英文 "Too many requests, please try again later."，一旦有人把 `message` 选项删掉或改写，
   * 界面就会出现一句英文（违反 Global Constraints"用户可见字符串一律中文"），而 7 条片段用例全不会红
   * —— 它们只断言状态码。同时这条还钉住"安全响应头早于限流挂载"（`securityMiddlewares` 若被挪到
   * 限流器之后，429 响应就没有 CSP 了）。
   */
  it('限流命中的 429 也给统一中文错误体，且安全响应头不丢', async () => {
    const limited = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', rateLimit: { sso: 1, general: 1000 } })
    const first = await limited.fetchJson('/api/sso/exchange', { method: 'POST', body: { code: 'x' }, cookie: '' })
    // R26-1：这里原本断 `first.status === 404`，那是拿"端点还不存在"当观测面 —— Task 17 把路由挂上去
    // 之后它变成 400，本用例红的原因与限流毫无关系。这条用例只说限流这一件事：阈值 1 时第一次不许被判超限。
    expect(first.status, '阈值为 1 时第一次请求不该被判超限').not.toBe(429)
    const second = await limited.raw('/api/sso/exchange', { method: 'POST', body: { code: 'x' }, cookie: '' })
    expect(second.status).toBe(429)
    expect(await second.json(), '错误体必须是 {error:{code,message}} 且 message 中文')
      .toEqual({ error: { code: 'SERVER', message: '登录尝试过于频繁，请稍后再试' } })
    expect(second.headers.get('content-security-policy'), '429 也不能漏掉 CSP').toContain("default-src 'self'")
    await limited.close()
  })

  /** 审查 I-2：`authLimiters` 的桶里有 `['/api/sso','/api/auth/refresh']` 两个前缀，但当时的全仓测试
   *  只打过 `/api/sso/*`。摘掉 refresh 那一段，所有用例全绿 —— 而 refresh（换凭据的入口）会从此
   *  不限流，线上表现是"刷 token 接口可以被无限暴力尝试"，正好是 spec §13 要防的那一类。
   *  R28-4 分桶后本条钉的是：**refresh 必须还在防爆破桶里**，覆盖面不许因挪桶变窄。 */
  it('认证限流必须覆盖 /api/auth/refresh（滚动续期也吃防爆破窗口，R28-4 后仍在桶内）', async () => {
    const limited = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', rateLimit: { sso: 2, general: 1000 } })
    const out: number[] = []
    for (let i = 0; i < 5; i++) out.push((await limited.fetchJson('/api/auth/refresh', { method: 'POST', body: {}, cookie: '' })).status)
    expect(out.filter((s) => s === 429).length, `端点存不存在都不该影响限流计量（实际状态码：${out.join(',')}）`).toBeGreaterThan(0)
    // R26-1：原本这里断 `toEqual([404, 404])` —— 又把"端点不存在"当观测面，Task 17 挂上 /api/auth/refresh
    // 之后必然红。改成只说"阈值 2 的前两次不许被拒"，与路由存不存在无关。
    // （R26 给的写法 `expect(out.slice(0,2)).toEqual([out[0], out[1]])` 是恒真式，按 R26-12 的纪律丢掉。）
    expect(out[0], `第 1 次不许被拒（实际：${String(out[0])}）`).not.toBe(429)
    expect(out[1], `第 2 次不许被拒（实际：${String(out[1])}）`).not.toBe(429)
    await limited.close()
  })

  /** 审查 I-1：`apiLimiters`（general）此前**从未被验证过真的限流** —— 所有用例要么 general=1000，
   *  要么只数 sso 阈值。摘掉整句 `app.use('/api', apiLimiters(deps))` 当时全绿，
   *  等于 spec §13 里"数据面防误用"那一层只有注释在守。
   *  同一条用例把 R24-1 的另一半也钉住：探针**必须**继续留在 general 之外（审查 I3），
   *  否则 Docker HEALTHCHECK 每 30s 一次会和用户流量抢同一个 120/5min 预算，
   *  把"负载高 → 探针被 429 → 容器被判死 → 重启 → 流量再冲一次"变成自放大故障。 */
  it('数据面受 general 计量，但探针不占这个预算', async () => {
    const limited = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', rateLimit: { sso: 1000, general: 1 } })
    const probe: number[] = []
    for (let i = 0; i < 3; i++) probe.push((await limited.fetchJson('/api/health', { cookie: '' })).status)
    expect(probe, 'health 不许被 general 限流计量（部署探针与用户流量必须不同桶）').toEqual([200, 200, 200])
    const codes: number[] = []
    for (let i = 0; i < 3; i++) codes.push((await limited.fetchJson('/api/sync/pull?since=0', { cookie: '' })).status)
    expect(codes.filter((s) => s === 429).length, `general 限流器如果整个被删掉，这里就不会出现 429（实际：${codes.join(',')}）`).toBeGreaterThan(0)
    const body = await (await limited.raw('/api/me', { cookie: '' })).json()
    expect(typeof body.error?.message === 'string' && /[一-龥]/.test(body.error.message), 'general 那句也必须是中文').toBe(true)
    await limited.close()
  })
})
