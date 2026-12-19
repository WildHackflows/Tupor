import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SHARE_OUTBOX_FILE, uuidv7, type ShareOutboxEntry, type Task } from '@tupor/core'
import {
  SHARE_OUTBOX_METHODS, SHARE_OUTBOX_TMP_FILE, drainShareOutbox, pendingShares, settleShareOutboxEntry,
} from '../src/lib/share-outbox.js'
import { finalNoteOf, finalTitleOf } from '../src/lib/share-dedup.js'
import { flushPromises, mount } from '@vue/test-utils'
import type { DOMWrapper, VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, type RouterHistory } from 'vue-router'
import AppShell from '../src/components/AppShell.vue'
import { createAppRouter } from '../src/router.js'
import { ensureAdapter } from '../src/lib/db.js'
import { ensureInboxList, setClock, state } from '../src/stores/data.js'
import { installClock, loginAndBootstrap, must } from './helpers/identity.js'

/**
 * Task 27 的 JS 侧：`ShareActivity` 追加写那份 outbox，这一层 drain 它、**复用 `/share-target` 那一屏**，
 * 建成功才从盘上划（判据 1–4、6；§4 并发形状的选择见 `src/lib/share-outbox.ts` 的头注释）。
 *
 * 每格点得出受害者；负向格全部配阳性对照（本仓纪律）。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const read = (rel: string): string => readFileSync(path.resolve(HERE, rel), 'utf8')

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
}

interface StubDisk {
  files: Map<string, string>
  calls: Array<{ name: string; path?: string; from?: string; to?: string; directory?: string; encoding?: string }>
  failNext: { readFile?: boolean; writeFile?: boolean }
}

const disk: StubDisk = { files: new Map(), calls: [], failNext: {} }
/** 跨用例累计的敲桥史：每条腿的 `disk.calls` 会被清，而最后一格的阳性对照要的是"整个文件真敲过"。 */
const history = new Set<string>()

const record = (name: string): void => { history.add(name) }

const makePlugin = (): Record<string, unknown> => ({
  readFile: async (o: { path: string; directory?: string; encoding?: string }): Promise<{ data: string }> => {
    disk.calls.push({ name: 'readFile', ...o }); record('readFile')
    if (disk.failNext.readFile) { disk.failNext.readFile = false; throw new Error('桩这次不让它读') }
    const v = disk.files.get(o.path)
    if (v === undefined) throw new Error('File does not exist')
    return { data: v }
  },
  writeFile: async (o: { path: string; data: string; directory?: string; encoding?: string }): Promise<void> => {
    disk.calls.push({ name: 'writeFile', ...o }); record('writeFile')
    if (disk.failNext.writeFile) { disk.failNext.writeFile = false; throw new Error('桩这次不让它写') }
    disk.files.set(o.path, o.data)
  },
  rename: async (o: { from: string; to: string; directory?: string; toDirectory?: string }): Promise<void> => {
    disk.calls.push({ name: 'rename', ...o }); record('rename')
    const v = disk.files.get(o.from)
    if (v === undefined) throw new Error('桩：tmp 不存在')
    disk.files.delete(o.from)
    disk.files.set(o.to, v)
  },
  deleteFile: async (o: { path: string; directory?: string }): Promise<void> => {
    disk.calls.push({ name: 'deleteFile', ...o }); record('deleteFile')
    disk.files.delete(o.path)
  },
})

const installCapacitor = (): void => {
  ;(globalThis as Record<string, unknown>)['Capacitor'] = { Plugins: { Filesystem: makePlugin() } }
}
const uninstallCapacitor = (): void => {
  delete (globalThis as Record<string, unknown>)['Capacitor']
}

const entryOf = (over: Partial<ShareOutboxEntry> = {}): ShareOutboxEntry => ({
  id: uuidv7(), title: '这篇文章值得记一条', text: '这段是正文。\n第二行也带上。', url: 'https://example.com/a', received_at: 1, ...over,
})
const EMO = entryOf({ id: 'emoji-1', title: '📋 交周报', text: '带上😀这枚代理对的正文', url: '' })

const seedFile = (...entries: ShareOutboxEntry[]): void => {
  disk.files.set(SHARE_OUTBOX_FILE, JSON.stringify(entries))
}
const readFileEntries = (): ShareOutboxEntry[] => {
  const raw = disk.files.get(SHARE_OUTBOX_FILE)
  return raw === undefined ? [] : (JSON.parse(raw) as ShareOutboxEntry[])
}
const taskMatching = (e: ShareOutboxEntry): Task => ({
  id: uuidv7(), user_id: 'u1', list_id: 'L', parent_id: null,
  title: finalTitleOf({ title: e.title, text: e.text, url: e.url }),
  note: finalNoteOf({ title: e.title, text: e.text, url: e.url }),
  due_at: null, all_day: true, priority: 0, done_at: null, sort_order: 0,
  repeat_rule: null, repeat_from: null, rev: 0, client_updated_at: 0, updated_at: 0, deleted_at: null,
})

