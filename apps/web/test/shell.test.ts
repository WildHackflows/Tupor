import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import type { Component } from 'vue'
import { createMemoryHistory, type RouterHistory } from 'vue-router'
import { flushPromises, mount } from '@vue/test-utils'
import { initialStatus, type List, type PullResponse, type PushResponse } from '@tupor/core'
import { SyncEngine } from '@tupor/core/sync/engine'
import App from '../src/App.vue'
import AppSidebar from '../src/components/AppSidebar.vue'
import AppTopbar from '../src/components/AppTopbar.vue'
import SyncBadge from '../src/components/SyncBadge.vue'
import { createAppRouter, isPublicShell, routes } from '../src/router.js'
import {
  BEFORE_INSTALL_PROMPT, INSTALL_PROMPT_TEXT, resetInstallPrompt, stopInstallPrompt,
} from '../src/lib/install-prompt.js'
import { startWindowSyncHooks, wire } from '../src/lib/wire.js'
import { setNowSource } from '../src/lib/clock.js'
import { lastError, pendingCode, setExchange } from '../src/lib/sso.js'
import { dbNameFor, dropLocalDb, ensureAdapter, openDatabase } from '../src/lib/db.js'
import { offlineBoot } from '../src/lib/last-user.js'
import { addList, addTask, patchList, state } from '../src/stores/data.js'
import { attachEngine, engine, onStatus, sync } from '../src/stores/sync.js'
import { session } from '../src/stores/session.js'
import { AUTH_EXPIRED_BODY, clockNow, jsonResponse, loginAndBootstrap, mePayload, must, stubFetch, tickClock } from './helpers/identity.js'

/**
 * Task 25 的外壳与路由（R35 全 15 条的落点）。
 *
 * 三条贯穿全文件的纪律：
 * ① `fake-indexeddb/auto` 由 `test/setup.ts` 注入，本文件顶部不再 import（R35-10）；
 * ② 复位 `sync` 一律走 `initialStatus()`，不手抄字段（R35-10：SyncStatus 增位时手抄会静默漏一位）；
 * ③ 身份只读 `session.state` / `requireUser()`，外壳源码里不许出现 `session.user`（R35-15）。
 */

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string): string => readFileSync(path.join(WEB_ROOT, rel), 'utf8')
/** 视图目录里的 `.vue` 名单（R41-10 那条源码级占位扫描用）。 */
const listViews = (): string[] =>
  readdirSync(path.join(WEB_ROOT, 'src/views'))
    .filter((f) => f.endsWith('.vue'))
    .map((f) => `src/views/${f}`)
/** 注释里出现 `session.user` 是给人看的说明，不是读取处：先剥注释再扫（与 session.test.ts 同族）。 */
const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
const code = (rel: string): string => stripComments(read(rel))

/**
 * P1 的七屏（R38-2 / R38-3 / R39 / R40-9 / R41-10）+ P4 交的三屏（日历、统计、专注）= 十格：
 * 路径 → 真实视图在**这台默认桩一切 401 的外壳里**必然给出的那一句。
 */
const LANDED: ReadonlyArray<{ path: string; text: string }> = [
  { path: '/today', text: '今天没有安排' },
  { path: '/inbox', text: '收集箱是空的' },
  // 这一格里 `state.lists` 在用例的 beforeEach 被清空，`/list/l1` 落的就是真实清单视图那句「找不到」；
  // 有任务的那一屏由 Task 29 自己的用例走真路由钉（`lists-tags-search.test.ts`）。
  { path: '/list/l1', text: '清单不存在或已被删除' },
  { path: '/tags', text: '还没有标签' },
  // P4 的两屏：空库时各自必然给出的那一句（日历没人点格子就是那句提示，统计没有可数的事物时给空态）。
  { path: '/calendar', text: '点一天看它的任务' },
  { path: '/stats', text: '还没有可统计的清单内容' },
  // P4 第五批那一屏：默认桩给不出身份也照样渲染（专注是本机一格的读侧投影，一个 API 都不发）。
  { path: '/focus', text: '专注还没开始' },
  { path: '/search', text: '输入关键词搜索任务与备注' },
  // 回收站视图的数据源是 GET /api/trash（R40-1），而本文件的默认网络桩一切都回 401 ——
  // 真实视图在这一点上的必然输出就是那句服务器的中文；占位视图给不出它，也不会有 h1「回收站」以外的内容。
  { path: '/trash', text: '会话已失效，请重新登录' },
  // 设置页同一处现场（R41-10 把这一格从占位翻成正向断言）：账号区那份用量只认 GET /api/me，
  // 而本文件的默认桩给它 401，于是真实视图必然给出「用量载入失败，点击重试」——
  // 占位视图既发不出这一发请求，也给不出这句话。
  { path: '/settings', text: '用量载入失败，点击重试' },
  // Task 21 那一屏（系统分享的落点）：不带任何 query 打开时既没有可预告的东西，也不该摆一颗确认按钮 ——
  // 它给的就是这句空态。（这一格必须进名单，否则上面那条与路由表对照的护栏会当场红。）
  { path: '/share-target', text: '没有收到要分享的内容' },
  // Task 25a 那一屏（端上闹钟的三格权限）：浏览器里既没有那座桥也不该去敲它，
  // 于是这一屏第一帧给的就是那句「这一屏是给装到手机上的应用用的」。
  // 同一格还顺手钉住路由位：注册在 `/:any(.*)` 之后时这一跳落回今日，那句话就出不来 ——
  // 那是一种静默行为（不报错、不红），只有拿名单与路由表对照才照得出来。
  { path: '/phone-setup', text: '只在 Android 安装版里生效' },
]

/**
 * 仍然是占位的视图：**空集**。
 * R41-10 把 `/settings`（Task 31）替成真实视图之后，所有入口全是落地视图。这一格留在这里当"应当为空"的
 * 判据本身（下面那条用例同时扫源码确认没有任何一屏还挂着占位文案），而不是被整条删掉。
 */
const PLACEHOLDERS: ReadonlyArray<{ path: string; text: string }> = []

/** 十屏（Task 25 的 R35-1 那一格靠它们撑住 typecheck 与 build）。 */
const SCREENS = [...LANDED, ...PLACEHOLDERS]

const LIST_ROW: List = {
  id: 'l1', user_id: 'u1', name: '工作', color: '#2563eb', icon: 'list', sort_order: 1,
  archived_at: null, rev: 0, client_updated_at: 1, updated_at: 1, deleted_at: null,
}

/** 一台什么都不发的同步 API：外壳用例只关心「这一轮到没轮到服务器」。 */
const quietApi = (): { push: Mock; pull: Mock } => ({
  push: vi.fn(async (): Promise<PushResponse> => ({ accepted: [], conflicts: [], rejected: [], server_now: clockNow(), clock_skew: false })),
  pull: vi.fn(async (): Promise<PullResponse> => ({ rows: [], next_rev: 0, has_more: false })),
})

interface StubTimer {
  /** 交给引擎的那只桩（`SyncEngineDeps.timer` 的形状）。 */
  api: { set: (fn: () => unknown, ms: number) => unknown; clear: (handle: unknown) => void }
  /** 被安排过多少次定时器 —— 「这台引擎还活着」的唯一观测面。 */
  counter: { sets: number }
}

/**
 * 可数的定时器桩（R35-4 的观测面）。
 * `set` 里装了立刻清：桩只数次数，绝不让定时器真的响 —— 否则「旧引擎自己又跑了一轮」会混进判据里。
 */
