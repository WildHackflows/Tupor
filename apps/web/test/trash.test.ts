import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { DOMWrapper, VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, type Router } from 'vue-router'
import { dayKeyInTz, initialStatus, uuidv7, type PullResponse, type PushResponse, type Task } from '@tupor/core'
import { SyncApiError } from '@tupor/core'
import { SyncEngine } from '@tupor/core/sync/engine'
import AppShell from '../src/components/AppShell.vue'
import TrashView from '../src/views/TrashView.vue'
import { createAppRouter } from '../src/router.js'
import { dropLocalDb, ensureAdapter } from '../src/lib/db.js'
import { addList, addTask, byId, removeTask, state } from '../src/stores/data.js'
import { closeEditor, editingId } from '../src/stores/ui.js'
import { attachEngine, engine, onStatus, sync } from '../src/stores/sync.js'
import { session } from '../src/stores/session.js'
import { AUTH_EXPIRED_BODY, jsonResponse, loginAndBootstrap, must, mustFind, stubFetch } from './helpers/identity.js'

/**
 * Task 30 · 回收站视图（R40 全 14 条的落点）。
 *
 * 六条贯穿本文件的纪律：
 * ① 顶部**不** import `fake-indexeddb/auto`、相对 import 一律带 `.js`、夹具 id 一律 `uuidv7()`
 *    或从 `addList/addTask` 拿真值（R40-8，正文那块自带的三处形状缺陷都不带进来）。
 * ② 数据源是服务器（R40-1）：`GET /api/trash` 返回的是跨五张表的 `{table, row}`，
 *    本视图一律从桩的响应渲染，**不**从 `state.tasks` 算回收站。桩里的名单是"服务器知道的事"；
 *    它对 `tasks` 表的一格额外过滤"本地已恢复"的行 —— 模拟恢复经 push 落地（真实链路是引擎
 *    2 秒防抖那一轮；本测试让视图的**行为**（每次恢复后重新 GET）与名单的**内容**各自可断）。
 * ③ 定位一律按 id 走 `data-row`（R40-7）：渲染顺序由服务器名单决定，`w.find('[data-action=restore]')`
 *    取的是运气而不是父任务那一格。天数断**具体数字**，不断 `/剩 \d+ 天/`。
 * ④ 时钟只有一个源（R33-8）：`loginAndBootstrap` 注入 EPOCH（2030）；桩里的 `server_now`
 *    故意取 2023 的一个常数 —— 视图若拿 `input().now` 算剩余天数，两个数当场分叉（R40-3）。
 * ⑤ 每一处 async 的失败都要落在 `role="alert"` 的中文里（R40-5），不许静默。
 * ⑥ 属性与存在性断言，不整屏 `toContain`（R39 同族）：用例名说 A 就断 A。
 */

const SERVER_NOW = 1_700_000_000_000
const RETENTION_MS = 30 * 86_400_000
const DAY = 86_400_000

/** 桩里的"服务器名单"：跨五张表的 `{table, row}`，视图读什么列就只能是什么列。 */
interface ServerEntry { table: string; row: Record<string, unknown> }

const serverTask = (id: string, title: string, deletedAt: number): ServerEntry =>
  ({ table: 'tasks', row: { id, title, deleted_at: deletedAt } })

type FailKind = 'get' | 'purge'

/**
 * 一次回收站打桩：`setStore` 是"服务器回收站里躺着什么"的唯一写入口；
 * `GET` 的过滤只模拟一件事 —— 已恢复的行 push 落地后服务器就不列它了（R40-2 的用例靠这一格
 * 把"恢复后重新 GET 是空的"断成行为而不是断成桩的摆设）。
 */
