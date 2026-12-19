import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import SettingsView from '../src/views/SettingsView.vue'
import {
  PUSH_FAILURE_TEXT, disableBrowserNotifications, enableBrowserNotifications, isNativeApp, pushAvailability, readPushStatus,
} from '../src/lib/push.js'
import { session } from '../src/stores/session.js'
import { attachEngine } from '../src/stores/sync.js'
import { installClock, jsonResponse, mePayload, must } from './helpers/identity.js'

/**
 * Task 2d · Web 接收面的订阅入口（spec §7.4）。
 *
 * 这个文件守的不变量，与"破了谁受害"：
 *
 * | 不变量 | 破了现场的痛 |
 * | --- | --- |
 * | apk 里一次 `pushManager.subscribe` 都不调 | WebView 里没有 `PushManager`（2026-10-05 实测 `hasPush=false`），硬订等于在服务器上留一条永远发不出去的订阅，用户以为手机靠推送响 |
 * | 三类失败各给一句中文（无权限 / 非安全上下文 / 浏览器不支持） | 只剩一句 `AbortError`，用户不知道下一步做什么 |
 * | 没配公钥就不开那一发订阅 | 随便填一串会让浏览器订上一条签不出去的订阅，现场是"推送不响" |
 * | 订阅 + 上报 + 打开总开关 **三步都成才算成** | 只有前两步时 `push_opt_in` 仍是 0，dispatcher 一条都不发，而界面写着"已开启"（那是谎） |
 * | 设置页那格写着两句实话 | 「实时推送已开启」是本期明确不许出现的话（spec §7.1 下界第 ② 条） |
 *
 * `lib/env` 是被 mock 的：`env.ts` 在模块求值时读 `import.meta.env`，而本文件要在同一个进程里
 * 既测"配了公钥"也测"没配公钥"，所以用 `vi.hoisted` 拿一个可改的槽，getter 形式交出去
 * （具名 import 是活绑定，取值发生在调用那一刻）。
 */
const envStub = vi.hoisted((): { key: string } => ({ key: '' }))
vi.mock('../src/env.js', () => ({
  SSO_BASE: 'http://sso.test',
  CLIENT_ID: 'tupor-dev',
  // `lib/api.ts` 从 P3 批4 起会读这一枚（原生支路的绝对地址）：桩里不给它，取模块时当场抛
  // "No API_BASE export is defined on the mock"，红的就不是被测面而是桩本身。空串 = 同源那一路。
  API_BASE: '',
  get VAPID_PUBLIC_KEY() { return envStub.key },
}))

/** 65 字节未压缩 P-256 点的 base64url 写法（长度才是判据，这一串不是真密钥）。 */
const PUBLIC_KEY = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 7)]).toString('base64url')
const ENDPOINT = 'https://push.example.invalid/push/abc'
const KEYS = { p256dh: 'B'.repeat(86), auth: 'A'.repeat(22) }

interface Shims {
  subscribe: ReturnType<typeof vi.fn>
  unsubscribe: ReturnType<typeof vi.fn>
  calls: string[]
  bodies: Record<string, unknown>[]
}

/**
 * 装一台"能订阅的浏览器"：`navigator.serviceWorker` + `PushManager` + `isSecureContext`。
 * 三样都要（`pushAvailability()` 认的就是这三样），且全部走 `configurable` 定义、`afterEach` 还原。
 *
 * `getSubscription()` 读的是闭包里那一个活状态：订阅之后它必须回那条订阅，
 * 否则设置页里"已开启"那一格是硬写出来的而不是读出来的（那正是本仓点名禁止的假绿）。
 */
