import { reactive } from 'vue'

/**
 * 「上一次在这台浏览器上确认过的身份」（R45-2①）。
 *
 * 为什么只有这一格需要落到 `localStorage`，而凭据一律不落：
 * 离线冷启动时 `GET /api/me` 连不上，`probe()` 什么也没听到 —— 那**不是**"服务器说你没有身份"。
 * 本地库里的数据齐全、httpOnly 的 cookie 也还在，可 `session.user` 是 null，于是守卫把人送去
 * `/login`：这是把"暂时确认不了身份"当成"没有身份"，违 spec §5 本地优先在读侧的那一半。
 * 要恢复这一格只需要一个东西：这条身份是谁（库名 `tupor-<uid>` 的那把钥匙）。
 *
 * 三条纪律：
 * ① **尽力而为，绝不当前提**：读写都包 try/catch。隐私模式里连"取 `window.localStorage` 这一步"都会抛
 *   `SecurityError`，让它冒出去等于把整条登录链路弄失败 —— 用户按下「用这个账号登录」换来一句报错，
 *   而这一格丢的只是一条"下次离线也能进去"的便利。与 `lib/sso.ts` 那三处 sessionStorage 的写法同族。
 * ② **只存身份元数据，不存凭据**：`{id, username, role, timezone}`，token 全在 httpOnly cookie 里。
 *   这一格的存在由 `apps/web/e2e/app.spec.ts` 那条安全用例点名核对着（键名单一、值里没有凭据形状）。
 * ③ **离开这台浏览器时必须忘掉**：`signOut()` / 注销收尾里 `forgetRememberedUser()`。
 *   留着它，A 登出、B 登录之后 B 离线打开就会进 A 的库 —— 那是 `lib/db.ts` 那条隐私线的同一个洞。
 *
 * 本文件**只**存这几个字段，不参与身份判断：形状对不对由 `stores/session.ts` 的 `isMeUser()` 说
 * （角色白名单只有一份，这里不复制第二份判据）。
 */

export const LAST_USER_KEY = 'tupor:last-user'

/** 记下来的那一格：与 `/api/me` 的 `user` 同形，`isMeUser()` 是唯一判据。 */
export interface RememberedUser {
  id: string
  username: string
  role: string
  timezone: string
}

/**
 * 离线身份恢复这一格的**唯一**观测位（R45-2③）。
 *
 * 它存在的理由是顶栏那句读数：`session.state === 'expired'` 本来是"服务器答过了：你的会话失效了"，
 * 而离线恢复把状态落进同一格是为了复用"身份、库、未推改动都在、还能写"那条语义（R35-2），
 * **不含**"失效"这句话。`SyncBadge` 拿这一位区分两种 `expired`：
 * 真的失效 → 「登录已失效，需要重新登录」；只是暂时问不到服务器 → 走引擎那句离线读数。
 * 判据一律是这一位与 `blocked`/`online`，不许比较中文（H5）。
 */
export const offlineBoot = reactive({ on: false })

/** 兑换成功那一次记下来；存不上就算了（①），不许冒出去。 */
export function rememberUser(user: RememberedUser): void {
  try {
    localStorage.setItem(LAST_USER_KEY, JSON.stringify(user))
  } catch {
    // 隐私模式 / 配额满 / 站点数据被禁：这一格只是"下次离线也能进去"的便利，丢了不影响本次登录。
  }
}

/** 读回那一条：读不出、不是对象、字段不齐一律 null；这里只保证形状，**不**认角色白名单（那是 `isMeUser` 的活）。 */
export function readRememberedUser(): RememberedUser | null {
  try {
    const raw = localStorage.getItem(LAST_USER_KEY)
    if (raw === null) return null
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const o = parsed as Record<string, unknown>
    const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0
    return isStr(o['id']) && isStr(o['username']) && isStr(o['role']) && isStr(o['timezone'])
      ? { id: o['id'], username: o['username'], role: o['role'], timezone: o['timezone'] }
      : null
  } catch {
    return null
  }
}

/** 忘掉那一条：清不掉也只留痕，登出与注销的收尾不该被一次 `SecurityError` 挡住（②与③的交叉点）。 */
export function forgetRememberedUser(): void {
  try {
    localStorage.removeItem(LAST_USER_KEY)
  } catch {
    // 存不上就读不到，读不到就走不到离线恢复 —— 隐私模式下这一格本来就不成立，不留假话。
  }
}
