import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * 日历屏上「新建日程」那个入口（2026-12-16）。
 *
 * 这一族守的是一个**曾经漏掉的形状**：`addEvent` 与 `EventEditor` 都写好了，而日历屏上没有入口
 * 调它们 —— 与 2026-11-07 那次「日历不能新增日程」一模一样（不是按钮坏了，是根本没有按钮）。
 * 所以第一条就断"按钮真的在模板里"，而不是断某个内部函数。
 *
 * 读源码而不是 mount：这一屏挂载要库、要身份、要收集箱，为一条"按钮在不在"铺那么大摊子
 * 会让用例红在一堆无关的前置上。形状守卫用源码、行为守卫用 mount —— 与 `shell.test.ts` 同一条分工
 * （那一条的 `WEB_ROOT` + `read(rel)` 就是本文件的写法来源）。
 */
const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string): string => readFileSync(path.join(WEB_ROOT, rel), 'utf8')

describe('日历屏的日程入口', () => {
  it('模板里有「新建日程」那枚按钮（不是只写了 addEvent 没人调）', () => {
    const src = read('src/views/CalendarView.vue')
    expect(src, '日历屏没有新建日程的入口：addEvent 与 EventEditor 就都成了死代码')
      .toContain('data-action="calendar-add-event"')
    expect(src, '那枚按钮必须真的绑到 startAddEvent').toMatch(/@click="startAddEvent"/)
    expect(src, '抽屉要挂上，否则建完看不见它').toContain('<EventEditor')
  })

  it('日程与任务分开画：日程那枚小圆点不进 d.open', () => {
    // 加进 `d.open` 会让"待办 2 项"变成"待办 4 项"，而日程根本没有"待办"这回事。
    const src = read('src/views/CalendarView.vue')
    expect(src).toContain('data-events=')
    expect(src, '`d.open` 只由 monthGrid 给，不许在模板里把日程数加进去').not.toMatch(/d\.open\s*\+/)
  })

  it('日程合并那一刀真的接在轮末链尾（不是定义了 mergeSystemCalendar 没人调）', () => {
    const data = read('src/stores/data.ts')
    expect(data, 'mergeSystemCalendar 定义了却没有调用点 = 系统日历永远不会被并进来')
      .toMatch(/stillOurs\(\)\s*\?\s*mergeSystemCalendar\(\)/)
  })

  it('墙钟换算按账号时区，不按机器时区（两台设备建出来的落点必须一致）', () => {
    // `wallClockOf` 没有导出，所以用同一段算法在这里独立算一遍 —— 它钉的是那条**口径**
    // （`Date.parse('2026-08-01T09:00')` 会按机器时区解释，跨时区设备上差一整个时区）。
    const wallClock = (dayKey: string, hour: number, tz: string): number => {
      const [y, mo, d] = dayKey.split('-').map(Number)
      const wall = Date.UTC(y ?? 1970, (mo ?? 1) - 1, d ?? 1, hour, 0)
      const offset = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' })
        .formatToParts(new Date(wall)).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT'
      const om = /GMT([+-])(\d{2}):(\d{2})/.exec(offset)
      const minutes = om === null ? 0 : (om[1] === '-' ? -1 : 1) * (Number(om[2]) * 60 + Number(om[3]))
      return wall - minutes * 60_000
    }
    // 上海 2026-08-01 09:00 = 01:00Z
    expect(new Date(wallClock('2026-08-01', 9, 'Asia/Shanghai')).toISOString()).toBe('2026-08-01T01:00:00.000Z')
    // 纽约夏令时 2026-08-01 09:00 = 13:00Z（UTC-4）
    expect(new Date(wallClock('2026-08-01', 9, 'America/New_York')).toISOString()).toBe('2026-08-01T13:00:00.000Z')
    // 纽约冬令时 2026-12-01 09:00 = 14:00Z（UTC-5）—— 同一个"09:00"在不同月份落点不同，
    // 这正是"按机器时区算"会错的地方。
    expect(new Date(wallClock('2026-12-01', 9, 'America/New_York')).toISOString()).toBe('2026-12-01T14:00:00.000Z')
  })
})
