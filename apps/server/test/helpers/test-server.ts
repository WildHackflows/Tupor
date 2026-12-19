import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Database } from 'better-sqlite3'
import { openDb } from '../../src/db/connection.js'
import { createApp } from '../../src/app.js'
import { loadConfig, type ServerConfig } from '../../src/config.js'
/** 测试基座的会话签名密钥。**导出它不是为了省一次手打**：深链登录那一族用例要能
 * 自己签一枚合法的 `state`（`auth/native-state.ts`），而凭据在两处各写一份字面量正是本仓
 * 最反对的"第二个真相"。改这一行会同时被 test-server 与那些用例看到。
 */
export const TEST_JWT_SECRET = 'z'.repeat(48)

/**
 * 测试基座（Task 16 起，Task 17 扩）。
 *
 * R26-9 与 H23 要求它多三样旋钮：`cookieSecure`（生产 cookie/HSTS 那条分支此前零覆盖）、
 * `accessTtl`（R26-7 的三处一致只有换了值才测得出来）、`now`（H13 的时钟接缝）。
 * 另加一件本该早就有的事：**cookie jar 按 Path 存、按 Path 发**。
 * 旧基座把 jar 里所有 cookie 无差别发给每个路径，于是"RT 只发往 /api/auth"这句话
 * 在测试里根本没有观测面 —— 计划正文那条用例退化成"另一个响应里没有 Set-Cookie"，
 * 把 `Path` 改成 `/` 照样绿（R26-12）。现在 `cookiesFor(path)` 就是那个观测面。
 */
export interface TestServerOpts {
  ssoBaseUrl: string
  ssoClientId: string
  ssoClientSecret: string
  rateLimit?: { sso: number; general: number }
  /** H23：`config.cookieSecure` 决定 cookie 的 `Secure` 前缀与 HSTS 头，测试要能两边都走一遍。 */
  cookieSecure?: boolean
  /** R26-7：`ACCESS_TTL` 原样透传给 config（`5m` 这类形状）。 */
  accessTtl?: string
  /** H13：注入时钟。缺省不给（服务器自己用 `Date.now`）。 */
  now?: () => number
  /**
   * 反代跳数（`TRUST_PROXY_HOPS`）。**缺省不给 = 走 config 的 1**，而不是在这里再写一个 1 ——
   * 这一格要测的正是"跳数改了之后限流桶落在谁身上"，基座自己复制一份默认值就成了第二个真相。
   */
  trustProxyHops?: number
  /**
   * CORS 白名单（`ALLOWED_ORIGINS`，R-P3-3）。**缺省不给 = 空数组**，也就是"一个 CORS 头都不发"
   * 的那个线上缺省形状 —— 基座在这里写死一份默认 Origin 就等于替被测代码做了决定。
   * 注入走逐键手写映射（与上面几枚同一个口径）：`ALLOWED_ORIGINS` 是逗号分隔串，
   * 所以"数组 → 串"的这一步必须在测试基座里做一次，用例才能写成运维真的会写的那一串。
   */
  allowedOrigins?: string[]
  /**
   * VAPID 三枚键（spec §7.5）。**缺省不给 = 整套 Web Push 不启用**，与线上没配那三枚键的服务器同形。
   * 走的是与上面几枚同一个口径：逐键手写映射进 `loadConfig`，用例传进来的就是运维写进 `.env` 的那一串。
   */
  vapid?: { publicKey: string; privateKey: string; subject: string }
}

/**
 * 把响应头摊平成普通对象。
 * 原本计划正文写的是 `Object.fromEntries(res.headers)` —— 在本仓 tsconfig（`lib` 只有 ES2023+DOM，
 * 没有 DOM.Iterable）下 DOM 的 `Headers` 上没有 `[Symbol.iterator]`，那句直接 TS2769 编译不过。
 * `forEach` 是 lib.dom 就声明的方法，多值头按 fetch 规范以 `, ` 并列，语义与那句等价。
 *
 * 注意它**不适合用来断 `set-cookie`**（多值会被并成一个字符串，R26-6），所以 `fetchJson`
 * 另外原样带回 `setCookies: string[]`。
 */
const flattenHeaders = (h: Headers): Record<string, string> => {
  const out: Record<string, string> = {}
  h.forEach((value, name) => { out[name] = out[name] === undefined ? value : `${out[name]}, ${value}` })
  return out
}

interface JarEntry { value: string; path: string }

/** RFC 6265 §5.1.4 的请求-路径匹配（完整段匹配，不是 `startsWith`）。 */
const pathMatches = (requestPath: string, cookiePath: string): boolean => {
  if (requestPath === cookiePath) return true
  if (!requestPath.startsWith(cookiePath)) return false
  if (cookiePath.endsWith('/')) return true
  return requestPath[cookiePath.length] === '/'
}

