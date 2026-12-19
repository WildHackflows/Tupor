// apk 的 WebView 那一侧的共用夹具（P3 批4 的三把冒烟共用：`smoke-secure-store.mjs`、`smoke-deeplink.mjs`、`smoke-device-session.mjs`）。
//
// 为什么要有这一份：三把冒烟干的是同一件事的不同面 —— 装 apk、起应用、从 devtools 通道里往
// WebView 求值、必要时 force-stop 再冷启。这些步骤里每一条本机实测到的坑都只该写一次
// （socket 名带 pid、`am start` 之后文档还是空的、Capacitor 的 reject 到 JS 是对象…），
// 抄第二份就会漂。规则照仓库老规矩：**没有设备/没有 apk 一律大声非 0 并给下一步，绝不 skip 成绿**。
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

export const say = (line) => { console.log(line) }
export const die = (lines) => { console.error(lines.join('\n')); process.exit(1) }
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function retry(fn, tries, gap) {
  let last
  for (let i = 0; i < tries; i += 1) {
    try { return await fn() } catch (e) { last = e; await sleep(gap) }
  }
  throw last ?? new Error('retry 没跑成')
}

export const APK_REL = 'apps/android/android/app/build/outputs/apk/debug/app-debug.apk'

function resolveAdb() {
  const cands = []
  if (process.env.TUPOR_ADB) cands.push(process.env.TUPOR_ADB)
  for (const v of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
    if (process.env[v]) cands.push(path.join(process.env[v], 'platform-tools', 'adb.exe'))
  }
  const local = process.env.LOCALAPPDATA
  if (local) cands.push(path.join(local, 'Android', 'Sdk', 'platform-tools', 'adb.exe'))
  for (const c of cands) if (c && fs.existsSync(c)) return c
  try {
    const out = execFileSync('where', ['adb'], { encoding: 'utf8', shell: true })
    const first = out.split(/\r?\n/).find((l) => l.trim())
    if (first) return first.trim()
  } catch { /* 走下面的 die */ }
  return die([
    '找不到 adb。给它一条路子就行：',
    '  · 设 TUPOR_ADB=<adb.exe 全路径>，或 ANDROID_HOME=<Android SDK 目录>',
    '  · 或把 platform-tools 加进 PATH',
    `（本机现成的是 ${local ? path.join(local, 'Android', 'Sdk', 'platform-tools', 'adb.exe') : '%LOCALAPPDATA%\\Android\\Sdk\\platform-tools\\adb.exe'}，它不在 PATH 里）`,
  ])
}

/**
 * 从 `adb devices` 的 device 行里选出本次要用的那一台（**纯函数**，不 exec、不 exit —— 规则单独被
 * `smoke-android-grids.test.ts` 钉住）。
 *
 * 规则（WORKSPACE-READING D4 修法，2026-12-19）：
 *  · `TUPOR_SERIAL` 给了且在列表里 → 用它（多设备时这是**唯一**确定的选择方式）；
 *  · 没给、恰好一台 → 用它；
 *  · 没给、多于一台 → `null`，调用方 die 并说清怎么指定 —— 此前这里盲取 `listed[0]`，
 *    六把设备冒烟里只有编排器用 `multi-device` 前置挡过，其余五把直接撞上"装到哪台看运气"；
 *  · `TUPOR_SERIAL` 给了但不在列表里 → `null`（写错序列号比"两台挑一台"更该当场红）。
 * 返回 `{ serial }` 或 `{ error: string[] }`。
 */
export function pickDeviceSerial(listed, envSerial) {
  const wanted = (envSerial ?? '').trim()
  if (wanted) {
    return listed.includes(wanted)
      ? { serial: wanted }
      : { error: [
        `TUPOR_SERIAL=${wanted} 不在 adb devices 的 device 列表里（现有：${listed.join(', ') || '无'}）。`,
        '序列号要写全（`adb devices` 第一列那一串），或者删掉它让工具在"恰好一台"时自己选。',
      ] }
  }
  if (listed.length === 0) return { error: ['一台设备都没有。'] }
  if (listed.length > 1) {
    return { error: [
      `adb devices 里有 ${listed.length} 台 device 状态的机器，没说用哪台。`,
      '  设 TUPOR_SERIAL=<序列号> 再跑（`adb devices` 第一列）；这是多设备时唯一的确定选择方式。',
      `  现有：${listed.join('、')}`,
    ] }
  }
  return { serial: listed[0] }
}

