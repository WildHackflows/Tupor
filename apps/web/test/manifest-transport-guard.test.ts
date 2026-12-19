import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * spec §12 第五条（"apk 的 debug 构建才允许 cleartext；release 只允许 https"）的**唯一一枚机器钉子**。
 *
 * 为什么这一格值得单独存在（Task 30 自检时抓到的空位）：临时放松那两道闸门的操作住在
 * `tools/native-stack.mjs` —— 它改 `AndroidManifest.xml` 与 `capacitor.config.json`，构完在 `finally` 里
 * 字节级还原并 `assert`。也就是说"**树里干净**"这件事此前只有"那把工具跑过"才成立：
 * 谁手工加一行 `usesCleartextTraffic="true"` 忘了删（或者把 `finally` 里那两枚 assert 摘掉），
 * `npm test`、`eslint`、`typecheck` 一条都不红，而产物从此受理明文订阅地址。
 * 纯负向断言在本仓不许当唯一判据：每一格都配阳性对照，证明读的是那份真文件、而不是扫了个空。
 */

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ROOT = path.resolve(WEB_ROOT, '..', '..')
const read = (rel: string): string => readFileSync(path.join(ROOT, ...rel.split('/')), 'utf8')

const MANIFEST = 'apps/android/android/app/src/main/AndroidManifest.xml'
const CAP_CFG = 'apps/android/capacitor.config.json'
const STACK = 'tools/native-stack.mjs'