const countingTimer = (): StubTimer => {
  const counter = { sets: 0 }
  return {
    counter,
    api: {
      set(fn: () => unknown, ms: number): unknown {
        const handle = setTimeout(() => { void fn() }, ms)
        clearTimeout(handle)
        counter.sets += 1
        return handle
      },
      clear: (handle: unknown): void => { clearTimeout(handle as ReturnType<typeof setTimeout>) },
    },
  }
}

/** IDB 的完成要过宏任务，一次 flushPromises 不够：转几轮再落判据。 */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

/**
 * VTU 不会自己卸载（`enableAutoUnmount` 没开），而外壳的走针是 `setInterval`：
 * 不卸载就是把一只走针漏给后面每一条用例 —— 它会替 `state.now` 走路，把 R35-7 那条判据变成假通过。
 */
const live: { unmount: () => void }[] = []
const track = <T extends { unmount: () => void }>(w: T): T => {
  live.push(w)
  return w
}
const unmountAll = (): void => {
  for (const w of live.splice(0)) w.unmount()
}

/** 收尾：停引擎、给在途事务落地的时间，再删库。顺序就是「删不掉」与「删得掉」的分别。 */
const releaseEngines = async (): Promise<void> => {
  engine()?.stop()
  attachEngine(null)
  await settle()
}

/** 装好路由再挂 App：路由先跑到 `to`，外壳第一帧就是那一屏（占位视图是异步 import，故再 flush 一次）。 */
const mountApp = async (history: RouterHistory, to: string) => {
  const router = createAppRouter(history)
  await router.push(to)
  const w = track(mount(App, { global: { plugins: [router] } }))
  await flushPromises()
  return { router, w }
}

const mountWithRouter = (comp: Component) => track(mount(comp, { global: { plugins: [createAppRouter(createMemoryHistory())] } }))

const authedAs = (userId: string): void => {
  session.user = mePayload(userId).user
  session.state = 'authed'
}

let machineTz = 'UTC'
let defaultFetch: { restore: () => void } = { restore: (): void => undefined }

beforeEach(() => {
  vi.useRealTimers()
  attachEngine(null)
  Object.assign(sync, initialStatus())
  session.user = null
  session.state = 'unknown'
  state.tasks = []
  state.lists = []
  state.tags = []
  state.taskTags = []
  pendingCode.value = null
  lastError.value = null
  sessionStorage.clear()
  history.replaceState({}, '', '/')
  // 走针与写入戳读同一个源（R33-8）：测试里这个源就是 helpers 那把指针时钟。
  setNowSource(() => clockNow())
  machineTz = Intl.DateTimeFormat().resolvedOptions().timeZone
  setExchange(async (): Promise<void> => undefined)
  // 默认的网络桩：外壳用例导航时会敲守卫，守卫在身份没探明时要 probe —— 不打桩那一句就是
  // "往真端口发一次没人应答的 fetch"，用例红在一个与判据无关的挂钟上（本文件要导航的用例都不关心身份）。
  defaultFetch = stubFetch(async () => jsonResponse(401, AUTH_EXPIRED_BODY))
})

afterEach(async () => {
  unmountAll()
  await releaseEngines()
  defaultFetch.restore()
  vi.useRealTimers()
  Object.assign(sync, initialStatus())
})

describe('SyncBadge 文案（全中文，spec §10）', () => {
  it('待同步条数', () => {
    Object.assign(sync, initialStatus(), { online: false, pending: 3 })
    expect(mountWithRouter(SyncBadge).text()).toBe('离线，3 条待同步')
  })

  it('正在同步', () => {
    Object.assign(sync, initialStatus(), { syncing: true, pending: 1 })
    expect(mountWithRouter(SyncBadge).text()).toBe('正在同步…')
  })

  it('成功同步过之后的干净状态才说「已同步」', () => {
    Object.assign(sync, initialStatus(), { lastSyncAt: 1_700_000_000_000 })
    expect(mountWithRouter(SyncBadge).text()).toBe('已同步')
  })

  it('一轮都没跑成过就不许说「已同步」（initialStatus 是 online:true / pending:0，照抄会把空状态报成好消息）', () => {
    const w = mountWithRouter(SyncBadge)
    expect(w.text()).toBe('尚未同步')
    expect(w.classes()).not.toContain('ok')
  })

  it('需要重新登录优先于其它提示', () => {
    Object.assign(sync, initialStatus(), { needsRelogin: true, pending: 5 })
    expect(mountWithRouter(SyncBadge).text()).toContain('重新登录')
  })

  it('会话失效但引擎从没跑起来（离线启动、wire 失败）时也要有「重新登录」的入口', () => {
    // `needsRelogin` 只有真撞过 401 才置得起来；`state==='expired'` 是装配层自己知道的那一位（F2）。
    Object.assign(sync, initialStatus())
    session.state = 'expired'
    try {
      const w = mountWithRouter(SyncBadge)
      expect(w.text()).toContain('重新登录')
      expect(w.find('[data-test=relogin]').exists(), '没有入口就是"想重新登录也找不到门"').toBe(true)
    } finally {
      session.state = 'authed'
    }
  })

  it('离线恢复借来的那一格 expired 不许读成「登录已失效」，也不许读成「已同步」（R45-2③）', () => {
    // `expired` 现在是两种来源共用的状态（服务器说过 / 服务器根本没答过），顶栏必须分得开：
    // 把没问过服务器的那一格读成"失效"，就是替服务器编造一句它没说过的话，而它盖掉的正是引擎那句真话。
    // 判据一律是 `offlineBoot` / `online` / `blocked` 这些位，不比较中文（H5）。
    Object.assign(sync, initialStatus(), { online: false, pending: 2 })
    session.state = 'expired'
    offlineBoot.on = true
    try {
      const w = mountWithRouter(SyncBadge)
      expect(w.text()).toBe('离线，2 条待同步')
      expect(w.text(), '离线时读成"已同步"就是把坏消息报成好消息').not.toContain('已同步')
      expect(w.text(), '没问过服务器就不许说"失效"').not.toContain('失效')
      expect(w.find('[data-test=relogin]').exists(), '离线恢复不是失效，这一格不该给"重新登录"入口').toBe(false)
      expect(w.classes(), '离线不是好消息').not.toContain('ok')
    } finally {
      offlineBoot.on = false
    }
    // 同一格的对子：服务器真答过 401 时那句话和入口都得回来 —— 上一条不是恒真。
    Object.assign(sync, initialStatus(), { online: false, pending: 2, needsRelogin: true })
    try {
      const w = mountWithRouter(SyncBadge)
      expect(w.text()).toContain('重新登录')
      expect(w.find('[data-test=relogin]').exists()).toBe(true)
    } finally {
      session.state = 'authed'
    }
  })

  it('冲突提示带条数', () => {
    Object.assign(sync, initialStatus(), { conflicts: 2 })
    expect(mountWithRouter(SyncBadge).text()).toBe('2 条任务以服务器版本为准')
  })

  it('配额超限带中文说明并可重试', () => {
    Object.assign(sync, initialStatus(), { blocked: 'quota', message: '任务数量已达上限（20000）' })
    const w = mountWithRouter(SyncBadge)
    expect(w.text()).toContain('任务数量已达上限')
    expect(w.find('button').exists()).toBe(true)
  })

  it('服务器繁忙那句中文照常显示（离线时引擎给的是 message，不是自己编的一句「离线」）', () => {
    Object.assign(sync, initialStatus(), { online: false, pending: 4, message: '服务器繁忙，稍后自动重试' })
    expect(mountWithRouter(SyncBadge).text()).toBe('服务器繁忙，稍后自动重试')
  })

  it('needsRelogin 那颗按钮是「重新登录」，点了去 /login 而不是原地重推（R35-6）', async () => {
    const eng = new SyncEngine({ adapter: await ensureAdapter('u1'), api: quietApi(), onStatus })
    attachEngine(eng)
    const retry = vi.spyOn(eng, 'retryNow')
    Object.assign(sync, initialStatus(), { needsRelogin: true, pending: 5 })

    const router = createAppRouter(createMemoryHistory())
    const w = mount(SyncBadge, { global: { plugins: [router] } })
    expect(must(w.find('button').element, 'needsRelogin 时的按钮').textContent)
      .toBe('重新登录')

    await w.find('button').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/login')
    expect(retry, '重新登录不该顺手再推一轮：那一轮只会换回第二个 401').not.toHaveBeenCalled()
  })

  it('blocked 时那颗按钮才是「重试」，点了走 retryNow（R35-5 的正面：恢复同步只有这一条路）', async () => {
    const eng = new SyncEngine({ adapter: await ensureAdapter('u1'), api: quietApi(), onStatus })
    attachEngine(eng)
    const retry = vi.spyOn(eng, 'retryNow')
    Object.assign(sync, initialStatus(), { blocked: 'invalid', message: '有数据不符合服务器规则，同步已暂停' })

    const w = mountWithRouter(SyncBadge)
    expect(must(w.find('button').element, 'blocked 时的按钮').textContent).toBe('重试')
    await w.find('button').trigger('click')
    expect(retry).toHaveBeenCalledTimes(1)
  })
})

