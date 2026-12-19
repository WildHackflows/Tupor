import { describe, expect, it } from 'vitest'
import { createTokenVault, type Tokens, type VaultCrypto, type VaultIo } from '../src/main/token-vault.js'
import { proxyApi, type ProxyDeps, type ProxyRequest } from '../src/main/api-proxy.js'
import { findSchemeArg, isAllowedExternal, nonceMatches, parseDeepLink } from '../src/main/deep-link.js'

const TOKEN = 'eyJhbGciOi.seed.secret'
const RT = 'refresh-token-plain-value'
const uuid = '018f6b2a-7c1d-7abc-9def-0123456789ab'

/** 可断言的假加密：密文带 `ENC:` 前缀，于是"落盘是不是明文"这件事在测试里看得见。 */
const fakeCrypto = (available = true): VaultCrypto => ({
  available: () => available,
  encrypt: (plain) => new TextEncoder().encode(`ENC:${Buffer.from(plain, 'utf8').toString('base64')}`),
  decrypt: (bytes) => {
    const text = new TextDecoder().decode(bytes)
    if (!text.startsWith('ENC:')) throw new Error('不是这份实现写得进去的形状')
    return Buffer.from(text.slice(4), 'base64').toString('utf8')
  },
})

const memIo = (): VaultIo & { files: Map<string, Uint8Array>; removed: string[] } => {
  const files = new Map<string, Uint8Array>()
  const removed: string[] = []
  return {
    files,
    removed,
    read: (f) => files.get(f) ?? null,
    write: (f, b) => {
      files.set(f, b)
    },
    remove: (f) => {
      removed.push(f)
      files.delete(f)
    },
  }
}

const makeVault = (crypto = fakeCrypto(), io = memIo(), logs: string[] = []) => ({
  vault: createTokenVault({ file: 'C:/appdata/tupor/tokens.enc', crypto, io, log: (m) => logs.push(m) }),
  io,
  logs,
})

const tokens: Tokens = { access: TOKEN, refresh: RT, expiresAt: 2_000_000_000_000 }

