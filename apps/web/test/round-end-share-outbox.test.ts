import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initialStatus, uuidv7, type List, type Task } from '@tupor/core'
import { currentUserId, ensureAdapter } from '../src/lib/db.js'
import { addTask, reloadCounter, state } from '../src/stores/data.js'
import { onStatus } from '../src/stores/sync.js'
import { signOut } from '../src/stores/session.js'
import { pendingShares } from '../src/lib/share-outbox.js'
import { finalNoteOf, finalTitleOf } from '../src/lib/share-dedup.js'
import { clockNow, jsonResponse, loginAndBootstrap, must, stubFetch } from './helpers/identity.js'

/**
 * Task 27（§4 第一件）—— drain 挂在**那条已登记的轮末观察者链尾**，断的是后果不是"有个调用点"。
 *
 * 为什么这一脚必须站在重读之后（而不是与 `void reload()` 并列的第二格）：它吃的是 `state.tasks` ——
 * 库里"上一次建成没划掉 / 服务器刚同步来同内容"的那一行，只有重读之后才在视图里；
 * 并列订阅者跑在重读之前（25c 的 M2、26b 的 MA 两轮实测）就会把旧账当新内容再摆一遍确认屏。
 * 变异⑤（把这一脚挪成与 `reload()` 并列）必红在第一格。
 *
 * 另外三格：失败只留一句点名「系统分享」的中文、下一轮还会再试；登出之后不再 drain（复用 `stillOurs()`）；
 * 浏览器里一次文件操作都不发生（负向格自带阳性对照）。门只在 `share-outbox.ts` 那一道，链上不许再补。
 */

interface Stub {
  plugin: Record<string, unknown>
  files: Map<string, string>
  calls: string[]
  seen: Array<{ tasksInState: number; reloadCalls: number }>
  failNextRead: boolean
  failNextWrite: boolean
}

const OUTBOX = 'share-outbox.json'

const makeStub = (): Stub => {
  const stub: Stub = { plugin: {}, files: new Map(), calls: [], seen: [], failNextRead: false, failNextWrite: false }
  stub.plugin['readFile'] = async (o: { path: string }): Promise<{ data: string }> => {
    stub.calls.push('readFile')
    if (stub.failNextRead) { stub.failNextRead = false; throw new Error('桩这次不让它读') }
    stub.seen.push({ tasksInState: state.tasks.length, reloadCalls: reloadCounter.calls })
    const v = stub.files.get(o.path)
    if (v === undefined) throw new Error('File does not exist')
    return { data: v }
  }
  stub.plugin['writeFile'] = async (o: { path: string; data: string }): Promise<void> => {
    stub.calls.push('writeFile')
    // 只对**分享那份文件**的写回落闸：链上排在前面那一刀的快照也走同一座桥，
    // 不加这个条件的话，失败会被快照那一刀先吃掉（它留下一句点名快照的中文，测试等的这一句永远不来）。
    if (stub.failNextWrite && o.path.startsWith('share-outbox')) { stub.failNextWrite = false; throw new Error('桩这次不让它写') }
    stub.files.set(o.path, o.data)
  }
  stub.plugin['rename'] = async (o: { from: string; to: string }): Promise<void> => {
    stub.calls.push('rename')
    const v = stub.files.get(o.from)
    if (v === undefined) throw new Error('桩：tmp 不存在')
    stub.files.delete(o.from)
    stub.files.set(o.to, v)
  }
  stub.plugin['deleteFile'] = async (o: { path: string }): Promise<void> => {
    stub.calls.push('deleteFile')
    stub.files.delete(o.path)
  }
  return stub
}

const globalScope = (): Record<string, unknown> => globalThis as unknown as Record<string, unknown>
const installCapacitor = (): void => {
  globalScope()['Capacitor'] = { Plugins: { Filesystem: stub.plugin } }
}
const uninstallCapacitor = (): void => { delete globalScope()['Capacitor'] }

let stub: Stub = makeStub()
let LIST = ''

