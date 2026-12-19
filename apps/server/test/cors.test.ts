import { describe, it, expect, afterEach } from 'vitest'
import { startMockAuthCenter } from './helpers/mock-auth-center.js'
import { startTestServer, type TestServer } from './helpers/test-server.js'

/**
 * CORS（R-P3-3 / spec §5 / §12）—— 为**将来那个跨源的 apk** 开的精确白名单。
 *
 * 每一格点名的不变量与受害者：
 *
 * 1. 「命中才发头、发的是那一串精确 Origin」—— 不变量：白名单是唯一真相。
 *    受害者：改成回 `*` 之后，任何网页带 Bearer 打 API 都能读到响应（同源部署今天根本不该有跨源面）。
 * 2. 「缺省空 = 一个头都不发」—— 不变量：没配 `ALLOWED_ORIGINS` 的部署与加这层之前逐字一致。
 *    受害者：缺省发头等于默认开放跨源，而运维从没打算开放。
 * 3. 「不做前缀匹配」—— 不变量：`startsWith` 那种"看着一样"的实现把白名单扩成攻击面。
 *    受害者：`https://localhost.evil.test` 会被 `https://localhost` 放行。
 * 4. 「预检不进 apiLimiters」—— 不变量：`OPTIONS` 是浏览器自发的额外一跳，不吃用户流量预算。
 *    受害者：预检落进 120 次/5 分钟那一档，等于把真实可用容量砍一半，而且现场只看到"同步偶尔 429"。
 *    （这一格是挂载顺序的判据。"404 也带 CORS 头"抓不到错位 —— 两种顺序下同绿，见 brief 修-7。）
 * 5. 「CSP 的 connect-src 与 CORS 是两件事」—— 不变量：那条头随 **API 响应**发出，
 *    它约束的是"渲染这个响应的文档"，不约束发 fetch 的那个文档（apk 的文档 CSP 由本地 `index.html` 自带）。
 *    受害者：下一个人以为跨源失败是 CSP 造成的，于是去把 `connect-src 'self'` 放宽 ——
 *    那既不会让 apk 的推送成功，又把 Web 端的 XSS 外传面打开了。这条用例唯一的作用就是拦住那次改动。
 * 6. 「白名单非空时 `Vary: Origin` 连未命中也发」—— 不变量：共享缓存不许把 A 的响应发给 B。
 *    受害者：CDN 缓存把带 ACAO 的那一份回给另一个 Origin，那个 Origin 白白拿到别人的数据。
 */

let mock: Awaited<ReturnType<typeof startMockAuthCenter>>
let srv: TestServer
afterEach(async () => {
  const errs = (await Promise.allSettled([srv?.close(), mock?.close()])).filter((r) => r.status === 'rejected')
  if (errs.length) throw errs[0]?.reason
})

const APK = 'https://localhost'

async function up(over: { allowedOrigins?: string[]; rateLimit?: { sso: number; general: number } } = {}): Promise<TestServer> {
  mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
  return startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', ...over })
}

