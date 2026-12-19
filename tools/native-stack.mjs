// 需要"改 tracked 文件构一版临时 apk"的设备侧冒烟共用的那一段（P3 批4 / 批5）。
//
// 为什么要有这一份：`smoke-device-session` 与 `smoke-alarms` 干的是同一件危险动作 ——
// 本机要拿 apk 打宿主机服务器，必须临时放松 Android 的两道闸门（`usesCleartextTraffic`、
// `allowMixedContent`），而这两道**都不许留在树里**。这段"改 → 构 → 装 → 字节级还原 → 抛出也算"
// 的逻辑抄第二份就会漂（漂的后果是把一份开了明文许可的壳留在仓库里），所以只写一次。
//
// 三条本机实测到的形状，都在下面对应的位置：
//  · 端口是**构建期烤进产物**的（`VITE_API_BASE`），所以这里不许向系统要空闲端口（`free-port.mjs`
//    用错地方就是灾难）；被占就大声失败并说明为什么不能换。
//  · Windows 上 `npm`/`npx` 是 `.cmd`，Node 20 起不用 shell 直接 spawn 它们会 EINVAL —— 所以带 shell。
//    代价是参数里不许出现能改动命令行形状的东西：只接受 `[A-Za-z0-9:_./+ @=-]`，别的当场拒。
//  · 构 apk 的 JVM 必须是 21（Capacitor 8 各模块写死 VERSION_21），且 `JAVA_HOME` 与
//    `-Dorg.gradle.java.home` **两个都要给**。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import { execFileSync } from 'node:child_process'
import { ROOT, die } from './webview-cdp.mjs'

// Windows 的 JVM 路径必须带反斜杠（`C:\PROGRA~1\...`），而反斜杠在 cmd 里不是转义符；
// 只允许这一枚"路径分隔符"进来，引号与 `& | < > ^ %` 仍然一律拒（那才是能改动命令行形状的东西）。
const SAFE = /^[A-Za-z0-9:_./+ @=\\~-]+$/
/** 测试接缝：`run()` 用的就是这一枚判据，别在用例里抄第二份正则。 */
export const isSafeArg = (a) => SAFE.test(String(a))
export function run(cmd, args, opts = {}) {
  for (const a of args) {
    if (!isSafeArg(a)) die([`参数里有不被接受的字符（这个工具用 shell 起进程，参数只认 [A-Za-z0-9:_./+ @=\\~] 与反斜杠路径分隔符）：${String(a)}`])
  }
  // 调用方把 stdio 交出去（`build-apk.mjs` 要让 gradle 的进度直接上屏）时 execFileSync 回 null，
  // 这里不接住就会变成 `null.replace` 那种和构建毫无关系的错。
  const out = execFileSync(cmd, args, {
    cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: true, ...opts,
  })
  return out === null ? '' : String(out).replace(/\r\n/g, '\n')
}

export const APK_REL = 'apps/android/android/app/build/outputs/apk/debug/app-debug.apk'
export const APK_PATH = path.join(ROOT, ...APK_REL.split('/'))

/**
 * 端口探测：这里要的是"这一个是不是空的"（`free-port.mjs` 那一枚是"要一个空的"，用错地方就是灾难）。
 * `listen()` 的错误是异步抛的，所以必须等 `error`/`listening` 二选一 —— try/catch 抓不到 EADDRINUSE。
 */
export const netPortBusy = (port) => new Promise((resolve) => {
  const srv = net.createServer()
  srv.once('error', (e) => resolve(String(e && e.code ? e.code : e)))
  srv.once('listening', () => srv.close(() => resolve(null)))
  srv.listen(port, '127.0.0.1')
})