beforeEach(() => {
  pendingShares.value = []
  disk.files = new Map()
  disk.calls = []
  disk.failNext = {}
})

afterEach(() => uninstallCapacitor())

describe('drain：读盘 → 认领 → 交给那一屏（只读不改盘）', () => {
  it('原生 drain 交出条目清单并进 pending，读径与写出侧同源（目录 DATA、编码 utf8、文件名取自 core）', async () => {
    installCapacitor()
    seedFile(EMO, entryOf())
    const got = await drainShareOutbox([])
    expect(got).toHaveLength(2)
    expect(pendingShares.value.map((p) => p.id)).toEqual([EMO.id, got[1]?.id])
    const read = disk.calls.find((c) => c.name === 'readFile')
    expect(read?.['path'], '读的不是那枚跨语言文件名').toBe(SHARE_OUTBOX_FILE)
    expect(read?.['directory'], '读径与写出侧不同源：Directory.Data 的线上值是 DATA').toBe('DATA')
    expect(read?.['encoding']).toBe('utf8')
    // 只读：drain 本身一次写/删都不许敲（"建成功才从 outbox 删"的另一半 —— 没建成之前盘上得有）。
    expect(disk.calls.filter((c) => c.name !== 'readFile'), 'drain 没建成就先动了盘（先删后建 = 丢数据）').toEqual([])
  })

  it('同一份连 drain 两次不双摆（幂等：pending 按 id 认领；受害者：确认屏永远排着两条一样的）', async () => {
    installCapacitor()
    seedFile(EMO)
    await drainShareOutbox([])
    await drainShareOutbox([])
    expect(pendingShares.value).toHaveLength(1)
    // 阳性对照：换了内容的那条照常进 pending —— 上面那句不是"永远只有一条"。
    await drainShareOutbox([taskMatching(EMO)])
    expect(pendingShares.value).toHaveLength(1)
  })

  it('浏览器里一次文件操作都不发生（负向），把桥装上同一条 drain 真读盘（阳性对照）', async () => {
    const a = await drainShareOutbox([])
    expect(a, '非原生却 drain 出东西了 —— jsdom 与 e2e 会被凭空摆出确认屏').toHaveLength(0)
    expect(disk.calls).toEqual([])
    installCapacitor()
    seedFile(entryOf())
    const b = await drainShareOutbox([])
    expect(b, '阳性对照没成立：装上桥反而读不到 —— 上面那句"没发生"就是空转').toHaveLength(1)
  })

  it('文件不存在 / 内容是坏 JSON：交出空清单、留一句中文、不抛未处理拒绝，也不猜半截内容', async () => {
    installCapacitor()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const missing = await drainShareOutbox([])
      expect(missing).toHaveLength(0)
      expect(warn.mock.calls.some((c) => String(c[0]).includes('分享')), '文件不存在那一句没留中文（点名分享）').toBe(true)

      disk.files.set(SHARE_OUTBOX_FILE, '[{"id":"半截的 JSON 没有闭合')
      const corrupted = await drainShareOutbox([])
      expect(corrupted, '坏 JSON 被猜成了清单 —— 症状是把上一次的内容重复建一遍').toHaveLength(0)
      expect(pendingShares.value).toHaveLength(0)
      expect(err.mock.calls.some((c) => String(c[0]).includes('分享')), '坏 JSON 那一句没留中文（点名分享）').toBe(true)
      // 阳性对照：修好的同一份立刻 drain 得出来 —— 上面那两句不是"永远交空清单"。
      disk.files.set(SHARE_OUTBOX_FILE, JSON.stringify([EMO]))
      expect(await drainShareOutbox([])).toHaveLength(1)
    } finally {
      warn.mockRestore()
      err.mockRestore()
    }
  })

  it('串了类型的条目整条拒收（isShareOutboxEntry 的落地位），合法那条照常进', async () => {
    installCapacitor()
    disk.files.set(SHARE_OUTBOX_FILE, JSON.stringify([{ id: '', title: 3 }, EMO]))
    const got = await drainShareOutbox([])
    expect(got).toHaveLength(1)
    expect(pendingShares.value.map((p) => p.id)).toEqual([EMO.id])
  })
})

