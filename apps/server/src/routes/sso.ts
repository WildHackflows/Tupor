import { Router, type Request, type Response } from 'express'
import { clean } from '@tupor/core'
import { exchangeSsoCode, SsoError } from '../services/sso-client.js'
import { upsertFromSso } from '../repos/users.js'
import { issueSession, type Platform } from '../repos/sessions.js'
import { touchDevicesSeen } from '../repos/push.js'
import { signAccess } from '../auth/jwt.js'
import { setSessionCookies } from '../auth/cookies.js'
import type { AppDeps } from '../app.js'

/**
 * `POST /api/sso/exchange`：一次性授权码 → Tupor 自有会话（spec §4、§7）。
 *
 * 三条铁律：
 * 1. `client_secret` 只在这一层之外（服务端环境变量）出现，响应体与错误体里绝不回显；
 * 2. 角色只认认证中心返回值，请求体里的 `role` 当不存在（spec §13）；
 * 3. 兑换失败不留会话行 —— 先拿到身份，再落 users，再签 sessions，顺序不许调。
 */

const PLATFORMS: readonly Platform[] = ['web', 'windows', 'android']
/** 未知/缺失的 platform 一律按 web 处理（下发 cookie）：宁可多给一条 cookie，也不要把凭据塞进响应体。 */
function platformOf(v: unknown): Platform {
  for (const p of PLATFORMS) if (v === p) return p
  return 'web'
}

/** 请求体可能是 `null`、`"字符串"`、`[1,2,3]`（express 的 json 解析都会放行），所以先验形态再取字段。 */
function bodyOf(req: Request): Record<string, unknown> {
  const b: unknown = req.body
  return typeof b === 'object' && b !== null && !Array.isArray(b) ? b as Record<string, unknown> : {}
}

const fail = (res: Response, status: number, code: string, message: string): void => {
  res.status(status).json({ error: { code, message } })
}

/**
 * 状态码 → 机器可读子码。400/403 归 `AUTH_EXPIRED`（"这次登录没成，去重新登录/找管理员"），
 * 502/500 归 `SERVER`（服务器的错，客户端按退避重试）。
 * `INVALID_ROW` 谁都不许用：R24-2 那条墙。
 */
const codeOfSsoStatus = (status: number): string => (status === 400 || status === 403 ? 'AUTH_EXPIRED' : 'SERVER')

export function createSsoRouter(deps: AppDeps): Router {
  const r = Router()
  const now = deps.now ?? Date.now

  r.post('/exchange', async (req, res) => {
    const body = bodyOf(req)
    const code = clean(body.code, 200)
    if (!code) return void fail(res, 400, 'AUTH_EXPIRED', '缺少授权码，请重新登录')
    const platform = platformOf(body.platform)
    const appVersion = clean(body.app_version, 20) || null
    try {
      // 认证中心说他是谁，我们才落谁；这一步之前库里不会有任何动静。
      const identity = await exchangeSsoCode(deps.config, code)
      const user = upsertFromSso(deps.db, identity, now())
      const sess = issueSession(deps.db, user.id, platform, appVersion, deps.config, now())
      // 顺带打点 `devices.last_seen_at`（spec §7.2）：**不为打点多开一次客户端调用**，也不凭空造行 ——
      // 只 UPDATE 已经由 `POST /api/devices` 登记过的同平台设备。粒度是平台，不是单台设备，
      // 因为会话里没有 device id（理由写在 `repos/push.ts`）。
      touchDevicesSeen(deps.db, user.id, platform, now())
      const access = signAccess({ uid: user.id, sid: sess.id, role: user.role, username: user.username }, deps.config)
      const expiresIn = deps.config.accessTtlSeconds
      if (platform === 'web') {
        setSessionCookies(res, { access, refresh: sess.refreshToken, config: deps.config })
        // Web 端只拿得到"你是谁"：两款凭据在 httpOnly cookie 里，前端 JS 读不到（spec §4）。
        return void res.json({ user })
      }
      // 桌面/安卓：没有 cookie 可写，凭据由 `tupor://auth#access_token=&refresh_token=` 深链回传（P2）。
      res.json({ user, access_token: access, refresh_token: sess.refreshToken, expires_in: expiresIn })
    } catch (e) {
      if (e instanceof SsoError) {
        const status = e.status >= 400 && e.status <= 599 ? e.status : 502
        return void fail(res, status, codeOfSsoStatus(status), e.clientMessage)
      }
      ;(deps.log ?? console).error('sso/exchange 异常', e)
      // 落库失败（磁盘、约束）与身份无关，不该伪装成"你的凭据有问题"：500 + SERVER。
      fail(res, 500, 'SERVER', '登录失败，请稍后再试')
    }
  })

  return r
}