describe('AppSidebar', () => {
  it('渲染固定入口与清单分组', () => {
    state.lists = [LIST_ROW]
    const w = mountWithRouter(AppSidebar)
    expect(w.text()).toContain('今日')
    expect(w.text()).toContain('收集箱')
    expect(w.text()).toContain('回收站')
    expect(w.text()).toContain('工作')
    expect(w.text()).not.toContain('List')
  })

  it('清单计数为 0 时不显示 0', () => {
    state.lists = [LIST_ROW]
    expect(mountWithRouter(AppSidebar).findAll('.count')).toHaveLength(0)
  })

  it('归档的清单不进分组，里面的任务按视图口径回到收集箱并带计数', async () => {
    await loginAndBootstrap('u1')
    const list = await addList('工作')
    await addTask({ title: '归档里的一条', list_id: list.id })
    await patchList(list.id, { archived_at: clockNow() })

    const w = mountWithRouter(AppSidebar)
    expect(w.text()).not.toContain('工作')
    expect(w.text()).toContain('收集箱1')
  })
})

describe('公开壳的判据（R35-2：expired 不是未登录）', () => {
  it('isPublicShell 只把 unknown 与 anon 算作公开壳', () => {
    for (const kind of ['unknown', 'anon'] as const) {
      session.state = kind
      expect(isPublicShell(), `${kind} 应当是公开壳`).toBe(true)
    }
    for (const kind of ['authed', 'expired'] as const) {
      session.state = kind
      expect(isPublicShell(), `${kind} 的用户东西都还在，不许把他锁在外面`).toBe(false)
    }
  })

  it('公开壳（anon）这一支也得有一个 main：视图改成 section 之后，landmark 由 App 给', async () => {
    session.user = null
    session.state = 'anon'
    const { w } = await mountApp(createMemoryHistory(), '/login')
    expect(w.text()).toContain('用 WildAccount 登录')
    expect(w.findAll('main'), '没有外壳的公开页也要有且只有一个 main').toHaveLength(1)
  })

  it('expired 时外壳仍在、/today 进得去、/login 也去得了（spec §6 读侧的那一半）', async () => {
    session.user = mePayload('u1').user
    session.state = 'expired'
    const { router, w } = await mountApp(createMemoryHistory(), '/today')

    expect(w.find('#app-shell').exists(), '#app-shell 锚点不许丢（R35-3）').toBe(true)
    expect(w.attributes('data-theme')).toBe('auto')
    expect(w.classes()).not.toContain('public')
    expect(w.text()).not.toContain('正在载入')
    expect(w.text()).toContain('今日')
    expect(w.text()).toContain('退出')
    // Task 28 之后 /today 是真实视图：这一格量的还是「expired 用户在这一屏看得见的东西」，
    // 只是占位文案换成了今日视图自己的主输入口（快速添加）。
    // R45-1 给今日屏补上落点门之后，这一格多了一瞬「正在准备收集箱…」：这里断的从来不是"第一帧有没有
    // 输入框"，而是"这一屏迟早给得出可写的入口"—— 等那条归档载体真建出来（走真库、真写入路径）再问一次。
    await settle()
    expect(w.text(), '落点门不许把 expired 用户永久挡在快速添加之外').not.toContain('正在准备收集箱')
    expect(w.find('[aria-label="添加任务"]').exists(), 'expired 用户的今日屏应当是可用的那一屏，不是占位空态').toBe(true)

    await router.push('/login')
    expect(router.currentRoute.value.path, '重新登录这条路对 expired 必须是开的').toBe('/login')
    expect(w.text()).toContain('用 WildAccount 登录')
    // 这一格正是"视图自己不许用 `<main>` 当根"的理由：expired 的 /login 会嵌进外壳的 main 里（F5）。
    expect(w.findAll('main'), '每页恰好一个 main landmark').toHaveLength(1)
  })

  it('anon 时非公开路由一律去 /login，外壳是公开壳', async () => {
    session.state = 'anon'
    const router = createAppRouter(createMemoryHistory())
    await router.push('/today')
    expect(router.currentRoute.value.path).toBe('/login')

    const w = track(mount(App, { global: { plugins: [router] } }))
    await flushPromises()
    expect(w.classes()).toContain('public')
    expect(w.text()).toContain('用 WildAccount 登录')
  })

  it('unknown（身份还没探明）时外壳只给一句「正在载入…」，不给白屏', () => {
    session.state = 'unknown'
    const w = mountWithRouter(App)
    expect(w.text()).toContain('正在载入')
    expect(w.find('#app-shell').exists()).toBe(true)
    expect(w.attributes('data-theme')).toBe('auto')
  })

  it('authed 停在 /login 时回 /today；expired 停在 /login 时不赶他走', async () => {
    const backHome = createAppRouter(createMemoryHistory())
    authedAs('u1')
    await backHome.push('/login')
    expect(backHome.currentRoute.value.path).toBe('/today')

    const stay = createAppRouter(createMemoryHistory())
    session.state = 'expired'
    await stay.push('/login')
    expect(stay.currentRoute.value.path).toBe('/login')
  })
})

