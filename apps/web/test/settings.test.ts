import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { DOMWrapper, VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, type Router } from 'vue-router'
import { landedAt } from './helpers/landed.js'
import {
  initialStatus, uuidv7, type PullResponse, type PushResponse, type SyncLogRow,
} from '@tupor/core'
import { SyncEngine } from '@tupor/core/sync/engine'
import App from '../src/App.vue'
import AppShell from '../src/components/AppShell.vue'
import SyncBadge from '../src/components/SyncBadge.vue'
import SyncLog from '../src/components/SyncLog.vue'
import { createAppRouter } from '../src/router.js'
import { lastError } from '../src/lib/sso.js'
import { currentAdapter, dbNameFor, dropLocalDb, ensureAdapter, openDatabase } from '../src/lib/db.js'
import { addList, addTask, purgeTrash, readSyncLog, reload, removeTask, state } from '../src/stores/data.js'
import { focusKey, loadFocus, resetFocus, startRound } from '../src/stores/focus.js'
import { attachEngine, engine, onStatus, sync } from '../src/stores/sync.js'
import { ROLE_VALUES, session, signOut, type MeRole, type MeUser } from '../src/stores/session.js'
import { AUTH_EXPIRED_BODY, EPOCH, clockNow, jsonResponse, loginAndBootstrap, must, stubFetch } from './helpers/identity.js'

/**
 * Task 31 · 设置页与同步日志（R41 全 13 条的落点）。
 *
 * 七条贯穿本文件的纪律：
 * ① 顶部**不** import `fake-indexeddb/auto`（`test/setup.ts` 已注入）、相对 import 一律带 `.js`、
 *    夹具 id 一律 `uuidv7()` 或从 `addList/addTask` 拿真行、`sync_log` 的行用 `SyncLogRow` 类型而不是
 *    `as any`，取不到一律 `must()` / `need()` 大声失败（R41-8：正文那块自带的五处形状缺陷都不带进来）。
 * ② 复位 `sync` 一律 `Object.assign(sync, initialStatus(), {...})`，不手抄字段（R41-8：
 *    `SyncStatus` 增位时手抄那份会静默漏一位）。
 * ③ 真路由 + 真外壳（`createAppRouter` + `router.push` + `mount(AppShell)`）；只有**登出/注销**那几条
 *    挂的是 `App`：`signOut()` 在抛出之前就把状态落成 `anon`，先卸载的是外壳，那句中文只活在
 *    登录页的 `role="alert"` 里（`AppTopbar.vue:28-40` 写明的同一件事，R41-4）。
 * ④ 时刻的判据要能与机器时区分叉：账号时区取 `Pacific/Kiritimati`（UTC+14）与 `Etc/GMT+12`（UTC−12），
 *    两个期望值是**硬编码的字面量**。本机时区不可能同时等于 +14 与 −12，所以"退回不带 timeZone"这一处
 *    变异在**任何**机器上都至少红掉一半 —— 不存在"我的机器正好是这个钟所以测不出来"的等价变异。
 * ⑤ 数字断言用宽容分组（`/12,?345/`，R41-5 点的就是这一格，别钉死一种写法），但每个数字都是
 *    **响应给的那一份**：quota 里的 777/333 故意不等于服务器 `QUOTA` 常量的 1000/500 —— 写死就当场红。
 * ⑥ 属性断言优先于整屏 `toContain`（本仓点名禁止 `toContain('1')` 那种恒真断言）；用例名说 A 就断 A。
 * ⑦ 网络桩形状照 `trash.test.ts` 的 `useStub()`：`calls`（路径名单）+ `methods`（`METHOD url`）+
 *    可在中途改的控制位 `mode`。"续期点唯一""不许补发 logout"这类判据全靠那两份名单。
 */

const DAY_MS = 86_400_000
const SERVER_NOW = 1_700_000_000_000

/** `GET /api/me` 的 `usage`（权威形状见 `helpers/identity.ts:91-97` 与 `routes/me.ts:51-56`）。 */
interface Usage { tasks: number; lists: number; tags: number; quota: { tasks: number; lists: number; tags: number } }
/** 六个数互不相同，且 `lists`/`tags` 的额度与服务器常量错开 —— 用量只能来自响应。 */
const USAGE: Usage = { tasks: 12345, lists: 42, tags: 7, quota: { tasks: 20000, lists: 777, tags: 333 } }

/** `GET /api/me` 身份那一格给的是固定值：桩**不许**读 `session.user` —— 在途请求晚于登出落地时，
 *  读活状态就会让"用量载入失败"出现在一条本来成功的用例里（本文件真踩过一次）。 */
