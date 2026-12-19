import { describe, it, expect } from 'vitest'
import {
  WEEK_LABELS, monthGrid, monthLabel, shiftMonth, sameWallTimeOnDay,
  dayKeyInTz, endOfDayInTz, startOfDayInTz, wallPartsInTz,
  type CalendarDay, type List, type Task, type ViewInput,
} from '../src/index.js'

/**
 * 日历月网格（P4）。日界全部按**传入的 tz** 算，机器时区（本机 Asia/Shanghai）不参与 ——
 * 所以取证用的是 UTC 与 America/New_York 这两个与机器不同的钟。
 */
const L = '00000000-0000-7000-8000-000000000001'
const mk = (id: string, over: Partial<Task> = {}): Task => ({
  id, user_id: 'u', rev: 0, client_updated_at: 1, updated_at: 1, deleted_at: null,
  list_id: L, parent_id: null, title: `T${id}`, note: '', due_at: null, all_day: true,
  priority: 0, done_at: null, sort_order: 1024, repeat_rule: null, repeat_from: null, ...over,
})
const list = (id: string, over: Partial<List> = {}): List => ({
  id, user_id: 'u', rev: 0, client_updated_at: 1, updated_at: 1, deleted_at: null,
  name: `清单${id}`, color: '#3366ff', icon: 'list', sort_order: 0, archived_at: null, ...over,
})
const base = (over: Partial<ViewInput> = {}): ViewInput => ({
  tasks: [], lists: [list(L)], tags: [], taskTags: [], now: Date.UTC(2026, 9, 5, 4), tz: 'UTC', ...over,
})
/** 某时区那一天的当地 00:00（UTC 毫秒）：`2026-10-05` + UTC → Date.UTC 直接用。 */
const at = (day: string, hour = 0, tz = 'UTC'): number => {
  const [y, mo, d] = day.split('-').map(Number)
  // 与 apps/web/src/lib/due.ts 同一形状：先判 undefined 再算（noUncheckedIndexedAccess 下的收窄路径），
  // 夹具写错要大声抛，不能让一个 NaN 变成一条"看起来通过"的期望值。
  if (y === undefined || mo === undefined || d === undefined) throw new Error(`夹具日期串读不出分量：${day}`)
  const naive = Date.UTC(y, mo - 1, d, hour)
  if (tz === 'UTC') return naive
  const off = (ms: number): number => {
    const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms))
    const g = (t: string): number => Number(p.find((x) => x.type === t)?.value ?? 0)
    return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second')) - Math.floor(ms / 1000) * 1000
  }
  return naive - off(naive - off(naive))
}
const cell = (days: CalendarDay[], key: string): CalendarDay => {
  const hit = days.find((d) => d.key === key)
  if (hit === undefined) throw new Error(`网格里没有 ${key} 这一格（共 ${String(days.length)} 格）`)
  return hit
}

