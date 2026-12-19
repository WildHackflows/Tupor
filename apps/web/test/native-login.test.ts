import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  attachDeepLink, beginLogin, consumeAuthUrl, deepLinkAvailable, drainLaunchUrl, handoffNotice,
  newClientNonce, nonceMatches, openLoginPage, parseAuthUrl, pendingNonce, resetConsumedLink,
  setHandoffHandler, startLoginUrl, startNativeLogin, useNativeDeepLink,
} from '../src/lib/native-login.js'
import {
  PENDING_LOGIN_KEY, attachSecureStore, peekAccess, peekRefresh, wipeSession,
} from '../src/lib/secure-store.js'

const ACCESS = 'eyJhbGciOiJIUzI1NiJ9.AT-SENTINEL'
const REFRESH = 'RT-SENTINEL-0123456789'

/**
 * `state` 那一位现在是**端上自己发出去的编号**（计划 R-P3-W §3.3），不再是服务器那串签名。
 * 两个常量点名两件事：`PENDING` 是这台设备发出去的那一枚，`OTHER` 是别人那一趟的。
 * 后者正是这一刀要挡的受害者现场 —— 第三方自己走完 start/callback，把它的合法深链塞进来。
 */
const PENDING = 'testclientnonce-0001'
const OTHER = 'otherdevice-nonce-0001'

const link = (access = ACCESS, refresh = REFRESH, expiresIn = 900, state = PENDING): string =>
  `tupor://auth#access_token=${encodeURIComponent(access)}&refresh_token=${encodeURIComponent(refresh)}&expires_in=${String(expiresIn)}&state=${state}`

/** 假深链桥：一条躺着的 intent + 调用流水 + 一个可以被测试手动"投递"的监听器。 */
function fakeDeepLink(initial: string | null = link()) {
  let url = initial
  const calls: string[] = []
  let onOpenUrl: ((data: { url?: string | null }) => void) | null = null
  return {
    calls,
    peek: () => url,
    set: (v: string | null) => { url = v },
    /** 模拟"应用已在运行时系统把一条深链送回来"（真机上走 handleOnNewIntent → notifyListeners）。 */
    emit: (v: string) => { url = v; if (onOpenUrl) onOpenUrl({ url: v }) },
    listeners: () => (onOpenUrl ? 1 : 0),
    bridge: {
      async getLaunchUrl() { calls.push('getLaunchUrl'); return { url } },
      async clearLaunchUrl() { calls.push('clearLaunchUrl'); url = null },
      async openExternal(a: { url: string }) { calls.push(`openExternal:${a.url}`) },
      addListener(event: 'openUrl', cb: (data: { url?: string | null }) => void) {
        if (event !== 'openUrl') throw new Error(`监听器名不对：${event}`)
        onOpenUrl = cb
        calls.push('addListener')
        return { remove: async () => { onOpenUrl = null } }
      },
    },
  }
}

/** 假凭据存储桥：只认那两枚键名，别的都记成"没这回事"。 */
function fakeStore() {
  const store = new Map<string, string>()
  const calls: string[] = []
  let failWrites = false
  return {
    store,
    calls,
    failWrites(v: boolean) { failWrites = v },
    bridge: {
      async get(a: { key: string }) { return { value: store.get(a.key) ?? null } },
      async set(a: { key: string; value: string }) {
        calls.push(`set:${a.key}`)
        if (failWrites) throw new Error('系统密钥库当前不可用')
        store.set(a.key, a.value)
      },
      async remove(a: { key: string }) { store.delete(a.key) },
      async clear() { store.clear() },
      async has(a: { key: string }) { return { value: store.has(a.key) } },
      async keys() { return { keys: [...store.keys()] } },
    },
  }
}

const capScope = () => globalThis as unknown as Record<string, unknown>

beforeEach(async () => {
  delete capScope()['Capacitor']
  attachDeepLink(null)
  attachSecureStore(null)
  setHandoffHandler(null)
  resetConsumedLink()
  handoffNotice.value = null
  // 每一格都从"这台设备刚刚发出去一枚编号"开始 —— 那是深链能被认出来的唯一前提。
  await beginLogin(PENDING)
})

afterEach(() => {
  attachDeepLink(null)
  attachSecureStore(null)
  setHandoffHandler(null)
  resetConsumedLink()
  void wipeSession()
  vi.restoreAllMocks()
})

