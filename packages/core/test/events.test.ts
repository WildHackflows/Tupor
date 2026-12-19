import { describe, expect, it } from 'vitest'
import type { CalendarEvent } from '../src/types.js'
import {
  dayKeysOfEvent, eventsOnDay, eventsOnDayFromIndex, indexEventsByDay, shouldWriteBack, spansMultipleDays,
  upcomingEvents,
} from '../src/events.js'

/**
 * 日程投影（2026-12-16，CalDAV / Nextcloud）。
 *
 * 这一族守的是「日历屏把任务与日程合流显示时，同一场会不会在两格里、也不会一格都不在」。
 * 与 `calendar.test.ts` 同一条纪律：日界只按传入 tz 算，机器时区零发言权。
 */

/** 上海没有夏令时，用它做"平凡"那一组；纽约用它做 23/25 小时那两天。 */
const SH = 'Asia/Shanghai'
const NY = 'America/New_York'

const at = (iso: string): number => Date.parse(iso)

function ev(over: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'e1', user_id: 'u1', rev: 0, client_updated_at: 1, updated_at: 1, deleted_at: null,
    uid: 'uid-1', title: '会', note: '', location: '',
    start_at: at('2026-08-01T09:00:00+08:00'), end_at: at('2026-08-01T10:00:00+08:00'),
    all_day: false, source: 'local', calendar_name: '个人', remind_minutes: null,
    android_event_id: null,
    ...over,
  }
}

describe('dayKeysOfEvent：一条日程占哪几格', () => {
  it('同一天的两小时会只占一格', () => {
    expect(dayKeysOfEvent(ev(), SH)).toEqual(['2026-08-01'])
  })

  it('跨零点的会占两格（22:00 → 次日 01:00）', () => {
    const e = ev({
      start_at: at('2026-08-01T22:00:00+08:00'),
      end_at: at('2026-08-02T01:00:00+08:00'),
    })
    expect(dayKeysOfEvent(e, SH)).toEqual(['2026-08-01', '2026-08-02'])
  })

  it('全天日程的 end_at 是「次日 00:00」，半开区间：只占开始那一天', () => {
    // 这一格是整个文件里最容易写错的一条：把 end_at 直接取日会多占一格，
    // 用户看到的是"8/1 的全天日程在 8/2 也显示着"。
    const e = ev({
      start_at: at('2026-08-01T00:00:00+08:00'),
      end_at: at('2026-08-02T00:00:00+08:00'),
      all_day: true,
    })
    expect(dayKeysOfEvent(e, SH)).toEqual(['2026-08-01'])
  })

  it('三天长的全天日程占满三格，不多不少', () => {
    const e = ev({
      start_at: at('2026-08-01T00:00:00+08:00'),
      end_at: at('2026-08-04T00:00:00+08:00'),
      all_day: true,
    })
    expect(dayKeysOfEvent(e, SH)).toEqual(['2026-08-01', '2026-08-02', '2026-08-03'])
  })

  it('没有 end_at 的零时长日程占一格（不返回空数组）', () => {
    const e = ev({ start_at: at('2026-08-01T09:00:00+08:00'), end_at: null })
    expect(dayKeysOfEvent(e, SH)).toEqual(['2026-08-01'])
  })

  it('墓碑一格都不占', () => {
    expect(dayKeysOfEvent(ev({ deleted_at: 5 }), SH)).toEqual([])
  })

  it('结束早于开始的脏数据仍然占开始那一天，不许变成空数组', () => {
    // 校验器会拒这种行，但库里可能躺着旧数据；返回空数组 = 那条日程从界面上凭空消失。
    const e = ev({
      start_at: at('2026-08-01T09:00:00+08:00'),
      end_at: at('2026-07-01T09:00:00+08:00'),
    })
    expect(dayKeysOfEvent(e, SH)).toEqual(['2026-08-01'])
  })

  it('夏令时那两天（23/25 小时）不会多占或少占一格', () => {
    // 纽约 2026-03-08 是 23 小时那天、2026-11-01 是 25 小时那天。
    // 只用 `+86400000` 推进时，秋季回拨那天会停在同一天的 23:00 → 归一化回原地 → 死循环；
    // 这一格钉的是"推进量必须让落点严格进入次日"。
    const spring = ev({
      start_at: at('2026-03-08T00:00:00-05:00'),
      end_at: at('2026-03-09T00:00:00-04:00'),
      all_day: true,
    })
    expect(dayKeysOfEvent(spring, NY), '春季跳表那天（23 小时）').toEqual(['2026-03-08'])
    const autumn = ev({
      start_at: at('2026-11-01T00:00:00-04:00'),
      end_at: at('2026-11-02T00:00:00-05:00'),
      all_day: true,
    })
    expect(dayKeysOfEvent(autumn, NY), '秋季回拨那天（25 小时）').toEqual(['2026-11-01'])
  })

  it('日界只按传入的 tz 算：同一时刻在两个时区落在不同日键上', () => {
    // 2026-08-01T16:30Z = 上海 8/2 00:30 = 纽约 8/1 12:30
    const e = ev({ start_at: Date.parse('2026-08-01T16:30:00Z'), end_at: null })
    expect(dayKeysOfEvent(e, SH)).toEqual(['2026-08-02'])
    expect(dayKeysOfEvent(e, NY)).toEqual(['2026-08-01'])
  })
})

