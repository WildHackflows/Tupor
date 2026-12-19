import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_REMINDERS_PER_TASK, NOTIFIED_KEY_KEEP_MS, SYNCED_TABLES, initialStatus, reminderAbsoluteId,
  reminderRelativeId, uuidv7,
  type NotifiedKeyRow, type Reminder, type Task,
} from '@tupor/core'
import { currentAdapter, dropLocalDb, ensureAdapter } from '../src/lib/db.js'
import {
  addList, addReminder, addTask, patchReminder, patchTask, previewTaskReminders, pruneNotifiedKeys,
  remindersOfTask, reload, reloadCounter, removeReminder, scheduledReminders, setTaskReminders,
  state, takeReminderNotices, unreadReminderCount,
} from '../src/stores/data.js'
import { noteCompacted, onStatus } from '../src/stores/sync.js'
import { session } from '../src/stores/session.js'
import { clockNow, loginAndBootstrap, must, mustFind, tickClock } from './helpers/identity.js'

/**
 * Task 1b-A · 提醒接进装配层（spec §6.0 订正的那条旧判断：表、列白名单、校验、同步全在，
 * **没有任何一处界面写得进 `reminders`**）。
 *
 * 五条贯穿本文件的纪律，每条都点着一个受害者：
 * ① 装载的门是 `StateTable` 那个联合（修2-1）：少了那一格，界面读到的是空数组而**库里真有行** ——
 *    现场是"提醒建了，界面上看不见，别的设备却收到了"。
 * ② 写入只有 `commit()` 那一条路（修2-2）：展成绝对时刻、派生行 id、判"过去"、判上限全部由 core 的
 *    `planReminders` 说了算，装配层只负责落库与就地合并。所以下面的用例断的都是"调 core 之后的结果"。
 * ③ 相对型改期必须重算，而"永不发生的提醒"必须**带着那句中文原因**消失（修3-1）。
 * ④ `notified_keys` 是本地表：不进 `state` 的视图读面、不进待推送负载，装配层只在轮末清理它。
 * ⑤ 时刻夹具一律来自 `clockNow()`（测试时钟是 2030 基准，比任何墙上时钟都晚），
 *    于是"将来的提醒"在用例里是真将来，不需要运气。
 */

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SERVER_ROOT = path.resolve(WEB_ROOT, '..', 'server')
const readSource = (root: string, rel: string): string => readFileSync(path.join(root, rel), 'utf8')

const HOUR = 3_600_000
const DAY = 86_400_000

let LIST = ''

beforeEach(async () => {
  await loginAndBootstrap('u1')
  state.tasks = []
  state.lists = []
  state.tags = []
  state.taskTags = []
  state.reminders = []
  LIST = (await addList('清单')).id
})

/** 活着的提醒行（墓碑不算）：墓碑本身另有专门的用例。 */
const live = (taskId: string): Reminder[] => state.reminders.filter((r) => r.task_id === taskId && r.deleted_at === null)

const taskWithDue = async (title = '带截止日的任务', dueOffset = DAY): Promise<Task> =>
  addTask({ title, list_id: LIST, due_at: clockNow() + dueOffset })

/** 从库里读那一行（`state` 只是视图，库里那一格才是落库证据）。 */
const stored = async (id: string): Promise<Reminder | undefined> => {
  const a = await ensureAdapter('u1')
  return a.get<Reminder>('reminders', id)
}

const dirtyTables = async (): Promise<string[]> => {
  const a = await ensureAdapter('u1')
  return [...new Set((await a.listDirty()).map((d) => d.table))].sort()
}

/**
 * 只看 `reminders` 那张表的脏行：`beforeEach` 建的清单与 `addTask` 建的任务本来就在队列里，
 * 把它们算进来就是"用例红在别人的账上"。
 */
const dirtyReminderIds = async (): Promise<string[]> => {
  const a = await ensureAdapter('u1')
  return (await a.listDirty()).filter((d) => d.table === 'reminders').map((d) => d.row.id).sort()
}