describe('读那条 URL（Task 24 判据里"什么算一次有效的回跳"）', () => {
  it('正常的 tupor://auth#… 读出两枚凭据', () => {
    const p = parseAuthUrl(link())
    expect(p.ok).toBe(true)
    if (p.ok) expect(p.handoff).toEqual({ access: ACCESS, refresh: REFRESH, expiresIn: 900 })
  })

  it('scheme 或 host 不对就不算回跳（同一条 scheme 以后还要接 tupor://task/<id>）', () => {
    for (const bad of [
      `https://auth#access_token=${ACCESS}&refresh_token=${REFRESH}`,
      `tupor://task/abc#access_token=${ACCESS}&refresh_token=${REFRESH}`,
      `tupor://AUTH#access_token=${ACCESS}&refresh_token=${REFRESH}`,
      '完全不像 URL 的一串',
    ]) {
      const p = parseAuthUrl(bad)
      expect(p.ok, bad).toBe(false)
    }
  })

  it('少一枚都不算：只有 access、只有 refresh、两枚都是空串', () => {
    const halves = [
      `tupor://auth#access_token=${ACCESS}`,
      `tupor://auth#refresh_token=${REFRESH}`,
      'tupor://auth#access_token=&refresh_token=&expires_in=900',
    ]
    for (const raw of halves) expect(parseAuthUrl(raw).ok, raw).toBe(false)
  })

  /**
   * 这条是为真机那一次红而加的：apk 的 WebView（Chrome 113）把 `tupor://auth#…` 解析成
   * `host='' / pathname='//auth'`，而 jsdom 给的是 `host='auth'` —— 按 `url.host` 判 host 的实现
   * 在这里全绿、在真机上永远"读不出凭据"。所以解析不许碰 URL 引擎，这一格的**真判据**在设备上：
   * `npm run smoke:deeplink` 的⑧（注入深链 → 应用自己把它落进 Keystore）。
   * 下面这两条只钉住"字符串自己拆"的形状：带不带尾斜杠都得认，而拼出来的 host 不许被当成 auth。
   */
  it('带尾斜杠也认，多个字符都不许当成 auth（不许再去问 URL 引擎）', () => {
    expect(parseAuthUrl('tupor://auth/#access_token=a&refresh_token=b').ok).toBe(true)
    for (const bad of ['tupor://authx#access_token=a&refresh_token=b', 'tupor://auth?access_token=a&refresh_token=b', 'tupor://auth']) {
      expect(parseAuthUrl(bad).ok, bad).toBe(false)
    }
  })

  it('expires_in 缺省或非法时不炸，也不假装知道（给 0，续期只认 401 那一条路）', () => {
    const noExp = 'tupor://auth#access_token=a&refresh_token=b'
    const p = parseAuthUrl(noExp)
    expect(p.ok).toBe(true)
    if (p.ok) expect(p.handoff.expiresIn).toBe(0)
    const junk = parseAuthUrl('tupor://auth#access_token=a&refresh_token=b&expires_in=没有这个数')
    if (junk.ok) expect(junk.handoff.expiresIn).toBe(0)
    else expect.unreachable('非法 expires_in 不该让一次有效回跳变无效')
  })

  it('拒绝理由里不含提交上来的任何片段（那句话要显示在界面上，而 URL 是外部可伪造的输入）', () => {
    const p = parseAuthUrl('tupor://auth#access_token=只有这一枚而且很长很长')
    expect(p.ok).toBe(false)
    if (!p.ok) expect(p.reason).not.toContain('很长很长')
  })
})

