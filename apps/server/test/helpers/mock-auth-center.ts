import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'

export interface MockAuthOpts {
  clientId?: string
  clientSecret?: string
  /** 前 N 次 `/api/token` 直接 503：Task 17 用它验 Tupor 侧对认证中心短暂不可用的处理。 */
  failTokenTimes?: number
  /**
   * 把**每一个**响应推迟 N 毫秒再发（R28-5 的能力扩展）：`sso-client.ts` 在 8 秒 abort，
   * Task 17 用它造"认证中心超时"分支。缺省 0 = 立即响应，与既有 9 条用例的语义逐字节一致；
   * 延迟只挪"什么时候答"，不改变"答什么"（含 503 不消费授权码的顺序）。
   */
  delayMs?: number
  /**
   * **默认关**：开着才认 `POST /api/mock/new-code?user=<key>` 这一条现场发码的路。
   *
   * 为什么要有这条，以及为什么默认关着（e2e 的码为什么不能是"预先发好一批、交出去"）：
   * Playwright 在一条用例**失败**之后会换一个新的 worker 进程跑下一条（实测 pid 49540 → 31112、
   * `TEST_WORKER_INDEX` 0 → 1）。批量的码表是 globalSetup 写进 `process.env` 的，新进程读到的还是同一份数组，
   * 于是它从**数组末尾**领到的正是上一个进程已经兑换掉的那一枚 —— 服务器答 400「授权码无效或已过期」，
   * 一条红变成十几条红。那种"护栏"（同一枚码只许发出去一次）记在进程内存里，跨进程同样看不见。
   * 现场发码把这层可能性从源头拿掉：**码由认证中心在要用它的那一刻发**，任何进程都领不到别人用过的。
   *
   * 关着时这条路径与"未知路径"同罪（404），`test/mock-auth-center.test.ts` 钉的就是那个形状；
   * 开着也不改变凭据语义：发出来的码仍然一次性、仍要先过 `client_secret` 那一关。
   */
  mintEndpoint?: boolean
  /**
   * **默认关**：开着才端出 `/authorize` 那一页真 HTML（`npm run demo` 用它）。
   *
   * 关着时它走"未知路径"那条 404 —— 既有 9 条用例与 e2e 的语义一字不改
   * （e2e 的同意页由 Playwright 的 `context.route` 伪造，不走这里）。
   * 开着的意义：浏览器里没有路由拦截，demo 点「登录」跳过来必须看到一页能点的真页面，
   * 否则现场是 `chrome-error://chromewebdata`。
   */
  authorizePage?: boolean
  /**
   * 固定监听端口（缺省 0 = 向系统要一枚空闲的）。
   *
   * **只给 `npm run demo` 用**：前端跳认证中心的地址是**构建期**烤进 `apps/web/dist` 的
   * （`VITE_SSO_BASE`），所以 demo 的 mock 必须占一枚**事先知道**的端口，
   * 否则构建出来的 dist 里写死的是 `http://localhost:4000`，而 mock 在另一个随机端口上 ——
   * 浏览器当场 `ERR_CONNECTION_REFUSED`（实测）。
   * 测试与 e2e 一律不传它：随机端口 + `SSO_BASE_URL` 运行时注入才是它们要的形状。
   */
  port?: number
}

const USERS: Record<string, { id: string; username: string; email: string | null; role: string; disabled?: boolean }> = {
  u_alice: { id: '101', username: 'alice', email: 'alice@example.com', role: 'user' },
  u_root: { id: '1', username: 'root', email: 'root@example.com', role: 'superadmin' },
  u_banned: { id: '999', username: 'banned', email: null, role: 'user', disabled: true },
}

/** 本文件复刻的是 spec §4 **记录**的 WildAccount 行为（先验应用凭据、再验授权码、码一次性、无 refresh token）。
 *  上游那份 `workspace2/server/index.js` 不在本仓库内，行号无法在这里核验；
 *  所以下面每一条顺序都在 `test/mock-auth-center.test.ts` 里钉成断言 —— 保真度出问题时会先红在这儿，
 *  而不是等 Task 17 的登录用例间接暴露。 */