const ME_USER: MeUser = { id: 'u1', username: 'alice', role: 'user', timezone: 'UTC' }

/** 角色中文的判据表。键型钉在 `MeRole` 上：`ROLE_VALUES` 加一位，这张表先在 typecheck 处爆。 */
const ROLE_ZH: Record<MeRole, string> = { superadmin: '超级管理员', admin: '管理员', user: '普通用户' }

type MeMode = 'ok' | 'auth' | 'server' | 'throw'
type DeleteMode = 'ok' | 'auth' | 'throw'
type LogoutMode = 'ok' | 'auth' | 'throw'

interface TrashEntry { table: string; row: Record<string, unknown> }

interface Stub {
  calls: string[]
  methods: string[]
  mode: { me: MeMode; deleteMe: DeleteMode; logout: LogoutMode }
  setTrash(rows: TrashEntry[]): void
  serverTrash(): TrashEntry[]
  restore(): void
}

/**
 * 设置页那台服务器：`GET/DELETE /api/me`、`POST /api/auth/logout`，加上回收站那两条
 * （R41-13 那条诊断行要走一次真 purge 才算钉住）。
 *
 * 一处细节是刻意的：**注销成功之后 logout 就回 401** —— 那是 `routes/me.ts:125-139` 的真实后果
 * （先 `revokeAllForUser` 再同事务删行并清 cookie）。于是"注销完再补发一发 logout"不只是多一个请求，
 * 它会实实在在换回一句「会话已失效」的假警告，用例因此有两道牙（R41-3②）。
 */
function settingsStub(start: { me?: MeMode; deleteMe?: DeleteMode; logout?: LogoutMode } = {}): Stub {
  const mode = { me: start.me ?? 'ok', deleteMe: start.deleteMe ?? 'ok', logout: start.logout ?? 'ok' }
  let trash: TrashEntry[] = []
  let deleted = false
  const methods: string[] = []
  const inner = stubFetch(async (url, init) => {
    const method = typeof init?.method === 'string' ? init.method : 'GET'
    methods.push(`${method} ${url}`)
    if (url === '/api/me' && method === 'GET') {
      if (mode.me === 'throw') throw new Error('Failed to fetch')
      if (mode.me === 'auth') return jsonResponse(401, AUTH_EXPIRED_BODY)
      if (mode.me === 'server') return jsonResponse(500, { error: { code: 'SERVER', message: '服务器此刻读不出用量' } })
      return jsonResponse(200, { user: ME_USER, usage: USAGE })
    }
    if (url === '/api/me' && method === 'DELETE') {
      if (mode.deleteMe === 'throw') throw new Error('Failed to fetch')
      if (mode.deleteMe === 'auth') return jsonResponse(401, AUTH_EXPIRED_BODY)
      deleted = true
      trash = []
      return jsonResponse(200, { ok: true })
    }
    if (url === '/api/auth/logout' && method === 'POST') {
      if (mode.logout === 'throw') throw new Error('Failed to fetch')
      if (mode.logout === 'auth') return jsonResponse(401, AUTH_EXPIRED_BODY)
      // 账号已经连会话被 DELETE 掉了：这时候再发 logout，服务器给的就是 401。
      return jsonResponse(deleted ? 401 : 200, deleted ? AUTH_EXPIRED_BODY : { ok: true })
    }
    if (url === '/api/trash' && method === 'GET') {
      return jsonResponse(200, { rows: trash, retention_ms: 30 * DAY_MS, server_now: SERVER_NOW })
    }
    if (url === '/api/trash/purge' && method === 'POST') {
      const removed = trash.length
      trash = []
      return jsonResponse(200, { ok: true, removed })
    }
    return jsonResponse(500, { error: { code: 'SERVER', message: `设置页用例不该打到这一条：${method} ${url}` } })
  })
  return {
    calls: inner.calls,
    methods,
    mode,
    setTrash: (rows) => { trash = rows },
    serverTrash: () => trash,
    restore: inner.restore,
  }
}

const stubs: Stub[] = []
const useStub = (start: { me?: MeMode; deleteMe?: DeleteMode; logout?: LogoutMode } = {}): Stub => {
  const s = settingsStub(start)
  stubs.push(s)
  return s
}