describe('落 Keystore 与"那条 URL 哪儿都不去"（Task 24 判据②）', () => {
  it('consumeAuthUrl 成功：两枚都进了那座桥，而 location / cookie / storage 里一个都找不到', async () => {
    const s = fakeStore()
    attachSecureStore(s.bridge)
    const r = await consumeAuthUrl(link())
    expect(r.status).toBe('saved')
    expect(s.calls).toEqual(['set:tupor.access_token', 'set:tupor.refresh_token'])
    expect(peekAccess()).toBe(ACCESS)
    expect(peekRefresh()).toBe(REFRESH)
    expect(document.cookie).not.toContain('SENTINEL')
    expect(window.location.href).not.toContain('SENTINEL')
    expect(window.localStorage.length).toBe(0)
    expect(window.sessionStorage.length).toBe(0)
  })

  it('没有安全存储时不降级：报 invalid 且一个 set 都没发生', async () => {
    const s = fakeStore()
    const r = await consumeAuthUrl(link())
    expect(r.status).toBe('invalid')
    expect(r.reason).toMatch(/没有可用的安全存储/)
    expect(s.calls).toEqual([])
    expect(peekAccess()).toBeNull()
  })

  it('密钥库打不开（设备还没解锁那一档）时报中文并停在未登录，而不是换个地方存', async () => {
    const s = fakeStore()
    s.failWrites(true)
    attachSecureStore(s.bridge)
    const r = await consumeAuthUrl(link())
    expect(r.status).toBe('invalid')
    expect(r.reason).toMatch(/系统密钥库当前不可用/)
    expect(peekAccess()).toBeNull()
  })

  it('空/缺失的 URL 是"这一次不是深链带起来的"，不是错误', async () => {
    expect((await consumeAuthUrl(null)).status).toBe('none')
    expect((await consumeAuthUrl(undefined)).status).toBe('none')
    expect((await consumeAuthUrl('')).status).toBe('none')
  })
})

describe('原生侧那一条只吃一次（口径 2：登出之后冷启不许被旧深链登回来）', () => {
  it('drainLaunchUrl 消费成功之后一定 clearLaunchUrl', async () => {
    const d = fakeDeepLink()
    const s = fakeStore()
    attachDeepLink(d.bridge)
    attachSecureStore(s.bridge)
    const r = await drainLaunchUrl()
    expect(r.status).toBe('saved')
    expect(d.calls).toEqual(['getLaunchUrl', 'clearLaunchUrl'])
    expect(d.peek()).toBeNull()
  })

  it('连吃两次：第二次是 none（同一条凭据不会被重复落盘）', async () => {
    const d = fakeDeepLink()
    const s = fakeStore()
    attachDeepLink(d.bridge)
    attachSecureStore(s.bridge)
    expect((await drainLaunchUrl()).status).toBe('saved')
    expect((await drainLaunchUrl()).status).toBe('none')
    expect(s.calls).toEqual(['set:tupor.access_token', 'set:tupor.refresh_token'])
  })

  it('坏的那一条同样要清掉，否则每次冷启都再吃一次垃圾', async () => {
    const d = fakeDeepLink('tupor://auth#access_token=只有这一枚')
    attachDeepLink(d.bridge)
    attachSecureStore(fakeStore().bridge)
    const r = await drainLaunchUrl()
    expect(r.status).toBe('invalid')
    expect(d.calls).toContain('clearLaunchUrl')
    expect(d.peek()).toBeNull()
  })

  it('没有桥时是 none，不抛（浏览器里根本不该走到这条路）', async () => {
    expect(deepLinkAvailable()).toBe(false)
    await expect(drainLaunchUrl()).resolves.toEqual({ status: 'none' })
  })
})

