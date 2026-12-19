import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { WIDGET_SNAPSHOT_FILE } from '@tupor/core'

/**
 * Task 26c：原生小组件与 JS 两侧的**跨语言字面量**钉子（与 `native-login.test.ts` 的
 * 「原生侧的字面量」、`alarms.test.ts` 的 ghost 扫描同一族）。
 *
 * 为什么值得单独一份：Java 侧没有测试跑手（R-P3-X-3 定下的形状 —— 运行时判据全部落进
 * `npm run smoke:widget`），但"两边写的是同一串"这一格在源码级就能钉，而且**必须**钉：
 * 文件名漂一个字符，症状是"同步明明好好的，小组件永远说'打开 Tupor 同步一次'"
 * （JS 侧一切正常、日志里一个错都没有 —— `widget.ts` 头上写的那条最坏形状）。
 * 纯负向断言在本仓不许当唯一判据：每一格都配阳性对照（读到的源码里确实住着那句实现）。
 */

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string): string => readFileSync(path.join(WEB_ROOT, rel), 'utf8')

const PROVIDER = '../android/android/app/src/main/java/top/wildcreator/tupor/TodayWidgetProvider.java'
const MANIFEST = '../android/android/app/src/main/AndroidManifest.xml'
const INFO = '../android/android/app/src/main/res/xml/widget_today_info.xml'

