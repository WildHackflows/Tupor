import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WIDGET_SNAPSHOT_FILE } from '@tupor/core'
import { addList, addReminder, addTask, reminderInput } from '../src/stores/data.js'
import {
  LOCAL_NOTIFICATIONS_PLUGIN, attachLocalNotifications, pendingAlarmCount, syncScheduledAlarms,
  useNativeLocalNotifications,
} from '../src/lib/alarms.js'
import { FILESYSTEM_PLUGIN, writeWidgetSnapshot } from '../src/lib/widget-snapshot.js'
import { leaveAfterDeletion, session, signOut } from '../src/stores/session.js'
import { clockNow, jsonResponse, loginAndBootstrap, must, stubFetch } from './helpers/identity.js'

/**
 * Task 26b —— 登出与注销收尾把**设备侧那两残留**清掉（裁决 R-P3-Y-3；这一格是新增判据，不是可选优化）。
 *
 * 受害者有名字，两条都是"下一个人"：
 * ① `stillOurs()` 只保证"登出之后不再写"，**不删已经写出去的那份** ⇒ A 在这台手机上登出、B 登录之后，
 *   小组件继续显示 **A 今天的任务标题**（`stillOurs()` 那条线在这里帮不上忙，它管的是写、不是删）。
 * ② 同一条链的另一半：**端上已经排好的闹钟也不会被取消**（Task 25c 交回的"发现但不动 #2"，控制器裁给这一刀）
 *   ⇒ 登出之后到点还会弹 A 的旧提醒。
 * 与 `lib/db.ts` 那条 `onblocked` 线、`forgetRememberedUser()` / `forgetFocus(uid)` 是同一族纪律：
 * **库没了，那份文件与那些闹钟也必须没**。落点两处（`signOut()` 与 `clearLocalAfterDeletion()`），
 * 少一处就是那个人从另一个门出去时留着一半。
 *
 * `meta.scheduled_reminders` 那一格**不在这里清**：`dropLocalDb(uid)` 删的是整条库，那一行跟着没了，
 * 既有判据是 `session.test.ts` 的「signOut 三件都做成：服务器吊销、本地库删干净、身份落到 anon」
 * （它重开库断 `state.lists` 为空、`listDirty()` 为空）。重复清一份就是第二个口径。
 *
 * 失败口径与 `dropLocalDb` 同一条：各自一个 try、只留一句中文、**不挡登出**（登出要幂等，用户按了就得走）。
 */

const HOUR = 3_600_000

interface FsStub {
  plugin: Record<string, unknown>
  calls: string[]
  deletes: Array<{ path: string; directory: string }>
  failNextDelete: boolean
}
interface LnStub {
  plugin: Record<string, unknown>
  calls: string[]
  pending: number[]
  failCancelAll: boolean
}

const makeStubs = (): { fs: FsStub; ln: LnStub } => {
  const fs: FsStub = { plugin: {}, calls: [], deletes: [], failNextDelete: false }
  fs.plugin['writeFile'] = async (): Promise<{ uri: string }> => { fs.calls.push('writeFile'); return { uri: 'file:///tmp' } }
  fs.plugin['rename'] = async (): Promise<void> => { fs.calls.push('rename') }
  fs.plugin['deleteFile'] = async (o: { path: string; directory: string }): Promise<void> => {
    fs.calls.push('deleteFile')
    if (fs.failNextDelete) { fs.failNextDelete = false; throw new Error('桩这次不让它删') }
    fs.deletes.push({ path: o.path, directory: o.directory })
  }

  const ln: LnStub = { plugin: {}, calls: [], pending: [], failCancelAll: false }
  ln.plugin['schedule'] = async (o: { notifications: Array<{ id: number }> }): Promise<{ notifications: Array<{ id: number }> }> => {
    ln.calls.push('schedule')
    for (const n of o.notifications) ln.pending.push(n.id)
    return { notifications: o.notifications.map((n) => ({ id: n.id })) }
  }
  ln.plugin['cancel'] = async (o: { notifications: Array<{ id: number }> }): Promise<void> => {
    ln.calls.push('cancel')
    for (const n of o.notifications) ln.pending = ln.pending.filter((p) => p !== n.id)
  }
  ln.plugin['cancelAll'] = async (): Promise<void> => {
    ln.calls.push('cancelAll')
    if (ln.failCancelAll) throw new Error('桩这次不让它全取消')
    ln.pending = []
  }
  ln.plugin['getPending'] = async (): Promise<{ notifications: Array<{ id: number }> }> => ({
    notifications: ln.pending.map((id) => ({ id })),
  })
  for (const name of ['checkPermissions', 'requestPermissions', 'checkExactNotificationSetting', 'changeExactNotificationSetting'] as const) {
    ln.plugin[name] = async (): Promise<unknown> => { ln.calls.push(name); return {} }
  }
  return { fs, ln }
}