describe('token-vault（Task 7）', () => {
  it('save 之后落盘的是密文，且明文一个字都不在文件里', () => {
    const { vault, io } = makeVault()
    expect(vault.save(tokens)).toBe(true)
    const stored = new TextDecoder().decode(io.files.get('C:/appdata/tupor/tokens.enc')!)
    expect(stored.startsWith('ENC:')).toBe(true)
    for (const plain of [TOKEN, RT]) {
      expect(stored.includes(plain), `密文里出现了明文凭据 ${plain.slice(0, 8)}…`).toBe(false)
    }
  })

  it('冷启动 load 一次，之后 accessToken() 是同步的（请求路径上不许 await 解密）', () => {
    const { vault, io } = makeVault()
    vault.save(tokens)
    // 换一个 vault 实例读同一份 io —— 这就是"重启之后"的形状。
    const reloaded = createTokenVault({ file: 'C:/appdata/tupor/tokens.enc', crypto: fakeCrypto(), io, log: () => undefined })
    expect(reloaded.load()).toBe(true)
    expect(reloaded.accessToken()).toBe(TOKEN)
    expect(reloaded.refreshToken()).toBe(RT)
  })

  it('加密不可用时：只在内存里留着，一个字节都不落盘', () => {
    const { vault, io, logs } = makeVault(fakeCrypto(false))
    expect(vault.save(tokens)).toBe(false)
    expect(io.files.size).toBe(0)
    expect(vault.accessToken()).toBe(TOKEN)
    expect(logs.some((l) => l.includes('只留在内存里'))).toBe(true)
  })

  it('坏文件三种（解不开 / 半截 JSON / 版本不认识）：load 返回 false、文件被删、留一句中文，绝不抛', () => {
    const file = 'C:/appdata/tupor/tokens.enc'
    const cases: Array<[string, Uint8Array]> = [
      ['不是这份实现写得进去的形状', new TextEncoder().encode('PLAIN-GARBAGE')],
      ['base64 解出来不是 JSON', new TextEncoder().encode('ENC:!!!not base64!!!')],
      ['半截 JSON', new TextEncoder().encode('ENC:{"v":1,"tok')],
      ['版本不认识', new TextEncoder().encode(`ENC:${JSON.stringify({ v: 99, tokens })}`)],
      ['形状对不上', new TextEncoder().encode(`ENC:${JSON.stringify({ v: 1, tokens: { access: '', refresh: RT, expiresAt: 1 } })}`)],
    ]
    for (const [name, bytes] of cases) {
      const io = memIo()
      io.files.set(file, bytes)
      const logs: string[] = []
      const vault = createTokenVault({ file, crypto: fakeCrypto(), io, log: (m) => logs.push(m) })
      expect(vault.load(), name).toBe(false)
      expect(io.removed, `${name}：坏文件必须被丢掉，否则每次启动都重读它`).toContain(file)
      expect(logs.some((l) => l.includes('重新登录')), name).toBe(true)
      expect(vault.accessToken(), name).toBeNull()
    }
  })

  it('clear 之后内存与文件都没有（登出与注销都走这一条）', () => {
    const { vault, io } = makeVault()
    vault.save(tokens)
    vault.clear()
    expect(vault.accessToken()).toBeNull()
    expect(io.files.size).toBe(0)
  })

  it('首次启动（盘上没文件）load 是成功的，而且一句留痕都不许有', () => {
    const { vault, logs } = makeVault()
    expect(vault.load()).toBe(true)
    expect(logs).toEqual([])
    expect(vault.accessToken()).toBeNull()
  })

  it('坏文件被丢掉之后，下一次启动不会再读到同一份、也不会再留第二次痕', () => {
    const file = 'C:/appdata/tupor/tokens.enc'
    const io = memIo()
    io.files.set(file, new TextEncoder().encode('PLAIN-GARBAGE'))
    const logs: string[] = []
    const make = () => createTokenVault({ file, crypto: fakeCrypto(), io, log: (m) => logs.push(m) })
    expect(make().load()).toBe(false)
    expect(logs.length).toBe(1)
    expect(make().load()).toBe(true)
    expect(logs.length, '同一份坏文件被读了两遍 = 那次删除没生效').toBe(1)
  })

  it('clear() 在盘上本来就没有文件时不抛（登出撞上首次启动也得算成功）', () => {
    const { vault } = makeVault()
    expect(() => vault.clear()).not.toThrow()
    expect(vault.has()).toBe(false)
  })
})

interface Harness {
  calls: Array<{ url: string; init: RequestInit | undefined }>
  deps: ProxyDeps
  logs: string[]
  vaultCalls: string[]
}

/** 起一个"上游"的假象：按脚本依次返回响应，同时记录每次收到的 URL 与头。 */
const harness = (script: Array<{ status: number; body?: unknown }>): Harness => {
  const calls: Harness['calls'] = []
  const logs: string[] = []
  const vaultCalls: string[] = []
  let access = TOKEN
  let i = 0
  const deps: ProxyDeps = {
    apiBase: 'https://tupor.test',
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      if (url.endsWith('/api/auth/refresh')) {
        const next = script[i] ?? { status: 400 }
        i++
        if (next.status === 200) {
          const b = next.body as { access_token: string; refresh_token: string; expires_in: number }
          access = b.access_token
          return new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: next.status })
      }
      const next = script[i] ?? { status: 500 }
      i++
      return new Response(JSON.stringify(next.body ?? {}), { status: next.status, headers: { 'content-type': 'application/json' } })
    },
    vault: {
      accessToken: () => access,
      refreshToken: () => RT,
      save: (t) => {
        vaultCalls.push(`save:${t.access}`)
        access = t.access
        return true
      },
      clear: () => {
        vaultCalls.push('clear')
        access = ''
      },
    },
    log: (line) => logs.push(line),
    clock: () => 1_730_000_000_000,
  }
  return { calls, deps, logs, vaultCalls }
}

const req = (over: Partial<ProxyRequest> = {}): ProxyRequest => ({
  method: 'GET',
  url: 'app://tupor/api/me',
  headers: new Headers({ cookie: 'tupor_at=should-not-leave', origin: 'app://tupor', 'content-type': 'application/json' }),
  body: null,
  ...over,
})

const authOf = (call: { init: RequestInit | undefined }): string | null => new Headers((call.init?.headers ?? {}) as HeadersInit).get('authorization')

