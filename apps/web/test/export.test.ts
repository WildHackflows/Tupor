import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { createMemoryHistory } from 'vue-router'
import { taskTagId, uuidv7, type List, type Tag, type Task, type TaskTag } from '@tupor/core'
import AppShell from '../src/components/AppShell.vue'
import SettingsView from '../src/views/SettingsView.vue'
import { createAppRouter } from '../src/router.js'
import { buildCsv, buildExport, buildJson, buildMarkdown, downloadText, exportFileName, isEmptyExport, type ExportSource } from '../src/lib/export.js'
import { addList, addTask, state } from '../src/stores/data.js'
import { loginAndBootstrap, must, stubFetch } from './helpers/identity.js'

/**
 * P4 · 数据导出（specs/2026-10-03 §6）。
 *
 * 三条纪律：
 * ① 三档格式各有**分工**，用例就按分工断：JSON 断"机器读得回来"（含本地两列必须不在里面），
 *    Markdown 断"人读得懂"（分组、缩进、回收站单独一段），CSV 断"表格软件读得回 + 不会被当成公式执行"。
 * ② 时刻一律钉在注入的 EPOCH 上（`helpers/identity.ts`），文件名与墙钟列才能写成字面量。
 * ③ `URL.createObjectURL` 在 jsdom 里**不存在**，所以本文件替身一份；替身记下的 blob 内容才是
 *    "下载里到底是什么"的判据 —— 只断按钮点了没报错等于什么都没测。
 */

const CRLF = String.fromCharCode(13, 10)
const LF = String.fromCharCode(10)
const NOW = 1_893_457_800_000  // EPOCH + 1_800_000 = 2030-01-01 00:30Z
const TZ = 'UTC'

const L1 = uuidv7()
const L2 = uuidv7()
const ARCH = uuidv7()
const T1 = uuidv7()
const T2 = uuidv7()
const PARENT = uuidv7()
const KID = uuidv7()
const DEAD = uuidv7()
const GONE_TAG = uuidv7()
const GONE_TAG2 = uuidv7()

const list = (id: string, name: string, over: Partial<List> = {}): List => ({
  id, user_id: 'u1', rev: 3, client_updated_at: NOW, updated_at: NOW, deleted_at: null,
  name, color: '#2563eb', icon: 'list', sort_order: 1, archived_at: null, ...over,
})
const tag = (id: string, name: string): Tag => ({
  id, user_id: 'u1', rev: 1, client_updated_at: NOW, updated_at: NOW, deleted_at: null, name, color: '#7c3aed',
})
const task = (id: string, over: Partial<Task> = {}): Task => ({
  id, user_id: 'u1', rev: 2, client_updated_at: NOW, updated_at: NOW, deleted_at: null, _dirty: 1, _seq: 7,
  list_id: L1, parent_id: null, title: '标题', note: '', due_at: null, all_day: true,
  priority: 0, done_at: null, sort_order: 1, repeat_rule: null, repeat_from: null, ...over,
})
const link = (taskId: string, tagId: string): TaskTag => ({
  id: taskTagId(taskId, tagId), user_id: 'u1', rev: 1, client_updated_at: NOW, updated_at: NOW,
  deleted_at: null, task_id: taskId, tag_id: tagId,
})

const src = (): ExportSource => ({
  tasks: [
    task(PARENT, { title: '写周报', note: '含,逗号 与"引号"\n还有换行', due_at: NOW, priority: 3, repeat_rule: 'every:1:w', repeat_from: NOW }),
    task(KID, { title: '收集数据', parent_id: PARENT }),
    task(T1, { title: '买牛奶', list_id: L2, done_at: NOW }),
    task(T2, { title: '在归档清单里', list_id: ARCH }),
    task(DEAD, { title: '删掉的', deleted_at: NOW }),
  ],
  lists: [list(L1, '工作'), list(L2, '生活'), list(ARCH, '归档清单', { archived_at: NOW })],
  tags: [tag(T1, '重要'), { ...tag(GONE_TAG, '已删标签'), deleted_at: NOW }, tag(GONE_TAG2, '已摘掉的')],
  // 第二条关联故意指向那张已删的标签：导出必须认不出它的名字，而不是把 id 印出来。
  taskTags: [link(PARENT, T1), link(T1, GONE_TAG)],
  now: NOW,
  tz: TZ,
  userId: 'u1',
})

