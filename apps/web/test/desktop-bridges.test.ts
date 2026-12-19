import { afterEach, describe, expect, it } from 'vitest'
import type { ScheduledReminder } from '@tupor/core'
import { planDesktopSchedule } from '../src/stores/data.js'
import { desktopFacade } from '../src/lib/native.js'
import { pendingQuickAddText, queueQuickAdd, takeQuickAdd } from '../src/stores/ui.js'

const scheduled = (key: string, at: number, taskId = 't-1'): ScheduledReminder => ({
  id: `id-${key}`,
  task_id: taskId,
  remind_at: at,
  title: `任务 ${key}`,
  key,
  notification_id: 1,
})

describe('桌面通知投影（P2 Task 13 的纯函数那一半）', () => {
  it('已响过的 key 不排；其余逐条映射成主进程要的形状', () => {
    const items = planDesktopSchedule(
      [scheduled('a', 1000), scheduled('b', 2000, 't-2')],
      new Set(['a']),
    )
    expect(items).toEqual([
      { key: 'b', at: 2000, title: '任务 b', body: '提醒：任务 b', taskId: 't-2' },
    ])
  })

  it('空清单给空数组（不排任何东西也是一种合法结果）', () => {
    expect(planDesktopSchedule([], new Set())).toEqual([])
  })

  it('标题与时刻只从 core 的投影来 —— 这里不重算任何时间', () => {
    const [item] = planDesktopSchedule([scheduled('a', 42)], new Set())
    expect(item?.at).toBe(42)
    expect(item?.title).toBe('任务 a')
  })
})

describe('快速添加入队（P2 Task 12 的界面侧那一半）', () => {
  afterEach(() => {
    pendingQuickAddText.value = null
  })

  it('空白不登记，正常文本取一次就归位', () => {
    queueQuickAdd('   ')
    expect(pendingQuickAddText.value).toBeNull()
    queueQuickAdd('  买牛奶  ')
    expect(pendingQuickAddText.value).toBe('买牛奶')
    expect(takeQuickAdd()).toBe('买牛奶')
    expect(takeQuickAdd()).toBeNull()
  })

  it('后来的那句覆盖前一句（避免两次小窗提交排成两条）', () => {
    queueQuickAdd('第一句')
    queueQuickAdd('第二句')
    expect(takeQuickAdd()).toBe('第二句')
  })
})

describe('desktopFacade 只收窄"确实是函数"的能力', () => {
  afterEach(() => {
    Object.defineProperty(globalThis, '__tuporDesktop', { value: undefined, configurable: true, writable: true })
  })

  it('三个能力都在 → 都能取到；有一个不是函数 → 该字段缺席', () => {
    Object.defineProperty(globalThis, '__tuporDesktop', {
      configurable: true,
      writable: true,
      value: {
        platform: 'windows',
        webOrigin: 'https://tupor.wildcreator.top',
        appVersion: '0.1.0',
        onQuickAddText: () => undefined,
        scheduleReminders: () => undefined,
        onReminderFired: 'not-a-function',
      },
    })
    const facade = desktopFacade()
    expect(typeof facade?.onQuickAddText).toBe('function')
    expect(typeof facade?.scheduleReminders).toBe('function')
    expect(facade?.onReminderFired).toBeUndefined()
  })
})
