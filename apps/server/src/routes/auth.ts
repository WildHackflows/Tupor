import { Router, type Request } from 'express'
import { clean } from '@tupor/core'
import { AT, RT, bearerOf, clearSessionCookies, cookieHeaderOf, parseCookie, setSessionCookies } from '../auth/cookies.js'
import { signAccess, verifyAccess } from '../auth/jwt.js'
import { unauthorized } from '../auth/middleware.js'
import { revokeChainByToken, revokeChainBySessionId, rotateSession } from '../repos/sessions.js'
import { touchDevicesSeenForSession } from '../repos/push.js'
import type { AppDeps } from '../app.js'

/**
 * `/api/auth/*`：滚动续期与登出。
 *
 * 这里**没有** `GET /api/auth/me`：那是 Task 17 的临时会话探针，正式端点是 `routes/me.ts` 的
 * `GET /api/me`（同一件事不写两份字段清单，而探针版不带配额用量，前端误用就只能拿到半份信息）。
 * 台账里的这条"可回收决策"记作 H27，随 R29-1 关闭。
 */

function bodyOf(req: Request): Record<string, unknown> {
  const b: unknown = req.body
  return typeof b === 'object' && b !== null && !Array.isArray(b) ? b as Record<string, unknown> : {}
}

export function createAuthRouter(deps: AppDeps): Router {
  const r = Router()
  const now = deps.now ?? Date.now

  /**
   * refresh token 的两个来源：请求体（桌面/安卓自己存着凭据）与 cookie（浏览器，Path=/api/auth）。
   * `fromBody` 决定的是"要不要换发 cookie"：带 body 的那一类没有 cookie  jar，
   * 给它下发 cookie 等于把长效凭据又写进一台本来不该有它的机器的浏览器里。
   */
  const refreshOf = (req: Request): { plain: string; fromBody: boolean } => {
    const fromBody = clean(bodyOf(req).refresh_token, 100)
    if (fromBody) return { plain: fromBody, fromBody: true }
    return { plain: parseCookie(cookieHeaderOf(req.headers.cookie))[RT] ?? '', fromBody: false }
  }

  r.post('/refresh', (req, res) => {
    const { plain, fromBody } = refreshOf(req)
    if (!plain) return void unauthorized(res, '缺少会话凭据，请重新登录')
    const rotated = rotateSession(deps.db, plain, deps.config, now())
    if (!rotated) return void unauthorized(res, '会话已失效，请重新登录')
    const access = signAccess(
      { uid: rotated.user.id, sid: rotated.id, role: rotated.user.role, username: rotated.user.username },
      deps.config,
    )
    // 顺带打点设备活跃（spec §7.2）：这一跳是客户端本来就会发的 refresh，不是为打点新开的一次网络。
    // 语句里带着 `sessions` 的归属与平台匹配，所以"改了别人的设备行"在这一层结构上不可能（理由在 `repos/push.ts`）。
    touchDevicesSeenForSession(deps.db, rotated.id, now())
    const expiresIn = deps.config.accessTtlSeconds
    if (!fromBody) setSessionCookies(res, { access, refresh: rotated.refreshToken, config: deps.config })
    // 浏览器这一路只需要知道"续上了"：新凭据在 Set-Cookie 里，响应体里不该出现 token。
    res.json(fromBody ? { access_token: access, refresh_token: rotated.refreshToken, expires_in: expiresIn } : { ok: true })
  })

  /**
   * 登出：**必须真的吊销，而且按链吊销**（R26-8 立了"必须吊销"，R28-2 把范围收紧为整条链）。
   *
   * 范围只到**这一条链**，绝不扩到"该用户的全部会话"（R29-2）：`revokeAllForUser` 的唯一消费者是
   * 注销路径（`routes/me.ts`）。把这里换成它，线上表现就是"网页登出后手机和桌面立刻被踢下线"，
   * 而复审实测当时 388 条用例与两条形状守卫**全不红** —— 现在由
   * `session.test.ts > web 登出不得牵连桌面端（R29-2）` 钉住。
   *
   * 只清 cookie 不够；只吊销手上那一行也不够 —— 实测旧写法下"登出走空回退、链上赢家行还活着，
   * 拿登出前的旧 RT 再兑换仍然 200"。所以：
   * 1. 先按手上的 refresh token 找到它的链，整条链吊销（轮转走的旧行、赢家行、宽限期兄弟行一起收）；
   * 2. 手上的 RT 在库里根本找不到行（垃圾 token）时，回退成按 AT 的 `sid` 找链再整条吊销，
   *    也就是这一端**当前真正在用**的那条链；
   * 3. 两条路都没吊销到东西（整条链本来就已死）时写日志，但仍然清 cookie 并回 200：
   *    登出必须幂等，不能让一个已经死掉的会话变成 500。
   */
  r.post('/logout', (req, res) => {
    const { plain } = refreshOf(req)
    let revoked = revokeChainByToken(deps.db, plain, now())
    if (!revoked) {
      const token = parseCookie(cookieHeaderOf(req.headers.cookie))[AT] ?? bearerOf(String(req.headers.authorization ?? ''))
      const p = token ? verifyAccess(token, deps.config) : null
      if (p) revoked = revokeChainBySessionId(deps.db, p.sid, now())
    }
    if (!revoked) (deps.log ?? console).error('登出时没有找到可吊销的会话（凭据已失效或已过期）')
    clearSessionCookies(res)
    res.json({ ok: true })
  })

  return r
}