/** 构建期烤进 apk 的那个端口被占了：大声失败并把两条出路说清楚。 */
export async function requireFreePort(port, script = 'smoke:device-session') {
  const busy = await netPortBusy(port)
  if (busy) {
    die([
      `端口 ${String(port)} 已经被别的东西占着（探测到 ${busy}）。`,
      '这个工具的端口**不能**向系统要：`VITE_API_BASE` 是构建期烤进 apk 的，换个数就和盘上那份产物不是同一个地址。',
      '要么把占着它的东西停掉，要么 `TUPOR_DEVICE_API_PORT=<端口> npm run ' + script + '`（会重新构一份 apk）。',
    ])
  }
}

const CAP_CFG = path.join(ROOT, 'apps', 'android', 'capacitor.config.json')
const MANIFEST = path.join(ROOT, 'apps', 'android', 'android', 'app', 'src', 'main', 'AndroidManifest.xml')

/** 构 apk 的 JDK 21：与 `apps/android/package.json` 的 `apk` 脚本同一枚环境变量，都没有就大声给下一步。 */
export function jdkOrDie() {
  const jdk = process.env.TUPOR_JDK_HOME ?? process.env.JAVA_HOME
  if (!jdk) {
    die([
      '构 apk 要知道 JDK 21 在哪儿（Capacitor 8 各模块写死 VERSION_21）：',
      '  设 TUPOR_JDK_HOME=<JDK21 目录>（与 `npm -w @tupor/android run apk` 用的是同一枚变量；本机那份是 C:/Users/Wildcreator/.tupor-tools/jdk-21.0.12.1+1），或给 JAVA_HOME',
      '两个都要传：只给 -D 的话 gradlew 脚本自己会报 JAVA_HOME is not set。绝对路径不进仓。',
    ])
  }
  return jdk
}

export const GRADLE_PROJECT_DIR = path.join(ROOT, 'apps', 'android', 'android')

/**
 * 构 apk 那一跳的**唯一**一处"平台 → 可执行名 + 参数"（收 `#27`，README §9.1 第 15 项）。
 *
 * 为什么要有这一枚：`apps/android` 那条 `apk` 脚本原先写的是 `cd android && ./gradlew
 * -Dorg.gradle.java.home="$TUPOR_JDK_HOME" assembleDebug`，而 npm 在 Windows 上是用 cmd 执行脚本的 ——
 * `./gradlew` 不是 cmd 认得出的可执行名（要 `gradlew.bat`），`$TUPOR_JDK_HOME` 也不会展开。
 * 那两处在 Linux/macOS 上是对的，在 Windows 上一直红着，而**没有任何一条测试会因为它而红**：
 * 没人跑那条脚本，`readme:no-ghost-commands` 只验脚本名存在。设备那几把工具当时是各自直调 gradle 绕过去的
 * （就是下面 `createApkBuilder` 里那一脚），于是"同一个构建"事实上有了两套分支。
 *
 * 现在两边都调这一枚。它自己不读环境变量、不碰进程 —— 给什么 platform 就答什么形状，所以能在没有
 * gradle、没有 JDK 的机器上被单测钉住。`jdk` 为空必须**抛**（不是 `die()`：`process.exit` 在 vitest
 * 的 worker 里会把整个 worker 打死，那条用例就变成"没跑成"而不是"跑红了"）。
 *
 * @param {NodeJS.Platform|string} platform
 * @param {string} jdk JDK 21 的绝对路径（Capacitor 8 各模块写死 VERSION_21）
 * @param {{ task?: string, quiet?: boolean }} [opts]
 * @returns {{ exe: string, args: string[], cwd: string, env: { JAVA_HOME: string } }}
 */
