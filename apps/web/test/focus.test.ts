import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { FOCUS_MINUTES, dayKeyInTz, focusRoundsOnDay } from '@tupor/core'
import FocusView from '../src/views/FocusView.vue'
import {
  clockText, focus, focusKey, forgetFocus, loadFocus, remainingMs, resetFocus,
  setPhaseMinutes, startFocusTicker, startRound, stopFocusTicker, stopRound, tickFocus,
} from '../src/stores/focus.js'
import { state } from '../src/stores/data.js'
import { clockNow, loginAndBootstrap, must, tickClock } from './helpers/identity.js'

/**
 * 番茄钟的装配层与那一屏（specs/2026-10-03 §14）。
 *
 * 时钟用 `helpers/identity.ts` 那把指针钟（EPOCH = 2030-01-01T00:00:00Z，`state.tz` 被夹具钉成 UTC，
 * 日界与 UTC 对齐好算）：推进只靠 `tickClock(ms)`，**没有一个用例会真的等一秒**。
 * 唯一碰定时器的是末那一组（走针本身），那里用 `vi.useFakeTimers({ toFake: ['setInterval','clearInterval'] })`
 * —— 与 `shell.test.ts` 同一把形状，`setTimeout` 不被冻住，前面那些格的真定时器收尾照常。
 */

const MIN = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
const KEY = focusKey('u1')

beforeEach(async () => {
  window.localStorage.clear()
  await loginAndBootstrap('u1')
  state.tz = 'UTC'
  state.now = clockNow()
  loadFocus('u1', 'UTC')
})

afterEach(() => {
  stopFocusTicker()
  resetFocus()
  vi.useRealTimers()
})

/** 把当前这一轮跑到点：推进指针钟到 `endsAt` 之后，再叫醒一次。 */
const finishRound = (tz = 'UTC'): void => {
  const endsAt = must(focus.endsAt, '在跑的那一轮的 endsAt')
  tickClock(endsAt - clockNow() + 1)
  tickFocus(clockNow(), tz)
}

/**
 * 跑完 n 轮专注。中间的休息也一轮轮跑完 —— 阶段推进是 core 那一套，用例不抄近路去手改 `focus.phase`：
 * 手改过的夹具证不了"第 4 轮换长休息"是不是真的由历史条数推出来的。
 */
const runFocusRounds = (n: number): void => {
  for (let i = 0; i < n; i += 1) {
    if (focus.phase !== 'focus') { startRound(); finishRound() }
    startRound()
    finishRound()
  }
}

const seed = (doc: unknown): void => { window.localStorage.setItem(KEY, JSON.stringify(doc)) }

describe('store：一轮怎么跑', () => {
  it('开始一轮：25:00 整，而不是 00:00 或 NaN', () => {
    startRound()
    expect(focus.endsAt).toBe(clockNow() + FOCUS_MINUTES * MIN)
    expect(remainingMs()).toBe(FOCUS_MINUTES * MIN)
    expect(clockText(remainingMs())).toBe('25:00')
  })

  it('自定义专注时长：改成 40 分钟后开始，读数与 endsAt 都按 40 分钟走', () => {
    setPhaseMinutes('focus', 40)
    startRound()
    expect(focus.endsAt).toBe(clockNow() + 40 * MIN)
    expect(clockText(remainingMs())).toBe('40:00')
  })

  it('还没开始的时候读数显示的是这一轮全长（一个没点着的番茄不该看着像已经跑完）', () => {
    expect(focus.endsAt).toBeNull()
    expect(clockText(remainingMs())).toBe('25:00')
  })

  it('跑到点：历史多一条、时间戳就是 endsAt 本身、阶段换短休息、且不自动接下一轮', () => {
    startRound()
    const endsAt = must(focus.endsAt, 'endsAt')
    finishRound()
    expect(focus.history).toEqual([endsAt])
    expect(focus.phase, '第 1 轮之后是短休息').toBe('break')
    expect(focus.justFinished).toBe('focus')
    expect(focus.endsAt, '一轮跑完不许自己接下一轮：那等于凭空多出没人跑过的轮次').toBeNull()
  })

  it('凑满 4 轮之后换长休息；休息跑完回专注，且休息不进历史', () => {
    runFocusRounds(3)
    expect(focus.history).toHaveLength(3)
    expect(focus.phase).toBe('break')
    startRound()
    finishRound()
    expect(focus.history, '休息不是"一轮"').toHaveLength(3)
    expect(focus.phase).toBe('focus')
    startRound()
    finishRound()
    expect(focus.history).toHaveLength(4)
    expect(focus.phase, '第 4 轮之后是长休息').toBe('long-break')
  })

  it('停止：一个字节都不写历史，重新开始是全新的一轮', () => {
    startRound()
    tickClock(10 * MIN)
    stopRound()
    expect(focus.history, '「今天 N 轮」数的是完成，不是按过几次开始').toEqual([])
    expect(focus.endsAt).toBeNull()
    startRound()
    expect(remainingMs(), '停止之后重新开始要跑满 25 分钟，不是接着剩下的 15 分钟').toBe(FOCUS_MINUTES * MIN)
  })

  it('重复点「开始」不会把在跑的那一轮重开', () => {
    startRound()
    const first = must(focus.endsAt, 'endsAt')
    tickClock(5 * MIN)
    tickFocus(clockNow(), 'UTC')
    startRound()
    expect(focus.endsAt, '第二次点击要什么都不做，不许把 endsAt 往后推 25 分钟').toBe(first)
    expect(remainingMs()).toBe((FOCUS_MINUTES - 5) * MIN)
  })
})

