import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  attachDeepLink, beginLogin, consumeAuthUrl, drainLaunchUrl, parseAuthUrl, parseDeeplink,
  resetConsumedLink, setTaskLinkHandler, startNativeLogin, taskLinkTarget,
} from '../src/lib/native-login.js'
import { attachSecureStore, peekAccess, wipeSession } from '../src/lib/secure-store.js'

/**
 * Task 26c 第 2 件：`tupor://task/<id>` 那条深链分支（R-P3-Y-7 / 计划 Task 26 Step 3 的点击那一半）。
 *
 * 裁决来源逐条对着写：
 * - **不许新写第二个解析器、不许 `new URL()`**（R-P3-Y-7 + X-2 硬约束②）：路由判定必须与 `tupor://auth`
 *   共用同一次「按 `#` 手工拆」，本文件顶部行为用例钉形状、末尾源码级钉子钉"没去问 URL 引擎"。
 * - **跨引擎两份输入都要有**（R-P3-Y-7 判据句）：`host='auth'` 那类形状（Chrome 153 / jsdom 给 host）与
 *   `host='' / pathname='//task'` 那类形状（Chrome 113 给 host）是同一条**字符串**在两个引擎里的读法，
 *   按字符串判的实现两边都走到同一分支；下面 `跨引擎两份形状` 那一格把两种读法各自对应的原始输入都喂进去。
 * - 受害者（写进名字里）：小组件那一行点了没反应；或者更坏 —— 按 `new URL().host` 判的写法在 jsdom 全绿、
 *   在旧引擎的真机上永远不认（深链登录那一格 2026-10-10 之前就红过一模一样的一次）。
 */

const ACCESS = 'eyJhbGciOiJIUzI1NiJ9.AT-SENTINEL'
const REFRESH = 'RT-SENTINEL-0123456789'
const PENDING = 'testclientnonce-0001'
const TASK_ID = '018f9c2e-7d3b-7a41-9e2c-1f2e3d4a5b6c'

const authLink = (): string =>
  `tupor://auth#access_token=${encodeURIComponent(ACCESS)}&refresh_token=${encodeURIComponent(REFRESH)}&expires_in=900&state=${PENDING}`

function fakeDeepLink(initial: string | null = null) {
  let url = initial
  const calls: string[] = []
  let onOpenUrl: ((data: { url?: string | null }) => void) | null = null
  return {
    calls,
    peek: () => url,
    emit: (v: string) => { url = v; if (onOpenUrl) onOpenUrl({ url: v }) },
    bridge: {
      async getLaunchUrl() { calls.push('getLaunchUrl'); return { url } },
      async clearLaunchUrl() { calls.push('clearLaunchUrl'); url = null },
      async openExternal(a: { url: string }) { calls.push(`openExternal:${a.url}`) },
      addListener(event: 'openUrl', cb: (data: { url?: string | null }) => void) {
        if (event !== 'openUrl') throw new Error(`监听器名不对：${event}`)
        onOpenUrl = cb
        calls.push('addListener')
        return { remove: async () => { onOpenUrl = null } }
      },
    },
  }
}

function fakeStore() {
  const store = new Map<string, string>()
  const calls: string[] = []
  return {
    store,
    calls,
    bridge: {
      async get(a: { key: string }) { return { value: store.get(a.key) ?? null } },
      async set(a: { key: string; value: string }) { calls.push(`set:${a.key}`); store.set(a.key, a.value) },
      async remove(a: { key: string }) { store.delete(a.key) },
      async clear() { store.clear() },
      async has(a: { key: string }) { return { value: store.has(a.key) } },
      async keys() { return { keys: [...store.keys()] } },
    },
  }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve()
  await new Promise((r) => setTimeout(r, 0))
}

beforeEach(async () => {
  delete (globalThis as unknown as Record<string, unknown>)['Capacitor']
  attachDeepLink(null)
  attachSecureStore(null)
  setTaskLinkHandler(null)
  resetConsumedLink()
  taskLinkTarget.value = null
  await beginLogin(PENDING)
})

afterEach(() => {
  attachDeepLink(null)
  attachSecureStore(null)
  setTaskLinkHandler(null)
  resetConsumedLink()
  taskLinkTarget.value = null
  void wipeSession()
  vi.restoreAllMocks()
})

