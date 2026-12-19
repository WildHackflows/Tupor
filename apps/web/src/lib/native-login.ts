/**
 * 深链登录交接的端上那一半（spec §4 / 计划 Task 24）。
 *
 * 链子是这样的：应用把系统浏览器开到 `<apiBase>/auth/native/start` → 认证中心登录同意 →
 * 服务器用码换到身份并签出自己的会话 → **302 到 `tupor://auth#access_token=…&refresh_token=…`**
 * → Android 按 scheme 把这条 URL 交给应用（`TuporDeepLink` 插件）→ 这里把它读成两枚凭据，
 * 交给 `secure-store.ts` 落进 Keystore。
 *
 * 三条口径，每条都有用例：
 * 1. **那条 URL 字符串哪儿都不去**。不进 `location`、不进 history、不进 cookie、不打日志；
 *    解析完就丢，唯一去处是那座桥。fragment 本来就"不进服务器日志"（服务器侧注释写着），
 *    端上这一跳同理 —— 否则 fragment 只是从服务器日志搬到了设备日志里。
 * 2. **消费过就清原生侧那一条**（`clearLaunchUrl`）。intent 会活过进程重启：
 *    不清的话"登出 → 冷启动"会被那条躺着的旧深链悄悄登回来。坏的也一样清 ——
 *    留在原生侧只是每次冷启再吃一次垃圾。
 * 3. **拒绝的形状只回固定中文**。`reason` 里永远不出现提交上来的片段内容，
 *    因为这句话会显示在界面上，而那个 URL 是外部应用可以伪造的输入面。
 *
 * `expires_in` 这里不当真相用（缺省给 0 = "不知道"）：续期的唯一入口是 401 之后打
 * `/api/auth/refresh`，那由 core 的 API 层管（R33-6"续期只有一个点"）。多存一份"什么时候过期"
 * 就是多一处会和服务器不一致的真相。
 *
 * 第四条口径是 R-P3-W 补的，也是这一刀的全部价值所在：**深链回来先比对"这一趟是不是我发起的"**。
 * 在此之前，`state` 只是服务器自己签、自己发、原样回显的一串 —— 端上没有任何可比对的值，
 * 于是第三方（一个恶意网页、一个装在同一台手机上的应用）自己走完 `start`/`callback` 拿到
 * **它自己账号**的合法凭据，把 `tupor://auth#…` 递给受害者的设备：签名有效、nonce 没用过、没过期，
 * 那台手机从此登在**别人的账号**上，界面上毫无异常。现在这一环是：
 * 端上生成编号 → 本地暂存（内存 + Keystore 的 pending 那份）→ 回来定长比对 → 不等整条丢弃 → 比对过就作废。
 */
import { ref } from 'vue'
import {
  DEEP_LINK_BAD, newClientNonce, nonceMatches, parseDeeplink as parseDeepLinkCore, startLoginUrl,
  type AuthHandoff, type ParsedLink,
} from '@tupor/core'
import {
  clearPendingLogin, readPendingLogin, savePendingLogin, saveSession, secureStoreAvailable,
} from './secure-store.js'
import type { AuthStartResult } from './native.js'

export { newClientNonce, nonceMatches, startLoginUrl }
export type { ParsedLink }

/** `TuporDeepLink` 那座桥的形状（Capacitor 的插件代理在 JS 侧就是这个样子）。 */
export type DeepLinkBridge = {
  getLaunchUrl: () => Promise<{ url?: string | null }>
  clearLaunchUrl: () => Promise<void>
  openExternal: (a: { url: string }) => Promise<void>
  /**
   * 应用内 WebView 登录（P3 鉴权整合）：原生侧开一扇自己的窗口走 SSO，**在窗口内**拦下
   * `tupor://auth#…` 回跳并把它原样交回来（`{url}`）；用户关掉窗口/按返回键时回 `{url:null}`。
   *
   * 可选：旧壳没有这一枚时 `openLoginPage` 回落到 `openExternal`（系统浏览器 + 深链），
   * 行为与这一版之前一致。新壳必须实现它 —— 那才是"鉴权不依赖外部浏览器"的落点。
   */
  openAuth?: (a: { url: string }) => Promise<{ url?: string | null }>
  /** Capacitor 的插件代理都带 `addListener`；写成可选，因为假桥可以只给需要的那几件。 */
  addListener?: (event: 'openUrl', cb: (data: { url?: string | null }) => void) => { remove: () => Promise<void> }
}

