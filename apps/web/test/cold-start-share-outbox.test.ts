import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import type { ShareOutboxEntry } from '@tupor/core'

/**
 * Task 27（§4 第一件的另一半）—— **冷启动兜底一脚**（形状与端上闹钟同源，与快照相反）。
 *
 * 为什么这一脚要存在、而快照那一脚明确不要（两条相反的理由都在代码注释里，这里把它们指得到）：
 * - 闹钟要兜底：它排在**系统侧**、进程被杀就丢（`main.ts` 那一脚的注释①），离线/没有轮末时没人补；
 * - 快照**不要**：盘上的持久态，冷启动再写一遍不改变内容，而那一刻的读正是真机格⑧ 红过的
 *   "第一轮 pull 还没落地"（`stores/data.ts` 链尾注释里 R-P3-Y-2 那一段）；
 * - outbox **要**：它和快照一样是盘上的持久态（条目不会丢），**但**"这一轮同步根本没落地"那一支
 *   （离线冷启 / `probe()` 连服务器都没问到）里，少了这一脚，分享过来的东西就永远没人摆上确认屏 ——
 *   界面承诺"分享到 Tupor 就会出现在应用里"落空。它与"接早了"绝缘：drain 读的是那份文件，
 *   **不吃 pull 还没落地的视图输入**（同内容补划那格用的是重读之后的 state，链尾那一刀负责）。
 *
 * 走"真 import `main.ts` + 把它依赖的模块全 mock 掉"这条路与 `cold-start-alarms.test.ts` /
 * `cold-start-widget-snapshot.test.ts` 同一条：要断的是**装配那一趟的行为与顺序**（还有认领表
 * 一有东西就自己走到那一屏那一步），只有真把 `bootstrap()` 跑一遍才量得出来（文本断言不算证明）。
 */
const order: string[] = []
const stubPending = ref<ShareOutboxEntry[]>([])

const drainShareOutbox = vi.fn<(tasks: unknown) => Promise<unknown[]>>(async () => {
  order.push('drainShareOutbox')
  return []
})
const probe = vi.fn(async () => {
  order.push('probe')
  return true
})
const wire = vi.fn<(userId: string, deps?: unknown) => Promise<void>>(async () => {
  order.push('wire')
})
const replace = vi.fn(async (to: string): Promise<void> => { expect(typeof to).toBe('string') })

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

// 被测接缝：这一格里它是**记账的桩** —— 要断的是装配那一趟敲了它一次、排在 wire/render 之后，
// 以及"认领表一有东西，导航自己走到那一屏"（pendingShares 由桩持有，用例可以亲手填）。
vi.mock('../src/lib/share-outbox.js', () => ({
  drainShareOutbox: (tasks: unknown) => drainShareOutbox(tasks),
  pendingShares: stubPending,
  settleShareOutboxEntry: vi.fn(async (): Promise<void> => undefined),
  SHARE_OUTBOX_METHODS: ['readFile', 'writeFile', 'rename', 'deleteFile'],
  SHARE_OUTBOX_TMP_FILE: 'share-outbox.json.tmp',
}))

vi.mock('../src/lib/secure-store.js', () => ({
  isNativePlatform: () => true,
  useNativeSecureStore: vi.fn(() => true),
  loadIntoMemory: vi.fn(async () => { order.push('loadIntoMemory') }),
}))

