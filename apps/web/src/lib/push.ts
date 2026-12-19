import { api, serverMessage } from './api.js'
import { VAPID_PUBLIC_KEY } from '../env.js'

/**
 * 浏览器通知（Web Push）的订阅面（P3 批2 / spec §7.4）。
 *
 * 五条形状纪律，每条都有点名的受害者：
 *
 * 1. **订阅动作只在 Web 端做**：`serviceWorker.getRegistration()` → `pushManager.subscribe` →
 *    `POST /api/push/subscribe`。三步少任何一步都拿不到一条真订阅。用 `getRegistration()` 而不是
 *    `ready`：后者要等 SW 激活才落定，dev 那一站（`lib/sw.ts` 的 PROD 门不注册）会让界面永远停在
 *    "正在读取…" —— 一个没人能读出现场的 spinner 比一句"没装上外壳"糟。
 * 2. **apk 里一概不订阅**。判据是 `window.Capacitor` 在不在（2026-10-05 在模拟器里实测：apk 里
 *    `hasSW=true hasPush=false hasNotification=false` —— Service Worker 能注册，`PushManager` 与
 *    `Notification` 根本不存在，而 `window.Capacitor.Plugins` 确实挂着）。手机会响的原因是本机闹钟，
 *    不是推送；在这里订一条 WebView 永远收不到的订阅，等于在服务器上留一把没人能用的钥匙。
 *    ⚠ 这个判据目前**只住在本文件里**：跨包统一的 `isNativePlatform()` 今天不存在（`stores/data.ts`
 *    是车道 A 的文件），要不要搬、搬到哪一层，交控制器合并后裁决。
 * 3. **失败分三类给中文**（无权限 / 非安全上下文 / 浏览器不支持），外加两种本站自己造成的：
 *    没配公钥、订阅或总开关没打成。控制流只认 `reason` 这个字面量，界面只读 `message`（H5 同一条纪律）。
 * 4. **订阅成功不等于推送开好了**：服务器上还有一枚账号级总开关 `users.push_opt_in`（缺省 0），
 *    它不为真时 dispatcher 一条都不发。所以这一格把 `PATCH /api/me {push_opt_in}` 也算进"开启"这件事里，
 *    没打成就说没打成 —— 不许留一句"已开启"而实际什么都收不到。
 * 5. **不谎报实时**：本文件里没有任何一句"实时推送"。跨设备新建的提醒要等下一次打开应用才排得上
 *    （spec §7.1 下界第 ② 条），那句话由设置页负责说，不由这里负责。
 */

/** 这台设备"能不能开浏览器通知"的四档读数。 */
export type PushAvailability = 'ready' | 'native' | 'insecure' | 'unsupported'
/** 一次开/关动作的失败原因（`ready` 不是失败原因，所以从 `PushAvailability` 里排掉）。 */
export type PushFailure = Exclude<PushAvailability, 'ready'> | 'nokey' | 'denied' | 'failed'

/**
 * 四类用户看得见的中文。写在这里而不是散在模板里：同一件事在设置页与将来别处该是同一句话。
 * 判据是"下一步做什么"，不是"浏览器抛了什么"—— 后者现场只会变成一句 `AbortError`。
 */
export const PUSH_FAILURE_TEXT: Record<PushFailure, string> = {
  unsupported: '这台浏览器不支持网页通知（它没有 Service Worker 或没有 PushManager）；装到桌面后或换一台现代浏览器可以开',
  insecure: '当前页面不是安全上下文：只有 https 或 localhost 才允许订阅推送，请改用 https 访问本站',
  native: '应用内（apk）的提醒由手机自己的闹钟负责，不走浏览器通知，这里不需要开启',
  nokey: '本站没有配置推送公钥（VITE_VAPID_PUBLIC_KEY），浏览器通知暂时开不了',
  denied: '浏览器拒绝了通知权限：请在地址栏左侧的站点设置里允许「通知」，再回来点一次',
  failed: '订阅没有成功（推送服务或本站没有应答），稍后再试一次',
}

export type PushResult = { ok: true } | { ok: false; reason: PushFailure; message: string }

const failure = (reason: PushFailure, message?: string): PushResult =>
  ({ ok: false, reason, message: message ?? PUSH_FAILURE_TEXT[reason] })