describe('CORS（apk 的文档 Origin 对线上 API 是跨源的）', () => {
  it('白名单命中：发的是那一串精确 Origin，并带上 Vary: Origin 与允许的头', async () => {
    srv = await up({ allowedOrigins: [APK] })
    const r = await srv.raw('/api/health', { headers: { origin: APK } })
    expect(r.status).toBe(200)
    expect(r.headers.get('access-control-allow-origin'), '必须回精确 Origin 而不是 *').toBe(APK)
    expect(r.headers.get('vary'), '不发 Vary 会让共享缓存把这一份给别的 Origin').toContain('Origin')
    // 真请求这一发**不该**出现 `Access-Control-Allow-Headers`：那是预检专用头，在真响应上带着它
    // 只会让人以为"这里可以随便加请求头"。允许的头在下面的预检用例里钉。
    expect(r.headers.get('access-control-allow-headers'), 'allow-headers 只属于预检响应').toBeNull()
  })

  it('白名单为空 → 一个 CORS 头都不发（同源部署的行为一字不改）', async () => {
    srv = await up({})
    const r = await srv.raw('/api/health', { headers: { origin: 'https://evil.test' } })
    expect(r.headers.get('access-control-allow-origin'), '缺省就发头 = 任何网页都能带 Bearer 打我们').toBeNull()
    expect(r.headers.get('access-control-allow-headers')).toBeNull()
    expect(r.headers.get('vary'), '白名单为空时这一层是纯 no-op，连 Vary 都不该发').toBeNull()
  })

  it('配了 `*` 等于没配：通配被 config 丢掉之后白名单为空，谁都不命中', async () => {
    // 这一格盯的是 `config.ts` 的 `originList()` 与 cors 这一层的**接缝**：运维真会写 `*`，
    // 如果哪天有人让 `*` 进到数组里，这里就是第一个红的地方。
    srv = await up({ allowedOrigins: ['*'] })
    const r = await srv.raw('/api/health', { headers: { origin: 'https://evil.test' } })
    expect(r.headers.get('access-control-allow-origin'), '通配不进白名单，所以谁都不该命中').toBeNull()
  })

  it('不做前缀匹配：https://localhost.evil.test 不被 https://localhost 放行', async () => {
    srv = await up({ allowedOrigins: [APK] })
    for (const near of ['https://localhost.evil.test', 'https://localhost:444', 'http://localhost', 'https://LOCALHOST']) {
      const r = await srv.raw('/api/health', { headers: { origin: near } })
      expect(r.headers.get('access-control-allow-origin'), `${near} 不是白名单里那一串`).toBeNull()
    }
  })

  it('OPTIONS 预检：命中回 204 + 方法/头/时长，不命中回 405 而不是放行', async () => {
    srv = await up({ allowedOrigins: [APK] })
    const hit = await srv.raw('/api/sync/pull', {
      method: 'OPTIONS',
      headers: { origin: APK, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization,content-type' },
    })
    expect(hit.status, '预检不是业务请求，结在 CORS 这一层就够了').toBe(204)
    expect(hit.headers.get('access-control-allow-origin')).toBe(APK)
    expect(hit.headers.get('access-control-allow-methods')).toContain('POST')
    expect(hit.headers.get('access-control-allow-methods')).toContain('PATCH')
    expect(hit.headers.get('access-control-allow-headers')).toBe('Authorization, Content-Type')
    expect(Number(hit.headers.get('access-control-max-age'))).toBeGreaterThan(0)

    const miss = await srv.raw('/api/sync/pull', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.test', 'access-control-request-method': 'GET' },
    })
    expect(miss.status, '不在白名单的预检必须显眼地拒掉，不能 200 之后让真请求撞一条含义模糊的错误').toBe(405)
    expect(miss.headers.get('access-control-allow-origin')).toBeNull()
    const body = await miss.json()
    expect(JSON.stringify(body), '拒绝原因给人看的那句必须是中文').toContain('白名单')
  })

  it('OPTIONS 预检不进 apiLimiters：它不吃用户流量的预算（挂载顺序的判据）', async () => {
    // 生产形状 + general 只有 2 次：如果预检走到了 `app.use('/api', apiLimiters(deps))`，
    // 下面第 3 发预检就会是 429；CORS 挂在限流之前才会五发全 204。
    srv = await up({ allowedOrigins: [APK], rateLimit: { sso: 1000, general: 2 } })
    for (let i = 0; i < 5; i++) {
      const pre = await srv.raw('/api/me', {
        method: 'OPTIONS',
        headers: { origin: APK, 'access-control-request-method': 'PATCH', 'access-control-request-headers': 'content-type' },
      })
      expect(pre.status, `第 ${String(i + 1)} 发预检不该被 general 桶计数`).toBe(204)
    }
    // 阳性对照：general=2 真的生效 —— 否则上面那一串 204 只是"限流整个没挂上"。
    const gets = []
    for (let i = 0; i < 3; i++) gets.push((await srv.raw('/api/me')).status)
    expect(gets, `真请求必须被 general 桶挡住（否则预检那五发的 204 什么都没证明）`).toEqual([401, 401, 429])
  })

  it('CSP 的 connect-src 与 CORS 是两件事：这条头存在 ≠ 跨源请求被拒（别去改 CSP）', async () => {
    srv = await up({ allowedOrigins: [APK] })
    const r = await srv.raw('/api/health', { headers: { origin: APK } })
    const csp = r.headers.get('content-security-policy')!
    expect(csp, "本期一字不动的那一条").toContain("connect-src 'self'")
    expect(r.headers.get('access-control-allow-origin'), '同一份响应里 CSP 与 ACAO 并存，两者互不否决').toBe(APK)
    // 反向也钉一次：不许有人为了"让 apk 通"去放宽 connect-src。
    expect(csp).not.toMatch(/connect-src[^;]*\*/)
    expect(csp).not.toMatch(/connect-src[^;]*https:/)
  })

  it('白名单非空时 Vary: Origin 连未命中也发（缓存正确性，不是礼貌）', async () => {
    srv = await up({ allowedOrigins: [APK] })
    const r = await srv.raw('/api/health', { headers: { origin: 'https://evil.test' } })
    expect(r.headers.get('access-control-allow-origin')).toBeNull()
    expect(r.headers.get('vary'), '未命中也要 Vary，否则缓存会把命中那份的响应原样给 evil.test').toContain('Origin')
  })

  it('没有 Origin 头的请求（同源导航 / curl）：不发 ACAO，也不报错', async () => {
    srv = await up({ allowedOrigins: [APK] })
    const r = await srv.raw('/api/health')
    expect(r.status).toBe(200)
    expect(r.headers.get('access-control-allow-origin'), '没有 Origin 头就没有可以回发的值').toBeNull()
  })

  it('404 与 413 这些错误响应也带 CORS 头（apk 才看得见真原因而不是"同步失败"）', async () => {
    srv = await up({ allowedOrigins: [APK] })
    const gone = await srv.raw('/api/does-not-exist', { headers: { origin: APK } })
    expect(gone.status).toBe(404)
    expect(gone.headers.get('access-control-allow-origin'), '错误响应没 ACAO 时前端只会显示一条网络错误').toBe(APK)

    // 413 走的是 express 的错误处理层（`entity.too.large`），比 404 更远一层。
    // 体积挑 3MB：`/api/sync/push` 那一档是 8MB（`routes/sync.ts` 的 `PUSH_BODY_LIMIT`），
    // 所以这一发要打在没有单独放大过的路径上才会真的撞 2MB 那道门。
    const big = await srv.raw('/api/me', {
      method: 'PATCH',
      headers: { origin: APK },
      body: { timezone: 'x'.repeat(3_000_000) },
    })
    expect(big.status, '前置条件：这一发必须真的被体积闸门挡住').toBe(413)
    expect(big.headers.get('access-control-allow-origin'), '解析层的错误也必须带 CORS 头').toBe(APK)
  })
})
