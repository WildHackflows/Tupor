import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { DOMWrapper, VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, type Router } from 'vue-router'
import { LIMITS, type ShareOutboxEntry } from '@tupor/core'
import AppShell from '../src/components/AppShell.vue'
import { createAppRouter } from '../src/router.js'
import { ensureAdapter } from '../src/lib/db.js'
import {
  INBOX_PENDING_NOTE, addList, addTask, ensureInboxList, inboxListId, removeTask, state,
} from '../src/stores/data.js'
import { loginAndBootstrap, must } from './helpers/identity.js'
import { pendingShares } from '../src/lib/share-outbox.js'

/**
 * Task 21 · `/share-target` 那一屏（系统分享 → 先预告 → 确认后走 `addTask`）。
 *
 * 五条判据形状，逐条都有受害者：
 * ① **超长标题那条断"截断后的长度等于 `LIMITS.title`"**，不是断"没报错"：
 *    写成 `LIMITS.taskTitle` 得到 `undefined`，`slice(0, undefined)` 不截断（R-P3-V-5①）。
 *    库里那一行仍然会是 500 字 —— `validateTask` 里那道 `clean` 会补刀；所以这一格的牙在**预告那一行**：
 *    预告说 620 字而库里是 500 字，用户看到的"我要建的东西"与实际建成的东西就不是同一件。
 * ② **确认之前一行都不写**：待推队列里一条 `tasks` 都没有，`state.tasks` 也是空的。
 *    少这一格，"打开分享链接"本身就成了一次写入（同一篇文章预览十次就是十条任务）。
 * ③ **落库只有 `addTask` 这一条写路径**：判据是"库里那一行同时出现在待推队列里"。
 *    新发明第二条写路径（或直接改 `state.tasks`）在这里会红 —— 那样落库不通知引擎，服务器永远看不见它。
 * ④ **去重按 `(title, 内容哈希)`**：同一发分享点两次只留一条；换了正文的同一句标题仍然建得出来，
 *    已经进回收站的那一行也不算重复 —— 后两格是防"去重去过头"那种变异。
 * ⑤ 载体清单没建好那一瞬确认是**死的**：那时点下去拿到的是 core 那句「必须归属某个清单」，
 *    用户读不出那是装配层的竞态而不是自己的错。
 *
 * 不搬 P4 那套导入规划器（`core/importplan.ts` + `applyImport`）：那是为批量与冲突预览存在的，
 * 系统分享永远只有一条任务，预告落在同一屏就够了（R-P3-V-5③）。
 */

const LONG_TITLE = '分'.repeat(LIMITS.title + 120)
const SHARED_TEXT = '这段是正文。\n第二行也带上，看看多行正文会不会被吃掉。'
const SHARED_URL = 'https://example.com/a?b=1'

const live: VueWrapper[] = []
/** 用例中途自己卸载：把它从收尾名单里摘掉，免得 afterEach 二次卸载。 */
const unmountOne = (w: VueWrapper): void => {
  const at = live.indexOf(w)
  if (at >= 0) live.splice(at, 1)
  w.unmount()
}

/**
 * IDB 的一跳要过**宏任务**（`put` → 回读 → 标脏），一次 `flushPromises` 只走到微任务那一半。
 * 与 `settings.test.ts` 的 `settle()` 同一口径（那处现场记在它自己的注释里：不等落定就会把上一条用例的
 * 在途写入带进下一条的 `dropLocalDb`，然后一路 `Hook timed out`）。
 */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

/** 挂 `/share-target`（真路由 + 真外壳；query 就是要喂给那一屏的那三件）。 */
async function mountShare(query: Record<string, string> = {}): Promise<{ router: Router; w: VueWrapper }> {
  const router = createAppRouter(createMemoryHistory())
  await router.push({ path: '/share-target', query })
  const w = mount(AppShell, { global: { plugins: [router] } })
  live.push(w)
  await settle()
  return { router, w }
}

const need = (root: VueWrapper, selector: string, what: string): DOMWrapper<Element> => {
  const found = root.find(selector)
  if (!found.exists()) throw new Error(`${what} 没渲染（选择器 ${selector}），这一屏的文本是：${root.text()}`)
  return found
}

const needInput = (root: VueWrapper, selector: string, what: string): DOMWrapper<HTMLInputElement> => {
  const found = root.find<HTMLInputElement>(selector)
  if (!found.exists()) throw new Error(`${what} 没渲染（选择器 ${selector}），这一屏的文本是：${root.text()}`)
  return found
}

