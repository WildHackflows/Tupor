import { clean, isUserRole, type UserRole } from '@tupor/core'
import type { ServerConfig } from '../config.js'

/**
 * WildAccount（统一认证中心）的授权码兑换客户端 —— **只在服务端调用**。
 *
 * `client_secret` 绝不出现在前端（spec §13 第一条），因此这个模块的产物只有"一个可信的用户身份"，
 * 不含认证中心自己那枚 1 小时就失效的 access token（spec §4 记的事实：上游没有 refresh token、
 * 那枚 token 也不够撑一个会话），所以我们必须马上换成 Tupor 自有会话。
 *
 * 复刻的是 `mock-auth-center.ts` 与 spec §4 记录的上游行为：先验应用凭据（401 不作废授权码）、
 * 再消费授权码、无 PKCE、无 refresh token。
 */

export type SsoRole = UserRole

export interface SsoUser { id: string; username: string; email: string | null; role: SsoRole }

/**
 * 面向客户端的失败分类：`status` 是线上状态码，`clientMessage` 是**可以直接给用户看的那句中文**
 * （上游给的文案原样透传，因为它本来就是界面文案）。
 * 控制流永远按 `status` 分支，不按中文分支（H5 同一条纪律）。
 */
export class SsoError extends Error {
  constructor(readonly status: number, readonly clientMessage: string) {
    super(clientMessage)
    this.name = 'SsoError'
  }
}

/**
 * 角色只认 core 那一份名单（`ROLE_VALUES`，见 `packages/core/src/types.ts`）：认证中心将来加第四档时
 * 宁可拒绝登录，也不要把它悄悄当成 user 签发会话。名单不在这里抄第二遍 —— 抄两份的下一站是"改一处漏一处"，
 * 而漏的那一处不会报错，它只会悄悄把白名单放宽，或者把新角色挡在门外没人知道为什么。
 */
export function isSsoRole(v: unknown): v is SsoRole {
  return isUserRole(v)
}

/** 认证中心慢成这样就是不可达：挂着一个 promise 的 express 处理器不会被回收，也不该让用户一直等。 */
const TIMEOUT_MS = 8_000

/** 空串与缺字段同等对待：`""` 不是"这个用户叫空字符串"，是没给。 */
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)

const objOf = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null

/**
 * 上游的错误体是 `{error: "<中文句子>"}`（裸字符串），但网关/反代插手时可能是 `{error:{message}}`，
 * 也可能压根不是 JSON。认三种形状，认不出来就交回调用方那句缺省文案 ——
 * 绝不能把 `undefined` 拼进界面当文案。
 *
 * **长度上限走 core 的 `clean(x, 200)`（R28-5）**：这句话会原样透传进界面，没有截断时
 * 上游（或一个伪造的网关响应）可以返回几十 KB 的"错误文案"把 toast 撑爆。
 * 规则源只有 core 那一份：这里不抄一份截断/清洗逻辑，否则两边口径迟早漂移。
 */
const MAX_ERR_TEXT = 200

const errTextOf = (data: Record<string, unknown> | null): string | null => {
  const e = data?.error
  const raw = typeof e === 'string' ? e : str(objOf(e)?.message)
  if (raw === null) return null
  return clean(raw, MAX_ERR_TEXT) || null
}

const UNREACHABLE = '无法连接统一认证中心，请稍后再试'

/**
 * 用一次性授权码换回一个可信身份。
 * 抛出的每一种失败都自带"用户下一步该做什么"：502 是服务器的错（退避重试），
 * 403 是账号的事（找管理员），400 是这次登录的事（重新登录）。
 */
export async function exchangeSsoCode(cfg: ServerConfig, code: string): Promise<SsoUser> {
  const ac = new AbortController()
  const timer = setTimeout(() => { ac.abort() }, TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch(`${cfg.sso.baseUrl}/api/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, client_id: cfg.sso.clientId, client_secret: cfg.sso.clientSecret }),
      signal: ac.signal,
    })
  } catch {
    // 连接被拒、DNS 失败、超时（abort）都归这一档：现场要做的是查认证中心活没活，不是查用户。
    // 原始原因留在 fetch 自己那里，超时与非超时的处置动作相同，就不拆成两句中文把人支开。
    throw new SsoError(502, UNREACHABLE)
  } finally {
    clearTimeout(timer)
  }

  const data = objOf(await res.json().catch(() => null))
  if (res.status === 401) {
    // 应用凭据不符是**我们**配错了（client_id/secret 对不上 clients.json）。
    // 报 502 而不是 401：让用户看到"请重新登录"会把他们支到登录页上原地转圈，
    // 而这句话真正的读者是运维。绝不回显 secret。
    throw new SsoError(502, '应用凭据校验失败，请联系管理员检查 client_id 与 client_secret')
  }
  if (res.status === 403) throw new SsoError(403, errTextOf(data) ?? '账号已被禁用，请联系管理员')
  if (res.status === 400) throw new SsoError(400, errTextOf(data) ?? '授权码无效或已过期，请重新登录')
  if (!res.ok) throw new SsoError(502, `${UNREACHABLE}（认证中心返回了 HTTP ${String(res.status)}）`)

  const user = objOf(data?.user)
  if (!user) throw new SsoError(502, '认证中心返回的用户信息不完整，已拒绝登录')
  if (!isSsoRole(user.role)) throw new SsoError(502, '认证中心返回的角色信息无法识别，已拒绝登录')
  const id = str(user.id)
  const username = str(user.username)
  if (!id || !username) throw new SsoError(502, '认证中心返回的用户信息不完整，已拒绝登录')
  const role = user.role
  return { id, username, email: str(user.email), role }
}
