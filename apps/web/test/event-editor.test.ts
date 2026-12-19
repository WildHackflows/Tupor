import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { type CalendarEvent } from '@tupor/core'
import EventEditor from '../src/components/EventEditor.vue'
import { addEvent, state } from '../src/stores/data.js'
import { dropLocalDb } from '../src/lib/db.js'
import { session } from '../src/stores/session.js'
import { utcToWall } from '../src/lib/due.js'
import { loginAndBootstrap } from './helpers/identity.js'

/**
 * 日程详情抽屉（`EventEditor.vue`，2026-12-16）。
 *
 * 这一组补的是**行为级**判据 —— `calendar-entry.test.ts` 那几格读源码，钉的是"入口在不在"，
 * 对"点下去之后会发生什么"一格都看不见。而这一屏恰好有三类只在行为上才看得见的缺陷：
 *
 * ① **Esc 关不掉**：`TaskEditor` 有关、它没有 —— 两个抽屉长得一模一样，用户会以为应用卡住。
 *    判据必须 `attachTo: document.body` 后往 `document` 上打键：焦点在外面的那条路径才是真的那条。
 * ② **时间换算是第二份实现**：本文件曾经自己写 `Intl` + `longOffset` 解偏移（一趟校正），
 *    与 `lib/due.ts` 的两趟校正不是同一件事。判据是"输入框里的串 == `utcToWall` 的输出"，
 *    并且 DST 边界那一天也要相等 —— 那种差一年只出现两天，肉眼永远看不见。
 * ③ **保存必须真落库**：`patchEvent` 之后从库里读回来的是新值，不是只改了内存里的 ref。
 *
 * 与 `editor.test.ts` 同一套纪律：不 import `fake-indexeddb/auto`（`test/setup.ts` 已做）、
 * 相对 import 带 `.js`、写入链要 `settle()` 过宏任务。
 */

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

beforeEach(async () => {
  await loginAndBootstrap('u1')
  state.tz = 'Asia/Shanghai'
  state.calendarEvents = []
})

/** 真落库的一条日程（`addEvent` 走完整写路径：校验 → 落库 → 就地合并 → 通知引擎）。 */
async function seed(over: Partial<Parameters<typeof addEvent>[0]> = {}): Promise<CalendarEvent> {
  const row = await addEvent({
    title: '周会',
    // 2026-08-01 09:00 上海 = 01:00Z
    start_at: Date.UTC(2026, 7, 1, 1, 0),
    end_at: Date.UTC(2026, 7, 1, 2, 30),
    ...over,
  })
  await settle()
  return row
}

/** 抽屉必须 `attachTo: document.body`：Esc 那条路是 `document` 上的监听，不挂到文档里测不到。 */
const open = (event: CalendarEvent): VueWrapper => mount(EventEditor, {
  props: { event },
  attachTo: document.body,
})

describe('EventEditor：时间字段走 lib/due.ts 那一份换算', () => {
  it('两个输入框里的串就是 utcToWall 的输出（不是本文件自己算的第二份）', async () => {
    const row = await seed()
    const w = open(row)
    const start = w.find('[data-field="start"]').element as HTMLInputElement
    const end = w.find('[data-field="end"]').element as HTMLInputElement
    expect(start.value).toBe(utcToWall(row.start_at, state.tz))
    expect(end.value).toBe(utcToWall(row.end_at, state.tz))
    // 具体值也钉一次：上海 2026-08-01 09:00 与 10:30。
    expect(start.value).toBe('2026-08-01T09:00')
    expect(end.value).toBe('2026-08-01T10:30')
    w.unmount()
  })

  it('零时长日程（end_at 为 null）的结束框是空的，而不是一个 1970 或 NaN', async () => {
    // `utcToWall(null)` 给空串，`datetime-local` 空着就是"没有结束" —— 那是合法形状。
    const row = await seed({ end_at: null })
    const w = open(row)
    expect((w.find('[data-field="end"]').element as HTMLInputElement).value).toBe('')
    w.unmount()
  })

  it('DST 边界那一天也跟 lib/due.ts 一致：纽约 2026-03-08 的 01:30 与 03:30', async () => {
    // 这一格是"第二份实现"最藏得住的地方：跳表那天当地只有 23 小时，
    // 拿「把墙钟当 UTC 再减一次偏移」算会与两趟校正差一小时。判据不是"等于某个字面量"，
    // 而是"抽屉里的串 == 全仓唯一那份换算的输出"—— 两份实现只要不是同一件事，这一格就红。
    state.tz = 'America/New_York'
    // 2026-03-08 01:30 EST = 06:30Z；03:30 EDT = 07:30Z（跳表发生在 07:00Z）。
    const row = await seed({ start_at: Date.UTC(2026, 2, 8, 6, 30), end_at: Date.UTC(2026, 2, 8, 7, 30) })
    const w = open(row)
    expect((w.find('[data-field="start"]').element as HTMLInputElement).value).toBe(utcToWall(row.start_at, state.tz))
    expect((w.find('[data-field="end"]').element as HTMLInputElement).value).toBe(utcToWall(row.end_at, state.tz))
    w.unmount()
  })
})

