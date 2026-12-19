import type { RequestHandler } from 'express'
import type { AppDeps } from '../app.js'

/**
 * CORS（spec §5 / R-P3-3 / §12）：为**将来那个跨源的 apk** 开的精确白名单，今天 Web 端同源部署一个头都不发。
 *
 * 三条形状纪律，各有一个具名受害者：
 *
 * 1. **精确匹配，不做前缀、不做通配**（spec §12 第一条）。前缀匹配（`origin.startsWith(entry)`）看着
 *    与精确匹配一样，实际把 `https://a.test` 的白名单扩成了 `https://a.evil.test` —— 而白名单是运维
 *    手抄进 `.env` 的一串，没人会去读第二遍。`config.ts` 的 `originList()` 已经把 `*` 与带路径的项
 *    挡在解析阶段，这一层再比一次全等：白名单这一份数据是唯一的真相。
 * 2. **缺省空 = 一个 CORS 头都不发**。今天整站同源，`connect-src 'self'` 之外没有跨源面；缺省发头
 *    等于给任何一个网页递上一把带 Bearer 打 API 的钥匙（响应会被浏览器交给发起页）。
 * 3. **`Vary: Origin` 无条件发**（只要白名单非空，包括没命中的那一格）。不发 Vary 的话，共享缓存
 *    会把"给 A 的那份带 ACAO 的响应"原样发给 B —— 于是 B 莫名其妙拿到了跨源读数，
 *    或者 A 莫名其妙拿不到。这一格是缓存正确性，不是礼貌。
 *
 * `OPTIONS` 预检走同一份判断：命中就 204 结掉（预检本来就不是业务请求，不该进路由、更不该进限流），
 * 没命中就 405 —— 不是"放行让后面的层去说"，因为后面那些层不认识 Origin。
 *
 * 挂载位由 `app.ts` 决定（必须在 `securityMiddlewares` 与两层限流**之前**）：
 * 404 / 413 / 500 这些由错误处理层发出去的响应也得带上 CORS 头，否则 apk 拿到的是
 * "没有 ACAO 的网络错误"，前端只能显示"同步失败"而查不到真原因。
 *
 * 与 CSP 的关系是另一件事，别混：CSP 的 `connect-src 'self'` 随 **API 响应**发出，
 * 它约束的是"渲染这个响应的文档"能往哪发 fetch；apk 的文档由本地 `index.html` 自带 CSP，
 * 所以这条头既不放开跨源、也不挡住跨源。`cors.test.ts` 里有一条用例专门钉住这个判断，
 * 免得下一个人以为要改 CSP。
 */

/** 预检允许的方法。写操作只有 POST 与 PATCH（spec §7.2 的四个端点 + `/api/me` 的时区/开关）。 */
const ALLOW_METHODS = 'GET, POST, PATCH, DELETE, OPTIONS'
/** 预检结果的缓存时长：10 分钟。太长会让运维改完 `ALLOWED_ORIGINS` 之后现场"不生效"。 */
const MAX_AGE_SECONDS = '600'

/** `Origin` 头：可能是数组（重复头），只认单个字符串形态，其余一律算"没有 Origin"。 */
const originOf = (h: unknown): string | null => (typeof h === 'string' && h !== '' ? h : null)

export function corsMiddleware(deps: AppDeps): RequestHandler {
  const allow = deps.config.allowedOrigins
  return (req, res, next) => {
    // 白名单为空时连 Vary 都不发：那等于宣告"这台服务器的响应会随 Origin 变化"，
    // 而它不会 —— 缺省部署的行为必须与加这层之前逐字一致（R-P3-3）。
    if (allow.length === 0) return void next()
    res.setHeader('vary', 'Origin')

    const origin = originOf(req.headers.origin)
    // 全等比较：`allow` 里的每一项都已经在 config 解析阶段被规范化成 Origin 形状。
    const hit = origin !== null && allow.includes(origin)

    if (req.method === 'OPTIONS') {
      if (!hit) {
        // 405 而不是 200：预检被拒必须是显眼的，让发起端在控制台里看得见"这个 Origin 不在白名单里"，
        // 而不是拿到一个 200 之后在真正的 POST 上撞一条含义模糊的 CORS 错误。
        res.setHeader('allow', 'OPTIONS')
        return void res.status(405).json({ error: { code: 'SERVER', message: '这个来源不在允许的跨源白名单里' } })
      }
      res.setHeader('access-control-allow-origin', origin!)
      res.setHeader('access-control-allow-methods', ALLOW_METHODS)
      res.setHeader('access-control-allow-headers', 'Authorization, Content-Type')
      res.setHeader('access-control-max-age', MAX_AGE_SECONDS)
      return void res.status(204).end()
    }

    if (hit) res.setHeader('access-control-allow-origin', origin!)
    next()
  }
}