/** 去注释（块注释 + 行注释），与 `alarms.test.ts:376` 那一族同一形状 —— 注释里提"不许用 X"不算用了 X。 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
}

describe('那份快照的文件名：两边逐字符同一枚（R-P3-Y-4 的源码级半边）', () => {
  it('TodayWidgetProvider.java 里的字面量 == core 的 WIDGET_SNAPSHOT_FILE', () => {
    const java = read(PROVIDER)
    const hit = /String SNAPSHOT_FILE = "([^"]+)"/.exec(java)
    expect(hit, 'Java 侧没读到 SNAPSHOT_FILE 那枚常量 —— 文件改名了还是拼错了').not.toBeNull()
    expect(hit?.[1], '两边不是同一枚：小组件会永远停在"打开 Tupor 同步一次"').toBe(WIDGET_SNAPSHOT_FILE)
    // 阳性对照：它确实是从 getFilesDir 拼出去的（JS 写出侧 `Directory.Data` 在 Android 实测落那一个目录），
    // 而不是挂在某个别的路径常量上。
    expect(java).toContain('new File(context.getFilesDir(), SNAPSHOT_FILE)')
  })

  it('只读那一条路径：`getExternalFilesDir` 一次都不许出现（R-P3-Y-4，去注释扫描）', () => {
    const bare = stripComments(read(PROVIDER))
    expect(bare.includes('getExternalFilesDir'),
      'Java 侧读的是外部目录 —— JS 写的那一份在私有目录，小组件永远读不到（模拟器看着能用，真机权限面不同）').toBe(false)
    // 阳性对照：私有目录那一枚真的在用（上一条已钉，这里对 ghost 扫描自证不是空转）。
    expect(bare.includes('getFilesDir')).toBe(true)
  })

  it('点击前缀 `tupor://task/` 两边同一枚（Java 拼的与 JS 解析判的）', () => {
    const java = stripComments(read(PROVIDER))
    const hit = /String TASK_PREFIX = "([^"]+)"/.exec(java)
    expect(hit, 'Java 侧没有 TASK_PREFIX 那枚常量').not.toBeNull()
    expect(hit?.[1]).toBe('tupor://task/')
    // JS 那一侧住在 core 的 `deeplink.ts`（2026-11 并流时从 native-login.ts 搬过去；
    // 同一枚字面量、同一个手工拆串口，web 只 re-export）。
    expect(read('../../packages/core/src/deeplink.ts')).toContain("const TASK_PREFIX = 'tupor://task/'")
  })
})

describe('重算不许有：Java 侧不许长出"今天"的第二份口径（R-P3-1 / 计划 Task 26 Step 5）', () => {
  it('去注释后不出现日历/时钟/`due_at` 任何一枚（阳性对照：文件里确实住着渲染那部分）', () => {
    const bare = stripComments(read(PROVIDER))
    for (const ghost of ['Calendar', 'LocalDate', 'SimpleDateFormat', 'System.currentTimeMillis', 'due_at']) {
      expect(bare.includes(ghost), `Java 侧出现了 ${ghost} —— 那是把"今天"重算了一遍（时区注入下小组件与应用界面各说各话）`).toBe(false)
    }
    // 阳性对照：它渲染的确实是快照里那一条 `today` 数组（不是扫了一份空文件）。
    expect(bare.includes('optJSONArray("today")')).toBe(true)
    expect(bare.includes('SNAPSHOT_FILE')).toBe(true)
  })

  it('条数上限不许有第二个数：Java 里不出现 `WIDGET_TODAY_LIMIT` 那枚 8 的截断（R-P3-Y-5）', () => {
    const bare = stripComments(read(PROVIDER))
    // 行数完全由 `today.length()` 决定；出现 `Math.min(` 就是偷偷再截一遍（文件给 9 行画 9 行才是合同）。
    expect(bare.includes('Math.min('), 'Java 侧在截条数 —— 第二个上限（写出侧截不截归 core 管）').toBe(false)
    expect(bare.includes('today.length()')).toBe(true)
  })
})

describe('注册三件都在（R-P3-Y-5：漏了 info 那份，广播永远"没反应"）', () => {
  it('清单里有 `.TodayWidgetProvider` 的 receiver、APPWIDGET_UPDATE 过滤器与 provider meta-data', () => {
    const xml = read(MANIFEST)
    expect(xml).toContain('android:name=".TodayWidgetProvider"')
    expect(xml).toContain('android.appwidget.action.APPWIDGET_UPDATE')
    expect(xml).toContain('android:name="android.appwidget.provider"')
    expect(xml).toContain('android:resource="@xml/widget_today_info"')
    // 阳性对照（形状）：接收方必须 exported —— 投递者是系统，不是本应用；这条与权限块同源。
    expect(/<receiver[\s\S]*?android:exported="true"/.test(xml), 'receiver 没标 exported：系统投不进来').toBe(true)
  })

  it('widget_today_info.xml 指着这份布局（initialLayout 与 Java 用的那一枚同名）', () => {
    const info = read(INFO)
    expect(info).toContain('android:initialLayout="@layout/widget_today"')
    const java = stripComments(read(PROVIDER))
    expect(java).toContain('R.layout.widget_today')
    expect(java).toContain('R.layout.widget_today_row')
    expect(read('../android/../android/android/app/src/main/res/layout/widget_today.xml')).toContain('android:id="@+id/widget_rows"')
  })
})

/**
 * 第二份：R-P3-ZZ2 补的两格（README §9.1 第 17 项那条欠账）。
 *
 * 上面那些钉子的对象是"文件名与前缀"，而小组件还有两串住在**三个地方**、此前一处都没钉：
 *  ① 取证日志那一行 —— Java 打的是 `snapshot bytes=… today=N ids=… uri=…` 与 `fallback=…`，
 *     读它的是 `tools/smoke-widget.mjs` 的正则；R-P3-1 那条验收格断的就是这一行。
 *  ② 刷新动作 `top.wildcreator.tupor.action.REFRESH_WIDGET` —— 清单、Java、工具三处各写一份
 *     （API 34 上 `APPWIDGET_UPDATE` 是受保护广播、shell 发不出去，所以触发走的是 receiver 上这个自有动作）。
 * 两处只要改任何一侧的**字面量**，症状都是"设备跑那把才红"，而设备跑不是每次合并都跑 ⇒ 在 `npm test` 里就该红。
 */
const TOOL = '../../tools/smoke-widget.mjs'