describe('守卫只做发现，兑换归登录页那一下点击（R35-13 / R35-14）', () => {
  it('路由表里有 /auth/callback，而且与 sso.ts 的 CALLBACK_PATH 是同一条字面量', () => {
    const callback = routes.find((r) => r.path === '/auth/callback')
    expect(callback, '缺这一格时回跳会落到 /:any(.*) 兜底，发现时机早于挂载').toBeTruthy()
    expect(callback?.meta?.public, '回调页对未登录的用户必须可见').toBe(true)
    expect(read('src/lib/sso.ts')).toContain("'/auth/callback'")
  })

  it('停在 /auth/callback?sso_code=… 时渲染的是确认问句，守卫一个请求都不发', async () => {
    const exchange = vi.fn(async (): Promise<void> => undefined)
    setExchange(exchange)
    history.replaceState({}, '', '/auth/callback?sso_code=abc123')
    session.state = 'anon'

    const { w } = await mountApp(createMemoryHistory(), '/auth/callback')
    expect(w.text()).toContain('检测到授权码，是否用它登录？')
    expect(pendingCode.value).toBe('abc123')
    expect(exchange, '守卫里兑换就是把每次导航都变成一次 /api/sso/exchange').not.toHaveBeenCalled()
    expect(w.text()).not.toContain('这一屏在 Task')
  })

  it('确认之后地址栏干净、授权码不再被第二次消费，之后就是已登录的外壳', async () => {
    const exchange = vi.fn(async (): Promise<void> => { authedAs('u1') })
    setExchange(exchange)
    history.replaceState({}, '', '/auth/callback?sso_code=abc123')
    session.state = 'anon'

    const router = createAppRouter(createMemoryHistory())
    await router.push('/auth/callback')
    const w = track(mount(App, { global: { plugins: [router] } }))
    await flushPromises()

    await w.get('[data-test="use-code"]').trigger('click')
    await flushPromises()
    expect(exchange).toHaveBeenCalledTimes(1)
    expect(location.search, '地址栏里的授权码留着就还能被刷新重放').not.toContain('sso_code')
    expect(location.pathname, '确认之后落在返回路径').toBe('/today')
    expect(pendingCode.value).toBeNull()

    await router.push('/login')
    expect(router.currentRoute.value.path).toBe('/today')
  })

  it('身份没探明时守卫先 probe 再分流，probe 成功就进得去 /today', async () => {
    const stub = stubFetch(async (url) => (url === '/api/me' ? jsonResponse(200, mePayload('u1')) : jsonResponse(500, {})))
    try {
      session.state = 'unknown'
      const router = createAppRouter(createMemoryHistory())
      await router.push('/today')
      expect(router.currentRoute.value.path).toBe('/today')
      expect(session.state).toBe('authed')
    } finally {
      stub.restore()
    }
  })

  it('probe 打不出去（服务器不可达）时守卫不冒异常，导航落到 /login 而不是把挂载弄炸', async () => {
    const stub = stubFetch(async () => { throw new Error('Failed to fetch') })
    try {
      session.state = 'unknown'
      const router = createAppRouter(createMemoryHistory())
      await router.push('/today')
      expect(router.currentRoute.value.path).toBe('/login')
      expect(session.state, '传输出错不等于这台浏览器没有身份，状态留在 unknown').toBe('unknown')
      const w = track(mount(App, { global: { plugins: [router] } }))
      await flushPromises()
      expect(w.text()).toContain('正在载入')
    } finally {
      stub.restore()
    }
  })

  it('根路径与陌生路径都落在有文字的一屏（R35-11，不许白屏）', async () => {
    authedAs('u1')
    const router = createAppRouter(createMemoryHistory())
    await router.push('/')
    expect(router.currentRoute.value.path).toBe('/today')
    await router.push('/some/unknown/deep/path')
    expect(router.currentRoute.value.path).toBe('/today')
    const w = track(mount(App, { global: { plugins: [router] } }))
    await flushPromises()
    expect(w.text().trim().length).toBeGreaterThan(0)
  })
})

describe('每一屏的落地状态（R35-1 撑住 typecheck 与 build；Task 31 收掉 P1 最后一格，P4 又加了日历、统计、专注三屏）', () => {
  it('没有一格还是占位空态（R41-10：钉 /settings 的那一格换成了正向断言，用例本身没被删）', () => {
    // 空集是判据而不是巧合：还有占位屏就必须先把它换进 LANDED 并断真实内容，这条用例才许继续为空。
    expect(PLACEHOLDERS, '占位名单应当已经清空 —— 每一格都要换成真实内容的正向断言').toHaveLength(0)
    const stale = listViews().filter((rel) => read(rel).includes('这一屏在 Task'))
    expect(stale, '占位文案不许还挂在任何一屏上（源码级：视图自己扫一遍）').toEqual([])
  })

  it.each(LANDED)('$path 渲染的是真实视图，不再是占位空态', async ({ path: to, text }) => {
    authedAs('u1')
    const { w } = await mountApp(createMemoryHistory(), to)
    expect(w.text()).toContain(text)
    expect(w.text(), '这些屏已经落地，占位文案不许还挂在上面').not.toContain('这一屏在 Task')
  })

  /**
   * 名单本身为什么会漏（`/focus` 就漏过一次）：上面三条护栏遍历的都是 `LANDED` 自己，
   * 新增一屏而忘了进名单，它们只会"少测一屏"而不会红。这一格把判据换成与路由表对照：
   * 凡 `routes` 里带组件、不是公开壳、路径里没有参数的，都必须在这份名单里有一格。
   */
  it('路由表里的每一屏都在名单里（漏一格就红，不靠人记得）', () => {
    const views = routes
      .filter((r) => 'component' in r && r.meta?.public !== true && !r.path.includes(':'))
      .map((r) => r.path)
    const listed = LANDED.map((l) => (l.path.startsWith('/list/') ? '/list/:id' : l.path))
    const missing = views.filter((p) => !listed.includes(p))
    expect(missing, `这些屏落地了却没进名单，上面三条护栏数不到它们：${missing.join(', ')}`).toEqual([])
    // 反方向：名单里不许有路由表上没有的路径（拼错或那一屏已删）。带参那条归一之后就是 '/list/:id'，
    // 所以这一边比的是"路由表里所有带组件的路径"，而不是上面那个已经剔掉参数的 `views`。
    const every = routes.filter((r) => 'component' in r).map((r) => r.path)
    expect(listed.filter((p) => !every.includes(p)), '名单里有路由表没有的屏（拼错了或已删）').toEqual([])
  })
  it('每一屏各自都渲染得出东西（视图被替换掉之后这一格仍然该绿）', async () => {
    authedAs('u1')
    for (const { path: to } of SCREENS) {
      const { w } = await mountApp(createMemoryHistory(), to)
      expect(w.text(), `${to} 不许白屏`).not.toBe('')
    }
  })
})

describe('换身份时停掉上一位的引擎（R35-4 / H12）', () => {
  it('wire 之前先 engine()?.stop()：旧引擎此后不再被安排任何定时器，新引擎照常上表', async () => {
    const stub = stubFetch(async (url) => (url === '/api/me' ? jsonResponse(200, { ok: true, timezone: machineTz }) : jsonResponse(500, {})))
    const timerA = countingTimer()
    const timerB = countingTimer()
    try {
      await loginAndBootstrap('ua')
      await wire('ua', { api: quietApi(), engineDeps: { timer: timerA.api } })
      const first = must(engine(), '第一台引擎')
      expect(first.onAuthExpired, '装配层不许设第二个续期点（R34-8 第①点）').toBeNull()
      expect(timerA.counter.sets, 'start() 就该把兜底轮装上（走针与自动重试不许一起被停掉）').toBeGreaterThan(0)

      authedAs('ub')
      await wire('ub', { api: quietApi(), engineDeps: { timer: timerB.api } })
      const second = must(engine(), '第二台引擎')
      expect(second, 'attachEngine 之后 engine() 只许是那一个新实例').not.toBe(first)
      expect(timerB.counter.sets).toBeGreaterThan(0)

      // 这一格是「切 5 次账号留 5 个活引擎」的观测面：停过的引擎再收到本地写入也不该排任何定时器。
      const setsBefore = timerA.counter.sets
      first.notifyLocalWrite()
      expect(timerA.counter.sets, '少了 stop()，旧引擎就带着三个定时器往已被 dropLocalDb 删掉的库里写 meta').toBe(setsBefore)
    } finally {
      stub.restore()
      // 只停引擎、不当场删库：正被引擎读写的库直接 deleteDatabase 会撞上它的 blocked 分支
      // （那是 Task 23 隐私线的正常报错，不是本用例的判据）；两条连接交给后面用例的 loginAndBootstrap 关。
      await releaseEngines()
    }
  })
})