describe('发起那一跳与那座桥的取法', () => {
  it('startLoginUrl 把尾斜杠收掉，指到 /auth/native/start，并把端上那枚编号挂在查询串上', () => {
    expect(startLoginUrl('http://127.0.0.1:4310/', PENDING)).toBe(`http://127.0.0.1:4310/auth/native/start?nonce=${PENDING}`)
    expect(startLoginUrl('https://tupor.wildcreator.top', OTHER)).toBe(`https://tupor.wildcreator.top/auth/native/start?nonce=${OTHER}`)
  })

  it('openLoginPage 走的是那座桥，桥不在就回一句中文（不抛）', async () => {
    const d = fakeDeepLink()
    const missing = await openLoginPage('http://127.0.0.1:4310')
    expect(missing.ok).toBe(false)
    expect(missing.reason).toMatch(/没有深链桥/)
    attachDeepLink(d.bridge)
    const started = await openLoginPage('http://127.0.0.1:4310/')
    expect(started).toEqual({ ok: true })
    // 发出去的那一枚必须就是本地存下的那一枚：两者不是同一枚时，回来那一条永远不会被认出来
    // （症状是"登录看着走完了，应用还停在登录屏"）。
    expect(d.calls.filter((c) => c.startsWith('openExternal:'))).toHaveLength(1)
    const sent = d.calls.find((c) => c.startsWith('openExternal:')) ?? ''
    const nonce = new URL(sent.slice('openExternal:'.length)).searchParams.get('nonce') ?? ''
    expect(nonce, '发出去的查询串上没有编号').toBe(await pendingNonce())
    expect(nonce.length, '编号太短，撞库成本太低').toBeGreaterThanOrEqual(16)
    expect(nonce).not.toBe(PENDING)
  })

  it('有 openAuth 时走应用内 WebView：回跳 URL 被直接消费，成功回 ok（不碰 openExternal）', async () => {
    const d = fakeDeepLink(null)
    const s = fakeStore()
    attachSecureStore(s.bridge)
    attachDeepLink({
      ...d.bridge,
      async openAuth(a: { url: string }) {
        d.calls.push(`openAuth:${a.url}`)
        // 真机上的 WebView 会把服务器回跳原样交回来：编号就是刚发出去的那一枚。
        const nonce = new URL(a.url).searchParams.get('nonce') ?? ''
        return { url: link(ACCESS, REFRESH, 900, nonce) }
      },
    })
    const r = await openLoginPage('http://127.0.0.1:4310')
    expect(r).toEqual({ ok: true })
    expect(peekAccess()).toBe(ACCESS)
    expect(d.calls.filter((c) => c.startsWith('openExternal:'))).toHaveLength(0)
    expect(d.calls.filter((c) => c.startsWith('openAuth:'))).toHaveLength(1)
  })

  it('应用内登录窗口被用户关掉：回 {ok:false, reason}，一枚凭据都不落', async () => {
    const d = fakeDeepLink(null)
    const s = fakeStore()
    attachSecureStore(s.bridge)
    attachDeepLink({ ...d.bridge, async openAuth() { return { url: null } } })
    const r = await openLoginPage('http://127.0.0.1:4310')
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/登录没有完成/)
    expect(peekAccess()).toBeNull()
  })

  /**
   * 应用内那一扇窗并不改变 R-P3-W 的判据：WebView 交回来的只是一条**外部可伪造**的字符串，
   * 编号对不上就整条丢弃（"别人账号的合法回跳"仍然是最要防的那一现场）。
   * 这一格钉的是"新通路没有绕开旧门"，不是重复上面那条解析用例。
   */
  it('应用内回跳的编号不是这一趟发出去的：不落凭据，回中文 reason', async () => {
    const d = fakeDeepLink(null)
    const s = fakeStore()
    attachSecureStore(s.bridge)
    attachDeepLink({ ...d.bridge, async openAuth() { return { url: link(ACCESS, REFRESH, 900, OTHER) } } })
    const r = await openLoginPage('http://127.0.0.1:4310')
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/不是这台设备发起的/)
    expect(peekAccess()).toBeNull()
    expect(peekRefresh()).toBeNull()
    // 只数凭据那两枚：`beginLogin()` 本身会写一次 pending 编号（那是这一趟的发起记录，不是登录态）。
    expect(s.calls.filter((c) => c.includes('access_token') || c.includes('refresh_token')),
      '编号不对却落了盘 —— 这台设备就登在别人的账号上了').toEqual([])
    expect(handoffNotice.value).toMatch(/不是这台设备发起的/)
  })

  it('openAuth 自己失败（窗口起不来）：回中文 reason，不落凭据', async () => {
    const d = fakeDeepLink(null)
    const s = fakeStore()
    attachSecureStore(s.bridge)
    attachDeepLink({
      ...d.bridge,
      async openAuth() { throw new Error('这台设备上没有能打开它的应用') },
    })
    const r = await openLoginPage('http://127.0.0.1:4310')
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/没能打开登录页/)
    expect(peekAccess()).toBeNull()
    expect(s.calls.filter((c) => c.includes('access_token') || c.includes('refresh_token'))).toEqual([])
  })

  it('浏览器里 useNativeDeepLink 回假；原生但插件没注册就抛，不静默降级', () => {
    expect(useNativeDeepLink()).toBe(false)
    capScope()['Capacitor'] = { Plugins: {} }
    expect(() => useNativeDeepLink()).toThrow(/TuporDeepLink/)
    expect(deepLinkAvailable()).toBe(false)
    capScope()['Capacitor'] = { Plugins: { TuporDeepLink: fakeDeepLink().bridge } }
    expect(useNativeDeepLink()).toBe(true)
    expect(deepLinkAvailable()).toBe(true)
  })
})