describe('EventEditor：可达性（与 TaskEditor 同一套口径）', () => {
  it('Esc 关得掉抽屉：焦点还在外面时也收得到（document 上的监听）', async () => {
    const row = await seed()
    const w = open(row)
    // 焦点故意留在抽屉之外：`@keydown.esc` 挂在 `<aside>` 上收不到这一下，而那正是用户最常见的状态
    // （刚从日历格子上点开，焦点还在按钮上）。
    document.body.focus()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    expect(w.emitted('close'), 'Esc 没关掉日程抽屉：两个编辑器长得一样，只有任务那个关得掉').toHaveLength(1)
    w.unmount()
  })

  it('Esc 只认那一次：别的键与卸挂之后的键都不许关', async () => {
    const row = await seed()
    const w = open(row)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
    await flushPromises()
    expect(w.emitted('close'), '按 a 就把抽屉关掉，等于输入法一按就丢内容').toBeUndefined()
    w.unmount()
    // 卸挂之后再打一下：监听必须已经摘掉（漏摘就是给下一个抽屉之外的一切留一只幽灵手）。
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    expect(w.emitted('close'), '卸挂之后仍然响应 Esc：`onBeforeUnmount` 漏摘了监听').toBeUndefined()
  })

  it('打开就把焦点交给标题框（键盘用户的第一下 Tab 落在下一个字段）', async () => {
    const row = await seed()
    const w = open(row)
    expect(document.activeElement, '打开抽屉之后焦点还在外面：键盘用户要 Tab 一整圈才找得到第一个字段')
      .toBe(w.find('[data-field="title"]').element)
    w.unmount()
  })

  it('模板里不许出现会被渲染成字面星号的 `**`（要强调就用 <b>）', async () => {
    // 曾经那一句是 `提醒由**系统日历**在到点时弹出` —— Markdown 的加粗语法在 HTML 里没有语义，
    // 用户看到的是两个星号。这一格按"渲染出来的文本"判，不按源码里有没有那串字符。
    const row = await seed()
    const w = open(row)
    expect(w.text(), '界面上漏出了 Markdown 的星号').not.toContain('**')
    w.unmount()
  })
})

describe('EventEditor：保存走真写路径', () => {
  it('改标题与时间之后保存：库里那一行是新值，抽屉关掉', async () => {
    const row = await seed()
    const w = open(row)
    await w.find('[data-field="title"]').setValue('产品评审')
    await w.find('[data-field="start"]').setValue('2026-08-01T14:00')
    await w.find('[data-field="end"]').setValue('2026-08-01T15:00')
    await w.find('[data-action="save-event"]').trigger('click')
    await settle()
    const stored = state.calendarEvents.find((e) => e.id === row.id)
    expect(stored?.title).toBe('产品评审')
    // 14:00 上海 = 06:00Z（`wallToUtc` 那一份换算，不是 `Date.parse` 的机器时区）。
    expect(stored?.start_at).toBe(Date.UTC(2026, 7, 1, 6, 0))
    expect(stored?.end_at).toBe(Date.UTC(2026, 7, 1, 7, 0))
    expect(w.emitted('close'), '保存成功之后抽屉要自己关上').toHaveLength(1)
    w.unmount()
  })

  it('结束早于开始：拒绝保存并给中文，库里那一行原样不动', async () => {
    const row = await seed()
    const before = { start_at: row.start_at, end_at: row.end_at }
    const w = open(row)
    await w.find('[data-field="end"]').setValue('2026-08-01T08:00') // 早于 09:00 的开始
    await w.find('[data-action="save-event"]').trigger('click')
    await settle()
    const alert = w.find('[role="alert"]')
    expect(alert.exists(), '结束早于开始却静默保存成功了').toBe(true)
    expect(alert.text()).toContain('结束时间')
    const stored = state.calendarEvents.find((e) => e.id === row.id)
    expect({ start_at: stored?.start_at, end_at: stored?.end_at }, '被拒的那一次不许改动库里那一行').toEqual(before)
    expect(w.emitted('close'), '保存失败时抽屉不许关（用户要能改完再存）').toBeUndefined()
    w.unmount()
  })

  it('开始时间被清空：拒绝保存并给中文，不是写一个 1970 进去', async () => {
    const row = await seed()
    const w = open(row)
    await w.find('[data-field="start"]').setValue('')
    await w.find('[data-action="save-event"]').trigger('click')
    await settle()
    expect(w.find('[role="alert"]').text()).toContain('开始时间')
    expect(state.calendarEvents.find((e) => e.id === row.id)?.start_at, '开始时间被清空却落了一个别的值')
      .toBe(row.start_at)
    w.unmount()
  })
})

// 用例之间要清库：身份与库都是跨用例的机器状态（与 `editor.test.ts` 同一理由）。
afterAll(async () => { await dropLocalDb('u1'); session.state = 'anon' })
