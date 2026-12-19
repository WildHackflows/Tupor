import { describe, it, expect } from 'vitest'
import {
  REPEAT_PRESETS, formatRepeatRule, nextOccurrence, normalizeRepeatRule,
  parseRepeatRule, repeatOccurrenceId, repeatRuleLabel, validateTask,
  dayKeyInTz, tzOffsetMs,
  type RepeatRule,
} from '../src/index.js'

// —— 测试自己的两把尺子 ——————————————————————————————————————
// `at` 把 'YYYY-MM-DDTHH:mm' 按 tz 换成 UTC 毫秒：用的就是 core 的两趟法（与 apps/web/src/lib/due.ts:80-92
// 同一条 DST 口径）。它必须与 repeat.ts 内部那一套**独立**成立，否则「发生算法对」就退化成
// 「它跟自己算得一样」—— 所以下面的期望值全部是人能口算的墙钟串，不是跑出来的数字。
function at(spec: string, tz = 'UTC'): number {
  const [d, t = '00:00'] = spec.split('T')
  const [y, mo, day] = (d ?? '').split('-').map(Number)
  const [hh, mi] = (t ?? '').split(':').map(Number)
  // 与 apps/web/src/lib/due.ts:80-92 同一形状：先判 undefined 再算（noUncheckedIndexedAccess 下的收窄路径），
  // 夹具写错要立刻抛，不能让一个 NaN 悄悄变成一条"看起来通过"的期望值。
  if (y === undefined || mo === undefined || day === undefined || hh === undefined || mi === undefined) {
    throw new Error(`夹具墙钟串读不出分量：${spec}`)
  }
  const naive = Date.UTC(y, mo - 1, day, hh, mi)
  if (!Number.isFinite(naive)) throw new Error(`夹具墙钟串不合法：${spec}`)
  return naive - tzOffsetMs(naive - tzOffsetMs(naive, tz), tz)
}

/** 该瞬间在 tz 里的墙钟读数（`hour % 24` 挡的是 hour12:false 在 V8 上把当地午夜给成 '24' 那一格）。 */
function wall(ms: number, tz: string): string {
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(ms))
  const g = (t: string): number => Number(p.find((x) => x.type === t)?.value ?? 0)
  return `${g('year')}-${String(g('month')).padStart(2, '0')}-${String(g('day')).padStart(2, '0')} ${String(g('hour') % 24).padStart(2, '0')}:${String(g('minute')).padStart(2, '0')}`
}

const rule = (interval: number, unit: RepeatRule['unit']): RepeatRule => ({ interval, unit })

describe('repeat 语法', () => {
  it('规范形解析与序列化互逆', () => {
    for (const raw of REPEAT_PRESETS) {
      const parsed = parseRepeatRule(raw)
      expect(parsed).not.toBeNull()
      expect(formatRepeatRule(parsed as RepeatRule)).toBe(raw)
      expect(normalizeRepeatRule(raw)).toBe(raw)
    }
  })
  it('非规范形一律判非法：前导零、大写单位、越界间隔、别的写法', () => {
    for (const bad of [
      'every:01:d', 'every:1:D', 'every:0:d', 'every:1000:d', 'every:1:h',
      'daily', 'every:1', 'every:1:d:', ' every:1:d', 'every:1:d ', 'EVERY:1:d', '',
    ]) expect(normalizeRepeatRule(bad), bad).toBeNull()
    for (const bad of [null, undefined, 7, {}, [], true]) expect(parseRepeatRule(bad), String(bad)).toBeNull()
  })
  it('上限那一格由正则执法：999 合法，1000 连匹配都过不去', () => {
    expect(normalizeRepeatRule('every:999:d')).toBe('every:999:d')
    expect(normalizeRepeatRule('every:1000:d')).toBeNull()
  })
  it('中文文案：间隔 1 不写数字，读不懂给空串', () => {
    expect(repeatRuleLabel('every:1:d')).toBe('每天')
    expect(repeatRuleLabel('every:1:w')).toBe('每周')
    expect(repeatRuleLabel('every:2:w')).toBe('每2周')
    expect(repeatRuleLabel('every:1:m')).toBe('每月')
    expect(repeatRuleLabel('every:5:y')).toBe('每5年')
    expect(repeatRuleLabel('daily')).toBe('')
    expect(repeatRuleLabel(null)).toBe('')
  })
})

