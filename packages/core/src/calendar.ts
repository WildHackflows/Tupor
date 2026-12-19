// 日历月视图的读侧计算（specs/2026-10-03 §1 之外新增的一格：spec §11 把「日历视图」列在 P4）。
// 与 views.ts 同一条纪律：纯函数、只吃内存里的行数组、日界一律按用户自己的 IANA 时区算。
import { dayKeyInTz, endOfDayInTz, startOfDayInTz, wallPartsInTz, composeWallInTz } from './time.js'
import { sortTasks, type ViewInput } from './views.js'
import type { Task } from './types.js'

/**
 * 一天的格子。
 *
 * `due` 含**已完成**的那几条（日历要能看出"那天做过"，界面上划掉显示），
 * `open` 是其中的未完成条数（格子里那个数字）。判据与 `views.ts` 的 `live()` 同一套：
 * 墓碑行一个都不进（`deleted_at !== null` 直接滤掉，回收站那一屏由 `trashTasks` 负责）。
 */
export interface CalendarDay {
  key: string
  start: number
  end: number
  /** 这个格子是否属于锚点那个月：网格会把首尾补满整周，补位格要能被界面灰掉。 */
  inMonth: boolean
  isToday: boolean
  due: Task[]
  open: number
}

/** 中文日历的习惯：**周一开头**（不是美式周日开头）。界面画表头时直接用它，别另写一份。 */
export const WEEK_LABELS = ['一', '二', '三', '四', '五', '六', '日'] as const

const daysInMonth = (y: number, mo1: number): number => new Date(Date.UTC(y, mo1, 0)).getUTCDate()

/** 该瞬间所在当地日的星期几（0=周日，与 `Date.getUTCDay` 同基）。 */
function weekdayInTz(instant: number, tz: string): number {
  const w = wallPartsInTz(instant, tz)
  return new Date(Date.UTC(w.y, w.mo - 1, w.d)).getUTCDay()
}

/**
 * 锚点那一月的网格：从"包含 1 号的那一周的周一"起到"包含月末的那一周的周日"止，逐日一格。
 *
 * 三条实现口径：
 * ① **日界只从 `tz` 取**（与 `time.ts` 那句"机器时区没有发言权"同源），且每一格自己算 `startOfDayInTz`，
 *    不是"上一格 +24h"—— 那样在夏令时那两天会累计出 1 小时偏差，跨月的格子会整体错一天。
 * ② 一天一条任务都不会丢也不重复：分桶的键是 `dayKeyInTz(due_at, tz)`，与格子的 `key` 同一个函数算出来的，
 *    所以「正好落在右端点 `end` 上」的那条自然进**次日**那一格（半开区间，与 `todayTasks` 同一口径）。
 * ③ 带重复规则的任务在日历上**只出现在它的下一次发生那天** —— 行里存的 `due_at` 就是下一次，
 *    把它展开成未来一长串需要另一套读侧投影，而 spec §16 排除了"循环提醒的多规则引擎"，这里不越那条线。
 */