interface PushSubscriptionJson {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

const asRecord = (v: unknown): Record<string, unknown> =>
  (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {})

/**
 * 浏览器交回来的那一份订阅（`PushSubscription#toJSON()`）的守卫。
 * 认不下来就是 `null`：宁可对一个没见过的形状说一句"订阅没有成功"，也不要 `POST` 上去半截凭据
 * —— 服务器的 `keysRejection` 会拒它，而那时界面上的中文来自服务器，用户读不出是自己这台设备的问题。
 */
function subscriptionJson(raw: unknown): PushSubscriptionJson | null {
  const o = asRecord(raw)
  const keys = asRecord(o['keys'])
  const endpoint = typeof o['endpoint'] === 'string' ? o['endpoint'] : ''
  const p256dh = typeof keys['p256dh'] === 'string' ? keys['p256dh'] : ''
  const auth = typeof keys['auth'] === 'string' ? keys['auth'] : ''
  if (endpoint === '' || p256dh === '' || auth === '') return null
  return { endpoint, keys: { p256dh, auth } }
}

/**
 * base64url → 字节。`atob` 只认标准 base64，所以先把 `-`/`_` 换回去、把 `=` 补齐。
 *
 * 底下那块缓冲显式 `new ArrayBuffer`：`PushSubscriptionOptionsInit#applicationServerKey` 要的是
 * `BufferSource`，而 TS 5.7 起 typed array 是泛型的（`Uint8Array<ArrayBufferLike>` 不再 assignable，
 * 因为里面可能是 `SharedArrayBuffer`）。不写返回类型标注、让它自己推出来，就正好是浏览器收得下那一枚。
 */
function base64UrlToBytes(value: string) {
  const normal = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
  const binary = atob(normal)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at)
  return bytes
}

/**
 * apk 判据（纪律 2）。只认 `window.Capacitor` 这一枚：它在 apk 的 WebView 里由 Capacitor 自己注入，
 * 在浏览器里不存在，而且不依赖任何本仓还没有的跨包函数。
 */
export function isNativeApp(): boolean {
  if (typeof window === 'undefined') return false
  return (window as unknown as { Capacitor?: unknown }).Capacitor !== undefined
}

/** `navigator.serviceWorker` 的真实读数（jsdom 里这个属性存在但值是 `undefined`，所以按值判不按 `'in'` 判）。 */
function swContainer(): ServiceWorkerContainer | null {
  if (typeof navigator === 'undefined') return null
  const raw: unknown = navigator.serviceWorker
  return typeof raw === 'object' && raw !== null ? raw as ServiceWorkerContainer : null
}

/** 这一台浏览器有没有 Push 订阅能力。 */
function pushManagerAvailable(): boolean {
  if (typeof window === 'undefined') return false
  return (window as unknown as { PushManager?: unknown }).PushManager !== undefined
}

/**
 * 四档读数的判定顺序是**有意的**：
 * `native` 最前（apk 连"要不要开"这个问题都不成立）；`insecure` 在 `unsupported` 之前
 * （http 访问时 Chrome 的 `navigator.serviceWorker` 也是没有的，但运维真正要改的是那个 http）。
 */
export function pushAvailability(): PushAvailability {
  if (isNativeApp()) return 'native'
  if (typeof window !== 'undefined' && window.isSecureContext === false) return 'insecure'
  if (swContainer() === null || !pushManagerAvailable()) return 'unsupported'
  return 'ready'
}

/**
 * 订阅这一步要用的公钥；读不出正确形状就返回 `null`（纪律：不许凭空造一枚让浏览器订出一条死订阅）。
 *
 * 形状判据与服务器那一头**同一条**（`apps/server/src/config.ts` 的 `isUncompressedP256Point`：
 * 65 字节且 `0x04` 开头），差别只在服务器那边是启动时的三枚键、这一边是构建期烤进来的一枚。
 * 为什么要在前端也判一次：形状不对时浏览器抛的是 `InvalidStateError`，界面只会得到一句
 * "订阅没有成功"，而真正要改的是运维的 `.env` —— 这一句 `nokey` 才是说给同一个人听的。
 */
function applicationServerKey() {
  const trimmed = VAPID_PUBLIC_KEY.trim()
  if (trimmed === '') return null
  try {
    const bytes = base64UrlToBytes(trimmed)
    if (bytes.length !== 65 || bytes[0] !== 0x04) return null
    return bytes
  } catch {
    // 公钥被写成别的形态（十六进制、PEM）时 `atob` 会抛或解出别的长度：那同样是"没配好"，不是"浏览器不支持"。
    return null
  }
}

/**
 * 拿到这一页当前的 SW registration，没有就回 `null`。
 *
 * 为什么用 `getRegistration()` 而不是 `ready`：`ready` 只在 SW **已经激活并接管**时才落定，
 * 而 dev 现场（`lib/sw.ts` 的 PROD 门不注册）那条 Promise 会永远挂着 —— 界面上就是
 * 一格停在"正在读取…"、点下去停在"正在开启…"的按钮，永远不动。
 * 这一格宁可当场说一句"外壳还没装上"，也不要一个没人能读出现场的 spinner。
 */
async function registrationOrNull(container: ServiceWorkerContainer): Promise<ServiceWorkerRegistration | null> {
  try {
    // lib.dom 把这一枚声明成 `ServiceWorkerRegistration | undefined`（Chrome 实际给的是 `null`），
    // 所以这里收成一个形状：本层只往下传 `| null`，界面上不必再分辨两种"没有"。
    return await container.getRegistration() ?? null
  } catch {
    return null
  }
}