vi.mock('../src/lib/native-login.js', () => ({
  useNativeDeepLink: vi.fn(() => true),
  startNativeLogin: vi.fn(async () => { order.push('nativeLogin') }),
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
vi.mock('../src/lib/sw.js', () => ({ registerServiceWorker: vi.fn() }))
vi.mock('../src/lib/sso.js', () => ({ consumeSsoCode: vi.fn(), setExchange: vi.fn() }))
vi.mock('../src/lib/clock.js', () => ({ nowStamp: () => '2030-01-01T00:00:00.000Z' }))
vi.mock('../src/router.js', () => ({
  router: {
    isReady: async () => undefined,
    currentRoute: { value: { fullPath: '/today', path: '/today' } },
    replace: async (to: string): Promise<void> => { await replace(to) },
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

const runBootstrap = async (): Promise<void> => {
  vi.resetModules()
  document.body.innerHTML = '<div id="app"></div>'
  await import('../src/main.js')
  await vi.waitFor(() => expect(order).toContain('render'), { timeout: 3_000, interval: 25 })
}

beforeEach(() => {
  order.length = 0
  stubPending.value = []
  drainShareOutbox.mockReset().mockImplementation(async () => {
    order.push('drainShareOutbox')
    return []
  })
  probe.mockReset().mockImplementation(async () => { order.push('probe'); return true })
  wire.mockReset().mockImplementation(async () => { order.push('wire') })
  replace.mockReset().mockImplementation(async (to: string): Promise<void> => { expect(typeof to).toBe('string') })
})

describe('冷启动兜底那一脚（§4：outbox 与闹钟同一边，理由与快照相反）', () => {
  it('原生冷启动这一趟 drain 被敲恰好一次，且排在 wire() 与挂载之后（不 await、不挡第一帧）', async () => {
    await runBootstrap()
    await vi.waitFor(() => expect(drainShareOutbox.mock.calls.length).toBe(1), { timeout: 3_000, interval: 25 })
    expect(order).toEqual(expect.arrayContaining(['probe', 'wire', 'render', 'drainShareOutbox']))
    expect(order.indexOf('wire'), 'drain 排在 wire() 之前 —— 那一刻连本地库都没装，划除的落点都没有').toBeLessThan(order.indexOf('drainShareOutbox'))
    expect(order.indexOf('render'), 'drain 挡在挂载之前 —— 装配层不许等插件来回（与闹钟同一口径）').toBeLessThan(order.indexOf('drainShareOutbox'))
  }, 20_000)

  it('drain 失败不挡挂载，只留一句点名「系统分享」的中文（负向配阳性：挂载与排程那两脚照样走完）', async () => {
    drainShareOutbox.mockImplementation(async () => { throw new Error('桩：这一回读不了盘') })
    const errored = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await runBootstrap()
      await vi.waitFor(() => expect(order).toContain('render'), { timeout: 3_000, interval: 25 })
      expect(drainShareOutbox.mock.calls.length, '失败的那一脚也没被敲过 —— 下面那句中文从哪来的？').toBe(1)
      expect(errored.mock.calls.some((c) => /系统分享/.test(String(c[0]))),
        '冷启动 drain 失败没留下点名系统分享的那句中文：' + errored.mock.calls.map((c) => String(c[0])).join(' / ')).toBe(true)
      // 阳性对照：装配没被这一脚带崩 —— 闹钟那脚与挂载都走完了。
      expect(order).toEqual(expect.arrayContaining(['alarms', 'wire', 'render']))
    } finally {
      errored.mockRestore()
    }
  }, 20_000)

  it('冷启动接到一条就自己走到确认屏（分享过来却没有屏 = 界面承诺落空）；没接到就不跳（负向配阳性）', async () => {
    await runBootstrap()
    await vi.waitFor(() => expect(drainShareOutbox.mock.calls.length).toBe(1), { timeout: 3_000, interval: 25 })
    expect(replace.mock.calls.length, '空认领表却把用户带去了那一屏 —— 他分享过什么还没发生').toBe(0)

    // 阳性对照：认领表一有东西（drain 之后由链尾/兜底填进来的），导航自己走 —— 不等下一次点击。
    stubPending.value = [{ id: 'nav-1', title: '分享过来的一条', text: '正文', url: '', received_at: 1 }]
    // （每一趟 runBootstrap 都注册一枚 watch，而认领表是模块级 ref —— 数的是"至少一跳"，
    // 钉的是"跳的唯一去处是那一屏"；负半段的 0 次在改动之前判，不受多实例影响。）
    await vi.waitFor(() => expect(replace.mock.calls.length).toBeGreaterThanOrEqual(1), { timeout: 3_000, interval: 25 })
    for (const call of replace.mock.calls) {
      expect(call[0], '导航的去处不是那一屏 —— 用户被带去别处，确认屏还是没出现').toBe('/share-target')
    }
  }, 20_000)
})