describe('monthGrid 的形状', () => {
  it('周一开头、整周补齐，inMonth 的格子数等于该月天数', () => {
    const oct = monthGrid(base({ tz: 'UTC' }), at('2026-10-05'))
    expect(oct.length % 7, `网格必须是整周，实测 ${String(oct.length)} 格`).toBe(0)
    expect(oct.filter((d) => d.inMonth)).toHaveLength(31)
    expect(oct[0]?.key, '2026-10-01 是周四，周一开头就要从 09-28 起').toBe('2026-09-28')
    expect(oct[oct.length - 1]?.key).toBe('2026-11-01')
    expect(WEEK_LABELS[0]).toBe('一')
  })
  it('闰年 2 月给 29 格；月末那一周补上下月', () => {
    const feb = monthGrid(base(), at('2028-02-10'))
    expect(feb.filter((d) => d.inMonth)).toHaveLength(29)
    expect(feb.filter((d) => d.inMonth)[28]?.key).toBe('2028-02-29')
  })
  it('每格的 start/end 是当地日界且首尾相接（不重不跳）', () => {
    const days = monthGrid(base({ tz: 'America/New_York' }), at('2026-03-05', 0, 'UTC'))
    for (let i = 1; i < days.length; i++) {
      const prev = days[i - 1]
      const cur = days[i]
      if (prev === undefined || cur === undefined) throw new Error('索引越界')
      expect(cur.start, `${cur.key} 的起点必须正好接上一格的右端`).toBe(prev.end)
      expect(cur.key > prev.key, `${cur.key} 排在 ${prev.key} 之前`).toBe(true)
    }
    // 2026-03-08 是美国春季跳表那天：日长 23 小时，右端点仍然正好是次日的 00:00。
    const jump = cell(days, '2026-03-08')
    expect(jump.end - jump.start).toBe(23 * 3600_000)
  })
  it('isToday 取的是 v.now 那一格，不是锚点；网格里含今天时恰好一格', () => {
    const withToday = monthGrid(base({ now: at('2026-10-05', 12) }), at('2026-10-20'))
    expect(withToday.filter((d) => d.isToday).map((d) => d.key)).toEqual(['2026-10-05'])
    // 锚点翻到 11 月，10-05 那格不在网格里了 —— 这时候一格都不许亮（拿锚点当今天就会亮错）。
    const withoutToday = monthGrid(base({ now: at('2026-10-05', 12) }), at('2026-11-20'))
    expect(withoutToday.filter((d) => d.isToday)).toHaveLength(0)
  })
})

describe('monthGrid 的分桶', () => {
  it('到期落在哪一格就进哪一格；正好等于右端点的是次日', () => {
    const v = base({ tasks: [
      mk('a', { due_at: at('2026-10-05', 9) }),
      mk('b', { due_at: at('2026-10-06', 0) }),
      mk('c', { due_at: null }),
    ] })
    const days = monthGrid(v, at('2026-10-05'))
    expect(cell(days, '2026-10-05').due.map((t) => t.id)).toEqual(['a'])
    expect(cell(days, '2026-10-06').due.map((t) => t.id)).toEqual(['b'])
    expect(days.reduce((n, d) => n + d.due.length, 0), '没有截止日的行不该凭空出现在任何一格').toBe(2)
  })
  it('墓碑不进；已完成的进格子但不算 open', () => {
    const v = base({ tasks: [
      mk('alive', { due_at: at('2026-10-05', 9) }),
      mk('done', { due_at: at('2026-10-05', 8), done_at: at('2026-10-05', 10) }),
      mk('tomb', { due_at: at('2026-10-05', 7), deleted_at: at('2026-10-04') }),
    ] })
    const day = cell(monthGrid(v, at('2026-10-05')), '2026-10-05')
    expect(day.due.map((t) => t.id).sort()).toEqual(['alive', 'done'])
    expect(day.open, '已完成的那条不能算进"这一天的待办数"').toBe(1)
  })
  it('格内顺序沿用 sortTasks（优先级高在前）', () => {
    const v = base({ tasks: [
      mk('low', { due_at: at('2026-10-05', 8), priority: 1 }),
      mk('urgent', { due_at: at('2026-10-05', 9), priority: 4 }),
    ] })
    expect(cell(monthGrid(v, at('2026-10-05')), '2026-10-05').due.map((t) => t.id)).toEqual(['urgent', 'low'])
  })
  it('重复任务只出现在它的下一次发生那天（不会在历史日期上重画一遍）', () => {    const v = base({ tasks: [mk('r', {
      due_at: at('2026-10-12', 9), repeat_rule: 'every:1:d', repeat_from: at('2026-10-01', 9),
    })] })
    const days = monthGrid(v, at('2026-10-05'))
    const hits = days.filter((d) => d.due.length > 0).map((d) => d.key)
    expect(hits).toEqual(['2026-10-12'])
  })
  it('同一份行数组在两个时区下分到不同的格子（日界不用机器钟）', () => {
    // UTC 2026-10-04 16:30 = 上海 10-05 00:30 = 纽约 10-04 12:30
    const instant = Date.UTC(2026, 9, 4, 16, 30)
    const t = [mk('x', { due_at: instant })]
    const sh = monthGrid(base({ tasks: t, tz: 'Asia/Shanghai' }), at('2026-10-05', 0, 'Asia/Shanghai'))
    const ny = monthGrid(base({ tasks: t, tz: 'America/New_York' }), at('2026-10-04', 0, 'America/New_York'))
    expect(sh.find((d) => d.due.length)?.key).toBe('2026-10-05')
    expect(ny.find((d) => d.due.length)?.key).toBe('2026-10-04')
  })
})