/** 一轮同步结束 = `syncing` 由真变假那一次**跳变**（与 data.test.ts 同一个驱动）。 */
const endRound = (): void => {
  onStatus({ ...initialStatus(), syncing: true })
  onStatus({ ...initialStatus(), syncing: false })
}

const putNotifiedKeys = async (...rows: NotifiedKeyRow[]): Promise<void> => {
  const a = must(currentAdapter(), '当前适配器')
  await a.tx((t) => Promise.all(rows.map((r) => t.put('notified_keys', r))).then(() => undefined))
}

const readNotifiedKeys = async (): Promise<NotifiedKeyRow[]> => {
  const a = must(currentAdapter(), '当前适配器')
  const rows = await a.tx((t) => t.all<NotifiedKeyRow>('notified_keys'))
  return rows.sort((x, y) => (x.key < y.key ? -1 : 1))
}

/**
 * 绕过作者面，直接往库里塞一条「时刻已经过去」的绝对提醒（裁-1 之后这种行已经建不出来了，
 * 但**存量库里有**：上一版判据放过它，改期联动要撤它 —— 那才是修3-1 说的现场）。
 */
const putStaleReminder = async (taskId: string): Promise<string> => {
  const a = await ensureAdapter('u1')
  const at = clockNow() - 5 * HOUR
  const id = reminderAbsoluteId(taskId, at)
  await a.put<Reminder>('reminders', {
    id, user_id: 'u1', rev: 0, client_updated_at: at, updated_at: at, deleted_at: null,
    task_id: taskId, remind_at: at, delivered_at: null, channel: 'local',
  })
  await reload()
  return id
}

/**
 * 把一条提醒标成"这台设备已经响过"。走存储层而不是 `patchReminder`：`delivered_at` 的写者
 * 是端上的闹钟与服务器的投递台账（spec §7.3），本批的作者面不许碰它 —— 这个形状本身就是判据。
 */
const markDelivered = async (id: string): Promise<void> => {
  const a = await ensureAdapter('u1')
  const row = must(await a.get<Reminder>('reminders', id), 'reminders 里那一行')
  await a.put<Reminder>('reminders', { ...row, delivered_at: clockNow() })
  await reload()
}