describe('JSON：给机器与备份', () => {
  it('整行原样，但两个本地列不许漏进文件', () => {
    const body = JSON.parse(buildJson(src())) as {
      app: string; export_version: number; counts: Record<string, number>
      data: { tasks: Record<string, unknown>[]; lists: unknown[]; tags: unknown[]; task_tags: unknown[] }
    }
    expect(body.app).toBe('tupor')
    expect(body.export_version).toBe(1)
    expect(body.counts).toEqual({ lists: 3, tasks: 5, tags: 3, task_tags: 2 })
    expect(body.data.tasks).toHaveLength(5)
    for (const t of body.data.tasks) {
      expect('_dirty' in t, '_dirty 是本地队列的记账，不是数据').toBe(false)
      expect('_seq' in t).toBe(false)
      expect('user_id' in t, 'user_id 留着，文件落到别人手里时能认出是谁的').toBe(true)
    }
    const parent = body.data.tasks.find((t) => t.id === PARENT)
    expect(parent?.title).toBe('写周报')
    expect(parent?.repeat_rule).toBe('every:1:w')
  })
  it('口径写在文件里：这是本机快照，含未推送的改动', () => {
    const body = JSON.parse(buildJson(src())) as { source: string; exported_at: string; timezone: string }
    expect(body.source).toContain('本机')
    expect(body.source).toContain('真相源')
    expect(body.exported_at).toBe(new Date(NOW).toISOString())
    expect(body.timezone).toBe(TZ)
  })
})

describe('Markdown：给人读', () => {
  const md = buildMarkdown(src())
  it('按清单分组，子任务缩进在父任务下面', () => {
    expect(md).toContain('## 工作')
    expect(md).toContain('- [ ] 写周报')
    expect(md).toMatch(/^ {2}- \[ \] 收集数据$/m)
  })
  it('归档清单里的任务回收集箱那一段（与 core 的 inboxTasks 同一口径）', () => {
    expect(md).toContain('## 收集箱')
    expect(md).toContain('在归档清单里')
    expect(md, '归档清单自己不该成为一段，否则同一行出现两次').not.toContain('## 归档清单')
  })
  it('回收站单独一段并划掉', () => {
    expect(md).toContain('## 回收站')
    expect(md).toContain('~~删掉的~~')
  })
  it('截止/重复/标签/优先级/完成时刻都写在行里', () => {
    const line = md.split('\n').find((l) => l.includes('写周报')) ?? ''
    expect(line).toContain('重复 every:1:w')
    expect(line).toContain('#重要')
    expect(line).toContain('优先级 3')
    expect(line).toMatch(/截止 2030-01-01 00:30/)
  })
  it('已完成的那一行带 [x] 与完成时刻', () => {
    const line = md.split('\n').find((l) => l.includes('买牛奶')) ?? ''
    expect(line).toContain('- [x] 买牛奶')
    expect(line).toContain('完成于 2030-01-01 00:30')
  })
  it('标题里的 markdown 结构字符被转义（导出是数据，不是排版指令）', () => {
    const hostile = { ...src(), tasks: [task(PARENT, { title: '# 关掉 # 与 *斜体* 和 [链接](http://x)' })] }
    const line = buildMarkdown(hostile).split('\n').find((l) => l.startsWith('- [')) ?? ''
    expect(line).toContain('\\#')
    expect(line).toContain('\\*')
    expect(line).toContain('\\[')
  })
})

describe('CSV：表格软件读得回，且不被当成公式执行', () => {
  const csv = buildCsv(src())
  it('表头 + 每行一条任务（含墓碑行：回收站也是数据）', () => {
    const rows = csv.trim().split('\r\n')
    expect(rows[0]).toBe('id,title,note,list,tags,due_at,due_local,all_day,priority,done_at,repeat_rule,parent_id,updated_at,deleted_at')
    expect(rows).toHaveLength(6)
    expect(csv).toContain(DEAD)
  })
  it('逗号 / 引号 / 换行都被引号包住，双引号翻倍（RFC 4180）', () => {
    const note = csv.split('\r\n').find((r) => r.startsWith(`${PARENT},`)) ?? ''
    expect(note).toContain('"含,逗号 与""引号""\n还有换行"')
  })
  it('以 = 或 @ 开头的单元格前面补一个单引号（CSV 注入：打开一次就执行了别人的公式）', () => {
    const evil = { ...src(), tasks: [task(PARENT, { title: '=SUM(A1:A9)' }), task(KID, { title: '@SUM(1)' })], taskTags: [] }
    const out = buildCsv(evil)
    expect(out).toContain("'=SUM(A1:A9)")
    expect(out).toContain("'@SUM(1)")
  })
  it('以 + / - 开头的真实标题原样保留（这一份 CSV 也是将来导入的数据源，不往数据里塞前缀字符）', () => {
    const phone = { ...src(), tasks: [task(PARENT, { title: '+8613800000000' }), task(KID, { title: '-3度 记得加衣' })], taskTags: [] }
    const out = buildCsv(phone)
    expect(out).toContain('+8613800000000')
    expect(out).toContain('-3度 记得加衣')
    expect(out).not.toContain("'+86")
  })
  it('取消关联留下的墓碑行不算标签（已经摘掉的标签不许被印回去）', () => {
    // 墓碑在**关联行**上，标签本身是活的（`已摘掉的`）：只有看了 link.deleted_at 才不会把它印回去。
    const detached = { ...src(), taskTags: [link(PARENT, T1), { ...link(PARENT, GONE_TAG2), deleted_at: NOW }] }
    const row = buildCsv(detached).split(CRLF).find((r) => r.startsWith(`${PARENT},`)) ?? ''
    expect(row).toContain('重要')
    expect(row, 'tags 列只剩那一条活关联').not.toContain('已摘掉的')
    expect(buildMarkdown(detached).split(LF).find((l) => l.includes('写周报')) ?? '').not.toContain('已摘掉的')
  })
  it('已删标签的名字不进导出（关联行还活着但标签本身是墓碑）', () => {
    const out = buildCsv(src())
    expect(out).not.toContain('已删标签')
    const md = buildMarkdown(src())
    expect(md).not.toContain('已删标签')
  })
  it('列名与值对得上：list 是清单名而不是 id，tags 用分号连', () => {
    const row = csv.split('\r\n').find((r) => r.startsWith(`${PARENT},`)) ?? ''
    const cells = row.split(',')
    expect(cells.some((c) => c === '工作')).toBe(true)
    expect(row).toContain('重要')
  })
})