export const DEEPLINK_PLUGIN = 'TuporDeepLink'

let bridge: DeepLinkBridge | null = null

export function attachDeepLink(b: DeepLinkBridge | null): void {
  bridge = b
}

export function deepLinkAvailable(): boolean {
  return bridge !== null
}

/**
 * 原生模式下真去那座桥取；取不到就是"原生但插件没注册"，这是故障不是降级理由
 * （与 `useNativeSecureStore()` 同一口径 —— 静默降级会让这道门变成装饰）。
 */
export function useNativeDeepLink(): boolean {
  const scope = globalThis as unknown as Record<string, unknown>
  const cap = scope['Capacitor'] as { Plugins?: Record<string, unknown> } | undefined
  if (!cap?.Plugins) return false
  const raw = cap.Plugins[DEEPLINK_PLUGIN] as DeepLinkBridge | undefined
  if (!raw) throw new Error(`原生模式下没有拿到 ${DEEPLINK_PLUGIN} 插件，深链登录收不到`)
  attachDeepLink(raw)
  return true
}

// 发起 URL / 编号生成 / 定长比对都住在 `@tupor/core` 的 `deeplink.ts`（三端一份形状）：
// 这里只 re-export，调用方（LoginView、装配层与测试）不用改 import。
// 编号的上下界与字符集和服务器那一侧（`apps/server/src/auth/native-state.ts` 的
// `CLIENT_NONCE_MIN` / `CLIENT_NONCE_MAX`）同一口径；越界的真相由服务器那 400 那一格钉住。

/** 内存里那一份 pending 编号（读回桥上那一份之前先问它）。 */
let pendingNonceInMemory: string | null = null

/**
 * 记下来"这一趟是我发起的"。传 `''` 是把这一趟作废（重发之前、或比对走过一次之后）。
 * 回的是真正记下来的那一枚，调用方拿它去拼发起 URL —— 中间不许有任何一次重新生成，
 * 否则发出去的和存下的不是同一枚，回来永远认不出。
 */
export async function beginLogin(nonce: string = newClientNonce()): Promise<string> {
  if (nonce === '') {
    pendingNonceInMemory = null
    await clearPendingLogin()
    return ''
  }
  pendingNonceInMemory = nonce
  // 桥不在就是"这一趟活不过应用被杀"，而那种现场本来也登不了录（`secureStoreAvailable()` 那道门）。
  await savePendingLogin(nonce)
  return nonce
}

/** 这一趟发出去的编号；内存那份空了就去桥上读（应用被系统回收过的那一路）。 */
export async function pendingNonce(): Promise<string | null> {
  if (pendingNonceInMemory !== null && pendingNonceInMemory !== '') return pendingNonceInMemory
  const fromStore = await readPendingLogin()
  if (fromStore !== null) pendingNonceInMemory = fromStore
  return fromStore
}

/**
 * 拒绝深链时给界面的那一句话。**必须是固定字符串**：那个 URL 是外部应用可以伪造的输入面，
 * 把提交上来的片段读进这句里，等于在登录屏上开一个注入面（口径 3）。
 */
export const handoffNotice = ref<string | null>(null)

const NOT_FROM_THIS_DEVICE = '这条登录回跳不是这台设备发起的，登录没有继续。请回到应用重新发起登录。'

/** 深链回跳里那三件凭据：形状的唯一来源是 core 的 `AuthHandoff`。 */
export type Handoff = AuthHandoff

export type Parsed = { ok: true; handoff: Handoff; clientNonce: string } | { ok: false; reason: string }

