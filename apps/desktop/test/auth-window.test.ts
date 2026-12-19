import { afterEach, describe, expect, it } from 'vitest'
import {
  authRedirectOf, createAuthWindow, headerValue, setNonceFactoryForTests,
  type AuthWindowLike, type PendingNonceStore, type ResponseDetails,
} from '../src/main/auth-window.js'
import type { Tokens } from '../src/main/token-vault.js'

/**
 * 应用内登录窗口的纯逻辑（`auth-window.ts`）。
 *
 * 真窗口只有 `smoke:desktop` 能验（要 GUI）；这一批钉的是三层拦截的**判据**与
 * "编号对不上就整条丢弃"这条安全线 —— 它们全是纯逻辑，用假窗口就能红。
 */

const NOW = 1_700_000_000_000
const NONCE = 'fixed-nonce-0000000000'
const HANDOFF = (state = NONCE): string =>
  `tupor://auth#access_token=at-sentinel&refresh_token=rt-sentinel&expires_in=900&state=${state}`

type NavListener = (event: { preventDefault: () => void }, url: string) => void
type FailListener = (event: unknown, code: number, desc: string, url: string) => void
type HeadersListener = (details: ResponseDetails, cb: (r: { cancel?: boolean }) => void) => void

/** 假窗口：把主进程会挂上去的监听器都留在手里，测试可以按真事件的顺序喂它。 */
class FakeWindow implements AuthWindowLike {
  readonly loaded: string[] = []
  readonly nav: NavListener[] = []
  readonly redirect: NavListener[] = []
  readonly fail: FailListener[] = []
  headers: HeadersListener | null = null
  windowOpenHandler: ((d: { url: string }) => { action: 'deny' | 'allow' }) | null = null
  closedCb: (() => void) | null = null
  destroyed = false
  closeCalls = 0

  webContents = {
    on: (event: string, listener: (...args: never[]) => void): void => {
      const fn = listener as unknown
      if (event === 'will-navigate') this.nav.push(fn as NavListener)
      else if (event === 'will-redirect') this.redirect.push(fn as NavListener)
      else if (event === 'did-fail-load') this.fail.push(fn as FailListener)
    },
    setWindowOpenHandler: (handler: (d: { url: string }) => { action: 'deny' | 'allow' }): void => {
      this.windowOpenHandler = handler
    },
    session: {
      webRequest: {
        onHeadersReceived: (listener: HeadersListener): void => { this.headers = listener },
      },
    },
  }

  on(event: 'closed', listener: () => void): void {
    if (event === 'closed') this.closedCb = listener
  }

  loadURL(url: string): Promise<void> {
    this.loaded.push(url)
    return Promise.resolve()
  }

  close(): void {
    this.closeCalls += 1
    if (this.destroyed) return
    this.destroyed = true
    this.closedCb?.()
  }

  isDestroyed(): boolean { return this.destroyed }

  focus(): void { /* 假窗口没有焦点 */ }

  /** 模拟服务器 302 到 `tupor://auth#…`（真机上走 `onHeadersReceived`）。 */
  redirectTo(location: string): { cancelled: boolean } {
    let cancelled = false
    this.headers?.({ url: 'https://site/auth/native/callback', statusCode: 302, responseHeaders: { Location: [location] } },
      (r) => { cancelled = r.cancel === true })
    return { cancelled }
  }
}

function fakePending(): PendingNonceStore & { saved: string[] } {
  let current: string | null = null
  const saved: string[] = []
  return {
    saved,
    save: (n) => { current = n; saved.push(n) },
    take: () => { const v = current; current = null; return v },
  }
}

function harness(opts: { timeoutMs?: number; saveOk?: boolean } = {}) {
  const window = new FakeWindow()
  const pending = fakePending()
  const tokens: Tokens[] = []
  const logs: string[] = []
  const controller = createAuthWindow({
    makeWindow: () => window,
    apiBase: () => 'https://site.test',
    pending,
    saveTokens: (t) => { tokens.push(t); return opts.saveOk ?? true },
    log: (m) => logs.push(m),
    now: () => NOW,
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
  })
  return { window, pending, tokens, logs, controller }
}

afterEach(() => { setNonceFactoryForTests(null) })