describe('api-proxy（Task 6）', () => {
  it('转发时注入 Bearer，并把 cookie 与 origin 留在原地', async () => {
    const h = harness([{ status: 200, body: { ok: true } }])
    const res = await proxyApi(req(), h.deps)
    expect(res.status).toBe(200)
    expect(h.calls[0]?.url).toBe('https://tupor.test/api/me')
    expect(authOf(h.calls[0]!)).toBe(`Bearer ${TOKEN}`)
    const sent = new Headers(h.calls[0]!.init!.headers as HeadersInit)
    expect(sent.get('cookie')).toBeNull()
    expect(sent.get('origin')).toBeNull()
    expect(sent.get('content-type')).toBe('application/json')
  })

  it('带 query 的路径原样接上，POST 的体照传', async () => {
    const h = harness([{ status: 200 }])
    await proxyApi(req({ method: 'POST', url: 'app://tupor/api/sync/push?x=1', body: '{"rows":[]}' }), h.deps)
    expect(h.calls[0]?.url).toBe('https://tupor.test/api/sync/push?x=1')
    expect(h.calls[0]?.init?.body).toBe('{"rows":[]}')
    expect(h.calls[0]?.init?.method).toBe('POST')
  })

  it('401 → 续期 → 只重发一次；新的 RT 被写回 vault', async () => {
    const h = harness([
      { status: 401 },
      { status: 200, body: { access_token: 'NEW-AT', refresh_token: 'NEW-RT', expires_in: 900 } },
      { status: 200, body: { user: { id: '101' } } },
    ])
    const res = await proxyApi(req(), h.deps)
    expect(res.status).toBe(200)
    expect(h.calls.map((c) => c.url)).toEqual(['https://tupor.test/api/me', 'https://tupor.test/api/auth/refresh', 'https://tupor.test/api/me'])
    expect(authOf(h.calls[2]!)).toBe('Bearer NEW-AT')
    expect(h.vaultCalls).toContain('save:NEW-AT')
  })

  it('续期也失败：清掉凭据、把 401 原样透出，而且不第三次打出去', async () => {
    const h = harness([{ status: 401 }, { status: 401 }])
    const res = await proxyApi(req(), h.deps)
    expect(res.status).toBe(401)
    expect(h.calls.length).toBe(2)
    expect(h.vaultCalls).toContain('clear')
  })

  it('续期失败只清"自己拿去续期的那一枚"：登录落在中间时，新会话不许被旧的 401 清掉', async () => {
    // 这是 smoke 里撞出来的真实形状：登录前那几发 401 各排了一次续期，它们的失败比深链登录更晚落地。
    let current: Tokens = { access: 'old-a', refresh: 'old-r', expiresAt: 1 }
    let cleared = 0
    const logs: string[] = []
    const res = await proxyApi(req(), {
      apiBase: 'https://tupor.test',
      log: (l) => logs.push(l),
      clock: () => 1_730_000_000_000,
      vault: {
        accessToken: () => current.access,
        refreshToken: () => current.refresh,
        save: (t) => {
          current = t
          return true
        },
        clear: () => {
          cleared++
          current = { access: '', refresh: '', expiresAt: 0 }
        },
      },
      fetchImpl: async (url) => {
        if (url.endsWith('/api/auth/refresh')) {
          // 旧 RT 还在续期途中，一次深链登录把凭据换掉了
          current = { access: 'fresh-a', refresh: 'fresh-r', expiresAt: 2 }
          return new Response('{}', { status: 401 })
        }
        return new Response('{"error":{"code":"AUTH_EXPIRED"}}', { status: 401 })
      },
    })
    expect(res.status).toBe(401)
    expect(cleared, '旧会话的续期失败把刚建立的新会话清掉了').toBe(0)
    expect(current.refresh).toBe('fresh-r')
  })

  it('连不上服务器时是**抛出**而不是编一个状态码 —— status 0 构造不出来，而 core 认的正是 fetch rejection 那一支', async () => {
    const logs: string[] = []
    const h = harness([])
    h.deps.fetchImpl = async () => {
      throw new Error('ECONNREFUSED')
    }
    h.deps.log = (l) => logs.push(l)
    await expect(proxyApi(req(), h.deps)).rejects.toThrow(/ECONNREFUSED/)
    // 这一行钉的是"为什么只能抛"：`status: 0` 这个响应根本构造不出来（RangeError），
    // 所以"真离线"这一支只能靠 Chromium 把请求呈现成 fetch rejection 来触发。
    expect(() => new Response('{}', { status: 0 })).toThrow(RangeError)
  })

  it('日志里搜不到令牌，也搜不到请求体', async () => {
    const h = harness([{ status: 200, body: { ok: true } }])
    await proxyApi(req({ method: 'POST', body: '{"secret":"top-secret-row"}' }), h.deps)
    const all = h.logs.join('\n')
    expect(all).not.toContain(TOKEN)
    expect(all).not.toContain('Bearer')
    expect(all).not.toContain('top-secret-row')
    expect(all).toContain('POST /api/me')
  })
})

