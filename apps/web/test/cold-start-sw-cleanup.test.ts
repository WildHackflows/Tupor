import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import type { ShareOutboxEntry } from '@tupor/core'

/**
 * R-P3-Z2（P3 批5）—— **装配那一趟**里的 SW 原生分支（`apps/web/src/main.ts` 尾句 + 真 `lib/sw.ts`）。
 *
 * 与 `pwa.test.ts` 那一族新加的原生分支用例分两件事：那里量的是 `registerServiceWorker()` 这个函数
 * 本身（门、逐条注销、失败口径）；这里量的是**它在冷启动那一趟里的位置与后果**。三格判据里
 * "不挡挂载"这一半只有真把 `bootstrap()` 跑一遍才量得出来 —— 挂载发生在 `app.mount('#app')`，
 * 而 SW 那一脚排在它之后且是 `void`：把顺序写反（或把那一句 `void` 改成 `await`）的症状分别是
 * "第一帧等插件来回"和"旧缓存还没注销完就不许出现界面"，都不是一句文本断言能抓住的东西。
 *
 * 走"真 import `main.ts` + 把它依赖的模块全 mock 掉"这条路与 `cold-start-alarms.test.ts` /
 * `cold-start-share-outbox.test.ts` 同一条。唯一不同的地方：**本文件不 mock `../src/lib/sw.js`** ——
 * 要断的就是那一格真走到了原生分支，mock 掉它就等于把判据拆了。`secure-store.js` 那枚 mock 提供
 * `isNativePlatform: () => true`，真 `sw.ts` 取到的就是它（门本身在这一趟里被真的过了一遍）。
 *
 * 设备级那一格（apk 里 `getRegistrations()` 现量应为空名单）不在这里：归批5 的
 * `tools/smoke-android.mjs`，本机这一条腿只有 jsdom 的桩。
 */
const order: string[] = []

const stubPending = ref<ShareOutboxEntry[]>([])

/** 原生分支的正面那一半：预置的那一条旧 registration，注销落到这里就记账。 */
const unregister = vi.fn(async (): Promise<boolean> => {
  order.push('swUnregister')
  return true
})
const register = vi.fn(async (): Promise<unknown> => {
  order.push('swRegister')
  return undefined
})
const getRegistrations = vi.fn(async (): Promise<unknown[]> => {
  order.push('swGetRegistrations')
  // 设备上量出来的那一条就是这个源（`reverify-2026-10-10.md` §1：`getRegistrations()` 回 `["https://localhost/"]`）。
  return [{ scope: 'https://localhost/', unregister }]
})

const probe = vi.fn(async () => {
  order.push('probe')
  return true
})
const wire = vi.fn<(userId: string, deps?: unknown) => Promise<void>>(async () => {
  order.push('wire')
})