/**
 * 装配层视角（Task 24 判据③的两条入口）。
 * 为什么这几格值得单独写：Capacitor 的 notifyListeners 传了 retain，它会把监听器注册之前
 * 会把**监听器注册之前**发过的事件在注册那一刻一次补齐（本机实测：注册时已经躺着 3 条，回调连吃 3 次），
 * 所以"冷启动 drain 到的那一条"与"事件补发的同一条"必然成对出现 —— 不去重就是重复落盘两次。
 */
describe('两条入口与那条去重（装配层视角）', () => {
  /** 事件那边是 `void deliver(...)`，等微任务队列排空就行，不需要真定时器。 */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
  }

  it('startNativeLogin：注册监听、吃掉冷启动那条，但冷启动这条不通知装配层', async () => {
    const d = fakeDeepLink()
    const s = fakeStore()
    const handoff = vi.fn(async () => {})
    attachDeepLink(d.bridge)
    attachSecureStore(s.bridge)
    setHandoffHandler(handoff)
    const r = await startNativeLogin()
    expect(r.status).toBe('saved')
    expect(d.calls).toContain('addListener')
    // 主流程紧接着自己 probe → wire（`main.ts`），在这里再装配一次就是装载两遍、界面闪一次空态
    expect(handoff).not.toHaveBeenCalled()
    expect(s.calls).toEqual(['set:tupor.access_token', 'set:tupor.refresh_token'])
  })

  it('运行中收到的那一条经监听落盘，并真的通知了装配层', async () => {
    const d = fakeDeepLink(null)
    const s = fakeStore()
    const handoff = vi.fn(async () => {})
    attachDeepLink(d.bridge)
    attachSecureStore(s.bridge)
    setHandoffHandler(handoff)
    expect((await startNativeLogin()).status).toBe('none')
    d.emit(link())
    await settle()
    expect(handoff).toHaveBeenCalledTimes(1)
    expect(peekAccess()).toBe(ACCESS)
    expect(d.peek()).toBeNull()
  })

  it('同一条 URL 被 drain 与补发事件各递一次，也只落一次盘', async () => {
    const d = fakeDeepLink()
    const s = fakeStore()
    const handoff = vi.fn(async () => {})
    attachDeepLink(d.bridge)
    attachSecureStore(s.bridge)
    setHandoffHandler(handoff)
    await startNativeLogin()
    d.emit(link())          // 真机上那条 retained 事件就在注册这一刻进来
    await settle()
    expect(s.calls).toEqual(['set:tupor.access_token', 'set:tupor.refresh_token'])
    expect(handoff).not.toHaveBeenCalled()
    expect(d.calls.filter((c) => c === 'clearLaunchUrl')).toEqual(['clearLaunchUrl'])
  })

  it('登出之后（resetConsumedLink + 重新发起）同一条可以重新落盘 —— 重新登录那条路没被去重堵死', async () => {
    const d = fakeDeepLink()
    const s = fakeStore()
    attachDeepLink(d.bridge)
    attachSecureStore(s.bridge)
    await startNativeLogin()
    await wipeSession()
    resetConsumedLink()
    // 重新发起一次登录（R-P3-W §3.4：上一趟那枚编号已经被吃掉了，重来一次才有新的可比对值）。
    await beginLogin(PENDING)
    d.set(link())
    expect((await drainLaunchUrl()).status).toBe('saved')
    // 数的是"凭据被写了几次"（两轮各两枚）；pending 那一条是登录编号的记账，不算凭据落盘。
    expect(s.calls.filter((c) => !c.includes(PENDING_LOGIN_KEY))).toHaveLength(4)
    expect(peekAccess()).toBe(ACCESS)
  })

  it('没有桥时 startNativeLogin 是 none，不抛（浏览器里根本不该装配这一段）', async () => {
    await expect(startNativeLogin()).resolves.toEqual({ status: 'none' })
  })
})

/**
 * 与 `secure-store.test.ts` 同一套理由：Java/manifest 那三格的验收要真机，
 * jsdom 只能钉住"两边写的是同一串"和"注册位没挪"。运行时可达性由
 * `npm run smoke:deeplink` 在设备上验（它把一条真深链注进模拟器再读回来）。
 */
