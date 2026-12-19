import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive, ref } from 'vue'

/**
 * Task 26c：`tupor://task/<id>` 落到应用里的**路由后果**（§3 格 9 的 jsdom 半边，设备半边在 `smoke:widget`）。
 *
 * 与 `cold-start-alarms.test.ts` 同一套"真 import `main.ts` + 全模块桩"的形状（文本断言不算证明）。
 * 桩里 `native-login.js` 的 `taskLinkTarget` 用的是**真 vue ref**：装配层的
 * `watch(taskLinkTarget, …)` / `watch(() => state.tasks, …)` 必须真的能被驱动，
 * 否则"冷启动那一轮库还没装载 ⇒ 请求留着、任务出现后自己跳"这一格量不到。
 */
const order: string[] = []
const replaced: string[] = []
const taskTarget = ref<string | null>(null)
// `runBootstrap` 走 `vi.resetModules()`，测试顶部 import 的真 `stores/ui.js` 会与 main.ts 新装载的
// **不是同一个模块实例**（高亮写进新的 ref、断言读旧的，红得毫无道理）—— 所以这里换成模块作用域的桩，
// 与 `taskTarget` 同一族手法；真实现那格在 `task-row-mark.test.ts` 钉。
const highlighted = ref<string | null>(null)
let registeredHandler: (() => void) | null = null
let nativeOn = true

vi.mock('../src/stores/ui.js', () => ({
  highlightTask: (id: string | null) => { highlighted.value = id },
}))

const dataState = reactive({
  tasks: [] as Array<{ id: string; list_id: string; deleted_at: number | null }>,
  lists: [] as unknown[],
  tags: [] as unknown[],
  taskTags: [] as unknown[],
  reminders: [] as unknown[],
  now: 0,
  tz: 'UTC',
})
const sessionMock = { state: 'authed' as string }

const TASK_ID = '018f9c2e-7d3b-7a41-9e2c-1f2e3d4a5b6c'
const LIST_ID = '018f9c2e-0000-7a41-9e2c-1f2e3d4a5b01'

vi.mock('../src/lib/native-login.js', () => ({
  useNativeDeepLink: vi.fn(() => true),
  startNativeLogin: vi.fn(async () => { order.push('nativeLogin'); return { status: 'none' } }),
  setHandoffHandler: vi.fn(),
  taskLinkTarget: taskTarget,
  setTaskLinkHandler: vi.fn((fn: (() => void) | null) => {
    registeredHandler = fn
    order.push('taskHandler')
  }),
}))

vi.mock('../src/lib/secure-store.js', () => ({
  isNativePlatform: () => nativeOn,
  useNativeSecureStore: vi.fn(() => true),
  loadIntoMemory: vi.fn(async () => { order.push('loadIntoMemory') }),
}))

vi.mock('../src/lib/alarms.js', () => ({
  syncScheduledAlarms: vi.fn(async () => { order.push('syncScheduledAlarms'); return { ran: false, scheduled: [], cancelled: [] } }),
  useNativeLocalNotifications: vi.fn(() => true),
}))

vi.mock('../src/lib/wire.js', () => ({
  wire: vi.fn(async () => { order.push('wire') }),
  startWindowSyncHooks: vi.fn(),
}))

vi.mock('../src/stores/session.js', () => ({
  probe: vi.fn(async () => true),
  exchangeCode: vi.fn(async () => undefined),
  requireUserId: () => 'u1',
  session: sessionMock,
}))

vi.mock('../src/stores/sync.js', () => ({ engine: () => ({ stop: vi.fn() }) }))

vi.mock('../src/stores/data.js', () => ({
  setClock: vi.fn(),
  reminderInput: () => ({ tasks: [], lists: [], reminders: [], now: 0, tz: 'UTC' }),
  state: dataState,
}))