describe('建成功才从 outbox 删（判据 3 的 lib 半边）+ 崩在中间与并发的形状（§4）', () => {
  it('settle 写回前重读盘上那份：只划掉点名要划的，期间原生新追加的一条原样保留（不丢）', async () => {
    installCapacitor()
    const e1 = entryOf()
    const e2 = entryOf({ id: 'late-2' })
    seedFile(e1)
    await drainShareOutbox([])
    // 现场：drain 之后、写回之前，用户又在别的应用里分享了一条（Java 只追加）。
    seedFile(e1, e2)
    await settleShareOutboxEntry(e1.id)
    const left = readFileEntries()
    expect(left.map((e) => e.id), '写回把不认识的那条冲掉了 —— "只追加"的账没接住，那条分享无声消失').toEqual(['late-2'])
    expect(pendingShares.value).toHaveLength(0)
    // 阳性对照：划的是点名那枚，tmp+rename 的两步都真发生了（原子替换，读侧永远拿不到半份）。
    const names = disk.calls.map((c) => c.name)
    expect(names).toContain('writeFile')
    expect(names).toContain('rename')
    expect(disk.calls.filter((c) => c.name === 'writeFile').at(-1)?.['path'], '第一步写的不是 tmp —— 直接写终名会读出半份').toBe(SHARE_OUTBOX_TMP_FILE)
  })

  it('划剩空清单就删文件（tmp 不许留下来当"第二份快照"那种小垃圾）', async () => {
    installCapacitor()
    const e1 = entryOf()
    seedFile(e1)
    await drainShareOutbox([])
    await settleShareOutboxEntry(e1.id)
    expect(disk.files.has(SHARE_OUTBOX_FILE), '空清单还占着终名 —— 下一位读的人要解析一份 [] 的废件').toBe(false)
    expect(disk.files.has(SHARE_OUTBOX_TMP_FILE), 'tmp 残留了').toBe(false)
    expect(disk.calls.some((c) => c.name === 'deleteFile'), '阳性对照：上面那句"没有"是靠删除兑现的').toBe(true)
  })

  it('写盘失败要把错误抛给调用方（静默吞掉 = 界面上"已建好"而盘上还留着下一条的隐患）', async () => {
    installCapacitor()
    const e1 = entryOf()
    const eKeep = entryOf({ id: 'keep-2', title: '另一篇', text: '另一段' })
    seedFile(e1, eKeep)
    await drainShareOutbox([])
    disk.failNext.writeFile = true
    await expect(settleShareOutboxEntry(e1.id)).rejects.toThrow()
    expect(readFileEntries().map((e) => e.id), '写失败之后盘上不该已经被划掉').toEqual([e1.id, 'keep-2'])
  })

  it('崩在中间的兜底：库里已有那一行（上一次建成却没划掉）时，drain 把它补划而不是再摆一遍确认屏', async () => {
    installCapacitor()
    const e1 = entryOf()
    const late = entryOf({ id: 'late-2', title: '另一篇的标题', text: '另一段的正文' })
    seedFile(e1, late)
    const tasks = [taskMatching(e1)]
    await drainShareOutbox(tasks)
    expect(pendingShares.value.map((p) => p.id), '已经建成的那条又被摆上确认屏 —— 用户第二次点确认就赌去重能不能兜住').toEqual(['late-2'])
    expect(readFileEntries().map((p) => p.id), '补划没做：盘上那条永远躺在等下一次再验一遍').toEqual(['late-2'])
    // 代理对夹具（任务书 §2 事实 2 的判据）：带 emoji 的那条按**码位**哈希判重 —— 漂成逐 code unit 时这里会再摆一遍。
    pendingShares.value = []
    seedFile(EMO)
    await drainShareOutbox([taskMatching(EMO)])
    expect(pendingShares.value, 'emoji 那篇被第二把哈希判成了"没建过" —— 每次进来都建一条新的').toHaveLength(0)
  })

  it('非原生时 settle 只清内存认领、一次文件操作都不敲（负向），桥在时同一条真写回（阳性）', async () => {
    pendingShares.value = [entryOf()]
    await settleShareOutboxEntry(pendingShares.value[0]?.id ?? '')
    expect(disk.calls, '浏览器里敲了文件操作 —— apk 之外没有那份文件，写谁？').toEqual([])
    expect(pendingShares.value).toHaveLength(0)
    installCapacitor()
    const e = entryOf({ id: 'native-1' })
    seedFile(e)
    await drainShareOutbox([])
    await settleShareOutboxEntry('native-1')
    expect(disk.calls.some((c) => c.name === 'deleteFile'), '阳性对照没成立：原生侧根本没动盘，上面"没敲"就是永远不敲').toBe(true)
  })
})

