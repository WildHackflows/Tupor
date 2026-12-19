import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import LoginView from '../src/views/LoginView.vue'
import {
  authorizeUrl, cancelPendingLogin, confirmPendingLogin, consumeSsoCode,
  lastError, pendingCode, setExchange, startLogin,
} from '../src/lib/sso.js'
import { dropLocalDb, currentAdapter, ensureAdapter } from '../src/lib/db.js'
import { exchangeCode, session } from '../src/stores/session.js'
import { jsonResponse, mePayload, must, stubFetch } from './helpers/identity.js'

/** `tupor_sso_state` / `tupor_sso_return` 这两个键名是 R34-3 定下来的字面量：测试故意写死，不用导出常量，否则改键名就测不出来。 */
const NONCE_KEY = 'tupor_sso_state'
const RETURN_KEY = 'tupor_sso_return'

let exchangeCalls: ReturnType<typeof vi.fn>

beforeEach(() => {
  exchangeCalls = vi.fn(async (code: string): Promise<void> => {
    void code
    session.user = mePayload('u1').user
    session.state = 'authed'
  })
  setExchange(exchangeCalls)
  pendingCode.value = null
  lastError.value = null
  sessionStorage.clear()
  history.replaceState({}, '', '/')
  session.user = null
  session.state = 'anon'
})

/** 把地址栏摆成认证中心回跳的样子。 */
function armCallback(code = 'abc123', state: string | null = null): void {
  const qs = new URLSearchParams({ sso_code: code })
  if (state !== null) qs.set('state', state)
  history.replaceState({}, '', `/auth/callback?${qs}`)
}

/** 摆好「本页自己发起过这一跳」的样子：nonce 与返回路径都在 sessionStorage 里。 */
function storeNonce(nonce = 'n'.repeat(32), returnTo = '/trash'): string {
  sessionStorage.setItem(NONCE_KEY, nonce)
  sessionStorage.setItem(RETURN_KEY, returnTo)
  return nonce
}

describe('authorizeUrl（R34-1 / R34-2）', () => {
  it('参数恰好是 client_id、redirect_uri、state 三件：不许照 OAuth 教科书补 response_type 或 scope', () => {
    const u = new URL(authorizeUrl('http://localhost:4000', 'tupor-dev', 'a'.repeat(32)))
    expect([...u.searchParams.keys()].sort()).toEqual(['client_id', 'redirect_uri', 'state'])
    expect(u.searchParams.size, '重复的参数名也算多一件').toBe(3)
    expect(u.searchParams.get('client_id')).toBe('tupor-dev')
  })

  it('redirect_uri 是注册值 <origin>/auth/callback，不是根路径（上游按 startsWith 明文比对前缀）', () => {
    const u = new URL(authorizeUrl('http://localhost:4000', 'tupor-dev', 'a'.repeat(32)))
    const redirect = new URL(must(u.searchParams.get('redirect_uri'), 'redirect_uri'))
    expect(redirect.origin).toBe(location.origin)
    expect(redirect.pathname).toBe('/auth/callback')
    expect(u.searchParams.get('redirect_uri')).toBe(`${location.origin}/auth/callback`)
  })

  it('base 结尾的斜杠不会拼成 //authorize', () => {
    const u = new URL(authorizeUrl('http://localhost:4000/', 'c', 'n'))
    expect(u.origin).toBe('http://localhost:4000')
    expect(u.pathname).toBe('/authorize')
  })

  it('state 原样带上：它是一次性 nonce，不是返回路径（R34-3）', () => {
    const u = new URL(authorizeUrl('http://x', 'c', 'deadbeefdeadbeefdeadbeefdeadbeef'))
    expect(u.searchParams.get('state')).toBe('deadbeefdeadbeefdeadbeefdeadbeef')
  })
})