describe('取证日志那一行与刷新动作：三处复用的两串，现在在 npm test 里就钉住', () => {
  const java = stripComments(read(PROVIDER))
  const tool = stripComments(read(TOOL))

  it('tag 与那一行的五个字段名：Java 打出来的与工具解析的是同一批（阳性对照：两边都真有）', () => {
    const tag = /String TAG = "([^"]+)"/.exec(java)?.[1] ?? null
    expect(tag, 'Java 里读不到 TAG 那枚常量').not.toBeNull()
    // 工具里那枚 tag 至少出现两次（`logcat -d -s <tag>` 与按行过滤），且报错文案里也用它点名。
    const tagHits = tool.split(String(tag)).length - 1
    expect(tagHits, `工具里「${String(tag)}」只出现 ${String(tagHits)} 次：日志那一格会读不到行`).toBeGreaterThanOrEqual(2)
    /**
     * 枚数表是**指纹**，不是装饰：它是这六条 `Log.i(TAG, …)` 里的真实分布（两条降级型各带
     * `fallback=`+`today=0`，两条成功型各带 `bytes=`/`today=`/`ids=`/`uri=`）。
     * 只断"含不含"是不够的 —— 控制器实测：把成功型那一条里的 `today=` 改名成 `count=`，
     * 因为空快照那条也写着 `today=`，"包含"判据照样绿，而设备上 `parseWidgetLine` 会读不到行
     * （R-P3-1 那条验收格就此静默失效）。所以这里断**枚数相等**：改日志形状必须同时改工具与本表。
     */
    const EXPECTED = { 'bytes=': 5, 'today=': 6, 'ids=': 2, 'uri=': 2, 'fallback=': 4 }
    const logged = [...java.matchAll(/Log\.(?:i|w|e)\(TAG,([\s\S]{0,240}?)\);/g)].map((m) => m[1]).join('\n')
    expect(logged.length > 0, '一句 Log 都没抓到 —— 取证那一格的结构变了，本格的判据要跟着重写').toBe(true)
    for (const [field, times] of Object.entries(EXPECTED)) {
      const got = logged.split(field).length - 1
      expect(got, `Java 的日志里「${field}」出现 ${String(got)} 次，登记的是 ${String(times)} 次：`
        + '要么日志形状漂了（工具那侧的正则会读空），要么这份指纹该跟着改').toBe(times)
      expect(tool, `工具不再解析 ${field}= —— 与上面那枚指纹对不上号`).toContain(field)
    }
    // 阳性对照：这一格读的不是空文件，两边都真有实现体。
    expect(java).toContain('Log.i(TAG,')
    expect(tool).toContain('logcat')
  })

  it('REFRESH_WIDGET 那枚动作：清单、Java、工具三处逐字符同一份', () => {
    const fromJava = /String REFRESH_ACTION = "([^"]+)"/.exec(java)?.[1] ?? null
    expect(fromJava, 'Java 里没有 REFRESH_ACTION 那枚常量').not.toBeNull()
    const fromXml = /<action android:name="([^"]*REFRESH_WIDGET)"/.exec(read(MANIFEST))?.[1] ?? null
    expect(fromXml, '清单里找不到那条 receiver 的自有动作过滤器（工具触发不到，验收格永远等不到行）').not.toBeNull()
    const fromTool = /const REFRESH_ACTION = '([^']+)'/.exec(tool)?.[1] ?? null
    expect(fromTool, '工具里没有那枚动作常量').not.toBeNull()
    expect(fromXml, '清单与 Java 不是同一枚动作：广播投不进 provider').toBe(fromJava)
    expect(fromTool, '工具与 Java 不是同一枚动作：工具触发的是别的（或什么都不触发）').toBe(fromJava)
    // 阳性对照：这条 action 确实挂在小组件那个 receiver 的过滤器里，不是别处的过滤器。
    expect(read(MANIFEST)).toMatch(/<receiver[\s\S]*?TodayWidgetProvider[\s\S]*?REFRESH_WIDGET/)
  })
})