describe('store：刷新之后那一轮还在', () => {
  it('重挂（等价于刷新）：读数是 endsAt 减此刻，不是归零', () => {
    startRound()
    const endsAt = must(focus.endsAt, 'endsAt')
    tickClock(7 * MIN)
    loadFocus('u1', 'UTC')
    expect(focus.endsAt).toBe(endsAt)
    expect(remainingMs()).toBe(endsAt - clockNow())
    expect(clockText(remainingMs()), '界面上该接着显示剩下的 18 分钟').toBe('18:00')
  })

  it('视图没挂的时候那一轮过去了：进门补账，记录落在那一轮自己的那一天', () => {
    // endsAt = 1/01 23:50；进门时刻是 1/02 00:30（**指针钟也真的推到了那里** —— 不推的话
    // `nowStamp()` 还停在 1/01，"用发现时刻"这一支变异就打在空处，f2 第一次跑全绿是这么来的）。
    const endsAt = clockNow() + 23 * HOUR + 50 * MIN
    seed({ running: { phase: 'focus', endsAt }, history: [] })
    tickClock(endsAt + 40 * MIN - clockNow())
    loadFocus('u1', 'UTC')

    expect(focus.history, '补的那一条用的是 endsAt 本身').toEqual([endsAt])
    expect(dayKeyInTz(must(focus.history[0], '那一条'), 'UTC')).toBe('2030-01-01')
    expect(focusRoundsOnDay(focus.history, 'UTC', clockNow()), '1/02 这一轮都没跑过').toBe(0)
    expect(focus.endsAt).toBeNull()
    expect(focus.phase, '那一轮是 1/01 的第 1 轮：短休息').toBe('break')
  })

  it('「第 4 轮换长休息」问的是**那一天的**第 4 轮，不是这台机器上的总第 4 轮', () => {
    // 昨天 3 轮 + 今天 1 轮：总数已经 4 了，但今天这一串才刚开始 —— 按总数判就会在第一天上午
    // 递出一个 15 分钟的长休息，而用户今天只跑过一轮。这一格与 f2/f13 两支变异同源。
    const yesterday = Array.from({ length: 3 }, (_, i) => clockNow() - DAY + (9 + i) * HOUR)
    seed({ running: null, history: yesterday })
    loadFocus('u1', 'UTC')
    expect(focus.history).toHaveLength(3)

    startRound()
    finishRound()
    expect(focus.history).toHaveLength(4)
    expect(focus.phase, '今天第 1 轮之后是短休息，不是长休息').toBe('break')
  })

  it('后台节流：叫醒得晚也不虚增轮数（切走 40 分钟回来只算那一轮）', () => {
    startRound()
    const endsAt = must(focus.endsAt, 'endsAt')
    tickClock(40 * MIN)
    tickFocus(clockNow(), 'UTC')
    expect(focus.history).toEqual([endsAt])
    expect(focus.endsAt, '回来的那一刻不该已经在跑下一轮').toBeNull()
  })
})