describe('eventsOnDay / upcomingEvents', () => {
  const a = ev({ id: 'a', start_at: at('2026-08-01T15:00:00+08:00') })
  const b = ev({ id: 'b', start_at: at('2026-08-01T09:00:00+08:00') })
  const c = ev({ id: 'c', start_at: at('2026-08-05T09:00:00+08:00') })

  it('按开始时刻升序，不是按 id 或插入序', () => {
    expect(eventsOnDay([a, b], '2026-08-01', SH).map((x) => x.id)).toEqual(['b', 'a'])
  })

  it('同刻的按 id 稳定排序（两次调用同序）', () => {
    const x = ev({ id: 'z', start_at: at('2026-08-01T09:00:00+08:00') })
    const y = ev({ id: 'y', start_at: at('2026-08-01T09:00:00+08:00') })
    expect(eventsOnDay([x, y], '2026-08-01', SH).map((r) => r.id)).toEqual(['y', 'z'])
  })

  it('墓碑不进任何一天的列表', () => {
    expect(eventsOnDay([ev({ deleted_at: 5 })], '2026-08-01', SH)).toEqual([])
  })

  it('upcomingEvents 的窗口含今天、不含窗口外那天', () => {
    const now = at('2026-08-01T10:00:00+08:00')
    expect(upcomingEvents([a, b, c], now, SH, 14).map((x) => x.id), '今天与四天后都在窗内').toEqual(['b', 'a', 'c'])
    // 窗口收紧到 2 天：8/5 那条出窗。
    expect(upcomingEvents([a, b, c], now, SH, 2).map((x) => x.id)).toEqual(['b', 'a'])
  })

  it('upcomingEvents 不含已过去的日程', () => {
    const past = ev({ id: 'p', start_at: at('2026-07-01T09:00:00+08:00') })
    const now = at('2026-08-01T10:00:00+08:00')
    expect(upcomingEvents([past, a], now, SH, 14).map((x) => x.id)).toEqual(['a'])
  })
})

/**
 * 分桶（`indexEventsByDay`）与逐日查（`eventsOnDay`）必须**永远同源**（2026-12-17）。
 *
 * 为什么要这一组：日历屏从「42 格 × 每条日程重算日键」换成分桶，是**为了性能**
 * （500 条日程时一帧从 156 秒降到 1 秒以内，见 `tools/zz-bench.mjs`）。
 * 而性能改写最容易的失败方式是"顺手把排序键或墓碑过滤改了一点"—— 那种改动在界面上
 * 表现为「某几场会顺序不对」或「删掉的会又冒出来」，肉眼很难在 42 格里发现。
 *
 * 判据刻意写成**两种算法逐格对账**，而不是分别断几个期望值：只要分桶那份实现与
 * `eventsOnDay` 在任何一个日键上给出不同的结果（顺序也算），这一条就红。
 * 变异验证：把 `indexEventsByDay` 里那句 `list.sort(byStart)` 删掉、或把墓碑判断摘掉，它当场红。
 */