const confirmButton = (root: VueWrapper): DOMWrapper<HTMLButtonElement> => {
  const found = root.find<HTMLButtonElement>('[data-action="confirm-share"]')
  if (!found.exists()) throw new Error(`确认按钮没渲染（这一屏的文本是：${root.text()}）`)
  return found
}

/** 标题那一格的读数（VTU 的 `getValue()` 在 DOMWrapper 这一层没有，`element.value` 才是那份真形状）。 */
const titleValue = (root: VueWrapper): string => needInput(root, '[data-field="share-title"]', '可编辑的标题框').element.value

/** 待推队列里 `tasks` 那一档的 id（判据 ②③ 的读数都从这儿取）。 */
async function dirtyTaskIds(): Promise<string[]> {
  const a = await must(ensureAdapter('u1'), '当前适配器')
  return (await a.listDirty()).filter((d) => d.table === 'tasks').map((d) => d.row.id)
}

const liveTasks = (): typeof state.tasks => state.tasks.filter((t) => t.deleted_at === null)

beforeEach(async () => {
  vi.useRealTimers()
  await loginAndBootstrap('u1')
})

afterEach(async () => {
  for (const w of live.splice(0)) w.unmount()
  await settle()
})

describe('预告：三件 query 各就各位', () => {
  it('标题进标题、正文与链接进 note，目标清单也念得出来（确认之前就该看清）', async () => {
    await ensureInboxList()
    const { w } = await mountShare({ title: '这篇文章值得记一条', text: SHARED_TEXT, url: SHARED_URL })

    need(w, '[data-test="share-preview"]', '预告那一块')
    expect(titleValue(w), '预告里的标题不是分享过来的那一句').toBe('这篇文章值得记一条')
    const note = need(w, '[data-test="share-note"]', '正文预览').text()
    expect(note, '正文没进 note：分享过来的内容一个字都没记下').toContain('这段是正文')
    expect(note, '链接没进 note：分享过来的地址丢了').toContain(SHARED_URL)
    expect(need(w, '[data-test="share-target-list"]', '目标清单那一格').text()).toBe('收集箱')
  })

  it('超长标题在预告那一格就已经是 LIMITS.title 个字（写成 LIMITS.taskTitle 时这一格先红）', async () => {
    await ensureInboxList()
    const { w } = await mountShare({ title: LONG_TITLE, text: SHARED_TEXT })
    const shown = titleValue(w)
    expect(shown.length, `预告里的标题长度不是 LIMITS.title（实测 ${String(shown.length)}）—— 没截断就是"分享一条长文本，界面上什么都不发生"那一格`).toBe(LIMITS.title)

    await confirmButton(w).trigger('click')
    await settle()
    const row = must(liveTasks().find((t) => t.note.includes('这段是正文')), '落库那一行')
    expect(row.title.length, '落库的标题与预告说的不是同一件（预告 620 字、库里 500 字）').toBe(LIMITS.title)
    expect(need(w, '[data-test="share-truncated"]', '截断那句话').text(), '截了字要说出来，不能悄悄吃掉 120 个字').toContain(String(LIMITS.title))
  })

  it('只给了正文（系统分享纯文本）时标题取正文第一行：core 那句「标题不能为空」不该把这发分享吞掉', async () => {
    await ensureInboxList()
    const { w } = await mountShare({ text: SHARED_TEXT })
    expect(titleValue(w), '只给正文时标题没退到正文第一行').toBe('这段是正文。')
    await confirmButton(w).trigger('click')
    await settle()
    expect(liveTasks(), '只分享正文那一发也得真的建出来').toHaveLength(1)
  })

  it('一个字都没有时没有入口：给的是「没有收到要分享的内容」，也不摆确认按钮', async () => {
    await ensureInboxList()
    const { w } = await mountShare({})
    expect(need(w, '[data-test="share-empty"]', '空态').text()).toBe('没有收到要分享的内容')
    expect(w.find('[data-action="confirm-share"]').exists(), '没有内容却摆一颗确认按钮，点下去建的是空任务').toBe(false)
    expect(await dirtyTaskIds(), '空那一屏连一次写入都不该有').toEqual([])
  })
})