export function gradleInvocation(platform, jdk, opts = {}) {
  const task = opts.task ?? 'assembleDebug'
  if (typeof jdk !== 'string' || jdk.trim() === '') {
    throw new Error(`构 apk 需要 JDK 21 的绝对路径，现在拿到的是空值（设 TUPOR_JDK_HOME 或 JAVA_HOME）`)
  }
  if (!/^[A-Za-z0-9:]+$/.test(task)) throw new Error(`gradle 任务名只认字母数字与冒号，收到「${task}」`)
  return {
    exe: path.join(GRADLE_PROJECT_DIR, platform === 'win32' ? 'gradlew.bat' : 'gradlew'),
    args: [...(opts.quiet ? ['--quiet'] : ['--console=plain']), task, `-Dorg.gradle.java.home=${jdk}`],
    cwd: GRADLE_PROJECT_DIR,
    env: { JAVA_HOME: jdk },
  }
}

/**
 * 造一台"临时放松两道 Android 闸门 → 构 → 装 → 字节级还原"的构建机。
 *
 * 抓 before-state 的时机就在此刻（构造时），所以**必须在动任何文件之前** new 出来。
 * `build()` 无论成功还是抛出都把两份 tracked 文件洗回去（gradle 编译失败、JDK 没给都算抛出），
 * 还原之后再用 `assert` 证明字节级相同 —— 宁可这条冒烟红，也不把松掉的策略留在树里。
 */
export function createApkBuilder(device) {
  const CFG_BEFORE = fs.readFileSync(CAP_CFG)
  const MANIFEST_BEFORE = fs.readFileSync(MANIFEST)
  /** 构完之后盘上那份 merged manifest（gradle 的产物，不是 tracked 文件）—— 权限那一格读它。 */
  const mergedManifest = () => {
    const dir = path.join(ROOT, 'apps', 'android', 'android', 'app', 'build', 'intermediates')
    const hit = walkFind(dir, /merged_manifest[^/]*[\\/]AndroidManifest\.xml$/)
    return hit === null ? null : { file: hit, text: fs.readFileSync(hit, 'utf8') }
  }

  /** @param {{ apiBase: string, loosen: boolean }} opts */
  return {
    build({ apiBase, loosen }) {
      if (loosen) {
        // 锚点先判再动文件：`die()` 走的是 process.exit，写在写完之后就会把放行留在树里。
        // 2026-11-07：Windows 上 git 把这份清单 checkout 成 CRLF，旧的字面量（只认 `\n`）当场找不到锚点 ——
        // 于是三把设备冒烟一起报"清单里没找到 `<application ...>`"。这里改成容忍 CRLF 的正则，
        // 并按原文件的行尾插回新属性（不把一份 CRLF 文件改成混合行尾）。
        // 2026-12-19：锚点不再认 `allowBackup="true"`（它已改成 false，见清单里的注释）——
        // 只认 `<application` 后面到第一个属性前的那个换行，备份策略与"临时开明文许可"本就无关。
        const before = MANIFEST_BEFORE.toString('utf8')
        const nl = before.includes('\r\n') ? '\r\n' : '\n'
        const manifest = before.replace(
          /(<application[ \t]*\r?\n)([ \t]*)android:allowBackup="(true|false)"/,
          (m, head, indent, flag) => `${head}${indent}android:allowBackup="${flag}"${nl}${indent}android:usesCleartextTraffic="true"`,
        )
        if (manifest === before) die(['清单里没找到 `<application` + 下一行 `android:allowBackup="…"` 那个锚点（CRLF 与缩进都容忍），无法临时开明文许可 —— 这一格只能不验。'])
        const cfg = JSON.parse(CFG_BEFORE.toString('utf8'))
        cfg.android = { ...(cfg.android ?? {}), allowMixedContent: true }
        fs.writeFileSync(CAP_CFG, `${JSON.stringify(cfg, null, 2)}\n`)
        fs.writeFileSync(MANIFEST, manifest)
      } else {
        fs.writeFileSync(CAP_CFG, CFG_BEFORE)
        fs.writeFileSync(MANIFEST, MANIFEST_BEFORE)
      }

      try {
        run('npm', ['-w', '@tupor/web', 'exec', '--', 'vite', 'build', '--mode', 'native', '--outDir', 'dist-native'], {
          env: { ...process.env, VITE_API_BASE: apiBase },
        })
        run('npx', ['cap', 'sync', 'android'], { cwd: path.join(ROOT, 'apps', 'android') })
        const jdk = jdkOrDie()
        const inv = gradleInvocation(process.platform, jdk, { quiet: true })
        run(inv.exe, inv.args, { cwd: inv.cwd, env: { ...process.env, ...inv.env } })
      } finally {
        fs.writeFileSync(CAP_CFG, CFG_BEFORE)
        fs.writeFileSync(MANIFEST, MANIFEST_BEFORE)
        assert.ok(fs.readFileSync(CAP_CFG).equals(CFG_BEFORE), 'capacitor.config.json 没还原成功')
        assert.ok(fs.readFileSync(MANIFEST).equals(MANIFEST_BEFORE), 'AndroidManifest.xml 没还原成功')
      }

      assert.ok(fs.existsSync(APK_PATH), '构完没有 apk')
      device.install()
      const merged = mergedManifest()
      return { apkSize: fs.statSync(APK_PATH).size, merged }
    },
    /** 盘上那份 apk 是带临时许可的构出来的时候，用它洗回去（成败都要洗）。 */
    wash() {
      return this.build({ apiBase: '', loosen: false, label: '洗回与树一致的构建' })
    },
    mergedManifest,
  }
}