const globalScope = (): Record<string, unknown> => globalThis as unknown as Record<string, unknown>
let fs: FsStub = makeStubs().fs
let ln: LnStub = makeStubs().ln

const install = (): void => {
  globalScope()['Capacitor'] = { Plugins: { [FILESYSTEM_PLUGIN]: fs.plugin, [LOCAL_NOTIFICATIONS_PLUGIN]: ln.plugin } }
  expect(useNativeLocalNotifications(), '原生支路没把那座闹钟桥装上（下面断的 cancelAll 就无从发生）').toBe(true)
}
const uninstall = (): void => {
  delete globalScope()['Capacitor']
  attachLocalNotifications(null)
}

const signedIn = async (): Promise<void> => {
  await loginAndBootstrap('u1')
  const list = await addList('登出清理')
  const task = await addTask({ list_id: list.id, title: '登出前那条', due_at: clockNow() })
  await addReminder(task.id, { kind: 'at', remind_at: clockNow() + HOUR })
  // 让"登出之前这台设备上确实留着东西"成为现场而不是假设：一份快照写出去、一枚闹钟排上。
  const wrote = await writeWidgetSnapshot(reminderInput())
  expect(wrote.ran, '夹具不成立：登出之前那份快照根本没写出去').toBe(true)
  const planned = await syncScheduledAlarms(reminderInput())
  expect(planned.scheduled, '夹具不成立：登出之前那枚闹钟根本没排上').toHaveLength(1)
  fs.calls.length = 0
  ln.calls.length = 0
}

const logoutWith = async (fn: () => Promise<void>): Promise<{ ok: boolean; message: string }> => {
  const out = stubFetch(async () => jsonResponse(200, { ok: true }))
  try {
    await fn()
    return { ok: true, message: '' }
  } catch (e: unknown) {
    return { ok: false, message: e instanceof Error ? e.message : '未知原因' }
  } finally {
    out.restore()
  }
}

beforeEach(async () => {
  fs = makeStubs().fs
  ln = makeStubs().ln
  install()
  await signedIn()
})

afterEach(() => uninstall())