describe('先预告后落库（确认之前一行都不写）', () => {
  it('预告摆出来但库里一行都没有、待推队列也是空的', async () => {
    await ensureInboxList()
    const { w } = await mountShare({ title: '先看看再决定', text: SHARED_TEXT, url: SHARED_URL })
    need(w, '[data-test="share-preview"]', '预告')
    expect(liveTasks(), '确认之前就写了库：预览一次就是一条任务').toHaveLength(0)
    expect(await dirtyTaskIds(), '待推队列里有 tasks 那一行 = 已经在往服务器推了').toEqual([])
  })

  it('点确认之后走 addTask 那唯一一条写路径：库里一行，而且那一行真的进了待推队列', async () => {
    await ensureInboxList()
    const { w } = await mountShare({ title: '确认之后就落库', text: SHARED_TEXT, url: SHARED_URL })
    await confirmButton(w).trigger('click')
    await settle()

    const rows = liveTasks()
    expect(rows).toHaveLength(1)
    const row = must(rows[0], '确认之后落库那一行')
    expect(row.title).toBe('确认之后就落库')
    expect(row.note).toContain('这段是正文')
    expect(row.note).toContain(SHARED_URL)
    expect(row.list_id, '落点就是预告里那条收集箱载体清单').toBe(inboxListId())
    expect(row.due_at, '分享过来的东西不该顺手把截止日也设上').toBeNull()

    expect(await dirtyTaskIds(), '写库没通知引擎（或直接改 state）时，那一行永远不会上服务器').toEqual([row.id])
    expect(need(w, '[data-test="share-done"]', '落库之后的那一句中文').text()).toContain('已加到')
  })

  it('载体清单还没建好那一瞬确认是死的，建好之后自己活过来（点了拿到的是「必须归属某个清单」）', async () => {
    const router = createAppRouter(createMemoryHistory())
    await router.push({ path: '/share-target', query: { title: '落点还没好' } })
    const w = mount(AppShell, { global: { plugins: [router] } })
    live.push(w)
    // 挂载之后立刻读：视图自己那一发 `ensureInboxList()` 还在 await 落库，那一瞬载体是空的。
    expect(confirmButton(w).element.disabled, '落点没准备好就不该能确认').toBe(true)
    expect(need(w, '[data-test="share-pending"]', '落点还没好那句').text()).toBe(INBOX_PENDING_NOTE)

    await settle()
    expect(inboxListId(), '视图自己把载体清单建起来了（否则冷启动第一次分享永远落不了地）').not.toBe('')
    expect(need(w, '[data-test="share-target-list"]', '落点名字').text()).toBe('收集箱')
    expect(confirmButton(w).element.disabled, '落点建好了还锁着确认，用户就只能看着').toBe(false)
    await confirmButton(w).trigger('click')
    await settle()
    expect(liveTasks()).toHaveLength(1)
  })

  it('目标清单可以换：换过去之后落的就是那一条，预告里念的名字也跟着换', async () => {
    await ensureInboxList()
    const work = await addList('工作')
    const { w } = await mountShare({ title: '这条要进工作', text: SHARED_TEXT })
    expect(need(w, '[data-test="share-target-list"]', '默认落点').text()).toBe('收集箱')

    await w.find('[data-field="list_id"]').setValue(work.id)
    await settle()
    expect(need(w, '[data-test="share-target-list"]', '换了落点之后预告要念出新名字').text()).toBe('工作')

    await confirmButton(w).trigger('click')
    await settle()
    expect(liveTasks(), '换了清单就不落了？').toHaveLength(1)
    expect(must(liveTasks()[0], '落库那一行').list_id).toBe(work.id)
  })
})