/**
 * 前置三样：adb、一台启动完成的设备、构好的 debug apk。缺哪样都在这一句里非 0 退出并说清下一步。
 * 返回 `{ dev, devBuf, serial, sdk, apkSize }` —— 三把冒烟后面都只通过这两个闭包碰设备，
 * 免得各自再拼一次 `adb -s`。
 *
 * 多设备取舍由 `pickDeviceSerial` 决定：`TUPOR_SERIAL` 指定或恰好一台，否则非 0 退出（D4）。
 */
export function requireDevice(pkg) {
  const ADB = resolveAdb()
  const run = (args, encoding) => execFileSync(ADB, args, { encoding, maxBuffer: 32 * 1024 * 1024 })
  const dev = (...args) => run(args, 'utf8').replace(/\r\n/g, '\n')

  // 枚举设备这一跳允许短暂重试 —— **这不是给判据洗绿**：重试只覆盖 `adb devices` 本身，一条格子断言都不碰。
  // 理由是本机实测到的环境故障：adb 客户端去拉 daemon 那一跳会直接 `cannot connect to daemon at tcp:5037 … (10060)`，
  // 2026-10-11 两趟全量设备跑各撞一次（一次落在 `smoke:secure-store`、一次落在 `smoke:deeplink`），
  // 且都发生在**任何判据开始之前** —— daemon 没起来时谁都跑不了，这时候报"没有设备"是假话，报"adb 连不上"才是现场。
  const sleepSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }
  let listed = []
  let probeError = null
  for (let i = 0; i < 4; i += 1) {
    try {
      // 只收 `device` 状态的行，取第一列序列号；`offline` / `unauthorized` 不算"有设备"
      listed = dev('devices').split('\n').slice(1)
        .map((l) => l.trim())
        .filter((l) => l.endsWith('\tdevice'))
        .map((l) => l.split('\t')[0])
      probeError = null
      break
    } catch (e) {
      probeError = String(e instanceof Error ? e.message : e).replace(/\s+/g, ' ').slice(0, 240)
      sleepSync(1500)
    }
  }
  if (probeError !== null) {
    return die([
      `adb 连不上（枚举重试 4 次，每次都是这句）：${probeError}`,
      '这是 daemon 那一跳的问题，不是"没有设备"，也不是任何一条判据红。',
      '先 `adb kill-server` 再重跑；仍不行就 `tasklist` 找出还活着的 adb.exe —— **只结束你自己起的那些**，别动别人占着的进程。',
    ])
  }
  const picked = pickDeviceSerial(listed, process.env.TUPOR_SERIAL)
  if (picked.error) {
    return die([
      ...picked.error,
      ...(listed.length === 0
        ? [
          '起一个（本机实测可用那条命令）：',
          '  "%LOCALAPPDATA%\\Android\\Sdk\\emulator\\emulator.exe" -avd Medium_Phone -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect',
          '别加 `-qemu -enable-kvm`：这台机器是 WHPX，加了会得到 "No accelerator found" 并立刻退出。',
          '然后 `adb wait-for-device`，等到 `adb shell getprop sys.boot_completed` 回 1。',
        ]
        : []),
    ])
  }
  const serial = picked.serial
  const withSerial = (...args) => run(['-s', serial, ...args], 'utf8').replace(/\r\n/g, '\n')
  const withSerialBuf = (...args) => run(['-s', serial, ...args], 'buffer')

  if (withSerial('shell', 'getprop', 'sys.boot_completed').trim() !== '1') {
    return die([`设备 ${serial} 还没启动完成（sys.boot_completed != 1）。等它起来再跑。`])
  }
  const apk = path.join(ROOT, ...APK_REL.split('/'))
  if (!fs.existsSync(apk)) {
    return die([
      `没有 apk：${APK_REL}`,
      '先构它（构建 JVM 必须 21，Capacitor 8 各模块写死 VERSION_21）：',
      '  cd apps/android/android && JAVA_HOME=<JDK21> ./gradlew assembleDebug -Dorg.gradle.java.home=<JDK21>',
      '（两个都要给：只给 -D 的话 gradlew 脚本自己会报 JAVA_HOME is not set；别把绝对路径写进仓库）',
    ])
  }
  withSerial('install', '-r', apk)
  return {
    dev: withSerial,
    devBuf: withSerialBuf,
    install: () => withSerial('install', '-r', apk),
    serial,
    sdk: Number(withSerial('shell', 'getprop', 'ro.build.version.sdk').trim()),
    apkSize: fs.statSync(apk).size,
    pkg,
  }
}