export function monthGrid(v: ViewInput, anchor: number = v.now): CalendarDay[] {
  const zone = v.tz
  const a = wallPartsInTz(anchor, zone)
  const monthStart = composeWallInTz({ y: a.y, mo: a.mo, d: 1, hh: 0, mi: 0, ss: 0 }, zone)
  const monthLast = composeWallInTz({ y: a.y, mo: a.mo, d: daysInMonth(a.y, a.mo), hh: 0, mi: 0, ss: 0 }, zone)

  // 周一开头：Sunday(0) 要往前退 6 天，Monday(1) 退 0 天。
  const lead = (weekdayInTz(monthStart, zone) + 6) % 7
  const gridFirst = composeWallInTz({ y: a.y, mo: a.mo, d: 1 - lead, hh: 0, mi: 0, ss: 0 }, zone)

  // 一次分桶，之后逐格查表：任务可能上万条（QUOTA.tasks = 20000），
  // 每格重扫一遍全表是 42 × 20000 次比较，一个月份视图就该卡了。
  const bucket = new Map<string, Task[]>()
  for (const t of v.tasks) {
    if (t.deleted_at !== null || t.due_at === null) continue
    const key = dayKeyInTz(t.due_at, zone)
    const list = bucket.get(key)
    if (list === undefined) bucket.set(key, [t])
    else list.push(t)
  }
  const todayKey = dayKeyInTz(v.now, zone)

  const out: CalendarDay[] = []
  // 游标用"日序号"推进（Date.UTC 自己处理跨月与闰年），不用 +86400000 累加 —— 后者在
  // 23/25 小时的那两天会走偏，与 repeat.ts 里 `nextOccurrence` 的同一处理由。
  // 末尾要补满**包含月末的那一周**（不是停在月末那天），否则界面画到最后一行会缺一截、
  // 每周七列的表头与格子也会整体错位。
  const tail = 6 - ((weekdayInTz(monthLast, zone) + 6) % 7)
  const cells = lead + daysInMonth(a.y, a.mo) + tail
  const first = wallPartsInTz(gridFirst, zone)
  for (let i = 0; i < cells; i++) {
    const shifted = new Date(Date.UTC(first.y, first.mo - 1, first.d + i))
    const parts = { y: shifted.getUTCFullYear(), mo: shifted.getUTCMonth() + 1, d: shifted.getUTCDate(), hh: 0, mi: 0, ss: 0 }
    const start = startOfDayInTz(composeWallInTz(parts, zone), zone)
    const end = endOfDayInTz(start, zone)
    const key = dayKeyInTz(start, zone)
    const due = (bucket.get(key) ?? []).slice().sort(sortTasks)
    out.push({
      key, start, end,
      inMonth: parts.y === a.y && parts.mo === a.mo,
      isToday: key === todayKey,
      due,
      open: due.filter((t) => t.done_at === null).length,
    })
  }
  return out
}

/** 锚点那一月的年月标签（`2026 年 10 月`），界面不自己拼格式，免得两屏写出两种。 */
export function monthLabel(instant: number, tz: string): string {
  const w = wallPartsInTz(instant, tz)
  return `${w.y} 年 ${w.mo} 月`
}

/** 该瞬间往前/往后 `n` 个**月**的锚点（保持"日"不变并按目标月钳位，与 repeat.ts 的月步进同一条规则）。 */
export function shiftMonth(instant: number, months: number, tz: string): number {
  const w = wallPartsInTz(instant, tz)
  const total = w.y * 12 + (w.mo - 1) + months
  const y = Math.floor(total / 12)
  const mo = (total % 12) + 1
  const d = Math.min(w.d, daysInMonth(y, mo))
  // 锚点必须落在**那一天之内**而不是当月 00:00：否则用户 31 号看 1 月、翻到 2 月再翻回 1 日，
  // 再翻回来看的就是"这一月的第一天"而不是他原来站着的那一天，日期高亮会自己跳走。
  return composeWallInTz({ y, mo, d, hh: w.hh, mi: w.mi, ss: w.ss }, tz)
}

/**
 * 把 `from` 那一刻的**当地墙钟时刻**（几点几分几秒）搬到 `day` 所在的那一天，返回新的瞬间。
 * 日历上"把任务拖到另一格"唯一的算术就是这一句。
 *
 * 守的是时刻而不是"相距多少毫秒"：21:30 的事拖到明天还是 21:30。按毫秒差搬的话，跨夏令时那两天
 * 会把它变成 20:30 或 22:30 —— 界面上完全看不出不对，只有到点提醒（P2）响起来时才被发现。
 *
 * 第二个参数只取它所在的**那一天**（给它当天 00:00 与给它当天 23:00 结果相同）：调用方传
 * `CalendarDay.start` 也好、传格子里任意一刻也好，算术只跟日历日有关。
 * 目标那天不存在这个墙钟时刻（春季跳表）或有两次（秋季回拨）时，落点交给 `composeWallInTz`
 * 的两趟法定死：不存在的往跳表之后落，重复的取第一次 —— 与重复任务的月/年步进同一条规则，
 * 两处不各判一次。
 */
export function sameWallTimeOnDay(from: number, day: number, tz: string): number {
  const clock = wallPartsInTz(from, tz)
  const target = wallPartsInTz(day, tz)
  return composeWallInTz({ ...target, hh: clock.hh, mi: clock.mi, ss: clock.ss }, tz)
}