beforeEach(async () => {
  await loginAndBootstrap('u1')
  pendingShares.value = []
  stub = makeStub()
  installCapacitor()
  LIST = (await pullRow(makeListRow('轮末 drain'))).id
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
  // 认行靠列不靠顺序（26b 的夹具自证原样搬来）：`Task` 带 `list_id`，`Reminder` 才带 `task_id`。
  await a.putRemote('list_id' in row ? 'tasks' : 'lists', row)
}

const makeListRow = (name: string): List => ({
  id: uuidv7(), user_id: 'u1', name, color: '#2563eb', icon: '📋', sort_order: 0,
  archived_at: null, rev: 0, client_updated_at: stamp(), updated_at: stamp(), deleted_at: null,
})

const pullRow = async <T extends List | Task>(row: T): Promise<T> => {
  await putRemote(row)
  return row
}

/** 只进库、不进视图的一行（引擎 `pull` 的同一写入口 —— "库里有了、视图还没读到"的真实现场）。 */
const pullServerTask = async (title: string, note: string): Promise<Task> => {
  const row: Task = {
  id: uuidv7(), user_id: 'u1', list_id: LIST, parent_id: null, title, note, due_at: null,
  all_day: false, priority: 0, done_at: null, sort_order: 0, repeat_rule: null, repeat_from: null,
    rev: 0, client_updated_at: stamp(), updated_at: stamp(), deleted_at: null,
  }
  await putRemote(row)
  return row
}

const entryOf = (id: string, title: string, text: string): Record<string, unknown> =>
  ({ id, title, text, url: '', received_at: 1 })

describe('drain 挂在轮末链尾：吃的是重读之后的视图，不是上一轮的', () => {
  it('服务器刚同步来同内容那一行时，盘上那条被补划而不是再摆一遍确认屏（与 reload() 并列必红在这一格）', async () => {
    const shared = { title: '📋 周报模板', text: '服务器那条与这篇同内容', url: '' }
    await pullServerTask(finalTitleOf(shared), finalNoteOf(shared))
    const dup = entryOf('dup-server', shared.title, shared.text)
    const fresh = entryOf('fresh-1', '另一篇的标题', '另一段的正文')
    stub.files.set(OUTBOX, JSON.stringify([dup, fresh]))

    // 夹具自证：库里已躺着一行，视图还空着 —— "接早了"的现场真造出来了。
    expect(state.tasks, '夹具没造出「库里有了、视图还没读到」的现场').toHaveLength(0)

    endRound()
    await untilTrue(() => {
      const left = JSON.parse(stub.files.get(OUTBOX) ?? '[]') as Array<{ id: string }>
      return left.length === 1 && left[0]?.id === 'fresh-1'
    }, '轮末那一脚没把同内容那条补划掉')
    expect(pendingShares.value.map((p) => p.id), '服务器同步来的重复又被摆上确认屏 —— 它跑在重读之前（并列订阅者那个形状）')
      .toEqual(['fresh-1'])
    const first = must(stub.seen[0], '那座桥一次都没被敲')
    expect(first.tasksInState, 'drain 那一刻视图里还没有服务器那条 —— 链尾之外的接法都红在这句').toBeGreaterThanOrEqual(1)
    expect(first.reloadCalls, 'drain 那一刻还没跑过重读：它挂在 reload() 之前').toBeGreaterThan(0)
    // 阳性对照：不同内容的那条照常进屏、盘上只留它 —— "补划"不是"永远什么都不摆"。
    const left = JSON.parse(stub.files.get(OUTBOX) ?? '[]') as Array<{ id: string }>
    expect(left.map((e) => e.id)).toEqual(['fresh-1'])
  }, 20_000)

  it('链尾那一脚失败只留一句点名「系统分享」的中文：不挡同步、下一轮还会再试', async () => {
    // 现场选"补划写回失败"而不是"读盘失败"：读不成文件按口径是正常空态（一句 warn 就过），
    // 真会挡事的是**要动盘的那一步**没成 —— 它必须冒到链尾的 catch，留下点名的中文。
    const shared = { title: '已建成没划掉', text: '正文', url: '' }
    await addTask({ title: finalTitleOf(shared), list_id: LIST, note: finalNoteOf(shared) })
    // 盘上两条：同内容那条要补划（走写回路径），另一条留屏 —— 只剩一条时划除走 deleteFile，量不到写失败。
    stub.files.set(OUTBOX, JSON.stringify([entryOf('settle-fail', shared.title, shared.text), entryOf('keep-1', '另一篇的标题', '另一段的正文')]))
    stub.failNextWrite = true
    const errored = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      endRound()
      await untilTrue(() => errored.mock.calls.some((c) => /系统分享/.test(String(c[0]))),
        '链尾那一脚失败没留下点名系统分享的那句中文：' + errored.mock.calls.map((c) => String(c[0])).join(' / '))
      expect(pendingShares.value, '已建成那条被失败的一轮重新摆上了屏').toHaveLength(0)
    } finally {
      errored.mockRestore()
    }
    endRound()
    await untilTrue(() => pendingShares.value.map((x) => x.id).includes('keep-1'), '链尾那一脚失败之后，下一轮再也没接上')
    const left = JSON.parse(stub.files.get(OUTBOX) ?? 'null') as Array<{ id: string }> | null
    expect(left === null ? '文件没了' : left.map((x) => x.id), '补划重试没把已建成那条划掉，也不该把别的条目一起弄没').toEqual(['keep-1'])
  }, 20_000)

  it('登出之后链尾那一脚不再读盘（复用 stillOurs() 那条既有归属线，没新写一份归属判断）', async () => {
    stub.files.set(OUTBOX, JSON.stringify([entryOf('before-out', '登出前那条', '正文')]))
    endRound()
    await untilTrue(() => stub.calls.includes('readFile'), '登出之前那一轮没读盘（下面那句"没再读"就成了空转）')
    const before = stub.calls.filter((c) => c === 'readFile').length

    const errored = vi.spyOn(console, 'error').mockImplementation(() => {})
    const out = stubFetch(async () => jsonResponse(200, { ok: true }))
    try {
      await signOut()
    } finally {
      out.restore()
      errored.mockRestore()
    }
    expect(currentUserId(), '登出之后身份还挂着 —— 下面那句"没再读"是身份没被清造成的假象').toBeNull()

    stub.calls.length = 0
    pendingShares.value = []
    endRound()
    await nap(600)
    expect(stub.calls.filter((c) => c === 'readFile'), '登出之后链尾那一脚还在读盘 —— 下一个人在自己屏上看见上一个人的分享').toHaveLength(0)
    expect(before, '阳性对照那一步一次都没读过（上面那句"没再读"就是空转）').toBeGreaterThan(0)
  }, 20_000)

  it('浏览器里轮末那一脚一次文件操作都不发生（门只在写出侧那一道）', async () => {
    uninstallCapacitor()
    const reloads = reloadCounter.calls
    endRound()
    await untilTrue(() => reloadCounter.calls > reloads, '轮末的那一次全表重读没跑（夹具没成立，下面那句就是空转）')
    await nap(400)
    expect(stub.calls, `非原生却敲了那座桥：${stub.calls.join(', ')}`).toEqual([])
    expect(pendingShares.value, '浏览器里凭空摆出确认屏 —— jsdom 与真浏览器共用的这条链不许有原生副作用').toHaveLength(0)

    // 阳性对照：把桥装上，同一条链下一轮真读。
    installCapacitor()
    stub.files.set(OUTBOX, JSON.stringify([entryOf('web-ctrl', '装上桥就该读到', '正文')]))
    endRound()
    await untilTrue(() => stub.calls.includes('readFile'), '装上桥之后轮末那一脚反而不读了（上面那句就是空转）')
    expect(pendingShares.value).toHaveLength(1)
  }, 20_000)
})