describe('startLogin：nonce 与返回路径各存各的（R34-3）', () => {
  it('把 16 字节 hex 的 nonce 与返回路径写进 sessionStorage，再跳 authorize', () => {
    const seen: string[] = []
    startLogin('http://localhost:4000', 'tupor-dev', '/trash', (url) => { seen.push(url) })

    const nonce = must(sessionStorage.getItem(NONCE_KEY), '存下的 nonce')
    expect(nonce).toMatch(/^[0-9a-f]{32}$/)
    expect(sessionStorage.getItem(RETURN_KEY)).toBe('/trash')
    expect(seen).toHaveLength(1)
    expect(new URL(must(seen[0], '跳转地址')).searchParams.get('state')).toBe(nonce)
  })

  it('两次登录的 nonce 不重复（一次性的）', () => {
    startLogin('http://x', 'c', '/today', () => { /* 只看存储 */ })
    const first = must(sessionStorage.getItem(NONCE_KEY), '第一次的 nonce')
    startLogin('http://x', 'c', '/today', () => { /* 只看存储 */ })
    const second = must(sessionStorage.getItem(NONCE_KEY), '第二次的 nonce')
    expect(second).not.toBe(first)
  })

  it('返回路径不是站内绝对路径就一律回落 /today（// 开头是协议相对 URL，会跳出境）', () => {
    for (const raw of ['//evil.example/x', 'https://evil.example/x', 'javascript:alert(1)', 'today', '']) {
      startLogin('http://x', 'c', raw, () => { /* 只看存储 */ })
      expect(sessionStorage.getItem(RETURN_KEY), `返回路径 ${raw} 没被拦下来`).toBe('/today')
    }
  })
})