/**
 * 原生侧点小组件一行送回来的那条深链的落地位（Task 26c）。
 *
 * 为什么是一枚 ref 而不是"解析处直接 `router.replace`"：这一层没有路由也没有数据 ——
 * 冷启动 `drainLaunchUrl()` 那一刻 `wire()` 还没跑、库里一条都没有（真机格⑧ 红过的同一个时刻），
 * 当场跳只会落到「清单不存在或已被删除」。与 `ui.ts` 的 `pendingFocusAdd` 同一族纪律：
 * **登记一笔请求，由能兑现它的那一层取走**，装配层（`main.ts`）watch 这一枚与任务列表。
 *
 * 为什么任务深链**不需要** R-P3-W 那套编号比对：那条门防的是"把别人账号的会话塞进这台设备"；
 * 任务深链不带任何凭据，最坏后果是陌生人能让这台手机的应用跳到**这台设备自己数据里**的一个 id
 * （查不到就什么都不发生）。给它也加门，就要为一条导航多造一对状态，代价是真的、收益是零。
 */
export const taskLinkTarget = ref<string | null>(null)

/** 装配层注入的任务深链处理器（与 `setHandoffHandler` 同一形状：库没装载就不消费，请求留着）。 */
let onTaskLink: (() => void) | null = null

export function setTaskLinkHandler(fn: (() => void) | null): void {
  onTaskLink = fn
}

// 一条 `tupor://…` 深链的唯一解析口：`@tupor/core` 的 `parseDeeplink`（三端同一份手工拆串）。
// 这里保留这个名字是为了既有调用方与用例不用改 import；实现与拒收文案都只有那一份。
export const parseDeeplink = parseDeepLinkCore

/**
 * 只认 `tupor://auth`（同一条 scheme 的 `tupor://task/<id>` 分岔住在 `parseDeeplink`，同一个解析口）。
 *
 * **不许用 `new URL` 取 host**：见 `parseDeeplink` 头上那段 113/153 实测 —— 跨版本不可靠，
 * 按 `new URL` 的 host 判路由的写法单测全绿、真机上永远收不到凭据（这一格就是真机冒烟照出来的）。
 * 这一层只是旧合同的薄壳：登录回跳原样回 `{ok:true, handoff, clientNonce}`，
 * 其余形状（含任务深链）一律 `{ok:false, reason}` —— 任务链不是凭据交接，落到这里就是不算。
 */
export function parseAuthUrl(raw: string): Parsed {
  const link = parseDeeplink(raw)
  if (link.kind === 'auth') return { ok: true, handoff: link.handoff, clientNonce: link.clientNonce }
  return { ok: false, reason: link.kind === 'reject' ? link.reason : DEEP_LINK_BAD }
}

/**
 * 一次深链消费的结论（Task 26c 加了 `'task'` 那一档）。
 * 写成"一张可缺省的形状"而不是按 `status` 判别的 union：既有调用方（含 `native-login.test.ts` 全部格子）
 * 都是 `expect(r.status)…; expect(r.reason)…` 的**不收窄**读法，union 会把那几格在 `vue-tsc` 下打红 ——
 * 而为了迁就新档位去改既有断言，就是本仓禁止的"改弱"。
 */
export type ConsumeResult = {
  status: 'none' | 'invalid' | 'saved' | 'task'
  reason?: string
  /** 只有 `status === 'task'` 那一档带它；与 `tupor://task/` 后面的那一段逐字符相等。 */
  taskId?: string
}