/** 去注释（块 + 行）：`//` 里提"不许开 cleartext"不算开了 cleartext。 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
}

describe('传输闸门：树里那份配置不许受理明文（spec §12-5，Task 30 补的空位）', () => {
  it('清单里没有 `usesCleartextTraffic="true"`（阳性对照：读的是那份真清单）', () => {
    const bare = stripComments(read(MANIFEST))
    expect(bare.includes('android:allowBackup="false"'),
      '阳性对照断了 —— 读到的不是那份真清单（`native-stack.mjs` 的锚点就是 `<application` 下一行的 allowBackup）').toBe(true)
    expect(bare,
      '树里的清单开始受理明文流量：设备上的 apk 从此会连 http:// 的订阅地址（release 那半没有构建面，见本文件末格）')
      .not.toContain('usesCleartextTraffic="true"')
  })

  it('`allowBackup` 必须是 false（WORKSPACE-READING D6：密文进备份而 MasterKey 不进 ⇒ 换机恢复后必解不开）', () => {
    const bare = stripComments(read(MANIFEST))
    expect(bare,
      '`allowBackup="true"` 回来了：Keystore 密文会随云备份走、钥匙不随，恢复后用户被踢回登录页且不知道为什么')
      .not.toContain('android:allowBackup="true"')
    // 阳性对照：那一行确实还在（有人把属性整个删掉，上面那条负向断言就在数空气）。
    expect(bare).toContain('android:allowBackup="false"')
    // 锚点正则两种值都认：这一行一旦写死成只认 false，将来若有人改回 true，设备冒烟会在"找不到锚点"上红掉，
    // 而那把工具的本职是临时开明文许可，不是守备份策略。
    const tool = stripComments(read(STACK))
    expect(tool).toContain('android:allowBackup="(true|false)"')
  })

  it('`capacitor.config.json` 的 `allowMixedContent` 必须是 false（阳性对照：那枚键确实存在）', () => {
    const cfg = JSON.parse(read(CAP_CFG)) as { android?: { allowMixedContent?: unknown } }
    expect(typeof cfg.android, '阳性对照断了 —— 配置里连 `android` 那一节都不在了').toBe('object')
    expect(cfg.android?.allowMixedContent,
      '`allowMixedContent` 不见了或被改成 true：https 的壳里放进了 http 的子资源，等于把闸门拆了')
      .toBe(false)
  })

  it('那把工具还原之后的两枚字节级 `assert` 还在（摘掉它们就等于把放行留在树里）', () => {
    // 去注释再数：把那一枚 assert **注释掉**必须算摘掉（上一版没有去注释，M3 把整行改成 `// assert.ok(...)`
    // 之后照样数到 2 枚 —— 护栏就此空转，是本仓反复抓过的那一类"门看着在、其实看不见代码"）。
    const tool = stripComments(read(STACK))
    const asserts = tool.match(/assert\.ok\(fs\.readFileSync\((CAP_CFG|MANIFEST)\)\.equals\((?:CFG|MANIFEST)_BEFORE\)/g) ?? []
    expect(asserts.length,
      `还原那一步的断言只剩 ${String(asserts.length)} 枚（应当是两份 tracked 文件各一枚）：`
      + 'gradle 编译失败、JDK 没给那些"抛出也算"的路径就没有人会替你洗回去').toBe(2)
    // 阳性对照：临时放宽那两行确实存在（否则这条 assert 数的是空气）。
    expect(tool, '工具里已经不再写 `usesCleartextTraffic` —— 那这格的另一半要跟着改').toContain('usesCleartextTraffic')
    expect(tool).toContain('allowMixedContent: true')
  })

  it('release 那一半在仓库里没有构建面：既没有 `network_security_config.xml`，也不许假装它存在', () => {
    const resXml = path.join(ROOT, 'apps', 'android', 'android', 'app', 'src', 'main', 'res', 'xml', 'network_security_config.xml')
    expect(existsSync(resXml),
      '出现了 `network_security_config.xml` —— 本格的判据要跟着换（那时 spec §12-5 的 release 那半才有东西可钉）')
      .toBe(false)
    // 事实记在这儿，别让它读起来像"已验"：仓库里只有 debug 构建路径，release 的 https-only 至今无判据。
    expect(read('apps/android/package.json'),
      '出现了 release 构建脚本 —— 上面那条"没有配置面"的断言就该被改掉').not.toMatch(/assembleRelease/)
  })

  it('厂商推送 Kit 在 apk 的构建面上是空的（用户那句"一个厂商 Kit 都不接"在原生侧唯一的源码级钉子）', () => {
    const APP_DIR = 'apps/android/android/app'
    const MARKERS = ['com.huawei', 'com.xiaomi', 'com.oppo', 'com.vivo', 'com.meizu',
      'com.google.firebase', 'com.google.android.gms']
    // `google-services.json` 就是那把开关：`app/build.gradle` 那段 `try { if (servicesJSON.text) apply plugin: ... }`
    // 一旦在盘上找到它，google-services 插件就会被 apply，FCM 的元数据与依赖从此进产物 —— 一声不响。
    expect(existsSync(path.join(ROOT, ...APP_DIR.split('/'), 'google-services.json')),
      '出现了 `google-services.json`：那段条件 apply 会真的 apply，厂商通道就此被接上（本期硬约束是"一个都不接"）').toBe(false)
    // 阳性对照：那段条件 apply 确实住着（上一条的"没有 json"才有意义 —— 有人把它删了，这格要跟着换判据）。
    const appGradle = read(`${APP_DIR}/build.gradle`)
    expect(appGradle, '阳性对照断了 —— 那段条件 apply 不在 `app/build.gradle` 里了').toContain("file('google-services.json')")
    expect(appGradle).toContain("apply plugin: 'com.google.gms.google-services'")

    const scanned = [
      'apps/android/android/build.gradle', 'apps/android/android/settings.gradle', 'apps/android/android/variables.gradle',
      `${APP_DIR}/build.gradle`, `${APP_DIR}/src/main/AndroidManifest.xml`, 'apps/android/package.json',
    ].map((rel) => `${rel}\u0000${stripComments(read(rel))}`)
    const hits = MARKERS
      .map((m) => scanned.filter((s) => s.includes(m)).map((s) => `${m} ← ${s.split('\u0000')[0]}`))
      .flat()
    expect(hits, `构建面里出现了厂商/FCM 的坐标：${hits.join(' ｜ ')}`).toEqual([])
    // 阳性对照：根那份 gradle 里确实躺着**惰性**的 classpath —— 它就是这格存在的理由（Capacitor 模板自带，
    // 没有 json 就永不生效；只靠"看代码里没写 apply"是拦不住有人把 json 扔进来的）。
    expect(read('apps/android/android/build.gradle'),
      '模板那行 google-services 的 classpath 不见了 —— 上面的惰性/生效判据要跟着重写').toContain('com.google.gms:google-services')
  })
})
