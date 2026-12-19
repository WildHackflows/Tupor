import { describe, expect, it } from 'vitest'
import {
  BREAK_MINUTES, FOCUS_MINUTES, LONG_BREAK_EVERY, LONG_BREAK_MINUTES, MAX_FOCUS_ENTRIES,
  appendFocusRound, dayKeyInTz, focusEndsAt, focusRoundsOnDay, focusStreak, focusByDay,
  isFocusPhase, nextPhase, phaseDurationMs, phaseLabel, phaseMinutes,
  type FocusPhase,
} from '../src/index.js'

/**
 * 番茄钟的时长表与投影（specs/2026-10-03 §14.1、§14.3）。
 *
 * 这一份只有纯算术：计时住在装配层（`apps/web/src/stores/focus.ts`），历史存在哪一格里也归装配层。
 * core 管的是**三端必须一致的那四个数字**与"今天算哪一天"的口径 —— 桌面壳与安卓壳将来读的就是这里，
 * 各写一份 25 分钟迟早写出三种番茄。
 *
 * 夹具一律用 UTC 与 America/New_York 两把钟，机器时区（本机 Asia/Shanghai）不参与：
 * 与 `calendar.test.ts` 同一条纪律，否则"日界按账号时区算"这句话会被机器的钟悄悄代打。
 */

const MIN = 60_000
/** UTC 毫秒 → 便于写夹具：`at('2030-01-05', 1, 30)` = 2030-01-05T01:30:00Z。 */
const at = (day: string, hh = 0, mi = 0): number => {
  const [y, mo, d] = day.split('-').map(Number)
  if (y === undefined || mo === undefined || d === undefined) throw new Error(`夹具日期串读不出分量：${day}`)
  return Date.UTC(y, mo - 1, d, hh, mi)
}

describe('时长表与阶段推进（唯一来源）', () => {
  it('三个分钟数就是界面与壳共用的那一张表，毫秒形态与它一致', () => {
    expect([FOCUS_MINUTES, BREAK_MINUTES, LONG_BREAK_MINUTES, LONG_BREAK_EVERY]).toEqual([25, 5, 15, 4])
    expect(phaseDurationMs('focus')).toBe(FOCUS_MINUTES * MIN)
    expect(phaseDurationMs('break')).toBe(BREAK_MINUTES * MIN)
    expect(phaseDurationMs('long-break')).toBe(LONG_BREAK_MINUTES * MIN)
    expect(phaseMinutes('focus')).toBe(FOCUS_MINUTES)
  })

  it('中文文案只有这一处：三个阶段三个说法，互不相同', () => {
    const labels = (['focus', 'break', 'long-break'] as FocusPhase[]).map(phaseLabel)
    expect(labels).toEqual(['专注', '短休息', '长休息'])
    expect(new Set(labels).size).toBe(3)
  })

  it('第 1~3 轮专注之后是短休息', () => {
    for (const n of [1, 2, 3]) expect(nextPhase('focus', n)).toBe('break')
  })

  it('凑满 4 的整数倍那一轮之后换长休息', () => {
    expect(nextPhase('focus', 4)).toBe('long-break')
    expect(nextPhase('focus', 8)).toBe('long-break')
    expect(nextPhase('focus', 12)).toBe('long-break')
  })

  it('休息跑完回到专注，而不是接着休息（否则一天下来只剩休息）', () => {
    expect(nextPhase('break', 1)).toBe('focus')
    expect(nextPhase('long-break', 4)).toBe('focus')
  })

  it('下一轮该在什么时候结束：起点 + 那一阶段的时长，别的什么都不掺', () => {
    expect(focusEndsAt(0, 'focus')).toBe(25 * MIN)
    expect(focusEndsAt(at('2030-01-05', 9), 'break')).toBe(at('2030-01-05', 9) + 5 * MIN)
  })
})

