import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initialStatus, uuidv7, type List, type Task } from '@tupor/core'
import { currentUserId, ensureAdapter } from '../src/lib/db.js'
import { reloadCounter, reminderInput, state } from '../src/stores/data.js'
import { onStatus } from '../src/stores/sync.js'
import { signOut } from '../src/stores/session.js'
import { FILESYSTEM_PLUGIN } from '../src/lib/widget-snapshot.js'
import { clockNow, jsonResponse, loginAndBootstrap, must, stubFetch } from './helpers/identity.js'

/**
 * Task 26b —— 快照写出挂在**那条已登记的轮末观察者链尾**（裁决 R-P3-Y-1，这条是实测出来的，不是偏好）。
 *
 * 与 `round-end-alarms.test.ts` 同一个方法论：**断的是后果，不是"有没有一个调用点"**。
 * 这一刀唯一的病是"接早了"，而它的形状是：
 * - 与 `void reload()` **并列**的订阅者跑在重读之前 ⇒ 写出去的是"上一轮的那个今天" ⇒ 界面上完全看不出来
 *   （界面自己会重读，只有小组件停在旧那份），25c 的 M2 变异实测与"根本没接"那一发红得一模一样；
 * - 只有链上的 `.then` 才站在"重读已经落进 `state`"之后。
 * 所以这里的判据是 **writeFile 被敲那一刻 `state.tasks` 已经有服务器那条** + **文件里 `today` 真带着它**，
 * 两条都是后果，任何"跑在重读之前"的接法都必红。
 *
 * 另外三格：② 浏览器里一次文件操作都不发生（门只在 `widget-snapshot.ts` 那一道，链上不许再补），
 * ③ 失败只留一句点名"小组件那份快照"的中文、不成为未处理拒绝、下一轮还会再试（判据幂等），
 * ④ 登出之后链尾那一刀不再写（复用 `stillOurs()` 那条既有归属线，没有新写一份归属判断）。
 *
 * 夹具要紧处：落库走 `adapter.putRemote(...)` —— 那正是同步引擎 `pull` 的写入口（落库但**不**标脏、
 * **不**进 `state`），于是"库里有了、视图还没读到"就是真实现场。原生侧只装 `Filesystem` 那座桥：
 * 链上排在前面那一刀 `syncScheduledAlarms` 在差集为空时一次插件都不敲（`alarms.ts:232-233`），
 * 所以它不会把 `console.error` 的水搅进来。
 */

interface Seen { tasksInState: number; reloadCalls: number }
interface Stub {
  plugin: Record<string, unknown>
  calls: string[]
  /** 每一发 writeFile 落下的一份内容（`JSON.parse` 之后的 `today` 里有哪些 id）。 */
  written: Array<{ todayIds: string[]; raw: string }>
  seen: Seen[]
  failNextWrite: boolean
}

const makeStub = (): Stub => {
  const stub: Stub = { plugin: {}, calls: [], written: [], seen: [], failNextWrite: false }
  stub.plugin['writeFile'] = async (o: { path: string; data: string }): Promise<{ uri: string }> => {
    stub.calls.push('writeFile')
    if (stub.failNextWrite) { stub.failNextWrite = false; throw new Error('桩这次不让它落盘') }
    const parsed = JSON.parse(o.data) as { today: Array<{ id: string }> }
    stub.written.push({ todayIds: parsed.today.map((t) => t.id), raw: o.data })
    stub.seen.push({ tasksInState: state.tasks.length, reloadCalls: reloadCounter.calls })
    return { uri: `file:///${o.path}` }
  }
  for (const name of ['rename', 'deleteFile'] as const) {
    stub.plugin[name] = async (): Promise<void> => { stub.calls.push(name) }
  }
  return stub
}