function trashStub(opts: { fail?: FailKind; retentionMs?: number } = {}): {
  calls: string[]
  methods: string[]
  setStore(rows: ServerEntry[]): void
  restore(): void
} {
  let store: ServerEntry[] = []
  const methods: string[] = []
  const onServer = (e: ServerEntry): boolean => {
    if (e.table !== 'tasks') return true
    const local = state.tasks.find((t) => t.id === e.row['id'])
    return local === undefined || local.deleted_at !== null
  }
  const inner = stubFetch(async (url, init) => {
    const method = (init?.method as string | undefined) ?? 'GET'
    methods.push(`${method} ${url}`)
    if (url === '/api/trash' && method === 'GET') {
      if (opts.fail === 'get') return jsonResponse(401, AUTH_EXPIRED_BODY)
      return jsonResponse(200, { rows: store.filter(onServer), retention_ms: opts.retentionMs ?? RETENTION_MS, server_now: SERVER_NOW })
    }
    if (url === '/api/trash/purge' && method === 'POST') {
      if (opts.fail === 'purge') return jsonResponse(401, AUTH_EXPIRED_BODY)
      const removed = store.length
      store = []
      return jsonResponse(200, { ok: true, removed })
    }
    return jsonResponse(500, { error: { code: 'SERVER', message: `回收站用例不该打到这一条：${method} ${url}` } })
  })
  return { calls: inner.calls, methods, setStore: (rows) => { store = rows }, restore: inner.restore }
}

const stubs: { restore(): void }[] = []
const useStub = (opts: { fail?: FailKind; retentionMs?: number } = {}): ReturnType<typeof trashStub> => {
  const s = trashStub(opts)
  stubs.push(s)
  return s
}

