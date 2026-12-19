import { afterEach, describe, expect, it } from 'vitest'
import { authEntryKind, startAuth } from '../src/lib/auth-entry.js'

/**
 * 三端登录入口的唯一分岔（`lib/auth-entry.ts`）。
 *
 * 这一层是"安装版点登录卡死"修复的**界面侧那一半**：桌面分支必须走主进程的
 * `desktop.startLogin`（应用内窗口），旧壳没有这一枚时只许报"请更新"，**绝不许**回落到
 * `location.href` —— 那条路会再走一遍 `shell.openExternal`，也就是把要修掉的卡死引回来。
 */

const scope = globalThis as unknown as Record<string, unknown>

const desktopWith = (startLogin?: () => Promise<{ ok: boolean; reason?: string }>): void => {
  scope['__tuporDesktop'] = {
    platform: 'windows',
    webOrigin: 'https://tupor.test',
    appVersion: '0.1.0',
    ...(startLogin === undefined ? {} : { startLogin }),
  }
}

afterEach(() => {
  delete scope['__tuporDesktop']
  delete scope['Capacitor']
})

describe('登录入口的分岔', () => {
  it('桌面壳：走主进程的应用内登录，并把它的结果原样交回去', async () => {
    desktopWith(async () => ({ ok: true }))
    expect(authEntryKind()).toBe('desktop')
    await expect(startAuth()).resolves.toEqual({ ok: true })
  })

  it('桌面壳：窗口被关掉时把那句中文交给登录屏', async () => {
    desktopWith(async () => ({ ok: false, reason: '登录窗口已关闭，登录没有完成。' }))
    await expect(startAuth()).resolves.toEqual({ ok: false, reason: '登录窗口已关闭，登录没有完成。' })
  })

  it('旧桌面壳（preload 没有 startLogin）：报"请更新"，不回落 location.href', async () => {
    desktopWith()
    const r = await startAuth()
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/更新/)
  })

  it('主进程抛错：收成一句可显示的中文，而不是 unhandled rejection', async () => {
    desktopWith(async () => { throw new Error('窗口打不开') })
    const r = await startAuth()
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/窗口打不开/)
  })

  it('原生壳但没配 API 地址：在打开任何东西之前就把那句缺变量说出来', async () => {
    scope['Capacitor'] = { isNativePlatform: () => true, Plugins: {} }
    expect(authEntryKind()).toBe('native')
    const r = await startAuth()
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/VITE_API_BASE/)
  })
})
