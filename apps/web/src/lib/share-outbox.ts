/**
 * 系统分享 outbox 的 **JS 读取侧**（Task 27 / spec §8.3；写出侧是原生 `ShareActivity`，只追加）。
 *
 * 形状一句话：原生把 `SEND` 的原文追加写进那份文件，这一层 drain 它、交给 `/share-target`
 * **那一屏**（同一个组件、同一份去重函数，`share-dedup.js` 是唯一签名出口），
 * 经 `addTask` 唯一写路径落成任务，**建成功才从盘上划**（判据 3 —— 先删后建就是丢数据）。
 *
 * §4 第二件（并发形状）的**选择：整份读 → 建 → 按 id 过滤整份写回，写回前重读**。
 * 为什么不是"逐条认领"（rename 到 claimed 文件）：claimed 那份最终仍要合并回终名，
 * 合并本身就是一次 read-modify-write —— 丢更新的窗口一点没关小，跨语言契约反倒从
 * "一枚文件名"涨成"文件名 + claimed 名 + 合并序"三枚（各写一份就是各漂一次）。
 * 现在的账本：Java 侧读整份→追加尾部→tmp+rename（已有条目一字不动）；JS 侧写回前**重读盘上那份**、
 * 按 id 只划掉点名要划的、**不认识的一律保留** —— drain 之后原生才追加的那条活下来（用例钉）。
 * 剩下的理论窗口只有"重读与 rename 之间毫秒级"那一小截，而两侧都由人的动作节拍触发
 * （一次系统分享 / 一次确认点击），同时落在窗口里的现场归批5 设备对账点名。
 * **崩在中间**的现场由 drain 兜底：库里已有那一行（上一次建成却没划掉）时，drain 把它
 * **补划**而不是再摆一遍确认屏（幂等键同源那把哈希；判据 2 的"连 drain 两次只建一条"就住在这）。
 *
 * 五条口径，每条点得出受害者：
 * ① 门只有 `isNativePlatform()` 这一道（与 `widget-snapshot.ts` 纪律④同族）：浏览器里
 *   一次文件操作都不发生、drain 交出空清单 —— 否则 jsdom 与 e2e 会被凭空摆出确认屏。
 * ② 只读不改盘：drain 本身不划任何东西（划除只发生在"建成"与"确认重复"两个点后）。
 *   先删后建的受害者：`addTask` 抛一次，那条分享就无声没了。
 * ③ 文件不存在/坏 JSON：交出空清单 + 一句中文，**不猜半截内容**（判据 6 —— 猜出来的清单
 *   会把"上一次的内容"重复建一遍），也不抛未处理拒绝。
 * ④ 条目形状过 `isShareOutboxEntry`：半截/串型的条目整条拒收（宁可当没看见，不建缺德任务）。
 * ⑤ 那座桥走 `Capacitor.Plugins` 显式方法名单（与 `alarms.ts` / `widget-snapshot.ts` 同口径）：
 *   `SHARE_OUTBOX_METHODS` 每一枚都在插件 `definitions.d.ts` 里真存在（用例对账）；
 *   目录/编码的线上值取自 `widget-snapshot.js` 那两枚常量（不重抄），文件名取自 core（判据 7）。
 */
import { ref } from 'vue'
import { SHARE_OUTBOX_FILE, isShareOutboxEntry, type ShareOutboxEntry, type Task } from '@tupor/core'
import { finalNoteOf, finalTitleOf, hasShareContentOf, isShareDuplicated } from './share-dedup.js'
import { DIRECTORY_DATA, ENCODING_UTF8, FILESYSTEM_PLUGIN } from './widget-snapshot.js'
import { isNativePlatform } from './secure-store.js'

/**
 * 这座桥在**本层**的调用面（显式名单，与 `FILESYSTEM_METHODS` 同一纪律）：名单之外不许有人再往
 * `fsCall()` 里塞名字；`share-outbox.test.ts` 拿插件的 `definitions.d.ts` 逐名对账。
 */
