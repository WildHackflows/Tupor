import { describe, expect, it } from 'vitest'
import { createShutdown, type ShutdownStep } from '../src/main/shutdown.js'

const recorder = (order: string[]) => (name: string, behaviour: 'ok' | 'throw' | 'hang' = 'ok'): ShutdownStep => ({
  name,
  run: () => {
    order.push(name)
    if (behaviour === 'throw') throw new Error(`${name} 坏了`)
    if (behaviour === 'hang') return new Promise<void>(() => undefined)
    return undefined
  },
})

/** 手动定时器：让"卡住"那一格不必真等 2 秒。 */
const manualTimer = () => {
  const queue: Array<() => void> = []
  return {
    timer: {
      set: (fn: () => void) => {
        queue.push(fn)
        return queue.length - 1
      },
      clear: () => undefined,
    },
    flush: () => {
      for (const fn of queue.splice(0)) fn()
    },
  }
}

describe('关闭链（P2 Task 14）', () => {
  it('按声明顺序跑完每一步，并把成功/失败分名交回', async () => {
    const order: string[] = []
    const shutdown = createShutdown({
      steps: [recorder(order)('快捷键'), recorder(order)('通知'), recorder(order)('托盘')],
      log: () => undefined,
    })
    const r = await shutdown.run()
    expect(order).toEqual(['快捷键', '通知', '托盘'])
    expect(r).toEqual({ ok: ['快捷键', '通知', '托盘'], failed: [] })
  })

  it('某一步抛错不阻断后面的步骤，并留一句点名中文', async () => {
    const order: string[] = []
    const logs: string[] = []
    const shutdown = createShutdown({
      steps: [recorder(order)('通知', 'throw'), recorder(order)('托盘')],
      log: (m) => logs.push(m),
    })
    const r = await shutdown.run()
    expect(order).toEqual(['通知', '托盘'])
    expect(r.failed).toEqual(['通知'])
    expect(logs.join('\n')).toMatch(/通知/)
    expect(logs.join('\n')).toMatch(/继续关闭/)
  })

  it('卡住的那一步有上界：定时器到点后继续下一步', async () => {
    const order: string[] = []
    const logs: string[] = []
    const t = manualTimer()
    const shutdown = createShutdown({
      steps: [recorder(order)('卡住的那一家', 'hang'), recorder(order)('托盘')],
      log: (m) => logs.push(m),
      timer: t.timer,
      timeoutMs: 5,
    })
    const run = shutdown.run()
    // 让出事件循环：第一步进入 race，第二步还没开始
    await Promise.resolve()
    t.flush()
    const r = await run
    expect(order).toEqual(['卡住的那一家', '托盘'])
    expect(r.ok).toEqual(['卡住的那一家', '托盘'])
    expect(logs.join('\n')).toMatch(/超过 5ms/)
  })

  it('重复调用只跑一次（托盘退出 + 系统关机可能各触发一次 before-quit）', async () => {
    const order: string[] = []
    const shutdown = createShutdown({ steps: [recorder(order)('托盘')], log: () => undefined })
    await Promise.all([shutdown.run(), shutdown.run()])
    await shutdown.run()
    expect(order).toEqual(['托盘'])
    expect(shutdown.done()).toBe(true)
  })
})