describe('去重：(title, 内容哈希)', () => {
  it('同一发分享点两次确认只建一条，并且把那句话说出来', async () => {
    await ensureInboxList()
    const { w } = await mountShare({ title: '分享过两次的东西', text: SHARED_TEXT, url: SHARED_URL })
    await confirmButton(w).trigger('click')
    await settle()
    expect(liveTasks()).toHaveLength(1)

    await confirmButton(w).trigger('click')
    await settle()
    expect(liveTasks(), '去重没了：同一篇文章分享两次就是两条一模一样的任务').toHaveLength(1)
    expect(need(w, '[data-test="share-duplicate"]', '重复那一格').text()).toContain('没有重复建')
    expect(confirmButton(w).element.disabled, '已经建过了还让确认活着，第三次点就是赌运气').toBe(true)
    expect(await dirtyTaskIds(), '待推队列也只该有一行').toHaveLength(1)
  })

  it('同样的标题、不同的正文仍然建得出来（去重不许把两件事当一件）', async () => {
    await ensureInboxList()
    const title = '同一句标题的两个链接'
    const first = await mountShare({ title, text: '第一篇', url: 'https://example.com/one' })
    await confirmButton(first.w).trigger('click')
    await settle()
    expect(liveTasks()).toHaveLength(1)
    unmountOne(first.w)

    const second = await mountShare({ title, text: '第二篇', url: 'https://example.com/two' })
    expect(need(second.w, '[data-test="share-note"]', '第二发的正文').text(), '第二发的正文没读进来，去重当然会判成同一件').toContain('第二篇')
    expect(second.w.find('[data-test="share-duplicate"]').exists(),
      '只比标题就把两件事当一件：第二篇被丢了').toBe(false)
    await confirmButton(second.w).trigger('click')
    await settle()

    expect(liveTasks(), '内容哈希算错了（或只看标题）时，第二条被当成重复丢掉').toHaveLength(2)
    const notes = liveTasks().map((t) => t.note)
    expect(notes.some((n) => n.includes('https://example.com/one')), '第一条的链接没了').toBe(true)
    expect(notes.some((n) => n.includes('https://example.com/two')), '第二条的链接没了').toBe(true)
  })

  it('已经在回收站里的那一条不算重复（删掉过的分享可以再分享一次）', async () => {
    const carrier = await ensureInboxList()
    const seeded = await addTask({ title: '删掉的分享', list_id: carrier.id, note: `${SHARED_TEXT}\n${SHARED_URL}` })
    await removeTask(seeded.id)
    await settle()
    expect(liveTasks(), '前置：那一行已经进了回收站').toHaveLength(0)

    const { w } = await mountShare({ title: '删掉的分享', text: SHARED_TEXT, url: SHARED_URL })
    expect(w.find('[data-test="share-duplicate"]').exists(), '墓碑被算成了重复：删完再分享就永远建不回来').toBe(false)
    await confirmButton(w).trigger('click')
    await settle()
    expect(liveTasks(), '墓碑也算重复的话，用户删完再分享就永远建不回来').toHaveLength(1)
  })
})

describe('从原生 outbox 进来的那一发：条目被划走之后，成功那一句还得在屏上', () => {
  /**
   * 现场：2026-10-11 设备冒烟 `npm run smoke:android` 的 share-send 那一格。用户在系统分享面板点了本应用、
   * 看到预告、点了「确认添加」，屏上换来的却是**「没有收到要分享的内容」**——
   * 因为 `data-test="share-done"` 那句住在 `v-else`（预告那一块）**里面**，而"成功"这件事本身
   * 会把条目从 `pendingShares` 里划走（`settleShareOutboxEntry` 的既有语义）⇒ `hasContent` 当场变假
   * ⇒ **界面把成功的证据自己卸载了**。
   * 之前这一屏的用例走的全是 query 那一支（`hasQuery` 让 `hasContent` 恒真），
   * 所以没有任何一条踩过 outbox 这一支 —— 这就是它单独存在的原因。
   */
  const fromOutbox = (over: Partial<ShareOutboxEntry> = {}): ShareOutboxEntry => ({
    id: 'ctl-outbox-1', title: '', text: '从原生分享面板追加写过来的一条', url: '', received_at: 1_700_000_000_000, ...over,
  })

  it('点确认：建成一行、条目被划走、预告屏不再在，但那句中文还在', async () => {
    await ensureInboxList()
    pendingShares.value = [fromOutbox()]
    const { w } = await mountShare({})
    need(w, '[data-test="share-preview"]', 'outbox 这一支的预告（没有 query，只认 pendingShares）')
    await confirmButton(w).trigger('click')
    await settle()

    try {
      expect(liveTasks().map((r) => r.title), '确认之后库里就该有那一行').toEqual(['从原生分享面板追加写过来的一条'])
      expect(pendingShares.value, '建成之后条目该被划走（既有语义，本格不许顺手改它）').toEqual([])
      expect(w.find('[data-test="share-preview"]').exists(), '预告屏本身该跟着条目一起消失').toBe(false)
      expect(need(w, '[data-test="share-done"]',
        '成功那一句在条目划走之后仍然要在屏上（用户点完确认总得看到一句人话）').text()).toContain('已加到')
    } finally {
      pendingShares.value = []
    }
  })
})