vi.mock('../src/lib/last-user.js', () => ({ offlineBoot: { on: false } }))
vi.mock('../src/lib/sw.js', () => ({ registerServiceWorker: vi.fn() }))
vi.mock('../src/lib/sso.js', () => ({ consumeSsoCode: vi.fn(), setExchange: vi.fn() }))
vi.mock('../src/lib/clock.js', () => ({ nowStamp: () => '2030-01-01T00:00:00.000Z' }))
vi.mock('../src/router.js', () => ({
  router: {
    isReady: async () => undefined,
    currentRoute: { value: { fullPath: '/today' } },
    replace: async (to: string) => { replaced.push(to) },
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

/** 与 `cold-start-alarms.test.ts` 同款：import 完成只等于"启动了"，等到挂载发生为止。 */
const runBootstrap = async (): Promise<void> => {
  vi.resetModules()
  document.body.innerHTML = '<div id="app"></div>'
  await import('../src/main.js')
  await vi.waitFor(() => expect(order).toContain('render'), { timeout: 3_000, interval: 25 })
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

beforeEach(() => {
  order.length = 0
  replaced.length = 0
  registeredHandler = null
  nativeOn = true
  taskTarget.value = null
  dataState.tasks = []
  sessionMock.state = 'authed'
  highlighted.value = null
})

describe('装配层把任务深链接上路由（main.ts 的原生分支）', () => {
  it('原生分支注册处理器，且排在 `startNativeLogin()` 之前（冷启动 drain 到的那一条才追得上）', async () => {
    await runBootstrap()
    expect(registeredHandler, '装配层没注册任务深链处理器：drain 到的 task 深链只有 target 没有路由后果').toBeTypeOf('function')
    expect(order).toContain('taskHandler')
    expect(order.indexOf('taskHandler') < order.indexOf('nativeLogin'),
      `处理器注册排在 startNativeLogin 之后（${order.join(' → ')}）：冷启动吃掉的那条 task 深链没人接`).toBe(true)
  }, 20_000)

  it('浏览器分支一次都不注册（那条路上没有小组件，也不该有深链监听）', async () => {
    nativeOn = false
    await runBootstrap()
    expect(registeredHandler).toBeNull()
    expect(order).not.toContain('taskHandler')
    expect(order).toContain('render')
  }, 20_000)

  it('库里有那条任务：走到它所在清单的那一屏，并把那一行标出来，请求用完即清', async () => {
    await runBootstrap()
    dataState.tasks = [{ id: TASK_ID, list_id: LIST_ID, deleted_at: null }]
    taskTarget.value = TASK_ID
    registeredHandler?.()
    await settle()
    expect(replaced, '任务深链没把路由打到清单屏').toEqual([`/list/${LIST_ID}`])
    expect(highlighted.value, '到了那一屏却没把那一行标出来（点小组件=开盲盒）').toBe(TASK_ID)
    expect(taskTarget.value, '请求没被消费掉：下一次任务出现还会再跳一次').toBeNull()
  }, 20_000)

  it('任务出现得比深链晚（冷启动那一轮库还没装载）：请求留着，watch 到任务后再跳 —— 不许当场丢弃', async () => {
    await runBootstrap()
    taskTarget.value = TASK_ID
    await settle()
    expect(replaced, '库还没装载就跳，落到的是"清单不存在或已被删除"那一屏').toEqual([])
    expect(taskTarget.value, '第一轮库里还没有那条就把请求丢了：冷启动点小组件永远没反应').toBe(TASK_ID)
    // 第二轮重读把任务装进来了 —— watch(() => state.tasks) 该把它兑现。
    dataState.tasks = [{ id: TASK_ID, list_id: LIST_ID, deleted_at: null }]
    await vi.waitFor(() => expect(replaced).toEqual([`/list/${LIST_ID}`]), { timeout: 2_000, interval: 25 })
    expect(highlighted.value).toBe(TASK_ID)
  }, 20_000)

  it('陌生 id / 已删的行：不跳（被人塞一条深链不该把用户带走），也不崩', async () => {
    await runBootstrap()
    dataState.tasks = [{ id: '别的账号的id', list_id: LIST_ID, deleted_at: null }]
    taskTarget.value = TASK_ID
    registeredHandler?.()
    await settle()
    expect(replaced).toEqual([])
    // 墓碑行不算落点：界面上那条已经没了。
    dataState.tasks = [{ id: TASK_ID, list_id: LIST_ID, deleted_at: 123 }]
    registeredHandler?.()
    await settle()
    expect(replaced, '深链指向一条已删除的任务也跳过去了').toEqual([])
  }, 20_000)

  it('登出之后（session 落到 anon）请求被丢掉：下一个人在同一台手机上不该被带去上一个人的清单屏', async () => {
    await runBootstrap()
    dataState.tasks = [{ id: TASK_ID, list_id: LIST_ID, deleted_at: null }]
    sessionMock.state = 'anon'
    taskTarget.value = TASK_ID
    registeredHandler?.()
    await settle()
    expect(taskTarget.value, '登出后请求还挂着：下一次装载会把 B 带去 A 的清单屏').toBeNull()
    expect(replaced).toEqual([])
    expect(highlighted.value).toBeNull()
  }, 20_000)
})
