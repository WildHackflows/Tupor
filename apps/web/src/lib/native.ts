/**
 * 桌面壳的信号（P2 Task 5）。
 *
 * 判定只认 preload 注入的那一个对象，**不认 userAgent**（Electron 的 UA 里写 `Electron/x.y.z` 是默认行为，
 * 但它既可改又可被别的 Chromium 系壳撞名；而 `window.__tuporDesktop` 是我们自己那一扇窗独有的东西）。
 *
 * 这份产物的第一约束是"一份 dist 两端用"：桌面不另开一条构建，所以这里必须是运行时探测，
 * 不能是 `import.meta.env` 那种构建期烤死的开关（`env.ts` 那一族只有 SSO 两项，别再往里加）。
 */
/** 主进程与渲染进程之间的提醒排期项（与 `apps/desktop/src/ipc.ts` 的 `ScheduleItem` 同形）。 */
export interface DesktopScheduleItem {
  key: string
  at: number
  title: string
  body: string
  taskId: string
}

/** 「发起一次登录」的结果：`ok:false` 时 `reason` 是一句可以直接显示的中文。 */
export interface AuthStartResult {
  ok: boolean
  reason?: string
}

export interface DesktopFacade {
  platform: 'windows'
  /** 部署站的 origin：登录那一跳的 `redirect_uri` 必须以它开头（WildAccount 按 `startsWith` 比对注册前缀）。 */
  webOrigin: string
  appVersion: string
  /**
   * 应用内登录（P2 登录卡死的修复）：主进程开一扇自己的窗口走 SSO，在窗口里拦下
   * `tupor://auth#…` 回跳并把凭据落进主进程的加密凭据库；**不调 `shell.openExternal`**，
   * 也不依赖 `tupor://` 协议键是否注册。
   *
   * 旧 preload 没有这一枚：那时它是 `undefined`，调用方（`lib/auth-entry.ts`）据此报一句
   * "请更新桌面版"，**不**回落到会卡死的系统浏览器那条路。
   */
  startLogin?: () => Promise<AuthStartResult>
  /**
   * 三个可选能力（P2 批 4）：壳没装新版 preload 时它们缺席，Web 端行为一字不变。
   * `onQuickAddText` 接小窗递来的一行文字；`scheduleReminders` 全量替换排期；
   * `onReminderFired` 收回执（渲染进程据此写 `notified_keys`）。
   */
  onQuickAddText?: (callback: (payload: { text: string }) => void) => void
  scheduleReminders?: (items: readonly DesktopScheduleItem[]) => void
  onReminderFired?: (callback: (key: string) => void) => void
  /** 任务深链（点通知/小组件跳到某条任务）：主进程经 IPC 递来 `{ taskId }`。 */
  onFocusTask?: (callback: (payload: { taskId: string }) => void) => void
}

const ORIGIN = /^https?:\/\/[^/\s]+$/

/** 不是桌面壳、或壳给的信号不完整（缺 origin / origin 不是个 URL）都返回 null：Web 端行为一字不变。 */
export function desktopFacade(): DesktopFacade | null {
  const raw = (globalThis as { __tuporDesktop?: unknown }).__tuporDesktop
  if (typeof raw !== 'object' || raw === null) return null
  const d = raw as Record<string, unknown>
  if (d.platform !== 'windows') return null
  // 先剪尾斜杠再验形状：`https://site/` 这种写法在 env 与文档里都出现过，拒掉它等于把可用配置说成没有壳。
  const trimmed = typeof d.webOrigin === 'string' ? d.webOrigin.replace(/\/+$/, '') : ''
  const webOrigin = ORIGIN.test(trimmed) ? trimmed : null
  if (webOrigin === null) return null
  const appVersion = typeof d.appVersion === 'string' ? d.appVersion : ''
  const facade: DesktopFacade = { platform: 'windows', webOrigin, appVersion }
  // `exactOptionalPropertyTypes` 下不能把 `T | undefined` 赋给可选字段 `T`：先收窄再赋值。
  const startLogin = d.startLogin
  if (typeof startLogin === 'function') facade.startLogin = startLogin as () => Promise<AuthStartResult>
  const quickAdd = d.onQuickAddText
  if (typeof quickAdd === 'function') facade.onQuickAddText = quickAdd as (callback: (payload: { text: string }) => void) => void
  const schedule = d.scheduleReminders
  if (typeof schedule === 'function') facade.scheduleReminders = schedule as (items: readonly DesktopScheduleItem[]) => void
  const fired = d.onReminderFired
  if (typeof fired === 'function') facade.onReminderFired = fired as (callback: (key: string) => void) => void
  const focusTask = d.onFocusTask
  if (typeof focusTask === 'function') facade.onFocusTask = focusTask as (callback: (payload: { taskId: string }) => void) => void
  return facade
}

/** 只问一句话：我是不是跑在原生壳里。SW 注册那一道门用它。 */
export const inNativeShell = (): boolean => desktopFacade() !== null

/**
 * 桌面壳发起登录的那一跳：**导航到部署站的 `/auth/native/start`**，由服务器签一次性 state
 * 再 302 去认证中心；回跳经 `tupor://auth#…` 交给主进程。
 *
 * 为什么不是壳里直接拼 `/authorize`：壳的 origin 是 `app://tupor`，WildAccount 的 `redirect_uri`
 * 只认注册过的那一个 https 前缀；而 `state` 必须由服务器签名（P3 的 R-P3-W），端上自己造一枚
 * 只是"看起来有"，服务器不认。编号由主进程在拦下这一跳时生成并落盘，渲染进程拿不到也不必拿。
 */
export const desktopStartLoginUrl = (facade: DesktopFacade): string => `${facade.webOrigin}/auth/native/start`