describe('读那条 URL：同一次手工拆，两条分岔（R-P3-Y-7）', () => {
  it('tupor://task/<id> 读出 taskId，id 与字符串里那枚逐字符相等（小组件的行就是靠它点回去的）', () => {
    const p = parseDeeplink(`tupor://task/${TASK_ID}`)
    expect(p.kind).toBe('task')
    if (p.kind === 'task') expect(p.taskId).toBe(TASK_ID)
  })

  it('带尾斜杠也认且 id 不含斜杠（不许再去问 URL 引擎 —— `new URL()` 的 pathname 会把尾斜杠带回来）', () => {
    const p = parseDeeplink(`tupor://task/${TASK_ID}/`)
    expect(p.kind).toBe('task')
    if (p.kind === 'task') expect(p.taskId).toBe(TASK_ID)
  })

  it('`#` 之后的一切不参与路由：tupor://task/<id>#任意片段 读出的 id 不多不少', () => {
    const p = parseDeeplink(`tupor://task/${TASK_ID}#focus=1&x=2`)
    expect(p.kind).toBe('task')
    if (p.kind === 'task') expect(p.taskId).toBe(TASK_ID)
  })

  it('跨引擎两份形状走同一分支：新形状（URL 引擎给 host=task）与旧形状（host=“”、pathname=//task…）源自同一条字符串，按字符串判的两边都到得了', () => {
    // 这两枚"输入"的差别不在字符串（字符串本来就一样），而在**引擎会怎么读它**：
    // Chrome 153 / jsdom 把 `tupor://task/<id>` 读成 host='task'，Chrome 113 读成 host='' + pathname='//task/<id>'。
    // 按字符串拆的实现不吃引擎的账 —— 所以两种形状各自喂一条真实到过的字符串形状：
    // 带 fragment 的（登录链那一条，旧引擎时代真送达过）与不带 fragment 的（小组件 PendingIntent 这一条）。
    const auth = parseDeeplink(authLink())
    expect(auth.kind).toBe('auth')
    const task = parseDeeplink(`tupor://task/${TASK_ID}`)
    expect(task.kind).toBe('task')
    // 旧引擎对同一条 task 串的读法（host='' / pathname='//task/…'）不该影响结果：
    // 拿 `new URL` 复现那一读法再对照 —— 这是"按 host 判"的写法在 113 上永远不认的直接证据。
    const asUrl = new URL(`tupor://task/${TASK_ID}`)
    expect(asUrl.host, 'jsdom/whatwg 给的是 host=task；旧 WebView 给的是 host=“” —— 两种读法都不许影响上面的结果').toBe('task')
    if (task.kind === 'task') expect(task.taskId).toBe(TASK_ID)
  })

  it('这些形状都不算任务深链：空 id、两段、前缀多个字母、大写、没有 //、别的 scheme', () => {
    for (const bad of [
      'tupor://task/',
      'tupor://task//',
      `tupor://task/${TASK_ID}/extra`,
      'tupor://taskx/abc',
      'tupor://Task/abc',
      'tupor:task/abc',
      'https://task/abc',
      '完全不像 URL 的一串',
    ]) {
      expect(parseDeeplink(bad).kind, bad).toBe('reject')
    }
  })

  it('id 里带查询问号不算（两段式输入不许被当成一枚 id 放行）', () => {
    expect(parseDeeplink(`tupor://task/${TASK_ID}?x=1`).kind).toBe('reject')
  })

  it('auth 分岔一字不挪：parseAuthUrl 对 auth 链与对 task 链的既有合同都原样（不许改弱既有断言）', () => {
    const good = parseAuthUrl(authLink())
    expect(good.ok).toBe(true)
    if (good.ok) expect(good.handoff).toEqual({ access: ACCESS, refresh: REFRESH, expiresIn: 900 })
    // 旧合同：task 链不是登录回跳（这条在 `native-login.test.ts` 钉着，这里钉"新分支没把它翻案"）。
    const task = parseAuthUrl(`tupor://task/${TASK_ID}`)
    expect(task.ok, 'task 深链竟然被 parseAuthUrl 当成了登录回跳').toBe(false)
    if (!task.ok) expect(task.reason).not.toContain(TASK_ID)
  })
})

