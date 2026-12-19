// `tasks.repeat_rule` / `tasks.repeat_from` 两列从 P1 起就进表、进 `ALLOWED_COLUMNS`、被同步整行搬运，
// 但没有任何一处解释过它们（spec §11 把「重复任务」整格划给 P4）。这里就是那**唯一**的解释处：
// 语法、发生算法与中文文案只写一遍，web 写入口、server 的 push 校验与将来的桌面/安卓壳读的都是这一份 ——
// 两端各写一套迟早算出不同的「下一次」，与 validation.ts 共用同一份规则是同一个理由。
import { composeWallInTz, wallPartsInTz, type WallParts } from './time.js'

export type RepeatUnit = 'd' | 'w' | 'm' | 'y'
export interface RepeatRule { interval: number; unit: RepeatUnit }

/**
 * 语法只有这一种形状，间隔 **1..999、不接受前导零**，单位只收小写。
 *
 * 这三件事**全部由这条正则执法**，代码里不再判第二遍：`every:01:d` 与 `every:9999:d` 连匹配都过不去，
 * 于是它们不可能与 `every:1:d`、`every:999:d` 在同一张表里表示同一件事 —— 跨设备比较、按规则筛行才可比。
 * （两处"再判一遍"都被变异实测证明是等价死码：一次是「序列化结果逐字等于输入」，
 * 一次是 `interval > 999` 那句数字判据 —— 摘掉任一条全绿，都已撤掉，不许当判据。）
 * 界面（TaskEditor 的下拉、QuickAdd 的语法糖）交回的也是这一份规范形。
 */
const GRAMMAR = /^every:([1-9][0-9]{0,2}):([dwmy])$/

const DAY_MS = 86_400_000
const STEP_DAYS = { d: 1, w: 7 } as const
const UNIT_TEXT = { d: '天', w: '周', m: '月', y: '年' } as const

/** 编辑器与语法糖共用的档位（spec §11 的「重复任务」只要求这几档；`2:w` 是「每两周」）。 */
export const REPEAT_PRESETS = ['every:1:d', 'every:1:w', 'every:2:w', 'every:1:m', 'every:1:y'] as const

export function parseRepeatRule(raw: unknown): RepeatRule | null {
  if (typeof raw !== 'string') return null
  const hit = GRAMMAR.exec(raw)
  if (hit === null) return null
  return { interval: Number(hit[1]), unit: hit[2] as RepeatUnit }
}

export function formatRepeatRule(rule: RepeatRule): string {
  return `every:${rule.interval}:${rule.unit}`
}

/** 规范形（非法给 `null`，由调用方决定是判红还是跳过）。 */
export function normalizeRepeatRule(raw: unknown): string | null {
  const rule = parseRepeatRule(raw)
  return rule === null ? null : formatRepeatRule(rule)
}

/** 给人看的那一句（每天 / 每2周 / 每月 / 每5年）。读不懂的串给空串，显示侧一律 `v-if` 掉。 */
export function repeatRuleLabel(raw: unknown): string {
  const rule = parseRepeatRule(raw)
  if (rule === null) return ''
  return `每${rule.interval === 1 ? '' : rule.interval}${UNIT_TEXT[rule.unit]}`
}

// —— 发生算法 ——————————————————————————————————————————————
// 一切推进都在「该时区的当地墙钟」上做，机器时区在这里零发言权：
// 取分量只用 tzOffsetMs（core 唯一的那份秒级偏移，含 safeTz 兜底），合成用与
// `apps/web/src/lib/due.ts:80-92` 相同的两趟法 —— 于是「每天 09:00」跨夏令时那天仍是当地 09:00，
// 而不会跟着 UTC 偏移漂一小时；不存在的墙钟取跳表之后、重复的墙钟取第一次出现，与那条用例钉的口径一致。

/** `mo1` 是 1 基月份；`Date.UTC(y, mo1, 0)` 就是该月最后一天的毫秒。 */
const daysInMonthUtc = (y: number, mo1: number): number => new Date(Date.UTC(y, mo1, 0)).getUTCDate()

/** 从锚点走 `k`（>=1）步的那一次发生时刻。`d`/`w` 走天数，`m`/`y` 走月份序号并钳日。 */
function occurrenceAt(anchor: WallParts, k: number, rule: RepeatRule, tz: string): number {
  if (rule.unit === 'd' || rule.unit === 'w') {
    // 日历推进在 UTC 框架里做（`Date.UTC` 自己处理跨月跨年），只为了拿到目标年月日；
    // 真正的时刻由 composeWallInTz 按 tz 合成，所以这段不会碰夏令时。
    const shifted = new Date(Date.UTC(anchor.y, anchor.mo - 1, anchor.d + k * rule.interval * STEP_DAYS[rule.unit]))
    return composeWallInTz({ y: shifted.getUTCFullYear(), mo: shifted.getUTCMonth() + 1, d: shifted.getUTCDate(), hh: anchor.hh, mi: anchor.mi, ss: anchor.ss }, tz)
  }
  const total = anchor.y * 12 + (anchor.mo - 1) + k * rule.interval * (rule.unit === 'y' ? 12 : 1)
  const y = Math.floor(total / 12)
  const mo = (total % 12) + 1
  // 钳位在锚点上做，不在上一次发生上做：锚在 1/31 的每月是 2/28 → 3/31 → 4/30，
  // 一旦拿「上一被钳到 28」当基准，整条序列就漂成「每月 28 日」了。这就是 repeat_from 存在的理由。
  return composeWallInTz({ y, mo, d: Math.min(anchor.d, daysInMonthUtc(y, mo)), hh: anchor.hh, mi: anchor.mi, ss: anchor.ss }, tz)
}

