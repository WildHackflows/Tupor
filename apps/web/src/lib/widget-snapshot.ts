/**
 * 小组件快照的**写出侧**（P3 批4 / Task 26b，spec §3 R-P3-1、计划 R-P3-Y-1/Y-2/Y-4）。
 *
 * core 那一头（`packages/core/src/widget.ts`）已经把形状算好了；这一层的职责只有"把它落到盘上"，
 * 五条纪律，每一条都说得出用户看见什么：
 *
 * ① **形状只许来自 `buildWidgetSnapshot()`**。这一层不许自己拼 `today` / `reminders` 里任何一个字段：
 *   那份文件是**跨语言契约**（26c 的 Java 侧按 spec §3 那段字面量读），拼第二份就是第二个口径，
 *   受害者是"少一列就画不出那一行、多一列就是 spec 没承诺过的字段被小组件进程读走了"。
 *   文件名也取自 core 的 `WIDGET_SNAPSHOT_FILE`（同一枚跨语言契约）。
 * ② **先写 tmp 再 rename**。小组件是**另一个进程**，它可能在任何一瞬读那个文件；直接 `writeFile(终路径)`
 *   就会让它读到**半份 JSON**，症状是"应用明明同步得好好的，小组件却说'打开 Tupor 同步一次'"。
 *   `rename` 在同一目录内是原子替换，读到的要么是旧的完整一份、要么是新的完整一份，没有中间态。
 * ③ **时钟只有一个源**（R33-8）：`written_at` 取 `reminderInput().now`，也就是视图自己那一刻的钟。
 *   这一层再 `Date.now()` 就成了第二把钟 —— 排查时"文件里写的时刻"与"界面算的那天"对不上。
 * ④ **门只设这一道**（`isNativePlatform()` 早退）。装配层与轮末那条链上都不许再补第二道：
 *   补一道就多一处"这一脚到底该不该跑"的真相，而浏览器里一次文件操作都不发生这件事由用例钉着。
 * ⑤ **那座桥走 `Capacitor.Plugins`，不 import 那个包**。与 `lib/alarms.ts`、`lib/secure-store.ts`、
 *   `lib/native-login.ts` 同一口径（本仓 `apps/web/src/**` 里没有一处 `@capacitor/*` 的 import，
 *   而 `@capacitor/filesystem` 是 `apps/android` 的依赖、不是 `apps/web` 的）。桥上的方法名是显式名单，
 *   名单之外取不到就当场抛中文，而不是 `undefined is not a function`、也不是静默什么也不做
 *   （`widget-snapshot.test.ts` 拿插件自己的 `definitions.d.ts` 逐名对账）。
 *   `Directory.Data` 与 `Encoding.UTF8` 同理留**线上值**（`"DATA"` / `"utf8"`，同一格用例对账）——
 *   R-P3-Y-4 要的是"JS 写的那条路径与 Java 读的那条同源"，那件事由目录值决定，不由枚举从哪儿 import 决定。
 *
 * 失败口径：任何一步没成就抛给调用方，由轮末那条链的 `.catch` 留一句中文（不成为未处理拒绝、
 * 不把整条同步弄停摆）；下一轮还会再试，判据幂等（整份重写同一个文件）。
 */
import { WIDGET_SNAPSHOT_FILE, buildWidgetSnapshot, type ReminderViewInput } from '@tupor/core'
import { isNativePlatform } from './secure-store.js'

/** Java/JS 两边各写一次、改一边不改另一边就是"小组件永远读不到那份文件"，所以它跟着那枚文件名一起住在 core。 */
export const FILESYSTEM_PLUGIN = 'Filesystem'

/**
 * 这座桥的**调用面**（与 `alarms.ts` 的 `PLUGIN_METHODS` 同一纪律）：名单之外不许有人再往 `fsCall()` 里塞名字。
 * `widget-snapshot.test.ts` 拿 `@capacitor/filesystem` 的 `definitions.d.ts` 逐名比对这一份。
 */
export const FILESYSTEM_METHODS = ['writeFile', 'rename', 'deleteFile'] as const
export type FilesystemMethod = (typeof FILESYSTEM_METHODS)[number]

/**
 * `Directory.Data` 的**线上值**（插件的 `definitions.d.ts` 里 `Data = "DATA"`）。
 * 在 Android 上它实测落 `context.getFilesDir()`（`LegacyFilesystemImplementation.kt:54`，R-P3-Y-4），
 * 那正是 26c 的 Java 侧读的那一个目录。**不许**换成 `Directory.External*`：那是另一条路径，
 * 模拟器上看着能用，真机的权限面不同，而"小组件进程读不读得到"属于到用户设备上才炸那一类。
 */
export const DIRECTORY_DATA = 'DATA'

/** `Encoding.UTF8` 的线上值：不写这一枚的话插件按 base64 解释那一串 JSON，落盘就是一堆乱码。 */
export const ENCODING_UTF8 = 'utf8'

