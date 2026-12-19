import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WIDGET_SNAPSHOT_FILE, WIDGET_TODAY_LIMIT, buildWidgetSnapshot, type WidgetSnapshot } from '@tupor/core'
import { addList, addTask, reload, reminderInput } from '../src/stores/data.js'
import {
  DIRECTORY_DATA, ENCODING_UTF8, FILESYSTEM_METHODS, FILESYSTEM_PLUGIN, WIDGET_SNAPSHOT_TMP_FILE,
  removeWidgetSnapshot, writeWidgetSnapshot,
} from '../src/lib/widget-snapshot.js'
import { clockNow, loginAndBootstrap, must, tickClock } from './helpers/identity.js'

/**
 * Task 26b —— 小组件快照的**写出侧**（`apps/web/src/lib/widget-snapshot.ts`，计划 R-P3-1 / R-P3-Y-4）。
 *
 * 这一文件钉的是"那一份文件本身"的四件事，每一件都说得出用户看见什么：
 * ① **形状只许来自 `buildWidgetSnapshot()`**（任务书 §2.1）。这里比对的是 `JSON.parse(写出去的那串字节)`
 *   与 core 投影的**逐字段全等**，不是"字段有没有少"：写出侧自己拼一遍 `today`（少一枚 `truncated`、
 *   或多一列 `note`）时，26c 的小组件要么画不出"还有 N 条"、要么读到 spec §3 没承诺的列。
 * ② **先 tmp 再 rename**（§2.4）。小组件是**另一个进程**，它随时可能读那个文件；直接写终路径就是让它
 *   读到半份 JSON，症状是"应用明明同步得好好的，小组件却说'打开 Tupor 同步一次'"。所以判据是**调用序列**
 *   （`writeFile(tmp)` 在前、`rename` 在后）而不是调用次数 —— 把两步并成一步直接写终路径，这条必红。
 * ③ **时钟只有一个源**（§2.5 / R33-8）：`written_at` 必须是 `reminderInput().now` 那一个数。
 *   这一层自己 `Date.now()` 的话，快照上的"什么时候写的"与界面里"今天"是两把钟，排查时对不上。
 * ④ **非原生一次文件操作都不发生**（§2.3，门只设这一道）。这一格是负向断言，所以每一格都自带阳性对照
 *   （同一次调用把桥装上之后确实写了），否则"门写成永远早退"也能骗绿。
 *
 * 那座桥的取法与 `lib/alarms.ts` 同一个口径：**显式桩 + 方法名去插件自己的 `definitions.d.ts` 里对账**
 * （缺陷 D 那一族）。`node:fs` 只在本文件的结构守卫里用，测试跑在 Node 进程里（eslint ⑥ 放行）。
 */

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = path.resolve(WEB_ROOT, '..', '..')
const read = (rel: string): string => readFileSync(path.join(WEB_ROOT, rel), 'utf8')
/** 注释里写着"不许用 `Directory.External*`"是给人看的说明，不是调用点：先剥注释再扫（alarms.test.ts 同一手）。 */
const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

const DAY = 86_400_000

interface WriteCall { path: string; data: string; directory: string; encoding: string }
interface RenameCall { from: string; to: string; directory: string; toDirectory: string }
interface DeleteCall { path: string; directory: string }

interface Stub {
  plugin: Record<string, unknown>
  calls: string[]
  writes: WriteCall[]
  renames: RenameCall[]
  deletes: DeleteCall[]
  /** 让下一发那个名字当场失败（失败面那两格用）。 */
  failNext: Partial<Record<'writeFile' | 'rename' | 'deleteFile', boolean>>
}