describe('消费那条深链：任务分支不碰凭据，但照旧清原生侧（Task 26 Step 3 + 口径 2）', () => {
  it('drain 到 tupor://task/<id>：清 launchUrl、落 taskLinkTarget、通知处理器，回 {status:task}', async () => {
    const d = fakeDeepLink(`tupor://task/${TASK_ID}`)
    const s = fakeStore()
    const seen: string[] = []
    attachDeepLink(d.bridge)
    attachSecureStore(s.bridge)
    setTaskLinkHandler(() => { seen.push('handled') })
    const r = await drainLaunchUrl()
    expect(r).toEqual({ status: 'task', taskId: TASK_ID })
    expect(d.calls).toEqual(['getLaunchUrl', 'clearLaunchUrl'])
    expect(taskLinkTarget.value).toBe(TASK_ID)
    expect(seen).toEqual(['handled'])
    // 阳性对照的另一半：任务深链**不该**往 Keystore 写任何东西（写了就是把别人塞的链当凭据落盘）。
    expect(s.calls).toEqual([])
    expect(peekAccess()).toBeNull()
  })

  it('运行中 openUrl 送来的任务深链同样走这一分支（点了小组件时应用在前台的那条路）', async () => {
    const d = fakeDeepLink(null)
    const seen: string[] = []
    attachDeepLink(d.bridge)
    setTaskLinkHandler(() => { seen.push(taskLinkTarget.value ?? 'null') })
    expect((await startNativeLogin()).status).toBe('none')
    d.emit(`tupor://task/${TASK_ID}`)
    await settle()
    expect(seen).toEqual([TASK_ID])
    expect(taskLinkTarget.value).toBe(TASK_ID)
  })

  it('同一条任务深链只吃一次（去重与 auth 链同一份 lastConsumed）', async () => {
    const d = fakeDeepLink(`tupor://task/${TASK_ID}`)
    const seen: number[] = []
    attachDeepLink(d.bridge)
    setTaskLinkHandler(() => { seen.push(1) })
    expect((await drainLaunchUrl()).status).toBe('task')
    expect((await drainLaunchUrl()).status).toBe('none')
    expect(seen).toHaveLength(1)
  })

  it('consumeAuthUrl 直接吃任务深链：invalid 且不落凭据（老合同原样；阳性对照是同一条里的 auth 链落了盘）', async () => {
    const s = fakeStore()
    attachSecureStore(s.bridge)
    const r = await consumeAuthUrl(`tupor://task/${TASK_ID}`)
    expect(r.status).toBe('invalid')
    expect(s.calls).toEqual([])
    // 阳性对照：同一座桥上 auth 链照常落盘（任务分支没把消费口堵死）。
    expect((await consumeAuthUrl(authLink())).status).toBe('saved')
    expect(peekAccess()).toBe(ACCESS)
  })

  it('坏形状（空 id / 两段）走 reject：不通知处理器、不动 taskLinkTarget，但原生侧照样清掉', async () => {
    const d = fakeDeepLink('tupor://task/')
    const s = fakeStore()
    let handled = 0
    attachDeepLink(d.bridge)
    attachSecureStore(s.bridge)
    setTaskLinkHandler(() => { handled += 1 })
    const r = await drainLaunchUrl()
    expect(r.status).toBe('invalid')
    expect(handled).toBe(0)
    expect(taskLinkTarget.value).toBeNull()
    expect(d.calls).toContain('clearLaunchUrl')
  })
})

/**
 * 源码级形状护栏（与 `widget.test.ts` 的 `notificationId` 钉子、`alarms.test.ts` 的 ghost 扫描同一族）：
 * 纯负向断言在本仓不许当唯一判据 —— 它的阳性对照就是上面整文件的行为用例（两条分岔都真走到了）。
 * 这一格钉的是变异 26c-M2「把任务分支改成 `new URL()` 取 host」：那种写法在这台 jsdom 上行为用例可能全绿
 * （whatwg 给 host='task'），但在 Chrome 113 形状的引擎上永远 reject —— 字符串级钉子让它在提交前就红。
 */
describe('深链解析里不许长出 `new URL(` 这一枚调用（跨引擎判死的形状钉）', () => {
  it('native-login.ts 不自己拆串；拆串纪律住在 core 的 deeplink.ts 且仍是手工拆', () => {
    const base = String(import.meta.url)
    const webSrc = readFileSync(base.startsWith('file:') ? fileURLToPath(new URL('../src/lib/native-login.ts', base))
      : '../src/lib/native-login.ts', 'utf8')
    // 2026-11 并流之后解析器搬进了 core：web 这一份只 re-export，所以它更不该出现 `new URL(`。
    expect(webSrc.includes('new URL('), 'native-login.ts 里出现了 new URL( —— 路由又去问 URL 引擎了（113/153 实测给过相反答案）').toBe(false)
    // 阳性对照跟着搬家的判据走：手工拆串与 URLSearchParams 都必须真的在 core 那份实现里。
    const coreSrc = readFileSync(base.startsWith('file:') ? fileURLToPath(new URL('../../../packages/core/src/deeplink.ts', base))
      : '../../../packages/core/src/deeplink.ts', 'utf8')
    expect(coreSrc.includes("indexOf('#')"), "core 的 deeplink.ts 里没找到按 '#' 手工拆的那一句").toBe(true)
    expect(coreSrc.includes('URLSearchParams'), 'auth 分支的片段解析不见了（合同被整段搬走的征兆）').toBe(true)
  })
})
