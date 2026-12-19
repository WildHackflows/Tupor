import path from 'node:path'
import process from 'node:process'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { API_BASE, CLIENT_ID, SSO_BASE } from '../src/env.js'
import { api, makeSyncApi } from '../src/lib/api.js'
import { attachSecureStore, peekAccess, saveSession, wipeSession } from '../src/lib/secure-store.js'

/** 只用来把内存镜像灌上的假桥；这一把不验存储，验的是发出去的请求长什么样。 */
const storeBridge = () => ({
  async get() { return { value: null } },
  async set() {},
  async remove() {},
  async clear() {},
  async has() { return { value: false } },
  async keys() { return { keys: [] } },
})

/** 恰好一发才算判据：零发或多发都直接抛，免得 seen[0] 是 undefined 时断言还在绿着。 */
const only = <T>(xs: T[]): T => {
  const [head] = xs
  if (head === undefined || xs.length !== 1) throw new Error("期望恰好一发请求，实得 " + String(xs.length) + " 发")
  return head
}
type Req = { url: string; headers: Record<string, string>; credentials: string }

function stubFetch(seen: Req[]) {
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    seen.push({
      url: String(input),
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
      credentials: String(init?.credentials ?? ''),
    })
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
  }))
}

beforeEach(() => {
  attachSecureStore(null)
  void wipeSession()
})

afterEach(() => {
  attachSecureStore(null)
  void wipeSession()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('同源那一路不许被原生支路的改动碰到（Web 是主干，先钉住它）', () => {
  it('没配 VITE_API_BASE 时 API_BASE 是空串，SSO 那两枚仍然有缺省', () => {
    expect(API_BASE).toBe('')
    expect(SSO_BASE).toBe('http://localhost:4000')
    expect(CLIENT_ID).toBe('tupor-dev')
  })

  it('未登录时一个 Authorization 都不发，credentials 仍是 same-origin', async () => {
    const seen: Req[] = []
    stubFetch(seen)
    await api('/api/me')
    expect(only(seen).url).toBe('/api/me')
    expect(only(seen).headers.Authorization).toBeUndefined()
    expect(only(seen).credentials).toBe('same-origin')
    expect(peekAccess()).toBeNull()
  })
})

describe('原生支路：绝对地址 + bearer（P3 批4，apk 的文档 Origin 是 https://localhost）', () => {
  it('VITE_API_BASE 给了绝对地址，每个请求的前缀真的换掉了', async () => {
    vi.stubEnv('VITE_API_BASE', 'http://127.0.0.1:4310')
    vi.resetModules()
    const fresh = await import('../src/lib/api.js')
    const seen: Req[] = []
    stubFetch(seen)
    await fresh.api('/api/me')
    expect(only(seen).url).toBe('http://127.0.0.1:4310/api/me')
    // 登录链路这一层改了，同步协议那一半也必须跟着改 —— 两边各读各的配置就是两套真相。
    const syncSeen: Req[] = []
    stubFetch(syncSeen)
    const syncApi = fresh.makeSyncApi(async () => false, { baseUrl: 'https://api.example.test' })
    await syncApi.pull(0).catch(() => null)
    expect(only(syncSeen).url).toContain('https://api.example.test/api/sync/pull')
  })

  it('手上有 token 就带 Bearer，而且带着 token 时依然不指望 cookie', async () => {
    attachSecureStore(storeBridge())
    await saveSession('AT-DEVICE', 'RT-DEVICE')
    const seen: Req[] = []
    stubFetch(seen)
    await api('/api/sso/exchange', { method: 'POST', body: { code: 'c' } })
    expect(only(seen).headers.Authorization).toBe('Bearer AT-DEVICE')
    expect(only(seen).credentials).toBe('same-origin')
  })

  it('登出之后镜像清了，下一发就不该再带那枚 Bearer', async () => {
    attachSecureStore(storeBridge())
    await saveSession('AT-2', 'RT-2')
    await wipeSession()
    const seen: Req[] = []
    stubFetch(seen)
    await api('/api/me')
    expect(only(seen).headers.Authorization).toBeUndefined()
  })

  it('makeSyncApi 把 authToken 交给 core：401 续期那一路读的也是同一枚', async () => {
    attachSecureStore(storeBridge())
    await saveSession('AT-3', 'RT-3')
    const seen: Req[] = []
    stubFetch(seen)
    const engineApi = makeSyncApi(async () => false, { authToken: peekAccess })
    await engineApi.pull(0).catch(() => null)
    expect(only(seen).headers.Authorization).toBe('Bearer AT-3')
  })

  /**
   * 装配点的事实判据：`wire()` 里必须同时给这两个，少一个的症状都很难看 ——
   * 少 `baseUrl` 是"同步永远打壳内的文件服务器"，少 `authToken` 是"登录态在、每个请求 401"。
   * 这一格读的是源码，因为把 `wire()` 跑起来需要真适配器与真引擎（那边已有用例覆盖行为）。
   */
  it('wire() 的装配点带上了这两个依赖（不许只改一半）', () => {
    // 用 `process.cwd()` 而不是 `new URL(rel, import.meta.url)`：同一个表达式在这一格里
    // 会被 jsdom 的 URL 换成 `http://localhost:3000/...`（本机实测），fileURLToPath 当场抛。
    // vitest 的工作目录就是仓库根（`npm test` 从根跑），这条路径是确定的。
    const src = readFileSync(path.join(process.cwd(), 'apps/web/src/lib/wire.ts'), 'utf8')
    expect(src).toContain('makeSyncApi(refresh, { baseUrl: API_BASE, authToken: peekAccess }')
  })

  it('POST 带体时 content-type 照旧在（bearer 那一句不许把原有_header_挤掉）', async () => {
    attachSecureStore(storeBridge())
    await saveSession('AT-4', 'RT-4')
    const seen: Req[] = []
    stubFetch(seen)
    await api('/api/auth/logout', { method: 'POST', body: {} })
    expect(only(seen).headers['content-type']).toBe('application/json')
    expect(only(seen).headers.Authorization).toBe('Bearer AT-4')
  })
})
