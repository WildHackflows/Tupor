/**
 * 原生壳那一档的四格（P2 Task 5）。
 *
 * 这四格共同的判据是"Web 端一字不变 + 壳里三处不同"：
 * `apps/web` 的产物是**同一份 dist** 同时给浏览器、桌面壳与 apk 用的（R-P2-1 的连带义务），
 * 所以壳的差异只能是运行时探测，任何构建期分叉都会变成"给桌面单独打一条构建"——那才是维护不动的东西。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { desktopFacade, desktopStartLoginUrl, inNativeShell } from '../src/lib/native.js'
import { registerServiceWorker } from '../src/lib/sw.js'
import { authorizeUrl, setExchange, startLogin } from '../src/lib/sso.js'

const setFacade = (value: unknown): void => {
  Object.defineProperty(globalThis, '__tuporDesktop', { value, configurable: true, writable: true })
}

afterEach(() => {
  setFacade(undefined)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('desktopFacade：壳信号认的是值而不是名字', () => {
  it('浏览器里没有那个对象 → null', () => {
    expect(desktopFacade()).toBeNull()
    expect(inNativeShell()).toBe(false)
  })

  it('platform 不是 windows → null（不认 UA，UA 可改也可能撞名）', () => {
    setFacade({ platform: 'android', webOrigin: 'https://tupor.wildcreator.top', appVersion: '0.1.0' })
    expect(desktopFacade()).toBeNull()
  })

  it('webOrigin 缺失、非字符串、带 path、或不是 http(s) 都算没有壳（宁可用浏览器那一档也别把登录弄坏）', () => {
    for (const bad of [
      { platform: 'windows', appVersion: '0.1.0' },
      { platform: 'windows', webOrigin: 42, appVersion: '0.1.0' },
      { platform: 'windows', webOrigin: 'app://tupor', appVersion: '0.1.0' },
      { platform: 'windows', webOrigin: 'https://tupor.wildcreator.top/some/path', appVersion: '0.1.0' },
    ]) {
      setFacade(bad)
      expect(desktopFacade(), JSON.stringify(bad)).toBeNull()
    }
  })

  it('合法那一档：尾部斜杠被剪掉、appVersion 缺席时是空串而不是 undefined', () => {
    setFacade({ platform: 'windows', webOrigin: 'https://tupor.wildcreator.top/' })
    const facade = desktopFacade()
    expect(facade).not.toBeNull()
    expect(facade?.webOrigin).toBe('https://tupor.wildcreator.top')
    expect(facade?.appVersion).toBe('')
  })
})

describe('registerServiceWorker 的第三道门（壳里不注册）', () => {
  const register = vi.fn<(path: string, opts?: unknown) => Promise<void>>()

  it('壳里：PROD 也真、API 也齐，但仍然一次都不注册', async () => {
    vi.stubEnv('PROD', true)
    setFacade({ platform: 'windows', webOrigin: 'https://tupor.wildcreator.top', appVersion: '0.1.0' })
    Object.defineProperty(navigator, 'serviceWorker', { value: { register }, configurable: true })
    await registerServiceWorker()
    expect(register).not.toHaveBeenCalled()
  })

  it('浏览器里（没有壳信号）：照旧注册那一条 /sw.js', async () => {
    vi.stubEnv('PROD', true)
    Object.defineProperty(navigator, 'serviceWorker', { value: { register }, configurable: true })
    await registerServiceWorker()
    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0]?.[0]).toBe('/sw.js')
  })
})

describe('桌面登录发起：导航到部署站的 /auth/native/start', () => {
  it('起点是 https 部署站，不是 app://，也不在壳里自己拼 /authorize', () => {
    const facade = { platform: 'windows' as const, webOrigin: 'https://tupor.wildcreator.top', appVersion: '0.1.0' }
    const url = desktopStartLoginUrl(facade)
    expect(url).toBe('https://tupor.wildcreator.top/auth/native/start')
    expect(url).not.toContain('app:')
    expect(url).not.toContain('tupor://')
    expect(url).not.toContain('/authorize')
  })

  it('Web 档的 authorizeUrl 仍是"当前 origin + /auth/callback"三件套（壳的改造不许污染它）', () => {
    const u = new URL(authorizeUrl('https://account.test', 'tupor', 'a'.repeat(32)))
    expect(u.searchParams.get('redirect_uri')).toBe(`${location.origin}/auth/callback`)
    expect([...u.searchParams.keys()].sort()).toEqual(['client_id', 'redirect_uri', 'state'])
  })
})

describe('startLogin 的 Web 档回归', () => {
  it('redirect_uri 用当前 origin + /auth/callback，state 存进 sessionStorage', () => {
    setExchange(async () => undefined)
    const seen: string[] = []
    startLogin('https://account.test', 'tupor', '/today', (url) => seen.push(url))
    const u = new URL(seen[0] ?? '')
    expect(u.searchParams.get('redirect_uri')).toBe(`${location.origin}/auth/callback`)
    expect((u.searchParams.get('state') ?? '').length).toBe(32)
    expect(sessionStorage.getItem('tupor_sso_state')).toBe(u.searchParams.get('state'))
  })
})
