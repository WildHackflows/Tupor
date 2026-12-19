import { describe, it, expect } from 'vitest'
import {
  STATS_WINDOW_DAYS, completionStats, doneRatio, overdueTasks, sidebarCounts,
  type CompletionStats, type List, type Task, type ViewInput,
} from '../src/index.js'

/**
 * 统计（P4）。与 `views.test.ts` 同一条前提：机器时区是 Asia/Shanghai，所以取证用 UTC 与
 * Pacific/Kiritimati(+14) / Etc/GMT+12(−12) 这两个机器不可能的钟，"退回机器时区"这一处变异才会红。
 */
const L1 = '00000000-0000-7000-8000-000000000001'
const L2 = '00000000-0000-7000-8000-000000000002'
const ARCH = '00000000-0000-7000-8000-000000000003'

const NOW = Date.UTC(2026, 9, 5, 4) // UTC 2026-10-05 04:00 = 该时区的白天

const mk = (id: string, over: Partial<Task> = {}): Task => ({
  id, user_id: 'u', rev: 0, client_updated_at: NOW, updated_at: NOW, deleted_at: null,
  list_id: L1, parent_id: null, title: `T${id}`, note: '', due_at: null, all_day: true,
  priority: 0, done_at: null, sort_order: 1024, repeat_rule: null, repeat_from: null, ...over,
})
const list = (id: string, name: string, over: Partial<List> = {}): List => ({
  id, user_id: 'u', rev: 0, client_updated_at: NOW, updated_at: NOW, deleted_at: null,
  name, color: '#3366ff', icon: 'list', sort_order: 0, archived_at: null, ...over,
})
const base = (over: Partial<ViewInput> = {}): ViewInput => ({
  tasks: [], lists: [list(L1, '工作'), list(L2, '生活'), list(ARCH, '归档', { archived_at: NOW })],
  tags: [], taskTags: [], now: NOW, tz: 'UTC', ...over,
})
/** 该时区里 `YYYY-MM-DD` 那天正午（避开日界本身，测"哪一天"用最稳的时刻）。 */
const noon = (day: string, tz = 'UTC'): number => {
  const [y, mo, d] = day.split('-').map(Number)
  if (y === undefined || mo === undefined || d === undefined) throw new Error(`夹具日期串读不出分量：${day}`)
  const naive = Date.UTC(y, mo - 1, d, 12)
  if (tz === 'UTC') return naive
  const off = (ms: number): number => {
    const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms))
    const g = (t: string): number => Number(p.find((x) => x.type === t)?.value ?? 0)
    return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second')) - Math.floor(ms / 1000) * 1000
  }
  return naive - off(naive - off(naive))
}
const dayOf = (s: CompletionStats, key: string): number => s.days.find((d) => d.key === key)?.done ?? -1

describe('窗口与格子', () => {
  it('默认 30 格，最后一格是今天，第一格是 29 天前那天', () => {
    const s = completionStats(base())
    expect(s.days).toHaveLength(STATS_WINDOW_DAYS)
    expect(s.days[s.days.length - 1]?.key).toBe('2026-10-05')
    expect(s.days[0]?.key).toBe('2026-09-06')
  })
  it('跨年与跨月的窗口起点算得对（不是"今天减 29×24h"那种累加）', () => {
    const s = completionStats(base({ now: noon('2026-01-03') }), 5)
    expect(s.days.map((d) => d.key)).toEqual(['2025-12-30', '2025-12-31', '2026-01-01', '2026-01-02', '2026-01-03'])
  })
  it('窗口按传入时区划格：同一瞬间在 +14 与 −12 里不是同一个"今天"', () => {
    const instant = Date.UTC(2026, 9, 5, 0) // UTC 10-05 00:00
    const last = (s: CompletionStats): string => s.days[s.days.length - 1]?.key ?? ''
    expect(last(completionStats(base({ now: instant, tz: 'Pacific/Kiritimati' }))), '+14 那里已经翻天').toBe('2026-10-05')
    expect(last(completionStats(base({ now: instant, tz: 'Etc/GMT+12' }))), '−12 那里还是前一天').toBe('2026-10-04')
  })
  it('完成落在自己那一天，窗口之外的完成不进 days 但进总数', () => {
    const s = completionStats(base({ tasks: [
      mk('today', { done_at: noon('2026-10-05') }),
      mk('two', { done_at: noon('2026-10-03') }),
      mk('old', { done_at: noon('2020-05-05') }),
    ] }))
    expect(dayOf(s, '2026-10-05')).toBe(1)
    expect(dayOf(s, '2026-10-03')).toBe(1)
    expect(s.days.some((d) => d.key === '2020-05-05'), '窗口外那天不该被塞进柱子里').toBe(false)
    expect(s.doneTotal, '总数是全历史的，与窗口无关').toBe(3)
  })
})