/**
 * 那份文件的中间名（纪律 ②）。**不是**跨语言契约的一部分：26c 的 Java 侧只读 `WIDGET_SNAPSHOT_FILE`，
 * 这一枚永远只出现在"先写后 rename"那两步里，所以它住在写出侧而不是 core。
 */
export const WIDGET_SNAPSHOT_TMP_FILE = `${WIDGET_SNAPSHOT_FILE}.tmp`

/** 写一次的结论（`ran: false` 只有一种原因：这台设备不是应用内）。 */
export interface WidgetSnapshotWriteResult {
  ran: boolean
  /** 落下去那串 JSON 的字符数：排查 Binder 大小时唯一的本机读数。 */
  bytes?: number
  reason?: string
}

type PluginTable = Record<string, unknown>
type FsOptions = Record<string, string>

const globalScope = (): Record<string, unknown> => globalThis as unknown as Record<string, unknown>

/** 原生模式下从桥上取那一枚代理；**这里不设原生门**（门在两个出口那一句 `isNativePlatform()`）。 */
function filesystemBridge(): PluginTable | null {
  const cap = globalScope()['Capacitor'] as { Plugins?: Record<string, unknown> } | undefined
  const raw = cap?.Plugins?.[FILESYSTEM_PLUGIN] as PluginTable | undefined
  return raw ?? null
}

/**
 * 每一次调用都从这里过：桥上查不到那个名字就当场中文拒绝（与 `alarms.ts` 的 `pluginCall` 同一条纪律）。
 * 方法名用**字符串字面量**传，于是"引用了一枚不存在的方法"红在这一句中文上，而不是一个没人读得懂的 TypeError。
 */
async function fsCall(name: FilesystemMethod, options: FsOptions): Promise<unknown> {
  const bridge = filesystemBridge()
  const fn = bridge?.[name]
  if (typeof fn !== 'function') {
    throw new Error(`${FILESYSTEM_PLUGIN} 插件里没有 ${name} 这一枚方法（这台设备上的桥不是 @capacitor/filesystem 那一份，或版本不对）`)
  }
  return (fn as (a: FsOptions) => Promise<unknown>).call(bridge, options)
}

/**
 * 把当前视图落到小组件读的那份文件上：先写 `${终名}.tmp`，成功后 rename 过去（纪律 ②）。
 *
 * 两步之间**不许有第二写**，也**不许在 tmp 没写成的时候去 rename** —— 那样搬过去的是一份旧 tmp
 * （里面是上一轮的那个今天），而调用方还以为这一轮写过了。
 */
export async function writeWidgetSnapshot(v: ReminderViewInput): Promise<WidgetSnapshotWriteResult> {
  if (!isNativePlatform()) return { ran: false, reason: '这一台设备不是应用内，没有小组件要读那份文件' }
  const json = JSON.stringify(buildWidgetSnapshot(v, { writtenAt: v.now }))
  await fsCall('writeFile', { path: WIDGET_SNAPSHOT_TMP_FILE, data: json, directory: DIRECTORY_DATA, encoding: ENCODING_UTF8 })
  // 源的目录参数**叫 `directory`**（`FilesystemMethodOptions.kt:17`：`INPUT_FROM_DIRECTORY = "directory"`，
  // 线上形状 `RenameOptions = CopyOptions = { from, to, directory?, toDirectory? }`）。
  // 26b 按插件的 TS 类型注释写了 `fromDirectory` —— jsdom 的显式桩不核对参数名（它只认桩自己的形状），
  // 真机第一跑就红在「rename 说 tmp 不存在」：那个名字没人读，源目录落回插件缺省，
  // 而 tmp 是写进 DATA 的。两枚目录都显式传，R-P3-Y-4 的同源性仍然由用例逐值钉住。
  await fsCall('rename', {
    from: WIDGET_SNAPSHOT_TMP_FILE, to: WIDGET_SNAPSHOT_FILE, directory: DIRECTORY_DATA, toDirectory: DIRECTORY_DATA,
  })
  return { ran: true, bytes: json.length }
}

/**
 * 删掉那份文件（登出与注销收尾用，R-P3-Y-3）。
 *
 * `stillOurs()` 只保证"登出之后不再写"，**不删已经写出去的那份** ⇒ A 登出、B 登录之后小组件继续显示
 * A 今天的任务标题。非原生时返回 false、一次调用都不发生（与写的那一侧同一道门）。
 * 文件本来就不存在时插件会抛（例如这台设备还没写过一份快照），那由调用方那一句中文兜着，这里不静默。
 */
export async function removeWidgetSnapshot(): Promise<boolean> {
  if (!isNativePlatform()) return false
  await fsCall('deleteFile', { path: WIDGET_SNAPSHOT_FILE, directory: DIRECTORY_DATA })
  return true
}