function installBrowser(o: { subscribed?: boolean; subscribeError?: unknown } = {}): Shims {
  /** 浏览器给的 `PushSubscription`：`toJSON()` 那份是我们要上报的，`unsubscribe()` 是关掉那一步要调的。 */
  const makeSubscription = (): unknown => ({
    endpoint: ENDPOINT,
    keys: { ...KEYS },
    toJSON: (): unknown => ({ endpoint: ENDPOINT, keys: { ...KEYS } }),
    unsubscribe: async (): Promise<boolean> => {
      await unsubscribe()
      current = null
      return true
    },
  })
  let current: unknown = o.subscribed === true ? makeSubscription() : null
  const subscribe = vi.fn(async (): Promise<unknown> => {
    if (o.subscribeError !== undefined) throw o.subscribeError
    current = makeSubscription()
    return current
  })
  const unsubscribe = vi.fn(async (): Promise<void> => { /* 浏览器那边退订：桩只记次数 */ })
  const registration = { pushManager: { getSubscription: async (): Promise<unknown> => current, subscribe, unsubscribe } }
  const container = { getRegistration: async (): Promise<unknown> => registration }
  Object.defineProperty(navigator, 'serviceWorker', { value: container, configurable: true })
  vi.stubGlobal('PushManager', class {})
  vi.stubGlobal('isSecureContext', true)
  const calls: string[] = []
  const bodies: Record<string, unknown>[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    calls.push(url)
    bodies.push(init?.body === undefined ? {} : JSON.parse(String(init.body)) as Record<string, unknown>)
    if (url === '/api/me') return jsonResponse(200, mePayload())
    if (url === '/api/push/subscribe') return jsonResponse(200, { ok: true, id: 's1' })
    if (url === '/api/push/unsubscribe') return jsonResponse(200, { ok: true, removed: 1 })
    return jsonResponse(404, { error: { code: 'SERVER', message: '接口不存在' } })
  }))
  return { subscribe, unsubscribe, calls, bodies }
}

/** 这一台是 apk：`window.Capacitor` 挂着（实测值就是 Capacitor 自己注入的那枚对象）。 */
function installNativeWebView(): void {
  vi.stubGlobal('Capacitor', { Plugins: {} })
}

const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')

beforeEach(() => {
  envStub.key = PUBLIC_KEY
  installClock()
  attachEngine(null)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  if (originalServiceWorker === undefined) Reflect.deleteProperty(navigator, 'serviceWorker')
  else Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
  session.user = null
  session.state = 'anon'
})

describe('lib/push.ts 的能力判据', () => {
  it('apk（垫片里挂了 window.Capacitor）里 enableBrowserNotifications 一次 pushManager.subscribe 都不调', async () => {
    // 能力齐备但仍然判 apk：这条用例断的正是"apk 一票否决"排在能力判据之前。
    const browser = installBrowser()
    installNativeWebView()
    expect(isNativeApp(), '前置：window.Capacitor 挂着才算 apk').toBe(true)
    expect(pushAvailability()).toBe('native')
    const out = await enableBrowserNotifications()
    expect(out.ok, 'apk 里开浏览器通知不许算成成功').toBe(false)
    expect(browser.subscribe, 'apk 里一次订阅都不许调：WebView 没有 PushManager').not.toHaveBeenCalled()
    expect(browser.calls, 'apk 里一个请求都不该发出去').toEqual([])
    expect(out.ok === false ? out.message : '').toBe(PUSH_FAILURE_TEXT.native)
  })

  it('disableBrowserNotifications 在 apk 里也一句一个请求都不发', async () => {
    const browser = installBrowser()
    installNativeWebView()
    const out = await disableBrowserNotifications()
    expect(out.ok).toBe(false)
    expect(browser.unsubscribe).not.toHaveBeenCalled()
    expect(browser.calls).toEqual([])
  })

  it('三类不可用各给一句中文：浏览器不支持 / 非安全上下文 / 无权限', async () => {
    // ① 浏览器不支持：这台什么都没有（jsdom 现状）。
    expect(pushAvailability(), 'jsdom 里没有 serviceWorker 也没有 PushManager').toBe('unsupported')
    const unsupported = await enableBrowserNotifications()
    expect(unsupported.ok).toBe(false)
    expect(unsupported.ok === false ? unsupported.message : '').toBe(PUSH_FAILURE_TEXT.unsupported)
    expect(unsupported.ok === false ? unsupported.message : '', '这句话要说得出现场').toContain('不支持')

    // ② 非安全上下文：http 访问时浏览器根本不给 SW，但运维要改的是那个 http。
    installBrowser()
    vi.stubGlobal('isSecureContext', false)
    expect(pushAvailability()).toBe('insecure')
    const insecure = await enableBrowserNotifications()
    expect(insecure.ok === false ? insecure.message : '').toContain('安全上下文')
    expect(pushAvailability(), '顺序判据：非安全上下文优先于"不支持"报出来（否则 http 现场只会看到一句"不支持"）').toBe('insecure')

    // ③ 无权限：能力齐备，但浏览器已经把通知权限判成了"绝不"。
    vi.stubGlobal('isSecureContext', true)
    vi.stubGlobal('Notification', { permission: 'denied' })
    const denied = await enableBrowserNotifications()
    expect(denied.ok === false ? denied.reason : '').toBe('denied')
    expect(denied.ok === false ? denied.message : '').toContain('通知权限')
  })

  it('浏览器在 subscribe 那一步抛 NotAllowedError 时也算「无权限」，不是含糊的失败', async () => {
    const browser = installBrowser({ subscribeError: new DOMException('用户拒绝了', 'NotAllowedError') })
    const out = await enableBrowserNotifications()
    expect(out.ok === false ? out.reason : '').toBe('denied')
    expect(browser.subscribe).toHaveBeenCalledTimes(1)
    expect(browser.calls, '订阅都没成，不该把半截凭据发到服务器').toEqual([])
  })

  it('没配 VITE_VAPID_PUBLIC_KEY 时一句"没有配置推送公钥"，一次订阅都不调', async () => {
    const browser = installBrowser()
    envStub.key = ''
    const out = await enableBrowserNotifications()
    expect(out.ok === false ? out.reason : '').toBe('nokey')
    expect(out.ok === false ? out.message : '').toContain('推送公钥')
    expect(browser.subscribe).not.toHaveBeenCalled()
    expect(browser.calls).toEqual([])
  })

  it('公钥被写成不是 base64url 的形态（十六进制一串）时同样算没配好，而不是硬发出去', async () => {
    const browser = installBrowser()
    envStub.key = '04aabbcc'
    const out = await enableBrowserNotifications()
    expect(out.ok === false ? out.reason : '').toBe('nokey')
    expect(browser.subscribe).not.toHaveBeenCalled()
  })
})

