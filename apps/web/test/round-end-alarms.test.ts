import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  META_KEYS, initialStatus, notificationId, reminderAbsoluteId, uuidv7,
  type List, type MetaRow, type Reminder, type Task,
} from '@tupor/core'
import { ensureAdapter } from '../src/lib/db.js'
import { reloadCounter, reminderInput, state } from '../src/stores/data.js'
import { onStatus } from '../src/stores/sync.js'
import {
  LOCAL_NOTIFICATIONS_PLUGIN, attachLocalNotifications, syncScheduledAlarms, useNativeLocalNotifications,
} from '../src/lib/alarms.js'
import { clockNow, loginAndBootstrap, must } from './helpers/identity.js'

/**
 * Task 25c —— 冷启动排程的**落点**：第一轮同步落地之后（而不是 `wire()` 之后立刻那一次）。
 *
 * 这一文件补的是 `cold-start-alarms.test.ts` 量不到的那一半。那四条断的是**次数与顺序**
 * （「被调用一次」「排在 `probe()` / `wire()` 之后」「失败不挡挂载」「传的是 `reminderInput()` 那一份」），
 * 它们全绿的情况下真机 `smoke:alarms` 的格⑧ 仍然红：调用那一刻第一轮 `pull` 还没把服务器那条提醒
 * 写进本地库 ⇒ 视图输入是空的 ⇒ 排了 0 条。**顺序判据测不到"库里那时有没有那条"**，
 * 所以这里的判据一律换成**后果**：最终真排出去的条数 ≥ 1，且那一枚的 id 就是
 * `notificationId(task_id, remind_at)`；另外还要看得见排程那一刻视图里已经有一条了。
 *
 * 形状上的三条约束（都有用例在下面钉着）：
 * - **一轮结束的判据只有 `stores/sync.ts:54` 那一份**（`syncing` 的 `true→false` **跳变**，R33-9）。
 *   这里触发一轮用的是生产入口 `onStatus()`，不是自己数"reload 跑了几次"，也没有第二处电平判据。
 * - **排程挂在 `stores/data.ts:823` 那个已登记的轮末观察者的链尾**，排在 `reload()` **之后**：
 *   观察者里那句 `void reload()` 是发出去就不等的，任何"与它并列的订阅者"都会跑在重读完成之前 ⇒
 *   读到的还是上一轮的 state ⇒ 正好把这一刀要修的 0 条原样复现一遍。
 * - 那一脚失败只留一句中文，不成为未处理拒绝，也不把后面的轮次废掉（与 `main.ts` 的 `logAlarmFailure` 同口径）。
 *
 * 夹具的两条要紧处：
 * - 落库走 `adapter.putRemote(...)` —— 那正是同步引擎 `pull` 的写入口（落库但**不**标脏、**不**进 `state`），
 *   于是"库里有了、视图还没读到"不是测试手搓出来的假状态，而是生产现场本身。
 * - 那座桥是显式桩（沿用 `alarms.test.ts` 那一份的形状），`schedule` 收到的东西一律**现记**，
 *   其中 `seen` 记的是"调用那一刻 state 里已经有几条提醒 / `reload()` 跑了几次" —— 顺序判据靠它，
 *   不靠 `sleep` 猜。
 */
const HOUR = 3_600_000

interface ScheduleSeen {
  /** 桩被敲的那一刻，视图里已经读到的提醒条数（轮末那一步必须 ≥ 1，否则它读的还是上一轮的空输入）。 */
  remindersInState: number
  /** 同一刻 `reload()` 的累计次数（`stores/data.ts` 的 R33-9 观测面，用来证明排程确实排在重读之后）。 */
  reloadCalls: number
}

interface StubPack {
  plugin: Record<string, unknown>
  calls: string[]
  scheduled: Array<{ id: number; at: number; title: string }>
  seen: ScheduleSeen[]
  /** 让下一发 `schedule` 当场失败（轮末那一脚的失败口径）。 */
  failNextSchedule: boolean
}

const makeStub = (): StubPack => {
  const stub: StubPack = { plugin: {}, calls: [], scheduled: [], seen: [], failNextSchedule: false }
  stub.plugin['schedule'] = async (o: {
    notifications: Array<{ id: number; title: string; schedule?: { at?: Date } }>
  }): Promise<{ notifications: Array<{ id: number }> }> => {
    stub.calls.push('schedule')
    if (stub.failNextSchedule) {
      stub.failNextSchedule = false
      throw new Error('桩这次不让它排出去')
    }
    for (const n of o.notifications) {
      stub.scheduled.push({ id: n.id, at: must(n.schedule?.at, '桩收到的这一条没有 schedule.at').getTime(), title: n.title })
    }
    stub.seen.push({ remindersInState: state.reminders.length, reloadCalls: reloadCounter.calls })
    return { notifications: o.notifications.map((n) => ({ id: n.id })) }
  }
  for (const name of ['getPending', 'cancel', 'checkPermissions', 'requestPermissions',
    'checkExactNotificationSetting', 'changeExactNotificationSetting'] as const) {
    stub.plugin[name] = async (): Promise<unknown> => {
      stub.calls.push(name)
      return name === 'getPending' ? { notifications: [] } : {}
    }
  }
  return stub
}

