// 构 apk 的那一跳，从 shell 里搬到 Node 里（P3 批5 之后收的 `#27`，README §9.1 第 15 项）。
//
// 为什么要有这一枚：`@tupor/android` 的 `apk` 脚本原先是
// `cd android && ./gradlew -D…="$TUPOR_JDK_HOME" assembleDebug`，而 npm 在 Windows 上用 cmd 执行脚本 ——
// `./gradlew` 不是 cmd 认得出的可执行名（要 `gradlew.bat`），`$TUPOR_JDK_HOME` 也不会展开。
// 它在 Linux/macOS 上一直是对的，在 Windows 上一直跑不动，而**没有任何一条测试因此红过**：
// 没人跑那条脚本，`readme:no-ghost-commands` 只验"脚本名存在"、不验"这条命令在本机跑得动"。
// 设备那几把冒烟当年是各自直调 gradle 绕过去的，于是同一个构建有了两套分支。
//
// 现在两边共用 `native-stack.mjs` 里那一枚 `gradleInvocation()`：平台分支只在那里判一次，
// 本文件既不认识 gradle 的参数，也不认识 JDK 那枚变量该怎么传 —— 那些口径都住在被测试钉住的地方。
import fs from 'node:fs'
import process from 'node:process'
import { APK_PATH, gradleInvocation, jdkOrDie, run } from './native-stack.mjs'
import { die } from './webview-cdp.mjs'

const task = process.argv[2] ?? 'assembleDebug'

let inv
try {
  // jdkOrDie() 缺变量时会自己把下一步说完并退出；gradleInvocation 只认传进去的值。
  inv = gradleInvocation(process.platform, jdkOrDie(), { task })
} catch (e) {
  die([`构不出 apk：${String(e && e.message ? e.message : e)}`])
}

console.log(`构 apk：${inv.exe} ${inv.args.join(' ')}（工作目录 ${inv.cwd}）`)
try {
  // stdio 交出去，让 gradle 自己的进度上屏 —— 这一枚是给人用的，不像设备冒烟那样要收输出。
  run(inv.exe, inv.args, { cwd: inv.cwd, env: { ...process.env, ...inv.env }, stdio: 'inherit' })
} catch (e) {
  const out = String(e && e.stdout ? e.stdout : '')
  die([
    'gradle 非 0 退出，apk 没有产出。',
    ...(out ? [`gradle 自己的话：\n${out}`] : []),
    '常见两种病：JDK 不是 21（Capacitor 8 各模块写死 VERSION_21），或 `apps/web` 那份 `dist-native` 还没同步过来。',
    '后一种先跑 `npm -w @tupor/android run sync`，再跑本条。',
  ])
}

if (task === 'assembleDebug') {
  if (!fs.existsSync(APK_PATH)) die([`gradle 退了 0，但盘上没有 ${APK_PATH}`])
  console.log(`OK  apk = ${APK_PATH}（${String(fs.statSync(APK_PATH).size)} 字节）`)
  console.log('下一步：装到设备上跑那十一格 —— `npm run smoke:android`（缺设备/缺 JDK 都会大声非 0）。')
} else {
  console.log(`OK  gradle 退出 0（任务 ${task}；产物路径不在本工具的已知名单里，不去断言）`)
}