const live: { unmount(): void }[] = []
const track = <T extends { unmount(): void }>(w: T): T => {
  live.push(w)
  return w
}
/** 用例中途自己卸载：把它从收尾名单里摘掉，免得 afterEach 二次卸载。 */
const unmountOne = (w: { unmount(): void }): void => {
  const at = live.indexOf(w)
  if (at >= 0) live.splice(at, 1)
  w.unmount()
}

/**
 * IDB 的完成要过宏任务，一次 `flushPromises` 不够；每轮之间留 2ms（与 `shell.test.ts` 同一口径）。
 * 那 2ms 不是装饰：跳 `/login` 要等 `() => import('./views/LoginView.vue')` 这个**异步组件**到货，
 * 而它需要的是真宏任务而不是微任务 —— 只 `setTimeout(0)` 时这条导航会在下一次 `push` 之前还没提交，
 * 被换来一个 "Navigation cancelled … with a new navigation"（实测：本文件第一版就红在这一格，
 * 且只有当某条用例是**整个文件里第一次**导航到 /login 时才红，是时序运气不是判据）。
 */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

/** 真路由 + 真外壳（视图行为的用例走这一条）。 */
const mountAt = async (to: string): Promise<{ router: Router; w: VueWrapper }> => {
  const router = createAppRouter(createMemoryHistory())
  await router.push(to)
  const w = track(mount(AppShell, { global: { plugins: [router] } }))
  await flushPromises()
  return { router, w }
}

/** 真路由 + 根节点：登出/注销那几条要验的是"外壳卸载之后还剩什么"（见纪律 ③）。 */
const mountAppAt = async (to: string): Promise<{ router: Router; w: VueWrapper }> => {
  const router = createAppRouter(createMemoryHistory())
  await router.push(to)
  const w = track(mount(App, { global: { plugins: [router] } }))
  await flushPromises()
  return { router, w }
}

/** 等跳转落地：预算给墙上时间。三处现场的教训合在 `helpers/landed.ts` 的注释里，本文件是第一个现场。 */

/** 取不到就带着"是哪一格"大声失败，不留 `!` 与非空断言（R41-8）。 */
const need = (root: VueWrapper, selector: string, what: string): DOMWrapper<Element> => {
  const found = root.find(selector)
  if (!found.exists()) throw new Error(`${what} 没渲染（选择器 ${selector}），这一屏的文本是：${root.text()}`)
  return found
}
const needTyped = <T extends Element>(root: VueWrapper, selector: string, what: string): DOMWrapper<T> => {
  const found = root.find<T>(selector)
  if (!found.exists()) throw new Error(`${what} 没渲染（选择器 ${selector}），这一屏的文本是：${root.text()}`)
  return found
}
const delButton = (root: VueWrapper): DOMWrapper<HTMLButtonElement> =>
  needTyped<HTMLButtonElement>(root, '[data-action="delete-account"]', '注销账号按钮')
const confirmField = (root: VueWrapper): DOMWrapper<HTMLInputElement> =>
  needTyped<HTMLInputElement>(root, '[data-field="confirm"]', '注销确认输入框')

/** 「输入确认词 → 点注销」这一段重复动作；用例只留判据。 */
const confirmAndDelete = async (w: VueWrapper): Promise<void> => {
  await confirmField(w).setValue('注销')
  expect(delButton(w).element.disabled, '确认词对了，按钮就该是活的').toBe(false)
  await delButton(w).trigger('click')
  await settle()
}

/** 改账号元数据要连着把 `state.tz` 一起对齐 —— 那是装配层给视图的那一份（`reload()` 的口径）。 */
const asAccount = async (over: Partial<MeUser>): Promise<void> => {
  session.user = { ...must(session.user, '用例的身份'), ...over }
  await reload()
}

/** 造一条 `sync_log` 行：形状逐字照 `packages/core/src/types.ts:66-74`（R41-8 不许 `as any`）。 */
const putLog = async (row: {
  kind: SyncLogRow['kind']
  at: number
  message: string
  table_name?: string
}): Promise<SyncLogRow> => {
  const a = await must(ensureAdapter('u1'), '当前适配器')
  const full: SyncLogRow = {
    id: uuidv7(),
    table_name: row.table_name ?? 'tasks',
    row_id: uuidv7(),
    kind: row.kind,
    message: row.message,
    server_row: row.kind === 'conflict' ? '{"id":"x"}' : null,
    at: row.at,
  }
  await a.put('sync_log', full)
  return full
}

const logRow = (root: VueWrapper, id: string): DOMWrapper<Element> =>
  need(root, `[data-log="${id}"]`, `同步日志里 id=${id} 那一行`)