describe('文件名与空态', () => {
  it('带时刻（一天导出两次不互相覆盖），三档后缀各就位', () => {
    expect(exportFileName('json', NOW, TZ)).toBe('tupor-20300101-0030.json')
    expect(exportFileName('markdown', NOW, TZ)).toBe('tupor-20300101-0030.md')
    expect(exportFileName('csv', NOW, TZ)).toBe('tupor-20300101-0030.csv')
  })
  it('buildExport 按档位分发（走错一格就是给 JSON 装了 Markdown 的内容）', () => {
    expect(buildExport('json', src()).startsWith('{')).toBe(true)
    expect(buildExport('markdown', src()).startsWith('# Tupor')).toBe(true)
    expect(buildExport('csv', src()).startsWith('id,title')).toBe(true)
  })
  it('空库判据：三张业务表全空才算空；有墓碑行不算空（那也是数据）', () => {
    expect(isEmptyExport({ tasks: [], lists: [], tags: [] })).toBe(true)
    expect(isEmptyExport({ tasks: [task(PARENT)], lists: [], tags: [] })).toBe(false)
    expect(isEmptyExport({ tasks: [task(PARENT, { deleted_at: NOW })], lists: [], tags: [] })).toBe(false)
  })
})

/**
 * 下载这一层的替身：jsdom **既没有 `URL.createObjectURL`，它的 `Blob` 也没有 `.text()`**
 * （第一次写这里就撞在后者上：`b.text is not a function`）。所以直接替掉 `Blob` 构造器，
 * 把"要下载的那串字"原样记下来 —— 这才是"下载里到底是什么"的判据，
 * 只断按钮点了没报错等于什么都没测。
 */
interface Captured { type: string; text: string }
function installDownloadStub(): {
  captured: Captured[]
  revoked: string[]
  clicks: { value: number }
  restore: () => void
} {
  const captured: Captured[] = []
  const revoked: string[] = []
  const clicks = { value: 0 }
  const realBlob = globalThis.Blob
  const realCreate = URL.createObjectURL
  const realRevoke = URL.revokeObjectURL
  const realClick = HTMLAnchorElement.prototype.click

  class StubBlob {
    readonly type: string
    constructor(parts: unknown[], options?: { type?: string }) {
      this.type = options?.type ?? ''
      captured.push({ type: this.type, text: parts.map((x) => String(x)).join('') })
    }
  }
  globalThis.Blob = StubBlob as unknown as typeof globalThis.Blob
  URL.createObjectURL = (b: Blob): string => {
    expect((b as unknown as StubBlob).type, 'createObjectURL 收到的该是刚构造的那份内容').toBeTypeOf('string')
    return `blob:tupor/${captured.length}`
  }
  URL.revokeObjectURL = (u: string): void => { revoked.push(u) }
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement): void {
    clicks.value += 1
    expect(this.download, '没有 download 属性就变成"在当前标签页打开一份数据"').not.toBe('')
    expect(this.rel).toBe('noopener')
  }

  return {
    captured, revoked, clicks,
    restore: () => {
      globalThis.Blob = realBlob
      const url = URL as unknown as { createObjectURL?: typeof URL.createObjectURL }
      if (realCreate === undefined) delete url.createObjectURL
      else url.createObjectURL = realCreate
      const url2 = URL as unknown as { revokeObjectURL?: typeof URL.revokeObjectURL }
      if (realRevoke === undefined) delete url2.revokeObjectURL
      else url2.revokeObjectURL = realRevoke
      HTMLAnchorElement.prototype.click = realClick
    },
  }
}