vi.mock('../src/lib/alarms.js', () => ({
  syncScheduledAlarms: async (): Promise<{ ran: boolean; scheduled: number[]; cancelled: number[] }> => {
    order.push('alarms')
    return { ran: true, scheduled: [], cancelled: [] }
  },
  useNativeLocalNotifications: vi.fn(() => true),
  cancelAllAlarms: vi.fn(async () => true),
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

vi.mock('../src/lib/widget-snapshot.js', () => ({
  writeWidgetSnapshot: vi.fn(async () => ({ ran: false })),
  removeWidgetSnapshot: vi.fn(async () => false),
  FILESYSTEM_PLUGIN: 'Filesystem',
  FILESYSTEM_METHODS: ['writeFile', 'rename', 'deleteFile'],
  WIDGET_SNAPSHOT_TMP_FILE: 'widget-snapshot.json.tmp',
  DIRECTORY_DATA: 'DATA',
  ENCODING_UTF8: 'utf8',
}))

vi.mock('../src/lib/share-outbox.js', () => ({
  drainShareOutbox: async (): Promise<ShareOutboxEntry[]> => {
    order.push('drainShareOutbox')
    return []
  },
  pendingShares: stubPending,
  settleShareOutboxEntry: vi.fn(async (): Promise<void> => undefined),
  SHARE_OUTBOX_METHODS: ['readFile', 'writeFile', 'rename', 'deleteFile'],
  SHARE_OUTBOX_TMP_FILE: 'share-outbox.json.tmp',
}))

// 原生判据在这一趟里是真的被走到的那一支（`isNativePlatform()` 为真）—— 这里 mock 它，
// 是因为装配层那两座桥（`useNativeSecureStore` / `loadIntoMemory`）在 jsdom 里没有真插件可取。
vi.mock('../src/lib/secure-store.js', () => ({
  isNativePlatform: () => true,
  useNativeSecureStore: vi.fn(() => true),
  loadIntoMemory: vi.fn(async () => {
    order.push('loadIntoMemory')
  }),
}))

vi.mock('../src/lib/native-login.js', () => ({
  useNativeDeepLink: vi.fn(() => true),
  startNativeLogin: vi.fn(async () => {
    order.push('nativeLogin')
  }),
  setHandoffHandler: vi.fn(),
  setTaskLinkHandler: vi.fn(),
  taskLinkTarget: ref<string | null>(null),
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
// **这里不 mock `../src/lib/sw.js`**（与另外三个 cold-start 文件唯一的一处不同）：判据就是那一格真走到原生分支。
vi.mock('../src/lib/sso.js', () => ({ consumeSsoCode: vi.fn(), setExchange: vi.fn() }))
vi.mock('../src/lib/clock.js', () => ({ nowStamp: () => '2030-01-01T00:00:00.000Z' }))
vi.mock('../src/router.js', () => ({
  router: {
    isReady: async () => undefined,
    currentRoute: { value: { fullPath: '/today', path: '/today' } },
    replace: async (): Promise<void> => undefined,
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

const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * 只等到"挂载真的发生了"为止；SW 那一脚排在挂载之后，由各自的用例 `vi.waitFor` 等它落定。
 * `vi.resetModules()` 把 `main.ts` 与真 `sw.ts` 一起重新求值 —— 第二趟冷启动（幂等那一格）靠它。
 */
const runBootstrap = async (): Promise<void> => {
  vi.resetModules()
  document.body.innerHTML = '<div id="app"></div>'
  await import('../src/main.js')
  await vi.waitFor(() => expect(order).toContain('render'), { timeout: 3_000, interval: 25 })
}

beforeEach(() => {
  order.length = 0
  stubPending.value = []
  register.mockReset().mockImplementation(async (): Promise<unknown> => {
    order.push('swRegister')
    return undefined
  })
  unregister.mockReset().mockImplementation(async (): Promise<boolean> => {
    order.push('swUnregister')
    return true
  })
  getRegistrations.mockReset().mockImplementation(async (): Promise<unknown[]> => {
    order.push('swGetRegistrations')
    return [{ scope: 'https://localhost/', unregister }]
  })
  probe.mockReset().mockImplementation(async () => {
    order.push('probe')
    return true
  })
  wire.mockReset().mockImplementation(async () => {
    order.push('wire')
  })
  // 真 sw.ts 的第一道门：不 stub 就直接早退，下面那三格会集体空转（假绿）。
  vi.stubEnv('PROD', true)
  Object.defineProperty(navigator, 'serviceWorker', {
    value: { register, getRegistrations },
    configurable: true,
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  if (originalServiceWorker === undefined) Reflect.deleteProperty(navigator, 'serviceWorker')
  else Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
})

describe('apk 冷启动那一趟里的离线缓存（R-P3-Z2 的装配层那一半）', () => {
  it('一次 register 都不发生，且预置的那条旧 registration 真被注销（阳性对照：只做"不再注册"对已有安装等于没做）', async () => {
    await runBootstrap()
    await vi.waitFor(() => expect(order).toContain('swUnregister'), { timeout: 3_000, interval: 25 })
    expect(order, `装配那一趟没读到已注册的名单，旧那一份就还留着：${order.join(' → ')}`).toContain('swGetRegistrations')
    expect(unregister, '那一条旧 registration 一条都没被注销：升级后界面还是上一版的，清数据才好').toHaveBeenCalledTimes(1)
    expect(register, 'apk 里还注册了一份新的：安装包的资源本来就在包里，那份缓存的离线价值是零').not.toHaveBeenCalled()
  }, 20_000)

  it('SW 那一脚排在 `app.mount()` **之后**（不挡挂载、不新开定时器：第一帧不等插件来回）', async () => {
    await runBootstrap()
    await vi.waitFor(() => expect(order).toContain('swGetRegistrations'), { timeout: 3_000, interval: 25 })
    expect(order.indexOf('render'), `SW 那一脚排在挂载之前（装配层等插件来回）：${order.join(' → ')}`)
      .toBeLessThan(order.indexOf('swGetRegistrations'))
    // 每一趟冷启动只读一次名单、只排一次：新开定时器或按秒重试就是"界面上没动静，盘上一直在动"。
    expect(getRegistrations.mock.calls.length, `这一趟读了 ${String(getRegistrations.mock.calls.length)} 次名单（要恰好一次）`).toBe(1)
  }, 20_000)

  it('注销失败不成为未处理拒绝、不挡挂载，只留一句点名「离线缓存」的中文；下一趟冷启还会再试（幂等）', async () => {
    unregister.mockRejectedValueOnce(new Error('桩：这一枚 registration 此刻注销不了'))
    const unhandled: unknown[] = []
    const seenRejection = (reason: unknown): void => {
      unhandled.push(reason)
    }
    const errored = vi.spyOn(console, 'error').mockImplementation(() => {})
    process.on('unhandledRejection', seenRejection)
    try {
      await runBootstrap()
      await vi.waitFor(
        () => expect(errored.mock.calls.some((c) => /离线缓存/.test(String(c[0]))), '那句中文从哪来的？').toBe(true),
        { timeout: 3_000, interval: 25 },
      )
      await flush()
      const lines = errored.mock.calls.map((c) => String(c[0]))
      // 阳性对照：这一格真正的病是"一次注销失败把整趟装配掀掉"（白屏 + 那句「应用装配失败」）。
      expect(order, '注销失败把挂载挡掉了 —— 停在能用的界面上可以恢复，白屏不是').toContain('render')
      expect(lines.some((m) => /应用装配失败/.test(m)), `一次注销失败把整个 bootstrap 掀掉了（白屏）：那一脚必须自己接住：${lines.join(' / ')}`).toBe(false)
      expect(unhandled, `冒出去的注销异常在 main.ts 那一脚（void，没人接）就是一条未处理拒绝：${unhandled.map(String).join(' / ')}`).toEqual([])

      // 第二趟冷启动：注销掉的那一份下次读就是空的，所以"再试"靠的是每趟都重读名单这一事实。
      await runBootstrap()
      await vi.waitFor(() => expect(unregister.mock.calls.length).toBe(2), { timeout: 3_000, interval: 25 })
      expect(getRegistrations.mock.calls.length, '下一趟冷启没再读名单：失败过一次就放弃，那份旧缓存会一直留在这台设备上').toBe(2)
      expect(register, '上一趟注销失败之后这一趟退回去注册').not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', seenRejection)
      errored.mockRestore()
    }
  }, 20_000)
})