describe('monthLabel / shiftMonth', () => {
  it('中文年月', () => {
    expect(monthLabel(at('2026-10-05'), 'UTC')).toBe('2026 年 10 月')
  })
  it('翻月按目标月钳位；界面的正确用法是"每次从进来看的那天算偏移"（锚点不链式传递）', () => {
    const jan31 = at('2026-01-31', 12)
    expect(new Date(shiftMonth(jan31, 1, 'UTC')).toISOString().slice(0, 10), '1/31 往后一月钳到 2/28').toBe('2026-02-28')
    // 链式传（Feb 28 再 +1）会得到 3/28 —— 那就是"每月 28 日"的漂移。界面因此存的是**月偏移**，
    // 每次都从用户进来看的那一天算：shiftMonth(今天, ±n)。
    expect(new Date(shiftMonth(shiftMonth(jan31, 1, 'UTC'), 1, 'UTC')).toISOString().slice(0, 10)).toBe('2026-03-28')
    expect(new Date(shiftMonth(jan31, 2, 'UTC')).toISOString().slice(0, 10), '同一锚点往后两月要回到 3/31').toBe('2026-03-31')
  })
  it('跨年：12 月往前是 11 月、往后是次年 1 月，年份跟着走', () => {
    const dec = at('2026-12-15', 6)
    expect(monthLabel(shiftMonth(dec, 1, 'UTC'), 'UTC')).toBe('2027 年 1 月')
    expect(monthLabel(shiftMonth(dec, -11, 'UTC'), 'UTC')).toBe('2026 年 1 月')
    expect(monthLabel(shiftMonth(dec, -1, 'UTC'), 'UTC')).toBe('2026 年 11 月')
  })
  it('翻月不许跳到月初（锚点带时刻）', () => {
    const mid = at('2026-10-17', 20)
    expect(new Date(shiftMonth(mid, 2, 'UTC')).toISOString().slice(0, 10)).toBe('2026-12-17')
  })
})

