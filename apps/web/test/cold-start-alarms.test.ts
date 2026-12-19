import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

/**
 * Task 25b 第 2 件事 —— 冷启动把排程接上（`apps/web/src/main.ts` 的原生分支）。
 *
 * 这一格要钉的不是"有个函数"，而是**装配顺序**：设置页上写着"其它设备上新增的提醒会在下次打开应用时
 * 排好"（spec §7.1 下界第②条），而"打开应用"就是冷启动。不接那一行，那句文案就是谎话。
 *
 * 为什么走"真 import `main.ts` + 把它依赖的模块全 mock 掉"这一条路（而不是源码文本断言）：
 * 本仓的纪律是「文本断言不算证明」（`pwa.test.ts` 里那格的标题就这么写）。这里要断的三件事
 * —— **被调用一次**、**排在 `probe()` 与 `wire()` 之后**、**失败不挡挂载** —— 全是顺序与次数，
 * 只有真的把 `bootstrap()` 跑一遍才量得出来。
 *
 * 顺带订正一处（报告里也记了）：实施书写的是"在既有 `initNativeSession()` 之后调一次"，
 * 而那一句在 `probe()` **之前**。排程要读本地库（`alarms.ts` 里 `currentAdapter()` 为 null 就
 * `throw notReady()`），库是 `wire()` 装起来的 —— 排在 `initNativeSession()` 那一格里就等于
 * 每次冷启都抛一次没人看的异常。所以落点在 `await wire(...)` 之后：`probe()` 之后是它的必要条件。
 *
 * `order` 是这一文件的唯一判据载体：每个 mock 往里推一个名字，用例比的是**下标**。
 */
const order: string[] = []

type AlarmSyncResult = { ran: boolean; scheduled: number[]; cancelled: number[] }

// 两个桩都显式写出**真函数的参数形状**（`alarms.ts:219` 是 `(v, opts = {})`、`wire.ts:35` 是 `(userId, deps = {})`）：
// 实现体不收参数（TS 允许少收），但 Mock 的类型收 —— 这样 `vi.mock` 工厂里能逐位传参，
// 断言里 `mock.calls[0]?.[0]` 也拿得到类型（原先写成 `(...a: unknown[]) => fn(...a)` 在
// `strict` + `noUncheckedIndexedAccess` 下三处红：spread 参数与 `'[]'` 元组取不到下标）。
const syncScheduledAlarms = vi.fn<(v: unknown, opts?: unknown) => Promise<AlarmSyncResult>>(async () => {
  order.push('syncScheduledAlarms')
  return { ran: true, scheduled: [7], cancelled: [] }
})
/**
 * 那座桥的装配（Task 25c 在设备上撞出来的第二凶）：`bridge` 只有这一枚函数会装上，
 * 而 25b 之前**只有 `/phone-setup` 那一屏调用它** ⇒ 没进那一屏的冷启动里 `syncScheduledAlarms`
 * 必抛「这座桥没有 schedule 这一枚方法」，一条都排不出去。它与 `syncScheduledAlarms` 的**先后**
 * 就是那一格的判据，所以与另外三个桩一样住在模块作用域（工厂里现造的 `vi.fn()` 在
 * `vi.resetModules()` 之后是另一枚，用例配不上它）。
 */
const useNativeLocalNotifications = vi.fn((): boolean => {
  order.push('localNotifications')
  return true
})
const probe = vi.fn(async () => {
  order.push('probe')
  return true
})
const wire = vi.fn<(userId: string, deps?: unknown) => Promise<void>>(async () => {
  order.push('wire')
})

vi.mock('../src/lib/alarms.js', () => ({
  syncScheduledAlarms: (v: unknown, opts?: unknown) => syncScheduledAlarms(v, opts),
  useNativeLocalNotifications: () => useNativeLocalNotifications(),
  LOCAL_NOTIFICATIONS_PLUGIN: 'LocalNotifications',
  PLUGIN_METHODS: [],
  PERMISSION_TEXT: {},
  isGrantedRead: (r: string) => r === 'granted',
  attachLocalNotifications: vi.fn(),
  localNotificationsAttached: vi.fn(),
  readNotificationPermission: vi.fn(),
  askNotificationPermission: vi.fn(),
  readExactAlarmPermission: vi.fn(),
  openExactAlarmSettings: vi.fn(),
  pendingAlarmCount: vi.fn(async () => 0),
}))

vi.mock('../src/lib/secure-store.js', () => ({
  isNativePlatform: () => true,
  useNativeSecureStore: vi.fn(() => { order.push('secureStore'); return true }),
  loadIntoMemory: vi.fn(async () => { order.push('loadIntoMemory') }),
}))

const stubTaskTarget = ref<string | null>(null)

vi.mock('../src/lib/native-login.js', () => ({
  useNativeDeepLink: vi.fn(() => true),
  startNativeLogin: vi.fn(async () => { order.push('nativeLogin') }),
  setHandoffHandler: vi.fn(),
  setTaskLinkHandler: vi.fn(),
  taskLinkTarget: stubTaskTarget,
}))

