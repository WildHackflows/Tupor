// 完成度统计的读侧计算（spec §11 的 P4「统计」那一格；spec §10 说日历与统计都在 P4）。
// 与 views.ts 同一条纪律：纯函数、只吃内存里的行数组、日界按用户自己的 IANA 时区算。
import { composeWallInTz, dayKeyInTz, endOfDayInTz, startOfDayInTz, wallPartsInTz } from './time.js'
import { sidebarCounts, type ViewInput } from './views.js'

export interface DayCount {
  /** `YYYY-MM-DD`（该时区的日历日） */
  key: string
  /** 那一天完成的条数（`done_at` 落在这一天的未删除行） */
  done: number
  /** 那一天到期的条数（`due_at` 落在这一天，含已完成与未完成 —— 日历上那一天有几件事） */
  due: number
}

export interface ListCount {
  id: string
  name: string
  /** 未完成条数：**直接取 `sidebarCounts().lists`**，不在这里另数一遍（同一份数据两处口径迟早分叉）。 */
  open: number
  /** 已完成的未删除行数 */
  done: number
  /** 未完成且已过期的条数 */
  overdue: number
}

export interface CompletionStats {
  /** 最近 `windowDays` 个当地日，索引 0 = 最早，最后一格 = 今天 */
  days: DayCount[]
  doneTotal: number
  openTotal: number
  overdueTotal: number
  dueToday: number
  /** 未完成且没写截止日的条数 —— 界面把它单独列出来，因为"没说什么时候做"不是"今天要做"。 */
  noDue: number
  /**
   * 连续完成天数：从**今天或昨天**往回数，直到某一天完成数为 0。
   * 允许"今天还没做"这一格（否则早上打开应用看到的是 0，而昨天那一长串又确实存在，两种说法都别扭）。
   */
  streak: number
  busiest: DayCount | null
  byList: ListCount[]
}

/** 默认窗口 30 天：一屏柱状图放得下，也够看出一条趋势不是周末效应。 */
export const STATS_WINDOW_DAYS = 30

/**
 * 统计口径三条，逐条有用例：
 * ① **只算未删除的行**（墓碑属于回收站那一屏，混进来"完成总数"就会把用户删掉的东西算成成就）。
 * ② **没有"新增趋势"这一格**：`tasks` 表里没有 `created_at` 列（spec §5 那张表就是权威），
 *    `client_updated_at` 每次编辑都会被抬，拿它当创建时刻画出来的是一条假的上升曲线。
 *    要这一格得先给行模型加一列并同步三端，属下一期的事。
 * ③ 逾期判据与 `views.ts` 的 `overdueTasks` 同一句（严格早于今日 00:00），不写成 `due_at < now` ——
 *    那样"今天但已过点"会被算成逾期，而它在今日屏上还活着，两屏当场打脸。
 */
export function completionStats(v: ViewInput, windowDays: number = STATS_WINDOW_DAYS): CompletionStats {
  const todayStart = startOfDayInTz(v.now, v.tz)
  const todayEnd = endOfDayInTz(todayStart, v.tz)
  const todayKey = dayKeyInTz(v.now, v.tz)

  const days: DayCount[] = []
  const byKey = new Map<string, DayCount>()
  const today = wallPartsInTz(v.now, v.tz)
  for (let back = windowDays - 1; back >= 0; back--) {
    // 当地日历日往前数：先取今天的**当地**年月日，再让 Date.UTC 自己处理跨月跨年与闰年。
    // 不用 `todayStart - back*24h` 那种累加（在夏令时那两天会走偏一小时）。
    // 也不能"组成一个 UTC 零点再 startOfDayInTz 归一次"：在 UTC−12 那种时区里，
    // 当地 4 号 00:00 组成的 UTC 瞬间是 4 号 12:00，而当地 3 号 12:00 才对应它 —— 归一次日界就少一天
    // （实测：窗口最后一天给成 10-03 而不是 10-04）。composeWallInTz 直接给的就是那一天的当地 00:00。
    const shifted = new Date(Date.UTC(today.y, today.mo - 1, today.d - back))
    const start = composeWallInTz({ y: shifted.getUTCFullYear(), mo: shifted.getUTCMonth() + 1, d: shifted.getUTCDate(), hh: 0, mi: 0, ss: 0 }, v.tz)
    const key = dayKeyInTz(start, v.tz)
    const cell: DayCount = { key, done: 0, due: 0 }
    byKey.set(key, cell)
    days.push(cell)
  }

  const counts = sidebarCounts(v)
  const listRows = v.lists.filter((l) => l.deleted_at === null && l.archived_at === null)
  const doneByList = new Map<string, number>()
  const overdueByList = new Map<string, number>()
  let doneTotal = 0
  let openTotal = 0
  let overdueTotal = 0
  let dueToday = 0
  let noDue = 0

  for (const t of v.tasks) {
    if (t.deleted_at !== null) continue
    // 「那天有几件事」= 到期落在当天的**未删除**行，完成与否都算 —— 与日历格子的 `due` 同一个口径。
    const dueCell = t.due_at === null ? undefined : byKey.get(dayKeyInTz(t.due_at, v.tz))
    if (dueCell !== undefined) dueCell.due += 1
    const done = t.done_at !== null
    if (done) {
      doneTotal += 1
      const cell = t.done_at === null ? undefined : byKey.get(dayKeyInTz(t.done_at, v.tz))
      if (cell !== undefined) cell.done += 1
      doneByList.set(t.list_id, (doneByList.get(t.list_id) ?? 0) + 1)
    } else {
      openTotal += 1
      if (t.due_at === null) noDue += 1
      else {
        if (t.due_at >= todayStart && t.due_at < todayEnd) dueToday += 1
        if (t.due_at < todayStart) {
          overdueTotal += 1
          overdueByList.set(t.list_id, (overdueByList.get(t.list_id) ?? 0) + 1)
        }
      }
    }
  }

  // 连续天数：窗口是算出来的那几天，更早的完成不参与（也就不可能"永远不断"）。
  const todayDone = byKey.get(todayKey)?.done ?? 0
  let cursor = todayDone > 0 ? 0 : 1
  let streak = 0
  while (cursor < days.length) {
    const cell = days[days.length - 1 - cursor]
    if (cell === undefined || cell.done === 0) break
    streak += 1
    cursor += 1
  }

  let busiest: DayCount | null = null
  for (const cell of days) if (cell.done > 0 && (busiest === null || cell.done > busiest.done)) busiest = cell

  const byList: ListCount[] = listRows.map((l) => ({
    id: l.id, name: l.name, open: counts.lists[l.id] ?? 0,
    done: doneByList.get(l.id) ?? 0, overdue: overdueByList.get(l.id) ?? 0,
  }))

  return { days, doneTotal, openTotal, overdueTotal, dueToday, noDue, streak, busiest, byList }
}

/** 柱状图的高度比例（界面自己算像素会写出两种法）。窗口内一天都没完成时全部给 0。 */
export function doneRatio(stats: CompletionStats): number[] {
  const peak = stats.days.reduce((m, d) => Math.max(m, d.done), 0)
  return stats.days.map((d) => (peak === 0 ? 0 : d.done / peak))
}
