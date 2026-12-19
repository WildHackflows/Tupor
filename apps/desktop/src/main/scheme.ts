import { resolve, sep, basename } from 'node:path'

/**
 * `app://tupor` 上的分流（计划 Task 3）。这一整块不 import electron：
 * 起真窗口的那一半归 `smoke:desktop`，而"路径穿越"与"缺 JS 块不许回 HTML"这两格必须在 Node 里就能红。
 */
export type StaticRoute =
  | { kind: 'api'; pathname: string }
  | { kind: 'file'; filePath: string }
  | { kind: 'reject'; reason: string }

const decodePath = (raw: string): string | null => {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

/**
 * 把请求路径分成三类。`distRoot` 必须是绝对路径。
 *
 * 穿越判据只认一件事：**`resolve` 之后的绝对路径仍然落在 `distRoot` 之内**。
 * 光 `normalize` 或只看 `..` 出现与否都挡不住编码后的 `%2e%2e`，也挡不住 Windows 的反斜杠分隔符
 * （`resolve` 在 win32 上会把 `\` 当分隔符，于是 `..\\..\\windows\\win.ini` 真的能走出去）。
 */
export function routeStatic(pathname: string, distRoot: string): StaticRoute {
  if (pathname.startsWith('/api/')) return { kind: 'api', pathname }
  const decoded = decodePath(pathname)
  if (decoded === null) return { kind: 'reject', reason: '路径百分号编码不合法' }
  if (decoded.includes('\0')) return { kind: 'reject', reason: '路径含 NUL 字节' }
  const rel = decoded === '' || decoded === '/' ? '/index.html' : decoded
  if (!rel.startsWith('/')) return { kind: 'reject', reason: '路径不是绝对路径' }
  const root = distRoot.endsWith(sep) ? distRoot : distRoot + sep
  const abs = resolve(distRoot, '.' + rel)
  if (!abs.startsWith(root)) return { kind: 'reject', reason: '越出静态根目录' }
  return { kind: 'file', filePath: abs }
}

/** 带扩展名的路径就是资源，不是路由：它 404 时必须真的 404，不许被 SPA 回退换成一份 HTML。 */
const isAsset = (filePath: string): boolean => basename(filePath).includes('.')

/** 进得来的请求的最小形状：Electron 的 `Request` 满足它，测试也能造出它（不逼测试起一个真协议）。 */
export interface IncomingRequest {
  method: string
  url: string
  headers: { get(name: string): string | null }
  /** 非 GET 才有意义。 */
  text(): Promise<string>
}

export interface SchemeDeps {
  distRoot: string
  /** 读不到就返回 null（ENOENT 与"是个目录"都算读不到）。 */
  read: (filePath: string) => Promise<ArrayBuffer | null>
  /** `/api/*` 的去向：Task 6 的带 Bearer 反代。没给就大声 501（不许假装 200）。 */
  proxy?: (request: IncomingRequest) => Promise<Response>
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
}

const typeOf = (filePath: string): string => {
  const dot = filePath.lastIndexOf('.')
  return CONTENT_TYPES[filePath.slice(dot).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * 桌面这一份 CSP 与服务端那一份**必须一模一样**（`apps/server/src/middleware/security.ts` 的 `CSP_HEADER`）。
 *
 * 为什么不 import 过来：那常量住在 `@tupor/server`，而 desktop → server 是反向依赖（eslint ⑦ 那一档直接判红，
 * 架构上也不许把 Express 侧的代码打进安装包）；往 `packages/core` 加一份导出又撞上"core 自 M3 起是冻结契约，
 * 不许为某个壳层加 helper"这条既定纪律（见 `apps/web/src/lib/db.ts` 顶上那段 R33-4 的同样处置）。
 * 所以这里**写两遍但钉住不许漂**：`test/scheme.test.ts` 里与服务端源码逐字节比，改一处必红另一处。
 */
export const DESKTOP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ')

const headers = (type: string): Headers => new Headers({ 'content-type': type, 'content-security-policy': DESKTOP_CSP, 'x-content-type-options': 'nosniff' })

/** 真正的响应装配。`protocol.handle` 的回调只做一件事：把它接上 Electron 的 `Response`。 */
export async function respond(request: IncomingRequest, deps: SchemeDeps): Promise<Response> {
  let pathname = '/'
  try {
    pathname = new URL(request.url).pathname
  } catch {
    return new Response('bad url', { status: 400, headers: headers('text/plain; charset=utf-8') })
  }
  const route = routeStatic(pathname, deps.distRoot)
  if (route.kind === 'reject') {
    return new Response(JSON.stringify({ error: { code: 'SERVER', message: `非法路径：${route.reason}` } }), {
      status: 403,
      headers: headers('application/json; charset=utf-8'),
    })
  }
  if (route.kind === 'api') {
    if (!deps.proxy) {
      return new Response(JSON.stringify({ error: { code: 'SERVER', message: '桌面端尚未接上服务器代理' } }), {
        status: 501,
        headers: headers('application/json; charset=utf-8'),
      })
    }
    return deps.proxy(request)
  }
  const hit = await deps.read(route.filePath).catch(() => null)
  if (hit !== null) return new Response(hit, { status: 200, headers: headers(typeOf(route.filePath)) })
  // SPA 回退只对**路由**开放：缺一块 JS 却返回 HTML，症状是"白屏且控制台一句真话都没有"。
  if (isAsset(route.filePath)) {
    return new Response(JSON.stringify({ error: { code: 'SERVER', message: '资源不存在' } }), {
      status: 404,
      headers: headers('application/json; charset=utf-8'),
    })
  }
  const index = await deps.read(resolve(deps.distRoot, 'index.html')).catch(() => null)
  if (index === null) {
    return new Response('前端产物不存在：先跑 npm run build', { status: 500, headers: headers('text/plain; charset=utf-8') })
  }
  return new Response(index, { status: 200, headers: headers('text/html; charset=utf-8') })
}
