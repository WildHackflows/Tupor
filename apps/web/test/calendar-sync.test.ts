import { describe, expect, it } from 'vitest'
import type { CalendarEvent } from '@tupor/core'
import { planSystemMerge } from '../src/lib/calendar-sync.js'
import type { NativeEvent } from '../src/lib/calendar-bridge.js'

/**
 * 系统日历 → Tupor 的合并规划（2026-12-16）。
 *
 * 这一层是"Nextcloud 上的日程怎么出现在 Tupor 里"的唯一判据处，所以三条口径各钉一格：
 * ① 认身份靠 `uid`（不是标题、不是时间）；
 * ② 一字不差的那些行**一个字都不写**（否则每轮同步都把全部日程标脏重推）；
 * ③ 系统里消失的日程**不自动删**（"读不到"不等于"被删了"）。
 */

const NOW = 1_700_000_000_000
const UID = 'u1'

function native(over: Partial<NativeEvent> = {}): NativeEvent {
  return {
    eventId: 'android-1', title: '周会', note: '', location: '会议室',
    startAt: NOW, endAt: NOW + 3600_000, allDay: false, timezone: 'Asia/Shanghai',
    calendarId: '7', calendarName: 'Nextcloud', uid: 'uid-a',
    ...over,
  }
}

function local(over: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'row-1', user_id: UID, rev: 0, client_updated_at: 1, updated_at: 1, deleted_at: null,
    uid: 'uid-a', title: '周会', note: '', location: '会议室',
    start_at: NOW, end_at: NOW + 3600_000, all_day: false,
    source: 'caldav', calendar_name: 'Nextcloud', remind_minutes: null,
    android_event_id: 'android-1',
    ...over,
  }
}

describe('planSystemMerge：系统日历并进本机', () => {
  it('本机没有的 uid → 新增一行，source 是 caldav', () => {
    const plan = planSystemMerge([native()], [], UID, NOW)
    expect(plan.puts).toHaveLength(1)
    expect(plan.puts[0]?.uid).toBe('uid-a')
    expect(plan.puts[0]?.source, '从系统读回来的行必须标成 caldav，否则它永远不会被写回').toBe('caldav')
    expect(plan.puts[0]?.user_id).toBe(UID)
    expect(plan.unchanged).toBe(0)
  })

  it('本机已有且业务字段全等 → 一条都不写（unchanged 计数）', () => {
    // 这一格是整个文件最值钱的一条：少了它，每一轮同步都会把全部日程标脏重推，
    // 服务器的 rev 计数器被白白消耗，而用户什么都没改。
    const plan = planSystemMerge([native()], [local()], UID, NOW)
    expect(plan.puts).toEqual([])
    expect(plan.unchanged).toBe(1)
  })

  it('标题改了 → 覆盖，但**保留本机 id**', () => {
    // 换 id 会让 reminders / 小组件快照里指向它的引用全断，而这一行在用户眼里还是同一场会。
    const plan = planSystemMerge([native({ title: '周会（改）' })], [local()], UID, NOW)
    expect(plan.puts).toHaveLength(1)
    expect(plan.puts[0]?.id).toBe('row-1')
    expect(plan.puts[0]?.title).toBe('周会（改）')
  })

  it('覆盖时时间戳必须严格上升（时钟落后的设备也要能赢 LWW）', () => {
    const plan = planSystemMerge([native({ title: '改了' })], [local({ client_updated_at: NOW + 5000 })], UID, NOW)
    expect(plan.puts[0]?.client_updated_at, '不许拿 now 直接覆盖一个更晚的本机戳').toBe(NOW + 5001)
  })

  it('本机是墓碑的行不认领系统里的同一场会（不复活）', () => {
    const plan = planSystemMerge([native()], [local({ deleted_at: 5 })], UID, NOW)
    expect(plan.puts, '用户删过的日程不该因为系统日历里还在就复活').toHaveLength(1)
    expect(plan.puts[0]?.id, '这是一条新行，不是把墓碑改活').not.toBe('row-1')
  })

  it('uid 或标题为空的行被跳过并计数，不炸整批', () => {
    const plan = planSystemMerge([native({ uid: '' }), native({ title: '', uid: 'uid-b' })], [], UID, NOW)
    expect(plan.puts).toEqual([])
    expect(plan.skipped).toBe(2)
  })

  it('系统里消失的日程不会让本机那一行被删（"读不到"不等于"被删了"）', () => {
    // 时间窗、权限抖动、用户翻到三个月后 —— 都会让"读不到"发生。
    // 拿它当"被删了"，一次权限抖动就能清空用户的日程。
    const plan = planSystemMerge([], [local()], UID, NOW)
    expect(plan.puts).toEqual([])
    expect(plan.unchanged).toBe(0)
  })

  it('多条日程按 uid 各归各的，不会串行', () => {
    const sys = [native({ uid: 'uid-a', title: 'A' }), native({ uid: 'uid-b', title: 'B', eventId: 'android-2' })]
    const mine = [local({ uid: 'uid-a', title: 'A' })]
    const plan = planSystemMerge(sys, mine, UID, NOW)
    expect(plan.puts.map((p) => p.uid)).toEqual(['uid-b'])
    expect(plan.unchanged).toBe(1)
  })

  it('remind_minutes 从系统读回时留 null（本机不重复显示"会不会响"）', () => {
    const plan = planSystemMerge([native()], [], UID, NOW)
    expect(plan.puts[0]?.remind_minutes).toBeNull()
  })

  it('all_day 不同也算变化', () => {
    const plan = planSystemMerge([native({ allDay: true })], [local({ all_day: false })], UID, NOW)
    expect(plan.puts).toHaveLength(1)
    expect(plan.puts[0]?.all_day).toBe(true)
  })
})