describe('同源钉子（文件名与调用面，跨语言契约的 JS 半边）', () => {
  it('share-outbox.ts 里不许重抄文件名字面量：只许从 core 引那枚（判据 7）', () => {
    const bare = stripComments(read('../src/lib/share-outbox.ts'))
    expect(bare.includes("'share-outbox.json'"), 'JS 侧自己重抄了一遍文件名 —— 与 core/Java 那份就成了两份契约').toBe(false)
    expect(bare.includes('SHARE_OUTBOX_FILE'), '阳性对照没成立：这一层根本没引 core 那枚常量').toBe(true)
    expect(bare.includes('share-outbox.json.tmp'), 'tmp 名不许重抄：它必须从 SHARE_OUTBOX_FILE 导出').toBe(false)
  })

  it('这座桥的调用面每一枚名字都在 @capacitor/filesystem 的 definitions 里真实存在，且行为用例真敲过那座桥', () => {
    const defs = read(path.resolve(HERE, '../../../node_modules/@capacitor/filesystem/dist/esm/definitions.d.ts'))
    for (const name of SHARE_OUTBOX_METHODS) {
      expect(new RegExp(`\\b${name}\\s*\\(`).test(defs), `方法名单里的 ${name} 在插件面里不存在（引用它红在中文上，但名单本身也漂移了）`).toBe(true)
    }
    // 阳性对照：名单不是纸面上的名字 —— 上面各组真的按它敲了那座桥（readFile/writeFile/rename/deleteFile 各至少一次）。
    for (const name of SHARE_OUTBOX_METHODS) {
      expect(history.has(name), `方法名单里的 ${name} 在整个文件的用例里一次都没被敲过 —— 名单与行为脱节`).toBe(true)
    }
  })
})