const makeStub = (): Stub => {
  const stub: Stub = { plugin: {}, calls: [], writes: [], renames: [], deletes: [], failNext: {} }
  stub.plugin['writeFile'] = async (o: WriteCall): Promise<{ uri: string }> => {
    stub.calls.push('writeFile')
    if (stub.failNext.writeFile) { stub.failNext.writeFile = false; throw new Error('桩这次不让它落盘') }
    stub.writes.push({ path: o.path, data: o.data, directory: o.directory, encoding: o.encoding })
    return { uri: `file:///${o.path}` }
  }
  stub.plugin['rename'] = async (o: RenameCall): Promise<void> => {
    stub.calls.push('rename')
    if (stub.failNext.rename) { stub.failNext.rename = false; throw new Error('桩这次不让它改名') }
    stub.renames.push({ from: o.from, to: o.to, directory: o.directory, toDirectory: o.toDirectory })
  }
  stub.plugin['deleteFile'] = async (o: DeleteCall): Promise<void> => {
    stub.calls.push('deleteFile')
    if (stub.failNext.deleteFile) { stub.failNext.deleteFile = false; throw new Error('桩这次不让它删') }
    stub.deletes.push({ path: o.path, directory: o.directory })
  }
  return stub
}

const globalScope = (): Record<string, unknown> => globalThis as unknown as Record<string, unknown>
const installCapacitor = (plugin: Record<string, unknown>): void => {
  globalScope()['Capacitor'] = { Plugins: { [FILESYSTEM_PLUGIN]: plugin } }
}
const uninstallCapacitor = (): void => {
  delete globalScope()['Capacitor']
}

let stub: Stub = makeStub()
let LIST = ''

beforeEach(async () => {
  await loginAndBootstrap('u1')
  stub = makeStub()
  installCapacitor(stub.plugin)
  LIST = (await addList('快照写出')).id
})

afterEach(() => uninstallCapacitor())

/** 今日那一屏种 N 条（`due_at` 落在注入时钟的今天，`todayTasks` 才认它们）。 */
const seedToday = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i += 1) await addTask({ list_id: LIST, title: `今日事项 ${String(i)}`, due_at: clockNow() })
}

/** 从桩收到的那一串字节里读出快照（写出侧只许经过这一条路）。 */
const snapshotFromStub = (): WidgetSnapshot => {
  const last = must(stub.writes.at(-1), '写出侧一次 writeFile 都没敲')
  return JSON.parse(last.data) as WidgetSnapshot
}

