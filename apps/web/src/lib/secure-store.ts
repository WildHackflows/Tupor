/**
 * 会话凭据的落点：原生模式下只能进 Android 系统密钥库（`TuporSecureStore` 插件），
 * **永远不进 localStorage / IndexedDB / 快照文件**（spec R-P3-2）。
 *
 * 为什么这一层薄到只有"取插件 + 转发 + 一个内存镜像"：
 * - `packages/core/src/api/client.ts` 的 `authToken?: () => string | null` 是**同步**契约
 *   （每次请求现场取一次）。异步的 Keystore 读法满足不了它，所以冷启动时先 `loadIntoMemory()`
 *   灌一次，之后请求路径只读内存镜像 —— 少这一步的症状是"深链登录看着成功了，其实每个请求
 *   都拿不到 token，401 循环"（计划 R-P3-A2 点名过这一格）。
 * - Web 模式（同源部署）根本不走这里：凭据在 httpOnly cookie 里，前端 JS 从头到尾读不到。
 *   所以这个模块在浏览器里所有方法都是 no-op + 一次断言，而不是"降级到 localStorage"。
 */

type StoreBridge = {
  get: (a: { key: string }) => Promise<{ value?: string | null }>
  /** value 传 null 会被原生直接 reject（删除是 remove 的活），所以这里只收字符串。 */
  set: (a: { key: string; value: string }) => Promise<void>
  remove: (a: { key: string }) => Promise<void>
  clear: () => Promise<void>
  has: (a: { key: string }) => Promise<{ value?: boolean }>
  keys: () => Promise<{ keys?: string[] }>
}

export const ACCESS_KEY = 'tupor.access_token'
export const REFRESH_KEY = 'tupor.refresh_token'

/**
 * 这一趟登录的编号（计划 R-P3-W §3.4：端上生成 → 本地暂存 → 回来比对 → 用过即作废）。
 *
 * 为什么它和凭据走**同一座桥**而不是别处：浏览器那一趟里应用可能被系统回收，
 * 编号一旦只在内存里，回来时就"没有可比对的值"，而那个分支必须是拒绝而不是放行
 * （放行的话就等于洞还在）。它不是凭据 —— 泄露它不能换到任何 token，
 * 所以落进 Keystore 只是为了"认得出自己"，不需要像 AT/RT 那样防读。
 */
export const PENDING_LOGIN_KEY = 'tupor.pending_login_nonce'

/**
 * Java 侧 `@CapacitorPlugin(name = ...)` 的那串，TS 与 Java 各写一份、改一边不改另一边就是
 * "原生模式下插件永远取不到"。所以它导出成一个常量，用例里拿它去比对源码。
 */
export const PLUGIN_NAME = 'TuporSecureStore'

/** 深链那一跳之后由 auth-callback 调；测试里注入假桥也走这里。 */
let bridge: StoreBridge | null = null

function globalScope(): Record<string, unknown> {
  return globalThis as unknown as Record<string, unknown>
}

/** 原生模式判据：apk 的 WebView 里 `window.Capacitor.Plugins` 实测存在（R-P3-T 第 12 格）。 */
export function isNativePlatform(): boolean {
  // 2026-11-08 现场：web 端登录被弹回“这个安装包没有配置 API 地址”。
  // 根因是 `@capacitor/core` 在**浏览器**里也会挂一个 `window.Capacitor`（Plugins 是空对象），
  // 旧判据只看 `Plugins` 存在，于是把普通网页当成了原生壳。Capacitor 自己的
  // `isNativePlatform()`/`getPlatform()` 才是唯一权威；没有这两个方法时才回落到旧形状。
  const cap = globalScope()['Capacitor'] as {
    Plugins?: Record<string, unknown>
    isNativePlatform?: () => boolean
    getPlatform?: () => string
  } | undefined
  if (!cap) return false
  // 真 `@capacitor/core`（含浏览器）一定有这个方法：以它为准。
  // 测试/旧壳只挂 `Plugins` 时没有这个方法，按旧形状认成原生。
  if (typeof cap.isNativePlatform === 'function') return cap.isNativePlatform()
  return Boolean(cap.Plugins)
}

export function attachSecureStore(b: StoreBridge | null): void {
  bridge = b
}

/** 真从系统里取那枚桥；取不到就是"原生但插件没注册"，这是故障不是降级理由。 */
export function useNativeSecureStore(): boolean {
  if (!isNativePlatform()) return false
  const cap = globalScope()['Capacitor'] as { Plugins?: Record<string, unknown> }
  const raw = cap?.Plugins?.[PLUGIN_NAME] as StoreBridge | undefined
  if (!raw) throw new Error('原生模式下没有拿到 ' + PLUGIN_NAME + ' 插件，登录态无法保存')
  attachSecureStore(raw)
  return true
}

export function secureStoreAvailable(): boolean {
  return bridge !== null
}

/** 内存镜像：只服务 `authToken()` 那个同步读点，不落任何持久存储。 */
let accessToken: string | null = null
let refreshToken: string | null = null

export async function saveSession(access: string, refresh: string): Promise<void> {
  if (!bridge) throw new Error('没有可用的安全存储，登录态没有保存')
  await bridge.set({ key: ACCESS_KEY, value: access })
  await bridge.set({ key: REFRESH_KEY, value: refresh })
  accessToken = access
  refreshToken = refresh
}

/** 冷启动灌一次；成功之前所有请求都按"未登录"处理，不发一发没有凭据的 fetch。 */
export async function loadIntoMemory(): Promise<boolean> {
  if (!bridge) return false
  const a = await bridge.get({ key: ACCESS_KEY })
  const r = await bridge.get({ key: REFRESH_KEY })
  accessToken = a.value ?? null
  refreshToken = r.value ?? null
  return accessToken !== null && refreshToken !== null
}

export function peekAccess(): string | null {
  return accessToken
}

export function peekRefresh(): string | null {
  return refreshToken
}

/** 登出：清凭据也清内存镜像（顺序反过来会留下"读得到但库里没有"的那半小时）。 */
export async function wipeSession(): Promise<void> {
  accessToken = null
  refreshToken = null
  if (bridge) await bridge.clear()
}

/**
 * 存这一趟登录的编号。桥不在时回 `false` 而不是抛 —— 这一件事的失败面是"应用被杀之后认不出自己"，
 * 而那条路的处置是**拒绝深链**（fail closed），不是换地方存；
 * 至于"桥不在"本身，`consumeAuthUrl` 那道 `secureStoreAvailable()` 的门早就把登录这一跳拒了，
 * 这里再抛一次只会把那句中文换成一句堆栈。
 */
export async function savePendingLogin(nonce: string): Promise<boolean> {
  if (!bridge) return false
  await bridge.set({ key: PENDING_LOGIN_KEY, value: nonce })
  return true
}

/** 读回那枚编号（冷启动内存空了的那一路靠它认出自己）。 */
export async function readPendingLogin(): Promise<string | null> {
  if (!bridge) return null
  const found = await bridge.get({ key: PENDING_LOGIN_KEY })
  return typeof found?.value === 'string' && found.value.length > 0 ? found.value : null
}

/** 用过即作废：比对走过一次就把桥上与内存里的那份一起抹掉。 */
export async function clearPendingLogin(): Promise<void> {
  if (!bridge) return
  await bridge.remove({ key: PENDING_LOGIN_KEY })
}
