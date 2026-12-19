import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { gradleInvocation, isSafeArg } from '../../../tools/native-stack.mjs'

/**
 * `#27`：`@tupor/android` 那枚 `apk` 脚本在这台 Windows 上跑不动的收口对照（README §9.1 第 15 项）。
 *
 * 原来的形状是 `cd android && ./gradlew -Dorg.gradle.java.home="$TUPOR_JDK_HOME" assembleDebug` ——
 * npm 在 Windows 上用 cmd 执行脚本，于是 `./gradlew` 不是可执行文件名（cmd 要 `gradlew.bat`），
 * `$TUPOR_JDK_HOME` 也不会展开。两条错都不在任何测试里红，因为**没有人真跑过那条脚本**，
 * 而 `readme:no-ghost-commands` 只验"脚本名存在"，不验"这条脚本在本机跑得动"。
 *
 * 这一份把"平台 → 可执行名 + 参数"抽成纯函数钉住，并且钉住三处口径一致：
 * 包装工具、`native-stack.mjs` 里那台构建机、`apps/android/package.json` 那条脚本，用的是同一枚函数。
 */

describe('gradleInvocation：构 apk 那一跳的可执行名与参数只有一处定义', () => {
  it('① Windows 上必须交 `gradlew.bat`，且不是 `./x` 那种 cmd 认不出的形状', () => {
    const inv = gradleInvocation('win32', 'C:/jdk-21')
    expect(inv.exe.replace(/\\/g, '/')).toMatch(/gradlew\.bat$/)
    expect(inv.exe).not.toMatch(/^\.\//)
    expect(inv.args).toContain('assembleDebug')
    expect(inv.args).toContain('-Dorg.gradle.java.home=C:/jdk-21')
  })

  it('② POSIX 上必须交不带后缀的 `gradlew`（同一枚函数，不许两套分支各写一遍）', () => {
    const inv = gradleInvocation('linux', '/opt/jdk-21')
    expect(inv.exe).toMatch(/gradlew$/)
    expect(inv.exe).not.toMatch(/gradlew\.bat$/)
    expect(inv.args).toContain('-Dorg.gradle.java.home=/opt/jdk-21')
    // JAVA_HOME 与 -D 两个都要给：只给 -D 的话 gradlew 脚本自己会报 JAVA_HOME is not set。
    expect(inv.env.JAVA_HOME).toBe('/opt/jdk-21')
    expect(inv.args.some((a) => String(a).startsWith('-Dorg.gradle.java.home='))).toBe(true)
  })

  it('③ 工作目录必须是那个 gradle 工程根（`apps/android/android`），不是包根', () => {
    const inv = gradleInvocation('win32', 'C:/jdk-21')
    expect(inv.cwd.replace(/\\/g, '/')).toMatch(/apps\/android\/android$/)
  })

  it('④ JDK 路径交给调用方，函数自己不读环境变量（不然这一格在 CI 上不可测）', () => {
    // 传空串就必须当场拒绝，而不是悄悄构出一版用错 JVM 的 apk。
    expect(() => gradleInvocation('win32', '')).toThrow(/JDK/)
  })
})

describe('包装那一跳：三个调用点必须共用同一枚函数', () => {
  const stack = readFileSync(new URL('../../../tools/native-stack.mjs', import.meta.url), 'utf8')
  const tool = readFileSync(new URL('../../../tools/build-apk.mjs', import.meta.url), 'utf8')
  const pkg = JSON.parse(readFileSync(new URL('../../../apps/android/package.json', import.meta.url), 'utf8'))

  it('⑤ `native-stack.mjs` 里定义与调用各一次（数次数，不用 toContain —— 定义那一处也算命中）', () => {
    expect((stack.match(/function gradleInvocation\(/g) ?? []).length,
      '定义处应当只有一枚 gradleInvocation').toBe(1)
    const uses = (stack.match(/gradleInvocation\(/g) ?? []).length
    expect(uses, '`native-stack.mjs` 里应当"定义 + 调用"两处，只剩一处就是有人又把那三行抄回去了').toBe(2)
  })

  it('⑥ 新工具既 import 它也调用它，且参数字面量只住在 gradleInvocation 里面', () => {
    expect(tool).toMatch(/import \{[^}]*\bgradleInvocation\b[^}]*\} from '\.\/native-stack\.mjs'/)
    expect((tool.match(/gradleInvocation\(/g) ?? []).length).toBeGreaterThanOrEqual(2)
    // 锚定式写明白（本项目第 22 条纪律）：这里数的是「拼接那一枚 -D…=${ 的代码形状」，
    // 注释与文档里提到 `-Dorg.gradle.java.home` 这个名字不算第二份实现。
    expect((stack.match(/-Dorg\.gradle\.java\.home=\$\{/g) ?? []).length,
      'native-stack 里那个拼接只许出现在 gradleInvocation 内部一次').toBe(1)
    expect(tool.includes('org.gradle.java.home'),
      '第二个实现出现了：JVM 那一枚参数的口径只许住在 gradleInvocation 里').toBe(false)
  })

  it('⑦ `apps/android` 那条 `apk` 脚本必须是 cmd 也认的形状', () => {
    const apk = pkg.scripts.apk
    expect(apk, '脚本里不许出现 $VAR —— Windows 上 npm 用 cmd 执行，不展开').not.toMatch(/\$\w+/)
    expect(apk, '脚本里不许出现 ./gradlew —— cmd 认不出那个可执行名').not.toMatch(/\.\/gradlew/)
    expect(apk).toContain('tools/build-apk.mjs')
  })

  it('⑧ Windows 的 JVM 路径（反斜杠 + 空格）必须被参数白名单接受，引号与 cmd 控制符仍拒', () => {
    // 2026-11-07 真机冒烟红出来的：`TUPOR_JDK_HOME=C:\Program Files\Android\Android Studio\jbr`
    // 被旧正则（不允许 `\`）判成"不被接受的字符"，device-session / alarms / widget 三把一起起不来。
    // 反斜杠在 cmd 里不是转义符，放行它不会改动命令行形状；能改形状的是引号与 `& | < > ^ %`。
    expect(isSafeArg('C:\\PROGRA~1\\Android\\ANDROI~1\\jbr')).toBe(true)
    expect(isSafeArg('-Dorg.gradle.java.home=C:\\Program Files\\Android\\Android Studio\\jbr')).toBe(true)
    for (const bad of ['a"b', 'a&b', 'a|b', 'a<b', 'a>b', 'a^b', 'a%b']) {
      expect(isSafeArg(bad), bad).toBe(false)
    }
  })
})