describe('原生侧的字面量', () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
  const plugin = () => read('../../android/android/app/src/main/java/top/wildcreator/tupor/TuporDeepLinkPlugin.java')
  const manifest = () => read('../../android/android/app/src/main/AndroidManifest.xml')

  it('插件名两边一致', () => {
    expect(plugin()).toContain('@CapacitorPlugin(name = "TuporDeepLink")')
  })

  it('MainActivity 把这座桥在 super.onCreate 之前注册进去', () => {
    const main = read('../../android/android/app/src/main/java/top/wildcreator/tupor/MainActivity.java')
    expect(main.indexOf('registerPlugin(TuporDeepLinkPlugin.class)')).toBeGreaterThanOrEqual(0)
    expect(main.indexOf('registerPlugin(TuporDeepLinkPlugin.class)')).toBeLessThan(main.indexOf('super.onCreate(savedInstanceState)'))
  })

  it('manifest 里有 tupor scheme 的 VIEW 过滤器，而且带 BROWSABLE（浏览器跳过来必须带这一条）', () => {
    const xml = manifest()
    expect(xml).toContain('<data android:scheme="tupor" />')
    expect(xml).toContain('android.intent.action.VIEW')
    expect(xml).toContain('android.intent.category.BROWSABLE')
    expect(xml, 'singleTask 是"应用已在运行时走 onNewIntent"的前提').toContain('android:launchMode="singleTask"')
  })

  it('openExternal 只放 http/https 出去（file/content 是白送的任意文件读）', () => {
    expect(plugin()).toContain('scheme.equals("http") || scheme.equals("https")')
  })

  it('start 那一跳的查询串里有 nonce 这个键（端上口径的字面量，两处必须同一份）', () => {
    // 2026-11 并流之后这条字面量住在 core（三端共用一份），所以源码护栏跟着搬家：
    // 只读 web 那份已经读不到它了 —— 那正是"单一来源"该有的结果，不是把判据删掉。
    expect(read('../../../packages/core/src/deeplink.ts')).toContain('/auth/native/start?nonce=')
    expect(startLoginUrl('https://api.test/', 'abc')).toBe('https://api.test/auth/native/start?nonce=abc')
    expect(read('../src/lib/secure-store.ts')).toContain("export const PENDING_LOGIN_KEY = 'tupor.pending_login_nonce'")
  })
})

/**
 * R-P3-W 的端上那一半：这一刀的全部价值就在这几格里。
 *
 * 受害者：被人塞了一条 `tupor://auth#…` 深链的那台手机。那条链可以完全合法 ——
 * 服务器签的、没用过、没过期，凭据属于**攻击者自己的账号**。端上没有可比对的值时，
 * 那台手机就悄悄登在了别人账号上，界面毫无异常，清单里全是别人的数据。
 * 所以现在：发起前把编号存下 → 回来先比对 → 不等整条丢弃 → 比对过就作废。
 */