const globalScope = (): Record<string, unknown> => globalThis as unknown as Record<string, unknown>
const installCapacitor = (plugin: Record<string, unknown>): void => {
  globalScope()['Capacitor'] = { Plugins: { [LOCAL_NOTIFICATIONS_PLUGIN]: plugin } }
}
const uninstallCapacitor = (): void => {
  delete globalScope()['Capacitor']
}

let stub: StubPack = makeStub()
let LIST = ''

beforeEach(async () => {
  await loginAndBootstrap('u1')
  // `state` 归空：`loginAndBootstrap` 走的是 `bootstrap()` → `reload()`，空库里读出来就是空。
  // 下面每一格的起点因此与"刚打开应用、第一轮还没落地"一模一样。
  expect(state.reminders, '起点库里不该有提醒（`loginAndBootstrap` 是从空库起步的）').toHaveLength(0)
  expect(state.tasks, '起点库里不该有任务').toHaveLength(0)
  stub = makeStub()
  installCapacitor(stub.plugin)
  expect(useNativeLocalNotifications(), '原生支路没把那座桥装上').toBe(true)
  LIST = (await createListRow('轮末闹钟')).id
})

afterEach(() => {
  attachLocalNotifications(null)
  uninstallCapacitor()
})

/** 一轮同步结束 = `syncing` 由真变假那一次**跳变**（与 `data.test.ts` 用的是同一个生产入口 `onStatus`）。 */
const endRound = (): void => {
  onStatus({ ...initialStatus(), syncing: true })
  onStatus({ ...initialStatus(), syncing: false })
}