/**
 * 严格晚于 `after` 的**第一次**发生时刻（UTC 毫秒）。`anchor` = `repeat_from`（整条链常数）。
 *
 * 调用方给的 `after` 是 `max(被完成那行的 due_at, 当下)`：离线一周再勾掉「每天」那条，
 * 得到的是明天的那一次，而不是连着补七条 —— 补历史会把「今日」屏做成道歉信，也不是主流实现的口径。
 *
 * `after` **早于锚点**（用户把截止日改回锚点之前）时也只朝前走：两处估算都夹了 `Math.max(1, …)`，
 * 少了那一夹就会算出 `k` 为负、把「下一次」发到锚点之前的日期上去。
 *
 * `k` 由日差/月差直接估（`floor(diff/step)+1` 保证目标日或目标月严格晚于 `after` 所在的那天/那月），
 * 再按钳位的需要最多**回退**一步；不是无界循环。
 */
export function nextOccurrence(o: { anchor: number; rule: RepeatRule; tz: string; after: number }): number {
  const { anchor, rule, tz, after } = o
  const a = wallPartsInTz(anchor, tz)
  const now = wallPartsInTz(after, tz)
  let k: number
  if (rule.unit === 'd' || rule.unit === 'w') {
    const step = rule.interval * STEP_DAYS[rule.unit]
    const diffDays = Math.round((Date.UTC(now.y, now.mo - 1, now.d) - Date.UTC(a.y, a.mo - 1, a.d)) / DAY_MS)
    k = Math.max(1, Math.floor(diffDays / step) + 1)
  } else {
    const step = rule.interval * (rule.unit === 'y' ? 12 : 1)
    const diffMonths = (now.y - a.y) * 12 + (now.mo - a.mo)
    k = Math.max(1, Math.floor(diffMonths / step) + 1)
  }
  let at = occurrenceAt(a, k, rule, tz)
  // 只回退、不前进：估算式给的 `k` 满足 `k*step > diff`，所以**目标日（或目标月）本身就严格晚于 `after` 所在的那天/那月**，
  // 而锚点墙钟只会把发生时刻挪在该日/该月之内 —— 「往前补一步」那条循环永远走不到（变异实测摘掉它全绿，是等价死码，已撤）。
  // 真正会偏的是另一侧：`m`/`y` 的钳位把发生时刻往回拉进本月之内，于是估算可能多算一步，这里最多退一步。
  while (k > 1) {
    const prev = occurrenceAt(a, k - 1, rule, tz)
    if (prev <= after) break
    k -= 1
    at = prev
  }
  return at
}

// —— 发生行的身份 ————————————————————————————————————————————
// 名字派生的确定性 id：同一（系列行, 发生时刻）在任何设备上算出同一串。
// 现场：两台设备在一轮同步之前各自勾掉了同一次，随机 id 会让两边各生成一条新任务，
// 而用户的「下一次」凭空变成两条、且永远收不回来（spec §5 的 LWW 是整行的，认不了"内容相同的两行"）。
// 确定性 id 让它们撞成同一格，LWW 收敛成一条。

/** FNV-1a 32 位。**不是密码学哈希**，只当命名空间键用 —— 这里要防的是"两次独立计算给出两个不同值"，不是防伪造。 */
function fnv1a(s: string, seed: number): number {
  let h = seed >>> 0
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

const WORD_SEEDS = [0x811c9dc5, 0x01000193, 0x9e3779b9, 0xc2b2ae35] as const

/**
 * 形状与 `uuidv7` 一样是 8-4-4-4-12 的十六进制串（`validation.ts` 的 `UUID_RE` 只认这个形状，
 * tasks 的 id 不许是 task_tags 那种复合键）。版本位取 5（名字派生那一档的记号）、变体位取 RFC 4122 的 `10xx`，
 * 纯粹是为了让人在库里一眼看出"这一格不是随机 v7"。
 */
export function repeatOccurrenceId(seriesId: string, dueAt: number): string {
  const input = `${seriesId}|${dueAt}`
  const bytes: number[] = []
  for (const seed of WORD_SEEDS) {
    const w = fnv1a(input, seed)
    bytes.push((w >>> 24) & 0xff, (w >>> 16) & 0xff, (w >>> 8) & 0xff, w & 0xff)
  }
  // `?? 0` 只为满足 noUncheckedIndexedAccess（数组已铺满 16 格），与 id.ts:12 同一写法。
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const h = bytes.map((x) => x.toString(16).padStart(2, '0'))
  return `${h.slice(0, 4).join('')}-${h.slice(4, 6).join('')}-${h.slice(6, 8).join('')}-${h.slice(8, 10).join('')}-${h.slice(10, 16).join('')}`
}