describe('nextOccurrence：日与周', () => {
  it('每天：跨月、跨年都只走一天', () => {
    const a = at('2026-01-31T09:00', 'UTC')
    const next = nextOccurrence({ anchor: a, rule: rule(1, 'd'), tz: 'UTC', after: at('2026-01-31T09:00', 'UTC') })
    expect(wall(next, 'UTC')).toBe('2026-02-01 09:00')
    expect(wall(nextOccurrence({ anchor: a, rule: rule(1, 'd'), tz: 'UTC', after: at('2026-12-31T09:00', 'UTC') }), 'UTC'))
      .toBe('2027-01-01 09:00')
  })
  it('每3天：从锚点数着走，不看"上一次落在哪天"', () => {
    const a = at('2026-01-01T00:00', 'UTC')
    expect(wall(nextOccurrence({ anchor: a, rule: rule(3, 'd'), tz: 'UTC', after: a }), 'UTC')).toBe('2026-01-04 00:00')
    expect(wall(nextOccurrence({ anchor: a, rule: rule(3, 'd'), tz: 'UTC', after: at('2026-01-04T00:00', 'UTC') }), 'UTC')).toBe('2026-01-07 00:00')
  })
  it('每周：同一星期几，隔 7 天', () => {
    const a = at('2026-10-03T20:30', 'Asia/Shanghai') // 2026-10-03 是周六
    expect(dayKeyInTz(a, 'Asia/Shanghai')).toBe('2026-10-03')
    const next = nextOccurrence({ anchor: a, rule: rule(1, 'w'), tz: 'Asia/Shanghai', after: a })
    expect(wall(next, 'Asia/Shanghai')).toBe('2026-10-10 20:30')
    expect(wall(nextOccurrence({ anchor: a, rule: rule(2, 'w'), tz: 'Asia/Shanghai', after: a }), 'Asia/Shanghai')).toBe('2026-10-17 20:30')
  })
  it('离线一周再勾：只给下一次，不补历史', () => {
    const a = at('2026-09-28T08:00', 'UTC')
    const next = nextOccurrence({ anchor: a, rule: rule(1, 'd'), tz: 'UTC', after: at('2026-10-05T10:00', 'UTC') })
    expect(wall(next, 'UTC')).toBe('2026-10-06 08:00')
  })
  it('after 的墙钟时刻晚于锚点同日时刻 → 跳到次日（同日不算"已晚于"）', () => {
    const a = at('2026-03-10T09:00', 'UTC')
    expect(wall(nextOccurrence({ anchor: a, rule: rule(1, 'd'), tz: 'UTC', after: at('2026-03-10T23:00', 'UTC') }), 'UTC')).toBe('2026-03-11 09:00')
    expect(wall(nextOccurrence({ anchor: a, rule: rule(1, 'd'), tz: 'UTC', after: at('2026-03-10T09:00', 'UTC') }), 'UTC')).toBe('2026-03-11 09:00')
  })
})

describe('nextOccurrence：月与年按锚点钳位', () => {
  const anchor = at('2026-01-31T12:00', 'UTC')
  it('锚在 1/31 的每月：2 月给 28，3 月自己回 31（不是漂成"每月 28 日"）', () => {
    const feb = nextOccurrence({ anchor, rule: rule(1, 'm'), tz: 'UTC', after: anchor })
    expect(wall(feb, 'UTC')).toBe('2026-02-28 12:00')
    expect(wall(nextOccurrence({ anchor, rule: rule(1, 'm'), tz: 'UTC', after: feb }), 'UTC')).toBe('2026-03-31 12:00')
    expect(wall(nextOccurrence({ anchor, rule: rule(1, 'm'), tz: 'UTC', after: at('2026-03-31T12:00', 'UTC') }), 'UTC')).toBe('2026-04-30 12:00')
  })
  it('每2月从 1/31 起：3/31、5/31（钳位取目标月最后一天）', () => {
    expect(wall(nextOccurrence({ anchor, rule: rule(2, 'm'), tz: 'UTC', after: anchor }), 'UTC')).toBe('2026-03-31 12:00')
    expect(wall(nextOccurrence({ anchor, rule: rule(2, 'm'), tz: 'UTC', after: at('2026-03-31T12:00', 'UTC') }), 'UTC')).toBe('2026-05-31 12:00')
  })
  it('闰年 2/29 的锚：平年钳到 2/28，下一个闰年自己回 2/29', () => {
    const leap = at('2024-02-29T07:00', 'UTC')
    const y1 = nextOccurrence({ anchor: leap, rule: rule(1, 'y'), tz: 'UTC', after: leap })
    expect(wall(y1, 'UTC')).toBe('2025-02-28 07:00')
    const y2 = nextOccurrence({ anchor: leap, rule: rule(1, 'y'), tz: 'UTC', after: y1 })
    expect(wall(y2, 'UTC')).toBe('2026-02-28 07:00')
    const y4 = nextOccurrence({ anchor: leap, rule: rule(1, 'y'), tz: 'UTC', after: at('2027-02-28T07:00', 'UTC') })
    expect(wall(y4, 'UTC')).toBe('2028-02-29 07:00')
  })
  it('after 落在钳位那个月之内 → 取本月那一次，不是直接跳下一个月（估算多一步时要退回来）', () => {
    // 锚在 1/31：序列是 2/28、3/31、4/30…；用户在 2/15 勾掉这一行（例如把截止日改到了月中）。
    // 只按「月差 +1」估算会直接给 3/31，把 2/28 那一次跳过。
    const feb15 = at('2026-02-15T00:00', 'UTC')
    expect(wall(nextOccurrence({ anchor, rule: rule(1, 'm'), tz: 'UTC', after: feb15 }), 'UTC')).toBe('2026-02-28 12:00')
  })
  it('跨年月的锚点（12/31 每1月 → 次年 1/31）', () => {
    const dec = at('2026-12-31T23:30', 'UTC')
    expect(wall(nextOccurrence({ anchor: dec, rule: rule(1, 'm'), tz: 'UTC', after: dec }), 'UTC')).toBe('2027-01-31 23:30')
  })
})