const globalScope = (): Record<string, unknown> => globalThis as unknown as Record<string, unknown>
const installCapacitor = (plugin: Record<string, unknown>): void => {
  globalScope()['Capacitor'] = { Plugins: { [FILESYSTEM_PLUGIN]: plugin } }
}
const uninstallCapacitor = (): void => { delete globalScope()['Capacitor'] }

let stub: Stub = makeStub()
let LIST = ''

beforeEach(async () => {
  await loginAndBootstrap('u1')
  expect(state.tasks, '起点库里不该有任务（`loginAndBootstrap` 走的是空库 → `reload()`）').toHaveLength(0)
  stub = makeStub()
  installCapacitor(stub.plugin)
  LIST = (await pullRow(makeListRow('轮末快照'))).id
})

afterEach(() => uninstallCapacitor())

const endRound = (): void => {
  onStatus({ ...initialStatus(), syncing: true })
  onStatus({ ...initialStatus(), syncing: false })
}

const untilTrue = async (pred: () => boolean, what: string, ms = 5_000): Promise<void> => {
  const started = Date.now()
  for (;;) {
    if (pred()) return
    if (Date.now() - started > ms) throw new Error(`等待超时：${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const nap = async (ms: number): Promise<void> => { await new Promise((resolve) => setTimeout(resolve, ms)) }

const stamp = (): number => clockNow()

const putRemote = async (row: List | Task): Promise<void> => {
  const a = await ensureAdapter('u1')
  // 认行靠的是列而不是顺序：`Task` 带 `list_id`，`List` 不带（`Reminder` 才带 `task_id`，这一文件没有它）。
  await a.putRemote('list_id' in row ? 'tasks' : 'lists', row)
}

const makeListRow = (name: string): List => ({
  id: uuidv7(), user_id: 'u1', name, color: '#2563eb', icon: '📋', sort_order: 0,
  archived_at: null, rev: 0, client_updated_at: stamp(), updated_at: stamp(), deleted_at: null,
})

/** 今日到期的一条任务，**只进库**（服务器 `pull` 的那条写入口）。 */
const pullOneTodayTask = async (title: string): Promise<Task> => {
  const row: Task = {
    id: uuidv7(), user_id: 'u1', list_id: LIST, parent_id: null, title, note: '', due_at: stamp(),
    all_day: false, priority: 0, done_at: null, sort_order: 0, repeat_rule: null, repeat_from: null,
    rev: 0, client_updated_at: stamp(), updated_at: stamp(), deleted_at: null,
  }
  await putRemote(row)
  return row
}

/** 身份还活着时把行落进库；返回那一行。 */
const pullRow = async <T extends List | Task>(row: T): Promise<T> => {
  await putRemote(row)
  return row
}

describe('快照写出挂在轮末链尾：断的是后果，不是"有个调用点"', () => {
  it('装配那一趟没写；轮末那一脚写的份里带着服务器刚落地那条（并列订阅者必红在这一格）', async () => {
    const task = await pullOneTodayTask('交周报')

    // 夹具自证：库里已经躺着一行，而视图输入还是空的 —— 真机那种"接早了"的现场。
    expect(reminderInput().tasks, '夹具没造出「库里有了、视图还没读到」的现场').toHaveLength(0)
    expect(stub.calls, '装配那一趟（bootstrap() 那一趟）已经把文件写了：' + stub.calls.join(', ')).toEqual([])

    endRound()
    await untilTrue(() => stub.calls.includes('rename'), '轮末那一脚没把快照写出来')

    const first = must(stub.seen[0], '那座桥一次都没被敲')
    expect(first.tasksInState, '写快照那一刻视图里还没有服务器那条 —— 它跑在重读之前（并列订阅者那个形状）')
      .toBeGreaterThanOrEqual(1)
    expect(first.reloadCalls, '写快照那一刻还没跑过重读：它挂在 reload() 之前（或另一份"一轮结束"判据上）')
      .toBeGreaterThan(0)
    const written = must(stub.written[0], '一次 writeFile 都没敲')
    expect(written.todayIds, '文件里那份 today 没有刚落地那一条（小组件会一直显示上一轮的那个今天）').toEqual([task.id])
    expect(stub.calls.join(' → ')).toBe('writeFile → rename')
  }, 20_000)

  it('浏览器里轮末那一步一次文件操作都不发生（门只在写出侧那一道）', async () => {
    await pullOneTodayTask('浏览器里不该写文件')
    uninstallCapacitor()
    const reloads = reloadCounter.calls

    endRound()
    await untilTrue(() => reloadCounter.calls > reloads, '轮末的那一次全表重读没跑（夹具没成立，下面那句就是空转）')
    await nap(400)
    expect(stub.calls, `非原生却敲了那座桥：${stub.calls.join(', ')}`).toEqual([])

    // 阳性对照：把桥装上，同一条链下一轮真写 —— 上面那句"没发生"不是永远什么都不发生。
    installCapacitor(stub.plugin)
    endRound()
    await untilTrue(() => stub.calls.includes('rename'), '装上桥之后轮末那一脚反而不写了（上面那句就是空转）')
    expect(stub.written.at(-1), '阳性对照那一步没落下内容').toBeDefined()
  }, 20_000)

  it('链尾那一刀失败只留一句点名「小组件那份快照」的中文：不挡同步、下一轮还会再试', async () => {
    const task = await pullOneTodayTask('写失败也要能重试')
    stub.failNextWrite = true
    const errored = vi.spyOn(console, 'error').mockImplementation(() => {})

    endRound()
    await untilTrue(
      () => errored.mock.calls.some((c) => /快照/.test(String(c[0]))),
      `写出失败没留下点名小组件快照的那句中文：${errored.mock.calls.map((c) => String(c[0])).join(' / ')}`,
    )
    expect(stub.written, 'writeFile 抛了却仍被算成写出去过').toHaveLength(0)

    // 下一轮：失败不许把观察者本身废掉（判据幂等：整份重写一遍同一个文件）。
    errored.mockRestore()
    endRound()
    await untilTrue(() => stub.calls.includes('rename'), '轮末那一脚失败之后，下一轮再也没写')
    expect(must(stub.written.at(-1), '下一轮没落下内容').todayIds, '下一轮写的那份没有那一条（重试用错了输入）')
      .toEqual([task.id])
  }, 20_000)

  it('登出之后链尾那一刀不再写（复用 stillOurs() 那条既有归属线，没新写一份归属判断）', async () => {
    await pullOneTodayTask('登出前那条')
    endRound()
    await untilTrue(() => stub.calls.includes('rename'), '登出之前那一轮没写（下面那两句就成了空转）')
    const before = stub.calls.length

    // 这一格只装 `Filesystem` 那座桥（链尾那一刀要用的就是它），所以登出收尾里 `cancelAll` 那一步
    // 会留下一句中文 —— 那是"失败不挡登出"的正常现场（判据由 `widget-session-cleanup.test.ts` 钉），
    // 这里把它按住，免得一次预期内的留痕被读成用例在报警。
    const errored = vi.spyOn(console, 'error').mockImplementation(() => {})
    const out = stubFetch(async () => jsonResponse(200, { ok: true }))
    try {
      await signOut()
    } finally {
      out.restore()
      errored.mockRestore()
    }
    // 夹具自证：链尾那一刀的归属判据读的就是 `db.ts` 记的那位归属，这里只读它，不另写一份。
    expect(currentUserId(), '登出之后身份还挂着 —— 下面那句"没再写"是身份没被清造成的假象').toBeNull()

    stub.calls.length = 0
    endRound()
    await nap(600)
    expect(stub.calls, `登出之后链尾那一刀还在写文件：${stub.calls.join(', ')}`).toEqual([])
    expect(before, '阳性对照那一步一次都没写过（上面那句"没再写"就是空转）').toBeGreaterThan(0)
  }, 20_000)
})
