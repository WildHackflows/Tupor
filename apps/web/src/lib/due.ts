import { tzOffsetMs } from '@tupor/core'

/**
 * 墙钟与用户时区之间的那一层换算：编辑器那个 `<input type="datetime-local">` 的正反两向（`utcToWall` /
 * `wallToUtc`），以及界面上那一句「MM-DD HH:mm」的时刻显示（`momentInTz`，R41-7）。
 *
 * 三条口径，逐条都有用例守着（`apps/web/test/editor.test.ts` 的 `describe('lib/due')`）：
 * ① 偏移**只用 core 那一份** `tzOffsetMs`（`packages/core/src/time.ts:17`，秒级精度 + `safeTz` 兜底 +
 *    `h24` 归零）。这里另写一份分钟精度的迟早跟它漂：`Asia/Shanghai` 在 1900-01-01 的偏移是
 *    `+08:05:43`，分钟精度会把它抹成 `+08:05:00`，落库的 UTC 毫秒当场差 43000。
 * ② **公共函数就是这一层的边界**：`state.tz` 今天确实来自服务器 canonical 过的那一份，但
 *    `Intl.DateTimeFormat` 认非法 IANA 名就抛 `RangeError`，所以入口自己兜（非法按 `'UTC'` 显示）。
 * ③ 墙钟串带秒（部分浏览器会给 `HH:mm:ss`）一律截到分钟：那一格存的就是分钟精度，别处也按分钟显示。
 */

/**
 * Intl 认不认这个时区名。与 core 的 `safeTz` 同一句判断 —— core 没导出它（M3 起是冻结契约，
 * 不为 web 加导出），而这一层的边界必须自己兜住（R37-3），所以在这里做一次，不留第二处。
 */
function usableZone(tz: string): string {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz })
    return tz
  } catch {
    return 'UTC'
  }
}

/** 该瞬间在 `tz` 里的墙钟六元组（分量都是零填好两位的字符串，直接拼给 `datetime-local` 的 value）。 */
function parts(ms: number, tz: string): { y: string; mo: string; d: string; hh: string; mi: string } {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: usableZone(tz), hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })
  const list = f.formatToParts(new Date(ms))
  const g = (type: string): string => list.find((x) => x.type === type)?.value ?? '00'
  // `hour12: false` 在个别 locale/引擎上把本地午夜给成 '24'（core 的 time.ts:71 同一处坑），%24 之后再补零。
  return { y: g('year'), mo: g('month'), d: g('day'), hh: String(Number(g('hour')) % 24).padStart(2, '0'), mi: g('minute') }
}

/**
 * 把已存的 UTC 毫秒还原成该时区的墙钟串，给 `datetime-local` 显示。
 *
 * `null`（没截止日）与读数不可用都交回空串：输入框空着就是"没有截止日"，别造一个 1970 出来。
 */
export function utcToWall(ms: number | null, tz: string): string {
  if (ms === null || !Number.isFinite(ms)) return ''
  const p = parts(ms, tz)
  return `${p.y}-${p.mo}-${p.d}T${p.hh}:${p.mi}`
}

/**
 * 某一瞬间在 `tz` 里的「MM-DD HH:mm」显示（R41-7：设置页所有时刻一律按**账号时区**渲染）。
 *
 * 为什么不用机器时区：视图的「今天」按 `users.timezone` 算（spec §5、`state.tz`），而
 * `new Intl.DateTimeFormat('zh-CN')` 不带 `timeZone` 时用的是操作系统的钟。同一屏里
 * 「上次同步」走机器时区而「今天」走账号时区，用户看到的就是两个互相矛盾的钟 —— 一台机器在
 * 北京、账号设成别的大概的人尤其会被绕进去（同步日志的每一行与顶栏徽章那句「已同步」也在这同一屏）。
 *
 * 换算只复用本文件已有的 `parts()` 那一份：它已经兜住非法 IANA 名（`usableZone`）与
 * `hour12: false` 在个别引擎上把当地午夜给成 '24' 的坑（`time.ts:71` 同一处）。视图里再写一遍
 * `Intl` 就是第二套钟，迟早与这里漂开。
 */
export function momentInTz(ms: number, tz: string): string {
  const p = parts(ms, tz)
  return `${p.mo}-${p.d} ${p.hh}:${p.mi}`
}

/**
 * 反向：墙钟串（`YYYY-MM-DD[THH:mm[:ss]]`）按 `tz` 换算成 UTC 毫秒；空串/读不出分量都是 `null`（没有截止日）。
 *
 * 「先猜再校」两次法：把墙钟串当 UTC 得到 `naive`，先用 `naive` 那一刻自己的偏移猜出 UTC 瞬间，
 * 再用**猜出来的那个瞬间**的偏移校一次（core 的 `startOfDayInTz` 也是这个形状）。
 * DST 两条边界的口径由用例钉死（R37-9）：
 * - 春季跳表那个**不存在**的墙钟（`America/New_York` 2026-03-08 02:30）：第二次校正落在跳表**之后**
 *   那段偏移（EDT，-04:00）上 → `06:30Z`；跳表发生在 07:00Z，所以这一瞬间读回当地墙钟是 01:30 EST。
 * - 秋季回拨**重复**的墙钟（2026-11-01 01:30）：第一次猜用的就是回拨之前的偏移（EDT），第二次不再变
 *   → 取**第一次出现** → `05:30Z`。
 */
export function wallToUtc(value: string, tz: string): number | null {
  if (!value) return null
  const [d, t = '00:00'] = value.split('T')
  if (!d) return null
  const [y, mo, day] = d.split('-').map(Number)
  const [hh, mi] = t.split(':').map(Number)
  if (y === undefined || mo === undefined || day === undefined || hh === undefined || mi === undefined) return null
  if (![y, mo, day, hh, mi].every((n) => Number.isFinite(n))) return null
  const naive = Date.UTC(y, mo - 1, day, hh, mi)
  if (!Number.isFinite(naive)) return null
  const zone = usableZone(tz)
  return naive - tzOffsetMs(naive - tzOffsetMs(naive, zone), zone)
}