export const SHARE_OUTBOX_METHODS = ['readFile', 'writeFile', 'rename', 'deleteFile'] as const
export type ShareOutboxMethod = (typeof SHARE_OUTBOX_METHODS)[number]

/** tmp 名从终名导出（与 Java 侧 `OUTBOX_FILE + ".tmp"` 同一约定；重抄一份就是漂移点）。 */
export const SHARE_OUTBOX_TMP_FILE = `${SHARE_OUTBOX_FILE}.tmp`

/**
 * 当前等着被那一屏确认的条目（内存认领表）。`/share-target` 在 query 没带内容时摆的就是它的头一条；
 * 装配层 watch 它把用户带去那一屏（分享过来却没有屏 = "界面上什么都不发生"）。
 */
export const pendingShares = ref<ShareOutboxEntry[]>([])

type PluginTable = Record<string, unknown>
type FsOptions = Record<string, string>

const globalScope = (): Record<string, unknown> => globalThis as unknown as Record<string, unknown>

function filesystemBridge(): PluginTable | null {
  const cap = globalScope()['Capacitor'] as { Plugins?: Record<string, unknown> } | undefined
  const raw = cap?.Plugins?.[FILESYSTEM_PLUGIN] as PluginTable | undefined
  return raw ?? null
}

async function fsCall(name: ShareOutboxMethod, options: FsOptions): Promise<unknown> {
  const bridge = filesystemBridge()
  const fn = bridge?.[name]
  if (typeof fn !== 'function') {
    throw new Error(`${FILESYSTEM_PLUGIN} 插件里没有 ${name} 这一枚方法（这台设备上的桥不是 @capacitor/filesystem 那一份，或版本不对）`)
  }
  return (fn as (a: FsOptions) => Promise<unknown>).call(bridge, options)
}

/** 读盘上那份 → 条目清单；文件不存在回 null（调用方决定留哪句中文），坏 JSON/非数组抛给上层解析处。 */
async function readOutboxRaw(): Promise<string | null> {
  try {
    const res = await fsCall('readFile', { path: SHARE_OUTBOX_FILE, directory: DIRECTORY_DATA, encoding: ENCODING_UTF8 })
    const data = (res as Record<string, unknown>)['data']
    return typeof data === 'string' ? data : String(JSON.stringify(data ?? ''))
  } catch (e: unknown) {
    // 读不出来的两种活法（文件不存在 / 桥报错）都按"这台设备还没收到过分享"处理 —— 交空清单，不抛。
    // 桥都不在（不是 @capacitor/filesystem 那一份）是**故障**不是"没收到"：抛给调用方，
    // 由链尾/兜底那两句中文点名（静默交空就是把"永远读不到"伪装成"还没有人分享"）。
    if (e instanceof Error && e.message.includes(FILESYSTEM_PLUGIN)) throw e
    console.warn('盘上那份分享清单没读到（这台设备可能还没收到过系统分享），这一次 drain 交出空清单：', e)
    return null
  }
}

/** 把一串 JSON 折成合法条目；坏形状整份作废（交空清单 + 一句中文），绝不猜半截。 */
function parseEntries(raw: string): ShareOutboxEntry[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e: unknown) {
    console.error('盘上那份分享清单读不成合法 JSON（内容被谁写坏过），这一次 drain 交出空清单，绝不按半截内容建任务：', e)
    return []
  }
  if (!Array.isArray(parsed)) {
    console.error('盘上那份分享清单不是一个数组（契约外的文件），这一次 drain 交出空清单：', typeof parsed)
    return []
  }
  return parsed.filter(isShareOutboxEntry)
}

/**
 * 盘上动作**按队列串行**：同一轮里 watcher 与 confirmShare 可能对同一条各敲一次 settle，
 * 两次"读→改→写"交叠时，后落的旧快照会把前一次刚删掉的条目**复活**（用例现场：dup-2 被 rename 回来）。
 * 串行之后每一次写回的"读"都站在上一次写回之后 —— 与 Java 侧的追加对撞仍剩毫秒级窗口（§4 的诚实账）。
 */