describe('比对那一环（判据①②③的端上侧）', () => {
  it('① 编号对得上：两枚凭据真的交给了那座桥', async () => {
    const s = fakeStore()
    attachSecureStore(s.bridge)
    const r = await consumeAuthUrl(link())
    expect(r.status).toBe('saved')
    expect(s.calls).toEqual(['set:tupor.access_token', 'set:tupor.refresh_token'])
    expect(peekAccess()).toBe(ACCESS)
  })

  it('② 陌生编号（签名那一侧再合法也不是这台设备发起的）：不落盘，且界面有一句话', async () => {
    const s = fakeStore()
    attachSecureStore(s.bridge)
    const r = await consumeAuthUrl(link(ACCESS, REFRESH, 900, OTHER))
    expect(r.status, '别人的深链竟然落了盘 —— 这台手机就登在别人账号上了').toBe('invalid')
    expect(r.reason, '拒了却没说话，用户只会看见"点了没反应"').toMatch(/不是这台设备发起的/)
    expect(s.calls, '比对不等还写出凭据').toEqual([])
    expect(peekAccess()).toBeNull()
    expect(handoffNotice.value).toMatch(/不是这台设备发起的/)
  })

  it('② 坏的那一条照样从原生侧清掉（躺在 intent 里就是下次冷启再吃一次）', async () => {
    const d = fakeDeepLink(link(ACCESS, REFRESH, 900, OTHER))
    const s = fakeStore()
    attachDeepLink(d.bridge)
    attachSecureStore(s.bridge)
    expect((await drainLaunchUrl()).status).toBe('invalid')
    expect(d.calls).toContain('clearLaunchUrl')
    expect(d.peek()).toBeNull()
    expect(s.calls).toEqual([])
  })

  it('③ 同一枚编号用过即作废：第二条同编号的深链被拒', async () => {
    const s = fakeStore()
    attachSecureStore(s.bridge)
    expect((await consumeAuthUrl(link('第一趟的-AT', '第一趟的-RT'))).status).toBe('saved')
    // 换了凭据、没换编号：另一枚 token 也等着同一条链的形状
    const second = await consumeAuthUrl(link('第二趟的-AT', '第二趟的-RT'))
    expect(second.status, '同一枚编号被用了第二次 —— "用过即作废"那一步没生效').toBe('invalid')
    expect(second.reason).toMatch(/不是这台设备发起的/)
    expect(peekAccess(), '第二次落盘把第一趟的凭据覆盖了').toBe('第一趟的-AT')
  })

  it('③ 作废之后桥上那份也一起没了（不是只清了内存里那一份）', async () => {
    const s = fakeStore()
    attachSecureStore(s.bridge)
    await beginLogin(PENDING)
    expect(s.store.get(PENDING_LOGIN_KEY)).toBe(PENDING)
    await consumeAuthUrl(link())
    expect(s.store.has(PENDING_LOGIN_KEY), '桥上还躺着那一枚，重启之后又被认出来一次').toBe(false)
    expect(await pendingNonce()).toBeNull()
  })

  it('手上没有 pending（从没发起 / 进程被杀之后）时任何深链都拒：这一格必须 fail closed', async () => {
    const s = fakeStore()
    attachSecureStore(s.bridge)
    handoffNotice.value = null
    const fresh = await beginLogin()
    await consumeAuthUrl(link(ACCESS, REFRESH, 900, fresh))
    // 现在重放同一枚编号的那一条之前，先把本地那一份抹掉（模拟进程被杀之后内存与桥都空了）
    await beginLogin('')
    expect((await consumeAuthUrl(link('第三趟的-AT', '第三趟的-RT'))).status).toBe('invalid')
    expect(peekAccess(), '没有可比对的值却落了盘，等于回到洞还在的那个形状').not.toBe('第三趟的-AT')
  })

  it('深链里压根没有 state（旧口径那一条）：不算这台设备发起的', async () => {
    const s = fakeStore()
    attachSecureStore(s.bridge)
    const legacy = `tupor://auth#access_token=${ACCESS}&refresh_token=${REFRESH}&expires_in=900`
    expect((await consumeAuthUrl(legacy)).status).toBe('invalid')
    expect(s.calls).toEqual([])
  })

  it('拒绝那句话里不含编号本身（那句话要上界面，而深链是外部可伪造的输入）', async () => {
    const s = fakeStore()
    attachSecureStore(s.bridge)
    const noisy = 'BADNONCE-带中文与空格的注入面'
    const r = await consumeAuthUrl(link(ACCESS, REFRESH, 900, noisy))
    expect(r.status).toBe('invalid')
    expect(r.reason ?? '', '那句话会上界面，把提交上来的片段读出来就等于开一个 XSS 面').not.toContain('带中文与空格')
    expect(handoffNotice.value ?? '').not.toContain('带中文与空格')
  })
})

/**
 * 比对本身：`nonceMatches` 是这一刀的牙（变异"把端上比对改成恒真"就是把它换成 `() => true`）。
 * 定长写法是抄桌面车道 `deep-link.ts:48-52` 那条结论 —— Web 侧没有 `node:crypto` 的
 * `timingSafeEqual`，而逐字节 XOR 累积比"遇到第一个不同就 return"少泄漏一位时间差。
 * 这里比的是长度泄漏而不是密码学强度：编号是端上随机数、不走网络回传，
 * 真正的要求是"别在比对之前先按长度短路"（那会让同一台设备的两枚不同长度编号一眼可分）。
 */