beforeEach(async () => {
  vi.useRealTimers()
  // `lastError` 是模块级 ref：不清就把上一条用例的警告漏给下一条（`shell.test.ts:159` 同一手）。
  lastError.value = null
  await loginAndBootstrap('u1')
  session.user = { id: 'u1', username: 'alice', role: 'user', timezone: 'UTC' }
  await reload()
  Object.assign(sync, initialStatus())
})

afterEach(async () => {
  for (const w of live.splice(0)) w.unmount()
  for (const s of stubs.splice(0)) s.restore()
  engine()?.stop()
  attachEngine(null)
  // 停完要等一等：`vi.spyOn` 默认是**穿过**去调真实实现的，被点起来的那一轮还在途中。
  // 不等它落地，它的 `onStatus → reload()` 会跨过下一条用例 `beforeEach` 的 `dropLocalDb`
  // 才回来 —— 那时 `currentAdapter()` 已是 null，`ensureAdapter` 就开第二条连接，
  // 再往后的 `deleteDatabase` 全被那条连接 block 死（实测：一处漏 settle，后面十一条用例
  // 全报 Hook timed out）。与 `shell.test.ts` 的 `releaseEngines()` 同一份纪律。
  await settle()
  Object.assign(sync, initialStatus())
})

describe('账号区：身份、中文角色与三档用量（R41-5 / R41-9）', () => {
  it('每个角色都渲染中文，原始 role 字符串一个都不上屏（角色名单只有一份）', async () => {
    useStub()
    for (const role of ROLE_VALUES) {
      await asAccount({ username: 'alice', role })
      const { w } = await mountAt('/settings')
      expect(need(w, '[data-test="account-role"]', `角色 ${role}`).text()).toBe(ROLE_ZH[role])
      expect(w.text(), `角色 ${role} 的原始字符串不该上屏`).not.toContain(role)
      unmountOne(w)
    }
    expect(ROLE_VALUES, '遍历用的就是 store 导出的那一份；服务器加角色时这里与 ROLE_ZH 都要跟着加').toHaveLength(3)
  })

  it('用户名与账号时区读的是身份那一份', async () => {
    useStub()
    await asAccount({ username: '爱丽丝', timezone: 'Asia/Shanghai' })
    const { w } = await mountAt('/settings')
    expect(need(w, '[data-test="account-username"]', '用户名那一格').text()).toBe('爱丽丝')
    expect(need(w, '[data-test="account-tz"]', '时区那一格').text()).toBe('Asia/Shanghai')
  })

  it('配额三档都出：任务/清单/标签各一行，六个数字只认 GET /api/me 给的那一份', async () => {
    const stub = useStub()
    const { w } = await mountAt('/settings')
    await settle()

    expect(need(w, '[data-test="usage-tasks"]', '任务用量').text()).toMatch(/12,?345\s*\/\s*20,?000\s*条任务/)
    expect(need(w, '[data-test="usage-lists"]', '清单用量').text()).toMatch(/42\s*\/\s*777\s*个清单/)
    expect(need(w, '[data-test="usage-tags"]', '标签用量').text()).toMatch(/7\s*\/\s*333\s*个标签/)
    expect(w.text(), 'R41-5 要的那句宽容分组写法').toMatch(/20,?000/)
    expect(stub.calls, '用量只敲 /api/me 那一条').toEqual(['/api/me'])
  })

  it('用量载入失败：显示「用量载入失败，点击重试」而不是永远停在"载入中…"，点重试真的再发一次并渲染出来', async () => {
    const stub = useStub({ me: 'auth' })
    const { w } = await mountAt('/settings')
    await settle()

    expect(need(w, '[data-test="usage-error"]', '用量失败那一格').text()).toContain('用量载入失败，点击重试')
    expect(w.find('[data-test="usage-tasks"]').exists(), '失败了就不许把三档渲染成数字').toBe(false)
    const retry = need(w, '[data-action="retry-usage"]', '重试按钮')

    stub.mode.me = 'ok'
    await retry.trigger('click')
    await settle()
    expect(need(w, '[data-test="usage-tasks"]', '重试之后的任务用量').text()).toMatch(/12,?345/)
    expect(stub.calls, '一次挂载 + 一次重试').toEqual(['/api/me', '/api/me'])
  })

  it('传输失败（fetch 抛错）时用量那一格也是失败文案：视图自己接住这一发', async () => {
    useStub({ me: 'throw' })
    const { w } = await mountAt('/settings')
    await settle()
    expect(need(w, '[data-test="usage-error"]', '传输失败的用量格').text()).toContain('用量载入失败，点击重试')
  })
})