/** 链是 `void` 的：等到条件成立为止，而不是赌几个宏任务够（`data.test.ts` 的 `untilTrue` 同一手）。 */
const untilTrue = async (pred: () => boolean, what: string, ms = 5_000): Promise<void> => {
  const started = Date.now()
  for (;;) {
    if (pred()) return
    if (Date.now() - started > ms) throw new Error(`等待超时：${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** 断"没有发生"之前先给它足够的时间，否则红的是排期不是判据。 */
const nap = async (ms: number): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/** meta 里那一枚的现读（证据从库里拿）；`null` = 那一格根本没被写过。 */
const metaIds = async (): Promise<number[] | null> => {
  const a = await ensureAdapter('u1')
  const row = await a.get<MetaRow>('meta', META_KEYS.scheduled_reminders)
  if (row === undefined) return null
  return JSON.parse(row.value) as number[]
}

const stamp = (): number => clockNow()

/**
 * 走引擎 `pull` 的那条写入口把一行落进**库**（`state` 一个字都不动）——
 * 这就是"服务器那条已经到了本地库，而界面还停在上一轮"的真实现场。
 */
const putRemote = async (row: List | Task | Reminder): Promise<void> => {
  const a = await ensureAdapter('u1')
  if ('task_id' in row) await a.putRemote('reminders', row)
  else if ('list_id' in row) await a.putRemote('tasks', row)
  else await a.putRemote('lists', row)
}

const createListRow = async (name: string): Promise<List> => {
  const row: List = {
    id: uuidv7(), user_id: 'u1', name, color: '#2563eb', icon: '📋', sort_order: 0,
    archived_at: null, rev: 0, client_updated_at: stamp(), updated_at: stamp(), deleted_at: null,
  }
  await putRemote(row)
  return row
}

/** 一条活任务 + 一条落在 14 天窗口内的活提醒，**只进库**。返回派生那枚 id 要用的两位输入。 */
const pullOneLiveReminder = async (title: string, inMs: number): Promise<{ taskId: string; remindAt: number }> => {
  const remindAt = stamp() + inMs
  const task: Task = {
    id: uuidv7(), user_id: 'u1', list_id: LIST, parent_id: null, title, note: '', due_at: null,
    all_day: false, priority: 0, done_at: null, sort_order: 0, repeat_rule: null, repeat_from: null,
    rev: 0, client_updated_at: stamp(), updated_at: stamp(), deleted_at: null,
  }
  const reminder: Reminder = {
    id: reminderAbsoluteId(task.id, remindAt), user_id: 'u1', task_id: task.id, remind_at: remindAt,
    delivered_at: null, channel: 'local', rev: 0, client_updated_at: stamp(), updated_at: stamp(), deleted_at: null,
  }
  await putRemote(task)
  await putRemote(reminder)
  return { taskId: task.id, remindAt }
}

describe('排程挂在轮末观察者链尾：断的是后果，不是次数', () => {
  it('第一脚（`wire()` 之后立刻那次）排 0 条，轮末那一脚才把服务器那条排出去，且 id 是 notificationId 派生那枚', async () => {
    const { taskId, remindAt } = await pullOneLiveReminder('交周报', HOUR)
    const nid = notificationId(taskId, remindAt)

    // 夹具自证：库里已经躺着一行了，而视图输入还是空的 —— 真机格⑧ 红出来的就是这个现场。
    expect(reminderInput().reminders, '夹具没造出「库里有了、视图还没读到」的现场').toHaveLength(0)

    // 第一脚就是装配层那一行的同一个表达式、同一个时刻（`main.ts`：`await wire(...)` 之后立刻那次）。
    // 它"被调用一次、排在 probe()/wire() 之后、传的是 reminderInput()"由 `cold-start-alarms.test.ts` 钉着；
    // 这一条补的是它量不到的那一半 —— 那一刻输入里没有那条，所以这一脚**排的是 0 条**。
    const first = await syncScheduledAlarms(reminderInput())
    expect(first.scheduled, `第一脚就把东西排出去了（${JSON.stringify(first.scheduled)}）：说明输入并不是空的`).toEqual([])
    expect(stub.calls, '输入为空时第一脚不该敲插件').toEqual([])

    // 轮末那一脚：生产入口 `onStatus` 的 true→false 跳变。
    endRound()
    await untilTrue(() => stub.scheduled.length > 0, '轮末那一脚没把服务器那条排出去（这就是格⑧ 红的形状）')

    expect(stub.scheduled.map((s) => s.id), '轮末排出去的那一枚不是 notificationId(task_id, remind_at)').toEqual([nid])
    const seen = must(stub.seen[0], '那座桥一次都没被敲')
    expect(seen.remindersInState, '排程被敲的那一刻视图里还没有那条提醒 —— 它读的还是上一轮的输入').toBeGreaterThanOrEqual(1)
    expect(seen.reloadCalls, '排程那一刻还没跑过重读：它挂在 reload() 之前（或另一份"一轮结束"判据上）').toBeGreaterThan(0)
    expect(await metaIds(), '轮末那一脚之后，meta 里那一串没跟上排出去的那一枚').toEqual([nid])
  }, 20_000)

  it('一轮结束只认 `syncing` 的跳变：电平式补丁一次排程都不触发，也不许顺带全表重读（R33-9，判据只有一份）', async () => {
    await pullOneLiveReminder('每天看一眼', 2 * HOUR)
    const reloadsBefore = reloadCounter.calls

    // 引擎在 `notifyLocalWrite()` 清 blocked、`notifyOffline()` 补计这些场合发的补丁里 `syncing` 也是假的。
    // 按"电平"判一轮结束 = 每敲一次字全表重读一次 + 每敲一次字敲一次插件。
    onStatus({ ...initialStatus(), syncing: false })
    onStatus({ ...initialStatus(), syncing: false, pending: 3 })
    onStatus({ ...initialStatus(), syncing: true, pending: 3 })
    await nap(400)

    expect(stub.calls, `电平补丁把插件敲了：${stub.calls.join(', ')}`).toEqual([])
    expect(reloadCounter.calls, `电平补丁触发了 ${String(reloadCounter.calls - reloadsBefore)} 次全表重读 —— 一轮结束的判据不止一份`).toBe(reloadsBefore)

    // 阳性对照：上面那两句不是"永远不会发生"的恒真 —— 同一次 `onStatus` 的**跳变**就该触发。
    endRound()
    await untilTrue(() => stub.scheduled.length > 0, '跳变那一轮也没排上（那上面两句"没发生"就是空转）')
    expect(reloadCounter.calls, '阳性对照那一步的重读没跑').toBeGreaterThan(reloadsBefore)
  }, 20_000)

  it('轮末那一脚失败只留一句中文：不成为未处理拒绝、表里不留假账，下一轮照样排得上', async () => {
    const { taskId, remindAt } = await pullOneLiveReminder('排失败也要能重试', 3 * HOUR)
    stub.failNextSchedule = true
    const errored = vi.spyOn(console, 'error').mockImplementation(() => {})

    endRound()
    await untilTrue(
      () => errored.mock.calls.some((c) => /闹钟/.test(String(c[0]))),
      `轮末排程失败没留下点名闹钟的那句中文：${errored.mock.calls.map((c) => String(c[0])).join(' / ')}`,
    )
    expect(stub.scheduled, '插件抛了却仍被算成排出去过').toEqual([])
    expect(await metaIds(), 'schedule 没成却把 id 写进了表（"表里说排过了、设备上什么都没有"那一格）').toBeNull()

    // 下一轮：失败不许把观察者本身废掉 —— 观察者还在、桥还在，就该再试一次。
    errored.mockRestore()
    endRound()
    await untilTrue(() => stub.scheduled.length > 0, '轮末那一脚失败之后，下一轮再也没排')
    expect(stub.scheduled.map((s) => s.id)).toEqual([notificationId(taskId, remindAt)])
  }, 20_000)

  it('浏览器里轮末那一步一次插件调用都不发生、meta 一格都不写（链尾那一步不给 Web 添副作用）', async () => {
    await pullOneLiveReminder('浏览器里不该响', HOUR)
    uninstallCapacitor()
    attachLocalNotifications(null)
    const reloads = reloadCounter.calls

    endRound()
    await untilTrue(() => reloadCounter.calls > reloads, '轮末的那一次全表重读没跑（夹具自己没成立，下面两句就是空转）')
    await nap(400)

    expect(stub.calls, `非原生却敲了那座桥：${stub.calls.join(', ')}`).toEqual([])
    expect(await metaIds(), '浏览器里也把 id 集合写进了库（这台设备的表凭空多一格）').toBeNull()
  }, 20_000)

  it('原生但那座桥还没装上：轮末那一脚排 0 条、留下一句点名闹钟的中文，表里不写假账', async () => {
    // 这是真机格⑧ 的第二凶：`window.Capacitor` 在（所以 `isNativePlatform()` 是真、`alarms.ts` 不早退），
    // 但 `bridge` 是 null —— 25b 之前只有 `/phone-setup` 那一屏会取这座桥，落在 `/today` 的冷启动永远取不到。
    // 装配层的修法（`main.ts` 的 `initNativeSession()`）由 `cold-start-alarms.test.ts` 钉；
    // 这一格钉的是**排程那一侧的后果**：不静默、不写表、下一轮还能排上。
    const { taskId, remindAt } = await pullOneLiveReminder('桥没装就排不出去', HOUR)
    attachLocalNotifications(null)
    const errored = vi.spyOn(console, 'error').mockImplementation(() => {})

    endRound()
    await untilTrue(
      () => errored.mock.calls.some((c) => /闹钟/.test(String(c[0]))),
      `这座桥不在时没留下点名闹钟的中文：${errored.mock.calls.map((c) => String(c[0])).join(' / ')}`,
    )
    expect(stub.calls, '这座桥没被装上却敲到了插件').toEqual([])
    expect(await metaIds(), 'schedule 根本没成就把 id 写进表（下一轮会以为"排过了"）').toBeNull()

    // 阳性对照：装上桥之后下一轮真排上 —— 上面那三句不是"永远什么都不发生"的恒真。
    errored.mockRestore()
    expect(useNativeLocalNotifications(), '装配层把这座桥取回来了').toBe(true)
    endRound()
    await untilTrue(() => stub.scheduled.length > 0, '装上桥之后的那一轮仍然没排')
    expect(stub.scheduled.map((s) => s.id)).toEqual([notificationId(taskId, remindAt)])
  }, 20_000)

  it('轮末那一步吃的是 `alarms.ts` 的差集：输入没变的第二轮一声不响，新到一条才排新那枚', async () => {
    const first = await pullOneLiveReminder('第一轮那条', HOUR)
    endRound()
    await untilTrue(() => stub.scheduled.length > 0, '第一轮没排上')

    // 第二轮：输入一模一样（差集为空）⇒ 一次插件都不敲。少了"读上一次那枚 meta"这一步，每一轮都是一次全表重排。
    const reloadsBeforeSecond = reloadCounter.calls
    stub.calls.length = 0
    endRound()
    await untilTrue(() => reloadCounter.calls > reloadsBeforeSecond, '第二轮的全表重读没跑')
    await nap(400)
    expect(stub.calls, `输入没变第二轮却敲了插件：${stub.calls.join(', ')}`).toEqual([])

    // 阳性对照：库里新到一条之后第三轮真会敲，而且只敲新那枚。
    const second = await pullOneLiveReminder('第二轮新到那条', 2 * HOUR)
    endRound()
    await untilTrue(() => stub.scheduled.length >= 2, '第三轮没把新到那一枚排上')
    expect(must(stub.scheduled[1], '第三轮排出去的那一条').id, '第三轮排的不是新那一条的 notificationId')
      .toBe(notificationId(second.taskId, second.remindAt))
    expect(stub.calls.filter((c) => c === 'schedule'), '第三轮该只敲一次插件').toHaveLength(1)
    expect(await metaIds(), 'meta 里那一串没长成"旧的 + 新的"两枚（剪集或新增那一步漂了）').toEqual(
      [notificationId(first.taskId, first.remindAt), notificationId(second.taskId, second.remindAt)].sort((x, y) => x - y))
  }, 20_000)
})