describe('localStorage：尽力而为，绝不当前提', () => {
  it('那把钥匙只有 `tupor:focus-history:<uid>` 一把，值里只有阶段、结束时刻与完成记录', () => {
    startRound()
    const raw = must(window.localStorage.getItem(KEY), '那把钥匙')
    expect(Object.keys(window.localStorage).filter((k) => k.startsWith('tupor:focus-history'))).toEqual([KEY])
    const doc = JSON.parse(raw) as { running: { phase: string; endsAt: number } | null; history: number[]; settings: Record<string, number> }
    expect(Object.keys(doc).sort()).toEqual(['history', 'running', 'settings'])
    expect(doc.running).toEqual({ phase: 'focus', endsAt: must(focus.endsAt, 'endsAt') })
    expect(doc.history).toEqual([])
    expect(doc.settings).toEqual({ focus: 25, break: 5, longBreak: 15 })
    expect(raw, '值里不许出现任务内容或凭据形状').not.toMatch(/token|cookie|password|secret/i)
  })

  it('没有身份：计时照跑，但一个字节都不写', () => {
    loadFocus(null, 'UTC')
    startRound()
    finishRound()
    expect(focus.history).toHaveLength(1)
    expect(focus.stored, '没地方写这件事界面要看得见').toBe(false)
    expect(Object.keys(window.localStorage).filter((k) => k.startsWith('tupor:focus-history'))).toEqual([])
  })

  it('存储被禁（隐私模式）：写抛，计时不停、中文说清楚、页面不炸', () => {
    const proto = Object.getPrototypeOf(window.localStorage) as Storage
    const spy = vi.spyOn(proto, 'setItem').mockImplementation(() => { throw new Error('SecurityError') })
    startRound()
    expect(focus.problem, '那句中文要说清"关掉这一页就不记得了"').toMatch(/存|禁/)
    expect(focus.endsAt, '写不进去不该把计时停下').not.toBeNull()
    finishRound()
    expect(focus.history, '内存里的账还是要记').toHaveLength(1)
    spy.mockRestore()
  })

  it('那份记录被改坏：按空白开始，而且**不覆盖**原来的字符串（覆盖是替用户做决定）', () => {
    const garbage = '{not json'
    window.localStorage.setItem(KEY, garbage)
    loadFocus('u1', 'UTC')
    expect(focus.history).toEqual([])
    expect(focus.endsAt).toBeNull()
    expect(focus.problem).toBeTruthy()
    expect(window.localStorage.getItem(KEY), '读不出不等于可以顺手清掉：那可能是用户自己动过的一份备份').toBe(garbage)
  })

  it('白名单外的形状不认（`localStorage` 是外部输入）', () => {
    // `endsAt` 给的是**未来**：给过去的话"进门补账"那一支会顺手把坏值结掉并落成 null，
    // 断 "endsAt 是 null" 就变成恒真 —— f8 第一次全绿就是这么漏的（把 `isFocusPhase` 换成
    // `typeof === 'string'` 一样通过）。判据要在"坏值还没被任何后续动作救回来"的那一刻问。
    seed({ running: { phase: '休息', endsAt: clockNow() + HOUR }, history: ['3', -1, 5] })
    loadFocus('u1', 'UTC')
    expect(focus.endsAt, '读不出阶段的 running 不许接着跑：倒计时会变成 NaN:NaN').toBeNull()
    expect(focus.phase, '阶段落回那三个字面量之内').toBe('focus')
    expect(focus.history, '不是数字的记录进不了历史').toEqual([5])
    startRound()
    expect(clockText(remainingMs())).toBe('25:00')
  })

  it('写满上限：400 条之后丢最老的，界面按尾部切片才有意义', () => {
    seed({ running: null, history: Array.from({ length: 400 }, (_, i) => i * 1_000) })
    loadFocus('u1', 'UTC')
    startRound()
    finishRound()
    const doc = JSON.parse(must(window.localStorage.getItem(KEY), '那把钥匙')) as { history: number[] }
    expect(doc.history).toHaveLength(400)
    expect(doc.history[0], '被丢的是最老那一条（0）').toBe(1_000)
    expect(doc.history[399]).toBe(focus.history[399])
  })

  it('登出/注销那一跳：那把钥匙必须跟着本地一起没（库没了，钥匙也必须没）', () => {
    startRound()
    finishRound()
    expect(window.localStorage.getItem(KEY)).toBeTruthy()
    forgetFocus('u1')
    expect(window.localStorage.getItem(KEY)).toBeNull()
    expect(focus.history).toEqual([])
    expect(focus.uid).toBeNull()
  })
})