describe('nonceMatches 与编号的形状', () => {
  it('相同才真：等长、含连字符；空对空必须假（没发起过登录时收到交接就是攻击面）', () => {
    expect(nonceMatches(PENDING, PENDING)).toBe(true)
    // 这一格 2026-11 并流时从 `true` 改成 `false`：旧实现让"本机没发起过登录 + 深链里没有 state"
    // 两边都是空串而判真，等于任何人构造一条不带 state 的 `tupor://auth#…` 就能把会话塞进设备。
    // 桌面车道 `matchesExpected` 一直是"expected 为空永远为假"，两端现在同一口径。
    expect(nonceMatches('', '')).toBe(false)
    expect(nonceMatches('', null)).toBe(false)
    expect(nonceMatches('', undefined)).toBe(false)
  })

  it('不同就假：只差最后一位、只差第一位、长度不同、空对非空', () => {
    expect(nonceMatches(PENDING, `${PENDING.slice(0, -1)}9`)).toBe(false)
    expect(nonceMatches(PENDING, `X${PENDING.slice(1)}`)).toBe(false)
    expect(nonceMatches(PENDING, `${PENDING}0`)).toBe(false)
    expect(nonceMatches('', PENDING)).toBe(false)
    expect(nonceMatches(PENDING, '')).toBe(false)
  })

  it('比对的次数只由较长者决定：长度不同也不许早退', () => {
    // 观测面：把两边都塞进同一个长度上限，短的那一枚补零后逐字节走完 ——
    // 只要实现里出现 `if (a.length !== b.length) return false` 这种早退，这一格仍然真，
    // 所以下面这条断的是"值不同必假"，而恒定时间那一半由上面两格的形状钉住。
    const a = 'a'.repeat(64)
    const b = `${'a'.repeat(63)}b`
    expect(nonceMatches(a, b)).toBe(false)
    expect(nonceMatches(b, a)).toBe(false)
    expect(nonceMatches(a, a)).toBe(true)
  })

  it('newClientNonce 每次给一枚新的、字符集与长度合规的编号', () => {
    const one = newClientNonce()
    const two = newClientNonce()
    expect(one).not.toHaveLength(0)
    expect(/^[A-Za-z0-9_-]{16,64}$/.test(one), `形状不合规：${one}`).toBe(true)
    expect(one).not.toBe(two)
  })

  it('beginLogin 之后 pendingNonce 就是那一枚，且不传参时是自己生成的', async () => {
    await beginLogin(PENDING)
    expect(await pendingNonce()).toBe(PENDING)
    const generated = await beginLogin()
    expect(generated).not.toBe(PENDING)
    expect(await pendingNonce()).toBe(generated)
  })

  it('④ 桥在的时候那份 pending 落进 Keystore（它要活过浏览器那一趟应用被杀）', async () => {
    const s = fakeStore()
    attachSecureStore(s.bridge)
    const n = await beginLogin(PENDING)
    expect(s.store.get(PENDING_LOGIN_KEY)).toBe(n)
  })

  it('冷启动从桥上读回 pending：内存空了也还认得出自己是发起方', async () => {
    const s = fakeStore()
    // 先把那一份躺在"桥"上，再在**桥还没挂上**的时候清掉内存那一份 —— 这就是"应用被系统回收过"
    // 的形状：Keystore 还在，进程里的变量没了。桥挂上之后再清会把两份一起清掉，测不到这一格。
    s.store.set(PENDING_LOGIN_KEY, PENDING)
    await beginLogin('')
    attachSecureStore(s.bridge)
    expect(await pendingNonce(), '内存那份没了就不认了 —— 被杀过一次就永远登不回来').toBe(PENDING)
    expect((await consumeAuthUrl(link())).status).toBe('saved')
  })

  it('重新发起一次登录会把上一枚换掉：上一趟那条链不再算数', async () => {
    const s = fakeStore()
    attachSecureStore(s.bridge)
    const a = await beginLogin()
    const b = await beginLogin()
    expect(a).not.toBe(b)
    // 用户点了两次登录（很常见），浏览器那一趟只会有其中一次真的走完。
    expect((await consumeAuthUrl(link(ACCESS, REFRESH, 900, a))).status, '上一趟的编号竟然还算数').toBe('invalid')
    expect(peekAccess(), '被拒的一跳还是落了盘').toBeNull()
    // 现在这一趟（b）也一样作废了 —— 一次比对只值一次，重来要重新点登录，这是有意的 fail closed：
    // 编号是走查询串的（浏览器历史与服务器访问日志都读得到），不像 token 那样"只有发出去的人知道"。
    expect((await consumeAuthUrl(link(ACCESS, REFRESH, 900, b))).status).toBe('invalid')
    const c = await beginLogin()
    expect((await consumeAuthUrl(link(ACCESS, REFRESH, 900, c))).status).toBe('saved')
  })
})