/**
 * 把一条深链里的凭据落进 Keystore。**不**碰原生侧那条 intent（那是 `drainLaunchUrl` 的事）。
 *
 * 顺序是这一刀的牙：**先作废手里那一枚，再比对，不等就整条丢弃**。
 * 不许"照旧落 token 但记一句警告"（那是把受害者的设备登在别人账号上，还附上一条没人会看的警告）。
 *
 * 为什么不匹配时也照样作废（一个有意的、代价是"用户得多点一次登录"的决定）：
 * 编号是**走查询串**的（`/start?nonce=…` 会进浏览器历史与服务器访问日志），
 * 它不像 token 那样"只有发起的那台设备知道"。手里那一枚若能被陌生人撞一下就撞掉，
 * 攻击者反而多了一次机会；一次比对只值一次，认不出就整趟作废，重来必须重新点登录 —— 这是 fail closed。
 * 真正"用过即作废"的是认出来的那一枚（判据③）。
 */
export async function consumeAuthUrl(raw: string | null | undefined): Promise<ConsumeResult> {
  if (!raw) return { status: 'none' }
  const parsed = parseAuthUrl(raw)
  if (!parsed.ok) return { status: 'invalid', reason: parsed.reason }
  const expected = await pendingNonce()
  // 比对之前先把这一枚作废：放在后面的是"拒了但没作废"，同一枚编号还能再试一次。
  if (expected !== null) await beginLogin('')
  if (!nonceMatches(parsed.clientNonce, expected ?? '')) {
    handoffNotice.value = NOT_FROM_THIS_DEVICE
    return { status: 'invalid', reason: NOT_FROM_THIS_DEVICE }
  }
  if (!secureStoreAvailable()) {
    handoffNotice.value = null
    return { status: 'invalid', reason: '没有可用的安全存储，登录态没有保存' }
  }
  try {
    await saveSession(parsed.handoff.access, parsed.handoff.refresh)
  } catch {
    // 密钥库要设备先解锁才给主密钥（冷启动第一帧就可能撞上）。这一句中文是给界面看的，
    // 不是"那就存别处吧"—— 存别处就等于没有这道门。
    handoffNotice.value = '系统密钥库当前不可用，登录态没有保存（设备可能需要先解锁一次）'
    return { status: 'invalid', reason: handoffNotice.value }
  }
  handoffNotice.value = null
  return { status: 'saved' }
}

/**
 * 同一条深链只吃一次。这条去重**不是**洁癖：Capacitor 的 `notifyListeners` 第三个参数是
 * "retain"（本仓那两座桥都传的 true），它会把**监听器注册之前**发过的事件在注册那一刻一次补齐
 * （本机实测：注册时已经躺着 3 条，回调连吃 3 次），于是"冷启动 `getLaunchUrl()` 读到的那一条"
 * 与"`openUrl` 事件补发的同一条"会各自走一遍落盘。
 * 落同一对凭据本身是幂等的，但那条 URL 代表一次登录交接 —— 让它重复过一遍意味着
 * 登出之后还可能被补发的事件悄悄登回来（台账 §十五 记的就是这一格）。
 */
let lastConsumed: string | null = null

/** 交接成功之后要做的事（装配层注入：重新探身份 → 装配引擎 → 走回原路）。 */
let onHandoff: (() => Promise<void>) | null = null

export function setHandoffHandler(fn: (() => Promise<void>) | null): void {
  onHandoff = fn
}

/** 处理一条深链：去重 → 分岔（任务/凭据）→ 清原生侧那一条 → （可选）通知装配层。 */
async function deliver(raw: string | null | undefined, notify = true): Promise<ConsumeResult> {
  if (!raw) return { status: 'none' }
  if (raw === lastConsumed) return { status: 'none' }
  lastConsumed = raw
  const link = parseDeeplink(raw)
  if (link.kind === 'task') {
    // 任务深链：不碰编号、不碰 Keystore、不落任何凭据 —— 只做"登记一笔跳转请求"（见 `taskLinkTarget` 头上）。
    // 清原生侧那一条的纪律与凭据链同一份：躺在 intent 里就是下次冷启再跳一次没人要的地方。
    if (bridge) await bridge.clearLaunchUrl()
    taskLinkTarget.value = link.taskId
    if (onTaskLink) onTaskLink()
    return { status: 'task', taskId: link.taskId }
  }
  const result = await consumeAuthUrl(raw)
  if (bridge) await bridge.clearLaunchUrl()
  if (result.status === 'saved' && notify && onHandoff) await onHandoff()
  return result
}

