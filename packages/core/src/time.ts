// "今日"视图的日界一律按用户自己的 IANA 时区算，绝不用机器时区：
// 偏移只从 Intl 取，硬编码 +8 之类的写法在夏令时、半小时时区上都会算错。
import type { Task } from './types.js'

const DAY = 24 * 3600_000

/**
 * `Intl.DateTimeFormat` 的构造缓存 —— 2026-12-17 补，**这是本文件唯一的性能关键点**。
 *
 * 现场（`tools/zz-bench.mjs`，500 条日程、42 格月历、Asia/Shanghai）：
 * 日历屏一帧要 156 **秒**，其中 99% 花在 `tzOffsetMs` 反复 `new Intl.DateTimeFormat(…)` 上。
 * 实测构造一次比复用它慢 **14.7 倍**（20000 次换算：2670ms → 182ms）。
 *
 * 为什么以前没暴露：`monthGrid` 逐格算日界时，一个月份视图只调 ~42 次；而日程那条链路
 * （`eventsOnDay` → `dayKeysOfEvent`）对**每条日程的每一天**都要调一次，500 条 × 42 格
 * 就是两万次 —— 量级差三个数量级，同一个函数在两条路上是"完全够用"与"界面卡死"的差别。
 *
 * 缓存键是 `safeTz()` 归一化之后的时区名（非法名统一落到 `'UTC'`，所以 `'Bogus/Zone'`
 * 与 `'UTC'` 共用同一个 formatter，不会无限长）。`Intl.DateTimeFormat` 是不可变对象，
 * 跨调用复用不改变任何输出 —— 这一点由既有的 `time.test.ts` / `calendar.test.ts` 全量钉着。
 *
 * 两档分开存（`OFFSET_FMT` / `DAY_FMT`）而不是共用一个：两者的 options 不同
 * （一个要时分秒、一个只要年月日），共用一个会让日界那一路多解析三个字段。
 */
const OFFSET_FMT = new Map<string, Intl.DateTimeFormat>()
const DAY_FMT = new Map<string, Intl.DateTimeFormat>()
const CLOCK_FMT = new Map<string, Intl.DateTimeFormat>()

function safeTz(tz: string): string {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz })
    return tz
  } catch {
    return 'UTC'
  }
}

/** 取（必要时建）偏移用的 formatter。键是归一化后的时区名，见上面 `OFFSET_FMT` 的说明。 */
function offsetFormatter(tz: string): Intl.DateTimeFormat {
  const zone = safeTz(tz)
  let f = OFFSET_FMT.get(zone)
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
    OFFSET_FMT.set(zone, f)
  }
  return f
}

/** 取（必要时建）日键用的 formatter（只要年月日）。 */
function dayFormatter(tz: string): Intl.DateTimeFormat {
  const zone = safeTz(tz)
  let f = DAY_FMT.get(zone)
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' })
    DAY_FMT.set(zone, f)
  }
  return f
}

/**
 * 取（必要时建）「几点几分」用的 formatter（`formatDueLabel` 那一句）。
 *
 * `hourCycle: 'h23'` 是**必须**写死的：`hour12: false` 在 V8 的 zh-CN 上会解析成 h24，
 * 本地午夜就被渲染成给用户看的 "24:00"（见 `formatDueLabel` 里那段注释）。
 * 缓存键同样是归一化后的时区名，所以非法名不会撑大这张表。
 */