describe('时区上报失败不许把装配弄失败（wire 里那句 catch 不是装饰）', () => {
  it('reportTimezone 打不出去时 wire 仍然落定：引擎接得上、身份还在', async () => {
    const stub = stubFetch(async () => jsonResponse(500, { error: { code: 'SERVER', message: '服务器繁忙' } }))
    try {
      await loginAndBootstrap('ua')
      // 摆一个必然与本机不同的时区，让 reportTimezone 真的去打那一发（本机正好是 UTC 时 'UTC' 就撞上了）。
      session.user = { ...must(session.user, '身份'), timezone: machineTz === 'UTC' ? 'Asia/Shanghai' : 'UTC' }
      await wire('ua', { api: quietApi() })
      expect(engine(), '装配没失败就该有引擎').not.toBeNull()
      expect(session.state).toBe('authed')
      expect(stub.calls.filter((u) => u === '/api/me'), '上报只敲一次，不许重试成环').toHaveLength(1)
    } finally {
      stub.restore()
      await releaseEngines()
      await dropLocalDb('ua')
    }
  })
})

describe('窗口事件的重推要尊重 blocked（R35-5）', () => {
  it('blocked 时 focus 不重推；墙消了之后同一次 focus 才走一轮', async () => {
    await loginAndBootstrap('u1')
    const api = quietApi()
    attachEngine(new SyncEngine({ adapter: await ensureAdapter('u1'), api, onStatus }))
    const stop = startWindowSyncHooks()
    try {
      Object.assign(sync, initialStatus(), { blocked: 'invalid' })
      window.dispatchEvent(new Event('focus'))
      await settle()
      expect(api.pull, 'blocked 期间一次 focus 就给批里每行各记一条 sync_log：切 50 次窗口就是两万行日志').not.toHaveBeenCalled()

      Object.assign(sync, initialStatus())
      window.dispatchEvent(new Event('focus'))
      await settle()
      expect(api.pull).toHaveBeenCalledTimes(1)
    } finally {
      stop()
      await releaseEngines()
      await dropLocalDb('u1')
    }
  })

  it('online/offline 事件接到引擎上（spec §6 顶栏那句「离线，N 条待同步」的来源）', async () => {
    await loginAndBootstrap('u1')
    attachEngine(new SyncEngine({ adapter: await ensureAdapter('u1'), api: quietApi(), onStatus }))
    const stop = startWindowSyncHooks()
    try {
      window.dispatchEvent(new Event('offline'))
      await settle()
      expect(sync.online).toBe(false)
      window.dispatchEvent(new Event('online'))
      await settle()
      expect(sync.online).toBe(true)
    } finally {
      stop()
      await releaseEngines()
      await dropLocalDb('u1')
    }
  })

  it('没挂引擎时三个事件都不许炸，且重复接线只留一份监听（R33-7 的离线口径 + 装配的幂等）', async () => {
    attachEngine(null)
    const stop = startWindowSyncHooks()
    const again = startWindowSyncHooks()
    try {
      expect(again, '第二次调用返回同一份 dispose：挂第二份监听就是每次 focus 推两轮').toBe(stop)
      expect(() => {
        for (const kind of ['online', 'offline', 'focus'] as const) window.dispatchEvent(new Event(kind))
      }).not.toThrow()

      await loginAndBootstrap('u1')
      const api = quietApi()
      attachEngine(new SyncEngine({ adapter: await ensureAdapter('u1'), api, onStatus }))
      window.dispatchEvent(new Event('focus'))
      await settle()
      expect(api.pull, '两次接线之后一次 focus 也只能换来一轮').toHaveBeenCalledTimes(1)
    } finally {
      stop()
      await releaseEngines()
      await dropLocalDb('u1')
    }
  })
})

describe('state.now 的走针（R35-7）', () => {
  it('挂着跨过午夜：分钟级走针把 state.now 带到次日，卸载即停', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    authedAs('u1')
    await mountApp(createMemoryHistory(), '/today')

    // 病本身：时钟拨到次日，没到走针点时 state.now 仍然停在装载那一刻。
    const loaded = state.now
    tickClock(86_400_000)
    expect(state.now, '还没到走针点就不该动 —— 先钉住判据只有一个来源：走针').toBe(loaded)

    vi.advanceTimersByTime(60_000)
    await flushPromises()
    expect(state.now, '少了走针，「今日」与「逾期」会停在装载那一刻').toBe(clockNow())

    unmountAll()
    tickClock(86_400_000)
    const frozen = state.now
    vi.advanceTimersByTime(180_000)
    await flushPromises()
    expect(state.now, 'onBeforeUnmount 没清掉就是走针泄漏').toBe(frozen)
  })
})

describe('退出登录接住「本地没清干净」（R35-8）', () => {
  it('signOut 抛中文时把那句话显示出来，而且仍然跳 /login', async () => {
    await loginAndBootstrap('u1')
    const intruder = await openDatabase(dbNameFor('u1'))
    const stub = stubFetch(async () => jsonResponse(200, { ok: true }))
    try {
      const { router, w } = await mountApp(createMemoryHistory(), '/today')
      await w.get('[data-test="leave"]').trigger('click')
      await settle()

      // 挂在 App 上而不是顶栏上：`signOut()` 在抛出之前就把状态落成了 `anon`，
      // 于是先卸载的是顶栏 —— 警告只能活在登录页那一句 role="alert" 里才看得见。
      expect(w.find('[role="alert"]').exists(), 'unhandled rejection 加「看起来登出了」就是这一格的现场').toBe(true)
      expect(w.find('[role="alert"]').text()).toMatch(/占用|未能删除/)
      expect(router.currentRoute.value.path).toBe('/login')
      expect(session.state).toBe('anon')
    } finally {
      stub.restore()
      intruder.close()
      await dropLocalDb('u1')
    }
  })

  it('登出干净时不显示任何错误，直接去 /login', async () => {
    await loginAndBootstrap('u1')
    const stub = stubFetch(async () => jsonResponse(200, { ok: true }))
    try {
      const { router, w } = await mountApp(createMemoryHistory(), '/today')
      await w.get('[data-test="leave"]').trigger('click')
      await settle()
      expect(w.find('[role="alert"]').exists()).toBe(false)
      expect(router.currentRoute.value.path).toBe('/login')
      expect(w.text()).toContain('用 WildAccount 登录')
    } finally {
      stub.restore()
      await dropLocalDb('u1')
    }
  })

  it('顶栏把用户名读出来，读的是 requireUser() 而不是 session.user', async () => {
    await loginAndBootstrap('u1')
    expect(mountWithRouter(AppTopbar).text()).toContain('tester')
  })
})

