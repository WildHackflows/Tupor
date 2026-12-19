import { beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { DOMWrapper, VueWrapper } from '@vue/test-utils'
import {
  MAX_REMINDERS_PER_TASK, relativeOffsetOfReminderId, reminderAbsoluteId, wallPartsInTz, type Reminder, type Task,
} from '@tupor/core'
import TaskEditor from '../src/components/TaskEditor.vue'
import TaskRow from '../src/components/TaskRow.vue'
import { addList, addReminder, addTask, patchTask, reload, removeReminder, state } from '../src/stores/data.js'
import { ensureAdapter } from '../src/lib/db.js'
import { utcToWall } from '../src/lib/due.js'
import { clockNow, loginAndBootstrap, must, mustFind, tickClock } from './helpers/identity.js'

/**
 * Task 1b-B · 提醒的作者面界面（spec §6.3）。
 *
 * 五条贯穿本文件的纪律，每条点着一个受害者：
 * ① 组件**不算时刻**：相对型只把"提前几分钟"这个整数交给装配层，绝对型只把 `datetime-local` 的墙钟串
 *    交给 `lib/due.ts`。任何在组件里出现的 `new Date().setHours()` 都会在这一格红。
 * ② `email` 那一格必须是"点不动 + 说清为什么"：留一个勾了什么都不会发生的复选框就是骗人。
 * ③ `push` 那一格必须写明"手机 apk 上的这条由本机闹钟负责"：不写就有用户以为勾了 push 手机会自己响。
 * ④ 徽章只在"有未响提醒"时出现，且判据来自装配层那一份计数（`TaskRow` 自己不数行）。
 * ⑤ 裁-1 的那句中文（"这条永远不会响"）必须显示在提醒区**顶部**并留在屏上 ——
 *    不显示的话，用户看到的就只是"提醒自己没了"（修3-1 点名的那一格）。
 */

const TZ = 'Asia/Shanghai'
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
  state.tz = TZ
  LIST = (await addList('清单')).id
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const task = async (over: Partial<Task> = {}): Promise<Task> =>
  addTask({ title: '原始', list_id: LIST, ...over })

const edit = (t: Task | null): VueWrapper => mount(TaskEditor, { props: { task: t } })

const sec = (w: VueWrapper): DOMWrapper<Element> => mustWrap(w.find('[data-test="reminders"]'), '到时提醒那一区')

/** 绕过作者面往库里塞一条「时刻已经过去」的绝对提醒（裁-1 之后建不出来，但存量库里有）。 */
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

const mustWrap = <T,>(v: T, what: string): T => {
  if (v === null || v === undefined) throw new Error(`${what} 不存在`)
  return v
}

const rowOf = (w: VueWrapper, id: string): DOMWrapper<Element> =>
  mustWrap(w.find(`[data-reminder="${id}"]`), `提醒那一行（${id}）`)

const notice = (w: VueWrapper): string => w.find('[data-test="reminder-issues"]').text()

const channelInput = (w: VueWrapper, root: DOMWrapper<Element> | VueWrapper, channel: string): DOMWrapper<HTMLInputElement> =>
  root.find<HTMLInputElement>(`[data-channel="${channel}"] input`)

/** 把 `datetime-local` 那一格按账号时区填成"当地 `hh:mm` 的今天/明天"。 */
const wallFor = (ms: number): string => utcToWall(ms, TZ)

describe('编辑器：到时提醒那一区', () => {
  it('一条提醒都没有时空态是那句中文，而不是空白一块', async () => {
    const t = await task({ due_at: clockNow() + DAY })
    const w = edit(t)
    await settle()

    expect(sec(w).text(), '空态不许留白，也不许写英文').toContain('还没有提醒')
    expect(w.find('[data-reminder]').exists(), '没有行就不许长出幽灵行').toBe(false)
  })

  it('加一条绝对时刻：落的是 reminders 表那一行，通道是 local，界面上跟着出现一行', async () => {
    const t = await task({ due_at: clockNow() + DAY })
    const w = edit(t)
    await settle()
    const at = clockNow() + 2 * DAY
    await w.find<HTMLInputElement>('[data-field="reminder-at"]').setValue(wallFor(at))
    await w.find('[data-action="add-reminder"]').trigger('click')
    await settle()

    const rows = state.reminders.filter((r) => r.task_id === t.id && r.deleted_at === null)
    expect(rows.map((r) => r.channel), '通道必须是 local：默认给一个什么都不会发生的通道就是骗人').toEqual(['local'])
    expect(must(rows[0], '新那一条').remind_at, '墙上时刻按账号时区换算，不是浏览器时区').toBe(at)
    expect(rowOf(w, must(rows[0], '新那一条').id).exists(), '界面没跟上库里那一行').toBe(true)
  })

  it('相对档把"提前几分钟"交出去，展成绝对时刻的是 core 而不是组件', async () => {
    const t = await task({ due_at: clockNow() + DAY })
    const w = edit(t)
    await settle()

    await w.find<HTMLInputElement>('[data-field="reminder-offset"]').setValue('30')
    await w.find('[data-action="add-reminder"]').trigger('click')
    await settle()

    const row = must(state.reminders.find((r) => r.task_id === t.id), '那条相对提醒')
    expect(row.remind_at, '组件里不许自己算 due_at - 30 分钟以外的第二种形状').toBe(must(t.due_at, 'due_at') - 30 * 60_000)
    expect(rowOf(w, row.id).text(), '界面上要看得见它是"提前 30 分钟"而不是一串裸时刻').toContain('提前 30 分钟')
  })

  it('任务没有截止日时相对档按不住，并写明为什么', async () => {
    const t = await task({ due_at: null })
    const w = edit(t)
    await settle()
    const offset = w.find<HTMLInputElement>('[data-field="reminder-offset"]')

    expect(offset.element.disabled, '没有截止日就没有"提前几分钟"的落点').toBe(true)
    expect(sec(w).text()).toContain('相对提醒需要先设截止日')
  })

  it('email 那一格置灰、带那句中文，点它之后落库的仍然是 local', async () => {
    const t = await task({ due_at: clockNow() + DAY })
    const w = edit(t)
    await settle()
    const email = channelInput(w, w, 'email')

    expect(email.element.disabled, '留一个勾了什么都不会发生的复选框就是骗人').toBe(true)
    expect(sec(w).text()).toContain('邮件提醒暂未开通（依赖服务器 SMTP 配置）')

    await email.trigger('click')
    await w.find<HTMLInputElement>('[data-field="reminder-at"]').setValue(wallFor(clockNow() + DAY))
    await w.find('[data-action="add-reminder"]').trigger('click')
    await settle()

    const rows = state.reminders.filter((r) => r.task_id === t.id)
    expect(rows.filter((r) => r.channel === 'email'), '界面上点不动 = 写不进 email 通道').toEqual([])
    expect(must(must(rows[0], '那一行').channel, '点了 email 之后落下去的通道'), '摘掉 disabled 这一格就该红：用户以为选了邮件，库里却是别的')
      .toBe('local')
  })

  it('push 那一格写明手机 apk 上响的原因是本机闹钟', async () => {
    const t = await task({ due_at: clockNow() + DAY })
    const w = edit(t)
    await settle()

    expect(sec(w).text(), 'spec §6.3 / §7.4：不许让人以为手机在等推送').toContain('手机 apk 上的这条由本机闹钟负责')
    expect(channelInput(w, w, 'push').element.disabled, 'push 是真能投递的通道，不许置灰').toBe(false)
  })

  it('改时刻：界面上那一行跟着换，旧行留在库里但退出列表', async () => {
    const t = await task({ due_at: clockNow() + DAY })
    const w = edit(t)
    await settle()
    await w.find<HTMLInputElement>('[data-field="reminder-at"]').setValue(wallFor(clockNow() + 2 * DAY))
    await w.find('[data-action="add-reminder"]').trigger('click')
    await settle()
    const first = mustFind(state.reminders, must(state.reminders[0], '第一条').id, 'reminders')

    await rowOf(w, first.id).find<HTMLInputElement>('[data-field="reminder-time"]').setValue(wallFor(clockNow() + 4 * DAY))
    await settle()

    const live = state.reminders.filter((r) => r.task_id === t.id && r.deleted_at === null)
    expect(live).toHaveLength(1)
    expect(must(live[0], '活着的这一条').remind_at).toBe(clockNow() + 4 * DAY)
    expect(mustFind(state.reminders, first.id, '旧那一行').deleted_at, '改时刻是换行，旧行走墓碑').not.toBeNull()
  })

  it('改成"恰好差整数分钟"的绝对时刻之后，那一行不许再自称「提前几分钟」（core 候选①的界面版）', async () => {
    const t = await task({ due_at: clockNow() + DAY })
    const rel = await addReminder(t.id, { kind: 'before', minutes: 10 })
    const w = edit(t)
    await settle()

    // 目标时刻与截止日**正好差 30 分钟**：用 `due_at - remind_at` 猜"这行是不是相对型"的写法在这里说假话，
    // 而那一格在 `packages/core/test/reminder.test.ts` 早已钉过（`reminder.ts` 文件头候选①），
    // 界面这一侧过去没有对应的守卫 —— 补的就是这一格。
    await rowOf(w, rel.id).find<HTMLInputElement>('[data-field="reminder-time"]')
      .setValue(wallFor(must(t.due_at, 'due_at') - 30 * 60_000))
    await settle()

    const live = state.reminders.filter((r) => r.task_id === t.id && r.deleted_at === null)
    expect(live).toHaveLength(1)
    const moved = must(live[0], '换行之后的那一条')
    expect(moved.remind_at, '落点确实是"截止日前 30 分钟"那一发').toBe(must(t.due_at, 'due_at') - 30 * 60_000)
    expect(relativeOffsetOfReminderId(t.id, moved.id), '它的行 id 已经换到绝对型那一族').toBeNull()
    expect(rowOf(w, moved.id).find('[data-test="reminder-relative"]').exists(), '界面上不许再自称「提前几分钟」')
      .toBe(false)
  })

  it('删除那一钮走墓碑，界面上那一行随之消失', async () => {
    const t = await task({ due_at: clockNow() + DAY })
    const w = edit(t)
    await settle()
    await w.find<HTMLInputElement>('[data-field="reminder-at"]').setValue(wallFor(clockNow() + 2 * DAY))
    await w.find('[data-action="add-reminder"]').trigger('click')
    await settle()
    const id = must(state.reminders[0], '那条提醒').id

    await rowOf(w, id).find('[data-action="remove-reminder"]').trigger('click')
    await settle()

    expect(w.find(`[data-reminder="${id}"]`).exists()).toBe(false)
    expect(mustFind(state.reminders, id, '那一行').deleted_at).not.toBeNull()
  })

  it(`满 ${MAX_REMINDERS_PER_TASK} 条时加不动，且给的是那句中文而不是让 core 抛`, async () => {
    const t = await task({ due_at: clockNow() + 60 * DAY })
    for (let i = 1; i <= MAX_REMINDERS_PER_TASK; i += 1) {
      await addReminder(t.id, { kind: 'at', remind_at: clockNow() + i * DAY })
    }
    const w = edit(t)
    await settle()

    expect(w.find<HTMLButtonElement>('[data-action="add-reminder"]').element.disabled, '到顶了就得按不住').toBe(true)
    expect(sec(w).text()).toContain(`一条任务最多 ${MAX_REMINDERS_PER_TASK} 条提醒`)
  })

  it('库里躺着「过去时刻」时，提醒区顶部先把那句中文摆出来（修3-1 不许静默）', async () => {
    const t = await task({ due_at: clockNow() + DAY })
    await putStaleReminder(t.id)
    const w = edit(t)
    await settle()

    expect(notice(w), '打开抽屉就该看见「这条永远不会响」，而不是等它没了才猜').toMatch(/已经过了/)
    expect(w.find('[data-test="reminder-issues"]').attributes('role'), '留在屏上，不是一闪而过的 toast').toBe('alert')
  })

  it('改截止日把相对提醒搬进过去：撤下的那句中文留在提醒区顶部', async () => {
    const t = await task({ due_at: clockNow() + DAY })
    const rel = await addReminder(t.id, { kind: 'before', minutes: 10 })
    const w = edit(t)
    await settle()

    tickClock()
    await patchTask(t.id, { due_at: clockNow() - DAY })
    await settle()

    expect(state.reminders.find((r) => r.id === rel.id)?.deleted_at, '那条被撤下了').not.toBeNull()
    // 开着的那一份**不许替下一份把话讲完**：取件队列是一次性读者（`stores/data.ts` 的 `takeReminderNotices`），
    // 这一格把它钉成契约 —— 少这一句，"改完截止日当场看见原因"和"重开抽屉才看见"两种实现都会绿，
    // 而后一种把前一种的队列取空之后，下一份抽屉就只剩一片静默（正是本用例要消灭的那个静默）。
    expect(w.find('[data-test="reminder-issues"]').exists(), '抽屉开着时不取件：那句中文要留给下一眼').toBe(false)
    const w2 = edit(t)
    await settle()
    expect(notice(w2), '下一眼看见抽屉时要说清为什么少了一条').toContain('已经过了')
  })
})

describe('徽章：只在有未响提醒时出现（TaskRow）', () => {
  const row = (t: Task): VueWrapper => mount(TaskRow, { props: { task: t } })

  it('建一条提醒 → 铃 ×1 出现；删掉 → 消失', async () => {
    const t = await task({ due_at: clockNow() + DAY })
    let w = row(t)
    expect(w.find('[data-test="reminder-badge"]').exists(), '没有提醒就不许响铃').toBe(false)

    const r = await addReminder(t.id, { kind: 'at', remind_at: clockNow() + HOUR })
    await settle()
    w = row(t)
    expect(w.find('[data-test="reminder-badge"]').text()).toContain('铃 ×1')

    await removeReminder(r.id)
    await settle()
    expect(row(t).find('[data-test="reminder-badge"]').exists(), '删掉之后徽章必须跟着没').toBe(false)
  })

  it('两条未响是 ×2，勾掉任务之后整枚徽章消失（判据在 core，不在组件里）', async () => {
    const t = await task({ due_at: clockNow() + DAY })
    await addReminder(t.id, { kind: 'at', remind_at: clockNow() + HOUR })
    await addReminder(t.id, { kind: 'before', minutes: 15 })
    await settle()

    expect(row(t).find('[data-test="reminder-badge"]').text()).toContain('铃 ×2')

    tickClock()
    await patchTask(t.id, { done_at: clockNow() })
    await settle()
    expect(row(t).find('[data-test="reminder-badge"]').exists(), '已完成的任务不排提醒').toBe(false)
  })

  it('徽章与 repeat-badge 是两格独立的东西：只有重复没有提醒时不许长出铃', async () => {
    const t = await task({ due_at: clockNow() + DAY, repeat_rule: 'every:1:d', repeat_from: clockNow() + DAY })
    await settle()
    const w = row(t)

    expect(w.find('[data-test="repeat-badge"]').exists()).toBe(true)
    expect(w.find('[data-test="reminder-badge"]').exists(), '把 ↻ 认成提醒就是第二种假状态').toBe(false)
  })

  it('墙上时刻那一格按账号时区显示在输入框里（不是浏览器时区）', async () => {
    const at = wallPartsInTz(clockNow() + DAY, TZ)
    const t = await task({ due_at: clockNow() + DAY })
    const made = await addReminder(t.id, { kind: 'at', remind_at: must(t.due_at, 'due_at') })
    const w = edit(t)
    await settle()

    expect(rowOf(w, made.id).find<HTMLInputElement>('[data-field="reminder-time"]').element.value)
      .toBe(`${String(at.y).padStart(4, '0')}-${String(at.mo).padStart(2, '0')}-${String(at.d).padStart(2, '0')}T${String(at.hh).padStart(2, '0')}:${String(at.mi).padStart(2, '0')}`)
  })
})