describe('nextOccurrence：时区与夏令时', () => {
  it('每天 09:00 跨美国春季跳表那天，仍是当地 09:00（不是跟着偏移漂走）', () => {
    const tz = 'America/New_York'
    // 2026 年的春季跳表在 3 月 8 日（当地 02:00 直接到 03:00，那天只有 23 小时）。
    const fri = at('2026-03-06T09:00', tz)
    const sat = nextOccurrence({ anchor: fri, rule: rule(1, 'd'), tz, after: fri })
    expect(wall(sat, tz)).toBe('2026-03-07 09:00')
    expect(sat - fri).toBe(24 * 3600_000)
    const sun = nextOccurrence({ anchor: fri, rule: rule(1, 'd'), tz, after: sat })
    expect(wall(sun, tz)).toBe('2026-03-08 09:00')
    // 墙钟守恒不是巧合：跳表那天的 UTC 差是 23 小时而不是 24。
    expect(sun - sat).toBe(23 * 3600_000)
    const mon = nextOccurrence({ anchor: fri, rule: rule(1, 'd'), tz, after: sun })
    expect(wall(mon, tz)).toBe('2026-03-09 09:00')
    expect(mon - sun).toBe(24 * 3600_000)
  })
  it('非法 IANA 名不会把发生算法做抛：与 core 的 safeTz 同一兜底（按 UTC 算）', () => {
    const a = at('2026-05-01T06:00', 'UTC')
    expect(wall(nextOccurrence({ anchor: a, rule: rule(1, 'd'), tz: 'Mars/Olympus', after: a }), 'UTC')).toBe('2026-05-02 06:00')
  })
  it('机器时区不参与：同一锚点在两个时区里各自守住自己的当地墙钟', () => {
    const sh = at('2026-06-30T23:30', 'Asia/Shanghai')
    expect(wall(nextOccurrence({ anchor: sh, rule: rule(1, 'd'), tz: 'Asia/Shanghai', after: sh }), 'Asia/Shanghai')).toBe('2026-07-01 23:30')
    const ny = at('2026-06-30T23:30', 'America/New_York')
    expect(wall(nextOccurrence({ anchor: ny, rule: rule(1, 'd'), tz: 'America/New_York', after: ny }), 'America/New_York')).toBe('2026-07-01 23:30')
  })
  it('after 早于锚点（用户把截止日改回锚点之前）→ 仍只朝前走一步，不给出锚点之前的日期', () => {
    const a = at('2026-03-01T09:00', 'UTC')
    expect(wall(nextOccurrence({ anchor: a, rule: rule(1, 'd'), tz: 'UTC', after: at('2026-02-15T00:00', 'UTC') }), 'UTC')).toBe('2026-03-02 09:00')
    expect(wall(nextOccurrence({ anchor: a, rule: rule(2, 'm'), tz: 'UTC', after: at('2026-01-15T00:00', 'UTC') }), 'UTC')).toBe('2026-05-01 09:00')
  })
})

describe('repeatOccurrenceId', () => {
  const SERIES = '018f0000-0000-7000-8000-000000000001'
  it('同（系列, 发生时刻）在任何时候算出同一串', () => {
    expect(repeatOccurrenceId(SERIES, 1_700_000_000_000)).toBe(repeatOccurrenceId(SERIES, 1_700_000_000_000))
  })
  it('换时刻或换系列就换串（两台设备各自勾掉同一次才会撞成一条）', () => {
    const base = repeatOccurrenceId(SERIES, 1_700_000_000_000)
    expect(repeatOccurrenceId(SERIES, 1_700_086_400_000)).not.toBe(base)
    expect(repeatOccurrenceId('018f0000-0000-7000-8000-000000000002', 1_700_000_000_000)).not.toBe(base)
  })
  it('形状是 validation.ts 认的 8-4-4-4-12，且版本位记成 5（名字派生）', () => {
    const id = repeatOccurrenceId(SERIES, 1_700_000_000_000)
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(id[14]).toBe('5')
    expect(['8', '9', 'a', 'b']).toContain(id[19])
  })
  it('前 100 次发生互不相同（同一系列内的碰撞会被 LWW 合成一条任务，那就是丢任务）', () => {
    const seen = new Set<string>()
    for (let i = 0; i < 100; i++) seen.add(repeatOccurrenceId(SERIES, 1_700_000_000_000 + i * 86_400_000))
    expect(seen.size).toBe(100)
  })
  it('这个 id 写进任务行了过校验（它必须能当真主键用）', () => {
    const r = validateTask({
      id: repeatOccurrenceId(SERIES, 1_700_000_000_000), user_id: 'u1', list_id: SERIES, title: '喝水',
      client_updated_at: 1_700_000_000_000, due_at: 1_700_086_400_000, repeat_rule: 'every:1:d', repeat_from: 1_700_086_400_000,
    })
    expect(r.ok).toBe(true)
  })
})
