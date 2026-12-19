import jwt from 'jsonwebtoken'
import { isSsoRole, type SsoRole } from '../services/sso-client.js'
import type { ServerConfig } from '../config.js'

/**
 * Tupor 自有的短命 access token（spec §4）。
 *
 * 它不是凭据的全部：`sid` 指向 `sessions` 里那一行，每个请求都要再复核一次这一行还活着
 * （`auth/middleware.ts`）。所以"吊销一行会话"能立刻让一张未过期的签名失效 —— 这是
 * 桌面/安卓那类"凭据存在本地、离线也要能用"的形态唯一能做到的即时下架。
 *
 * 寿命只有一个来源：`config.accessTtlSeconds`（R26-7）。这里绝不再写 `900` 字面量。
 */

export interface AccessPayload { sub: string; sid: string; role: SsoRole; username: string }

const ISSUER = 'tupor'
const AUDIENCE = 'tupor-app'

export function signAccess(p: { uid: string; sid: string; role: SsoRole; username: string }, cfg: ServerConfig): string {
  return jwt.sign(
    { sub: p.uid, sid: p.sid, role: p.role, username: p.username },
    cfg.jwtSecret,
    { algorithm: 'HS256', expiresIn: cfg.accessTtlSeconds, issuer: ISSUER, audience: AUDIENCE },
  )
}

/** 只认这三个声明位之外的东西一概不认：算法、签发者、受众都要逐字对上，否则返回 null。 */
export function verifyAccess(token: string, cfg: ServerConfig): AccessPayload | null {
  if (token.length === 0) return null
  try {
    const decoded = jwt.verify(token, cfg.jwtSecret, { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE })
    return payloadOf(decoded)
  } catch {
    // 过期、签名不符、issuer 不对、形状不认识全都是 null：调用方一律 401，不区分原因。
    // 把 jwt 的英文错误消息透出去就等于给用户看一句没人翻译过的堆栈。
    return null
  }
}

/** `jsonwebtoken` 的 payload 是带索引签名的开放形状，这里按 unknown 收口再逐字段窄化。 */
function payloadOf(decoded: unknown): AccessPayload | null {
  const o = decoded as unknown as Record<string, unknown>
  const sub = o.sub
  const sid = o.sid
  const username = o.username
  if (typeof sub !== 'string' || sub.length === 0) return null
  if (typeof sid !== 'string' || sid.length === 0) return null
  if (typeof username !== 'string' || username.length === 0) return null
  if (!isSsoRole(o.role)) return null
  return { sub, sid, username, role: o.role }
}