describe('深链那一跳（Task 9 / 与 P3 并流之后的形状）', () => {
  const good = `tupor://auth#access_token=${TOKEN}&refresh_token=${RT}&expires_in=3600&state=nonce-1`

  it('成功那一串拆成凭据 + 端上编号', () => {
    const got = parseDeepLink(good)
    expect(got.kind).toBe('auth')
    if (got.kind !== 'auth') return
    expect(got.handoff).toEqual({ access: TOKEN, refresh: RT, expiresIn: 3600 })
    expect(got.clientNonce).toBe('nonce-1')
  })

  it('缺凭据 / 令牌在 query / host 不对 —— 一律拒', () => {
    const bads = [
      `tupor://auth#access_token=${TOKEN}&expires_in=3600&state=n`,
      `tupor://auth?access_token=${TOKEN}&refresh_token=${RT}&expires_in=3600&state=n`,
      'tupor://other#access_token=a&refresh_token=b&expires_in=1&state=c',
    ]
    for (const bad of bads) {
      expect(parseDeepLink(bad).kind, bad).toBe('reject')
    }
  })

  it('缺 state 仍然解析成功（编号为空），由比对那一环拒 —— 两种错不混成一句话', () => {
    const got = parseDeepLink(`tupor://auth#access_token=${TOKEN}&refresh_token=${RT}&expires_in=3600`)
    expect(got.kind).toBe('auth')
    if (got.kind === 'auth') expect(got.clientNonce).toBe('')
  })

  it('nonceMatches：没发起过登录就永远为假，长度不同的那一种也不许通过', () => {
    expect(nonceMatches('nonce-1', null)).toBe(false)
    expect(nonceMatches('nonce-1', '')).toBe(false)
    expect(nonceMatches('', '')).toBe(false)
    expect(nonceMatches('nonce-1', 'nonce-1')).toBe(true)
    expect(nonceMatches('nonce-1', 'nonce-2')).toBe(false)
    expect(nonceMatches('nonce-1', 'nonce-11')).toBe(false)
  })

  it('tupor://task/<id> 只认"一段非空 id"（小组件与通知点击共用这一条）', () => {
    expect(parseDeepLink(`tupor://task/${uuid}`)).toEqual({ kind: 'task', taskId: uuid })
    for (const bad of ['tupor://task/', 'tupor://task', `tupor://task/${uuid}/extra`]) {
      expect(parseDeepLink(bad).kind, bad).toBe('reject')
    }
  })

  it('外部跳转名单：只放行认证中心的 /authorize 与部署站的 /auth/native/start', () => {
    const allow = { ssoBase: 'https://account.test', webOrigin: 'https://tupor.wildcreator.top' }
    expect(isAllowedExternal('https://account.test/authorize?client_id=tupor', allow)).toBe(true)
    expect(isAllowedExternal('https://tupor.wildcreator.top/auth/native/start', allow)).toBe(true)
    for (const bad of [
      'https://evil.test/authorize',
      'https://account.test/other',
      'https://tupor.wildcreator.top/admin',
      'https://tupor.wildcreator.top/auth/native/callback',
      'javascript:alert(1)',
      'file:///C:/Windows/win.ini',
      'app://tupor/whatever',
    ]) {
      expect(isAllowedExternal(bad, allow), bad).toBe(false)
    }
  })

  it('argv 里那条深链只可能有一条被认出来', () => {
    expect(findSchemeArg(['C:\\electron.exe', 'dist/main/main.js', good])).toBe(good)
    expect(findSchemeArg(['C:\\electron.exe', 'dist/main/main.js'])).toBeNull()
  })
})
