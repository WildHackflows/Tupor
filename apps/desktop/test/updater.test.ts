import { describe, expect, it } from 'vitest'
import { createUpdater, type UpdaterApi } from '../src/main/updater.js'

const fakeApi = (over: Partial<UpdaterApi> = {}): UpdaterApi & { handlers: Map<string, (p?: unknown) => void> } => {
  const handlers = new Map<string, (p?: unknown) => void>()
  return {
    handlers,
    checkForUpdates: async () => null,
    on: (event, cb) => {
      handlers.set(event, cb)
    },
    ...over,
  }
}

const logs: string[] = []
const deps = (api: UpdaterApi, over: { isPackaged?: boolean; allowInDev?: boolean; timer?: never } = {}) => ({
  api,
  isPackaged: over.isPackaged ?? true,
  ...(over.allowInDev === undefined ? {} : { allowInDev: over.allowInDev }),
  log: (m: string) => logs.push(m),
})

describe('更新器（P2 Task 18）', () => {
  it('开发态：一次 checkForUpdates 都不打，状态是 disabled', async () => {
    let calls = 0
    const api = fakeApi({ checkForUpdates: async () => { calls += 1; return null } })
    const u = createUpdater(deps(api, { isPackaged: false }))
    expect(u.status().state).toBe('disabled')
    expect(await u.check()).toBe('disabled')
    expect(calls).toBe(0)
  })

  it('打包态：发现新版本 → available + 版本号；事件路径同样接住', async () => {
    const api = fakeApi({ checkForUpdates: async () => ({ updateInfo: { version: '0.2.0' } }) })
    const u = createUpdater(deps(api))
    expect(await u.check()).toBe('available')
    expect(u.status()).toMatchObject({ state: 'available', version: '0.2.0' })

    const api2 = fakeApi()
    const u2 = createUpdater(deps(api2))
    api2.handlers.get('update-available')?.({ version: '0.3.0' })
    expect(u2.status()).toMatchObject({ state: 'available', version: '0.3.0' })
  })

  it('已经是最新 → idle，版本号保持 null', async () => {
    const api = fakeApi({ checkForUpdates: async () => null })
    const u = createUpdater(deps(api))
    expect(await u.check()).toBe('idle')
    expect(u.status()).toMatchObject({ state: 'idle', version: null })
  })

  it('连续失败最多 3 次，之后停在 error，不再无限重试', async () => {
    let calls = 0
    const api = fakeApi({ checkForUpdates: async () => { calls += 1; throw new Error('离线') } })
    const timers: Array<() => void> = []
    const u = createUpdater({
      ...deps(api),
      timer: { set: (fn) => { timers.push(fn); return timers.length }, clear: () => undefined },
    })
    await u.check()
    expect(calls).toBe(1)
    expect(timers.length).toBe(1)
    // 把排上的重试真跑掉，直到上界
    for (let i = 0; i < 5 && timers.length > 0; i += 1) {
      const fn = timers.shift()
      fn?.()
      await new Promise((r) => setTimeout(r, 0))
    }
    expect(calls).toBe(3)
    expect(u.status().state).toBe('error')
    expect(timers.length).toBe(0)
  })

  it('没下载好时 install 是空动作并说明；有可用更新时调用 quitAndInstall', () => {
    let installed = 0
    const api = fakeApi({ quitAndInstall: () => { installed += 1 } })
    const u = createUpdater(deps(api))
    expect(u.install()).toBe(false)
    expect(installed).toBe(0)
    api.handlers.get('update-available')?.({ version: '1.0.0' })
    expect(u.install()).toBe(true)
    expect(installed).toBe(1)
  })
})