export function startMockAuthCenter(opts: MockAuthOpts = {}) {
  const clientId = opts.clientId ?? 'tupor-dev'
  const clientSecret = opts.clientSecret ?? 'test-secret'
  const delayMs = opts.delayMs ?? 0
  const codes = new Map<string, string>()
  /** 发一枚一次性码。in-process 的测试直接用这个，e2e 走下面那条 `mintEndpoint` 开着的路由。 */
  const mintCode = (k: string): string => {
    const code = `code-${randomUUID()}`
    codes.set(code, k)
    return code
  }
  const mint = opts.mintEndpoint === true
  const authorize = opts.authorizePage === true
  let calls = 0
  let failures = opts.failTokenTimes ?? 0
  /** 还没到点的延迟响应：close 时统一 clearTimeout，不让一个定时器把进程按在事件循环上、
   *  也不让响应落在已销毁的 socket 上（客户端 8 秒 abort 之后再写就是 ERR_STREAM_WRITE_AFTER_END）。 */
  const pending = new Set<ReturnType<typeof setTimeout>>()

  const json = (res: import('node:http').ServerResponse, status: number, body: unknown): void => {
    if (res.destroyed || res.writableEnded) return
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  /**
   * 可选的 `/authorize` HTML 页（2026-12-16，为 `npm run demo` 加）。
   *
   * **默认关**，与 `mintEndpoint` 同一条纪律：关着时这一条路径与"未知路径"同罪（404），
   * 所以既有 9 条用例与 e2e 的语义一个字都没变（e2e 那一侧的同意页是 Playwright 的
   * `context.route` 端出来的，不走这里）。
   *
   * 为什么 demo 需要它：真实上游有一页"同意并继续"，而 e2e 是用路由拦截伪造的 ——
   * 浏览器里没有 Playwright 那层拦截，所以 demo 点「登录」跳过来只会看到 404，
   * 现场是 `chrome-error://chromewebdata`。这一页就是补那一格：**它是真 HTML、真按钮、真导航**，
   * 与 e2e 伪造的那一页同一形状（hidden 字段带 `sso_code` 与 `state`，GET 表单提交）。
   */
  const serveAuthorize = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): void => {
    const url = new URL(req.url ?? '', 'http://mock.local')
    const redirect = url.searchParams.get('redirect_uri')
    if (redirect === null) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('缺少 redirect_uri')
      return
    }
    const key = url.searchParams.get('user') ?? 'u_alice'
    if (!Object.keys(USERS).includes(key)) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`未注册的测试用户：${key}`)
      return
    }
    const code = mintCode(key)
    const target = new URL(redirect)
    const state = url.searchParams.get('state')
    const clientId = url.searchParams.get('client_id') ?? '未知'
    // `no-store` 与 e2e 那一页同一条理由：正文里烤着一次性授权码，缓存住它 = 下次提交同一枚码。
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>WildAccount 授权（mock）</title>
<style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;max-width:520px;margin:12vh auto;padding:0 24px;color:#26221d;background:#f5f2ec}
h1{font-size:20px}code{background:#f1ece3;padding:1px 6px;border-radius:4px}
button{margin-top:20px;padding:10px 20px;font-size:15px;border:0;border-radius:10px;background:#b0512f;color:#fff;cursor:pointer}
.note{color:#8a8177;font-size:13px}</style></head>
<body><h1>授权 Tupor 访问你的账号</h1>
<p>应用：<code>${clientId}</code>　身份：<code>${key}</code></p>
<p class="note">这是本地 demo 的 mock 认证中心，不校验密码 —— 点一下就等于同意。</p>
<form method="get" action="${target.origin}${target.pathname}">
<input type="hidden" name="sso_code" value="${code}">${state === null ? '' : `<input type="hidden" name="state" value="${state}">`}
<button type="submit">同意并继续</button></form></body></html>`)
  }

  /** 返回一个错误码而不是抛错：这个服务与测试跑在同一个进程里，一句未捕获异常会带走整个 vitest worker。 */
  const respond = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, raw: string): void => {
    // demo 那一页排在所有判定之前：它是 GET、不是兑换，一次都不该进 `calls()` 的账。
    if (authorize && req.method === 'GET' && (req.url ?? '').startsWith('/authorize')) {
      serveAuthorize(req, res)
      return
    }
    // 现场发码排在 `/api/token` 那一条判定**之前**：它不是兑换，一次都不该进 `calls()` 的账
    // （`test/mock-auth-center.test.ts` 断的是"未知路径与 GET 一律 404，且不计进 calls()"）。
    if (mint && req.method === 'POST' && (req.url ?? '').startsWith('/api/mock/new-code')) {
      const key = new URL(req.url ?? '', 'http://mock.local').searchParams.get('user') ?? ''
      if (!Object.keys(USERS).includes(key)) {
        json(res, 400, { error: `未注册的测试用户：${key}` })
        return
      }
      json(res, 200, { code: mintCode(key) })
      return
    }
    if (req.url !== '/api/token' || req.method !== 'POST') {
      json(res, 404, { error: 'not found' })
      return
    }
    calls++
    // 503 注入排在取码之前：短暂不可用**不消费**授权码，Task 17 才能力证"重试能成"。
    if (failures-- > 0) {
      json(res, 503, { error: '认证中心暂时不可用' })
      return
    }
    let body: Record<string, unknown>
    try {
      const parsed = JSON.parse(raw || '{}') as unknown
      // 能 parse 不等于能用：`null`/`"字符串"`/`[1,2,3]` 都能过 JSON.parse，
      // 而下面第一句就读 `body.client_id` —— 形态校验缺这一道时 `null` 负载会变成 500（新写的用例当场抓到）。
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        json(res, 400, { error: '请求体必须是 JSON 对象' })
        return
      }
      body = parsed as Record<string, unknown>
    } catch {
      json(res, 400, { error: '请求体不是合法的 JSON' })
      return
    }
    if (body.client_id !== clientId || body.client_secret !== clientSecret) {
      // 顺序就是安全性：没有 client_secret 的人拿不到兑换结果，所以这一步**不作废**码。
      json(res, 401, { error: '应用凭据校验失败' })
      return
    }
    // 从这里开始，无论最终是 200/403/400，码都已经被消费 —— 一次性兑换的语义由这一行兜住。
    const code = String(body.code ?? '')
    const userKey = codes.get(code)
    codes.delete(code)
    if (!userKey) {
      json(res, 400, { error: '授权码无效或已过期' })
      return
    }
    const user = USERS[userKey]
    if (!user) {
      json(res, 400, { error: `未注册的测试用户：${String(userKey)}` })
      return
    }
    if (user.disabled) {
      json(res, 403, { error: '账号已被禁用，请联系管理员' })
      return
    }
    json(res, 200, {
      access_token: 'opaque.mock.token', token_type: 'Bearer',
      user: { ...user, mfaEnabled: false, createdAt: 1, avatar: null },
    })
  }

  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const run = (): void => {
        try {
          respond(req, res, raw)
        } catch (e) {
          // 兜底：本文件里任何一条分支漏了校验，代价也只能是一个 500 响应，不能是宿主进程死亡。
          if (!res.headersSent) json(res, 500, { error: 'mock 认证中心内部错误' })
          else res.destroy()
          console.error('mock 认证中心处理失败', e)
        }
      }
      if (delayMs <= 0) { run(); return }
      const timer = setTimeout(() => { pending.delete(timer); run() }, delayMs)
      pending.add(timer)
    })
  })

  return new Promise<{ url: string; codeFor: (k: string) => string; calls: () => number; close: () => Promise<void> }>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port ?? 0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      resolve({
        url: `http://127.0.0.1:${port}`,
        codeFor: (k) => { const code = `code-${randomUUID()}`; codes.set(code, k); return code },
        calls: () => calls,
        close: () => new Promise<void>((r) => {
          for (const t of pending) clearTimeout(t)
          pending.clear()
          server.closeAllConnections(); server.close(() => r())
        }),
      })
    })
  })
}

export const MOCK_USERS = USERS
