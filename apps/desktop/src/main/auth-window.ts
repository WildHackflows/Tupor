import { randomBytes } from 'node:crypto'
import type { Tokens } from './token-vault.js'
import { parseDeepLink, nonceMatches, startLoginUrl } from './deep-link.js'

/**
 * 应用内登录窗口（桌面端「安装后点登录整窗卡死」的修复，也是「鉴权整合进软件内」的落点）。
 *
 * ## 为什么不再把系统浏览器交出去
 *
 * 旧链路是：渲染进程 `location.href = <部署站>/auth/native/start` → 主进程 `will-navigate` 拦下 →
 * `shell.openExternal` 打开系统浏览器 → 登录完 302 到 `tupor://auth#…` → 靠 **Windows 协议注册**
 * 把深链送回应用。两处都可能坏，而且坏法都很难查：
 *
 * ① `shell.openExternal` 在 Windows 上走 `ShellExecuteW`，它由**主进程 UI 线程**执行；默认浏览器
 *    关联损坏、被 UWP/安全软件接管、或系统正在弹「你要如何打开」时，这一次调用会一直不返回 ——
 *    整个窗口因此点不动（现场就是"点登录之后应用卡死"，日志里一句真话都没有）。
 * ② `tupor://` 协议键此前**从未注册过**（`electron-builder.yml` 没有 `protocols:`，主进程也没调
 *    `setAsDefaultProtocolClient`）。开发/冒烟看不出来，因为 `tools/smoke-desktop.mjs` 是直接用
 *    argv 把深链塞给第二个实例的；装到用户机器上，浏览器那条 302 找不到处理程序，凭据永远回不来。
 *
 * 现在这一条链路是：主进程自己开一扇 `BrowserWindow` 走 SSO；服务器的 302 响应在
 * `webRequest.onHeadersReceived` 里被看见（Location 以 `tupor://auth` 开头）→ 取消这一跳、
 * 校验编号、把凭据写进加密凭据库、关窗。**不碰 shell、不依赖协议注册、不经过任何外部应用。**
 *
 * ## 三层拦截，谁先到谁生效
 *
 * 1. `onHeadersReceived`：最可靠的一层 —— 302 的响应头一定经过这里；
 * 2. `will-redirect` / `will-navigate`：服务端跳转与页面脚本跳转的兜底；
 * 3. `did-fail-load`：某些 Chromium 版本会把非 http(s) 的跳转记成一次失败加载。
 *
 * 三层都只认**同一个判据**：这一条 URL 能不能被 `parseDeepLink` 读成一次凭据交接，并且回显的
 * 编号与主进程刚才存下的那一枚相等。编号对不上就整条丢弃（fail closed）—— 那是"把别人账号的
 * 会话塞进这台机器"的唯一入口。
 *
 * ## 窗口的安全形状
 *
 * 独立 session 分区（`persist:tupor-auth`，见调用点）：认证中心的 cookie 与主窗口的 `app://tupor`
 * 完全隔离；`nodeIntegration:false`、`contextIsolation:true`、`sandbox:true`、无 preload；
 * 新窗口一律拒绝（`setWindowOpenHandler` 回 `deny`）—— 登录链只需要一跳，弹窗不是它的一部分。
 *
 * 本文件不 import electron：`AuthWindowLike` 是结构接口，`test/auth-window.test.ts` 用假窗口
 * 就能把三层拦截、编号比对、关窗/超时都跑一遍（真窗口只有 `smoke:desktop` 能验）。
 */

/** 应用内登录的结果（与 `ipc.ts` / web 的 `AuthStartResult` 同形）。 */
export interface AuthStartResult {
  ok: boolean
  reason?: string
}

/** 主进程里这一趟登录的编号簿（`pending-login.ts` 的 `PendingLogin` 的子集）。 */
export interface PendingNonceStore {
  save: (nonce: string) => void
  /** 读一次并作废：比对只值一次（认不出就整趟重来）。 */
  take: (now?: number) => string | null
}

/** 窗口需要的最小形状：测试用假窗口实现它，生产是 Electron 的 `BrowserWindow`。 */
export interface AuthWindowLike {
  webContents: {
    /** 监听器按 Electron 的事件签名收参数；测试与生产都只用到前两三个。 */
    on(event: string, listener: (...args: never[]) => void): void
    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void
    session: {
      webRequest: {
        onHeadersReceived(listener: (details: ResponseDetails, callback: (response: { cancel?: boolean }) => void) => void): void
      }
    }
  }
  on(event: 'closed', listener: () => void): void
  loadURL(url: string): Promise<void>
  close(): void
  isDestroyed(): boolean
  focus?(): void
}