describe('downloadText：交付一个文件', () => {
  let stub: ReturnType<typeof installDownloadStub> | null = null
  beforeEach(() => { stub = installDownloadStub() })
  afterEach(() => { stub?.restore(); stub = null })

  it('三档各带自己的 MIME 与文件名，点完摘掉锚点，URL 在宏任务之后回收', async () => {
    const s = must(stub, '替身没装上')
    downloadText('tupor-a.json', 'json', '{"a":1}')
    downloadText('tupor-b.md', 'markdown', '# b')
    downloadText('tupor-c.csv', 'csv', 'id,title')
    await flushPromises()

    expect(s.clicks.value).toBe(3)
    expect(s.captured.map((c) => c.type)).toEqual([
      'application/json;charset=utf-8', 'text/markdown;charset=utf-8', 'text/csv;charset=utf-8'])
    expect(s.captured[0]?.text).toBe('{"a":1}')
    expect(s.captured[2]?.text).toBe('id,title')
    expect(s.revoked, '立即 revoke 会掐掉还没起跑的下载').toEqual([])

    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(s.revoked).toHaveLength(3)
    expect(document.querySelectorAll('a[download]')).toHaveLength(0)
  })
})

describe('设置页那一格', () => {
  let restore: (() => void) | null = null
  let w: VueWrapper | null = null

  const settle = async (): Promise<void> => {
    for (let i = 0; i < 12; i += 1) {
      await flushPromises()
      await new Promise((resolve) => { setTimeout(resolve, 0) })
    }
  }

  beforeEach(async () => {
    await loginAndBootstrap('u1')
    // 设置页挂载就打一发 /api/me（用量那一格），不给桩就是 unhandled 与一句载入失败。
    restore = stubFetch(async () => jsonResponseOk()).restore
    w = null
  })
  afterEach(() => {
    w?.unmount()
    w = null
    restore?.()
    restore = null
    document.body.replaceChildren()
  })

  const jsonResponseOk = (): Response =>
    new Response(JSON.stringify({ user: { id: 'u1', username: 'tester', role: 'user', timezone: 'UTC' }, usage: { tasks: 1, lists: 1, tags: 1, quota: { tasks: 20000, lists: 1000, tags: 500 } } }), { status: 200, headers: { 'content-type': 'application/json' } })

  const openSettings = async (): Promise<VueWrapper> => {
    const router = createAppRouter(createMemoryHistory())
    await router.push('/settings')
    const shell = mount(AppShell, { global: { plugins: [router] }, attachTo: document.body })
    await settle()
    expect(shell.findComponent(SettingsView).exists(), '设置页没挂上').toBe(true)
    w = shell
    return shell
  }

  it('点 JSON → 生成的文件内容就是本机那一份（不是空壳、也不是服务器口径）', async () => {
    // 先存两行真数据：空库那一格走的是"没有可导出"那条错误分支（下面单独有一条用例测它）。
    await addList('工作')
    await addTask({ title: '写周报', list_id: must(state.lists[0], '清单').id })
    const dl = installDownloadStub()
    try {
      const shell = await openSettings()
      await shell.find('[data-action="export-json"]').trigger('click')
      await settle()

      expect(shell.find('[data-test="export-note"]').text()).toMatch(/tupor-\d{8}-\d{4}\.json/)
      const body = JSON.parse(must(dl.captured[0]?.text, '下载里没有内容')) as { source: string; counts: { tasks: number } }
      expect(body.counts.tasks).toBe(state.tasks.length)
      expect(body.source).toContain('本机')
    } finally {
      dl.restore()
    }
  })

  it('这台设备什么都没存：说一句"没有可导出"，不去生成一个空文件', async () => {
    const shell = await openSettings()
    state.tasks = []
    state.lists = []
    state.tags = []
    state.taskTags = []

    await shell.find('[data-action="export-csv"]').trigger('click')
    await settle()

    expect(shell.find('[data-test="export-error"]').text()).toContain('还没有任何数据可导出')
    expect(shell.find('[data-test="export-note"]').exists()).toBe(false)
  })

  it('导出卡片写清了口径（这一份是本机的，服务器才是真相源）', async () => {
    const shell = await openSettings()
    expect(shell.text()).toContain('这台设备的本地库')
  })
})