describe('indexEventsByDay：与 eventsOnDay 逐格同源', () => {
  /** 一批覆盖各种形状的日程：同日多场、跨天、全天、墓碑、两个时区、同刻并列。 */
  const many: CalendarEvent[] = [
    ev({ id: 'a', start_at: at('2026-08-01T15:00:00+08:00'), end_at: at('2026-08-01T16:00:00+08:00') }),
    ev({ id: 'b', start_at: at('2026-08-01T09:00:00+08:00'), end_at: at('2026-08-01T10:00:00+08:00') }),
    ev({ id: 'c', start_at: at('2026-08-01T09:00:00+08:00'), end_at: at('2026-08-01T09:30:00+08:00') }),
    ev({ id: 'd', start_at: at('2026-08-01T22:00:00+08:00'), end_at: at('2026-08-02T01:00:00+08:00') }),
    ev({ id: 'e', start_at: at('2026-08-03T00:00:00+08:00'), end_at: at('2026-08-04T00:00:00+08:00'), all_day: true }),
    ev({ id: 'f', start_at: at('2026-08-01T09:00:00+08:00'), deleted_at: 5 }),
    // 纽约那一场在 SH 与 NY 下占的日键不同 —— 两个时区都要对一遍。
    ev({ id: 'g', start_at: at('2026-08-01T16:30:00Z'), end_at: null }),
  ]
  const days = [
    '2026-07-31', '2026-08-01', '2026-08-02', '2026-08-03', '2026-08-04', '2026-08-05',
  ]

  for (const tz of [SH, NY]) {
    it(`每一格的行与顺序都与 eventsOnDay 相同（${tz}）`, () => {
      const index = indexEventsByDay(many, tz)
      for (const key of days) {
        expect(
          eventsOnDayFromIndex(index, key).map((x) => x.id),
          `${tz} 的 ${key} 这一格：分桶与逐日查给出了不同的结果（顺序也算）`,
        ).toEqual(eventsOnDay(many, key, tz).map((x) => x.id))
      }
    })
  }

  it('墓碑一条都不进桶（与 eventsOnDay 同一条判据）', () => {
    const index = indexEventsByDay(many, SH)
    expect(eventsOnDayFromIndex(index, '2026-08-01').map((x) => x.id)).not.toContain('f')
  })

  it('没有日程的那天给共享的空数组，且同一个引用（省掉每格一个 []）', () => {
    const index = indexEventsByDay(many, SH)
    const empty1 = eventsOnDayFromIndex(index, '2026-07-31')
    const empty2 = eventsOnDayFromIndex(index, '2026-09-09')
    expect(empty1).toHaveLength(0)
    expect(empty1, '空桶必须是同一个冻结数组，不是每次新建').toBe(empty2)
  })

  it('桶里的数组是排好序的（视图直接渲染，不许再排一次）', () => {
    const index = indexEventsByDay(many, SH)
    const ids = eventsOnDayFromIndex(index, '2026-08-01').map((x) => x.id)
    // 09:00 的 b/c（同刻按 id 稳定）→ 15:00 的 a → 22:00 的 d（跨天，8/1 与 8/2 各占一格）。
    // 16:30Z 那场在上海是 8/2 00:30，不在这格；墓碑 f 一条都不进。
    expect(ids).toEqual(['b', 'c', 'a', 'd'])
  })
})

describe('shouldWriteBack / spansMultipleDays', () => {
  it('只有 caldav 来源的活行才写回系统日历', () => {
    expect(shouldWriteBack(ev({ source: 'caldav' }))).toBe(true)
    expect(shouldWriteBack(ev({ source: 'local' })), 'local 的写回等于往用户日历里塞他没建过的会').toBe(false)
    expect(shouldWriteBack(ev({ source: 'caldav', deleted_at: 5 })), '墓碑不写回：删除走另一条路径').toBe(false)
  })

  it('spansMultipleDays 用日键判而不是毫秒差', () => {
    expect(spansMultipleDays(ev(), SH)).toBe(false)
    const two = ev({ start_at: at('2026-08-01T22:00:00+08:00'), end_at: at('2026-08-02T01:00:00+08:00') })
    expect(spansMultipleDays(two, SH)).toBe(true)
    // 25 小时那天的一场"全天"日程仍然只占一天 —— 毫秒差会把它算成跨天。
    const dst = ev({
      start_at: at('2026-11-01T00:00:00-04:00'),
      end_at: at('2026-11-02T00:00:00-05:00'),
      all_day: true,
    })
    expect(spansMultipleDays(dst, NY), '25 小时那一天的全天日程不是"跨天"').toBe(false)
  })
})