describe('同步区：待同步、上次同步与本机墓碑（R41-6 / R41-7 / R41-13）', () => {
  it('待同步条数出得来，而「上次同步」那一格与顶栏徽章是同一句文案', async () => {
    useStub()
    Object.assign(sync, initialStatus(), { pending: 2 })
    const { w } = await mountAt('/settings')
    expect(need(w, '[data-test="pending-count"]', '待同步那一格').text()).toBe('2 条待同步')

    Object.assign(sync, initialStatus(), { pending: 0, lastSyncAt: null })
    await flushPromises()
    const badge = track(mount(SyncBadge, { global: { plugins: [createAppRouter(createMemoryHistory())] } }))
    const cell = need(w, '[data-test="last-sync"]', '上次同步那一格')
    expect(cell.text()).toBe('尚未同步')
    expect(cell.text(), '文案不许各写一套（R41-7 那一格）').toBe(badge.text())
  })

  it('时刻一律按账号时区：换账号时区读数就跟着换，机器时区不参与渲染（R41-7）', async () => {
    useStub()
    const row = await putLog({ kind: 'conflict', at: EPOCH, message: '1 条任务以服务器版本为准' })
    Object.assign(sync, initialStatus(), { lastSyncAt: EPOCH })

    await asAccount({ timezone: 'Pacific/Kiritimati' })
    const { w } = await mountAt('/settings')
    await settle()
    expect(need(w, '[data-test="last-sync"]', '上次同步（UTC+14 的账号）').text()).toBe('01-01 14:00')
    expect(need(w, `[data-log="${row.id}"] .at`, '日志那一行的时刻（同一屏里的第二个钟）').text()).toBe('01-01 14:00')

    await asAccount({ timezone: 'Etc/GMT+12' })
    await settle()
    expect(need(w, '[data-test="last-sync"]', '上次同步（UTC−12 的账号）').text()).toBe('12-31 12:00')
    expect(need(w, `[data-log="${row.id}"] .at`, '换了账号时区，日志那一行也得跟着换').text()).toBe('12-31 12:00')
  })

  it('立即同步那一按走的是引擎的 retryNow，而且真的换来一轮', async () => {
    useStub()
    const api = {
      push: vi.fn(async (): Promise<PushResponse> => ({ accepted: [], conflicts: [], rejected: [], server_now: clockNow(), clock_skew: false })),
      pull: vi.fn(async (): Promise<PullResponse> => ({ rows: [], next_rev: 0, has_more: false })),
    }
    const eng = new SyncEngine({ adapter: await must(ensureAdapter('u1'), '当前适配器'), api, onStatus })
    attachEngine(eng)
    const retry = vi.spyOn(eng, 'retryNow')

    const { w } = await mountAt('/settings')
    await need(w, '[data-action="sync-now"]', '立即同步按钮').trigger('click')
    expect(retry, '设置页的「立即同步」就是引擎那一次手动轮').toHaveBeenCalledTimes(1)
    await settle()
    expect(api.pull, 'spy 是"穿过去调真实实现"的：所以那一按要真换来一轮').toHaveBeenCalledTimes(1)
    expect(api.push, '待推队列是空的，所以那一轮只有拉：一次按钮 = 一轮，不是两轮').not.toHaveBeenCalled()
  })

  it('本机墓碑诊断行：清空回收站之后服务器名单是空的，而这一格仍然 > 0（R41-13）', async () => {
    const stub = useStub()
    const a = await must(ensureAdapter('u1'), '当前适配器')
    const l = await addList('清单')
    const t = await addTask({ title: '进回收站的', list_id: l.id })
    await removeTask(t.id)
    await a.markClean('lists', [l.id])
    await a.markClean('tasks', [t.id])
    stub.setTrash([{ table: 'tasks', row: { id: t.id, title: '进回收站的', deleted_at: SERVER_NOW - DAY_MS } }])
    expect(await a.listDirty(), '用例的前置：待推队列是空的').toEqual([])

    const { w } = await mountAt('/settings')
    const cell = () => need(w, '[data-test="local-tombstones"]', '本机墓碑诊断那一行')
    expect(cell().text()).toBe('清空回收站后本机仍保留 1 行墓碑（不参与同步）')

    expect(await purgeTrash(), 'purge 把服务器那一行物理删掉了').toBe(1)
    expect(stub.serverTrash(), '服务器回收站现在是空的').toEqual([])
    expect(await a.listDirty(), 'R33-5：purge 之后本地墓碑仍不在待推队列').toEqual([])
    expect(state.tasks.filter((x) => x.deleted_at !== null), '本地那一行墓碑留在库里').toHaveLength(1)
    await flushPromises()
    expect(cell().text(), '服务器名单空了而这一格还有数 —— 这正是 R33-5 的第二道牙').toBe('清空回收站后本机仍保留 1 行墓碑（不参与同步）')
  })

  it('一行墓碑都没有时，这句诊断不出现（而不是摆一个 0 在那儿）', async () => {
    useStub()
    const l = await addList('清单')
    await addTask({ title: '活着的', list_id: l.id })
    const { w } = await mountAt('/settings')
    expect(w.find('[data-test="local-tombstones"]').exists(), '没有墓碑就不该有这句诊断').toBe(false)
  })
})