export interface ResponseDetails {
  url: string
  statusCode: number
  responseHeaders?: Record<string, string[] | undefined>
}

export interface AuthWindowDeps {
  makeWindow: () => AuthWindowLike
  /** 服务器 origin（`apiBase`）。用函数而不是值：设置页改完地址之后下一次登录要跟上。 */
  apiBase: () => string
  pending: PendingNonceStore
  saveTokens: (tokens: Tokens) => boolean
  log: (line: string) => void
  now: () => number
  /** 这一趟登录的上界。缺省 10 分钟，与服务器那枚一次性 state 的 TTL 同一档。 */
  timeoutMs?: number
}

export interface AuthWindowController {
  /** 开一扇登录窗口并等它走完。同一时刻只允许一趟：重复点登录拿到的是同一份 promise。 */
  start: () => Promise<AuthStartResult>
  /** 退出/关闭应用时收掉还开着的窗口（会以"没有完成"落定那一趟）。 */
  close: () => void
}

const AUTH_PREFIX = 'tupor://auth'
const DEFAULT_TIMEOUT_MS = 10 * 60_000
const CLOSED_REASON = '登录窗口已关闭，登录没有完成。'
const TIMEOUT_REASON = '登录窗口开了太久（超过 10 分钟），这一趟已作废。请重新发起登录。'
const BAD_HANDOFF = '登录回跳没有通过校验（编号对不上或凭据读不出来），这一趟已作废。请重新发起登录。'

/** 响应头名大小写在 Chromium 里不保证：按小写比对，值取第一条。 */
export function headerValue(headers: ResponseDetails['responseHeaders'], name: string): string | null {
  if (headers === undefined) return null
  const wanted = name.toLowerCase()
  for (const [key, values] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue
    // Electron 的契约是 `string[]`；老版本/别的适配层给过裸字符串，这里两种都认。
    const first = Array.isArray(values) ? values[0] : values
    return typeof first === 'string' && first.length > 0 ? first : null
  }
  return null
}

/** 3xx 的 Location 是否就是那条登录交接（只认前缀，片段由 `parseDeepLink` 读）。 */
export function authRedirectOf(details: ResponseDetails): string | null {
  if (details.statusCode < 300 || details.statusCode > 399) return null
  const location = headerValue(details.responseHeaders, 'location')
  return location !== null && location.startsWith(AUTH_PREFIX) ? location : null
}

/**
 * 编号生成：与 `deep-link.ts` 的 `newClientNonce()` 同一形状（16 字节 base64url）。
 * 生产与深链登录共用同一个字符集与长度；测试可以用 `setNonceFactoryForTests` 固定它。
 */
let nonceFactory: () => string = () => randomBytes(16).toString('base64url')

export function setNonceFactoryForTests(factory: (() => string) | null): void {
  nonceFactory = factory ?? ((): string => randomBytes(16).toString('base64url'))
}