vi.mock('../src/lib/wire.js', () => ({
  wire: (userId: string, deps?: unknown) => wire(userId, deps),
  startWindowSyncHooks: vi.fn(),
}))

vi.mock('../src/stores/session.js', () => ({
  probe: () => probe(),
  exchangeCode: vi.fn(async () => undefined),
  requireUserId: () => 'u1',
  session: { state: 'authed' },
}))

vi.mock('../src/stores/sync.js', () => ({ engine: () => ({ stop: vi.fn() }) }))

vi.mock('../src/stores/data.js', () => ({
  setClock: vi.fn(),
  reminderInput: () => ({ tasks: [], lists: [], reminders: [], now: 0 }),
  state: { tasks: [], lists: [], tags: [], taskTags: [], reminders: [], now: 0, tz: 'UTC' },
}))

vi.mock('../src/lib/last-user.js', () => ({ offlineBoot: { on: false } }))
vi.mock('../src/lib/sw.js', () => ({ registerServiceWorker: vi.fn() }))
vi.mock('../src/lib/sso.js', () => ({ consumeSsoCode: vi.fn(), setExchange: vi.fn() }))
vi.mock('../src/lib/clock.js', () => ({ nowStamp: () => '2030-01-01T00:00:00.000Z' }))
vi.mock('../src/router.js', () => ({
  router: {
    isReady: async () => undefined,
    currentRoute: { value: { fullPath: '/today' } },
    replace: async () => undefined,
  },
}))
vi.mock('../src/App.vue', () => ({
  default: {
    render() {
      order.push('render')
      return null
    },
  },
}))

/**
 * `main.ts` 尾部是 `void bootstrap()`，import 完成只等于"启动了"。
 * 这里只等到"挂载真的发生了"为止 —— **不等排程**：接线还没做的时候红的是断言，不是超时。
 */
const runBootstrap = async (): Promise<void> => {
  vi.resetModules()
  document.body.innerHTML = '<div id="app"></div>'
  await import('../src/main.js')
  await vi.waitFor(() => expect(order).toContain('render'), { timeout: 3_000, interval: 25 })
}

beforeEach(() => {
  order.length = 0
  syncScheduledAlarms.mockReset().mockImplementation(async () => {
    order.push('syncScheduledAlarms')
    return { ran: true, scheduled: [7], cancelled: [] }
  })
  probe.mockReset().mockImplementation(async () => { order.push('probe'); return true })
  wire.mockReset().mockImplementation(async () => { order.push('wire') })
  useNativeLocalNotifications.mockReset().mockImplementation((): boolean => {
    order.push('localNotifications')
    return true
  })
})