describe('那一屏：画的是 core 的数，不是界面自己数的', () => {
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) {
      await flushPromises()
      await new Promise((resolve) => { setTimeout(resolve, 0) })
    }
  }

  it('第一帧：25:00、阶段那句话、按钮说的是 25 分钟', async () => {
    const w = mount(FocusView)
    await settle()
    expect(w.find('[data-test="focus-clock"]').text()).toBe('25:00')
    expect(w.find('[data-test="phase-say"]').text()).toBe('专注还没开始')
    expect(w.find('[data-action="focus-toggle"]').text()).toContain('25 分钟')
  })

  it('点一次开始：那句话变成"专注中"，按钮变成"停止这一轮"', async () => {
    const w = mount(FocusView)
    await settle()
    await w.find('[data-action="focus-toggle"]').trigger('click')
    await settle()
    expect(w.find('[data-test="phase-say"]').text()).toBe('专注中')
    expect(w.find('[data-action="focus-toggle"]').text()).toContain('停止')
    expect(focus.endsAt, '界面上那一下点击真的落到 store').not.toBeNull()
  })

  it('倒计时的秒数不进 `aria-live` 那一格（每秒播报是噪声）', async () => {
    const w = mount(FocusView)
    await settle()
    await w.find('[data-action="focus-toggle"]').trigger('click')
    tickClock(3 * MIN)
    tickFocus(clockNow(), 'UTC')
    await settle()
    expect(w.find('[aria-live]').text(), '播报里只有阶段，不许带着 mm:ss').not.toMatch(/\d+:\d\d/)
    expect(w.find('[role="timer"]').exists(), '倒计时本身要在，只是不播报').toBe(true)
  })

  it('「今天 N 轮」与 core 的投影同源，14 根柱子最后一根就是今天', async () => {
    runFocusRounds(2)
    state.now = clockNow()
    const w = mount(FocusView)
    await settle()
    expect(w.find('[data-test="focus-today"]').text()).toContain('今天 2 轮')
    const bars = w.find('[data-test="focus-bars"]').findAll('.bar')
    expect(bars).toHaveLength(14)
    expect(must(bars[13], '最后一根').attributes('data-rounds'), '最后一格是今天').toBe('2')
    expect(must(bars[12], '昨天那一根').attributes('data-rounds')).toBe('0')
  })

  it('「今天」按账号时区数：同一批记录，UTC 1 轮、New_York 2 轮', async () => {
    const a = clockNow() + DAY - 30 * MIN          // UTC 1/01 23:30 = NY 1/01 18:30
    const b = clockNow() + DAY + HOUR + 30 * MIN   // UTC 1/02 01:30 = NY 1/01 20:30
    const nowUtc = clockNow() + DAY + 2 * HOUR     // UTC 1/02 02:00 = NY 1/01 21:00
    seed({ running: null, history: [a, b] })
    state.now = nowUtc
    state.tz = 'UTC'
    expect(focusRoundsOnDay([a, b], 'UTC', nowUtc)).toBe(1)
    expect(focusRoundsOnDay([a, b], 'America/New_York', nowUtc)).toBe(2)

    const w = mount(FocusView)
    await settle()
    expect(w.find('[data-test="focus-today"]').text()).toContain('今天 1 轮')
    state.tz = 'America/New_York'
    await settle()
    expect(w.find('[data-test="focus-today"]').text(), '换钟就换天：那一格不是界面自己数的').toContain('今天 2 轮')
  })

  it('界面上不许漏 undefined / NaN', async () => {
    const w = mount(FocusView)
    await settle()
    await w.find('[data-action="focus-toggle"]').trigger('click')
    await settle()
    expect(w.text()).not.toMatch(/undefined|NaN|\[object Object\]/)
  })
})

describe('那一条走针', () => {
  it('重复启动不挂第二份，停止之后一份都不剩', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    startFocusTicker(() => 'UTC')
    startFocusTicker(() => 'UTC')
    expect(vi.getTimerCount(), '两份走针等于每秒醒两次，还会互相踩同一格读数').toBe(1)
    stopFocusTicker()
    stopFocusTicker()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('叫醒之前读数不动、叫醒之后真的往下走', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    loadFocus('u1', 'UTC')
    startFocusTicker(() => state.tz)
    startRound()
    const first = remainingMs()
    tickClock(MIN)
    expect(remainingMs(), '读数来自 `endsAt - focus.now`，而 `focus.now` 只由叫醒推').toBe(first)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(remainingMs()).toBe(first - MIN)
    stopFocusTicker()
  })
})