describe('SyncLog：本地 sync_log 表的最近 N 条（R41-1 / R41-6）', () => {
  it('limit 真的截断：五条只画最新两条，顺序按 at 倒序，界面写明「仅显示最近 2 条」', async () => {
    useStub()
    const a = await putLog({ kind: 'conflict', at: 10, message: '第一条冲突' })
    const b = await putLog({ kind: 'conflict', at: 20, message: '第二条冲突' })
    const c = await putLog({ kind: 'conflict', at: 30, message: '第三条冲突' })
    const d = await putLog({ kind: 'conflict', at: 40, message: '第四条冲突' })
    const e = await putLog({ kind: 'conflict', at: 50, message: '第五条冲突' })

    const w = track(mount(SyncLog, { props: { limit: 2 } }))
    await settle()
    expect(w.findAll('li').map((li) => li.attributes('data-log'))).toEqual([must(e, '最新一行').id, must(d, '次新一行').id])
    expect(need(w, '[data-test="log-limit"]', '条数上限说明').text()).toBe('仅显示最近 2 条')
    for (const gone of [a, b, c]) {
      expect(w.find(`[data-log="${gone.id}"]`).exists(), `超出 limit 的 at=${gone.at} 那一行不该上屏`).toBe(false)
    }

    const rows = await readSyncLog(2)
    expect(rows.map((r) => r.at), '数据入口与界面读的是同一份截断').toEqual([50, 40])
    expect(await readSyncLog(5), 'limit 放宽到 5 就五条都在：截断发生在取数，不是渲染筛掉了').toHaveLength(5)
  })

  it('三种 kind 各有各的中文标签；error 那一类不许拿 table_name 当清单名显示', async () => {
    useStub()
    const conflict = await putLog({ kind: 'conflict', at: 1, message: '1 条任务以服务器版本为准', table_name: 'tasks' })
    const rejected = await putLog({ kind: 'rejected', at: 2, message: '标题不能为空', table_name: 'tasks' })
    const failure = await putLog({ kind: 'error', at: 3, message: '推送脏行：连接超时', table_name: 'sync-engine' })

    const w = track(mount(SyncLog))
    await settle()
    expect(w.findAll('li')).toHaveLength(3)
    expect(logRow(w, conflict.id).attributes('data-kind')).toBe('conflict')
    expect(logRow(w, rejected.id).attributes('data-kind')).toBe('rejected')
    expect(logRow(w, failure.id).attributes('data-kind')).toBe('error')
    expect(logRow(w, conflict.id).find('.kind').text()).toBe('冲突')
    expect(logRow(w, rejected.id).find('.kind').text()).toBe('服务器拒收')
    expect(logRow(w, failure.id).find('.kind').text()).toBe('同步异常')
    expect(logRow(w, failure.id).find('.msg').text()).toBe('推送脏行：连接超时')
    expect(w.text(), '引擎的轮次诊断挂的是自己的名字：把它当清单名显示就成了"那张清单的数据有问题"').not.toContain('sync-engine')
  })

  it('空表给中文空态，而且文案不许说成「没有冲突记录」（三种 kind 都还没有）', async () => {
    useStub()
    const w = track(mount(SyncLog))
    await settle()
    expect(need(w, '.empty', '空态').text()).toBe('还没有同步记录')
  })

  it('读不到日志（本地库没了）时显示中文失败，绝不宣布空态', async () => {
    session.user = null
    session.state = 'anon'
    await dropLocalDb('u1')
    const w = track(mount(SyncLog))
    await settle()
    expect(need(w, '[role="alert"]', '读日志失败的中文').text()).toContain('本地数据库尚未就绪')
    expect(w.find('.empty').exists(), '没读到不等于没有记录').toBe(false)
  })
})