describe('lib/push.ts 的开启与关闭（三步都成才算成）', () => {
  it('开启：订阅 → POST /api/push/subscribe → PATCH /api/me 打开总开关，顺序就是这三步', async () => {
    const browser = installBrowser()
    const out = await enableBrowserNotifications()
    expect(out, JSON.stringify(out)).toEqual({ ok: true })
    expect(browser.subscribe).toHaveBeenCalledTimes(1)
    expect(browser.subscribe.mock.calls[0]?.[0]).toMatchObject({ userVisibleOnly: true })
    const key = (browser.subscribe.mock.calls[0]?.[0] as { applicationServerKey: Uint8Array }).applicationServerKey
    expect(key, 'applicationServerKey 必须是解出来的字节，不是那串 base64url').toBeInstanceOf(Uint8Array)
    expect([...key].length).toBe(65)
    expect(browser.calls, '先上报订阅、再打开关：反过来的话开关底下还没有一条能收的地址').toEqual(['/api/push/subscribe', '/api/me'])
    expect(browser.bodies[0], '上报的就是浏览器给的那两枚凭据与那条 endpoint').toEqual({ endpoint: ENDPOINT, keys: KEYS })
    expect(browser.bodies[1], 'push_opt_in 是服务器上的总开关（R-P3 / spec §7.2），缺了它一条都不会发').toEqual({ push_opt_in: true })
  })

  it('已经订过就复用那条订阅，不再开第二条（浏览器每次打开应用都会重新订阅一次）', async () => {
    const browser = installBrowser({ subscribed: true })
    expect((await enableBrowserNotifications()).ok).toBe(true)
    expect(browser.subscribe, 'getSubscription 已经有东西就不该再 subscribe：两条订阅=同一提醒响两遍').not.toHaveBeenCalled()
    expect(browser.calls).toEqual(['/api/push/subscribe', '/api/me'])
  })

  it('服务器上报回 400 时把服务器那句中文原样端出来，且不开总开关', async () => {
    installBrowser()
    const seen: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      seen.push(String(input))
      return jsonResponse(400, { error: { code: 'INVALID_ROW', message: '订阅地址必须是 https' } })
    }))
    const out = await enableBrowserNotifications()
    expect(out.ok).toBe(false)
    expect(out.ok === false ? out.message : '').toBe('订阅地址必须是 https')
    expect(seen, '上报这一发就停了，不该再往下打 PATCH').toEqual(['/api/push/subscribe'])
  })

  it('总开关那一步没打成时不许报"已开启"：浏览器订上了但仍然什么都收不到', async () => {
    const browser = installBrowser()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      browser.calls.push(String(input))
      if (String(input) === '/api/push/subscribe') return jsonResponse(200, { ok: true, id: 's1' })
      return jsonResponse(500, { error: { code: 'SERVER', message: '服务器内部错误' } })
    }))
    const out = await enableBrowserNotifications()
    expect(out.ok, '开关没打开就报成功 = 界面写着一句谎').toBe(false)
    expect(out.ok === false ? out.message : '').toContain('总开关')
    expect(browser.calls).toEqual(['/api/push/subscribe', '/api/me'])
  })

  it('关闭：退订 → 通知服务器删订阅 → 关掉总开关', async () => {
    const browser = installBrowser({ subscribed: true })
    expect((await disableBrowserNotifications()).ok).toBe(true)
    expect(browser.unsubscribe).toHaveBeenCalledTimes(1)
    expect(browser.calls).toEqual(['/api/push/unsubscribe', '/api/me'])
    expect(browser.bodies[0]).toEqual({ endpoint: ENDPOINT })
    expect(browser.bodies[1]).toEqual({ push_opt_in: false })
  })

  it('浏览器那边退不掉（这一页压根没注册外壳，或读订阅抛错）仍然把服务器的总开关关掉：那才是硬的那一层保证', async () => {
    installBrowser({ subscribed: true })
    Object.defineProperty(navigator, 'serviceWorker', {
      value: { getRegistration: async (): Promise<never> => { throw new Error('外壳不在了') } },
      configurable: true,
    })
    const out = await disableBrowserNotifications()
    expect(out.ok, '关不掉总开关才是真失败；浏览器侧的异常不该拦住后面那一步').toBe(true)
  })

  it('readPushStatus 认的是浏览器手上那条真订阅，不是本地存的一句话', async () => {
    const browser = installBrowser({ subscribed: true })
    expect(await readPushStatus()).toEqual({ availability: 'ready', subscribed: true })
    await browser.subscribe()
    expect((await readPushStatus()).subscribed).toBe(true)
  })

  it('这一页还没注册 SW（dev 现场）时：一句中文、不挂住，也不开订阅', async () => {
    const browser = installBrowser()
    Object.defineProperty(navigator, 'serviceWorker', {
      value: { getRegistration: async (): Promise<null> => null },
      configurable: true,
    })
    // 判据是"有结果交回来"：`ready` 那一版会永远挂着，界面就停在"正在读取…"不动（实测过的形状）。
    const status = await Promise.race([
      readPushStatus(),
      new Promise<'HANG'>((resolve) => { setTimeout(() => { resolve('HANG') }, 500) }),
    ])
    expect(status, 'readPushStatus 不许在没注册外壳时挂住').not.toBe('HANG')
    expect(status).toEqual({ availability: 'ready', subscribed: false })
    const out = await enableBrowserNotifications()
    expect(out.ok).toBe(false)
    expect(out.ok === false ? out.message : '').toContain('离线外壳')
    expect(browser.subscribe, '没有 registration 时不该去碰 pushManager').not.toHaveBeenCalled()
    expect(browser.calls, '也不该发任何请求').toEqual([])
  })
})