describe('装配与身份口径的结构守卫（R35-15 / R35-4 / R35-13）', () => {
  const SHELL_SOURCES = [
    'src/router.ts', 'src/main.ts', 'src/lib/wire.ts', 'src/App.vue',
    'src/components/AppShell.vue', 'src/components/AppTopbar.vue', 'src/components/AppSidebar.vue', 'src/components/SyncBadge.vue',
  ]

  it('外壳与路由里一个 session.user 都不许出现', () => {
    const offenders = SHELL_SOURCES.filter((rel) => code(rel).includes('session.user'))
    expect(offenders, '读身份一律走 session.state / requireUser() / userTimezone()').toEqual([])
  })

  it('守卫里不许做兑换：router.ts 不引 confirmPendingLogin / exchangeCode', () => {
    const src = code('src/router.ts')
    expect(src).toContain('consumeSsoCode()')
    for (const forbidden of ['confirmPendingLogin', 'exchangeCode', 'setExchange']) {
      expect(src.includes(forbidden), `守卫里兑换一次就是每次导航都可能发请求：${forbidden}`).toBe(false)
    }
  })

  it('wire.ts 先 stop 再造引擎，续期点仍然只有 makeSyncApi 那一个', () => {
    const src = code('src/lib/wire.ts')
    expect(src, 'R35-4：不停上一个就 new 一个是五个引擎的现场').toMatch(/engine\(\)\?\.stop\(\)/)
    expect(src).toMatch(/makeSyncApi\(refresh, \{ baseUrl: API_BASE, authToken: peekAccess \}\)/)
    expect(/onAuthExpired\s*=/.test(src), 'R34-8 第①点：引擎那侧的第二个续期点不许回来').toBe(false)
  })

  it('main.ts 把走针的时钟接到唯一的源，并在挂载之前完成装配', () => {
    const src = code('src/main.ts')
    expect(src, 'R33-8：走针与写入戳必须读同一个源').toContain('setClock(nowStamp)')
    // P3 批4 之后 `await wire(` 有**两处**：主流程那一处必须在挂载之前（挂载之后才接线就是闪一次空态），
    // 而原生深链"运行中才回来"那一处必须在挂载之后 —— 拿 lastIndexOf 就把这两件事混了。
    // 切片按函数边界切，不按行号猜（行号会漂，这个仓库为漂过的行号付过学费）。
    const bootEnd = src.indexOf('async function initNativeSession()')
    expect(bootEnd, 'main.ts 里那一格原生装配不见了（apk 的深链与 Keystore 都是死的）').toBeGreaterThan(-1)
    const boot = src.slice(0, bootEnd)
    expect(boot).toContain('await wire(')
    expect(boot.lastIndexOf('await wire(') < boot.indexOf('app.mount('), '主流程挂载之后才接线就是闪一次空态').toBe(true)
    const reactive = src.slice(bootEnd)
    expect(reactive, '运行中回来的深链要自己装配一次，否则用户得重启应用才看得见数据').toContain('await wire(')
    expect(reactive).toContain('setHandoffHandler(')
    expect(src).toContain('app.use(router)')
    expect(src).toContain('startWindowSyncHooks()')
  })

  it('App.vue 保住 #app-shell 与 data-theme=auto 两个锚点，公开壳读 isPublicShell', () => {
    const src = read('src/App.vue')
    expect(src).toContain('id="app-shell"')
    expect(src).toContain('data-theme="auto"')
    expect(code('src/App.vue')).toContain('isPublicShell')
    expect(code('src/App.vue'), '正文那两处 !== authed 会把 expired 锁在外面').not.toMatch(/state\s*!==\s*'authed'/)
  })

  it('「本地没清干净」那句警告只有一份实现，而且活在与外壳无关的地方（R35-8 + R41-4）', () => {
    // R41-4：设置页那颗「退出登录」与顶栏那颗「退出」必须是同一套行为，于是这段 try/catch 从顶栏
    // 抽进了 `stores/session.ts` 的具名函数 —— 警告的落点没变（还是 `lastError`，因为状态在这次调用里
    // 就变成 `anon`，正在卸载的是外壳那一整棵树），变的只是它住哪儿、以及注销也共用同一份收尾。
    const store = code('src/stores/session.ts')
    expect(store, '抽出来之后判据跟着搬：这一份实现住 session store').toMatch(/export function leaveSession\(/)
    expect(store, '注销账号的本机收尾是同一份落点的第二个动作（R41-3②）').toMatch(/export function leaveAfterDeletion\(/)
    expect(store, '写进 lastError 才看得见：登录页把它渲染成 role="alert"，而外壳那棵树当时正在卸载').toContain('lastError.value')
    expect(store, '仍然跳登录页：登出/注销本身成了，只是本地没清干净').toContain("push('/login')")

    for (const rel of ['src/components/AppTopbar.vue', 'src/views/SettingsView.vue']) {
      const src = code(rel)
      expect(src, `${rel} 要调用那唯一一份实现`).toContain('leaveSession(')
      expect(src, `${rel} 里不许再抄第二份 catch/警告落点（两份实现迟早写出两种结果）`).not.toMatch(/lastError\.value\s*=(?!=)/)
      expect(src, `${rel} 里不许自己 await signOut()`).not.toContain('await signOut()')
    }
  })
})

/**
 * Task 19 —— 抽屉的无障碍四件（遮罩 / ESC / 焦点回还 / `aria-expanded`），全在 `AppShell.vue` + `AppTopbar.vue` 内做。
 *
 * 四条口径都是 R-P3-V-3 点名的，逐条写在下面的用例里：
 * ① **抽屉状态只有 `AppShell.vue` 那一格局部 `menuOpen`**，`stores/ui.ts` 里没有第二份（那里没有抽屉状态，
 *    新立一份就是两处真相，ESC 与遮罩谁先跑决定结果）；
 * ② 遮罩复用仓库既有形状（`ShortcutHelp.vue` 的 `data-test="help-backdrop"` + `document` 上的 Escape），
 *    这里叫 `data-test="drawer-backdrop"`，不发明第三种遮罩口径；
 * ③ 焦点回还断的是 `document.activeElement` 本体，不是"没报错"；
 * ④ 「点导航项就关」与「点遮罩才关」今天两条都成立，所以两条路径各一条具名用例，
 *    并且遮罩那一条要额外证「路由没跳」—— 只有这样才能把"随便点哪儿都会关"这种模糊形状与真判据分开。
 *
 * 焦点那一族必须 `attachTo`：jsdom 的 `focus()` 只认挂在文档上的元素，不 attachment 时
 * `document.activeElement` 恒是 body，用例会以"永远拿不到焦点"的方式假绿。
 */
describe('抽屉的无障碍四件（Task 19 / R-P3-V-3）', () => {
  /** 抽屉里"第一个可点"的判据与组件实现同一份口径（能接住键盘的那一类元素）。 */
  const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])'

  const hosts: HTMLElement[] = []
  afterEach(() => {
    for (const h of hosts.splice(0)) h.remove()
  })

  /** 挂到真文档上的外壳（焦点断言的前提）；`unmount` 仍交给文件级 `unmountAll()` 收尾。 */
  const mountAttached = async (): Promise<{ router: ReturnType<typeof createAppRouter>; w: ReturnType<typeof mount> }> => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    hosts.push(host)
    const router = createAppRouter(createMemoryHistory())
    await router.push('/today')
    const w = track(mount(App, { attachTo: host, global: { plugins: [router] } }))
    await flushPromises()
    return { router, w }
  }

  const burger = (w: ReturnType<typeof mount>): Element => must(w.find('[data-test="menu"]').element, '汉堡按钮（data-test="menu"）没挂出来')
  const drawerEl = (w: ReturnType<typeof mount>): Element | null =>
    w.find('.drawer').exists() ? w.find('.drawer').element : null
  const backdropEl = (w: ReturnType<typeof mount>): Element | null =>
    w.find('[data-test="drawer-backdrop"]').exists() ? w.find('[data-test="drawer-backdrop"]').element : null

  const openDrawer = async (w: ReturnType<typeof mount>): Promise<void> => {
    await w.get('[data-test="menu"]').trigger('click')
    await flushPromises()
  }

  it('aria-expanded 随开合翻转，aria-controls 指得到那格真存在的抽屉', async () => {
    authedAs('u1')
    const { w } = await mountAttached()

    expect(burger(w).getAttribute('aria-expanded'), '关着的时候 aria-expanded 必须是 "false"，缺席等于告诉读屏软件"这台按钮没有展开态"').toBe('false')
    expect(drawerEl(w), '没点之前抽屉不该渲染').toBeNull()

    await openDrawer(w)
    expect(burger(w).getAttribute('aria-expanded'), '点开之后 aria-expanded 没翻成 true').toBe('true')
    const controls = burger(w).getAttribute('aria-controls')
    expect(controls, 'aria-controls 缺席时读屏软件跳不过去那格抽屉').not.toBeNull()
    const target = document.getElementById(controls ?? '')
    expect(target, `aria-controls 指着 "${String(controls)}"，文档里没有这一格`).not.toBeNull()
    expect(target?.classList.contains('drawer'), 'aria-controls 必须指到抽屉本身，而不是随便一个 id').toBe(true)

    await w.get('[data-test="menu"]').trigger('click')
    await flushPromises()
    expect(burger(w).getAttribute('aria-expanded'), '再点一次汉堡关掉之后 aria-expanded 得回到 false').toBe('false')
    expect(drawerEl(w), 'aria-expanded 说关了，抽屉却还挂着').toBeNull()
  })

  it('ESC 关掉抽屉：监听挂在开合上，焦点在抽屉里或外面都收得到', async () => {
    authedAs('u1')
    const { w } = await mountAttached()
    await openDrawer(w)
    expect(drawerEl(w), '前提没了：抽屉没开').not.toBeNull()

    // 焦点仍在 burger（不在抽屉里）时按 ESC —— 监听若挂在抽屉元素上这一发根本收不到（`TaskEditor.vue:357` 记的就是同一条）。
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    expect(drawerEl(w), '焦点在外层时 ESC 关不掉抽屉：监听没挂到 document 上').toBeNull()
    expect(burger(w).getAttribute('aria-expanded'), 'ESC 关了抽屉却没翻 aria-expanded').toBe('false')

    // 焦点在抽屉里第一个可点上时同样关得掉（键盘用户进得去也出得来）。
    await openDrawer(w)
    const inner = must(drawerEl(w), '第二次打开的抽屉').querySelector(FOCUSABLE)
    expect(inner, '抽屉里没有可点元素，这一格的前提就不成立').not.toBeNull()
    must(inner, '抽屉里第一个可点元素').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    expect(drawerEl(w), '焦点在抽屉里时 ESC 关不掉').toBeNull()

    // 抽屉没开时 ESC 是个空操作：不许把别的状态顺手改掉，也不许报错（这一发的牙齿在下一条的注册计数里）。
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    expect(drawerEl(w), '抽屉本来就是关着的，ESC 不该凭空造出一格再关掉').toBeNull()
  })

  it('抽屉关着时不留全局 keydown：开着恰好多一只监听，关掉回到基线（R-P3-V-3 变异②的另一半）', async () => {
    authedAs('u1')
    const addSpy = vi.spyOn(document, 'addEventListener')
    const removeSpy = vi.spyOn(document, 'removeEventListener')
    try {
      const { w } = await mountAttached()
      const keydownSet = (calls: readonly unknown[][]): Set<unknown> => {
        const out = new Set<unknown>()
        for (const raw of calls) {
          const call = raw as readonly unknown[]
          if (call[0] === 'keydown' && typeof call[1] === 'function') out.add(call[1])
        }
        return out
      }
      const liveHandlers = (): Set<unknown> => {
        const added = keydownSet(addSpy.mock.calls)
        const removed = keydownSet(removeSpy.mock.calls)
        return new Set([...added].filter((h) => !removed.has(h)))
      }

      const baseline = liveHandlers()
      expect(baseline.size, '基线读数：关着的壳上挂着的 keydown 监听（外壳快捷键 + 任务抽屉）').toBe(2)

      await openDrawer(w)
      const whileOpen = liveHandlers()
      expect(whileOpen.size, '开着抽屉时应当**恰好多一只**监听；少了 = ESC 没人接，多了 = 挂了不止一份').toBe(baseline.size + 1)

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await flushPromises()
      const afterClose = liveHandlers()
      expect([...afterClose].sort(), '关掉抽屉之后那只监听必须摘干净：留着就是给抽屉之外的一切留一只幽灵手（同一形状见 TaskEditor 的 onBeforeUnmount）')
        .toEqual([...baseline].sort())
      expect(drawerEl(w), '前提：ESC 那一下确实关了抽屉').toBeNull()
    } finally {
      addSpy.mockRestore()
      removeSpy.mockRestore()
    }
  })

  it('焦点：打开时落进抽屉第一个可点，ESC 关掉后回到 burger', async () => {
    authedAs('u1')
    const { w } = await mountAttached()

    await openDrawer(w)
    const first = must(drawerEl(w), '打开后的抽屉').querySelector(FOCUSABLE)
    expect(document.activeElement, '焦点没进抽屉：键盘用户按了汉堡却还停在原地').toBe(first)

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    expect(document.activeElement, 'ESC 关掉之后焦点没回到 burger：抽屉 v-if 一摘，焦点就掉回 body 了').toBe(burger(w))
  })

  it('点遮罩关掉抽屉且焦点回到 burger；遮罩 aria-hidden=true，路由一格都不许跳', async () => {
    authedAs('u1')
    const { router, w } = await mountAttached()
    await openDrawer(w)

    const sheet = must(backdropEl(w), '遮罩（data-test="drawer-backdrop"）没挂出来：R-P3-V-3② 要的是仓库既有那对形状')
    expect(sheet.getAttribute('aria-hidden'), '遮罩是一层纯装饰的可点区域，不进无障碍树').toBe('true')

    await w.get('[data-test="drawer-backdrop"]').trigger('click')
    await flushPromises()
    expect(drawerEl(w), '点遮罩没关掉抽屉').toBeNull()
    expect(backdropEl(w), '抽屉关了，遮罩却还盖在屏幕上').toBeNull()
    expect(document.activeElement, '点遮罩关掉后焦点没回到 burger（断的是 activeElement 本体，不是"没报错"）').toBe(burger(w))
    expect(burger(w).getAttribute('aria-expanded'), '遮罩那条关闭路径没翻 aria-expanded').toBe('false')
    expect(router.currentRoute.value.path, '点遮罩只是关掉抽屉，不许顺手把用户送走').toBe('/today')
  })

  it('既有那条"点导航项就关"仍然成立，而且是另一件事（会真的跳过去）', async () => {
    authedAs('u1')
    const { router, w } = await mountAttached()
    await openDrawer(w)

    const inboxItem = must(w.findAll('.drawer button').filter((b) => b.text().includes('收集箱'))[0], '抽屉里的「收集箱」那一格')
    await inboxItem.trigger('click')
    // 路由那一条是懒加载视图，一次 `flushPromises` 不够（本文件既有的 `settle()` 就是为这件事写的）。
    await settle()
    expect(drawerEl(w), '点抽屉里的导航项不再关抽屉了：AppShell 挂在抽屉上的那句 @click 被摘掉了').toBeNull()
    expect(router.currentRoute.value.path, '点导航项要真的跳过去（与点遮罩那条的唯一分别就在这一格）').toBe('/inbox')
    expect(document.activeElement, '点导航项关掉之后焦点同样要回到 burger，不然键盘用户下一击没着落').toBe(burger(w))
  })
})