describe('登出与注销收尾：那份快照与端上那些闹钟一起清（R-P3-Y-3）', () => {
  it('原生登出把那份快照删掉、把排好的闹钟全取消：B 登录之后不许看见 A 的今天', async () => {
    expect(ln.pending, '夹具不成立：登出之前系统里压着 0 条').toHaveLength(1)

    const done = await logoutWith(signOut)
    expect(done.message, `登出被清理那两步挡住了：${done.message}`).toBe('')

    expect(fs.calls, '登出没有删那份快照 —— 小组件会一直替 A 显示他的今天').toContain('deleteFile')
    expect(must(fs.deletes[0], '一次 deleteFile 都没敲').path, '删的不是小组件读的那枚文件名').toBe(WIDGET_SNAPSHOT_FILE)
    expect(must(fs.deletes[0], '没有 deleteFile').directory, '删的目录与写的那一侧不同源（不是 DATA）').toBe('DATA')
    expect(ln.calls, '登出没有取消端上排好的闹钟 —— 到点还会弹 A 的旧提醒（25c 交回的那一条）').toContain('cancelAll')
    expect(ln.pending, 'cancelAll 敲过之后系统里还压着待发通知').toEqual([])
    expect(await pendingAlarmCount(), '读回来的 pending 集合不是空的').toBe(0)
    expect(session.state, '登出没落到 anon').toBe('anon')
  })

  it('浏览器里登出：一次文件操作、一次插件调用都不发生（阳性对照在同一条里再登一次）', async () => {
    uninstall()
    const done = await logoutWith(signOut)
    expect(done.message, `浏览器里登出被这两步挡住了：${done.message}`).toBe('')
    expect(fs.calls, `非原生却敲了文件那座桥：${fs.calls.join(', ')}`).toEqual([])
    expect(ln.calls, `非原生却敲了闹钟那座桥：${ln.calls.join(', ')}`).toEqual([])

    // 阳性对照：把桥装回去，同一段代码真做这两件事 —— 上面那两句"没发生"不是永远什么都不发生。
    install()
    const again = await logoutWith(signOut)
    expect(again.message, `阳性对照那次登出抛了：${again.message}`).toBe('')
    expect(fs.calls, '阳性对照没删那份快照').toContain('deleteFile')
    expect(ln.calls, '阳性对照没取消那些闹钟').toContain('cancelAll')
  })

  it('删那份快照失败不挡登出，也不把取消闹钟那一步一起带停（各自一个 try）', async () => {
    fs.failNextDelete = true
    const errored = vi.spyOn(console, 'error').mockImplementation(() => {})

    const done = await logoutWith(signOut)
    expect(done.ok, `删快照失败被冒成了登出失败：${done.message}`).toBe(true)
    expect(session.state, '删快照失败把身份留住了（那是一句警告不是一次回滚）').toBe('anon')
    expect(ln.calls, '删快照那一步失败把取消闹钟也带停了（两件并进了一个 try）').toContain('cancelAll')
    const lines = errored.mock.calls.map((c) => String(c[0]))
    expect(lines.some((m) => /快照/.test(m)), `删快照失败没留下一句点名快照的中文：${lines.join(' / ')}`).toBe(true)
    expect(lines.some((m) => /本地数据库|清空本地/.test(m)), `删快照失败被报成了清库失败（那句会把人去查 IndexedDB）：${lines.join(' / ')}`)
      .toBe(false)
    errored.mockRestore()
  })

  it('cancelAll 失败同样不挡登出，快照那一步照样做了；那句中文点名的是闹钟', async () => {
    ln.failCancelAll = true
    const errored = vi.spyOn(console, 'error').mockImplementation(() => {})

    const done = await logoutWith(signOut)
    expect(done.ok, `取消闹钟失败被冒成了登出失败：${done.message}`).toBe(true)
    expect(session.state).toBe('anon')
    expect(fs.calls, '闹钟那一步失败把删快照也带停了（两件并进了一个 try）').toContain('deleteFile')
    const lines = errored.mock.calls.map((c) => String(c[0]))
    expect(lines.some((m) => /闹钟/.test(m)), `取消闹钟失败没留下一句点名闹钟的中文：${lines.join(' / ')}`).toBe(true)
    expect(lines.some((m) => /快照/.test(m)), '闹钟坏了被报成快照坏了（那会把人带去查文件而不是查通知）').toBe(false)
    errored.mockRestore()
  })

  it('注销账号那条收尾（clearLocalAfterDeletion）同样清这两件 —— 落点两处，缺一处就是留一半', async () => {
    const pushed: string[] = []
    const done = await logoutWith(async () => { await leaveAfterDeletion((to) => pushed.push(String(to))) })
    expect(done.message, `注销收尾被这两步挡住了：${done.message}`).toBe('')
    expect(pushed, '注销收尾没把用户带回登录屏').toEqual(['/login'])
    expect(fs.calls, '注销账号那条路没删那份快照（另一条路删了：两个门两种结果）').toContain('deleteFile')
    expect(must(fs.deletes[0], '一次 deleteFile 都没敲').path).toBe(WIDGET_SNAPSHOT_FILE)
    expect(ln.calls, '注销账号那条路没取消那些闹钟').toContain('cancelAll')
    expect(session.state, '注销收尾没落到 anon').toBe('anon')
  })
})