const live: { unmount(): void }[] = []
const track = <T extends { unmount(): void }>(w: T): T => {
  live.push(w)
  return w
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** 真路由 + 真外壳：`to` 就是用户在地址栏里敲的那一串。 */
const mountAt = async (to: string): Promise<{ router: Router; w: VueWrapper }> => {
  const router = createAppRouter(createMemoryHistory())
  await router.push(to)
  const w = track(mount(AppShell, { global: { plugins: [router] } }))
  await flushPromises()
  return { router, w }
}

const need = (root: VueWrapper, selector: string, what: string): DOMWrapper<Element> => {
  const found = root.find(selector)
  if (!found.exists()) throw new Error(`${what} 没渲染（选择器 ${selector}），这一屏的文本是：${root.text()}`)
  return found
}

/** 回收站里某一行的容器：按 task id 定位（R40-7），不是按渲染顺序。 */
const trashRow = (w: VueWrapper, id: string): DOMWrapper<Element> => need(w, `[data-row="${id}"]`, `回收站里 id=${id} 的那一行`)

/** 某一屏渲染出来的行标题（今日/清单视图那一族的 `.task .title`；`.task` 是 TaskRow 的行根）。 */
const titles = (rows: DOMWrapper<Element>[]): string[] => rows.map((r) => must(r.find('.title'), '行标题').text())

const sidebarTrashCell = (w: VueWrapper): DOMWrapper<Element> => {
  const cell = w.findAll('.sidebar button').find((b) => b.text().startsWith('回收站'))
  if (!cell) throw new Error('侧栏里没有「回收站」那一格')
  return cell
}

beforeEach(async () => {
  closeEditor()
  await loginAndBootstrap('u1')
})

afterEach(async () => {
  for (const w of live.splice(0)) w.unmount()
  for (const s of stubs.splice(0)) s.restore()
  engine()?.stop()
  attachEngine(null)
  closeEditor()
  Object.assign(sync, initialStatus())
})

describe('回收站的数据源是服务器（R40-1 / R40-2）', () => {
  it('列表来自 GET /api/trash：别的设备删的在列、本机活着的不在列，顺序按服务器名单', async () => {
    const stub = useStub()
    const l = await addList('清单')
    await addTask({ title: '本机在办的', list_id: l.id })
    const gone = await addTask({ title: '本机刚删的', list_id: l.id })
    await removeTask(gone.id)
    // 服务器回收站里躺着两枚：本机这一枚 + 别的设备删的那一枚（本地 `state` 压根没有它）。
    const elsewhereId = uuidv7()
    stub.setStore([
      serverTask(elsewhereId, '别的设备删的', SERVER_NOW - DAY),
      serverTask(gone.id, '本机刚删的', SERVER_NOW - 2 * DAY),
    ])
    const { w } = await mountAt('/trash')

    const rendered = w.findAll('[data-row]').map((r) => must(r.find('.title'), '回收站行标题').text())
    expect(rendered, '回收站只认服务器名单：本地算出来的那份会漏掉别的设备删的').toEqual(['别的设备删的', '本机刚删的'])
    expect(w.text(), '活着的任务不该出现在回收站').not.toContain('本机在办的')
    expect(stub.calls, '挂载就拉一次服务器名单').toEqual(['/api/trash'])
  })

  it('清空回收站：先问服务器、再清空、然后重新拉名单 —— 列表空了而本地墓碑留在库里', async () => {
    const stub = useStub()
    const a = await must(ensureAdapter('u1'), '当前适配器')
    const l = await addList('清单')
    const t = await addTask({ title: '彻底删', list_id: l.id })
    await removeTask(t.id)
    // 模拟"这批已经推平、服务器 markClean 之后"的起点（R33-5 场景，同 data.test.ts 那一条）。
    await a.markClean('lists', [l.id])
    await a.markClean('tasks', [t.id])
    expect(await a.listDirty(), '用例的前置：待推队列是空的').toEqual([])
    stub.setStore([serverTask(t.id, '彻底删', SERVER_NOW - DAY)])

    const { w } = await mountAt('/trash')
    const purge = need(w, '[data-action="purge"]', '顶部「清空回收站」按钮')
    await purge.trigger('click')
    await settle()

    expect(stub.calls, '顺序：挂载拉名单 → purgeTrash 先问服务器 → POST purge → 重新拉名单')
      .toEqual(['/api/trash', '/api/trash', '/api/trash/purge', '/api/trash'])
    expect(need(w, '.empty', '清空之后的空态').text()).toBe('回收站是空的')
    expect(await a.listDirty(), '清空回收站绝不许把本地墓碑重新标脏（R33-5）').toEqual([])
    const stored = await byId<Task>('tasks', t.id)
    expect(stored, '本地墓碑留在库里，不删').toBeDefined()
    expect(must(stored, '库里那一行').deleted_at, '留在库里的那一行仍然是墓碑').not.toBeNull()
    expect(w.text(), '列表读的是服务器名单，不是本地墓碑行').not.toContain('彻底删')
  })

  it('GET 撞 401：服务器的中文显示在 role="alert"，不假装「回收站是空的」', async () => {
    const stub = useStub({ fail: 'get' })
    const { w } = await mountAt('/trash')
    await settle()
    expect(need(w, '[role="alert"]', '读取失败的行内提示').text()).toContain('会话已失效，请重新登录')
    expect(w.find('.empty').exists(), '没拿到名单就不许宣布回收站是空的').toBe(false)
    expect(stub.calls, '读失败也只敲了名单那一条').toEqual(['/api/trash'])
  })
})

describe('剩余天数只用服务器给的三个数（R40-3 / R40-7）', () => {
  it('剩几天 = deleted_at + retention_ms - server_now 向上取整：钉死「剩 20 天」与「剩 1 天」', async () => {
    const stub = useStub()
    const p = serverTask(uuidv7(), '删了十天', SERVER_NOW - 10 * DAY)
    const q = serverTask(uuidv7(), '删了廿九天半', SERVER_NOW - 29.5 * DAY)
    stub.setStore([p, q])
    const { w } = await mountAt('/trash')

    expect(trashRow(w, String(p.row['id'])).find('.days').text()).toBe('剩 20 天')
    expect(trashRow(w, String(q.row['id'])).find('.days').text()).toBe('剩 1 天')
    expect(need(w, '.note', '保留期说明').text()).toContain('保留 30 天')
    expect(trashRow(w, String(p.row['id'])).text(), '那一行还要读得到删除时刻（按用户时区的日期）')
      .toContain(dayKeyInTz(Number(p.row['deleted_at']), 'UTC'))
  })

  it('保留期数字取自响应：服务器说 7 天，界面就说 7 天、倒计时也按 7 天算', async () => {
    const stub = useStub({ retentionMs: 7 * DAY })
    const r = serverTask(uuidv7(), '删了六天半', SERVER_NOW - 6.5 * DAY)
    stub.setStore([r])
    const { w } = await mountAt('/trash')

    expect(need(w, '.note', '保留期说明').text()).toContain('保留 7 天')
    expect(trashRow(w, String(r.row['id'])).find('.days').text()).toBe('剩 1 天')
  })
})

describe('回收站的一行是「恢复 / 还剩几天」，不是「勾选 / 打开编辑器」（R40-4）', () => {
  it('那一行没有勾选框、点标题不开抽屉，也就不会点出 patchTask 的墓碑错', async () => {
    const stub = useStub()
    const l = await addList('清单')
    const t = await addTask({ title: '被删掉的', list_id: l.id })
    await removeTask(t.id)
    stub.setStore([serverTask(t.id, '被删掉的', SERVER_NOW - DAY)])

    const { w } = await mountAt('/trash')
    const row = trashRow(w, t.id)
    expect(row.find('input[type="checkbox"]').exists(), '回收站一行带勾选框：点一下就是「任务已在回收站里，先恢复再编辑」').toBe(false)
    expect(w.findAll('input[type="checkbox"]'), '整屏都不该有 TaskRow 的勾选框').toHaveLength(0)
    await row.find('.title').trigger('click')
    await settle()
    expect(editingId.value, '点回收站的标题不该把编辑器开在一条墓碑上').toBeNull()
    expect(w.find('[role="dialog"]').exists()).toBe(false)
    expect(w.text(), '没有勾选框也没有编辑器，墓碑错无处发生').not.toContain('先恢复再编辑')
  })
})

describe('恢复是整枝一层，服务器那一行是单行（R40-13）', () => {
  it('删带子任务的父任务：回收站躺着两行，按父那一行的「恢复」把两行一起带走', async () => {
    const stub = useStub()
    const l = await addList('清单')
    const p = await addTask({ title: '父', list_id: l.id })
    const c = await addTask({ title: '子', list_id: l.id, parent_id: p.id })
    await removeTask(p.id)
    // 故意让「子」在服务器名单里排在前面（deleted_at 更新）：naive 的 `find('[data-action=restore]')`
    // 点的会是子那一行，这一格测的就必须是 data-row 定位到的父那一行。
    stub.setStore([serverTask(c.id, '子', SERVER_NOW - DAY), serverTask(p.id, '父', SERVER_NOW - 2 * DAY)])

    const { w } = await mountAt('/trash')
    expect(w.findAll('[data-row]').map((r) => r.attributes('data-row')).sort()).toEqual([c.id, p.id].sort())
    await need(w, `[data-row="${p.id}"] [data-action="restore"]`, '父任务那一行的恢复按钮').trigger('click')
    await settle()

    expect(w.find(`[data-row="${p.id}"]`).exists()).toBe(false)
    expect(w.find(`[data-row="${c.id}"]`).exists(), '只恢复一层：父的恢复应当把子那一行一起带走').toBe(false)
    expect(mustFind(state.tasks, p.id, 'tasks').deleted_at).toBeNull()
    expect(mustFind(state.tasks, c.id, 'tasks').deleted_at, '子任务没跟着整枝回来').toBeNull()
    expect(stub.calls.filter((u) => u === '/api/trash'), '挂载一次 + 恢复后重新拉名单一次').toHaveLength(2)
  })

  it('只恢复一层：删 A 后 C 以浮根在清单屏可见；恢复 A 之后父子两条离开回收站、数据层整枝回来', async () => {
    const stub = useStub()
    const l = await addList('清单')
    const A = await addTask({ title: '甲', list_id: l.id })
    const B = await addTask({ title: '乙', list_id: l.id, parent_id: A.id })
    const C = await addTask({ title: '丙', list_id: l.id, parent_id: B.id })
    await removeTask(A.id)
    expect(mustFind(state.tasks, A.id, 'tasks').deleted_at).not.toBeNull()
    expect(mustFind(state.tasks, B.id, 'tasks').deleted_at).not.toBeNull()
    expect(mustFind(state.tasks, C.id, 'tasks').deleted_at, 'removeTask 只下一层：C 一直是活的').toBeNull()
    stub.setStore([serverTask(B.id, '乙', SERVER_NOW - DAY), serverTask(A.id, '甲', SERVER_NOW - 2 * DAY)])

    // C 的父是墓碑 —— 它在清单视图里以「上浮成根」的形式照常可见（core 的既定语义，一行不丢）。
    const { router, w } = await mountAt(`/list/${l.id}`)
    expect(titles(w.findAll('.task')), 'C 该以浮根留在清单里').toEqual(['丙'])

    await router.push('/trash')
    await settle()
    await need(w, `[data-row="${A.id}"] [data-action="restore"]`, '甲那一行的恢复按钮').trigger('click')
    await settle()
    expect(w.findAll('[data-row]'), '两行一起离开回收站').toHaveLength(0)
    // 数据层的整枝守恒：三行都活着，父子边原样（R40-13② 说的「C 重新挂回 B 下面」在这一层成立）。
    for (const x of [A, B, C]) expect(mustFind(state.tasks, x.id, 'tasks').deleted_at, `${x.title} 没回来`).toBeNull()
    expect(mustFind(state.tasks, B.id, 'tasks').parent_id).toBe(A.id)
    expect(mustFind(state.tasks, C.id, 'tasks').parent_id).toBe(B.id)

    // 界面上：甲、乙、丙三行都回到清单屏，而且是按树画的（乙挂在甲下面、丙挂在乙下面）。
    // 这一格原本断的是 `['乙','甲']` —— 那是在迁就 HEAD 上 `TaskRow.vue` 递归不传 `children` 的既有缺陷
    // （第三层在任何视图都不渲染，报告 §7-1）。控制器已把它修掉（`fix(web)`），断言随之收紧成它本该断的形状。
    await router.push(`/list/${l.id}`)
    await settle()
    expect(titles(w.findAll('.task')), '第三层也该渲染出来，且是甲→乙→丙的树序').toEqual(['甲', '乙', '丙'])
    expect(state.tasks.filter((x) => x.deleted_at === null && x.list_id === l.id), '数据层的行数守恒').toHaveLength(3)
  })

  it('行上只有「恢复」：没有每行的「彻底删除」，物理删除只有清空那一个动词（R40-13③）', async () => {
    const stub = useStub()
    const l = await addList('清单')
    const t = await addTask({ title: '独苗', list_id: l.id })
    await removeTask(t.id)
    stub.setStore([
      serverTask(t.id, '独苗', SERVER_NOW - DAY),
      { table: 'lists', row: { id: uuidv7(), name: '旧清单', deleted_at: SERVER_NOW - DAY } },
    ])
    const { w } = await mountAt('/trash')

    const actions = trashRow(w, t.id).findAll('button')
    expect(actions.map((b) => b.attributes('data-action'))).toEqual(['restore'])
    expect(actions.map((b) => b.text())).toEqual(['恢复'])
    expect(w.findAll('[data-action="purge"]').map((b) => b.text())).toEqual(['清空回收站'])
    expect(stub.methods.filter((m) => m.startsWith('DELETE ')), '本视图不发单行物理删除').toEqual([])
  })
})

describe('恢复的两面与失败要看得见（R40-5）', () => {
  it('满额账号恢复：本地那一行已经回来，徽章说出配额墙，恢复的行仍在待推队列', async () => {
    const stub = useStub()
    const a = await must(ensureAdapter('u1'), '当前适配器')
    const l = await addList('清单')
    const t = await addTask({ title: '要回来的', list_id: l.id })
    await removeTask(t.id)
    await a.markClean('lists', [l.id])
    await a.markClean('tasks', [t.id])
    stub.setStore([serverTask(t.id, '要回来的', SERVER_NOW - DAY)])

    const eng = new SyncEngine({
      adapter: a,
      api: {
        push: async (): Promise<PushResponse> => {
          throw new SyncApiError(413, 'QUOTA_EXCEEDED', '任务数量已达上限', { limit_kind: 'tasks' })
        },
        pull: async (): Promise<PullResponse> => ({ rows: [], next_rev: 0, has_more: false }),
      },
      onStatus,
    })
    attachEngine(eng)
    try {
      const { w } = await mountAt('/trash')
      await need(w, `[data-row="${t.id}"] [data-action="restore"]`, '恢复按钮').trigger('click')
      await settle()

      expect(mustFind(state.tasks, t.id, 'tasks').deleted_at, '本地那一行已经恢复了').toBeNull()
      expect(w.find(`[data-row="${t.id}"]`).exists(), '恢复之后要重新拉服务器名单').toBe(false)

      await eng.retryNow()
      await settle()
      expect(sync.blocked, '恢复的行推不上去：满额账号撞 413').toBe('quota')
      expect(need(w, '[role="status"]', '顶栏徽章').text()).toContain('任务数量已达上限，同步已暂停')
      const dirty = await a.listDirty()
      expect(dirty.map((d) => d.table), '恢复是一次普通更新：它得排进待推队列').toContain('tasks')
      expect(JSON.stringify(dirty), '排队的就是刚恢复的那一行').toContain(t.id)
    } finally {
      eng.stop()
      attachEngine(null)
    }
  })

  it('恢复那一发撞在装配层失败上：中文显示在 role="alert"，名单原样留在屏上', async () => {
    const stub = useStub()
    const l = await addList('清单')
    const t = await addTask({ title: '恢复失败的', list_id: l.id })
    await removeTask(t.id)
    stub.setStore([serverTask(t.id, '恢复失败的', SERVER_NOW - DAY)])
    // 组件级挂载（同 `lists-tags-search.test.ts` 的 ListManager 失败用例那一格的理由）：
    // 把身份清成 `null` 会连带炸真外壳里 `AppTopbar.username` 的重算链（`requireUser()` 在
    // 组件更新里抛出），判据就变成环境噪音而不是「视图自己接没接住这一发」。视图不接 props，直接挂即可。
    const w = track(mount(TrashView))
    await settle()

    // 真实失败路径：点击那一下本地库与身份都没了（登出/清库在途），restoreTask 抛装配层那句中文。
    session.user = null
    session.state = 'anon'
    await dropLocalDb('u1')
    await need(w, `[data-row="${t.id}"] [data-action="restore"]`, '恢复按钮').trigger('click')
    await settle()

    expect(need(w, '[role="alert"]', '恢复失败的中文').text()).toContain('本地数据库尚未就绪')
    expect(w.find(`[data-row="${t.id}"]`).exists(), '失败了就不许把那一行从屏上收走，装作恢复好了').toBe(true)
    expect(mustFind(state.tasks, t.id, 'tasks').deleted_at, '没恢复成的行仍是墓碑').not.toBeNull()
  })

  it('清空撞 401：显示服务器的中文，回收站不清空、按钮回到原位', async () => {
    const stub = useStub({ fail: 'purge' })
    const l = await addList('清单')
    const t = await addTask({ title: '清不掉的', list_id: l.id })
    await removeTask(t.id)
    stub.setStore([serverTask(t.id, '清不掉的', SERVER_NOW - DAY)])

    const { w } = await mountAt('/trash')
    await need(w, '[data-action="purge"]', '清空回收站按钮').trigger('click')
    await settle()

    expect(need(w, '[role="alert"]', '清空失败的中文').text()).toContain('会话已失效，请重新登录')
    expect(w.find(`[data-row="${t.id}"]`).exists(), '401 的这一次一个字节都不该动').toBe(true)
    expect(need(w, '[data-action="purge"]', '失败后要回到可再点的按钮').text()).toBe('清空回收站')
    expect(stub.calls).toEqual(['/api/trash', '/api/trash', '/api/trash/purge'])
  })
})

describe('非任务墓碑：一句人话，不给恢复按钮（R40-12）', () => {
  it('清单/标签/关联/提醒各渲染出人话，读得到名字而不是 undefined；恢复按钮只挂在任务行上', async () => {
    const stub = useStub()
    const l = await addList('清单')
    const t = await addTask({ title: '任务的墓碑', list_id: l.id })
    await removeTask(t.id)
    const listId = uuidv7()
    const tagId = uuidv7()
    const linkId = `${t.id}|${tagId}`
    const reminderId = uuidv7()
    stub.setStore([
      serverTask(t.id, '任务的墓碑', SERVER_NOW - DAY),
      { table: 'lists', row: { id: listId, name: '旧清单', deleted_at: SERVER_NOW - 2 * DAY } },
      { table: 'tags', row: { id: tagId, name: '重要', deleted_at: SERVER_NOW - 3 * DAY } },
      { table: 'task_tags', row: { id: linkId, task_id: t.id, tag_id: tagId, deleted_at: SERVER_NOW - 4 * DAY } },
      { table: 'reminders', row: { id: reminderId, task_id: t.id, remind_at: SERVER_NOW + DAY, deleted_at: SERVER_NOW - 5 * DAY } },
    ])

    const { w } = await mountAt('/trash')
    const texts = w.findAll('[data-entry]').map((r) => r.text())
    expect(texts).toContain('清单「旧清单」')
    expect(texts).toContain('标签「重要」')
    expect(texts).toContain('一条任务与标签的关联')
    expect(texts).toContain('一条提醒')
    expect(w.text(), '非 tasks 的行没有 title/name 可兜底，undefined 不许漏进模板').not.toContain('undefined')

    expect(trashRow(w, t.id).find('[data-action="restore"]').exists(), '任务行有恢复按钮').toBe(true)
    for (const sel of [`[data-entry="lists:${listId}"]`, `[data-entry="tags:${tagId}"]`, `[data-entry="task_tags:${linkId}"]`, `[data-entry="reminders:${reminderId}"]`]) {
      expect(need(w, sel, '非任务那一行').find('[data-action="restore"]').exists(), `${sel} 不该挂恢复按钮：P1 没有清单/标签的恢复写路径`).toBe(false)
    }
    expect(w.findAll('[data-action="restore"]'), '恢复按钮的数量就是任务墓碑的数量').toHaveLength(1)
    expect(w.text(), '不给按钮就要说清为什么（P3 批1 起非任务表有四张，2026-12-16 加日程是五张，一句都要点名）')
      .toContain('清单、标签、标签关联、提醒与日程的删除只能等它过期自动清理，或现在清空回收站')
  })
})

describe('侧栏的回收站计数改成不显示（R40-9）', () => {
  it('本地躺着一枚墓碑时，侧栏「回收站」那一格不带计数徽章，而收集箱的徽章照常渲染', async () => {
    const stub = useStub()
    const l = await addList('清单')
    const t = await addTask({ title: '带墓碑的', list_id: l.id })
    await removeTask(t.id)
    // 对照用的活行：`list_id` 没有着落的根任务归收集箱（core 的 inboxTasks 口径）。
    await addTask({ title: '无归属的活行', list_id: uuidv7() })
    stub.setStore([serverTask(t.id, '带墓碑的', SERVER_NOW - DAY)])
    expect(state.tasks.filter((x) => x.deleted_at !== null), '用例的前置：本地确实躺着一枚墓碑').toHaveLength(1)

    const { w } = await mountAt('/trash')
    const cell = sidebarTrashCell(w)
    expect(cell.text()).toContain('回收站')
    expect(cell.find('.count').exists(), '本地墓碑行数已经不是「回收站里有多少东西」的正确答案（R33-5 之后）').toBe(false)
    // 对照：徽章机制没有被拆掉 —— 收集箱那一格照样按本地口径出数。
    const inboxCell = must(w.findAll('.sidebar button').find((b) => b.text().startsWith('收集箱')), '侧栏收集箱那一格')
    expect(inboxCell.find('.count').text()).toBe('1')
  })
})