/**
 * 批3 补格一（task-19-20d）—— 顶栏那颗「安装」入口。
 *
 * 车道 B（Task 21）把三态做在 `lib/install-prompt.ts` 并只挂在设置页，因为它当时不许碰 `AppTopbar.vue`。
 * 这一组补的就是顶栏那一格，三条口径：
 * ① **事件没到达过，顶栏连入口都没有** —— 不是渲染出来再 `disabled`。这一格尤其值得再测一遍：
 *   顶栏那四枚既有按钮全是无条件渲染的，照着它们的写法加第五枚，现场就是一颗点了没反应的「安装」
 *   （brief 那条纪律：不许留死按钮）。`install-prompt.test.ts` 已经在设置页钉过同一件事，
 *   这里钉的是**顶栏自己**那一份渲染，红了点名的就是这一格。
 * ② **接线挂在顶栏自己身上**：`startInstallPrompt()` 今天只有设置页调过 —— 用户没走到设置页时
 *   那一发事件没人接，顶栏的入口就永远不出现。于是这一组只挂 `AppTopbar`、不挂设置页，
 *   也不在用例里替组件调 `startInstallPrompt()`：那等于把这一格的判据交给垫片。
 * ③ 屏幕上那一句只读 `installMessage`，中文的唯一来源仍是 `INSTALL_PROMPT_TEXT`（`accepted` /
 *   `dismissed` / `failed` 各一句、不许互换），而且顶栏不许多说安装之外的事。
 *
 * 假事件对象与 `install-prompt.test.ts` 同一形状：手动 `window.dispatchEvent`，不 mock 整个 window。
 */
