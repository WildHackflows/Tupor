import { describe, expect, it } from 'vitest'
import { MAX_TIMEOUT_MS, createReminderScheduler } from '../src/main/notifications.js'
import type { ScheduleItem } from '../src/ipc.js'

const item = (key: string, at: number, over: Partial<ScheduleItem> = {}): ScheduleItem => ({
  key,
  at,
  title: '标题',
  body: '正文',
  taskId: '018f6b2a-7c1d-7abc-9def-0123456789ab',
  ...over,
})

/** 手动定时器：记下"下一次何时醒"，测试自己推进时钟并触发。 */
const manualTimer = (clock: { now: number }) => {
  const queue: Array<{ at: number; fn: () => void; id: number }> = []
  let seq = 0
  return {
    timer: {
      set: (fn: () => void, ms: number) => {
        seq += 1
        queue.push({ at: clock.now + ms, fn, id: seq })
        return seq
      },
      clear: (h: unknown) => {
        const at = queue.findIndex((q) => q.id === h)
        if (at !== -1) queue.splice(at, 1)
      },
    },
    /** 推进时钟并触发所有到点的回调（模拟系统唤醒）。 */
    advance: (ms: number) => {
      clock.now += ms
      for (const q of [...queue].filter((x) => x.at <= clock.now)) {
        const at = queue.indexOf(q)
        if (at !== -1) queue.splice(at, 1)
        q.fn()
      }
    },
    /** 下一次醒来的相对毫秒数（没有定时器返回 null）。 */
    nextIn: () => (queue.length === 0 ? null : Math.min(...queue.map((q) => q.at - clock.now))),
  }
}

const setup = (start = 1_000_000) => {
  const clock = { now: start }
  const fired: string[] = []
  const notified: string[] = []
  const logs: string[] = []
  const t = manualTimer(clock)
  const scheduler = createReminderScheduler({
    now: () => clock.now,
    timer: t.timer,
    notify: (i) => notified.push(i.key),
    onFired: (k) => fired.push(k),
    log: (m) => logs.push(m),
  })
  return { clock, fired, notified, logs, t, scheduler }
}

describe('到点响铃（P2 Task 13）', () => {
  it('全量替换：上一份里不在这一份的必须被取消', () => {
    const s = setup()
    s.scheduler.set([item('a', s.clock.now + 1000), item('b', s.clock.now + 2000)])
    expect(s.scheduler.pending().sort()).toEqual(['a', 'b'])
    s.scheduler.set([item('b', s.clock.now + 2000)])
    expect(s.scheduler.pending()).toEqual(['b'])
    s.t.advance(1000)
    expect(s.notified, '被取消的那一条还是响了').toEqual([])
    s.t.advance(1000)
    expect(s.notified).toEqual(['b'])
  })

  it('到点弹一次、回执一次，然后从表里移走', () => {
    const s = setup()
    s.scheduler.set([item('a', s.clock.now + 500)])
    expect(s.t.nextIn()).toBe(500)
    s.t.advance(500)
    expect(s.notified).toEqual(['a'])
    expect(s.fired).toEqual(['a'])
    expect(s.scheduler.pending()).toEqual([])
  })

  it('同一个 key 重复排入不叠加；按 key 去重后只响一次', () => {
    const s = setup()
    s.scheduler.set([item('a', s.clock.now + 500), item('a', s.clock.now + 500)])
    expect(s.scheduler.pending()).toEqual(['a'])
    s.t.advance(500)
    expect(s.notified).toEqual(['a'])
  })

  it('超过 2^31-1 ms 的那一条分段续睡：总时长对得上、每一段都不超上限', () => {
    const s = setup()
    const far = s.clock.now + MAX_TIMEOUT_MS + 5_000
    s.scheduler.set([item('far', far)])
    expect(s.t.nextIn()).toBe(MAX_TIMEOUT_MS)
    s.t.advance(MAX_TIMEOUT_MS)
    // 第一段醒来后还剩 5000ms（而不是被截断成"立刻响"）
    expect(s.notified).toEqual([])
    expect(s.t.nextIn()).toBe(5_000)
    s.t.advance(5_000)
    expect(s.notified).toEqual(['far'])
  })

  it('rearm 会把已经过点的那条立刻补响（睡一夜之后回来）', () => {
    const s = setup()
    s.scheduler.set([item('a', s.clock.now + 60_000)])
    // 模拟系统睡眠：时钟直接跳过 10 分钟，但定时器没跑
    s.clock.now += 600_000
    s.scheduler.rearm()
    expect(s.notified).toEqual(['a'])
  })

  it('stop() 之后不再响，且表被清空', () => {
    const s = setup()
    s.scheduler.set([item('a', s.clock.now + 500)])
    s.scheduler.stop()
    s.t.advance(500)
    expect(s.notified).toEqual([])
    expect(s.scheduler.pending()).toEqual([])
  })

  it('弹窗那一步抛错不阻断回执，也不让同一条下一轮再响', () => {
    const clock = { now: 0 }
    const t = manualTimer(clock)
    const fired: string[] = []
    const logs: string[] = []
    const scheduler = createReminderScheduler({
      now: () => clock.now,
      timer: t.timer,
      notify: () => {
        throw new Error('系统通知服务不可用')
      },
      onFired: (k) => fired.push(k),
      log: (m) => logs.push(m),
    })
    scheduler.set([item('a', clock.now + 100)])
    t.advance(100)
    // 弹窗失败时这一条已经不在表里：先摘表再弹
    expect(scheduler.pending()).toEqual([])
    expect(fired).toEqual([])
    expect(logs.join('\n')).toMatch(/弹窗失败/)
  })
})