/**
 * 取原生侧那一条并消费（**无论成败都清掉**，见口径 2）。
 * `notify` 默认开：冷启动那一条由装配层自己接着往下走（`main.ts` 里 probe → wire），
 * 不必在这里再探一次身份 —— 探两次就是装载两次、界面闪一次空态。
 */
export async function drainLaunchUrl(opts: { notify?: boolean } = {}): Promise<ConsumeResult> {
  if (!bridge) return { status: 'none' }
  const found = await bridge.getLaunchUrl()
  return deliver(found?.url ?? null, opts.notify ?? true)
}

/**
 * 原生登录的两条入口一次接好：
 * ① 注册 `openUrl` 监听（应用已在运行时，系统浏览器把深链送回来走这一条，需要通知装配层）；
 * ② 读冷启动那一条 intent（`load()` 抓的那个，装配层随后自然会 probe）。
 *
 * 先注册再 drain：`getLaunchUrl()` 与那条 retained 事件指向同一条 URL，有 `lastConsumed` 去重，
 * 谁先到都不影响"只落一次盘"；反过来（先 drain 后注册）在 drain 期间到达的新 intent
 * 会被漏到下一次冷启动，那是更难查的形状。
 */
export async function startNativeLogin(): Promise<ConsumeResult> {
  if (!bridge) return { status: 'none' }
  if (bridge.addListener) bridge.addListener('openUrl', (data) => { void deliver(data?.url ?? null) })
  return drainLaunchUrl({ notify: false })
}

/** 装配层与测试用：把"这一条吃过没有"清掉（换身份/登出之后要能重新吃）。 */
export function resetConsumedLink(): void {
  lastConsumed = null
}

/**
 * 发起登录：**先记下编号，再开登录页**，顺序反过来会在"编号还没存就回来了"的那一条路上
 * 把合法回跳拒掉（真机上浏览器接管得可以很快）。两次点按钮就是两趟登录：上一枚编号在这里
 * 被直接换掉，所以旧那条链就算被人再塞一次也不再算数。
 *
 * 两条通路（`DeepLinkBridge.openAuth` 在不在）：
 * ① **应用内 WebView**（新壳）：原生侧开窗走 SSO，回跳 URL 由它原样交回来；这里把它喂给
 *    `deliver()`（落 Keystore → 去重 → 通知装配层）。用户关窗 = `{url:null}` = 这一趟没成。
 * ② **系统浏览器**（旧壳回落）：`openExternal` 之后立即返回 `{ok:true}`，真正的回跳走
 *    `openUrl` 监听（`startNativeLogin` 装的那一条）。调用方拿到 `ok:true` 只代表"发出去了"。
 *
 * 返回 `{ok, reason}` 而不是抛：登录屏要把那句中文显示出来（`lib/auth-entry.ts` 是唯一调用方）。
 */
export async function openLoginPage(apiBase: string): Promise<AuthStartResult> {
  if (!bridge) return { ok: false, reason: '没有深链桥，登录发起不了' }
  const nonce = await beginLogin()
  const url = startLoginUrl(apiBase, nonce)

  if (bridge.openAuth) {
    let returned: string | null = null
    try {
      const r = await bridge.openAuth({ url })
      returned = r?.url ?? null
    } catch (e: unknown) {
      return { ok: false, reason: `没能打开登录页：${e instanceof Error ? e.message : String(e)}` }
    }
    if (!returned) return { ok: false, reason: '登录没有完成（登录页已关闭）。' }
    const result = await deliver(returned)
    if (result.status === 'saved') return { ok: true }
    if (result.status === 'invalid') return { ok: false, reason: result.reason ?? '登录回跳没有通过校验，请重新发起登录。' }
    return { ok: false, reason: '登录没有完成，请重试。' }
  }

  await bridge.openExternal({ url })
  return { ok: true }
}