describe('危险区：退出登录与顶栏那颗按钮是同一套行为（R41-2 / R41-4）', () => {
  it('注销账号必须在确认框里输入「注销」两个字才解锁按钮', async () => {
    useStub()
    const { w } = await mountAt('/settings')
    expect(delButton(w).element.disabled, '没确认之前那颗按钮是死的').toBe(true)

    await confirmField(w).setValue('删除账号')
    expect(delButton(w).element.disabled, '写错的确认词不该解锁').toBe(true)

    await confirmField(w).setValue('注销')
    expect(delButton(w).element.disabled).toBe(false)
  })

  it('signOut 抛「本地没清干净」时，设置页那颗退出也把中文显示出来而且仍然跳 /login（与顶栏同一套）', async () => {
    const stub = useStub()
    const intruder = await openDatabase(dbNameFor('u1'))
    try {
      const { router, w } = await mountAppAt('/settings')
      await need(w, '[data-action="logout"]', '退出登录按钮').trigger('click')
      expect(await landedAt(router, '/login'), '仍然跳 /login（本地没清干净不该把用户留在原地）').toBe('/login')

      expect(need(w, '[role="alert"]', '「本地没清干净」那句中文').text()).toMatch(/占用|未能删除/)
      expect(session.state).toBe('anon')
      expect(stub.methods.filter((m) => m === 'POST /api/auth/logout'), '登出只打那一发').toHaveLength(1)
    } finally {
      intruder.close()
      await dropLocalDb('u1')
    }
  })

  it('登出那一跳把本机那份专注历史一起带走（库没了，钥匙也必须没）', async () => {
    // 与 `forgetRememberedUser()` 同一跳的第二个落点：那一格有 e2e 的安全用例点名核着，这一格同样
    // 不能只靠装配层的自觉 —— 少掉 `forgetFocus(uid)` 的话，B 在这台浏览器上登录之后走进专注，
    // 看见的是 A 跑过多少轮（`stores/focus.ts` §14.0 那条隐私线）。
    loadFocus('u1', 'UTC')
    startRound()
    expect(window.localStorage.getItem(focusKey('u1')), '前置：这一位确实写了一份本机历史').toBeTruthy()

    const stub = useStub()
    const { router, w } = await mountAppAt('/settings')
    await need(w, '[data-action="logout"]', '退出登录按钮').trigger('click')
    expect(await landedAt(router, '/login')).toBe('/login')

    expect(window.localStorage.getItem(focusKey('u1')), '登出之后那把钥匙必须不在了').toBeNull()
    expect(stub.methods.filter((m) => m === 'POST /api/auth/logout')).toHaveLength(1)
  })

  it('fetch 抛错时 signOut 仍然删掉本地库、状态落 anon，并把「无法连接服务器」那句冒给调用方（R41-2 的真判据）', async () => {
    await addList('A 的清单')
    const stub = stubFetch(async () => { throw new Error('Failed to fetch') })
    let thrown: Error | null = null
    try {
      await signOut()
    } catch (e: unknown) {
      thrown = e instanceof Error ? e : new Error(String(e))
    } finally {
      stub.restore()
    }

    const message = must(thrown, 'signOut 冒给调用方的那句').message
    expect(message, '传输失败要说成传输失败：正文那句"把 api() 改成吞异常"就是把它化妆成服务器问题').toContain('无法连接服务器')
    expect(message, '而且说的还是"没吊销成"这一件事实').toContain('吊销')
    expect(session.user).toBeNull()
    expect(session.state).toBe('anon')
    expect(currentAdapter(), '服务器没吊销也照样把本机登出（隐私线）').toBeNull()

    await loginAndBootstrap('u1')
    expect(state.lists, '本地库是真的删了，不是只把句柄放下').toEqual([])
  })

  it('服务器不可达时点设置页的退出：本机仍然清干净、仍然去 /login，而且说的是连不上服务器', async () => {
    const stub = useStub({ logout: 'throw' })
    await addList('留着的清单')
    const { router, w } = await mountAppAt('/settings')
    await need(w, '[data-action="logout"]', '退出登录按钮').trigger('click')
    expect(await landedAt(router, '/login'), '仍然跳 /login').toBe('/login')

    expect(need(w, '[role="alert"]', '传输失败的中文').text()).toContain('无法连接服务器')
    expect(session.state).toBe('anon')
    expect(currentAdapter()).toBeNull()
    expect(stub.calls, '退出打的就是登出那一条').toContain('/api/auth/logout')

    await loginAndBootstrap('u1')
    expect(state.lists, '连不上服务器不等于本地库可以留着（下一个用户不该看见 A 的任务）').toEqual([])
  })
})