describe('写出侧：那份文件本身（形状 / 顺序 / 时钟 / 门）', () => {
  it('非原生时一次文件操作都不发生；把桥装上同一脚就真写出（负向断言自带阳性对照）', async () => {
    await seedToday(2)
    uninstallCapacitor()
    const off = await writeWidgetSnapshot(reminderInput())
    expect(off.ran, '浏览器里报了"写过了"').toBe(false)
    expect(stub.calls, `非原生却敲了那座桥：${stub.calls.join(', ')}`).toEqual([])

    installCapacitor(stub.plugin)
    const on = await writeWidgetSnapshot(reminderInput())
    expect(on.ran, '原生那一支也没写（上面那两句就成了空转）').toBe(true)
    expect(stub.calls, '原生那一支的序列不是"先 tmp 再 rename"').toEqual(['writeFile', 'rename'])
  })

  it('盘上那一份逐字段等于 buildWidgetSnapshot 的交出：写出侧不许自己拼 today / reminders', async () => {
    await seedToday(3)
    await writeWidgetSnapshot(reminderInput())
    const v = reminderInput()
    expect(snapshotFromStub(), '写出去的那份与 core 的投影不是同一份（写出侧自己拼了一遍形状）')
      .toEqual(buildWidgetSnapshot(v, { writtenAt: v.now }))
    // 夹具自证：比对的两边都不是空快照，否则"两个空对象全等"能让这一格永远绿。
    expect(snapshotFromStub().today, '夹具没种出今日那几条，上面那句全等就是空转').toHaveLength(3)
  })

  it('今日条数超过 core 那枚上界时，文件里带的是 truncated 而不是少掉的行凭空不见', async () => {
    await seedToday(WIDGET_TODAY_LIMIT + 3)
    await writeWidgetSnapshot(reminderInput())
    const snap = snapshotFromStub()
    expect(snap.truncated, '今日那一屏被截过却报了 truncated: false（用户只能认定那几条消失了）').toBe(true)
    expect(snap.today, '写出侧或投影自己改了上界').toHaveLength(WIDGET_TODAY_LIMIT)
  })

  it('先写 tmp 再 rename 到终名，且没有任何一步直接写终路径（小组件是另一个进程，半份 JSON 就是那句"打开 Tupor 同步一次"）', async () => {
    await seedToday(1)
    await writeWidgetSnapshot(reminderInput())
    expect(stub.calls.join(' → '), '两步的顺序或次数不对：并成一步直接写终路径就是这一格要抓的').toEqual('writeFile → rename')
    expect(must(stub.writes[0], '一次 writeFile 都没有').path, '第一步写的就是终路径（rename 前那份文件会被读到半截）')
      .toBe(WIDGET_SNAPSHOT_TMP_FILE)
    const renamed = must(stub.renames[0], '一次 rename 都没有')
    expect(renamed.from, 'rename 的源不是那份 tmp').toBe(WIDGET_SNAPSHOT_TMP_FILE)
    expect(renamed.to, 'rename 的目标不是小组件要读的那枚名字').toBe(WIDGET_SNAPSHOT_FILE)
    expect(stub.writes.every((w) => w.path !== WIDGET_SNAPSHOT_FILE), '有一步直接写了终路径').toBe(true)
    // 落点必须与 26c 的 Java 侧同源：`Directory.Data` 在 Android 实测落 `context.getFilesDir()`（R-P3-Y-4）。
    expect(must(stub.writes[0], '没有 writeFile').directory, '落盘目录不是 DATA（那是 getFilesDir 那一档）').toBe('DATA')
    expect(renamed.toDirectory, 'rename 的目标目录不是 DATA（Java 侧读的就是 filesDir 那一个）').toBe('DATA')
    // 源的目录参数名是 `directory`（插件的 `getDoubleIONFILEUri` 只读这一个，`fromDirectory` 无人读 ——
    // 26c 真机第一跑红在「rename 说 tmp 不存在」抓到的就是这个参数名，别把它改回去）。
    expect(renamed.directory, 'rename 的源目录不是 DATA（源解析落回插件缺省就找不到那份 tmp）').toBe('DATA')
  })

  it('written_at 是视图那一刻的钟（reminderInput().now），不是这一层自己取的墙上时间', async () => {
    await seedToday(1)
    const v = reminderInput()
    expect(v.now, '夹具不成立：视图的 now 不等于注入的那把钟').toBe(clockNow())
    await writeWidgetSnapshot(v)
    const first = snapshotFromStub().written_at
    expect(first, 'written_at 不是 v.now 那一个数').toBe(clockNow())
    // 注入的钟在 2030 而本机墙钟在 2026：这一句证明上面那句比对的不是巧合（写出层一旦 Date.now() 就落回 2026）。
    expect(first > Date.now(), 'written_at 落在墙上时间的量级上：这一层自己取了钟').toBe(true)

    // 走针 + 重读之后视图的 now 变了，written_at 必须跟着它走（而不是跟着这一层的某个常量走）。
    tickClock(DAY)
    await reload()
    const moved = reminderInput()
    expect(moved.now, '夹具不成立：重读之后视图的 now 没跟着注入的那把钟走').toBe(clockNow())
    await writeWidgetSnapshot(moved)
    expect(snapshotFromStub().written_at, '走针之后 written_at 没跟着视图的 now 走').toBe(clockNow())
  })

  it('tmp 那一发没写成就绝不动 rename：半成品不许被搬成那份文件', async () => {
    await seedToday(1)
    stub.failNext.writeFile = true
    await expect(writeWidgetSnapshot(reminderInput())).rejects.toThrow(/桩这次不让它落盘/)
    expect(stub.calls, 'writeFile 失败了还去 rename —— 搬过去的是一份旧 tmp').toEqual(['writeFile'])
    expect(stub.renames, '上一步没成却仍然改了名').toHaveLength(0)
  })

  it('桥上少一枚方法就当场抛中文点名插件与方法，而不是 undefined is not a function', async () => {
    await seedToday(1)
    delete stub.plugin['rename']
    await expect(writeWidgetSnapshot(reminderInput())).rejects.toThrow(new RegExp(`${FILESYSTEM_PLUGIN}.*rename`))
  })

  it('removeWidgetSnapshot 删的就是那枚常量指着的路径；浏览器里一次都不删（阳性对照在同一条里）', async () => {
    await removeWidgetSnapshot()
    expect(stub.calls, '删除那一步的调用面不对').toEqual(['deleteFile'])
    expect(must(stub.deletes[0], '一次 deleteFile 都没敲').path, '删的不是小组件读的那枚文件名').toBe(WIDGET_SNAPSHOT_FILE)
    expect(must(stub.deletes[0], '没有 deleteFile').directory, '删的目录不是 DATA（与写的那一侧不同源）').toBe('DATA')

    stub.calls.length = 0
    uninstallCapacitor()
    expect(await removeWidgetSnapshot(), '浏览器里报了"删过了"').toBe(false)
    expect(stub.calls, '非原生仍然敲了那座桥').toEqual([])
  })

  it('方法名单与那两枚线上值都照插件自己的声明钉住；External*、getExternalFilesDir、Date.now( 一个字都不许出现（源码级）', () => {
    const dts = readFileSync(
      path.join(REPO_ROOT, 'node_modules', '@capacitor', 'filesystem', 'dist', 'esm', 'definitions.d.ts'),
      'utf8',
    )
    const declared = new Set([...dts.matchAll(/^\s{4}(?:readonly\s)?([A-Za-z][\w$]*)\s*\(/gm)].map((m) => String(m[1])))
    expect(declared.size, 'definitions.d.ts 读不出方法面（插件换版本了？这一格先红在夹具上）').toBeGreaterThan(10)

    const src = stripComments(read('src/lib/widget-snapshot.ts'))
    const used = [...src.matchAll(/fsCall\(\s*'([A-Za-z][\w$]*)'/g)].map((m) => String(m[1]))
    expect(used.length, 'widget-snapshot.ts 里一处插件调用都没扫到 —— 扫描器空转，这条判据就是假的').toBeGreaterThan(0)
    const ghosts = used.filter((name) => !declared.has(name))
    expect(ghosts, `这几枚方法在这个插件上根本不存在：${ghosts.join(', ')}`).toEqual([])
    for (const name of FILESYSTEM_METHODS) {
      expect([...declared], `显式名单里的 ${name} 在插件声明里找不到`).toContain(name)
    }

    // `Directory.Data` 与 `Encoding.UTF8` 是插件的枚举，我们这一侧只留它的**线上值**（不 import 那个包，
    // 见报告"任务书订正"），所以这两个数必须与插件的 d.ts 逐字对上，否则改的是同一份契约的两边。
    expect(dts, '插件的 Directory 里已经没有 Data = "DATA" 这一枚了（换版本要先改这里）').toMatch(/Data\s*=\s*"DATA"/)
    expect(dts, '插件的 Encoding 里已经没有 UTF8 = "utf8" 这一枚了').toMatch(/UTF8\s*=\s*"utf8"/)
    expect(DIRECTORY_DATA).toBe('DATA')
    expect(ENCODING_UTF8).toBe('utf8')

    // R-P3-Y-4：那是另一条路径，模拟器看着能用，真机的权限面不同，而小组件进程读不读得到属于"到用户设备上才炸"。
    for (const ghost of ['External', 'getExternalFilesDir', 'Date.now(', 'Directory.']) {
      expect(src.includes(ghost), `源码里出现了 ${ghost}`).toBe(false)
    }
    // 阳性对照：扫的确实是那份源码（不是空串），且文件名常量是从 core 取的而不是在这儿再拼一次字面量。
    expect(src.length, '读到的源码是空的，上面那几句"不许出现"全是空转').toBeGreaterThan(500)
    expect(src).toContain('WIDGET_SNAPSHOT_FILE')
  })
})
