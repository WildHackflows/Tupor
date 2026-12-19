import { ref } from 'vue'

/**
 * WildAccount 登录跳转与授权回调消费（spec §4、§13；R34）。
 *
 * 上游事实摆在这里，因为它们决定了下面每一格的形状（spec §4 第 55、61-64 行，已读 WildAccount 一侧核实）：
 * 无 PKCE、无 refresh token、`redirectPrefix` 用 `startsWith` 明文比对、`/authorize` 只认 `client_id` 与
 * `redirect_uri`。所以：
 * ① `authorizeUrl` 的参数恰好三件（R34-1），多一件都是"照 OAuth 教科书想象上游"；
 * ② `redirect_uri` 用注册值 `<origin>/auth/callback`（R34-2），漂一个字的现场是"认证中心一句英文错误"；
 * ③ `state` 只是一次性 nonce，**不是安全边界**（R34-3）：上游是否回显它，本仓无法证实，
 *    所以对得上也不放行、对不上就拒绝，缺席时只当"没验证"；
 * ④ 检测到 `sso_code` 先让用户点一次确认再消费（R34-4）：会话固定在这一段只能靠那一下点击根除；
 * ⑤ 清地址栏发生在动作结束时（确认或取消），而且先校验目标路径、整段 try/catch（R34-7）。
 *
 * 这一层不发请求（H5 的另一半）：兑换由 `main.ts` 注入的 `setExchange` 完成，
 * 视图侧只调本模块导出的函数 —— `apps/web/src/views/**` 有 fetch 门盯着。
 */

/** spec 第 61 行的注册回跳路径；Task 25 的路由表里必须有同一条。 */
const CALLBACK_PATH = '/auth/callback'
const NONCE_KEY = 'tupor_sso_state'
const RETURN_KEY = 'tupor_sso_return'
const FALLBACK_RETURN = '/today'
const STATE_MISMATCH = '登录校验不匹配，请重新登录'

/** 界面上那一句中文错误：只当文案显示，控制流一律走返回值（H5）。 */
export const lastError = ref<string | null>(null)

/** 待用户确认的授权码。非空时登录页把「登录」按钮换成问句 + 两个按钮（R34-4）。 */
export const pendingCode = ref<string | null>(null)

/**
 * 兑换实现：生产由 `main.ts` 注入真 `exchangeCode`（R34-5），测试注入假实现。
 * 默认值仍然大声失败而不是静默成功 —— 忘了注入的现场是"点了登录什么也没发生"。
 */
let exchange: (code: string) => Promise<void> = async (): Promise<void> => {
  throw new Error('登录链路尚未初始化')
}

export function setExchange(fn: (code: string) => Promise<void>): void {
  exchange = fn
}

/**
 * `sessionStorage` 在这里是**尽力而为**，不是前提。
 * 浏览器禁用站点数据时，连"取值 `window.sessionStorage`"这一步都抛 SecurityError
 * （Safari 隐私模式、Chrome 关掉站点数据那一档），于是原来的写法把"点登录"变成"点了没反应"。
 * 存不住 nonce 只意味着这一跳没法比对 state —— R34-3 本来就没把它当安全边界，
 * 防线是确认闸门那一下点击，所以这条通路必须继续走得通。
 */
const readSession = (key: string): string | null => {
  try {
    return sessionStorage.getItem(key)
  } catch (e: unknown) {
    console.error('读不到浏览器站点数据，本次登录无法校验 state（防线仍在用户那一下点击）：', e)
    return null
  }
}

const writeSession = (key: string, value: string): void => {
  try {
    sessionStorage.setItem(key, value)
  } catch (e: unknown) {
    console.error('存不下浏览器站点数据，本次登录跳转照常发起：', e)
  }
}

function forgetLoginSession(): void {
  for (const key of [NONCE_KEY, RETURN_KEY]) {
    try {
      sessionStorage.removeItem(key)
    } catch (e: unknown) {
      console.error('清不掉浏览器站点数据（授权码已丢弃，不会被重放）：', e)
    }
  }
}

/**
 * 返回路径只认站内绝对路径：`//host/x` 是协议相对 URL，`history.replaceState` 会把它解析成
 * 别的源并抛 SecurityError，`router.push` 则直接把用户带出境（R34-3）。
 * 校验失败就回落 `/today` —— 它是回落，不是失败：不许因为它把登录弄失败。
 */
function safeReturnPath(raw: string | null): string {
  return raw !== null && /^\/(?!\/)/.test(raw) ? raw : FALLBACK_RETURN
}