describe('sameWallTimeOnDay：拖到另一格时"几点"不变（拖拽改期唯一的算术）', () => {
  const MIN = 60_000
  it('同一时区里保的是墙钟时刻：21:30 拖到三天后还是 21:30', () => {
    const from = at('2026-10-05', 21) + 30 * MIN
    const to = sameWallTimeOnDay(from, at('2026-10-08', 0), 'UTC')
    expect(dayKeyInTz(to, 'UTC')).toBe('2026-10-08')
    const w = wallPartsInTz(to, 'UTC')
    expect(`${String(w.hh)}:${String(w.mi)}`).toBe('21:30')
  })

  it('不是"相距多少毫秒"：拖到回拨那天，重复的 01:30 取第一次', () => {
    const tz = 'America/New_York'
    // 源是 11-06（已回到标准时）的当地 01:30 —— 一个不带歧义的时刻。
    const from = at('2026-11-06', 1, tz) + 30 * MIN
    const to = sameWallTimeOnDay(from, at('2026-11-01', 0, tz), tz)
    expect(dayKeyInTz(to, tz)).toBe('2026-11-01')
    const w = wallPartsInTz(to, tz)
    expect(`${String(w.hh)}:${String(w.mi)}`).toBe('1:30')
    // 回拨那天有两次 01:30：与日界相差正好 1.5 小时的那一次才是第一次（第二次要差 2.5 小时）。
    expect(to - startOfDayInTz(to, tz), '重复时刻必须取第一次，否则同一天的两次会给出两个瞬间').toBe(90 * MIN)
  })

  it('拖到"当地不存在的那一小时"也不漂出那一天（两趟法接住）', () => {
    const tz = 'America/New_York'
    const from = at('2026-10-05', 2, tz) + 30 * MIN
    const day = at('2026-03-08', 0, tz)
    const to = sameWallTimeOnDay(from, day, tz)
    expect(dayKeyInTz(to, tz), '02:30 在那一天根本不存在，落点仍必须在 3/8 之内').toBe('2026-03-08')
    expect(to >= day && to < endOfDayInTz(day, tz)).toBe(true)
    expect(wallPartsInTz(to, tz).hh, '不许悄悄把不存在的钟写成 2 点后 30 分').not.toBe(2)
  })

  it('第二个参数只取它所在的**那一天**，给它当天任意时刻结果相同', () => {
    const a = sameWallTimeOnDay(at('2026-10-05', 9), at('2026-10-12', 0), 'UTC')
    const b = sameWallTimeOnDay(at('2026-10-05', 9), at('2026-10-12', 23), 'UTC')
    expect(b).toBe(a)
    expect(dayKeyInTz(a, 'UTC')).toBe('2026-10-12')
  })

  it('跨月、跨年都按目标日走：时刻不变，日子换掉', () => {
    const from = at('2026-10-31', 23) + 59 * MIN
    expect(dayKeyInTz(sameWallTimeOnDay(from, at('2027-02-01', 0), 'UTC'), 'UTC')).toBe('2027-02-01')
    const w = wallPartsInTz(sameWallTimeOnDay(from, at('2027-02-01', 0), 'UTC'), 'UTC')
    expect(`${String(w.y)}-${String(w.hh)}:${String(w.mi)}`).toBe('2027-23:59')
  })

  /**
   * 下面两条才是"保时刻"与"保毫秒差"的分界。
   *
   * 前面那些格在两种算法下同值（UTC 无夏令时；回拨那天从 01:30 出发时，"日界起算的毫秒差"
   * 恰好也等于墙钟差）。只有**源日本身是 23 小时或 25 小时**的那一天，两种说法才会劈叉：
   * 跳表那天 00:00 到 23:30 只差 22.5 小时，按毫秒差搬到第二天的正常日界上就落进 22:30；
   * 回拨那天 00:00 到 23:30 差 24.5 小时，按毫秒差搬就直接漂到**隔壁那一天**的 00:30。
   * 这正是界面上看不出不对、只有到点提醒响起来才发现的那一类错 —— 所以两条都要钉住。
   */
  it('源日是跳表那天（23 小时）：拖到第二天要落在第二天同一钟点，不是早一小时', () => {
    const tz = 'America/New_York'
    const from = at('2026-03-08', 23, tz) + 30 * MIN
    const to = sameWallTimeOnDay(from, at('2026-03-09', 0, tz), tz)
    expect(dayKeyInTz(to, tz)).toBe('2026-03-09')
    const w = wallPartsInTz(to, tz)
    expect(`${String(w.hh)}:${String(w.mi)}`, '按毫秒差搬的话这里是 22:30').toBe('23:30')
  })

  it('源日是回拨那天（25 小时）：拖到第二天不许漂到隔壁那天的 00:30', () => {
    const tz = 'America/New_York'
    const from = at('2026-11-01', 23, tz) + 30 * MIN
    const day = at('2026-11-02', 0, tz)
    const to = sameWallTimeOnDay(from, day, tz)
    expect(dayKeyInTz(to, tz), '按毫秒差搬会多出那一小时，直接漂进 11-03').toBe('2026-11-02')
    const w = wallPartsInTz(to, tz)
    expect(`${String(w.hh)}:${String(w.mi)}`).toBe('23:30')
    expect(to >= day && to < endOfDayInTz(day, tz), '落点必须在目标那一格那一天之内').toBe(true)
  })
})
