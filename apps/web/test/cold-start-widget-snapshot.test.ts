import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

/**
 * Task 26b —— **冷启动不补写**（裁决 R-P3-Y-2，与端上闹钟那一脚**相反**）。
 *
 * 闹钟要在 `main.ts` 补第一脚，是因为它排在**系统侧**、进程被杀就丢；而那份快照是**盘上的持久态**：
 * 冷启动再写一遍不改变内容，而 `await wire(...)` 之后立刻那一脚读的时刻，正是真机 `smoke:alarms` 的格⑧
 * 红过的"第一轮 `pull` 还没落地"—— 写出去的就是一份"今天什么都没有"的快照，而小组件（另一个进程）
 * 会把它一直显示到第一轮同步结束为止。用户看见的是"昨天明明有 3 条，今早打开应用变成空屏"。
 *
 * 为什么这一格必须有用例（而不是只写在注释里）：少了它，下一个人会**照着 alarms 的样子对称地**补一脚，
 * 把刚填的坑再挖开。这里的判据是"装配那一趟（`bootstrap()` / `wire()` 都在其中）写出次数为 0"，
 * 阳性对照用的是**同一条装配路径**上那一脚排程（`syncScheduledAlarms` 恰好一次）：
 * 于是这一格红的只有两种可能 —— 要么装配真的走到过那一行（对照成立），要么真写了那份文件。
 *
 * 走"真 import `main.ts` + 把它依赖的模块全 mock 掉"这条路与 `cold-start-alarms.test.ts` 同一条：
 * 要断的是**装配那一趟的行为**，只有真把 `bootstrap()` 跑一遍才量得出来（文本断言不算证明）。
 */
const order: string[] = []

type AlarmSyncResult = { ran: boolean; scheduled: number[]; cancelled: number[] }
type SnapshotWriteResult = { ran: boolean }

const syncScheduledAlarms = vi.fn<(v: unknown, opts?: unknown) => Promise<AlarmSyncResult>>(async () => {
  order.push('syncScheduledAlarms')
  return { ran: true, scheduled: [7], cancelled: [] }
})
const writeWidgetSnapshot = vi.fn<(v: unknown) => Promise<SnapshotWriteResult>>(async () => {
  order.push('writeWidgetSnapshot')
  return { ran: true }
})
const removeWidgetSnapshot = vi.fn(async (): Promise<boolean> => {
  order.push('removeWidgetSnapshot')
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

// 被测对象本身：这一格里它必须是**记账的桩**，因为要断的是"装配那一趟一次都没敲它"。
vi.mock('../src/lib/widget-snapshot.js', () => ({
  writeWidgetSnapshot: (v: unknown) => writeWidgetSnapshot(v),
  removeWidgetSnapshot: () => removeWidgetSnapshot(),
  FILESYSTEM_PLUGIN: 'Filesystem',
  FILESYSTEM_METHODS: ['writeFile', 'rename', 'deleteFile'],
  WIDGET_SNAPSHOT_TMP_FILE: 'widget-snapshot.json.tmp',
  DIRECTORY_DATA: 'DATA',
  ENCODING_UTF8: 'utf8',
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
  writeWidgetSnapshot.mockReset().mockImplementation(async () => {
    order.push('writeWidgetSnapshot')
    return { ran: true }
  })
  removeWidgetSnapshot.mockReset().mockImplementation(async () => {
    order.push('removeWidgetSnapshot')
    return true
  })
  probe.mockReset().mockImplementation(async () => { order.push('probe'); return true })
  wire.mockReset().mockImplementation(async () => { order.push('wire') })
})

describe('冷启动不补写那份快照（R-P3-Y-2，与闹钟相反）', () => {
  it('原生冷启动这一趟里写出侧一次都没被敲（照闹钟的样子对称地补一脚，就是把格⑧ 那个"第一轮还没落地"的现场再挖开）', async () => {
    await runBootstrap()
    // 阳性对照：装配真的走到了排程那一行 —— 下面那两句"没发生"不是因为 bootstrap 半路死了。
    await vi.waitFor(() => expect(syncScheduledAlarms.mock.calls.length).toBe(1), { timeout: 3_000, interval: 25 })
    expect(order, '装配顺序里读不出 probe/wire/render 与那脚排程，对照就是空的')
      .toEqual(expect.arrayContaining(['probe', 'wire', 'render', 'syncScheduledAlarms']))

    expect(writeWidgetSnapshot, `装配那一趟写了 ${String(writeWidgetSnapshot.mock.calls.length)} 次那份快照（要 0 次）`)
      .not.toHaveBeenCalled()
    expect(order.includes('writeWidgetSnapshot'), `装配那一趟的调用序里出现了写出：${order.join(' → ')}`).toBe(false)
    expect(removeWidgetSnapshot, '冷启动顺手删了那份文件（登出才删；这里删就是把上一轮的快照凭空抹掉）')
      .not.toHaveBeenCalled()
  }, 20_000)

  it('装配那一趟也不许把这两件事并进登录那一段（原生支路只有那三座桥的装配）', async () => {
    await runBootstrap()
    expect(order.filter((n) => n === 'writeWidgetSnapshot' || n === 'removeWidgetSnapshot'),
      `装配里混进了快照的写或删：${order.join(' → ')}`).toEqual([])
    // 对照：装桥那几步确实跑过，所以"没有写出"不是因为原生分支整段没进。
    expect(order.filter((n) => n === 'secureStore' || n === 'nativeLogin' || n === 'loadIntoMemory').length,
      `原生支路三步没跑全（那上面那两句就是空转）：${order.join(' → ')}`).toBe(3)
  }, 20_000)
})