describe('今天算哪一天：日界只按传入的 tz', () => {
  const history = [at('2030-01-04', 23, 30), at('2030-01-05', 1, 30)]
  const now = at('2030-01-05', 2)

  it('同一批记录，UTC 数出今天 1 轮，New_York 数出今天 2 轮', () => {
    expect(dayKeyInTz(now, 'UTC')).toBe('2030-01-05')
    expect(dayKeyInTz(now, 'America/New_York')).toBe('2030-01-04')
    expect(focusRoundsOnDay(history, 'UTC', now)).toBe(1)
    expect(focusRoundsOnDay(history, 'America/New_York', now)).toBe(2)
  })

  it('跨过当地日界的那一轮不进今天那一格（UTC 的 00:30 在 New_York 还是昨天）', () => {
    const cross = [at('2030-01-05', 0, 30)]
    const morning = at('2030-01-05', 9)
    expect(focusRoundsOnDay(cross, 'UTC', morning)).toBe(1)
    expect(focusRoundsOnDay(cross, 'America/New_York', morning)).toBe(0)
  })

  it('第二个参数问的是"包含这一瞬间的那一天"，不是"今天"这一格', () => {
    // 装配层的补账要用它：昨天深夜跑完的那一轮，问的是**那一天**跑到第几轮，
    // 否则"今天 0 轮"会让 `nextPhase` 收到 0、`0 % 4 === 0` 成立 —— 用户回来看到的是"去长休息"。
    const h = [at('2030-01-04', 23, 50)]
    expect(focusRoundsOnDay(h, 'UTC', at('2030-01-04', 23, 55))).toBe(1)
    expect(focusRoundsOnDay(h, 'UTC', at('2030-01-05', 0, 30)), '跨过日界就是另一天了').toBe(0)
  })

  it('窗口里缺的那几天补 0，最后一格永远是 `now` 所在那一天', () => {
    const days = focusByDay(history, 'UTC', now, 5)
    expect(days.map((d) => d.key)).toEqual(['2030-01-01', '2030-01-02', '2030-01-03', '2030-01-04', '2030-01-05'])
    expect(days.map((d) => d.rounds)).toEqual([0, 0, 0, 1, 1])
  })
})

describe('连续天数（那一串不许自欺）', () => {
  it('今天跑过 → 从今天往回数连续几天', () => {
    const h = [at('2030-01-03', 10), at('2030-01-04', 10), at('2030-01-05', 10)]
    expect(focusStreak(h, 'UTC', at('2030-01-05', 23))).toBe(3)
  })

  it('断在中间那一格就停在断点之后：今天跑过、昨天没跑，只有 1', () => {
    // 直觉上会想数成 2（"3 号与 5 号都跑过"），但那已经不是"连续"了 —— 串是从锚点往回数连续的每一天。
    const h = [at('2030-01-03', 10), at('2030-01-05', 10)]
    expect(focusStreak(h, 'UTC', at('2030-01-05', 12))).toBe(1)
  })

  it('今天还没跑不算断（今天这一天才过了一半，从昨天起数）', () => {
    const h = [at('2030-01-03', 10), at('2030-01-04', 10)]
    expect(focusStreak(h, 'UTC', at('2030-01-05', 6))).toBe(2)
  })

  it('今天与昨天都没跑就是 0，不拿"前天有过"充数', () => {
    const h = [at('2030-01-03', 10)]
    expect(focusStreak(h, 'UTC', at('2030-01-05', 6))).toBe(0)
    expect(focusStreak([], 'UTC', at('2030-01-05', 6))).toBe(0)
  })
})

describe('环形缓冲与外部输入的形状', () => {
  it('写满上限丢最老的，新的一条在末尾', () => {
    const seed = Array.from({ length: MAX_FOCUS_ENTRIES }, (_, i) => i * 1_000)
    const out = appendFocusRound(seed, MAX_FOCUS_ENTRIES * 1_000)
    expect(out).toHaveLength(MAX_FOCUS_ENTRIES)
    expect(out[0]).toBe(1_000)                                  // 被丢的是最老那条（0）
    expect(out[out.length - 1]).toBe(MAX_FOCUS_ENTRIES * 1_000)
  })

  it('乱序输入排成升序（本机时钟往回跳过之后，界面按尾部切片才有意义）', () => {
    expect(appendFocusRound([5_000, 1_000, 3_000], 2_000)).toEqual([1_000, 2_000, 3_000, 5_000])
  })

  it('不是数字的记录进不了历史（`endedAt` 只有一个形状）', () => {
    expect(() => appendFocusRound([], Number.NaN)).toThrow(/不是数字/)
    expect(() => appendFocusRound([], -1)).toThrow(/不是数字/)
  })

  it('`isFocusPhase` 认那三个字面量，别的一律不认（localStorage 是外部输入）', () => {
    expect(isFocusPhase('focus')).toBe(true)
    expect(isFocusPhase('break')).toBe(true)
    expect(isFocusPhase('long-break')).toBe(true)
    for (const bad of ['Focus', '', 'focus ', '休息', 'constructor', '__proto__', 'null']) {
      expect(isFocusPhase(bad), `不该认：${bad}`).toBe(false)
    }
    expect(isFocusPhase(undefined as unknown)).toBe(false)
    expect(isFocusPhase(7 as unknown)).toBe(false)
  })
})