function httpJson(port, p) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, timeout: 4000 }, (res) => {
      let d = ''
      res.on('data', (c) => { d += c })
      res.on('end', () => {
        try { resolve(JSON.parse(d)) } catch { reject(new Error(`${p} 回来的不是 JSON：${d.slice(0, 120)}`)) }
      })
    })
    req.on('timeout', () => { req.destroy(new Error(`${p} 超时`)) })
    req.on('error', reject)
  })
}

/**
 * 一个设备会话：负责"起应用 → 连上 WebView → 求值 → force-stop → 再连"这套重复动作。
 *
 * 三条实测形状都在这里，不在调用方：
 *  · devtools socket 名**带 pid**，`am force-stop` 之后必须重新取；
 *  · `am start` 之后 page 目标立刻就在了，但那一刻文档还是空的（url 是根、标题空、
 *    `window.Capacitor` undefined）—— "连上了"不等于"桥在"，要重新 attach 直到桥出现，
 *    抱着旧 ws 重试等不来（page id 随导航变）；
 *  · `Runtime.evaluate` 页面级 ws 就够，不需要浏览器级。
 */
export class WebView {
  constructor(device, { hostPort = 9333 } = {}) {
    this.d = device
    this.hostPort = hostPort
    this.cdp = null
  }

  #pid() {
    const p = this.d.dev('shell', 'pidof', this.d.pkg).trim()
    if (!p) throw new Error(`${this.d.pkg} 没在跑（pidof 空）`)
    return Number(p.split(/\s+/)[0])
  }

  #socket() {
    const m = this.d.dev('shell', 'cat', '/proc/net/unix').match(/webview_devtools_remote_(\d+)/)
    if (!m) throw new Error('WebView 还没长出 devtools socket（只有 debug 包会开 WebContentsDebugging）')
    return `webview_devtools_remote_${m[1]}`
  }

  async #page() {
    const list = await httpJson(this.hostPort, '/json')
    const page = list.find((t) => t.type === 'page' && String(t.url).startsWith('https://localhost'))
    if (!page) throw new Error(`CDP 的 /json 里没有 SPA 的 page 目标，拿到的是：${list.map((t) => t.url).join(' , ')}`)
    return page
  }

  async #attachOnce() {
    // 先等应用真的在跑（pidof 有值），再等它的 devtools socket —— 顺序反了会拿着旧 pid 找新 socket。
    const pid = await retry(() => this.#pid(), 30, 500)
    const socket = await retry(() => this.#socket(), 30, 500)
    this.d.dev('forward', `tcp:${String(this.hostPort)}`, `localabstract:${socket}`)
    const page = await retry(() => this.#page(), 30, 500)
    const cdp = new Cdp(page.webSocketDebuggerUrl)
    await cdp.connect()
    await cdp.send('Runtime.enable')
    return { cdp, url: page.url, title: page.title, pid }
  }

  /** 连到"桥已经在"的那一帧。 */
  async attachReady() {
    this.close()
    let last
    for (let i = 0; i < 24; i += 1) {
      let a = null
      try {
        a = await this.#attachOnce()
        const ok = await a.cdp.evaluate('Boolean(globalThis.Capacitor && globalThis.Capacitor.Plugins)')
        if (ok) { this.cdp = a.cdp; this.info = a; return a }
        last = new Error(`桥还没长出来（url=${a.url} 标题「${a.title}」）`)
      } catch (e) { last = e }
      if (a?.cdp) a.cdp.close()
      await sleep(500)
    }
    throw last ?? new Error('attachReady 没成功')
  }

  /**
   * 打开应用之前先让屏幕醒着并保持（控制器在 Task 26c 复核时提上来的一条共用纪律）。
   *
   * 为什么这属于判据而不是排版：无头模拟器的屏幕会自己睡，而 WebView 在不可见时**不产 layout** ——
   * `document.body.innerText` 读回来是空串。现场是 `smoke:device-session` 那一格红：取证里
   * `token=len:291`、`me=200`、IndexedDB 那条行**确实在**（`idb.has:true`），只有屏幕上没有那行字 ——
   * 按当时那四枚证据只能分到「渲染断了」，而真相是**根本没在渲染**（数据到了，界面没画）。
   * 同一条坑 `smoke:alarms` 早就写在它文件头（等待期间 `svc power stayon true` + 过点后重新 attach），
   * 但只有它做了，另外两把没做 —— 所以只有那两把会偶红。放在这里，几把共用一份。
   */
  wake() {
    this.d.dev('shell', 'svc', 'power', 'stayon', 'true')
    this.d.dev('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP')
  }

  launch() {
    this.wake()
    this.d.dev('shell', 'am', 'start', `-n ${this.d.pkg}/.MainActivity`)
  }

  /**
   * 带一条深链启动。URL 里必然有 `&`（fragment 的分隔符），而 `adb shell` 是把参数拼成一条
   * 命令交给设备上的 `/system/bin/sh` —— 不整串引起来就会被 `&` 切成两段，症状是"深链没到"。
   * 不带 `-n`：让系统按 VIEW + BROWSABLE 过滤器解析到我们自己（写死组件名反而绕过了那条过滤器，
   * 而"过滤器配置对不对"正是这一格要验的东西之一）。
   */
  launchWithUrl(url) {
    this.wake()
    const quoted = `"${url.replace(/"/g, '\\"')}"`
    this.d.dev('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', quoted)
  }

  forceStop() {
    this.d.dev('shell', 'am', 'force-stop', this.d.pkg)
  }

  /** 读应用私有目录里的一个文件（`run-as` 只对 debuggable 包可用，release 包这口子是关的）。 */
  readPrivate(rel) {
    return this.d.devBuf('exec-out', 'run-as', this.d.pkg, 'cat', rel).toString('utf8')
  }

  close() {
    if (this.cdp) { this.cdp.close(); this.cdp = null }
    try { this.d.dev('forward', '--remove', `tcp:${String(this.hostPort)}`) } catch { /* 没转就不撤 */ }
  }
}

/** 最小 CDP 客户端：只用 Runtime.evaluate，页面级 ws 就够。 */
export class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.id = 0
    this.pending = new Map()
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl)
      this.ws.addEventListener('open', () => resolve())
      this.ws.addEventListener('error', () => reject(new Error(`连不上 ${this.wsUrl}`)))
      this.ws.addEventListener('message', (ev) => {
        let msg
        try { msg = JSON.parse(String(ev.data)) } catch { return }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { ok, fail } = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          if (msg.error) fail(new Error(`${msg.error.message ?? 'CDP 错误'}：${JSON.stringify(msg.error.data ?? {})}`))
          else ok(msg.result)
        }
      })
    })
  }

  send(method, params = {}) {
    this.id += 1
    const id = this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { ok: resolve, fail: reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(`页内求值抛了：${r.exceptionDetails.text ?? ''} ${JSON.stringify(r.exceptionDetails.exception ?? {})}`)
    return r.result.value
  }

  close() { try { this.ws.close() } catch { /* 已经断了就是断了 */ } }
}

