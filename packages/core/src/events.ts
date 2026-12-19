// 日程的读侧投影与「该写回系统日历什么」的纯计算（CalDAV / Nextcloud，2026-12-16）。
//
// 与 `views.ts` / `calendar.ts` 同一套纪律：纯函数、日界只按传入 tz 算、墓碑一个都不进。
// 界面不自己数行 —— 日历屏把「任务」与「日程」合流显示时，两边的分桶必须出自同一句日界，
// 否则同一场会在一格里、它的提醒在另一格里。
import type { CalendarEvent } from './types.js'
import { dayKeyInTz, startOfDayInTz } from './time.js'

/** 一条日程在某一格上占的日键集合（跨天日程会占多格）。 */
export function dayKeysOfEvent(e: CalendarEvent, tz: string): string[] {
  if (e.deleted_at !== null) return []
  const end = e.end_at ?? e.start_at
  const first = startOfDayInTz(e.start_at, tz)
  // 全天日程的 `end_at` 是「次日 00:00」（iCalendar 的半开区间口径），所以终点要减 1 毫秒再取日，
  // 否则一场 8/1 的全天日程会同时占住 8/1 与 8/2 两格。
  // `Math.max(…, e.start_at)` 兜的是"结束早于开始"这种脏数据（校验器会拒，但库里可能躺着旧行）：
  // 不兜的话 `last < first`，下面的循环一次都不跑，返回空数组 —— 那条日程会从界面上凭空消失。
  const last = startOfDayInTz(Math.max(end - 1, e.start_at), tz)
  const keys: string[] = []
  // 逐格推进而不是 `+86400000`：夏令时那两天不是 24 小时，按毫秒加会少算或多算一格
  // （与 `calendar.ts` 的 `monthGrid` 逐格算日界是同一条理由）。
  //
  // 推进量取 25 小时**并**在下一轮重新归一化到日界：25 小时保证无论那一天是 23/24/25 小时，
  // 落点都严格进入**次日**；而 `startOfDayInTz` 再把它拉回那一天的 00:00。两者缺一：
  // 只用 `+86400000` 时，秋季回拨那天（25 小时）会停在同一天的 23:00、归一化后回到**原地**，
  // 循环永远出不去；只用 24 小时同理在春季跳表那天（23 小时）多跳一格。
  let guard = 0
  for (let at = first; at <= last && guard < 400; guard += 1) {
    const key = dayKeyInTz(at, tz)
    if (keys[keys.length - 1] !== key) keys.push(key)
    at = startOfDayInTz(at + 25 * 3600_000, tz)
  }
  return keys
}

/** 某一天该显示的日程，按开始时刻升序。`key` 是 `dayKeyInTz` 的产物（`YYYY-MM-DD`）。 */
export function eventsOnDay(events: readonly CalendarEvent[], key: string, tz: string): CalendarEvent[] {
  return events
    .filter((e) => dayKeysOfEvent(e, tz).includes(key))
    .sort((a, b) => a.start_at - b.start_at || a.id.localeCompare(b.id))
}

/**
 * 一屏（或一次同步）要反复问「这一天有哪些日程」时用的**一次分桶**。
 *
 * 为什么需要它（2026-12-17，实测）：`eventsOnDay` 每调一次都要把**每一条**日程的日键重算一遍，
 * 而日历屏对 42 格各调两次（`v-if` 与 `:data-events`）、外加 `monthEventCount` 再一遍 ——
 * 500 条日程时一帧 **156 秒**（`tools/zz-bench.mjs` 的读数）。分桶之后同一份数据是
 * 「500 次 `dayKeysOfEvent` + 84 次查表」，实测 0.93s + 0.04ms。
 *
 * 口径与 `eventsOnDay` **逐条相同**（同一条 `dayKeysOfEvent`、同一个排序键），所以两个函数的答案
 * 永远一致 —— 这一点由 `events.test.ts` 的「分桶与逐日查同源」钉着：它拿同一批数据两种算法各算一遍，
 * 要求逐格相等。视图侧不许自己再写一份分桶（那就是第二个家）。
 *
 * 返回的 `Map` 只含**有日程的那几天**；查不到就是空数组（调用方不用先判 `has`）。
 * 桶里的数组已经排好序，且**不可变**：调用方改它就是改这一份共享结果。
 */
export function indexEventsByDay(events: readonly CalendarEvent[], tz: string): Map<string, CalendarEvent[]> {
  const out = new Map<string, CalendarEvent[]>()
  for (const e of events) {
    for (const key of dayKeysOfEvent(e, tz)) {
      const list = out.get(key)
      if (list === undefined) out.set(key, [e])
      else list.push(e)
    }
  }
  const byStart = (a: CalendarEvent, b: CalendarEvent): number => a.start_at - b.start_at || a.id.localeCompare(b.id)
  for (const list of out.values()) list.sort(byStart)
  return out
}

/** `indexEventsByDay` 的查表单格：没有日程的那天给**共享的空数组**（省掉每格一个 `[]`）。 */
const NO_EVENTS: readonly CalendarEvent[] = Object.freeze([]) as readonly CalendarEvent[]

export function eventsOnDayFromIndex(index: ReadonlyMap<string, CalendarEvent[]>, key: string): readonly CalendarEvent[] {
  return index.get(key) ?? NO_EVENTS
}

/** 未来 `horizonDays` 天内的日程（含今天），供侧栏/小组件那类"最近有什么"的读法用。 */
export function upcomingEvents(events: readonly CalendarEvent[], now: number, tz: string, horizonDays = 14): CalendarEvent[] {
  const from = startOfDayInTz(now, tz)
  const until = from + horizonDays * 24 * 3600_000
  return events
    .filter((e) => e.deleted_at === null && e.start_at >= from && e.start_at < until)
    .sort((a, b) => a.start_at - b.start_at || a.id.localeCompare(b.id))
}

/**
 * 「这条日程该不该写回系统日历」的唯一判据。
 *
 * `source === 'local'` 的只在 Tupor 里存在，写回等于凭空往用户的 Nextcloud 日历里塞一条他没建过的；
 * `caldav` 的是从系统日历读回来的镜像，改它必须写回 `CalendarContract` 让 DAVx⁵ 转成 CalDAV PUT。
 * 墓碑不写回（删除由 `deleteEvent` 那条路径单独处理，它不是一次"更新"）。
 */
export function shouldWriteBack(e: CalendarEvent): boolean {
  return e.deleted_at === null && e.source === 'caldav'
}

/**
 * 一条日程的"跨天"判据 —— 界面用它决定要不要在格子上画一个 `↔` 记号。
 * 用日键而不是毫秒差：夏令时那天 23 小时的"同一天"不能被算成跨天。
 */
export function spansMultipleDays(e: CalendarEvent, tz: string): boolean {
  return dayKeysOfEvent(e, tz).length > 1
}
