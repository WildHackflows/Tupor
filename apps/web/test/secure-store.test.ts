import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ACCESS_KEY, PLUGIN_NAME, REFRESH_KEY,
  attachSecureStore, isNativePlatform, loadIntoMemory, peekAccess, peekRefresh,
  saveSession, secureStoreAvailable, useNativeSecureStore, wipeSession,
} from '../src/lib/secure-store.js'

/**
 * 假桥：Map 当存储 + 一条调用流水。够看清 TS 那一层到底往原生发了什么，
 * 也够钉住"原生那侧的两个验收格（强制停止还在 / 磁盘无明文）为什么在 jsdom 里只能读源码"。
 */
function fakeBridge(seed: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(seed))
  const calls: string[] = []
  let clearHook: (() => void) | null = null
  return {
    store,
    calls,
    /** 给"wipeSession 先清镜像再清存储"那一格用的钩子：clear 真落地时镜像必须已经空了。 */
    onClear(fn: () => void) {
      clearHook = fn
    },
    bridge: {
      async get(a: { key: string }) {
        calls.push(`get:${a.key}`)
        return { value: store.get(a.key) ?? null }
      },
      async set(a: { key: string; value: string }) {
        calls.push(`set:${a.key}`)
        // 与 Java 侧同一句口径：set 只写不删，空值当场拒绝，不做"顺手删掉"那种副作用。
        if (a.value === null || a.value === undefined) throw new Error('value 不能为空，要删除请用 remove')
        store.set(a.key, a.value)
      },
      async remove(a: { key: string }) {
        calls.push(`remove:${a.key}`)
        store.delete(a.key)
      },
      async clear() {
        calls.push('clear')
        if (clearHook) clearHook()
        store.clear()
      },
      async has(a: { key: string }) {
        calls.push(`has:${a.key}`)
        return { value: store.has(a.key) }
      },
      async keys() {
        calls.push('keys')
        return { keys: [...store.keys()] }
      },
    },
  }
}

const capScope = () => globalThis as unknown as Record<string, unknown>

beforeEach(() => {
  delete capScope()['Capacitor']
  attachSecureStore(null)
})

afterEach(() => {
  attachSecureStore(null)
  void wipeSession()
  delete capScope()['Capacitor']
  vi.restoreAllMocks()
})

describe('原生判据与"绝不降级"（R-P3-2）', () => {
  it('浏览器里没有 Capacitor：判据为假，useNativeSecureStore 返回 false 且不装桥', () => {
    expect(isNativePlatform()).toBe(false)
    expect(useNativeSecureStore()).toBe(false)
    expect(secureStoreAvailable()).toBe(false)
  })

  it('原生但插件没注册 = 抛错停在登录屏，不是悄悄换个地方存', () => {
    capScope()['Capacitor'] = { Plugins: {} }
    expect(isNativePlatform()).toBe(true)
    expect(() => useNativeSecureStore()).toThrow(new RegExp(PLUGIN_NAME))
    expect(() => useNativeSecureStore()).toThrow(/登录态无法保存/)
    expect(secureStoreAvailable()).toBe(false)
  })

  it('插件在的时候 useNativeSecureStore 把它装上', () => {
    const f = fakeBridge()
    capScope()['Capacitor'] = { Plugins: { [PLUGIN_NAME]: f.bridge } }
    expect(useNativeSecureStore()).toBe(true)
    expect(secureStoreAvailable()).toBe(true)
  })

  it('没有桥的时候 saveSession 直接拒绝，一个字节都不写进 localStorage', async () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem')
    const err = await saveSession('at', 'rt').then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(String(err)).toMatch(/没有可用的安全存储/)
    expect(spy).not.toHaveBeenCalled()
    expect(peekAccess()).toBeNull()
  })
})

describe('凭据只走那座桥', () => {
  it('saveSession 往桥里写那两枚固定键名，值原样、顺序是先 access 后 refresh', async () => {
    const f = fakeBridge()
    attachSecureStore(f.bridge)
    await saveSession('AT-1', 'RT-1')
    expect(f.calls).toEqual([`set:${ACCESS_KEY}`, `set:${REFRESH_KEY}`])
    expect(f.store.get(ACCESS_KEY)).toBe('AT-1')
    expect(f.store.get(REFRESH_KEY)).toBe('RT-1')
    expect(ACCESS_KEY).toBe('tupor.access_token')
    expect(REFRESH_KEY).toBe('tupor.refresh_token')
  })

  it('有桥在也不碰 localStorage / sessionStorage —— 这层的持久化只有一条口子', async () => {
    const f = fakeBridge()
    attachSecureStore(f.bridge)
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    await saveSession('AT-2', 'RT-2')
    expect(setItem).not.toHaveBeenCalled()
    expect(window.localStorage.length).toBe(0)
    expect(window.sessionStorage.length).toBe(0)
  })
})