describe('确认闸门（R34-4：检测到 code 先问一句再消费）', () => {
  it('① 加载后 code 没有被消费：exchange 一次都不调，地址栏原样留着', () => {
    storeNonce()
    armCallback('abc123')

    expect(consumeSsoCode()).toBe('pending')
    expect(exchangeCalls, '一加载就 exchange 就是把会话固定的门拆了').not.toHaveBeenCalled()
    expect(pendingCode.value).toBe('abc123')
    expect(location.search, '清栏发生在用户那一下点击之后').toContain('sso_code')
    expect(session.state).toBe('anon')
  })

  it('② 确认之后恰好调用一次，而且地址栏干净、落到返回路径', async () => {
    const nonce = storeNonce()
    armCallback('abc123', nonce)
    expect(consumeSsoCode()).toBe('pending')

    const w = mount(LoginView)
    await w.get('[data-test="use-code"]').trigger('click')
    await flushPromises()

    expect(exchangeCalls).toHaveBeenCalledTimes(1)
    expect(exchangeCalls).toHaveBeenCalledWith('abc123')
    expect(location.search).not.toContain('sso_code')
    expect(location.pathname).toBe('/trash')
    expect(session.state).toBe('authed')
    expect(pendingCode.value).toBeNull()
    expect(sessionStorage.getItem(NONCE_KEY), 'nonce 用完就得作废').toBeNull()
    expect(sessionStorage.getItem(RETURN_KEY)).toBeNull()
  })

  it('③ 取消之后一次都不调：取消不算登录成功，但 code 就地丢弃、地址栏清干净', async () => {
    const nonce = storeNonce()
    armCallback('abc123', nonce)
    expect(consumeSsoCode()).toBe('pending')

    const w = mount(LoginView)
    await w.get('[data-test="cancel"]').trigger('click')
    await flushPromises()

    expect(exchangeCalls, '取消也算登录就是这一格的假通过').not.toHaveBeenCalled()
    expect(location.search).not.toContain('sso_code')
    expect(location.pathname).toBe('/auth/callback')
    expect(pendingCode.value).toBeNull()
    expect(session.state).toBe('anon')
    expect(session.user).toBeNull()
  })

  it('地址栏没有 sso_code 时返回 none，一个请求都不发', () => {
    storeNonce()
    expect(consumeSsoCode()).toBe('none')
    expect(exchangeCalls).not.toHaveBeenCalled()
    expect(pendingCode.value).toBeNull()
  })

  it('state 存在且与存过的 nonce 对不上 → 拒绝消费：不发请求、清地址栏、给中文提示', async () => {
    storeNonce('a'.repeat(32))
    armCallback('abc123', 'tampered-nonce')

    expect(consumeSsoCode()).toBe('rejected')
    expect(exchangeCalls).not.toHaveBeenCalled()
    expect(pendingCode.value).toBeNull()
    expect(location.search).not.toContain('sso_code')
    expect(lastError.value).toBe('登录校验不匹配，请重新登录')
    expect(session.state).toBe('anon')
    expect(await confirmPendingLogin(), '没有 pendingCode 时确认这条路必须走不通').toBe('none')
    expect(exchangeCalls).not.toHaveBeenCalled()
  })

  it('state 不存在时不许当「校验通过」：仍然只发现、不消费', () => {
    storeNonce()
    armCallback('abc123', null)

    expect(consumeSsoCode()).toBe('pending')
    expect(exchangeCalls).not.toHaveBeenCalled()
  })

  it('nonce 不见了（回跳落进新标签页）时同样走闸门，而不是直接消费', () => {
    armCallback('abc123', 'n'.repeat(32))

    expect(consumeSsoCode()).toBe('pending')
    expect(exchangeCalls).not.toHaveBeenCalled()
  })

  it('确认之后 exchange 失败：中文错误留住，地址栏照样清干净（防刷新重放）', async () => {
    setExchange(async (): Promise<void> => { throw new Error('授权码无效或已过期，请重新登录') })
    const nonce = storeNonce()
    armCallback('bad', nonce)
    expect(consumeSsoCode()).toBe('pending')

    expect(await confirmPendingLogin()).toBe('failed')
    expect(lastError.value).toContain('授权码')
    expect(location.search).not.toContain('sso_code')
    expect(session.state).toBe('anon')
  })

  it('返回路径被投毒成协议相对 URL：清栏之前先校验，回落 /today 且地址栏干净', async () => {
    const nonce = storeNonce()
    armCallback('abc123', nonce)
    sessionStorage.setItem(RETURN_KEY, '//evil.example/x')
    expect(consumeSsoCode()).toBe('pending')

    expect(await confirmPendingLogin()).toBe('consumed')
    expect(`${location.origin}${location.pathname}`).toBe(`${location.origin}/today`)
    expect(location.search).not.toContain('sso_code')
    expect(session.state, '路径校验失败只改回落目标，不许把登录弄失败').toBe('authed')
  })

  it('畸形 state（绝对跨源 URL）既不许把用户带出境，也不许留下没人接的异常', () => {
    storeNonce()
    armCallback('abc123', 'https://evil.example/x')

    expect(consumeSsoCode()).toBe('rejected')
    expect(location.href, 'replaceState 吃了裸 state 就是 SecurityError').not.toContain('evil.example')
    expect(location.search).not.toContain('sso_code')
    expect(exchangeCalls).not.toHaveBeenCalled()
  })

  it('重复调用只发现一次：确认后 pendingCode 已经落地，第二次不会拿同一枚码再问', async () => {
    const nonce = storeNonce()
    armCallback('abc123', nonce)
    expect(consumeSsoCode()).toBe('pending')
    expect(await confirmPendingLogin()).toBe('consumed')
    expect(await confirmPendingLogin(), '同一枚授权码发第二次就是重放').toBe('none')
    expect(exchangeCalls).toHaveBeenCalledTimes(1)
  })

  it('清栏那一步自己抛错时（浏览器拒掉 replaceState）：异常不许冒出去，code 也照样忘掉（R34-7）', async () => {
    // 站内相对路径永远不会被判跨源，真实浏览器里这一步抛不了 —— 所以直接把 History API 打桩，
    // 让「catch 之后仍然把 code 放下」这一格有东西可跑（不打桩它就是死分支）。
    const real = history.replaceState.bind(history)
    const broken = (): void => { throw new Error('SecurityError: 跨源不允许 replaceState') }

    real({}, '', '/auth/callback?sso_code=abc123')
    storeNonce()
    const spy = vi.spyOn(history, 'replaceState').mockImplementation(broken)
    try {
      expect(consumeSsoCode()).toBe('pending')
      expect(await confirmPendingLogin(), '异常冒出去就是没人接的 rejection').toBe('consumed')
      expect(exchangeCalls).toHaveBeenCalledWith('abc123')
      expect(pendingCode.value, '清不掉时唯一能保证的是这一格：闸门与 code 都放下').toBeNull()
      expect(session.state).toBe('authed')

      // 拒绝分支同一条纪律
      real({}, '', '/auth/callback?sso_code=abc123&state=tampered-nonce')
      storeNonce()
      exchangeCalls.mockClear()
      expect(consumeSsoCode()).toBe('rejected')
      expect(pendingCode.value).toBeNull()
      expect(exchangeCalls).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('LoginView', () => {
  const armAndMount = () => mount(LoginView)

  it('没有待确认的授权码时渲染中文登录按钮', () => {
    expect(consumeSsoCode()).toBe('none')
    const w = armAndMount()
    expect(w.text()).toContain('用 WildAccount 登录')
    expect(w.find('button').exists()).toBe(true)
    expect(w.find('[data-test="use-code"]').exists()).toBe(false)
    expect(w.text()).not.toContain('检测到授权码')
  })

  it('有待确认的授权码时改成问句 + 两个按钮，且两条路不同时出现', () => {
    const nonce = storeNonce()
    armCallback('abc123', nonce)
    expect(consumeSsoCode()).toBe('pending')

    const w = armAndMount()
    expect(w.text()).toContain('检测到授权码，是否用它登录？')
    expect(w.find('[data-test="use-code"]').exists()).toBe(true)
    expect(w.find('[data-test="cancel"]').exists()).toBe(true)
    expect(w.find('[data-test="login"]').exists(), '问句还在时又给一个登录按钮，用户会点错那一个').toBe(false)
  })

  it('显示上一次失败的中文错误', async () => {
    setExchange(async (): Promise<void> => { throw new Error('无法连接统一认证中心，请稍后再试') })
    const nonce = storeNonce()
    armCallback('x', nonce)
    consumeSsoCode()
    await confirmPendingLogin()
    await flushPromises()

    const w = armAndMount()
    expect(w.text()).toContain('无法连接统一认证中心')
    expect(w.find('[role="alert"]').exists()).toBe(true)
  })

  it('取消之后问句消失，登录按钮回来', async () => {
    const nonce = storeNonce()
    armCallback('abc123', nonce)
    consumeSsoCode()
    cancelPendingLogin()

    const w = armAndMount()
    expect(w.text()).not.toContain('检测到授权码')
    expect(w.find('[data-test="login"]').exists()).toBe(true)
  })

  it("登录失效（'expired'）不是未登录：提示数据还在、登录按钮照常可点，身份与本地库一个都不清", async () => {
    session.user = mePayload('u1').user
    session.state = 'expired'
    await ensureAdapter('u1')

    const w = armAndMount()
    expect(w.text()).toContain('还在这台设备上')
    expect(w.text()).toContain('重新登录')
    expect(w.find('[data-test="login"]').attributes('disabled'), '把 expired 锁在登录页外就是把它当 anon 了').toBeUndefined()
    expect(session.user?.id).toBe('u1')
    expect(currentAdapter(), '登录页不许清掉本地库').not.toBeNull()
  })
})

describe('真通路（R34-5：setExchange 接的是真 exchangeCode）', () => {
  it('确认后打的是 POST /api/sso/exchange，请求体只有 code，前端一个凭据都不读', async () => {
    setExchange((code) => exchangeCode(code))
    const requests: Array<{ url: string; init?: RequestInit | undefined }> = []
    const stub = stubFetch(async (url, init) => {
      requests.push({ url, init })
      if (url !== '/api/sso/exchange') return jsonResponse(500, { error: { code: 'SERVER', message: '不该打到这一条' } })
      // 桌面/安卓分支才有这两格（routes/sso.ts:66）。Web 分支只回 {user}，凭据在 httpOnly cookie 里：
      // 这里故意把响应摆成桌面形状，看前端会不会顺手把凭据读进页面。
      return jsonResponse(200, { user: mePayload('u7').user, access_token: 'AT-不许读', refresh_token: 'RT-不许读', expires_in: 3600 })
    })

    try {
      const nonce = storeNonce()
      armCallback('real-code', nonce)
      expect(consumeSsoCode()).toBe('pending')
      expect(stub.calls, '没确认之前真通路也不许发请求').toHaveLength(0)

      expect(await confirmPendingLogin()).toBe('consumed')
      expect(stub.calls).toEqual(['/api/sso/exchange'])

      const init = must(must(requests[0], 'exchange 请求').init, 'exchange 请求的 init')
      expect(init.method).toBe('POST')
      const body = JSON.parse(String(must(init.body, 'exchange 请求体'))) as Record<string, unknown>
      expect(Object.keys(body)).toEqual(['code'])
      expect(body.code).toBe('real-code')
      expect(body, 'Web 通道就是缺省 platform=web：带上 platform 就是把桌面端的形状抄过来').not.toHaveProperty('platform')

      const pageVisible = JSON.stringify(session)
      expect(pageVisible).not.toContain('AT-不许读')
      expect(pageVisible).not.toContain('RT-不许读')
      expect(session.user?.id).toBe('u7')
      expect(session.state).toBe('authed')
      expect(currentAdapter(), 'exchangeCode 之后要把这条身份的本地库打开').not.toBeNull()
    } finally {
      stub.restore()
      await dropLocalDb('u7')
    }
  })

  it('真通路下的失败：服务器给中文就显示中文，形状不对就落到中文兜底', async () => {
    setExchange((code) => exchangeCode(code))
    const stub = stubFetch(async () => jsonResponse(400, { error: { code: 'AUTH_EXPIRED', message: '缺少授权码，请重新登录' } }))
    try {
      const nonce = storeNonce()
      armCallback('bad', nonce)
      consumeSsoCode()
      expect(await confirmPendingLogin()).toBe('failed')
      expect(lastError.value).toBe('缺少授权码，请重新登录')
      expect(location.search).not.toContain('sso_code')
      expect(session.state).toBe('anon')
    } finally {
      stub.restore()
    }
  })
})

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string): string => readFileSync(path.join(WEB_ROOT, rel), 'utf8')

const listSources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return listSources(full)
    return /\.(ts|vue)$/.test(entry.name) ? [full] : []
  })

const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

/** 守卫只看代码，不看解释：源码里的注释本来就要写出被禁的那种写法（`as string`、`??`）才能说明为什么禁它。 */
const code = (rel: string): string => stripComments(read(rel))

describe('装配与边界守卫', () => {
  it('main.ts 在挂载之前把真 exchangeCode 注入 setExchange（R34-5：假实现不许留在生产路径上）', () => {
    const src = code('src/main.ts')
    expect(src).toContain('exchangeCode')
    expect(/setExchange\(/.test(src), '没注入的话用户点登录只会拿到那一句尚未初始化').toBe(true)
    expect(/consumeSsoCode\(\)/.test(src), '挂载前不消费，回调带来的 code 就没人发现').toBe(true)
    expect(src.indexOf('consumeSsoCode()') < src.indexOf('.mount('), '先发现再挂载，否则登录页第一帧没有问句').toBe(true)
    expect(src).not.toContain('尚未初始化')
  })

  it('main.ts 把原生那一段接在第一次 probe 之前（镜像没灌上就发请求 = 一路 401）', () => {
    const src = code('src/main.ts')
    const init = src.indexOf('await initNativeSession()')
    const firstProbe = src.indexOf('await probe()')
    expect(init, '装配层没调原生那一段，apk 里深链与 Keystore 都是死的').toBeGreaterThanOrEqual(0)
    expect(firstProbe).toBeGreaterThanOrEqual(0)
    expect(init < firstProbe, '顺序错了：core 的 authToken() 是同步读点，冷启动必须先灌内存镜像').toBe(true)
    const body = src.slice(src.indexOf('async function initNativeSession()'))
    for (const step of ['useNativeSecureStore()', 'useNativeDeepLink()', 'await loadIntoMemory()', 'await startNativeLogin()', 'setHandoffHandler(']) {
      expect(body, `initNativeSession 里少了 ${step}`).toContain(step)
    }
    expect(body, '这一段失败不许把挂载挡掉：停在登录屏可以恢复，白屏不行').toContain('catch')
  })

  it('LoginView 在原生模式下那颗按钮走应用内登录，配置缺了也要把话说出来', async () => {
    const scope = globalThis as unknown as Record<string, unknown>
    const opened: string[] = []
    scope['Capacitor'] = {
      Plugins: {
        TuporSecureStore: {
          async get() { return { value: null } }, async set() {}, async remove() {},
          async clear() {}, async has() { return { value: false } }, async keys() { return { keys: [] } },
        },
        TuporDeepLink: {
          async getLaunchUrl() { return {} }, async clearLaunchUrl() {},
          async openExternal(a: { url: string }) { opened.push(a.url) },
        },
      },
    }
    try {
      const { attachDeepLink, useNativeDeepLink } = await import('../src/lib/native-login.js')
      const { attachSecureStore, useNativeSecureStore } = await import('../src/lib/secure-store.js')
      expect(useNativeSecureStore()).toBe(true)
      expect(useNativeDeepLink()).toBe(true)
      const w = mount(LoginView)
      await w.find('[data-test="login"]').trigger('click')
      await flushPromises()
      // 测试环境里 VITE_API_BASE 是空的 —— 而"没配 API 地址的 apk"正是最容易静默失败的那一档：
      // 相对路径会打到壳内的文件服务器上。这一格断的是它必须说话，而不是点了没反应。
      expect(opened, 'API_BASE 为空时不该真的去开浏览器').toEqual([])
      expect(w.find('[data-test="handoff-hint"]').text()).toContain('VITE_API_BASE')
      attachDeepLink(null)
      attachSecureStore(null)
    } finally {
      delete scope['Capacitor']
    }
  })

  /**
   * R-P3-W 判据② 的那句"界面上得有一句话"。`native-login.test.ts` 里那几格断的是
   * 返回值 `status/reason`，而用户看的不是返回值 —— 这一格断的是**渲染出来的那一行字**：
   * 陌生人把自己那一趟的深链塞进来时，这台设备不落盘、停在登录屏，并且说得出为什么。
   * 少了这一格，"整条丢弃"可以做得完全静默（症状：点了登录，回到应用，什么也没发生）。
   */
  it('陌生编号的深链：屏幕停在登录页并写出一句中文，凭据一个字节都没落', async () => {
    const scope = globalThis as unknown as Record<string, unknown>
    const rows = new Map<string, string>()
    scope['Capacitor'] = {
      Plugins: {
        TuporSecureStore: {
          async get(a: { key: string }) { return { value: rows.get(a.key) ?? null } },
          async set(a: { key: string; value: string }) { rows.set(a.key, a.value) },
          async remove(a: { key: string }) { rows.delete(a.key) },
          async clear() { rows.clear() },
          async has(a: { key: string }) { return { value: rows.has(a.key) } },
          async keys() { return { keys: [...rows.keys()] } },
        },
        TuporDeepLink: {
          async getLaunchUrl() { return { url: `tupor://auth#access_token=别人的AT&refresh_token=别人的RT&expires_in=900&state=anotherDeviceNonce-99` } },
          async clearLaunchUrl() {},
          async openExternal() {},
        },
      },
    }
    try {
      const { attachDeepLink, beginLogin, useNativeDeepLink } = await import('../src/lib/native-login.js')
      const { attachSecureStore, useNativeSecureStore, peekAccess } = await import('../src/lib/secure-store.js')
      const { drainLaunchUrl, handoffNotice } = await import('../src/lib/native-login.js')
      expect(useNativeSecureStore()).toBe(true)
      expect(useNativeDeepLink()).toBe(true)
      await beginLogin('localDeviceNonce-01')
      handoffNotice.value = null
      const w = mount(LoginView)
      const r = await drainLaunchUrl()
      await flushPromises()
      expect(r.status).toBe('invalid')
      expect(peekAccess(), '别人的凭据落进了这台设备的 Keystore').toBeNull()
      expect(rows.has('tupor.access_token'), '那座桥被写过 access_token').toBe(false)
      const line = w.find('[data-test="handoff-notice"]')
      expect(line.exists(), '屏幕上没有那一行字：用户只会看见"点了登录没反应"').toBe(true)
      expect(line.text()).toContain('不是这台设备发起的')
      expect(w.find('[data-test="login"]').exists(), '被拒之后不该还让人以为已经登录了').toBe(true)
      attachDeepLink(null)
      attachSecureStore(null)
    } finally {
      delete scope['Capacitor']
    }
  })

  it('env.ts 用 pick 取值，不许出现 as string 断言与 ?? 兜底（R34-6）', () => {
    const src = code('src/env.ts')
    expect(src).toContain('import.meta.env.VITE_SSO_BASE')
    expect(src).toContain('import.meta.env.VITE_SSO_CLIENT_ID')
    // P3 批4 加的那一枚：同样只许走 pick，缺省是空串（= 同源），不许"顺手给个本地地址"当缺省。
    expect(src).toContain('import.meta.env.VITE_API_BASE')
    expect(/\bas\s+string\b/.test(src), 'as string 把 undefined 说成 string，?? 从此恒不触发').toBe(false)
    expect(/\?\?/.test(src), '兜底只在 pick 里发生').toBe(false)
    expect(src).toContain('pick(')
  })

  it('env.d.ts 补的是 ImportMetaEnv 窄化，仍然没有 *.vue 的 shim', () => {
    const dts = code('src/env.d.ts')
    expect(/interface ImportMetaEnv\b/.test(dts)).toBe(true)
    expect(/readonly VITE_SSO_BASE\?: string/.test(dts)).toBe(true)
    expect(/readonly VITE_SSO_CLIENT_ID\?: string/.test(dts)).toBe(true)
    expect(/declare\s+module\s+['"]\*\.vue['"]/.test(dts)).toBe(false)
  })

  it('.env.example 只提交这三个前端变量（不是 .env）', () => {
    const example = read('.env.example')
    expect(example).toContain('VITE_SSO_BASE=http://localhost:4000')
    expect(example).toContain('VITE_SSO_CLIENT_ID=tupor-dev')
    // P3 批4 加的第三枚：apk 的文档 Origin 不是服务器 Origin，相对路径打不到 API。
    // 缺省必须是**空**（= 同源那一路），因为"给个本地地址当缺省"会让 Web 部署静默变成跨域。
    expect(example).toContain('VITE_API_BASE=')
    expect(example).not.toMatch(/^VITE_API_BASE=.+\S$/m)
    // 键数也要钉住：往这份 example 里多塞一枚没人读的死键，是这一档最常漏的洞
    // （服务器侧由 `validate-env-surface` 管，前端这一份没有那道闸，所以在这里数）。
    const keys = example.split(/\r?\n/).filter((l) => /^[A-Z0-9_]+=/.test(l)).sort()
    expect(keys).toEqual(['VITE_API_BASE=', 'VITE_SSO_BASE=http://localhost:4000', 'VITE_SSO_CLIENT_ID=tupor-dev', 'VITE_VAPID_PUBLIC_KEY='])
    expect(example).not.toContain('SECRET')
  })

  it('登录页与 sso.ts 自己不发请求：视图只能调 lib/sso 的函数（fetch 门的这一格）', () => {
    for (const rel of ['src/views/LoginView.vue', 'src/lib/sso.ts']) {
      const src = code(rel)
      expect(/\bfetch\s*\(/.test(src), `${rel} 自己发了请求`).toBe(false)
      expect(/location\.assign|location\.replace/.test(src), `${rel} 换了别的跳法，绕过 authorizeUrl 的断言`).toBe(false)
    }
  })

  it('前端源码里一个 access_token / refresh_token 都不许出现（spec §4：Web 分支的凭据只在 httpOnly cookie 里）', () => {
    // 豁免只有两份文件，都是 P3 批4 开的：apk（原生分支）没有 cookie，凭据必须能落到 Keystore，
    // 而"从深链里读出那两枚"是它的前一步。豁免是**带条件**的，下面那段就是条件：
    // ① 碰了浏览器能读到的任何 storage 就作废（否则"原生那一支的凭据存储"会变成 Web 分支的
    //    localStorage 降级 —— 正是这一格本来要拦的事）；
    // ② 收凭据的那一份必须把值交给那座桥（`saveSession`），读深链的那一份必须只经由 secure-store
    //    那一个出口（import 它），否则豁免的是两个自己存凭据的地方。
    const EXEMPT: Record<string, (src: string) => void> = {
      'src/lib/secure-store.ts': (src) => {
        expect(src, 'secure-store.ts 必须真的把凭据交给那座桥').toContain('bridge.set')
      },
      'src/lib/native-login.ts': (src) => {
        expect(src, 'native-login.ts 只许通过 secure-store 那一个出口落凭据').toContain("from './secure-store.js'")
        expect(src, '深链那一份不许自己保存任何东西').toContain('saveSession(')
      },
    }
    const exemptPaths = new Set(Object.keys(EXEMPT).map((r) => path.resolve(WEB_ROOT, r)))
    const offenders = listSources(path.join(WEB_ROOT, 'src'))
      .filter((f) => /(access|refresh)_token/.test(stripComments(readFileSync(f, 'utf8'))))
    const outside = offenders.filter((f) => !exemptPaths.has(path.resolve(f)))
    expect(outside, '把桌面端的凭据读取抄进 Web 分支就等于把凭据交给页面脚本').toEqual([])

    for (const [rel, check] of Object.entries(EXEMPT)) {
      const src = code(rel)
      expect(
        /localStorage|sessionStorage|document\.cookie|indexedDB/i.test(src),
        `${rel} 碰了浏览器的存储 —— 豁免作废：那两枚只能进那座桥`
      ).toBe(false)
      check(src)
    }
  })
})

describe('浏览器禁用站点数据时登录仍然可用（防线是那一下点击，不是 sessionStorage）', () => {
  /** 让取值 `window.sessionStorage` 本身就抛（Safari 隐私模式、Chrome 关掉站点数据那一档的真实形态）。 */
  const blockStorage = (): (() => void) => {
    const original = Object.getOwnPropertyDescriptor(window, 'sessionStorage')
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get(): never { throw new Error('SecurityError：本站的站点数据被浏览器禁用') },
    })
    return (): void => {
      if (original) Object.defineProperty(window, 'sessionStorage', original)
      else Reflect.deleteProperty(window, 'sessionStorage')
    }
  }

  it('startLogin 不把异常抛给按钮：nonce 存不下也照样发起跳转', () => {
    const seen: string[] = []
    const restore = blockStorage()
    try {
      expect(() => startLogin('http://localhost:4000', 'tupor-dev', '/trash', (url) => seen.push(url))).not.toThrow()
      expect(seen).toHaveLength(1)
      const u = new URL(seen[0]!)
      expect(u.pathname).toBe('/authorize')
      expect(u.searchParams.get('redirect_uri')).toBe(location.origin + '/auth/callback')
      expect(u.searchParams.get('state'), 'nonce 照样生成，只是存不住').toBeTruthy()
    } finally {
      restore()
    }
  })

  it('读不到 nonce 时 state 只当「没验证」：授权码进入待确认，而不是被拒或自动放行', async () => {
    const exchange = vi.fn(async (): Promise<void> => undefined)
    setExchange(exchange)
    history.replaceState({}, '', '/auth/callback?sso_code=abc&state=%2Ftoday')
    const restore = blockStorage()
    try {
      expect(consumeSsoCode(), '存过 nonce 的这一页都读不到它，谈不上匹配').toBe('pending')
      expect(exchange).not.toHaveBeenCalled()
      expect(pendingCode.value).toBe('abc')

      expect(await confirmPendingLogin()).toBe('consumed')
      expect(exchange).toHaveBeenCalledTimes(1)
      expect(location.search, '确认之后地址栏必须干净').not.toContain('sso_code')
    } finally {
      restore()
      pendingCode.value = null
      lastError.value = null
    }
  })

  it('取消这条通路在存储被禁时也不炸：丢弃授权码、一个请求都不发', () => {
    const exchange = vi.fn(async (): Promise<void> => undefined)
    setExchange(exchange)
    history.replaceState({}, '', '/auth/callback?sso_code=zzz')
    const restore = blockStorage()
    try {
      expect(consumeSsoCode()).toBe('pending')
      expect(() => cancelPendingLogin()).not.toThrow()
      expect(exchange, '取消不算登录，也不许发请求').not.toHaveBeenCalled()
      expect(pendingCode.value).toBeNull()
      expect(location.search).not.toContain('sso_code')
    } finally {
      restore()
    }
  })
})