function walkFind(dir, pattern, depth = 0) {
  if (depth > 4 || !fs.existsSync(dir)) return null
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const hit = walkFind(full, pattern, depth + 1)
      if (hit !== null) return hit
    } else if (pattern.test(full)) {
      return full
    }
  }
  return null
}

/**
 * 宿主机侧的真服务器 + mock 认证中心（走 tsx 的 loader 才 import 得动服务器的 TS 源码）。
 * 起不来时报的是"没用对跑法"，不是"import 失败"—— 这两件事的下一步完全不同。
 */
export async function startServerStack({ port, dataDirPrefix, allowedOrigins }) {
  const fromServer = (rel) => new URL(`../apps/server/${rel}`, import.meta.url).href
  let loadConfig, openDb, createApp, startMockAuthCenter
  try {
    ;({ loadConfig } = await import(fromServer('src/config.js')))
    ;({ openDb } = await import(fromServer('src/db/connection.js')))
    ;({ createApp } = await import(fromServer('src/app.js')))
    ;({ startMockAuthCenter } = await import(fromServer('test/helpers/mock-auth-center.js')))
  } catch (e) {
    die([
      '这把冒烟起不来：它要直接 import 服务器的 TS 源码，必须先挂上 tsx 的 loader。',
      '正确跑法是 `npm run smoke:device-session` / `npm run smoke:alarms`（两条都是 `node --import tsx …`）。',
      `底层错误：${String(e instanceof Error ? e.message : e)}`,
    ])
  }
  const os = await import('node:os')
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `${dataDirPrefix}-`))
  const mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
  const db = openDb(path.join(dataDir, 'tupor.sqlite'))
  const config = loadConfig({
    NODE_ENV: 'test', PORT: String(port), DATA_DIR: dataDir,
    JWT_SECRET: 'd'.repeat(48), SSO_BASE_URL: mock.url, SSO_CLIENT_ID: 'tupor-dev', SSO_CLIENT_SECRET: 'test-secret',
    WEB_DIST_DIR: path.join(dataDir, 'no-dist'),
    ALLOWED_ORIGINS: allowedOrigins,
  })
  const httpServer = createApp({ db, config }).listen(port, '127.0.0.1')
  await new Promise((resolve) => { httpServer.once('listening', resolve) })
  return {
    dataDir, mock, db, config, httpServer,
    async close() {
      await new Promise((resolve) => { httpServer.closeAllConnections(); httpServer.close(resolve) })
      await mock.close()
      db.close()
      fs.rmSync(dataDir, { recursive: true, force: true })
    },
  }
}