describe('内存镜像：喂 authToken() 那个同步读点', () => {
  it('冷启动 loadIntoMemory 灌成功之后，同步就能读到那两枚', async () => {
    const f = fakeBridge({ [ACCESS_KEY]: 'AT-3', [REFRESH_KEY]: 'RT-3' })
    attachSecureStore(f.bridge)
    expect(peekAccess()).toBeNull()
    await expect(loadIntoMemory()).resolves.toBe(true)
    expect(peekAccess()).toBe('AT-3')
    expect(peekRefresh()).toBe('RT-3')
  })

  it('只有一半（库里没了 refresh）报 false，而且不留上一个会话的尾巴', async () => {
    const f = fakeBridge()
    attachSecureStore(f.bridge)
    await saveSession('AT-old', 'RT-old')
    f.store.delete(REFRESH_KEY)   // 模拟"access 写成了、refresh 那次 commit 失败"这一档残缺
    await expect(loadIntoMemory()).resolves.toBe(false)
    expect(peekAccess()).toBe('AT-old')
    expect(peekRefresh()).toBeNull()
  })

  it('没有桥时 loadIntoMemory 返回 false 而不是抛 —— 调用方靠返回值决定发不发请求', async () => {
    await expect(loadIntoMemory()).resolves.toBe(false)
  })

  it('wipeSession 先把镜像清干净再去清存储（顺序反过来就是"读得到但库里没有"）', async () => {
    const f = fakeBridge()
    attachSecureStore(f.bridge)
    await saveSession('AT-5', 'RT-5')
    f.onClear(() => {
      expect(peekAccess()).toBeNull()
      expect(peekRefresh()).toBeNull()
    })
    await wipeSession()
    expect(f.calls).toContain('clear')
    expect(f.store.size).toBe(0)
  })

  it('没有桥时 wipeSession 也算成功（登出不能被存储拽住）', async () => {
    await saveSession('AT-6', 'RT-6').catch(() => null)
    await expect(wipeSession()).resolves.toBeUndefined()
    expect(peekAccess()).toBeNull()
    expect(peekRefresh()).toBeNull()
  })
})

/**
 * Java 那三格为什么在这读源码：验收要真机（强制停止再冷启、`run-as` 读 shared_prefs），
 * jsdom 给不出。但这三格的**成因**都是单文件里的一个字面量，改错了不会有任何别的用例红 ——
 * 所以把字面量钉住是这台机器上唯一可行的替代判据，不是"看起来像判据"。
 */
describe('原生侧那三格在 jsdom 里只能钉字面量', () => {
  const javaPath = '../../android/android/app/src/main/java/top/wildcreator/tupor/TuporSecureStorePlugin.java'
  const mainPath = '../../android/android/app/src/main/java/top/wildcreator/tupor/MainActivity.java'
  const java = () => readFileSync(fileURLToPath(new URL(javaPath, import.meta.url)), 'utf8')

  it('插件名：TS 查的那一串 == Java 上 @CapacitorPlugin 的那一串', () => {
    expect(java()).toContain(`@CapacitorPlugin(name = "${PLUGIN_NAME}")`)
  })

  it('MainActivity 在 super.onCreate 之前 registerPlugin —— 晚一步桥已经建好，插件永远进不去', () => {
    const main = readFileSync(fileURLToPath(new URL(mainPath, import.meta.url)), 'utf8')
    const reg = main.indexOf('registerPlugin(TuporSecureStorePlugin.class)')
    const sup = main.indexOf('super.onCreate(savedInstanceState)')
    expect(reg).toBeGreaterThanOrEqual(0)
    expect(sup).toBeGreaterThanOrEqual(0)
    expect(reg).toBeLessThan(sup)
  })

  it('键名也加密（AES256_SIV），值也是 AES256_GCM —— 少了前者，xml 里连存了什么键都能读出来', () => {
    const src = java()
    expect(src).toContain('PrefKeyEncryptionScheme.AES256_SIV')
    expect(src).toContain('PrefValueEncryptionScheme.AES256_GCM')
    expect(src).toContain('MasterKey.KeyScheme.AES256_GCM')
  })

  it('落盘用 commit() 不用 apply() —— apply 是异步的，"强制停止还在"那一格量的就是它', () => {
    const src = java()
    expect(src).toContain('ed.commit()')
    expect(src).not.toMatch(/\.apply\(\)/)
  })

  it('没有任何退回普通 SharedPreferences 的口子（口径 2：打不开就报错）', () => {
    expect(java()).not.toContain('getSharedPreferences(')
  })

  it('set 只写不删：空值那一条分支存在，且它 reject 的是"用 remove"', () => {
    expect(java()).toContain('call.reject("value 不能为空，要删除请用 remove")')
  })
})
