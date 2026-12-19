import type { Tokens } from './token-vault.js'

/**
 * 主进程的 API 反代（计划 Task 6，spec R-P2-2）。
 *
 * 它是"一份 dist 两端用"这条决定的承重墙：渲染进程发的还是**同源相对路径**
 * （`apps/web/src/lib/api.ts:48-52` 那句 `credentials: 'same-origin'` 一字未改），
 * 到这里才变成带 `Authorization` 的跨进程请求。于是：
 * - 服务器不需要为桌面开 CORS（桌面不是跨源，`app://tupor` 就是它自己的 origin）；
 * - CSP 不需要改（`connect-src 'self'` 里的 `'self'` 就是 `app://tupor`）；
 * - 令牌永远进不了渲染进程（spec R-P2-3），注入脚本能读到的最多是一枚用不了的相对路径。
 *
 * 两条最容易写错的：
 * ① **真离线要抛错，不能返回 status 0** —— `new Response(body, { status: 0 })` 根本构造不出来（RangeError），
 *    而 `packages/core/src/api/client.ts` 的不变量①认的是「fetch 本身失败 → status 0」那一支。
 *    让 Chromium 把这次请求弄成 rejection，客户端才会说"离线，N 条待同步"而不是"服务器繁忙"。
 * ② **401 只续一次**（`apps/web/src/lib/api.ts:23` 那句 R33-6 的桌面版）：
 *    第二次仍 401 就原样透出，让引擎把 `needsRelogin` 置起来。
 */

export interface ProxyRequest {
  method: string
  /** `app://tupor/api/...` 那个完整 URL。 */
  url: string
  headers: { get(name: string): string | null }
  /** GET/HEAD 为 null。 */
  body: string | null
}

export interface ProxyDeps {
  /** 服务器 origin，不带尾斜杠（`https://tupor.wildcreator.top`）。 */
  apiBase: string
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>
  vault: {
    accessToken: () => string | null
    refreshToken: () => string | null
    save: (tokens: Tokens) => boolean
    clear: () => void
  }
  log: (line: string) => void
  /** 转发的上界。缺省 20s：同步引擎自己有退避，这里只负责"别把窗口吊死"。 */
  timeoutMs?: number
  clock: () => number
}

/** 转发出去的头由本函数独占：只带 content-type 与 authorization，其余（cookie、origin、referer…）一律不收。 */
const outboundHeaders = (req: ProxyRequest, access: string | null): Record<string, string> => {
  const headers: Record<string, string> = {}
  const contentType = req.headers.get('content-type')
  if (contentType !== null) headers['content-type'] = contentType
  if (access !== null && access !== '') headers.authorization = `Bearer ${access}`
  return headers
}

const jsonError = (message: string): Response =>
  new Response(JSON.stringify({ error: { code: 'SERVER', message } }), { status: 500, headers: { 'content-type': 'application/json' } })

/** 上游响应原样搬回来：状态与 JSON 体都保留，头只留 content-type（不许把服务器给 Web 的 cookie 带进壳）。 */
const relay = async (res: Response): Promise<Response> =>
  new Response(await res.arrayBuffer(), {
    status: res.status,
    headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' },
  })

interface Refreshed {
  tokens: Tokens
}

async function refreshOnce(deps: ProxyDeps, path: string): Promise<Refreshed | null> {
  const rt = deps.vault.refreshToken()
  if (rt === null) return null
  try {
    const res = await deps.fetchImpl(`${deps.apiBase}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: rt }),
    })
    if (!res.ok) return null
    const body = (await res.json()) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown }
    if (typeof body.access_token !== 'string' || typeof body.refresh_token !== 'string' || typeof body.expires_in !== 'number') {
      deps.log(`续期响应形状不对（${path}）：没拿到 access_token/refresh_token/expires_in`)
      return null
    }
    const tokens: Tokens = { access: body.access_token, refresh: body.refresh_token, expiresAt: deps.clock() + body.expires_in * 1000 }
    // RT 是滚动轮换的：库里旧的那一枚此刻已经被作废，**必须**把新的写回去，否则下一次续期必失败。
    deps.vault.save(tokens)
    return { tokens }
  } catch (e) {
    deps.log(`续期请求没成功（${path}）：${String(e instanceof Error ? e.message : e)}`)
    return null
  }
}

export async function proxyApi(req: ProxyRequest, deps: ProxyDeps): Promise<Response> {
  const url = new URL(req.url)
  const path = url.pathname + url.search
  const target = `${deps.apiBase}${path}`
  const startedAt = deps.clock()
  const send = async (access: string | null): Promise<Response> => {
    const bodyless = req.method === 'GET' || req.method === 'HEAD'
    const init: RequestInit = {
      method: req.method,
      headers: outboundHeaders(req, access),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 20_000),
    }
    // 精确可选属性（exactOptionalPropertyTypes）：不能写 `body: undefined`，要么不给这个键，要么给个值。
    if (!bodyless) init.body = req.body ?? ''
    return deps.fetchImpl(target, init)
  }

  let res: Response
  try {
    const triedRefresh = deps.vault.refreshToken()
    res = await send(deps.vault.accessToken())
    if (res.status === 401) {
      const refreshed = await refreshOnce(deps, path)
      if (refreshed === null) {
        // 只有"我拿去续期的那枚 RT 还是手上这一枚"时才清。
        // 漏了这道门会出实测到的那个缺陷：登录前那几发 401 各自排了一次续期，它们失败落地时
        // 比深链登录更晚，于是把**刚建立的新会话**连文件一起清掉了 —— 症状是登录看着成功、
        // 盘上没有凭据、重启要重登，而每一发请求单独看都"正确地"清了凭据。
        if (deps.vault.refreshToken() === triedRefresh) deps.vault.clear()
      } else {
        res = await send(refreshed.tokens.access)
      }
    }
  } catch (e) {
    // 连不上、超时、DNS 失败一律**抛出去**（见文件头①）：Chromium 会把它呈现成 fetch rejection，
    // core 的那一支把它记成 status 0 = 真离线，界面上才是那句真话「离线，N 条待同步」。
    deps.log(`转发失败（${req.method} ${path}）：${String(e instanceof Error ? e.message : e)} —— 交给渲染进程按真离线处理`)
    throw e
  }
  deps.log(`${req.method} ${path} → ${String(res.status)}（${String(deps.clock() - startedAt)}ms）`)
  try {
    return await relay(res)
  } catch (e) {
    deps.log(`上游响应体读不出来（${path}）：${String(e instanceof Error ? e.message : e)}`)
    return jsonError('服务器返回的内容读不出来，请稍后再试')
  }
}