export function createAuthWindow(deps: AuthWindowDeps): AuthWindowController {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let active: { promise: Promise<AuthStartResult>; cancel: () => void } | null = null

  /**
   * 跑一趟登录。`done` 只会被调用一次（内部 `settled` 守卫）；返回的 `cancel` 用于应用退出时
   * 把还开着的窗口按"没有完成"收掉。
   */
  const run = (done: (result: AuthStartResult) => void): (() => void) => {
    let settled = false
    let win: AuthWindowLike | null = null
    let timer: ReturnType<typeof setTimeout> | null = null

    const settle = (result: AuthStartResult): void => {
      if (settled) return
      settled = true
      if (timer !== null) { clearTimeout(timer); timer = null }
      const doomed = win
      win = null
      if (doomed !== null && !doomed.isDestroyed()) {
        try { doomed.close() } catch (e: unknown) { deps.log(`登录窗口关不掉（${String(e)}）：它会被进程退出一起带走。`) }
      }
      done(result)
    }

    const finish = (raw: string): void => {
      const link = parseDeepLink(raw)
      if (link.kind !== 'auth') {
        deps.log('登录回跳读不出凭据，这一趟作废。')
        settle({ ok: false, reason: BAD_HANDOFF })
        return
      }
      const expected = deps.pending.take(deps.now())
      if (!nonceMatches(link.clientNonce, expected)) {
        deps.log('登录回跳的编号与本机发起的那一趟对不上号（或已超过 10 分钟），整条丢弃。')
        settle({ ok: false, reason: BAD_HANDOFF })
        return
      }
      const saved = deps.saveTokens({
        access: link.handoff.access,
        refresh: link.handoff.refresh,
        expiresAt: deps.now() + link.handoff.expiresIn * 1000,
      })
      if (!saved) {
        // 落不了盘就等于"这次登录下一次启动就没了"。报成功再让渲染进程 reload 的现场是
        // "登录了一下，又回到登录屏，一句原因都没有" —— 宁可当场说清楚。
        deps.log('会话凭据没能加密落盘，这一趟按失败处理')
        settle({ ok: false, reason: '会话凭据没能安全保存（系统凭据服务不可用），请重试。' })
        return
      }
      settle({ ok: true })
    }

    try {
      win = deps.makeWindow()
    } catch (e: unknown) {
      deps.log(`登录窗口开不出来：${String(e)}`)
      settle({ ok: false, reason: '登录窗口打不开，请重试或更新桌面版。' })
      return () => undefined
    }

    const wc = win.webContents
    // 第 1 层：302 的响应头。取消这一跳之后 Chromium 不会再尝试打开 `tupor://`。
    wc.session.webRequest.onHeadersReceived((details, callback) => {
      const handoff = authRedirectOf(details)
      if (handoff === null) { callback({}); return }
      deps.log('在响应头里拦到登录回跳，这一跳不再交给系统。')
      callback({ cancel: true })
      finish(handoff)
    })
    // 第 2 层：导航事件（页面脚本跳转 / 服务端跳转）。
    // 非 http(s) 且不是那条交接的跳转一律拦下：登录页是外部内容，它不该有能力把应用带去
    // `file://` / `content://` / 别的自定义协议 —— 那等于给认证页开了一个"唤起本机任意程序"的口子。
    const onNav = (event: { preventDefault: () => void }, url: string): void => {
      if (url.startsWith(AUTH_PREFIX)) {
        event.preventDefault()
        finish(url)
        return
      }
      if (!/^https?:/i.test(url)) {
        event.preventDefault()
        deps.log(`登录窗口拦下一次非 http(s) 跳转：${url.slice(0, 120)}`)
      }
    }
    wc.on('will-navigate', (onNav as unknown as (...args: never[]) => void))
    wc.on('will-redirect', (onNav as unknown as (...args: never[]) => void))
    // 第 3 层：某些版本把它记成一次失败加载。
    wc.on('did-fail-load', ((_event: unknown, _code: number, _desc: string, url: string) => {
      if (typeof url === 'string' && url.startsWith(AUTH_PREFIX)) finish(url)
    }) as (...args: never[]) => void)
    // 登录只需要一跳：弹窗一律拒绝（并留一句日志，免得"点了没反应"又变成无头案）。
    wc.setWindowOpenHandler(({ url }) => {
      deps.log(`登录窗口里的一次弹窗被拒：${url.slice(0, 120)}`)
      return { action: 'deny' }
    })

    win.on('closed', () => {
      if (settled) return
      deps.log('登录窗口被关掉了，这一趟没有完成。')
      settle({ ok: false, reason: CLOSED_REASON })
    })

    timer = setTimeout(() => {
      deps.log('登录窗口超时，这一趟作废。')
      settle({ ok: false, reason: TIMEOUT_REASON })
    }, timeoutMs)

    const nonce = nonceFactory()
    deps.pending.save(nonce)
    const url = startLoginUrl(deps.apiBase(), nonce)
    // 这一行是"登录到底发出去没有"的唯一现场证据（冒烟工具也从这里读编号）。
    deps.log(`应用内登录窗口打开：${url}`)
    win.loadURL(url).catch((e: unknown) => {
      deps.log(`登录页打不开（${url}）：${String(e)}`)
      settle({ ok: false, reason: '登录页打不开，请检查网络后重试。' })
    })
    win.focus?.()

    return (): void => { settle({ ok: false, reason: CLOSED_REASON }) }
  }

  const start = (): Promise<AuthStartResult> => {
    if (active !== null) return active.promise
    let settleOuter!: (result: AuthStartResult) => void
    const promise = new Promise<AuthStartResult>((resolve) => { settleOuter = resolve })
    const entry = { promise, cancel: (): void => undefined }
    active = entry
    const cancel = run((result) => {
      if (active === entry) active = null
      settleOuter(result)
    })
    entry.cancel = cancel
    return promise
  }

  return {
    start,
    close: () => {
      const current = active
      active = null
      current?.cancel()
    },
  }
}
