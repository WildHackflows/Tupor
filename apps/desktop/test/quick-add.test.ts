import { describe, expect, it } from 'vitest'
import { QUICK_ADD_HTML, createQuickAdd, quickAddWindowOptions, quickAddUrl, type QuickAddWindowLike } from '../src/main/quick-add.js'
import { DEFAULT_SHORTCUT, installShortcut, uninstallShortcut } from '../src/main/shortcut.js'

const fakeWindow = () => {
  const sent: Array<{ channel: string; payload: unknown }> = []
  const calls: string[] = []
  let destroyed = false
  const win: QuickAddWindowLike = {
    loadURL: async (url) => {
      calls.push(`load:${url.slice(0, 16)}`)
    },
    show: () => calls.push('show'),
    focus: () => calls.push('focus'),
    isDestroyed: () => destroyed,
    close: () => {
      destroyed = true
      calls.push('close')
    },
    webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
  }
  return { win, sent, calls }
}

const make = (over: Partial<Parameters<typeof createQuickAdd>[0]> = {}) => {
  const f = fakeWindow()
  const forwarded: unknown[] = []
  const logs: string[] = []
  let session = true
  let focused = 0
  const controller = createQuickAdd({
    createWindow: () => f.win,
    noticeChannel: 'notice',
    hasSession: () => session,
    focusMain: () => { focused += 1 },
    forward: (p) => forwarded.push(p),
    log: (m) => logs.push(m),
    ...over,
  })
  return {
    controller, forwarded, logs, sent: f.sent, calls: f.calls,
    setSession: (v: boolean) => { session = v },
    focused: () => focused,
  }
}

describe('快速添加小窗（P2 Task 12）', () => {
  it('小窗 preload 是独立一份，且通道名走 argv（不在 preload 里写字面量）', () => {
    const opts = quickAddWindowOptions('C:/app/preload/quick-add.cjs', 'ch-1', 'ch-2')
    expect(opts.webPreferences.preload.endsWith('quick-add.cjs')).toBe(true)
    expect(opts.webPreferences.preload).not.toContain('preload.cjs')
    expect(opts.webPreferences.sandbox).toBe(true)
    expect(opts.webPreferences.contextIsolation).toBe(true)
    expect(opts.webPreferences.nodeIntegration).toBe(false)
    expect(opts.webPreferences.additionalArguments).toEqual(['--tupor-quickadd-channel=ch-1', '--tupor-quickadd-notice=ch-2'])
  })

  it('页面只依赖 __tuporQuickAdd 一座桥，且空文本不发车', () => {
    expect(QUICK_ADD_HTML).toContain('window.__tuporQuickAdd')
    expect(QUICK_ADD_HTML).toContain("if (text.trim() === '') return")
    expect(QUICK_ADD_HTML).toContain('isComposing')
    expect(quickAddUrl()).toContain('data:text/html;charset=utf-8,')
  })

  it('提交：合法文本走唯一转发口，然后关窗', () => {
    const m = make()
    m.controller.open()
    expect(m.controller.submit({ text: '买牛奶' })).toBe('forwarded')
    expect(m.forwarded).toEqual([{ text: '买牛奶' }])
    expect(m.calls).toContain('close')
  })

  it('空文本 / 纯空白 / 超长被拒，不转发也不关窗', () => {
    const m = make()
    m.controller.open()
    for (const bad of [{ text: '' }, { text: '   ' }, { text: 'x'.repeat(501) }, null, []]) {
      expect(m.controller.submit(bad)).toBe('rejected')
    }
    expect(m.forwarded).toEqual([])
    expect(m.calls).not.toContain('close')
  })

  it('没登录：不转发、把主窗口拉到前面、小窗里有一句中文', () => {
    const m = make()
    m.setSession(false)
    m.controller.open()
    expect(m.controller.submit({ text: '买牛奶' })).toBe('not-logged-in')
    expect(m.forwarded).toEqual([])
    expect(m.focused()).toBe(1)
    expect(m.sent.at(-1)?.channel).toBe('notice')
    expect(String(m.sent.at(-1)?.payload)).toMatch(/登录/)
  })
})

describe('全局快捷键（P2 Task 12）', () => {
  it('首选键装上了就用它', () => {
    const registered: string[] = []
    const r = installShortcut('Ctrl+Alt+T', () => undefined, {
      registry: { register: (a) => { registered.push(a); return true }, unregister: () => undefined },
      log: () => undefined,
    })
    expect(r).toEqual({ ok: true, active: 'Ctrl+Alt+T', reason: null })
    expect(registered).toEqual(['Ctrl+Alt+T'])
  })

  it('被占用时回落到缺省键，并说明原因', () => {
    const logs: string[] = []
    const r = installShortcut('Ctrl+Alt+T', () => undefined, {
      registry: {
        register: (a) => a === DEFAULT_SHORTCUT,
        unregister: () => undefined,
      },
      log: (m) => logs.push(m),
    })
    expect(r.ok).toBe(true)
    expect(r.active).toBe(DEFAULT_SHORTCUT)
    expect(r.reason).toMatch(/占用/)
    expect(logs.join('\n')).toMatch(/回落/)
  })

  it('两个都占用：大声失败，active 是空串（别把想注册的说成注册上的）', () => {
    const r = installShortcut('Ctrl+Alt+T', () => undefined, {
      registry: { register: () => false, unregister: () => undefined },
      log: () => undefined,
    })
    expect(r.ok).toBe(false)
    expect(r.active).toBe('')
    expect(r.reason).toMatch(/按不出快速添加/)
  })

  it('卸载只卸载真正注册上的那一枚；空串什么都不卸', () => {
    const removed: string[] = []
    const registry = { register: () => true, unregister: (a: string) => removed.push(a) }
    uninstallShortcut('', registry)
    uninstallShortcut(DEFAULT_SHORTCUT, registry)
    expect(removed).toEqual([DEFAULT_SHORTCUT])
  })
})
