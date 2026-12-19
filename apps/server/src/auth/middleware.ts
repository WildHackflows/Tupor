import type { RequestHandler } from 'express'
import { AT, bearerOf, cookieHeaderOf, parseCookie } from './cookies.js'
import { verifyAccess } from './jwt.js'
import { sessionAlive } from '../repos/sessions.js'
import { getUser } from '../repos/users.js'
import type { SsoRole } from '../services/sso-client.js'
import type { AppDeps } from '../app.js'

/** 挂在 `req.user` 上的东西：全部来自**当前**库行，不是 JWT 里那张旧快照。 */
export interface SessionUser { id: string; username: string; role: SsoRole; timezone: string; sid: string }

/**
 * 声明合并必须写在 `express-serve-static-core` 上（R26-5）。
 *
 * `@types/express` 的 `Request` 只是 `extends core.Request` 的空壳，中间件实际收到的 `req`
 * 来自核心包 —— 增强的门挂错地方时 `req.user` 编译不过（或者更糟：只在某一条调用链上生效）。
 * 字段**必须是可选**：`security.test.ts` 里那些不带 user 的调用点否则全红。
 */
declare module 'express-serve-static-core' {
  interface Request {
    user?: SessionUser
  }
}

/**
 * 401 的唯一出口：错误体 `{error:{code:'AUTH_EXPIRED',message}}`。
 *
 * 码必须是 `AUTH_EXPIRED`（spec §6 的失败分类靠它）。写错成 `INVALID_ROW` 的话，
 * 同步引擎会在 401 分支**之前**先命中 `INVALID_ROW` 那一支（`sync/engine.ts:272-277`），
 * 于是置起一面不会自己消失的 `blocked:'invalid'` 墙、并给一批最多 500 行各记一条 sync_log
 * —— 用户看到的是"有数据不符合服务器规则"，而真实原因是他没登录（R24-2 同一条纪律）。
 */
export const unauthorized = (res: import('express').Response, message: string): void => {
  res.status(401).json({ error: { code: 'AUTH_EXPIRED', message } })
}

/**
 * 认会话：cookie 优先（Web），其次 `Authorization: Bearer`（桌面/安卓，spec §4 的深链回传）。
 * 三个必要条件缺一不可 —— 签名有效、那一行会话还活着、那一行的用户还在库里。
 *
 * 每次请求都回库里读一次用户：`role` 与 `timezone` 因此不是签发时的永久快照，
 * 管理员把谁降下来，下一个请求就是新角色，不必等他重新登录。
 * 注销路径（`routes/me.ts`）正是靠"用户行没了"这一道与 `sessionAlive` 一起把旧 AT 关掉的。
 *
 * 现状一条，不发明字段（R29-5）：WildAccount 侧的**封号**在这里无从判断 ——
 * Tupor 的 `users` 表没有 `disabled` 列，认证中心也只在 `/api/token` 兑换时说过一次"这号被禁了"。
 * 所以被上游封号的用户**不会**被踢掉已有的 Tupor 会话（最长活满 `REFRESH_TTL_DAYS`）。
 * 本轮不加列、不加字段名，这条已记进 Task 35 的 DEPLOY 已知限制；真要封，得有上游回调或
 * 一个显式的 `users.disabled`，两者都不是这一层能凭猜测做出来的。
 */
export function requireAuth(deps: AppDeps): RequestHandler {
  const now = deps.now ?? Date.now
  return (req, res, next) => {
    const cookie = parseCookie(cookieHeaderOf(req.headers.cookie))
    const token = cookie[AT] ?? bearerOf(String(req.headers.authorization ?? ''))
    const p = token ? verifyAccess(token, deps.config) : null
    if (!p) return void unauthorized(res, '会话已失效，请重新登录')
    if (!sessionAlive(deps.db, p.sid, now())) return void unauthorized(res, '会话已过期或已被吊销，请重新登录')
    const user = getUser(deps.db, p.sub)
    if (!user) return void unauthorized(res, '该账号已不存在，请重新登录')
    req.user = { id: user.id, username: user.username, role: user.role, timezone: user.timezone, sid: p.sid }
    next()
  }
}