describe('响应头里的登录回跳（第一层拦截）', () => {
  it('只看 3xx 的 Location，且前缀必须是 tupor://auth', () => {
    expect(authRedirectOf({ url: 'x', statusCode: 302, responseHeaders: { location: [HANDOFF()] } })).toBe(HANDOFF())
    expect(authRedirectOf({ url: 'x', statusCode: 200, responseHeaders: { location: [HANDOFF()] } })).toBeNull()
    expect(authRedirectOf({ url: 'x', statusCode: 302, responseHeaders: { location: ['https://site.test/x'] } })).toBeNull()
    expect(authRedirectOf({ url: 'x', statusCode: 302 })).toBeNull()
  })

  it('响应头名大小写不敏感（Chromium 给的是 Location，别的版本可能给小写）', () => {
    expect(headerValue({ Location: ['a'] }, 'location')).toBe('a')
    expect(headerValue({ location: ['b'] }, 'Location')).toBe('b')
    expect(headerValue(undefined, 'location')).toBeNull()
  })
})

describe('走完一趟应用内登录', () => {
  it('编号对得上：取消那一跳、落凭据、回 ok、关窗', async () => {
    setNonceFactoryForTests(() => NONCE)
    const h = harness()
    const done = h.controller.start()
    // 发出去的 URL 上必须就是主进程存下的那一枚编号。
    expect(h.pending.saved).toEqual([NONCE])
    expect(h.window.loaded[0]).toBe(`https://site.test/auth/native/start?nonce=${NONCE}`)

    const r = h.window.redirectTo(HANDOFF())
    expect(r.cancelled, '302 那一跳必须被取消，不能交给系统协议').toBe(true)
    await expect(done).resolves.toEqual({ ok: true })
    expect(h.tokens).toEqual([{ access: 'at-sentinel', refresh: 'rt-sentinel', expiresAt: NOW + 900_000 }])
    expect(h.window.closeCalls).toBe(1)
  })

  it('编号对不上：整条丢弃，一枚凭据都不落（fail closed）', async () => {
    setNonceFactoryForTests(() => NONCE)
    const h = harness()
    const done = h.controller.start()
    h.window.redirectTo(HANDOFF('someone-else-nonce'))
    const r = await done
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/没有通过校验/)
    expect(h.tokens).toHaveLength(0)
    expect(h.window.closeCalls).toBe(1)
  })

  it('凭据落不了盘：按失败回一句中文（不许"登录了一下又回到登录屏"）', async () => {
    setNonceFactoryForTests(() => NONCE)
    const h = harness({ saveOk: false })
    const done = h.controller.start()
    h.window.redirectTo(HANDOFF())
    const r = await done
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/没能安全保存/)
    expect(h.window.closeCalls).toBe(1)
  })

  it('用户关掉登录窗口：回一句中文，不留凭据', async () => {
    setNonceFactoryForTests(() => NONCE)
    const h = harness()
    const done = h.controller.start()
    h.window.close()
    const r = await done
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/已关闭/)
    expect(h.tokens).toHaveLength(0)
  })

  it('超时：这一趟作废并关窗', async () => {
    setNonceFactoryForTests(() => NONCE)
    const h = harness({ timeoutMs: 5 })
    const r = await h.controller.start()
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/10 分钟/)
    expect(h.window.closeCalls).toBe(1)
  })

  it('重复点登录只开一扇窗，拿到同一份 promise', async () => {
    setNonceFactoryForTests(() => NONCE)
    const h = harness()
    const a = h.controller.start()
    const b = h.controller.start()
    expect(a).toBe(b)
    expect(h.window.loaded).toHaveLength(1)
    h.window.redirectTo(HANDOFF())
    await expect(a).resolves.toEqual({ ok: true })
  })

  it('没有响应头这一层时，will-redirect 也能把这一趟接住', async () => {
    setNonceFactoryForTests(() => NONCE)
    const h = harness()
    const done = h.controller.start()
    let prevented = false
    h.window.redirect[0]?.({ preventDefault: () => { prevented = true } }, HANDOFF())
    expect(prevented).toBe(true)
    await expect(done).resolves.toEqual({ ok: true })
  })

  it('登录窗口拦下非 http(s) 的跳转（file:// 之类不该由认证页唤起）', async () => {
    setNonceFactoryForTests(() => NONCE)
    const h = harness()
    const done = h.controller.start()
    let prevented = false
    h.window.nav[0]?.({ preventDefault: () => { prevented = true } }, 'file:///C:/Windows/win.ini')
    expect(prevented).toBe(true)
    expect(h.logs.join('\n')).toMatch(/非 http\(s\)/)
    h.window.close()
    await done
  })

  it('登录窗口里的弹窗一律拒绝（并留一句日志）', async () => {
    setNonceFactoryForTests(() => NONCE)
    const h = harness()
    const done = h.controller.start()
    expect(h.window.windowOpenHandler?.({ url: 'https://evil.test/' })).toEqual({ action: 'deny' })
    expect(h.logs.join('\n')).toMatch(/弹窗被拒/)
    h.window.close()
    await done
  })
})