describe('四个总数', () => {
  const rich = (): CompletionStats => completionStats(base({ tasks: [
    mk('a', { due_at: noon('2026-10-05') }),
    mk('b', { due_at: noon('2026-10-01'), list_id: L2 }),
    mk('c', { due_at: null }),
    mk('d', { done_at: noon('2026-10-04'), due_at: noon('2026-10-04') }),
    mk('e', { deleted_at: noon('2026-10-02'), due_at: noon('2026-10-02') }),
    mk('f', { deleted_at: noon('2026-10-01'), done_at: noon('2026-10-01') }),
  ] }))

  it('墓碑不参与任何一格（已删除的完成行不算成就）', () => {
    const s = rich()
    expect(s.doneTotal, '只有 d 一条真完成').toBe(1)
    expect(s.openTotal).toBe(3)
    expect(s.days.reduce((n, d) => n + d.due, 0)).toBe(3)
  })
  it('逾期未完成 = 严格早于今天 00:00，与 views.overdueTasks 同判据', () => {
    const v = base({ tasks: [
      mk('past', { due_at: noon('2026-10-01') }),
      mk('today', { due_at: noon('2026-10-05') }),
    ] })
    const s = completionStats(v)
    expect(s.overdueTotal).toBe(1)
    expect(s.overdueTotal).toBe(overdueTasks(v).length)
    expect(s.dueToday).toBe(1)
  })
  it('「今天但已过点」不算逾期（两屏不许打脸）', () => {
    const today = noon('2026-10-05')
    const v = base({ now: today, tasks: [mk('x', { due_at: today - 3600_000 })] })
    expect(completionStats(v).overdueTotal).toBe(0)
    expect(overdueTasks(v)).toHaveLength(0)
  })
  it('没写截止日的单独一格：它既不是今天要做也不是逾期', () => {
    const s = completionStats(base({ tasks: [mk('nodue'), mk('nodue2')] }))
    expect(s.noDue).toBe(2)
    expect(s.dueToday).toBe(0)
    expect(s.overdueTotal).toBe(0)
  })
  it('空库全 0，不抛', () => {
    const s = completionStats(base())
    expect([s.doneTotal, s.openTotal, s.overdueTotal, s.dueToday, s.noDue, s.streak]).toEqual([0, 0, 0, 0, 0, 0])
    expect(s.busiest).toBeNull()
    expect(doneRatio(s).every((r) => r === 0)).toBe(true)
  })
})

describe('连续天数与最忙的一天', () => {
  const done = (days: string[]): Task[] => days.map((d, i) => mk(`x${String(i)}`, { done_at: noon(d) }))
  it('今天做了就从今天往回数', () => {
    const s = completionStats(base({ tasks: done(['2026-10-03', '2026-10-04', '2026-10-05']) }))
    expect(s.streak).toBe(3)
  })
  it('今天还没做不清零（昨天那一串仍然算）', () => {
    const s = completionStats(base({ tasks: done(['2026-10-02', '2026-10-03', '2026-10-04']) }))
    expect(s.streak).toBe(3)
  })
  it('中间断一天就停', () => {
    const s = completionStats(base({ tasks: done(['2026-10-01', '2026-10-03', '2026-10-04', '2026-10-05']) }))
    expect(s.streak).toBe(3)
  })
  it('窗口之前的连续完成不算进来（不然 streak 可以永远不断）', () => {
    const s = completionStats(base({ tasks: done(['2026-08-28', '2026-08-29', '2026-08-30', '2026-10-05']) }), 5)
    expect(s.streak).toBe(1)
  })
  it('最忙那天取窗口内的最大完成数（并列时取更早那格）', () => {
    const s = completionStats(base({ tasks: [
      mk('p1', { done_at: noon('2026-10-01') }), mk('p2', { done_at: noon('2026-10-01') }),
      mk('q1', { done_at: noon('2026-10-03') }),
    ] }))
    expect(s.busiest?.key).toBe('2026-10-01')
    expect(s.busiest?.done).toBe(2)
  })
  it('doneRatio 按峰值归一，峰值日给 1', () => {
    const s = completionStats(base({ tasks: [...done(['2026-10-01', '2026-10-01', '2026-10-02'])] }))
    const r = doneRatio(s)
    const idx = s.days.findIndex((d) => d.key === '2026-10-02')
    expect(s.days[idx]?.done).toBe(1)
    expect(r[idx]).toBeCloseTo(0.5, 10)
    expect(Math.max(...r)).toBe(1)
    expect(r).toHaveLength(s.days.length)
  })
})

describe('按清单分组', () => {
  it('未完成数直接取 sidebarCounts 那一份；归档清单不出现在名单里', () => {
    const v = base({ tasks: [
      mk('a', { list_id: L1 }), mk('b', { list_id: L1 }),
      mk('c', { list_id: L2 }),
      mk('archived', { list_id: ARCH }),
      mk('done', { list_id: L1, done_at: noon('2026-10-04') }),
    ] })
    const s = completionStats(v)
    const counts = sidebarCounts(v).lists
    expect(s.byList.map((l) => l.name)).toEqual(['工作', '生活'])
    for (const row of s.byList) expect(row.open, `${row.name} 的数字与侧栏分叉`).toBe(counts[row.id] ?? 0)
    expect(s.byList.find((l) => l.id === L1)?.done).toBe(1)
    expect(s.byList.find((l) => l.id === L2)?.overdue).toBe(0)
  })
  it('逾期按清单归到各自的行里', () => {
    const s = completionStats(base({ tasks: [
      mk('a', { list_id: L1, due_at: noon('2026-10-01') }),
      mk('b', { list_id: L2, due_at: noon('2026-10-02') }),
      mk('c', { list_id: L2, due_at: noon('2026-10-03') }),
    ] }))
    expect(s.byList.find((l) => l.id === L2)?.overdue).toBe(2)
    expect(s.byList.find((l) => l.id === L1)?.overdue).toBe(1)
  })
})