/** 浏览器把权限判成"绝不"了没有（`Notification` 在 apk 与老浏览器里根本不存在，所以整句要防）。 */
function permissionDenied(): boolean {
  return typeof Notification !== 'undefined' && Notification.permission === 'denied'
}

/** 把 `PushManager.subscribe` 抛出来的东西读成一个 `reason`。 */
function reasonOf(e: unknown): PushFailure {
  const name = e instanceof DOMException ? e.name : ''
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'AbortError') return 'denied'
  return 'failed'
}

/**
 * 设置页那一格读的当前状态：`availability` 决定这一格整块怎么摆，`subscribed` 决定按钮是
 * 「开启」还是「关闭」。已开启的判据是浏览器手上真有一条订阅，不是 localStorage 里的一句话。
 */
export async function readPushStatus(): Promise<{ availability: PushAvailability; subscribed: boolean }> {
  const availability = pushAvailability()
  if (availability !== 'ready') return { availability, subscribed: false }
  const container = swContainer()
  if (container === null) return { availability: 'unsupported', subscribed: false }
  const registration = await registrationOrNull(container)
  if (registration === null) return { availability, subscribed: false }
  try {
    return { availability, subscribed: (await registration.pushManager.getSubscription()) !== null }
  } catch {
    // 拿不到就当"未开启"：界面上那一格宁可少说一句，也不要停在"正在读取…"永远不动。
    return { availability, subscribed: false }
  }
}

/** 开启失败时那句"外壳还没装上"：不是能力问题（`availability` 已经是 ready），是这一页没注册 SW。 */
const NO_REGISTRATION = '这个页面还没有装上本站的离线外壳（Service Worker），请用生产构建打开、或先把本站装到桌面后再试'

/**
 * 开启：订阅 → 上报服务器 → 打开账号总开关。三步都成才算成（纪律 4）。
 */
export async function enableBrowserNotifications(): Promise<PushResult> {
  const availability = pushAvailability()
  if (availability !== 'ready') return failure(availability)
  const key = applicationServerKey()
  if (key === null) return failure('nokey')
  if (permissionDenied()) return failure('denied')
  const container = swContainer()
  if (container === null) return failure('unsupported')

  let subscription: PushSubscription
  try {
    const registration = await registrationOrNull(container)
    if (registration === null) return failure('failed', NO_REGISTRATION)
    const existing = await registration.pushManager.getSubscription()
    subscription = existing ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  } catch (e: unknown) {
    const reason = reasonOf(e)
    return failure(reason, reason === 'denied' ? undefined : `${PUSH_FAILURE_TEXT.failed}（浏览器这一侧没有给出订阅）`)
  }

  const payload = subscriptionJson(subscription.toJSON())
  if (payload === null) return failure('failed', `${PUSH_FAILURE_TEXT.failed}（浏览器给出的订阅形状本站认不出来）`)
  const reported = await api('/api/push/subscribe', { method: 'POST', body: payload }).catch(() => null)
  if (reported === null) return failure('failed')
  if (reported.status !== 200) {
    // 服务器的中文优先：那句话说的是本站的规矩（订阅上限、地址不合法），本站比浏览器懂。
    return failure('failed', serverMessage(reported.body) ?? PUSH_FAILURE_TEXT.failed)
  }
  const armed = await api('/api/me', { method: 'PATCH', body: { push_opt_in: true } }).catch(() => null)
  if (armed === null || armed.status !== 200) {
    return failure('failed', '浏览器这边已经订上了，但账号上的推送总开关没打开，所以现在什么都收不到；稍后请再点一次')
  }
  return { ok: true }
}

/**
 * 关闭：浏览器那边退订 → 通知服务器删掉那条订阅 → 把总开关关掉。
 * 三条都不许"顺手报错"：用户点「关闭」时手上往往正是一条已经失效的订阅（推送服务回过 410），
 * 那时 `unsubscribe()` 回 false、`POST /api/push/unsubscribe` 也照旧幂等地回 ok。
 */
export async function disableBrowserNotifications(): Promise<PushResult> {
  const availability = pushAvailability()
  if (availability === 'native') return failure('native')
  if (availability !== 'ready') return failure(availability)
  const container = swContainer()
  if (container === null) return failure('unsupported')
  try {
    const registration = await registrationOrNull(container)
    const subscription = registration === null ? null : await registration.pushManager.getSubscription()
    if (subscription !== null) {
      const payload = subscriptionJson(subscription.toJSON())
      await subscription.unsubscribe()
      if (payload !== null) await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: payload.endpoint } }).catch(() => null)
    }
  } catch {
    // 浏览器这一侧退不掉仍然要继续往下走：总开关关掉之后服务器一条都不发，那是更硬的那一层保证。
  }
  const off = await api('/api/me', { method: 'PATCH', body: { push_opt_in: false } }).catch(() => null)
  if (off === null || off.status !== 200) {
    return failure('failed', '浏览器这边已经退订，但账号上的推送总开关没能关掉；请稍后再试一次')
  }
  return { ok: true }
}