describe('冷启动排程（兑现设置页那句"下次打开应用时排好"）', () => {
  it('原生冷启动这一趟里 `syncScheduledAlarms()` 恰好被调用一次', async () => {
    await runBootstrap()
    await vi.waitFor(() => expect(syncScheduledAlarms.mock.calls.length).toBe(1), { timeout: 3_000, interval: 25 })
    expect(syncScheduledAlarms, `冷启动路径上排了 ${String(syncScheduledAlarms.mock.calls.length)} 次（要恰好一次）`)
      .toHaveBeenCalledTimes(1)
  }, 20_000)

  it('排在 `probe()` 与 `wire()` **之后**（库还没立起来就排，每轮都是一次没人看的异常）', async () => {
    await runBootstrap()
    await vi.waitFor(() => expect(order).toContain('syncScheduledAlarms'), { timeout: 3_000, interval: 25 })
    expect(order, '装配顺序读不出 probe/wire 两个名字，下面那句比较就是空的').toEqual(expect.arrayContaining(['probe', 'wire', 'syncScheduledAlarms']))
    expect(order.indexOf('probe') < order.indexOf('syncScheduledAlarms'),
      `排程跑在身份探测之前：${order.join(' → ')}`).toBe(true)
    expect(order.indexOf('wire') < order.indexOf('syncScheduledAlarms'),
      `排程跑在本地库装配之前（那时 currentAdapter() 还是 null，只会被 catch 吞掉）：${order.join(' → ')}`).toBe(true)
  }, 20_000)

  /**
   * Task 25c 在设备上抓到的**第二凶**（与"接早了"是两条独立的病）：那座桥只有 `/phone-setup` 那一屏会装
   * （`views/PhoneSetupView.vue` 里那一枚 `useNativeLocalNotifications()`），而冷启动落在 `/today` ——
   * `alarms.ts` 的 `bridge` 一直是 null，于是每一脚 `pluginCall('schedule')` 都当场抛
   * 「LocalNotifications 插件里没有 schedule 这一枚方法」，一条都排不出去、`meta` 也一格不写。
   * 真机原文（`Capacitor/Console`，2026-10-11）：格⑧ 那 30 秒里 `meta` 一直是 `[]`，而屏上那句
   * 「按这台设备重排完」在 `/phone-setup` 上却是好的 —— 差的就是这座桥装没装。
   */
  it('那座桥在原生分支里就装上，且排在排程之前（不装就是每一脚 schedule 都抛中文，格⑧ 的第二凶）', async () => {
    await runBootstrap()
    await vi.waitFor(() => expect(order).toContain('syncScheduledAlarms'), { timeout: 3_000, interval: 25 })
    expect(useNativeLocalNotifications, '装配层一次都没去取那座桥：`bridge` 还是 null，后面每一脚 schedule 都当场抛中文')
      .toHaveBeenCalledTimes(1)
    expect(order, `装配顺序里读不出装桥那一步：${order.join(' → ')}`)
      .toEqual(expect.arrayContaining(['localNotifications', 'syncScheduledAlarms']))
    expect(order.indexOf('localNotifications') < order.indexOf('syncScheduledAlarms'),
      `装桥跑在排程之后（第一脚必抛）：${order.join(' → ')}`).toBe(true)
  }, 20_000)

  it('这座桥取不到只把**闹钟那一格**弄红：不挡挂载，也不把登录那条链一起带崩', async () => {
    // 与 `useNativeSecureStore()` / `useNativeDeepLink()` 同一条口径：桥不在是故障，不是降级理由 ——
    // 但"故障"的范围只有它自己那一格。把三座桥塞进同一个 try 的话，通知插件缺失会让整条登录链停摆，
    // 而那一句中文还会把人带去查错的地方（症状是停在登录屏，根因却是闹钟）。
    useNativeLocalNotifications.mockImplementationOnce((): never => {
      throw new Error('原生模式下没有拿到 LocalNotifications 插件，端上闹钟排不出去')
    })
    const errored = vi.spyOn(console, 'error').mockImplementation(() => {})
    await runBootstrap()
    await vi.waitFor(() => expect(order).toContain('render'), { timeout: 3_000, interval: 25 })
    expect(order, '通知那座桥取不到却把登录那条链一起停了（凭据没灌、深链没吃）').toEqual(
      expect.arrayContaining(['secureStore', 'loadIntoMemory', 'nativeLogin', 'render']))
    const lines = errored.mock.calls.map((c) => String(c[0]))
    expect(lines.some((m) => /闹钟/.test(m)), `这座桥的失败没留下一句点名闹钟的中文：${lines.join(' / ')}`).toBe(true)
    expect(lines.some((m) => /原生登录链路没接上/.test(m)),
      `这座桥的失败被报成了登录坏了（那句中文会把人去查 Keystore 与深链）：${lines.join(' / ')}`).toBe(false)
    expect(lines.some((m) => /应用装配失败/.test(m)), '一次装桥失败把整个 bootstrap 掀掉了（白屏）').toBe(false)
    errored.mockRestore()
  }, 20_000)

  it('排程那一脚失败**不挡挂载**：仍然走到 mount，且那句异常点名是闹钟', async () => {
    syncScheduledAlarms.mockRejectedValueOnce(new Error('密钥库还没解锁'))
    const errored = vi.spyOn(console, 'error').mockImplementation(() => {})
    await runBootstrap()
    await vi.waitFor(() => expect(syncScheduledAlarms).toHaveBeenCalled(), { timeout: 3_000, interval: 25 })
    // 这一格真正的病是"整个 bootstrap 被一次排程异常掀掉"—— 症状是白屏 + 那句「应用装配失败」。
    // 所以判据是两句话：**走到了 render**（挂载没被挡）与 **红的是闹钟那句、不是装配失败那句**。
    await vi.waitFor(() => expect(errored.mock.calls.map((c) => String(c[0])).some((m) => /闹钟/.test(m)),
      `排程失败没留下一句中文：${errored.mock.calls.map((c) => String(c[0])).join(' / ')}`).toBe(true), { timeout: 3_000, interval: 25 })
    expect(order, '排程失败把挂载挡掉了 —— 停在登录屏可以恢复，白屏不是').toContain('render')
    expect(errored.mock.calls.map((c) => String(c[0])).some((m) => /应用装配失败/.test(m)),
      '一次排程异常把整个 bootstrap 掀掉了（白屏）：那一脚必须自己接住').toBe(false)
    errored.mockRestore()
  }, 20_000)

  it('装配层不加第二颗原生门，传出去的就是 `reminderInput()` 那一份视图输入', async () => {
    await runBootstrap()
    await vi.waitFor(() => expect(syncScheduledAlarms.mock.calls.length).toBe(1), { timeout: 3_000, interval: 25 })
    // 浏览器里调用点也是发出去的（`alarms.ts` 自己回 ran:false），装配层再加一颗门就是把那句文案第二次判死。
    expect(syncScheduledAlarms.mock.calls[0]?.[0], '传给排程的视图输入不是 reminderInput() 那一份')
      .toEqual({ tasks: [], lists: [], reminders: [], now: 0 })
  }, 20_000)
})