describe('设置页的浏览器通知那一格（文案纪律 spec §7.1）', () => {
  const mountView = (): VueWrapper => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:all(.*)', component: { template: '<div />' } }],
    })
    session.user = { id: 'u1', username: 'tester', role: 'user', timezone: 'UTC' }
    session.state = 'authed'
    return mount(SettingsView, { global: { plugins: [router], stubs: { SyncLog: true } } })
  }

  it('能力齐备且没订过：状态「未开启」+ 一颗「开启浏览器通知」的按钮', async () => {
    installBrowser()
    const wrapper = mountView()
    await flushPromises()
    expect(wrapper.get('[data-test="push-state"]').text()).toBe('未开启')
    expect(wrapper.get('[data-action="push-enable"]').text()).toBe('开启浏览器通知')
    expect(wrapper.find('[data-action="push-disable"]').exists(), '没开启时不该摆一颗关闭按钮').toBe(false)
  })

  it('两句实话都在，而且整格里不出现「实时推送」这四个字', async () => {
    installBrowser()
    const wrapper = mountView()
    await flushPromises()
    const honesty = wrapper.get('[data-test="push-honesty"]').text()
    expect(honesty).toContain('手机上的提醒由本机闹钟负责')
    expect(honesty, '下界第 ② 条要写进界面：跨设备新建的提醒要等下一次打开应用').toContain('下次打开应用时排好')
    expect(wrapper.get('[data-test="push-alarm-note"]').text()).toBe('关掉也不影响手机端闹钟提醒。')
    expect(wrapper.text(), '本期明确不许出现那句话（spec §7.1）').not.toContain('实时推送')
  })

  it('浏览器不支持那一档：状态「浏览器不支持」，没有按钮，但两句实话仍然在', async () => {
    vi.stubGlobal('isSecureContext', true)
    const wrapper = mountView()
    await flushPromises()
    expect(wrapper.get('[data-test="push-state"]').text()).toBe('浏览器不支持')
    expect(wrapper.find('[data-action="push-enable"]').exists(), '点了也不会有任何后果的按钮不许摆').toBe(false)
    expect(wrapper.get('[data-test="push-reason"]').text()).toBe(PUSH_FAILURE_TEXT.unsupported)
    expect(wrapper.get('[data-test="push-honesty"]').text()).toContain('本机闹钟')
    expect(wrapper.get('[data-test="push-alarm-note"]').text()).toBe('关掉也不影响手机端闹钟提醒。')
  })

  it('点一下开启：真的走完三步，状态换成「已开启」并换成关闭按钮', async () => {
    const browser = installBrowser()
    const wrapper = mountView()
    await flushPromises()
    await wrapper.get('[data-action="push-enable"]').trigger('click')
    await flushPromises()
    expect(browser.subscribe).toHaveBeenCalledTimes(1)
    // 名单里第一发 `GET /api/me` 是这一屏的用量那一格（`onMounted`），与推送无关；
    // 这里认的是点下去之后多出来的那两发，顺序就是"先上报订阅、再打开关"。
    expect(browser.calls.slice(-2), '点开启之后发的那两发').toEqual(['/api/push/subscribe', '/api/me'])
    expect(wrapper.get('[data-test="push-state"]').text()).toBe('已开启')
    expect(wrapper.get('[data-action="push-disable"]').text()).toBe('关闭浏览器通知')
    expect(wrapper.find('[data-test="push-message"]').exists(), '成功之后不该留一条错误体').toBe(false)
  })

  it('开启失败时把原因那句话摆在 role="alert" 里，状态仍然停在「未开启」', async () => {
    installBrowser()
    vi.stubGlobal('Notification', { permission: 'denied' })
    const wrapper = mountView()
    await flushPromises()
    await wrapper.get('[data-action="push-enable"]').trigger('click')
    await flushPromises()
    const present = must(wrapper.find('[data-test="push-message"]').exists(), '失败要有那一格错误体')
    expect(present).toBe(true)
    expect(wrapper.get('[data-test="push-message"]').attributes('role'), '读屏要念得到').toBe('alert')
    expect(wrapper.get('[data-test="push-message"]').text()).toContain('通知权限')
    expect(wrapper.get('[data-test="push-state"]').text()).toBe('未开启')
  })

  it('apk 里这一格整块只说明原因：没有按钮，也没有"已开启"那种状态', async () => {
    installBrowser()
    installNativeWebView()
    const wrapper = mountView()
    await flushPromises()
    expect(wrapper.get('[data-test="push-state"]').text()).toBe('应用内由手机闹钟负责')
    expect(wrapper.find('button[data-action^="push-"]').exists()).toBe(false)
    expect(wrapper.get('[data-test="push-reason"]').text()).toBe(PUSH_FAILURE_TEXT.native)
  })
})