describe('复用那一屏：outbox 的头一条摆进 /share-target（同一个组件、同一份判据、同一条写路径）', () => {
  let box: VueWrapper | null = null

  /** IDB 的一跳要过宏任务，与 `share-target.test.ts` 的 `settle()` 同一口径。 */
  const drainSettle = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) {
      await flushPromises()
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
  }

  const mountShare = async (history: RouterHistory = createMemoryHistory()): Promise<{ router: ReturnType<typeof createAppRouter>; root: VueWrapper }> => {
    const router = createAppRouter(history)
    await router.push('/share-target')
    box = mount(AppShell, { global: { plugins: [router] } })
    await drainSettle()
    return { router, root: box }
  }

  const titleValue = (root: VueWrapper): string => {
    const found = root.find<HTMLInputElement>('[data-field="share-title"]')
    if (!found.exists()) throw new Error('标题格没渲染，这一屏的文本是：' + root.text())
    return found.element.value
  }
  const confirmButton = (root: VueWrapper): DOMWrapper<HTMLButtonElement> => {
    const found = root.find<HTMLButtonElement>('[data-action="confirm-share"]')
    if (!found.exists()) throw new Error('确认按钮没渲染：' + root.text())
    return found
  }
  const liveTasks = () => state.tasks.filter((t) => t.deleted_at === null)
  async function dirtyTaskIds(): Promise<string[]> {
    const a = await must(ensureAdapter('u1'), '当前适配器')
    return (await a.listDirty()).filter((d) => d.table === 'tasks').map((d) => d.row.id)
  }

  beforeEach(async () => {
    await loginAndBootstrap('u1')
    await ensureInboxList()
  })
  afterEach(() => {
    if (box !== null) box.unmount()
    box = null
  })

  it('drain 的一条摆进那一屏；确认后走 addTask：库里一行、那一行真进了待推队列、盘上那条被划掉', async () => {
    installCapacitor()
    const e = entryOf({ title: '从分享面板来的一条', text: '系统分享的正文', url: '' })
    seedFile(e)
    await drainShareOutbox(state.tasks)
    const { root } = await mountShare()
    expect(titleValue(root), '那一屏没把 outbox 头一条摆出来 —— "分享过来了却什么都没有"').toBe('从分享面板来的一条')
    await confirmButton(root).trigger('click')
    await drainSettle()
    const row = must(liveTasks().find((t) => t.title === '从分享面板来的一条'), '落库那一行')
    expect(row.note, '正文没进 note').toContain('系统分享的正文')
    expect(await dirtyTaskIds(), '写库没通知引擎：那一行永远上不了服务器（判据 1：只走 addTask）').toEqual([row.id])
    expect(readFileEntries(), '建成了盘上却还留着 —— 下一轮 drain 会把它再摆一遍').toHaveLength(0)
    expect(pendingShares.value).toHaveLength(0)
  }, 20_000)

  it('addTask 抛一次：那条原样留在盘上、也还摆着（建成功才划；先删后建就是丢数据 —— 变异①红在这一格）', async () => {
    installCapacitor()
    const e = entryOf({ title: '这一发会先失败', text: '正文', url: '' })
    seedFile(e)
    await drainShareOutbox(state.tasks)
    const { root } = await mountShare()
    try {
      // 让 addTask 抛一次的现场：把写入戳拨成 0 —— core 的 timeOf 判据当场拒收
      // （`client_updated_at` 是 LWW 比较值，0 在冲突里永远输），commit 在校验那一步就抛，一行都没落。
      // 不用撤身份/撤库：顶栏那一格也在读 requireUser，伪造身份会把无关的一屏一起带崩。
      setClock((): number => 0)
      await confirmButton(root).trigger('click')
      await drainSettle()
      const err = root.find('[data-test="share-error"]')
      expect(err.exists(), '失败了却连一句中文都不说，用户只能干看着').toBe(true)
      expect(readFileEntries().map((x) => x.id), '建没成都先把盘上那条划了 —— 那条分享从此无声消失').toEqual([e.id])
      expect(pendingShares.value).toHaveLength(1)
      expect(liveTasks(), '没建成却长出行了').toHaveLength(0)
    } finally {
      installClock()
    }
    // 阳性对照：同一格恢复之后真能建成 —— 上面"留着"不是因为永远建不成。
    await confirmButton(root).trigger('click')
    await drainSettle()
    expect(liveTasks()).toHaveLength(1)
    expect(readFileEntries(), '重试成功后该把那条划掉了').toHaveLength(0)
  }, 20_000)

  it('跨入口同账（提取那一步真正的验收）：带代理对的那篇先从 query 建成，再从 outbox 进来 —— 只有一条', async () => {
    installCapacitor()
    const router = createAppRouter(createMemoryHistory())
    await router.push({ path: '/share-target', query: { title: '📋 交周报', text: '带上😀这枚代理对的正文' } })
    box = mount(AppShell, { global: { plugins: [router] } })
    await drainSettle()
    await confirmButton(box).trigger('click')
    await drainSettle()
    expect(liveTasks()).toHaveLength(1)

    seedFile(EMO)
    await drainShareOutbox(state.tasks)
    expect(pendingShares.value, '两条入口各说各话：PWA 建成的那条在 outbox 侧又被摆了一遍（提取白做了）').toHaveLength(0)
    expect(readFileEntries(), '同账的 drain 要把已建成那条补划掉，不该永远躺在盘上').toHaveLength(0)
    expect(liveTasks()).toHaveLength(1)
  }, 20_000)

  it('反方向也同账：outbox 先建成，query 那一发进屏只说「已经建过了」、确认是死的', async () => {
    installCapacitor()
    seedFile(EMO)
    await drainShareOutbox(state.tasks)
    const first = await mountShare()
    await confirmButton(first.root).trigger('click')
    await drainSettle()
    expect(liveTasks()).toHaveLength(1)
    await first.router.push({ path: '/share-target', query: { title: '📋 交周报', text: '带上😀这枚代理对的正文' } })
    await drainSettle()
    expect(first.root.find('[data-test="share-duplicate"]').exists(), 'query 那一发没认出 outbox 建成那条 —— 两份判据又各活各的了').toBe(true)
    expect(confirmButton(first.root).element.disabled, '都建过了确认还活着，点下去就是赌去重').toBe(true)
    await confirmButton(first.root).trigger('click')
    await drainSettle()
    expect(liveTasks()).toHaveLength(1)
  }, 20_000)

  it('同一篇在分享面板被分享了两次（盘上两条不同 id）：确认第一条后第二条被自动补划，只建一条（判据 2）', async () => {
    installCapacitor()
    const a = entryOf({ id: 'dup-1', title: '分享过两次的东西', text: '同一篇正文', url: '' })
    const b = entryOf({ id: 'dup-2', title: '分享过两次的东西', text: '同一篇正文', url: '' })
    seedFile(a, b)
    await drainShareOutbox(state.tasks)
    expect(pendingShares.value).toHaveLength(2)
    const { root } = await mountShare()
    await confirmButton(root).trigger('click')
    await drainSettle()
    expect(liveTasks(), '第二条被当成新内容又建了一遍 —— 幂等键没接住').toHaveLength(1)
    expect(pendingShares.value, '第二条没被补划 —— 确认屏永远排着一条点不动的旧账').toHaveLength(0)
    expect(readFileEntries()).toHaveLength(0)
  }, 20_000)
})