/** 16 字节 hex 的一次性 nonce。 */
function nonceState(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** 授权页 URL：`{client_id, redirect_uri, state}` 三件，多一件少一件都算偏离 spec。 */
export function authorizeUrl(base: string, clientId: string, state: string): string {
  const qs = new URLSearchParams({
    client_id: clientId,
    redirect_uri: `${location.origin}${CALLBACK_PATH}`,
    state,
  })
  return `${base.replace(/\/+$/, '')}/authorize?${qs}`
}

const defaultNavigate = (url: string): void => {
  location.href = url
}

/**
 * 跳认证中心。`navigate` 是测试接缝：jsdom 不实现导航，真 `location.href` 那一跳只有浏览器能验，
 * 默认实现就是生产路径走的那一条。
 *
 * 桌面壳**不走这里**：壳里的 `location.origin` 是 `app://tupor`，而 WildAccount 只认
 * `https://<部署站>/` 那个注册前缀；桌面那一跳由 `LoginView` 导航到部署站的
 * `/auth/native/start`（服务器签一次性 state 再 302 去认证中心），回跳经 `tupor://` 交给主进程。
 * 这里保持"Web 档"一件事，不再多一个只在壳里才成立的参数。
 */
export function startLogin(
  base: string,
  clientId: string,
  returnTo: string = FALLBACK_RETURN,
  navigate: (url: string) => void = defaultNavigate,
): void {
  const state = nonceState()
  const target = safeReturnPath(returnTo)
  writeSession(NONCE_KEY, state)
  writeSession(RETURN_KEY, target)
  lastError.value = null
  pendingCode.value = null
  navigate(authorizeUrl(base, clientId, state))
}

/** `none` = 地址栏没有 code；`pending` = 发现了 code，等用户那一下点击；`rejected` = nonce 对不上。 */
export type SsoDiscovery = 'pending' | 'none' | 'rejected'

/**
 * 发现授权码，**只发现不消费**（R34-4）：不清地址栏、不换会话、不发请求。
 * 清栏放在动作结束时（确认或取消），防的是"确认之前刷新一次就重放"。
 */
export function consumeSsoCode(): SsoDiscovery {
  const params = new URLSearchParams(location.search)
  const code = params.get('sso_code')
  if (!code) return 'none'

  const echoed = params.get('state')
  const nonce = readSession(NONCE_KEY)
  // 只有「上游回显了 state」且「本页存过 nonce」两格都成立时才谈得上匹配；
  // 对不上就是这一跳不是本页发起的 —— 拒绝消费。缺席的那几种一律当"没验证"，照样只能靠确认闸门。
  if (echoed !== null && nonce !== null && echoed !== nonce) {
    pendingCode.value = null
    lastError.value = STATE_MISMATCH
    forgetLoginSession()
    clearAddressBar(null)
    return 'rejected'
  }

  pendingCode.value = code
  return 'pending'
}

/**
 * 清地址栏（spec §13「回调后清理地址栏」）。
 * 调用方传进来的 `to` 已经过 `safeReturnPath`；`null` 表示"只把 query 摘掉、留在当前页"（拒绝/取消）。
 * try/catch 是纵深防御：清不掉也必须把 code 忘掉，绝不让 SecurityError 冒成没人接的 rejection（R34-7）。
 */
function clearAddressBar(to: string | null): void {
  try {
    history.replaceState({}, '', to ?? location.pathname)
  } catch (e: unknown) {
    console.error('清理地址栏失败（授权码已丢弃，不会被重放）：', e)
  }
}

/** `none` = 没有待确认的 code（已经确认过、或已被拒绝/取消）。 */
export type SsoConfirm = 'consumed' | 'failed' | 'none'

/** 用户点了「用这个账号登录」才兑换。成功与失败都要把 code 从地址栏摘掉。 */
export async function confirmPendingLogin(): Promise<SsoConfirm> {
  const code = pendingCode.value
  if (!code) return 'none'
  // 先摘闸门：确认按钮当场消失，同一枚授权码不会被点第二次（授权码是一次性的，第二次必然失败）。
  pendingCode.value = null
  const returnTo = safeReturnPath(readSession(RETURN_KEY))
  forgetLoginSession()
  clearAddressBar(returnTo)
  lastError.value = null
  try {
    await exchange(code)
    return 'consumed'
  } catch (e: unknown) {
    lastError.value = e instanceof Error ? e.message : '登录失败，请重试'
    return 'failed'
  }
}

/** 用户点了「取消」：直接丢弃 code 并清地址栏，一个请求都不发 —— 取消不算登录成功。 */
export function cancelPendingLogin(): void {
  if (!pendingCode.value) return
  pendingCode.value = null
  forgetLoginSession()
  clearAddressBar(null)
}