export async function startTestServer(opts: TestServerOpts) {
  const dir = mkdtempSync(join(tmpdir(), 'tupor-srv-'))
  const db: Database = openDb(join(dir, 't.sqlite'))
  const config: ServerConfig = loadConfig({
    NODE_ENV: 'test', DATA_DIR: dir, JWT_SECRET: TEST_JWT_SECRET,
    SSO_BASE_URL: opts.ssoBaseUrl, SSO_CLIENT_ID: opts.ssoClientId, SSO_CLIENT_SECRET: opts.ssoClientSecret,
    ...(opts.accessTtl ? { ACCESS_TTL: opts.accessTtl } : {}),
    ...(opts.trustProxyHops === undefined ? {} : { TRUST_PROXY_HOPS: String(opts.trustProxyHops) }),
    // 白名单走**运维真的会写的那一串**（逗号分隔）而不是绕过 config 直接改对象：
    // `originList()` 的 trim/去重/丢通配是 CORS 行为的一部分，从这条注入路上必须一并被跑到。
    // 空数组 = 空串 = 没设（R23 的"空串与没设同值"），于是"缺省不发 CORS 头"这一格测的也是真缺省。
    ...(opts.allowedOrigins === undefined ? {} : { ALLOWED_ORIGINS: opts.allowedOrigins.join(',') }),
    ...(opts.rateLimit ? { RL_SSO: String(opts.rateLimit.sso), RL_GENERAL: String(opts.rateLimit.general) } : {}),
  })
  const appConfig: ServerConfig = {
    ...config,
    ...(opts.rateLimit ? { env: 'production' as const, rateLimit: opts.rateLimit } : {}),
    // R25 之后 `cookieSecure` 归这一层管：它必须能被单独拧开，否则 `security.ts` 的 HSTS
    // 分支永远零覆盖（H23），而不是要连 `env` 一起改成 production 才拿得到。
    ...(opts.cookieSecure === undefined ? {} : { cookieSecure: opts.cookieSecure }),
  }
  const app = createApp({ db, config: appConfig, ...(opts.now ? { now: opts.now } : {}) })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  const jar = new Map<string, JarEntry>()
  const absorb = (res: Response) => {
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [kv = '', ...attrs] = line.split(';')
      const eq = kv.indexOf('=')
      if (eq <= 0) continue
      const name = kv.slice(0, eq)
      const value = kv.slice(eq + 1)
      const pathAttr = attrs.map((a) => a.trim()).find((a) => /^path=/i.test(a))
      if (value === '' || /max-age=0/i.test(line)) { jar.delete(name); continue }
      jar.set(name, { value, path: pathAttr ? pathAttr.split('=')[1]! : '/' })
    }
  }
  /** jar 的全量快照（不按 Path 过滤）：给测试取 token 值用，不代表浏览器实际会发什么。 */
  const jarLine = (): string => [...jar].map(([name, e]) => `${name}=${e.value}`).join('; ')
  /** 浏览器会在这条路径上带哪些 cookie（已按 Path 过滤，值保持服务器下发的编码形态）。 */
  const cookiesFor = (url: string): string => {
    const requestPath = url.split('?')[0] ?? '/'
    const parts: string[] = []
    for (const [name, e] of jar) if (pathMatches(requestPath, e.path)) parts.push(`${name}=${e.value}`)
    return parts.join('; ')
  }
  const raw = (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; cookie?: string } = {}) => {
    const headers: Record<string, string> = { ...(init.headers ?? {}) }
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    const sent = init.cookie ?? cookiesFor(path)
    if (sent) headers.cookie = sent
    // `exactOptionalPropertyTypes` 不允许给可选属性显式赋 `undefined`，所以 `body` 只在真有负载时挂上去，
    // 而不是计划正文那句 `body: init.body === undefined ? undefined : …`（那句在本仓编译不过）。
    const req: RequestInit = { method: init.method ?? 'GET', headers }
    if (init.body !== undefined) req.body = JSON.stringify(init.body)
    return fetch(baseUrl + path, req)
  }
  const fetchJson = async (path: string, init: Parameters<typeof raw>[1] = {}) => {
    const res = await raw(path, init)
    const setCookies = res.headers.getSetCookie?.() ?? []
    absorb(res)
    return { status: res.status, body: await res.json().catch(() => null), headers: flattenHeaders(res.headers), setCookies, cookie: jarLine() }
  }
  /**
   * **会话侧唯一的 `Response` 级取数入口**（Task 21 / R30-9）。为什么单独要有这一层，而不是让每台
   * "设备"自己拼 cookie 头：`createHttpSyncApi` 的 `fetchImpl` 要的是一个 `Response`，而这一层里
   * `raw()` 不吸收 Set-Cookie、`fetchJson()` 吸收但只交回解析后的体。少了"按 Path 发 cookie +
   * 把新 cookie 收回来"这一对，401 续期之后新签发的 AT 永远进不了 jar，整条链会一直 401 ——
   * Task 21 正文那个 `authToken: () => null`（一个凭据都不带）就是同一件事的另一面。
   *
   * `override.cookie` 只替换 cookie 头，其余仍走同一条 jar 与同一次吸收：
   * 用例要的是"手上那枚 AT 服务器已经不认了"这一形态，不是另开一条绕过会话的通路。
   */
  const sessionFetch = async (path: string, init: RequestInit = {}, override: { cookie?: string } = {}): Promise<Response> => {
    const headers = new Headers(init.headers)
    const sent = override.cookie ?? cookiesFor(path)
    if (sent) headers.set('cookie', sent)
    const res = await fetch(baseUrl + path, { ...init, headers })
    absorb(res)
    return res
  }
  const login = async (code: string, platform?: string) => {
    const r = await fetchJson('/api/sso/exchange', { method: 'POST', body: { code, ...(platform ? { platform } : {}) } })
    if (r.status !== 200) throw new Error(`登录失败 ${r.status}：${JSON.stringify(r.body)}`)
    return r
  }
  return {
    // 返回的是**真正交给 app 的那份** config：测试拿它当期望值时，测的才是服务器实际在用的东西。
    baseUrl, db, config: appConfig, fetchJson, raw, login, cookiesFor, sessionFetch,
    get cookie() { return jarLine() },
    close: async () => { await new Promise<void>((r) => server.close(() => r())); db.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

export type TestServer = Awaited<ReturnType<typeof startTestServer>>