describe('顶栏的安装入口（批3 补格一）', () => {
  /** 中文在这里再抄一份是**有意的**：读数源改了而界面跟着漂，这一组要当场红。 */
  const TEXT = {
    available: '本站可以装到桌面或手机主屏幕，装好之后离线也打得开。',
    prompting: '正在向浏览器要安装确认…',
    accepted: '已经向浏览器发起安装：它问完「添加到主屏幕」就装好了，桌面或主屏幕上会有 Tupor 的图标。',
    dismissed: '你把浏览器的安装提示关掉了。想装的话用浏览器菜单里的「安装 / 添加到主屏幕」，本站不会再自己弹一次。',
  } as const

  type FakePromptEvent = Event & { prompt?: () => Promise<unknown> }
  const fakeEvent = (init: { prompt?: () => Promise<unknown> }): FakePromptEvent =>
    Object.assign(new Event(BEFORE_INSTALL_PROMPT, { cancelable: true }), init)

  const entry = (w: ReturnType<typeof mount>): boolean => w.find('[data-test="topbar-install"]').exists()
  const message = (w: ReturnType<typeof mount>): string | null => {
    const box = w.find('[data-test="topbar-install-message"]')
    return box.exists() ? box.text() : null
  }

  beforeEach(() => {
    // 三态是模块级状态：顶栏与设置页共用同一份，不复位就是上一条用例留下的 phase 在替这一条说话。
    stopInstallPrompt()
    resetInstallPrompt()
  })

  afterEach(() => {
    stopInstallPrompt()
    resetInstallPrompt()
  })

  it('事件没到达过：顶栏没有那颗「安装」，也没有任何一句安装读数', () => {
    authedAs('u1')
    const w = mountWithRouter(AppTopbar)
    expect(entry(w), '顶栏摆了一颗没有事件在手的「安装」= 点了没反应的死按钮（brief 那条纪律）').toBe(false)
    expect(message(w), '没发生过的事不配占顶栏一行').toBeNull()
    // 反证"这一格不是整棵顶栏没渲染"：既有那四枚在，缺席的只有安装入口。
    for (const test of ['menu', 'help', 'settings', 'leave']) {
      expect(w.find(`[data-test="${test}"]`).exists(), `顶栏本身没渲染出 data-test="${test}"，上面那句缺席就成了空话`).toBe(true)
    }
  })

  it('顶栏自己就把监听接上了：只挂顶栏、不挂设置页，事件到达时入口出现并念出 available 那一句', async () => {
    authedAs('u1')
    const w = mountWithRouter(AppTopbar)
    expect(entry(w)).toBe(false)

    window.dispatchEvent(fakeEvent({ prompt: async (): Promise<{ outcome: string }> => ({ outcome: 'accepted' }) }))
    await flushPromises()
    expect(entry(w), '浏览器已经递来这一发事件，顶栏却不出现入口 = 这个机会被吞掉了').toBe(true)
    expect(message(w), '入口出现了要说清这是干什么（这一句来自 INSTALL_PROMPT_TEXT.available）').toBe(TEXT.available)
  })

  it('点顶栏那颗 → prompt() 恰好一次 → 屏幕上落的是 accepted 那一句，入口随后收回', async () => {
    let calls = 0
    authedAs('u1')
    const w = mountWithRouter(AppTopbar)
    window.dispatchEvent(fakeEvent({
      prompt: async (): Promise<{ outcome: string }> => {
        calls += 1
        return { outcome: 'accepted' }
      },
    }))
    await flushPromises()
    expect(entry(w), '前提没了：顶栏那颗入口没出现').toBe(true)

    await w.get('[data-test="topbar-install"]').trigger('click')
    await flushPromises()
    expect(calls, '这颗按钮若没接进 promptInstall()，用户拿到的就是"出现一个入口，点了什么都没有"').toBe(1)
    expect(message(w), '顶栏念的不是 accepted 那一句').toBe(TEXT.accepted)
    expect(entry(w), '问过之后就收回入口：同一枚事件对象第二次 prompt() 会抛').toBe(false)
  })

  it('用户关掉提示时顶栏念的是 dismissed 那一句（与 accepted 不是同一句）', async () => {
    authedAs('u1')
    const w = mountWithRouter(AppTopbar)
    window.dispatchEvent(fakeEvent({ prompt: async (): Promise<{ outcome: string }> => ({ outcome: 'dismissed' }) }))
    await flushPromises()

    await w.get('[data-test="topbar-install"]').trigger('click')
    await flushPromises()
    expect(message(w), '顶栏念的不是 dismissed 那一句').toBe(TEXT.dismissed)
    expect(message(w), '把"你关掉了"说成"已经装上了"是本格最贵的一种错').not.toContain('已经向浏览器发起安装')
  })

  it('prompting 那一瞬入口留在屏幕上，只是被按住（否则用户不知道刚才那一下算不算）', async () => {
    authedAs('u1')
    const w = mountWithRouter(AppTopbar)
    // 悬着的 promise：浏览器还没答。用例末尾把它落地，不把未完成的微任务留给后面的用例。
    const pending: Array<(v: { outcome: string }) => void> = []
    window.dispatchEvent(fakeEvent({
      prompt: (): Promise<{ outcome: string }> => new Promise((resolve) => { pending.push(resolve) }),
    }))
    await flushPromises()
    await w.get('[data-test="topbar-install"]').trigger('click')
    await flushPromises()

    const box = w.find('[data-test="topbar-install"]')
    expect(box.exists(), '点下去入口就消失：那一瞬用户看不见自己那一下有没有生效').toBe(true)
    expect((box.element as HTMLButtonElement).disabled, '提示还在路上，按钮却不按住 = 同一枚事件对象可以被问第二次').toBe(true)
    expect(message(w), 'prompting 那一档该念"正在向浏览器要安装确认…"').toBe(TEXT.prompting)

    pending[0]?.({ outcome: 'accepted' })
    await flushPromises()
    expect(message(w)).toBe(TEXT.accepted)
  })

  it('顶栏那句中文只有 INSTALL_PROMPT_TEXT 那一份来源，而且不许多说安装之外的事', () => {
    const src = code('src/components/AppTopbar.vue')
    expect(src, '顶栏那句读数要读 lib 里那一份，不另抄').toContain('installMessage')
    const copied = Object.entries(INSTALL_PROMPT_TEXT).filter(([, text]) => text.length > 0 && src.includes(text))
    expect(copied.map(([phase]) => phase), '顶栏自己抄了一份读数：两处各写一份迟早写出两种说法').toEqual([])
    // spec §7.1 的下界三句守的是设置页那一格；顶栏这句同样只能讲安装这件事。
    expect(/实时推送|推送已开启|通知已开启/.test(src), '顶栏那句安装读数的位置写成了别的承诺').toBe(false)
    expect(src, '入口的出现只能由 canInstall 决定（渲染出来再 disabled 就是死按钮）').toMatch(/v-if="canInstall"/)
  })
})