/**
 * 在 WebView 里调一次插件，返回 `{ ok, value, message }` —— 失败不走异常，因为负例
 * **就是要**看它失败成什么样。注意 Capacitor 的 `call.reject()` 到 JS 侧是一个**对象**，
 * `String(e)` 只会得到 `[object Object]`，所以这里取 `e.message`。
 *
 * 表达式里只有字面量与 `JSON.stringify` 过的值，没有拼接进来的原始字符串 —— 这条通道
 * 能往页面里求值，别再给它加一次注入面。
 */
export async function callPlugin(cdp, plugin, method, arg) {
  const argSrc = arg === undefined ? '' : JSON.stringify(arg)
  return cdp.evaluate(`(async () => {
    const P = (globalThis.Capacitor && globalThis.Capacitor.Plugins) || null;
    if (!P) return { ok: false, message: 'window.Capacitor.Plugins 不存在：这根本不是原生壳' };
    const p = P[${JSON.stringify(plugin)}];
    if (!p) return { ok: false, message: 'Capacitor.Plugins 里没有 ' + ${JSON.stringify(plugin)} + '：插件名或注册位错了' };
    try {
      const v = await p[${JSON.stringify(method)}](${argSrc});
      return { ok: true, value: v === undefined ? null : v };
    } catch (e) {
      const m = (e && (e.message ?? e.errorMessage)) ?? String(e);
      return { ok: false, message: String(m), code: (e && e.code) ?? null };
    }
  })()`)
}