function clockFormatter(tz: string): Intl.DateTimeFormat {
  const zone = safeTz(tz)
  let f = CLOCK_FMT.get(zone)
  if (f === undefined) {
    f = new Intl.DateTimeFormat('zh-CN', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    CLOCK_FMT.set(zone, f)
  }
  return f
}

/** 该时刻的时区偏移（毫秒，正数表示 UTC 以东）。 */
export function tzOffsetMs(instant: number, tz: string): number {
  const p = offsetFormatter(tz).formatToParts(new Date(instant))
  const g = (t: string) => Number(p.find((x) => x.type === t)?.value ?? 0)
  const asUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second'))
  return asUtc - Math.floor(instant / 1000) * 1000
}

/** 把 instant 归到该时区自然日的 00:00（返回 UTC 毫秒）。两次修正以处理 DST 边界。 */
export function startOfDayInTz(instant: number, tz: string): number {
  const zone = safeTz(tz)
  const shifted = new Date(instant + tzOffsetMs(instant, zone))
  const y = shifted.getUTCFullYear(), m = shifted.getUTCMonth(), d = shifted.getUTCDate()
  let guess = Date.UTC(y, m, d) - tzOffsetMs(Date.UTC(y, m, d), zone)
  if (dayKeyInTz(guess, zone) !== dayKeyInTz(instant, zone)) {
    guess += guess > instant ? -3600_000 : 3600_000
    guess = Date.UTC(y, m, d) - tzOffsetMs(instant, zone)
  }
  return guess
}

export function dayKeyInTz(instant: number, tz: string): string {
  return dayFormatter(tz).format(new Date(instant))
}

export function endOfDayInTz(instant: number, tz: string): number {
  const zone = safeTz(tz)
  // 起点 +24h 在夏令时回转那天仍落在同一天里（那天当地满 25 小时），会被再截回原起点、得到长度 0 的区间。
  // +36h 必定进入"次日"（当地日长只会是 22~26 小时），再截一次日界就是次日 00:00（开区间的右端）。
  return startOfDayInTz(startOfDayInTz(instant, zone) + DAY + 12 * 3600_000, zone)
}

// —— 墙钟分量与它的合成 ——————————————————————————————————————
// 「按当地墙钟推进 N 天 / N 个月」这件事，重复任务与快速添加的日期语法糖都要做。
// 分量与合成只留这一份实现：两处各写一套迟早对同一个墙钟串算出两个 UTC 瞬间
// （与 validation.ts 的"规则只写一遍"是同一个理由）。

export interface WallParts { y: number; mo: number; d: number; hh: number; mi: number; ss: number }

/**
 * instant → 该时区的当地墙钟分量。**秒对齐**：`tzOffsetMs` 本来就把时刻截到整秒（它内部
 * `Math.floor(instant/1000)*1000`），亚秒在「这是哪天几点」这个问题里没有语义；
 * 带上它只会让每次合成多一个可能差 999ms 的比较值。
 */
export function wallPartsInTz(instant: number, tz: string): WallParts {
  const asUtc = Math.floor(instant / 1000) * 1000 + tzOffsetMs(instant, tz)
  const d = new Date(asUtc)
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), hh: d.getUTCHours(), mi: d.getUTCMinutes(), ss: d.getUTCSeconds() }
}

/**
 * 墙钟分量 → UTC 毫秒。两趟法：先用「当作 UTC 的那一瞬」的偏移猜一次，再用猜出来的那一瞬的偏移校一次。
 * DST 两条边的口径与 `apps/web/src/lib/due.ts:80-92` 逐字一致 ——
 * 春季跳表那个**不存在**的墙钟取跳表之后那段偏移，秋季回拨**重复**的墙钟取第一次出现。
 */
export function composeWallInTz(w: WallParts, tz: string): number {
  const naive = Date.UTC(w.y, w.mo - 1, w.d, w.hh, w.mi, w.ss)
  return naive - tzOffsetMs(naive - tzOffsetMs(naive, tz), tz)
}

export function isOverdue(task: Pick<Task, 'due_at' | 'done_at'>, now: number): boolean {
  return task.due_at !== null && task.done_at === null && task.due_at < now
}

// dayKeyInTz 的产物固定是 'YYYY-MM-DD'；Date.UTC 的月份是 0 基，必须 -1，否则跨月比较会多算一天。
function dayNumber(key: string): number {
  const [y, mo, d] = key.split('-')
  return Date.UTC(Number(y), Number(mo) - 1, Number(d))
}

export function formatDueLabel(
  due_at: number | null,
  all_day: boolean,
  now: number,
  tz: string,
): { text: string; tone: 'none' | 'today' | 'overdue' | 'future' } {
  if (due_at === null) return { text: '', tone: 'none' }
  const today = dayKeyInTz(now, tz)
  const dueDay = dayKeyInTz(due_at, tz)
  // hourCycle 必须写死 'h23'：`hour12: false` 在 V8 的 zh-CN 上会解析成 h24，
  // 本地午夜就被渲染成给用户看的 "24:00"。
  // formatter 走缓存（`CLOCK_FMT`，与 `offsetFormatter` 同一条理由）：这个函数**每一行任务都调一次**，
  // 而 `TaskList` 一屏几十行、每行还各自重渲染 —— 每次新建一个 `Intl.DateTimeFormat` 是实打实的掉帧来源。
  const time = clockFormatter(tz).format(new Date(due_at))
  const days = Math.round((dayNumber(dueDay) - dayNumber(today)) / DAY)
  if (due_at < now && days !== 0) return { text: days === -1 ? '昨天' : days === -2 ? '前天' : `${-days} 天前`, tone: 'overdue' }
  if (days === 0) return { text: all_day ? '今天' : `今天 ${time}`, tone: 'today' }
  if (days === 1) return { text: all_day ? '明天' : `明天 ${time}`, tone: 'future' }
  if (days === 2) return { text: all_day ? '后天' : `后天 ${time}`, tone: 'future' }
  const wd = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][new Date(due_at + tzOffsetMs(due_at, tz)).getUTCDay()]
  return { text: all_day ? `${dueDay.slice(5).replace('-', '/')} ${wd}` : `${dueDay.slice(5).replace('-', '/')} ${time}`, tone: 'future' }
}