describe('危险区：注销账号（R41-3）', () => {
  it('DELETE /api/me 非 200：服务器的中文显示出来，不跳登录、身份与本地库都还在、按钮回到可点', async () => {
    const stub = useStub({ deleteMe: 'auth' })
    const { router, w } = await mountAppAt('/settings')
    await confirmAndDelete(w)

    expect(need(w, '[data-test="delete-error"]', '注销失败的中文').text()).toContain('会话已失效，请重新登录')
    expect(router.currentRoute.value.path, '没注销成功就把用户留在他那一屏').toBe('/settings')
    expect(session.state, '身份不能被一次失败的注销弄没').toBe('authed')
    expect(currentAdapter(), '本地库更不能被它删掉').not.toBeNull()
    expect(stub.methods, '失败之后不许补发 logout').not.toContain('POST /api/auth/logout')
    expect(delButton(w).text()).toBe('永久删除我的账号与全部数据')
    expect(delButton(w).element.disabled, '失败了要能再点一次').toBe(false)
  })

  it('DELETE /api/me 成功之后不再发 /api/auth/logout：本机库清干净、身份落 anon、跳 /login 且没有半句假警告', async () => {
    const stub = useStub()
    await addList('A 的清单')
    const { router, w } = await mountAppAt('/settings')
    await confirmAndDelete(w)

    expect(stub.methods, '注销就是那一发 DELETE').toContain('DELETE /api/me')
    expect(await landedAt(router, '/login'), '收尾之后落在登录页').toBe('/login')
    expect(stub.calls, '账号连同会话已被 DELETE /api/me 物理清掉（routes/me.ts:125-139），再发一发 logout 必然 401')
      .not.toContain('/api/auth/logout')
    expect(session.user).toBeNull()
    expect(session.state).toBe('anon')
    expect(currentAdapter()).toBeNull()
    expect(w.find('[role="alert"]').exists(), '「服务器未能吊销本次会话」在这里是一句假警告').toBe(false)

    await loginAndBootstrap('u1')
    expect(state.lists, '注销收尾删的是这台浏览器上那个人的库').toEqual([])
  })

  it('注销收尾也把本机那份专注历史删掉（与登出同一个隐私线，另一个落点）', async () => {
    // `signOut()` 与 `clearLocalAfterDeletion()` 是两个函数、两处落点，各要一格：
    // 只测登出那一支的话，把注销这一支的 `forgetFocus(uid)` 删掉照样全绿。
    loadFocus('u1', 'UTC')
    startRound()
    expect(window.localStorage.getItem(focusKey('u1'))).toBeTruthy()

    useStub()
    const { router, w } = await mountAppAt('/settings')
    await confirmAndDelete(w)
    expect(await landedAt(router, '/login')).toBe('/login')

    expect(window.localStorage.getItem(focusKey('u1')), '账号连同本地库都没了，本机那份轮数记录也不能留').toBeNull()
    resetFocus()
  })

  it('注销成功但本地库没清干净：那句中文仍然活到登录页，而且照样跳 /login（同一个卸载后 catch 的坑）', async () => {
    const stub = useStub()
    const intruder = await openDatabase(dbNameFor('u1'))
    try {
      const { router, w } = await mountAppAt('/settings')
      await confirmAndDelete(w)

      expect(await landedAt(router, '/login'), '注销这件事本身成了，本地没清干净不该把用户留在设置页').toBe('/login')
      expect(need(w, '[role="alert"]', '本地没清干净的中文').text()).toMatch(/占用|未能删除/)
      expect(stub.calls).not.toContain('/api/auth/logout')
      expect(session.state).toBe('anon')
    } finally {
      intruder.close()
      await dropLocalDb('u1')
    }
  })

  it('DELETE 传输出错：说的是连不上服务器，账号没有被"假成功"清掉', async () => {
    const stub = useStub({ deleteMe: 'throw' })
    const { router, w } = await mountAppAt('/settings')
    await confirmAndDelete(w)

    expect(need(w, '[data-test="delete-error"]', '传输失败的中文').text()).toContain('无法连接服务器')
    expect(router.currentRoute.value.path).toBe('/settings')
    expect(session.state).toBe('authed')
    expect(stub.methods, '连不上服务器时一个收尾都不许做').not.toContain('POST /api/auth/logout')
  })
})