let diskQueue: Promise<unknown> = Promise.resolve()

function serialize<T>(job: () => Promise<T>): Promise<T> {
  const run = diskQueue.then(job, job)
  diskQueue = run.then((): undefined => undefined, (): undefined => undefined)
  return run
}

/** 整份读 → 按 id 划除 → tmp+rename 原子写回；剩空清单就删文件。不认识的一条（原生新追加的）原样保留。 */
function removeFromOutbox(ids: readonly string[]): Promise<void> {
  if (!isNativePlatform()) return Promise.resolve()
  return serialize((): Promise<void> => removeFromOutboxNow(ids))
}

/** 真身（只在队列里跑）：整份读 → 按 id 划除 → tmp+rename 原子写回；剩空清单就删文件。 */
async function removeFromOutboxNow(ids: readonly string[]): Promise<void> {
  const raw = await readOutboxRaw()
  if (raw === null) return
  const current = parseEntries(raw)
  const remaining = current.filter((e) => !ids.includes(e.id))
  if (remaining.length === current.length) return
  if (remaining.length === 0) {
    try {
      await fsCall('deleteFile', { path: SHARE_OUTBOX_FILE, directory: DIRECTORY_DATA })
    } catch (e: unknown) {
      // 文件本来就不在（另一侧刚建过零条目）：留痕不抛 —— 与 `removeWidgetSnapshot` 同一口径。
      console.warn('那份分享清单已经不在盘上了，删除这一步空跑（不挡划除）：', e)
    }
    return
  }
  const json = JSON.stringify(remaining)
  await fsCall('writeFile', { path: SHARE_OUTBOX_TMP_FILE, data: json, directory: DIRECTORY_DATA, encoding: ENCODING_UTF8 })
  await fsCall('rename', { from: SHARE_OUTBOX_TMP_FILE, to: SHARE_OUTBOX_FILE, directory: DIRECTORY_DATA, toDirectory: DIRECTORY_DATA })
}

/**
 * 读盘上那份并**认领**：已建成的补划（崩在中间的兜底）、已摆着的不重摆、坏形状拒收。
 * 返回盘上此刻的合法条目清单（含被补划的，供调用方数账）；浏览器里交出空清单、零文件操作。
 */
export async function drainShareOutbox(tasks: readonly Task[]): Promise<ShareOutboxEntry[]> {
  if (!isNativePlatform()) return []
  const raw = await readOutboxRaw()
  if (raw === null) return []
  const entries = parseEntries(raw)
  const settledIds: string[] = []
  const fresh: ShareOutboxEntry[] = []
  for (const e of entries) {
    if (pendingShares.value.some((p) => p.id === e.id)) continue
    const cur = { title: e.title, text: e.text, url: e.url }
    if (!hasShareContentOf(cur)) continue
    if (isShareDuplicated(finalTitleOf(cur), finalNoteOf(cur), tasks)) {
      // 库里已有那一行 = 上一次建成了却没来得及划掉（或同一篇又分享了一次）：补划，不再摆确认屏。
      settledIds.push(e.id)
      continue
    }
    fresh.push(e)
  }
  if (settledIds.length > 0) await removeFromOutbox(settledIds)
  if (fresh.length > 0) pendingShares.value = [...pendingShares.value, ...fresh]
  return entries
}

/**
 * 建成之后划掉那一条（`/share-target` 在 `addTask` 成功之后敲这一句；**建之前一句都不许敲**）。
 * 内存认领先减（界面立刻摆下一条），盘上划除失败**抛给调用方** —— 由那一屏留中文、
 * 下一轮 drain 靠同源幂等键补划（不会重复建），静默吞掉才是把隐患埋进盘里。
 */
export async function settleShareOutboxEntry(id: string): Promise<void> {
  pendingShares.value = pendingShares.value.filter((p) => p.id !== id)
  await removeFromOutbox([id])
}