const untilTrue = async (pred: () => boolean, what: string, ms = 5000): Promise<void> => {
  const started = Date.now()
  for (;;) {
    if (pred()) return
    if (Date.now() - started > ms) throw new Error(`等待超时：${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const untilReminderCount = async (want: number): Promise<void> => {
  const started = Date.now()
  for (;;) {
    if (state.reminders.length === want) return
    if (Date.now() - started > 5000) throw new Error(`等重读超时：想要 ${String(want)} 行，实际 ${String(state.reminders.length)} 行`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('装载：`state` 装得下 reminders（修2-1 那扇门）', () => {
  it('库里躺着一条提醒时，reload() 之后 state.reminders 读得到它', async () => {
    const task = await taskWithDue()
    const a = await ensureAdapter('u1')
    const at = clockNow() + HOUR
    await a.put<Reminder>('reminders', {
      id: reminderAbsoluteId(task.id, at), user_id: 'u1', rev: 0,
      client_updated_at: at, updated_at: at, deleted_at: null,
      task_id: task.id, remind_at: at, delivered_at: null, channel: 'local',
    })
    state.reminders = []

    await reload()

    expect(state.reminders.map((r) => r.task_id), '装载的门没开：allOf(a, \'reminders\') 那一句走不到').toEqual([task.id])
  })

  it('state 的表桶与 SYNCED_TABLES 一一对应，notified_keys 永远不在视图读面里', () => {
    const buckets = Object.keys(state).filter((k) => k !== 'now' && k !== 'tz').sort()
    expect(buckets, '少一张表就是"本地装了但某条护栏以为没装"的假状态')
      .toEqual(['calendarEvents', 'lists', 'reminders', 'tags', 'taskTags', 'tasks'])
    expect(buckets.length, '六张同步表一个桶都不许少').toBe(SYNCED_TABLES.length)
    expect(SYNCED_TABLES.length, '同步表是六张，不是五张（数出来的，不是抄来的）').toBe(6)
    expect(Object.keys(state), '本地去重表不许出现在 state 上').not.toContain('notifiedKeys')
  })
})

describe('三件写操作：新增 / 改 / 删除（唯一写路径 commit）', () => {
  it('绝对时刻新建：行落库、id 是 core 派生的那一个、通道默认 local、进待推送队列', async () => {
    const task = await taskWithDue()
    const at = clockNow() + 3 * HOUR

    const row = await addReminder(task.id, { kind: 'at', remind_at: at })

    expect(row.id, '行 id 必须由 reminderAbsoluteId 派生，装配层不许自己 uuidv7 一个').toBe(reminderAbsoluteId(task.id, at))
    expect(row.channel).toBe('local')
    expect(row.remind_at).toBe(at)
    expect((await stored(row.id))?.remind_at, 'state 里有而库里没有 = 就地合并糊了用户的眼').toBe(at)
    expect(await dirtyReminderIds()).toEqual([row.id])
  })

  it('相对型在写入点就展成绝对时刻（装配层与组件都不许留"差多少分钟"的算式）', async () => {
    const task = await taskWithDue('相对提醒', 2 * DAY)

    const row = await addReminder(task.id, { kind: 'before', minutes: 20 })

    expect(row.remind_at).toBe(must(task.due_at, 'due_at') - 20 * 60_000)
    expect(row.id, '相对型的 id 走 reminderRelativeId：改期重算要靠它认出来').toBe(reminderRelativeId(task.id, 20))
  })

  it('没有截止日的任务建相对提醒：中文那句抛出来，且一条记录都不留', async () => {
    const task = await addTask({ title: '没有到期时间', list_id: LIST })

    await expect(addReminder(task.id, { kind: 'before', minutes: 5 })).rejects.toThrow(/截止日/)
    expect(live(task.id), '抛错之后不许留半条记录').toEqual([])
    expect(await dirtyReminderIds(), '没落库就不该有脏行').toEqual([])
  })

  it(`第 ${MAX_REMINDERS_PER_TASK + 1} 条被拒：中文点名上限，一条都没写`, async () => {
    const task = await taskWithDue('挤满提醒', 30 * DAY)
    for (let i = 1; i <= MAX_REMINDERS_PER_TASK; i += 1) {
      await addReminder(task.id, { kind: 'at', remind_at: clockNow() + i * DAY })
    }
    expect(live(task.id)).toHaveLength(MAX_REMINDERS_PER_TASK)

    await expect(addReminder(task.id, { kind: 'at', remind_at: clockNow() + 90 * DAY }))
      .rejects.toThrow(new RegExp(`最多 ${String(MAX_REMINDERS_PER_TASK)} 条提醒`))
    expect(live(task.id), '整批口径：拒写就是字节都不写').toHaveLength(MAX_REMINDERS_PER_TASK)
  })

  it('过去的绝对时刻一律判红（裁-1 在装配层同样咬得住）', async () => {
    const task = await taskWithDue()

    await expect(addReminder(task.id, { kind: 'at', remind_at: clockNow() })).rejects.toThrow(/已经过了/)
    await expect(addReminder(task.id, { kind: 'at', remind_at: clockNow() - 1 })).rejects.toThrow(/已经过了/)
    expect(live(task.id)).toEqual([])
  })

  it('改通道：同一行、id 一字不动，只有 channel 变了', async () => {
    const task = await taskWithDue()
    const row = await addReminder(task.id, { kind: 'before', minutes: 30 })

    await patchReminder(row.id, { channel: 'push' })

    const after = mustFind(state.reminders, row.id, 'reminders')
    expect(after.channel).toBe('push')
    expect(after.remind_at, '改通道不许顺手把时刻也搬了').toBe(row.remind_at)
    expect(live(task.id)).toHaveLength(1)
  })

  it('改时刻：旧行走墓碑、新行用它的时刻派生 id，通道沿用而不是被打回 local', async () => {
    const task = await taskWithDue()
    const row = await addReminder(task.id, { kind: 'before', minutes: 30 })
    await patchReminder(row.id, { channel: 'push' })
    const nextAt = clockNow() + 5 * HOUR

    await patchReminder(row.id, { remind_at: nextAt })

    expect(mustFind(state.reminders, row.id, '旧那一行').deleted_at, '同步表的删除是墓碑，不是硬删').not.toBeNull()
    const next = mustFind(state.reminders, reminderAbsoluteId(task.id, nextAt), '新时刻那一行')
    expect(next.remind_at).toBe(nextAt)
    expect(next.channel, '用户勾过 push 就不能被一次改时刻抹回 local').toBe('push')
  })

  it('删除走墓碑并且留在待推送队列里（别的设备要收到这一次删除）', async () => {
    const task = await taskWithDue()
    const row = await addReminder(task.id, { kind: 'at', remind_at: clockNow() + HOUR })

    await removeReminder(row.id)

    expect(mustFind(state.reminders, row.id, 'reminders').deleted_at).not.toBeNull()
    expect(live(task.id)).toEqual([])
    expect(await dirtyReminderIds(), '墓碑必须还在队列里，否则另一台设备永远留着那条提醒').toEqual([row.id])
  })

  it('不存在的提醒 id 大声失败，而不是静默什么都不做', async () => {
    await expect(patchReminder(uuidv7(), { channel: 'push' })).rejects.toThrow(/不存在/)
    await expect(removeReminder(uuidv7())).rejects.toThrow(/不存在/)
  })

  it('回收站里的任务加提醒：中文那句来自 core，装配层不另造一套说法', async () => {
    const task = await taskWithDue('要进回收站的')
    await patchTask(task.id, { deleted_at: clockNow() })

    await expect(addReminder(task.id, { kind: 'at', remind_at: clockNow() + HOUR })).rejects.toThrow(/回收站/)
  })
})

describe('改期联动与「永不发生的提醒」（修3-1 的用户可见后果）', () => {
  it('改 due_at：相对型跟着重算且身份不变，绝对型一字不动', async () => {
    const task = await taskWithDue()
    const rel = await addReminder(task.id, { kind: 'before', minutes: 10 })
    const absAt = clockNow() + 10 * DAY
    const abs = await addReminder(task.id, { kind: 'at', remind_at: absAt })
    const oldDue = must(task.due_at, 'due_at')

    tickClock()
    await patchTask(task.id, { due_at: oldDue + 3 * DAY })

    expect(mustFind(state.reminders, rel.id, '相对行').remind_at, '相对型必须跟着截止日搬（判据在 id 上）')
      .toBe(oldDue + 3 * DAY - 10 * 60_000)
    expect(mustFind(state.reminders, rel.id, '相对行').id, '重算是原地改那一行，不是删一条建一条').toBe(rel.id)
    expect(mustFind(state.reminders, abs.id, '绝对行').remind_at, '绝对型不跟着 due_at 走').toBe(absAt)
  })

  it('把截止日改到过去：相对提醒被撤下，那句中文原因留给编辑器取走（不许静默消失）', async () => {
    const task = await taskWithDue('改到过去的任务')
    const rel = await addReminder(task.id, { kind: 'before', minutes: 10 })
    expect(unreadReminderCount(task.id)).toBe(1)

    tickClock()
    await patchTask(task.id, { due_at: clockNow() - DAY })

    expect(live(task.id), '永远不会响的那条要当场撤下（裁-1）').toEqual([])
    expect((await stored(rel.id))?.deleted_at, '撤下的形状是墓碑').not.toBeNull()
    expect(takeReminderNotices(task.id).join('；'), '用户看得见的那句话就是 core 给的中文原因').toMatch(/截止日已经过了/)
    expect(takeReminderNotices(task.id), '取走即归位：同一条原因不许复读第二遍').toEqual([])
  })

  it('库里已经躺着的「过去时刻」：重放草稿时被撤下，原因进待取走的提示（修3-1）', async () => {
    const task = await taskWithDue()
    const staleAt = await putStaleReminder(task.id)
    expect(live(task.id), '前置：那条过去时刻确实在库里躺着').toHaveLength(1)

    const plan = await setTaskReminders(task.id)

    expect(mustFind(state.reminders, staleAt, '那条过去的提醒').deleted_at, '它被撤下了，而不是继续显示成"在工作"').not.toBeNull()
    expect(plan.removeIds, '撤下的那一条是 core 交回的，不是装配层自己挑的').toContain(staleAt)
    expect(takeReminderNotices(task.id).join('；'), '撤下一条就要说清为什么（否则用户看到的是提醒自己没了）')
      .toMatch(/已经过了/)
  })

  it('预览只算不写：编辑区顶部能在动手之前看见那句中文，库里一个字节都不动', async () => {
    const task = await taskWithDue()
    const staleAt = await putStaleReminder(task.id)
    const snapshot = state.reminders.map((r) => `${r.id}:${r.remind_at}:${r.deleted_at}`).join('|')

    const plan = previewTaskReminders(task.id)
    expect(plan.errors.join('；'), '预览交回的是 core 那句中文').toMatch(/已经过了/)
    expect(plan.removeIds).toContain(staleAt)
    expect(state.reminders.map((r) => `${r.id}:${r.remind_at}:${r.deleted_at}`).join('|'), '预览不许改库').toBe(snapshot)
    expect(mustFind(state.reminders, staleAt, '那一行').deleted_at, '预览之后它还在：写的那一跳才撤它').toBeNull()

    await setTaskReminders(task.id)
    expect(mustFind(state.reminders, staleAt, '那条过去的提醒').deleted_at).not.toBeNull()
  })
})

describe('读侧：某任务的提醒列表与未响计数', () => {
  it('remindersOfTask 只给活行并按 remind_at 升序（编辑器一行一条就照这个顺序画）', async () => {
    const task = await taskWithDue()
    const later = await addReminder(task.id, { kind: 'at', remind_at: clockNow() + 6 * HOUR })
    const sooner = await addReminder(task.id, { kind: 'at', remind_at: clockNow() + 2 * HOUR })
    await removeReminder(sooner.id)

    expect(remindersOfTask(task.id).map((r) => r.id), '墓碑不许出现在列表里').toEqual([later.id])
  })

  it('未响计数：窗口内的活提醒算，响过的、窗口外的、已完成任务的都不算', async () => {
    const task = await taskWithDue()
    const near = await addReminder(task.id, { kind: 'at', remind_at: clockNow() + HOUR })
    expect(unreadReminderCount(task.id)).toBe(1)

    await addReminder(task.id, { kind: 'at', remind_at: clockNow() + 60 * DAY })
    expect(unreadReminderCount(task.id), '排程窗口（core 的 14 天）之外的那条今天排不上队').toBe(1)

    await markDelivered(near.id)
    expect(unreadReminderCount(task.id), '响过的还挂着铃铛，用户会以为还要提醒它').toBe(0)

    const again = await addReminder(task.id, { kind: 'at', remind_at: clockNow() + 2 * HOUR })
    expect(unreadReminderCount(task.id)).toBe(1)
    tickClock()
    await patchTask(task.id, { done_at: clockNow() })
    expect(unreadReminderCount(task.id), '已完成的任务不排提醒（判据在 core 的 upcomingReminders 里）').toBe(0)
    expect(again.remind_at > 0).toBe(true)
  })

  it('scheduledReminders() 是本机唯一的排程读数，读的是 core 而不是这里再算一遍', async () => {
    const task = await taskWithDue()
    const row = await addReminder(task.id, { kind: 'at', remind_at: clockNow() + HOUR })

    const list = scheduledReminders()
    expect(list.map((s) => s.id)).toEqual([row.id])
    expect(must(list[0], '排程的一条').key).toBe(`${task.id}|${String(row.remind_at)}`)
    expect(Number.isInteger(must(list[0], '排程的一条').notification_id)).toBe(true)
  })
})

describe('notified_keys：本地表的两条钉子与轮末清理（修3-2）', () => {
  it('30 天内的键一条都不许删（含恰好 30 天那一条）', async () => {
    const now = clockNow()
    await putNotifiedKeys(
      { key: 'a|1', at: now },
      { key: 'b|2', at: now - NOTIFIED_KEY_KEEP_MS + 1 },
      { key: 'c|3', at: now - NOTIFIED_KEY_KEEP_MS },
    )

    expect(await pruneNotifiedKeys(now)).toBe(0)
    expect((await readNotifiedKeys()).map((r) => r.key).sort()).toEqual(['a|1', 'b|2', 'c|3'])
  })

  it('早于 30 天那一条与 at 不是数字的脏行被删掉；at 在未来的不许删', async () => {
    const now = clockNow()
    await putNotifiedKeys(
      { key: 'gone-old|1', at: now - NOTIFIED_KEY_KEEP_MS - 1 },
      { key: 'gone-dirty|1', at: Number.NaN },
      { key: 'stay-future|1', at: now + DAY },
      { key: 'stay-fresh|1', at: now - DAY },
    )

    expect(await pruneNotifiedKeys(now)).toBe(2)
    expect((await readNotifiedKeys()).map((r) => r.key).sort()).toEqual(['stay-fresh|1', 'stay-future|1'])
  })

  it('清理挂在一轮同步末尾，与视图重读同一轮里发生', async () => {
    const now = clockNow()
    const task = await taskWithDue()
    const a = await ensureAdapter('u1')
    await a.put<Reminder>('reminders', {
      id: reminderAbsoluteId(task.id, now + HOUR), user_id: 'u1', rev: 0,
      client_updated_at: now, updated_at: now, deleted_at: null,
      task_id: task.id, remind_at: now + HOUR, delivered_at: null, channel: 'local',
    })
    await putNotifiedKeys({ key: 'gone|1', at: now - NOTIFIED_KEY_KEEP_MS - 1 }, { key: 'stay|1', at: now })
    state.reminders = []
    const callsBefore = reloadCounter.calls

    // 去重表的清理只在引擎越线（`onCompacted`）的那一轮跑（spec §6.2「快照压缩时顺带删」）；
    // 没越线的轮次这一刀不碰库，由 `data-compaction.test.ts` 那组钉着。
    noteCompacted(now)
    endRound()
    await untilReminderCount(1)

    expect(reloadCounter.calls, '同一轮里先重读视图').toBeGreaterThan(callsBefore)
    expect(state.reminders.map((r) => r.task_id)).toEqual([task.id])
    expect((await readNotifiedKeys()).map((r) => r.key), '同一轮里再清过期键').toEqual(['stay|1'])
  })

  it('清理失败只留痕，不升级成未处理拒绝，也不影响视图重读', async () => {
    const now = clockNow()
    await putNotifiedKeys({ key: 'gone|1', at: now - NOTIFIED_KEY_KEEP_MS - 1 })
    const a = must(currentAdapter(), '当前适配器')
    const originalDelete = a.delete
    a.delete = async (): Promise<void> => { throw new Error('模拟锁超时') }
    const unhandled: unknown[] = []
    const seenRejection = (reason: unknown): void => { unhandled.push(reason) }
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const logged = (want: string): boolean =>
      err.mock.calls.some((c) => `${String(c[0])} ${c[1] instanceof Error ? c[1].message : ''}`.includes(want))
    process.on('unhandledRejection', seenRejection)
    try {
      noteCompacted(now)
      endRound()
      await untilTrue(() => logged('快照压缩'), '清理失败的留痕')
      expect(unhandled, '装配层留痕之后不许再有未处理拒绝').toEqual([])
      expect((await readNotifiedKeys()).map((r) => r.key), '这一轮没删成，下一次越线还会再试').toEqual(['gone|1'])
    } finally {
      a.delete = originalDelete
      process.off('unhandledRejection', seenRejection)
      err.mockRestore()
    }
  })

  it('装配层从头到尾不把 notified_keys 当成待推送（本地表永不上服务器）', async () => {
    await putNotifiedKeys({ key: 'k|1', at: clockNow() })
    const task = await taskWithDue()
    await addReminder(task.id, { kind: 'at', remind_at: clockNow() + HOUR })

    expect(await dirtyTables(), '去重表不许进脏队列').not.toContain('notified_keys')
    const a = await ensureAdapter('u1')
    expect((await a.changesSince(0)).map((c) => c.table), '增量负载里也不许出现本地表').not.toContain('notified_keys')
  })

  it('没身份时清理大声失败，而不是把库开回来', async () => {
    await dropLocalDb('u1')
    session.user = null
    session.state = 'anon'

    await expect(pruneNotifiedKeys()).rejects.toThrow(/本地数据库尚未就绪|请重新登录/)

    await loginAndBootstrap('u1')
  })
})

describe('四处口径的源码级钉子（装配层里不许留着与现实相反的句子）', () => {
  it('装配层与同步层不再声称「state 不装 reminders」（修2-3 的三处假话）', () => {
    const dataSrc = readSource(WEB_ROOT, 'src/stores/data.ts')
    const syncSrc = readSource(WEB_ROOT, 'src/stores/sync.ts')
    expect(dataSrc, '那句「只装视图要读的四张同步表」现在是假话').not.toMatch(/只装视图要读的四张同步表/)
    expect(dataSrc, '那句「本地 state 压根不装这张表」也是假话').not.toMatch(/压根不装这张表/)
    expect(syncSrc, '轮末重读的是五张表，不是四张').not.toMatch(/重读四张表/)
    expect(dataSrc, '轮末顺序要写在装配层里：重读 → 裁剪日志 → 清过期去重键').toMatch(/notified_keys/)
  })

  it('回收站那句"除任务之外"的兜底话点名了每一张非任务表（A-1 + A-2：表数别猜，去数）', () => {
    const trash = readSource(WEB_ROOT, 'src/views/TrashView.vue')
    expect(trash).toMatch(/if \(x\.table === 'reminders'\) return '一条提醒'/)
    const note = /([^<>]*的删除只能等它过期自动清理[^<>]*)/.exec(trash)?.[1] ?? ''
    for (const table of SYNCED_TABLES.filter((t) => t !== 'tasks')) {
      const word = { lists: '清单', tags: '标签', task_tags: '标签关联', reminders: '提醒', calendar_events: '日程' }[table] ?? ''
      // 空串会让 `toContain('')` 恒真 —— 加了一张同步表却忘了给中文名时，这条要当场红在"没有名字"上，
      // 而不是悄悄放过（2026-12-16 加 `calendar_events` 时差点踩到的正是这一格）。
      expect(word, `${table} 没有登记中文名，下面的兜底句检查会退化成恒真`).not.toBe('')
      expect(note, `兜底句漏掉了 ${table}（非任务表有 ${String(SYNCED_TABLES.length - 1)} 张，数出来的）`).toContain(word)
    }
  })

  it('服务器的配额只管三档，reminders 不在其中：8 条上限只能靠装配层自己挡（A-4）', () => {
    const quota = readSource(SERVER_ROOT, 'src/services/quota.ts')
    const connection = readSource(SERVER_ROOT, 'src/db/connection.ts')
    const line = /export const QUOTA = \{([^}]*)\}/.exec(connection)
    const keys = (line?.[1] ?? '').split(',').map((p) => p.split(':')[0]?.trim() ?? '').filter(Boolean).sort()
    expect(keys, '配额档位是数出来的：tasks / lists / tags 三档').toEqual(['lists', 'tags', 'tasks'])
    expect(quota, '配额服务的注释要是改口了，这条用例要逼着人回来看装配层那一跳').toMatch(/`task_tags` \/ `reminders` \/ `calendar_events` 不在其中/)
  })
})
