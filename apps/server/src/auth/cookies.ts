import type { Response } from 'express'
import type { ServerConfig } from '../config.js'

/**
 * 会话 cookie 的读写（spec §4：Web 端凭据只走 httpOnly cookie，前端 JS 读不到 token）。
 *
 * 本仓没装 `cookie-parser`（也不该装：只有这三款 cookie 需要读），所以请求侧用这里的
 * `parseCookie` 自己解 —— 顺带把"解不出来就当没有"这条口径收在一处。
 */

export const AT = 'tupor_at'
export const RT = 'tupor_rt'

const DAY_MS = 24 * 3600_000
/** AT 全站都要发（短命，且前端要靠它），RT 只发往 `/api/auth` —— 长效凭据能少露一面就少露一面。 */
export const AT_PATH = '/'
export const RT_PATH = '/api/auth'

/** `httpOnly + SameSite=Lax` 是这两款的共同底座；`Secure` 由 `config.cookieSecure` 决定（生产为真）。 */
const baseOf = (cfg: ServerConfig): { httpOnly: true; sameSite: 'lax'; secure: boolean } => ({
  httpOnly: true, sameSite: 'lax', secure: cfg.cookieSecure,
})

export function setSessionCookies(res: Response, a: { access: string; refresh: string; config: ServerConfig }): void {
  // 寿命的唯一来源是 config：`Max-Age` 与响应体 `expires_in` 与 JWT 的 `exp-iat` 三处必须同数（R26-7）。
  res.cookie(AT, a.access, { ...baseOf(a.config), path: AT_PATH, maxAge: a.config.accessTtlSeconds * 1000 })
  res.cookie(RT, a.refresh, { ...baseOf(a.config), path: RT_PATH, maxAge: a.config.refreshTtlDays * DAY_MS })
}

/**
 * 清 cookie：`path` 必须与下发时**逐字相同**，否则删除打在另一个作用域上，
 * 浏览器里那枚长效 refresh token 会一直活到自然过期（现场看起来像"登出没生效"）。
 */
export function clearSessionCookies(res: Response): void {
  res.clearCookie(AT, { httpOnly: true, sameSite: 'lax', path: AT_PATH })
  res.clearCookie(RT, { httpOnly: true, sameSite: 'lax', path: RT_PATH })
}

const safeDecode = (v: string): string => {
  try {
    return decodeURIComponent(v)
  } catch {
    // 一枚 `%zz` 这种畸形 cookie 不该换来一个 500：原样留着，后面必然过不了验签。
    return v
  }
}

/** `a=1; b=2` → `{a:'1', b:'2'}`。没有 `=` 的片段与空名片段一律丢掉。 */
export function parseCookie(header: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of header.split(/;\s*/)) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    const name = part.slice(0, i)
    if (out[name] !== undefined) continue
    out[name] = safeDecode(part.slice(i + 1))
  }
  return out
}

/** Cookie 头可能有两行（fetch 已经把它们并成一串），空串当没有。 */
export const cookieHeaderOf = (header: string | string[] | undefined): string =>
  Array.isArray(header) ? String(header[0] ?? '') : String(header ?? '')

/** `Bearer x.y.z` → token；其余（含 `Bearer` 后面什么都没有）一律 null。 */
export function bearerOf(authorization: string): string | null {
  const m = /^Bearer\s+(\S+)$/.exec(authorization)
  return m ? String(m[1]) : null
}
