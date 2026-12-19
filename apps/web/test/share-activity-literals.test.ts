import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { SHARE_OUTBOX_FILE } from '@tupor/core'

/**
 * Task 27 的跨语言字面量钉子：`ShareActivity.java` ↔ core ↔（随后一格的）JS drain（判据 5、7 的源码级半边）。
 *
 * 形状借 `widget-provider-literals.test.ts` 那一族（任务书点名）：Java 侧没有测试跑手，
 * 运行时对账归批5 的 `smoke:android`，但"两边写的是同一串"与"原生侧只追加、不碰网络、不算哈希"
 * 这三件事在源码级就能钉，而且必须钉 —— 本仓纪律：**纯负向断言不许当唯一判据，每格配阳性对照**。
 */

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string): string => readFileSync(path.join(WEB_ROOT, rel), 'utf8')

const SHARE = '../android/android/app/src/main/java/top/wildcreator/tupor/ShareActivity.java'
const MANIFEST = '../android/android/app/src/main/AndroidManifest.xml'

/** 去注释（块注释 + 整行行注释），与 `alarms.test.ts:376` / widget literals 同一形状：注释里提"不许用 X"不算用了 X。 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
}

describe('那份 outbox 的名字：Java 与 core 逐字符同一枚（判据 7）', () => {
  it('ShareActivity.java 里的 OUTBOX_FILE 字面量 == core 的 SHARE_OUTBOX_FILE，且从 getFilesDir 拼出', () => {
    const java = read(SHARE)
    const hit = /String OUTBOX_FILE = "([^"]+)"/.exec(java)
    expect(hit, 'Java 侧没读到 OUTBOX_FILE 那枚常量 —— 文件改名了还是拼错了').not.toBeNull()
    expect(hit?.[1], '两边不是同一枚：JS drain 永远读不到原生写下去的那份').toBe(SHARE_OUTBOX_FILE)
    // 阳性对照：它确实从私有目录拼出去（`Directory.Data` 在 Android 实测落 `context.getFilesDir()`），
    // 而不是挂在某个别的路径常量上。
    expect(java).toContain('new File(getFilesDir(), OUTBOX_FILE)')
  })

  it('只碰私有目录：`getExternalFilesDir` 一次都不许出现（去注释扫描）', () => {
    const bare = stripComments(read(SHARE))
    expect(bare.includes('getExternalFilesDir'),
      '原生侧写的是外部目录 —— JS 读的那一份在私有目录，两条入口永远对不上账').toBe(false)
    expect(bare.includes('getFilesDir'), '阳性对照没成立：这份文件里根本没有私有目录那一步').toBe(true)
  })
})

describe('原生侧只追加（spec §8.3 / 判据 5）：不碰网络、不算哈希', () => {
  it('去注释后不出现任何网络入口（受害者：原生绕开 JS 直接往服务器写 = 第二份同步真相）', () => {
    const bare = stripComments(read(SHARE))
    for (const ghost of ['HttpURLConnection', 'okhttp', 'URLConnection', 'fetch', 'Volley', 'Retrofit']) {
      expect(bare.includes(ghost), `ShareActivity.java 里出现了 ${ghost} —— 原生侧碰网络了`).toBe(false)
    }
    // 阳性对照：它确实做了那一脚"只写盘"（不是扫了一份空文件）。
    expect(bare.includes('OUTBOX_FILE')).toBe(true)
    expect(bare.includes('put("text"')).toBe(true)
  })

  it('Java 侧不参与任何哈希（任务书 §2 事实 2：码位/码元两把口径相反，原生算签名会在 emoji 上永远对不上）', () => {
    const bare = stripComments(read(SHARE))
    // 名字之外还要拦**指纹**：控制器 2026-10-10 自己造的那一发变异（`long mut27h = 0x811c9dc5L;` 一段裸 FNV）
    // 里没有任何一枚下面原有的名字，护栏照旧 7 条全绿 —— 而那段代码恰好就是 `apps/android/README.md` 交给
    // 下一个人的 Java 等价写法（那两个魔数是 FNV-1a 的初值与素数）。也就是说"照本仓文档抄一份"就能绕过这道门。
    // `hashCode(` 一并拦：Java 里想给字符串找个指纹，最顺手的另一条路就是它。
    for (const ghost of ['MessageDigest', 'DigestUtils', 'codePointAt', 'signature', 'hash',
      '0x811c9dc5', '0x01000193', 'hashCode(']) {
      expect(bare.includes(ghost), `Java 侧出现了 ${ghost} —— 它开始算第二份签名了：同一篇 emoji 分享每次进来都会建一条新的`).toBe(false)
    }
    // 阳性对照：条目里的键名五枚都在（原文照写，签名的活只归 JS）。
    for (const key of ['"id"', '"title"', '"text"', '"url"', '"received_at"']) {
      expect(bare.includes(key), `条目键 ${key} 没写出来 —— JS 侧的 isShareOutboxEntry 会把这一条整条拒收`).toBe(true)
    }
  })

  it('写盘走"先 tmp 再 rename"（原子替换：读的那一侧永远拿到完整的一份，判据 6 的坏 JSON 不是常态）', () => {
    const java = stripComments(read(SHARE))
    expect(java.includes('OUTBOX_FILE + ".tmp"'), 'tmp 名不是从终名导出的 —— 与 JS 侧的约定漂开就是两份文件').toBe(true)
    expect(java.includes('renameTo'), '直接写终路径：JS drain 可能读到半份 JSON').toBe(true)
  })
})

describe('清单的 SEND 过滤器（系统分享面板 → 应用）', () => {
  it('.ShareActivity 注册了 SEND + text/plain，且 exported（不 exported 就进不了系统分享面板）', () => {
    const xml = read(MANIFEST)
    expect(xml).toContain('android:name=".ShareActivity"')
    const block = /<activity[^>]*android:name="\.ShareActivity"[\s\S]*?<\/activity>/.exec(xml)
    if (block === null) throw new Error('ShareActivity 那一整块 activity 没找到')
    expect(block[0]).toContain('android.intent.action.SEND')
    expect(block[0]).toContain('android:mimeType="text/plain"')
    expect(/<activity[^>]*android:name="\.ShareActivity"[^>]*android:exported="true"/.test(xml),
      '不标 exported：targetSdk 31+ 上这条过滤器对系统分享面板不存在').toBe(true)
    // 阳性对照（形状）：SEND 过滤器带 DEFAULT 类别 —— 系统分享面板投递的 intent 就是这么要求的。
    expect(block[0]).toContain('android.intent.category.DEFAULT')
  })

  it('那条过滤器不带 LAUNCHER / MAIN（它是分享入口，不是第二个启动图标）', () => {
    const xml = read(MANIFEST)
    const block = /<activity[^>]*android:name="\.ShareActivity"[\s\S]*?<\/activity>/.exec(xml)
    if (block === null) throw new Error('前置：ShareActivity 块没找到（上面那格会先红，这一格不该单独空转）')
    expect(block[0].includes('android.intent.action.MAIN'), 'ShareActivity 抢了启动入口 —— 桌面会多出一个图标').toBe(false)
    expect(block[0].includes('android.intent.category.LAUNCHER'), '同上：第二个启动图标').toBe(false)
  })
})

describe('SEND 那枚正文的键：读的是框架常量，注入侧必须写成它的真实值（批5 真机踩出来的那一条）', () => {
  /**
   * 2026-10-11 的实测教训：`Intent.EXTRA_TEXT` 的字面值是 **`android.intent.extra.TEXT`（TEXT 全大写）**，
   * 而 `android.intent.extra.text`（小写）是另一枚**没人读的键**。
   * 设备冒烟原先注入的是小写那枚 ⇒ `am start` 报告 `(has extras)`、`getExtras().size()` 回 1、
   * `keySet()` 打出 `android.intent.extra.text` 看着完全"对"，而 `getStringExtra(Intent.EXTRA_TEXT)` 读到 null
   * —— 症状与"原生根本没写"一模一样（四种读法 + 四种引号写法都被我量过一遍才逼出真凶）。
   * 应用侧代码从头到尾是对的；错的是注入侧的拼写。所以这一格把**两边的键**同时钉住：
   * Java 只许用常量（不许有人把字面量手敲进去，敲错就是静默丢分享），
   * 工具那一侧必须出现大写的真实值。
   */
  const TOOL = '../../tools/smoke-android.mjs'

  it('Java 侧只经 `Intent.EXTRA_TEXT` 常量读正文，不出现手敲的字面量键', () => {
    const bare = stripComments(read(SHARE))
    expect(bare.includes('Intent.EXTRA_TEXT'),
      'Java 不再用 `Intent.EXTRA_TEXT` 读分享正文了 —— 那这格的口径要跟着重写').toBe(true)
    for (const ghost of ['android.intent.extra.text', 'android.intent.extra.TEXT']) {
      expect(bare.includes(ghost),
        `Java 里出现了手敲的字面量键「${ghost}」：常量与字面量两份口径迟早会漂，漂的那一次是静默丢分享`)
        .toBe(false)
    }
    // 阳性对照：读进来之后确实追加写盘并转进主应用（不是空壳）。
    // **要数两次 `appendToOutbox(`**：定义一处 + 调用一处。只断 `toContain('appendToOutbox(')` 是空转的 ——
    // 控制器实测：把 onCreate 里那一行调用删掉，定义还在那儿，`toContain` 照样绿（N3 那次就是这么漏的）。
    expect((bare.match(/appendToOutbox\(/g) ?? []).length,
      '追加写那一步只剩定义、没有调用点了 —— 分享读进来也不会落盘').toBeGreaterThanOrEqual(2)
    expect(bare).toContain('startActivity(')
  })

  it('注入侧（设备冒烟）用的必须是 EXTRA_TEXT 的真实值 `android.intent.extra.TEXT`', () => {
    const tool = stripComments(read(TOOL))
    // 只看真被 `--es` 送出去的那一枚键（注释里作为"反面教材"提到过小写拼写，那不是注入命令）。
    const injected = [...tool.matchAll(/--es\s+(\S+)/g)].map((m) => m[1])
    expect(injected.length > 0, '阳性对照断了 —— 工具里已经没有 `--es` 注入命令了，本格要跟着重写').toBe(true)
    expect(injected, `注入的键必须是 android.intent.extra.TEXT（Intent.EXTRA_TEXT 的真实值），实测到的是：${injected.join(', ')}`)
      .toEqual(['android.intent.extra.TEXT'])
    for (const k of injected) {
      expect(k, `注入了小写那枚没人读的键「${k}」：应用侧永远读到 null，而这一格会红成"原生没写"（本轮真实现场）`)
        .not.toBe('android.intent.extra.text')
    }
  })
})
