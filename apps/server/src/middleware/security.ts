import rateLimit from 'express-rate-limit'
import type { RequestHandler } from 'express'
import type { AppDeps } from '../app.js'

export const CSP_HEADER = [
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

/**
 * 限流的覆盖面（R24-1）：`config.rateLimit` 为 null（非 production）时用 `MAX_SAFE_INTEGER` 表示"关掉"，
 * 而不是再造一个 env 判断 —— 开关只有一个来源。
 * 两类计量必须分开：SSO/认证是"防爆破"（阈值极小），`/api/*` 是"防误用"（阈值大得多）。
 * 把前者挂到全局，等于让同步引擎和部署探针去挤防爆破的窗口。
 */
const limiterOf = (max: number | undefined, message: string): RequestHandler =>
  rateLimit({
    windowMs: 5 * 60_000,
    max: max ?? Number.MAX_SAFE_INTEGER,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: { code: 'SERVER', message } },
  }) as unknown as RequestHandler

/** 只给响应头：这些对任何路径都成立，挂全局没有副作用。 */
export function securityMiddlewares(deps: AppDeps): RequestHandler[] {
  const headers: RequestHandler = (_req, res, next) => {
    res.setHeader('content-security-policy', CSP_HEADER)
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('referrer-policy', 'same-origin')
    res.setHeader('x-frame-options', 'DENY')
    if (deps.config.cookieSecure) res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains')
    next()
  }
  return [headers]
}

/** 挂 `/api/*`（spec §13 里的 `/api/sync/*` 由这一层覆盖）。静态资源不限流：SPA 一次加载就十几个请求。 */
export function apiLimiters(deps: AppDeps): RequestHandler[] {
  return [limiterOf(deps.config.rateLimit?.general, '请求过于频繁，请稍后再试')]
}

/**
 * 防爆破桶只挂"换凭据"的入口：`/api/sso/*` 与 `/api/auth/refresh`（R28-4）。
 * `/api/me` 与 `/api/auth/logout` 不在这里——它们落 general 桶（R29-1 之后 `/api/auth/me` 探针已回收）：
 * /api/me 是前端启动时问"我还活着吗 + 我还有余量"的那一发，被 429 的效果等于把正常用户
 * 看起来成未登录。
 */
export function authLimiters(deps: AppDeps): RequestHandler[] {
  return [limiterOf(deps.config.rateLimit?.sso, '登录尝试过于频繁，请稍后再试')]
}

/**
 * 订阅这一档的独立小限流（spec §7.2 末段：`subscribe`/`unsubscribe` 会引发**外发动作**，单加一档）。
 *
 * 为什么单独一档、而不是让它继续吃 `/api/*` 那 120 次/5 分钟：一个被脚本化的会话拿 120 次订阅
 * 就能把 20 个槽位填满、把 20 条 endpoint 全刷一遍，而每刷一次我们的进程就**主动**向外发一个 POST。
 * 这是"拿我们的服务器当跳板打第三方推送服务"的形状，与误用同步接口不同级别。
 *
 * 阈值是常数而不是第 18 枚环境变量：它没有"按机器调"的运维理由（10 次/小时是协议层的量级判断，
 * 不像 `RL_SSO` 那样要看这台机器的登录流量），而每加一枚键就要同时动三份 `.env.example`、
 * `docs/DEPLOY.md` §2 那张表与标题里的键数 —— 加一枚没人需要调的键，等于给下一位运维多留一行
 * "设了也没人读"的诱惑（`WEB_ORIGIN` 那格记过的教训）。
 *
 * 开关语义沿用 `config.env`（与上面两档同一个来源，不再造第二个真相）：非生产放宽 100 倍而不是关掉。
 * 故意不关掉 —— "这一档存在"必须在测试里可观测（`push-subscribe.test.ts` 有具名用例连打 11 次拿 429），
 * 而开发环境里刷订阅同样会真往别人的推送服务发 POST。
 */
const RL_PUSH_MAX = 10
const RL_PUSH_WINDOW_MS = 60 * 60_000

export function pushLimiters(deps: AppDeps): RequestHandler[] {
  const max = deps.config.env === 'production' ? RL_PUSH_MAX : RL_PUSH_MAX * 100
  return [rateLimit({
    windowMs: RL_PUSH_WINDOW_MS,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: { code: 'SERVER', message: '订阅操作过于频繁，请稍后再试' } },
  }) as unknown as RequestHandler]
}
