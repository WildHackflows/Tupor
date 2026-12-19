#!/usr/bin/env node
// `smoke-android`（Task 28）—— apk 那几格的**编排器**：批4 已证的六格交给已有工具去证（spawn 它们、
// 收集它们自己打印的原话与退出码，一行判据都不重写），本刀只补 R-P3-ZZ-1 点名那五格真空白
// （离线可写 / 分享建任务 / 升级后首帧 / 端上时区 / 反向钉住没接厂商 Kit）。
//
// 跑法：`npm run smoke:android`（= `node --import tsx tools/smoke-android.mjs`）。
// 前置沿用 `requireDevice` / `requireFreePort` / `jdkOrDie` 那三枚探测（R-P3-ZZ-4：不许新写第四枚探测），
// 外加一格 `multi-device`（R-P3-ZZ-2：`adb devices` 多于一条 device 时当场非 0 —— 现在 `requireDevice`
// 自己也会拒（`pickDeviceSerial`，D4 修于 2026-12-19），这道前置保留是为了在 spawn 任何一把工具之前就给全下一步）。五种缺前置各给一句专属下一步、互不相同（`preconditionFailures` 是纯的、
// 有单测钉形状）。任何一格 FAIL ⇒ 非 0；缺前置 ⇒ 非 0 + 那一句下一步。**绝不 skip 成绿。**
//
// 三条硬约束（任务书 §0）：
//  · 本工具不管 AVD 生命周期，绝不 `adb emu kill` / 关模拟器 / 起第二台 / `adb reboot` / `adb uninstall`。
//  · 绝不碰 `127.0.0.1:4310`。自己起服务器栈前先 `requireFreePort`，跑完在 `finally` 里 `close()`。
//  · 阶段 A 的 alarms / device-session / widget 会各自绑构建期烤好的端口，必须**顺序跑**（spawn 一个等一个），
//    阶段 B 才轮到自己起 4510 那台服务器栈。顺序反了就是自己跟自己抢端口。
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { ROOT, say, die, sleep, requireDevice, WebView, callPlugin } from './webview-cdp.mjs'
import { APK_PATH, APK_REL, netPortBusy, requireFreePort, createApkBuilder, startServerStack, run as spawnRun } from './native-stack.mjs'
import { PENDING_KEY } from './deeplink-link.mjs'
import { GRIDS, VENDOR_PUSH_MARKERS, preconditionFailures } from './android-grids.mjs'

const PKG = 'top.wildcreator.tupor'
const STORE = 'TuporSecureStore'
const DEV_PORT = Number(process.env.TUPOR_DEVICE_API_PORT ?? 4510)
const DEVICE_BASE = `http://127.0.0.1:${String(DEV_PORT)}`
const WEBVIEW_ORIGIN = 'https://localhost'
const GRADLE_REL = path.join(ROOT, 'apps', 'android', 'android', 'app', 'build.gradle')
const SHARE_OUTBOX_REL = 'files/share-outbox.json'
const SNAPSHOT_REL = 'files/widget-snapshot.json'

/** 只在**前置闸门**里用：枚举 `adb devices` 的 device 行数，喂给纯函数 `preconditionFailures`。
 *  这不是"第四枚探测"（它不 print、不 exit、不给下一步）—— 下一步命令一律来自 `preconditionFailures`。
 *  与 `webview-cdp.mjs` 的 `resolveAdb` 同一枚候选序，但 TUPOR_ADB 一旦被显式设指错就按指错处理（不回退）。 */
function listAdbDevices() {
  const cands = []
  if (process.env.TUPOR_ADB) cands.push(process.env.TUPOR_ADB)
  else {
    for (const v of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
      if (process.env[v]) cands.push(path.join(process.env[v], 'platform-tools', 'adb.exe'))
    }
    if (process.env.LOCALAPPDATA) cands.push(path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe'))
  }
  let adb = null
  for (const c of cands) { if (c && fs.existsSync(c)) { adb = c; break } }
  if (adb === null) return null
  try {
    const out = execFileSync(adb, ['devices'], { encoding: 'utf8' }).replace(/\r\n/g, '\n')
    return out.split('\n').slice(1).map((l) => l.trim()).filter((l) => l.endsWith('\tdevice')).length
  } catch { return null }
}

/** spawn 一把已有冒烟：一次，不重跑。非 0 保留那把工具的原文。 */
function spawnTool(cmd) {
  const parts = cmd.split(' ')
  try {
    const out = spawnRun(parts[0], parts.slice(1), { maxBuffer: 64 * 1024 * 1024 })
    return { code: 0, out }
  } catch (e) {
    return { code: Number(e.status ?? 1), out: `${String(e.stdout ?? '')}\n${String(e.stderr ?? '')}` }
  }
}

/** 从一把工具自己打印的原文里挑出能定位具体判据的那几行（不是整份日志、也不是替它复述）。 */
function pickLines(text, matchers) {
  const lines = String(text).split('\n')
  const picked = []
  for (const m of matchers) {
    const hit = lines.find((l) => l.includes(m))
    if (hit !== undefined) picked.push(hit.trim())
  }
  return picked
}

// 每把工具格：从它自己打印的 ✓ 行里取哪几行当凭证（对应 `android-grids.mjs` 的 evidence）。
const TOOL_EVIDENCE = {
  'secure-store': ['✓ 3', '✓ 5', 'OK  TuporSecureStore'],
  'deeplink': ['✓ 8', '✓ 9', 'OK  深链交接'],
  'device-session': ['✓ 4', '✓ 6', '✓ 7', 'OK  整条登录链'],
  'alarms': ['✓ 3', '✓ 5', '✓ 8', 'OK  端上闹钟'],
  'widget': ['✓ 2', '✓ 3', 'OK  小组件跨进程'],
}

const results = []
const record = (id, status, evidenceLines) => {
  results.push({ id, status, evidence: evidenceLines })
  say(`${status} ${id}`)
  for (const l of evidenceLines) say(`    ${l}`)
}

async function main() {
  /* ---------- 前置闸门（纯函数给判据，全绿才往下） ---------- */
  // CDP 那一侧的每一次 evaluate 都要有上界（本仓先例：`smoke-alarms` 给每个插件调用配 30s 硬超时）。
  // 理由不是"防御性"，是本轮实测到的：阶段 B 有一格在 `evaluate` 上永久挂住（页面已经把 ws 连接留着但不回包），
  // CPU 读数一动不动、日志不再长 —— 那种沉默比一条具名红危险得多，跑的人会以为它还在动。
  // 挂在编排器这一侧（不动 `webview-cdp.mjs`，那五把冒烟共用它，改了就要全量重验）。
  const EVAL_TIMEOUT_MS = Number(process.env.TUPOR_ANDROID_EVAL_MS ?? 30_000)
  function guard(target) {
    // `attachReady()` 交回来的是**那一页的信息对象**（`{cdp,url,title,…}`），不是 cdp 本身。
    // 上一版直接对它就 `.evaluate.bind` ⇒ 四格当场红在 "Cannot read properties of undefined (reading 'bind')"。
    // 这里两种形状都吃，并且**原样返回传进来的那个东西**，不改变任何调用点的形状。
    const cdp = typeof target?.evaluate === 'function' ? target : target?.cdp
    if (cdp === null || cdp === undefined) {
      throw new Error(`guard() 拿到的东西里没有可调用 evaluate 的那枚对象 —— 传进来的形状变了：${JSON.stringify(Object.keys(Object(target)))}`)
    }
    if (cdp.__guarded === true) return target
    const orig = cdp.evaluate.bind(cdp)
    cdp.evaluate = (expr) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`CDP evaluate 超过 ${String(Math.round(EVAL_TIMEOUT_MS / 1000))}s 没回包（表达式：${String(expr).slice(0, 70)}…）`
          + '—— 页面那条 ws 还在但不应答；这一格的判据到此为止，红得有名，不再把终端挂住'))
      }, EVAL_TIMEOUT_MS)
      orig(expr).then(resolve, reject).finally(() => clearTimeout(timer))
    })
    cdp.__guarded = true
    return target
  }
  const listed = listAdbDevices()
  // 子集跑（只给开发期定位用，**永远不算通过**）：`TUPOR_ANDROID_GRIDS=share-send,offline-write npm run smoke:android`
  // 名单外的格子根本不被调用，汇总里点名未跑哪几格，退出码一律 2 —— 因为这台工具的出口判据是"十一格全绿 + 两次同数"，
  // 跑一半就退 0 等于把 skip 成绿从工具里做出来。
  const ONLY = String(process.env.TUPOR_ANDROID_GRIDS ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '')
  const want = (id) => ONLY.length === 0 || ONLY.includes(id)
  if (ONLY.length > 0) say(`  ⚠ 子集模式（TUPOR_ANDROID_GRIDS=${ONLY.join(',')}）：这一趟的结论**不能当出口凭证**，退出码固定 2`)

  // 硬看门狗：这台编排器一次要串 6 把工具 + 5 格原生，任何一步永久卡住都必须是**响的**，不能是把终端挂在那儿。
  // （2026-10-11 实测：阶段 B 里有一格卡住 30 分钟以上，CPU 读数一动不动，日志也不再长 —— 那种"沉默的挂起"
  //  比一条具名红危险得多：跑的人会以为它还在动。）判据是"到点就打印此刻已记到第几格并退 1"，不改任何格的判定。
  const HARD_LIMIT_MS = Number(process.env.TUPOR_ANDROID_LIMIT_MS ?? 20 * 60 * 1000)
  const watchdog = setTimeout(() => {
    console.error(`\nFAIL watchdog · 超过 ${String(Math.round(HARD_LIMIT_MS / 1000))}s 没有跑完：已记录 ${String(results.length)} 格（${results.map((r) => `${r.id}:${r.status}`).join(', ') || '一格都没记上'}）`)
    console.error('    没记录上的那一格就是卡住的那一格。单独复跑它：TUPOR_ANDROID_GRIDS=<那格的 id> npm run smoke:android')
    console.error('    不许把这一趟当成"跑过"：缺格按未收，绝不 skip 成绿。')
    process.exitCode = 1
    process.exit(1)
  }, HARD_LIMIT_MS)
  watchdog.unref?.()

  const facts = {
    listedDevices: listed === null ? 0 : listed,
    apkExists: fs.existsSync(APK_PATH),
    jdkSet: Boolean(process.env.TUPOR_JDK_HOME || process.env.JAVA_HOME),
    portBusy: (await netPortBusy(DEV_PORT)) !== null,
  }
  const fails = preconditionFailures(facts)
  if (fails.length > 0) {
    for (const f of fails) {
      say(`FAIL preflight · ${f.code}`)
      for (const s of f.nextSteps) say(`    ${s}`)
    }
    die([`缺前置（${fails.map((f) => f.code).join(' / ')}）：非 0 退出，绝不 skip 成绿。`])
  }

  /* ---------- 格 apk-install：不 spawn，编排器自己调 requireDevice ---------- */
  const device = requireDevice(PKG)
  say(`  requireDevice → serial=${device.serial} API=${device.sdk}，apk=${device.apkSize.toLocaleString('en-US')} 字节（${APK_REL}，install -r 已在其中跑过）`)
  record('apk-install', 'PASS', [
    `requireDevice 返回 serial=${device.serial}（API ${device.sdk}）· apk=${device.apkSize.toLocaleString('en-US')} 字节 · install -r 成功`,
  ])

  /* ---------- 阶段 A：按 GRIDS 顺序 spawn 那五把已有工具（同步等待，一次只允许一个占端口） ---------- */
  for (const g of GRIDS) {
    if (g.kind !== 'tool' || g.cmd === null || !want(g.id)) continue
    say(`  spawn ${g.cmd} …`)
    const r = spawnTool(g.cmd)
    const picked = pickLines(r.out, TOOL_EVIDENCE[g.id] ?? [])
    if (r.code === 0 && picked.length > 0) {
      record(g.id, 'PASS', picked)
    } else {
      const tail = String(r.out).split('\n').map((l) => l.trim()).filter(Boolean).slice(-12)
      record(g.id, 'FAIL', [`退出码 ${String(r.code)}（期望 0）；那把工具原文尾部：`, ...tail])
    }
  }

  /* ---------- 阶段 B：编排器自己的五格 native（此刻才有资格起 4510 那台服务器栈） ---------- */
  await requireFreePort(DEV_PORT, 'smoke:android')
  const builder = createApkBuilder(device)
  const built = builder.build({ apiBase: DEVICE_BASE, loosen: true })
  say(`  带临时明文许可 + 烤 ${DEVICE_BASE} 的 apk：${built.apkSize.toLocaleString('en-US')} 字节，tracked 两份文件已字节级还原`)
  device.dev('reverse', `tcp:${String(DEV_PORT)}`, `tcp:${String(DEV_PORT)}`)
  const stack = await startServerStack({ port: DEV_PORT, dataDirPrefix: 'tupor-smoke-android', allowedOrigins: WEBVIEW_ORIGIN })
  const { mock, db } = stack
  let needsWash = true
  const closeAll = async () => {
    try { device.dev('reverse', '--remove', `tcp:${String(DEV_PORT)}`) } catch { /* 没转成就不撤 */ }
    await stack.close()
    if (needsWash) {
      needsWash = false
      try { builder.wash() }
      catch (e) { console.error(`把产物洗回与树一致的那次构建失败了：盘上那份 apk 仍带着临时明文许可，别信它 —— ${String(e instanceof Error ? e.message : e)}`) }
    }
  }

  try {
    // 共享的登录脚手架：擦白纸 → 起应用 → 真 token 深链 → 走到 /today。返回 {web, cdp, login}。
    const seedNonce = () => `smoke-android-nonce-${Date.now().toString(36)}-padpad`
    async function exchange() {
      const login = await fetch(`${DEVICE_BASE}/api/sso/exchange`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: mock.codeFor('u_alice'), platform: 'android', app_version: 'smoke' }),
      }).then((r) => r.json())
      assert.ok(typeof login.access_token === 'string' && login.access_token.split('.').length === 3,
        `服务器没给出三段式 access_token：${JSON.stringify(login).slice(0, 160)}`)
      return login
    }
    async function freshLogin(web) {
      device.dev('shell', 'pm', 'clear', PKG)
      web.launch()
      const a = guard(await web.attachReady())
      const login = await exchange()
      const nonce = seedNonce()
      const seed = await callPlugin(a.cdp, STORE, 'set', { key: PENDING_KEY, value: nonce })
      assert.ok(seed.ok, `种 pending 编号这一步这座桥不肯写：${JSON.stringify(seed)}`)
      const back = await callPlugin(a.cdp, STORE, 'get', { key: PENDING_KEY })
      assert.equal(back.value?.value, nonce, '种下去的编号读不回来')
      const fragment = new URLSearchParams({
        access_token: login.access_token, refresh_token: login.refresh_token,
        expires_in: String(login.expires_in), state: nonce,
      })
      device.dev('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', `"tupor://auth#${fragment.toString()}"`)
      for (let i = 0; i < 60; i += 1) {
        if (await a.cdp.evaluate('location.pathname') === '/today') break
        await sleep(500)
      }
      assert.equal(await a.cdp.evaluate('location.pathname'), '/today', '注入深链之后没走到 /today（登录没成）')
      return { cdp: a.cdp, login }
    }
    const navigateTo = async (web, cdpHolder, pathName, selector) => {
      let cur = cdpHolder.cdp
      for (let r = 0; r < 10; r += 1) {
        try { await cur.evaluate(`location.href = ${JSON.stringify(pathName)}`) } catch { /* 换页会弄断这条 ws */ }
        const re = guard(await web.attachReady())
        cur = re.cdp
        for (let i = 0; i < 8; i += 1) {
          if (await re.cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)) { cdpHolder.cdp = re.cdp; return re.cdp }
          await sleep(500)
        }
        if (r === 3) { web.forceStop(); web.launch() }
      }
      cdpHolder.cdp = cur
      throw new Error(`${pathName} 这一屏没等到 ${selector}`)
    }
    const readTasksFromIdb = (cdp, title) => cdp.evaluate(`(async () => {
      const dbs = await indexedDB.databases()
      const one = dbs.filter((d)=>String(d.name).indexOf('tupor')===0)[0]
      if (!one) return { err: '设备上没有 tupor-* 库' }
      return await new Promise((done)=>{ const rq=indexedDB.open(one.name)
        rq.onerror=()=>done({err:String(rq.error)})
        rq.onsuccess=()=>{ const h=rq.result
          if(!h.objectStoreNames.contains('tasks')){h.close();done({err:'没有 tasks store'});return}
          const all=h.transaction('tasks').objectStore('tasks').getAll()
          all.onsuccess=()=>{h.close();done({rows:(all.result||[]).length, has:(all.result||[]).some((t)=>String(t&&t.title).indexOf(${JSON.stringify(title)})>-1)})}
          all.onerror=()=>{h.close();done({err:'getAll 失败'})} } })
    })()`)
    const readPrivateJson = (rel) => {
      try {
        const buf = device.devBuf('exec-out', 'run-as', PKG, 'cat', rel).toString('utf8')
        return { raw: buf, parsed: JSON.parse(buf) }
      } catch (e) { return { raw: null, err: String(e instanceof Error ? e.message : e) } }
    }

    /**
     * 分享那一屏的"点完之后到底发生了什么"：路径 + 四句提示文本 + 屏上有没有那条标题。
     * 为什么值得单独一枚：`done` 读回空串本身**不说明是哪一个失败** —— 可能是 `addTask` 抛了（`share-error` 有字）、
     * 可能是判了重复（`share-duplicate`）、可能是这一屏被路由换走了（pathname 变了）、
     * 也可能是它其实成功了只是组件卸载快（屏上已经有那条标题 / 服务器库里已经有那一行）。
     * 2026-10-11 这一格连着两次红在"读回空串"上，就是因为没有这份现场。
     */
    async function shareScene(cdp) {
      return String(await cdp.evaluate(`(() => {
        const t = (s) => { const el = document.querySelector(s); return el === null ? null : (el.textContent ?? '').trim() }
        const body = document.body ? (document.body.innerText ?? '') : ''
        return JSON.stringify({ 路径: location.pathname, 提示: t('[data-test="share-done"]'), 错误: t('[data-test="share-error"]'),
          重复: t('[data-test="share-duplicate"]'), 待准备: t('[data-test="share-pending"]'),
          屏上还有分享屏: Boolean(document.querySelector('[data-test="share-preview"]')),
          屏上是空态: Boolean(document.querySelector('[data-test="share-empty"]')) })
      })()`))
    }

    /* ---------- 格 offline-write：断网也能记 ---------- */
    if (want('offline-write')) try {
      const web = new WebView(device, { hostPort: 9337 })
      const holder = { cdp: null }
      const TITLE = `离线可写 ${Date.now().toString(36)}`
      let netOff = false
      const setNet = (on) => {
        device.dev('shell', 'svc', 'wifi', on ? 'enable' : 'disable')
        device.dev('shell', 'svc', 'data', on ? 'enable' : 'disable')
        netOff = !on
      }
      try {
        await freshLogin(web)
        holder.cdp = (await navigateTo(web, holder, '/settings', '[data-action="sync-now"]'))
        await holder.cdp.evaluate('document.querySelector(\'[data-action="sync-now"]\').click()')
        await sleep(2500)
        setNet(false)
        web.close()
        device.dev('shell', 'am', 'force-stop', PKG)
        await sleep(1200)
        web.launch()
        const cold = guard(await web.attachReady())
        holder.cdp = cold.cdp
        for (let i = 0; i < 40; i += 1) { if (await holder.cdp.evaluate('location.pathname') === '/today') break; await sleep(500) }
        const inbox = await navigateTo(web, holder, '/inbox', '[data-test="quick-add"]')
        await inbox.evaluate(`(() => { const el = document.querySelector('[data-test="quick-add"]')
          el.value = ${JSON.stringify(TITLE)}
          el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
        await sleep(300)
        await inbox.evaluate(`(() => { const el = document.querySelector('[data-test="quick-add"]')
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })) })()`)
        let shown = ''
        for (let i = 0; i < 30; i += 1) {
          shown = String(await inbox.evaluate('document.body.innerText'))
          if (shown.includes(TITLE)) break
          await sleep(500)
        }
        assert.ok(shown.includes(TITLE), `断网冷启新建的那条没在界面上出现：屏幕上没有「${TITLE}」`)
        const idbOffline = await readTasksFromIdb(inbox, TITLE)
        assert.ok(idbOffline.has === true, `断网新建的那条不在设备 IndexedDB 里：${JSON.stringify(idbOffline)}`)
        setNet(true)
        let serverRow = 0
        for (let i = 0; i < 40; i += 1) {
          serverRow = db.prepare('SELECT COUNT(*) c FROM tasks WHERE title = ?').get(TITLE).c
          if (serverRow >= 1) break
          await sleep(500)
        }
        assert.equal(serverRow, 1, `恢复网络同步一轮后，服务器库里没有那一行（离线写没被推上来）：count=${String(serverRow)}`)
        record('offline-write', 'PASS', [
          `断网 force-stop 冷启后界面仍显示「${TITLE}」且 IndexedDB 有它（rows=${String(idbOffline.rows)}）`,
          `恢复网络同步一轮后服务器库 SELECT 到那一行 count=${String(serverRow)}`,
        ])
        web.close()
      } finally {
        if (netOff) setNet(true)
      }
    } catch (e) {
      record('offline-write', 'FAIL', [String(e instanceof Error ? e.message : e)])
    }

    /* ---------- 格 share-send：分享建任务 ---------- */
    if (want('share-send')) try {
      const web = new WebView(device, { hostPort: 9336 })
      const holder = { cdp: null }
      const SENT = `分享建任务测试 ${Date.now().toString(36)} 🚀`
      await freshLogin(web)
      // 先建好收集箱载体清单（确认屏要落进它）。
      await navigateTo(web, holder, '/inbox', '[data-test="quick-add"]')
      // 触发 SEND intent 落到 .ShareActivity：只追加写 outbox（settle 之后才发网络，这是既有语义）。
      // 键必须是 **`android.intent.extra.TEXT`（TEXT 全大写）** —— 那才是 `Intent.EXTRA_TEXT` 的真实字面值。
      // 本轮在这上面栽过 40 分钟：小写的 `android.intent.extra.text` 也是一枚**合法的、能被 am 送达的键**，
      // `am start` 会报告 `(has extras)`，`getExtras().size()` 回 1，`keySet()` 打出来的字符串看着完全一样，
      // 而应用侧 `getStringExtra(Intent.EXTRA_TEXT)` 读到 null ⇒ 表现为"原生根本没写文件"，
      // 于是我把四种读法、四种引号写法、`size()` 逼 unparcel、`setClassLoader` 全都试了一遍 —— 真凶是拼写。
      // 现在这条拼写由 `apps/web/test/share-activity-literals.test.ts` 两边同时钉住（Java 用常量、工具用真实值）。
      device.dev('shell', `am start -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT "${SENT}" -n ${PKG}/.ShareActivity`)
      let outboxKeys = null
      // 那份 outbox 是**过路文件**：应用一被拉起来，JS 侧的 drain 就把条目认领进 `pendingShares` 并划掉（Task 27 的既有语义）。
      // 所以"文件里读不读得到"只能当额外凭证，**硬判据走后果**（确认屏上就是那条原文 → 点确认 → 服务器真多一行）。
      // 这一格 2026-10-11 第一次跑红时判据写在文件上，于是 `ShareActivity` 读不到 extras 那条**真缺陷**与
      // "文件已被 drain 划走"这两种病混成同一种红 —— 断后果之后两者才分得开（红的时候屏上读到什么会打出来）。
      for (let i = 0; i < 12; i += 1) {
        const rj = readPrivateJson(SHARE_OUTBOX_REL)
        const hit = Array.isArray(rj.parsed) ? rj.parsed.find((e) => String(e.text).includes(SENT)) : null
        if (hit) { outboxKeys = Object.keys(hit).sort(); break }
        await sleep(250)
      }
      if (outboxKeys !== null) {
        assert.deepEqual(outboxKeys, ['id', 'received_at', 'text', 'title', 'url'],
          `outbox 那条的字段名与 core ShareOutboxEntry 不同源：${JSON.stringify(outboxKeys)}`)
      }
      // 然后**冷启一次应用** —— 这不是为了凑判据，是这一条链本来的形状：drain 只有两个触发口
      // （`stores/data.ts` 轮末链尾那一刀，与 `main.ts` 冷启动那一脚），而 `.ShareActivity` 只是把**已经活着**的
      // MainActivity 拉到前台（`onNewIntent`，JS 不重启）。2026-10-11 run1 的红就是这一格让应用留在前台等 20s，
      // 结果没有任何一轮去读那份文件 —— 症状与"原生没写"一模一样，所以两种病都得能各自点名（红的时候会把
      // 停在哪个路径、屏上读到什么、以及原生那句 `share received` 一起打出来）。
      web.forceStop()
      await sleep(700)
      web.launch()
      const st = guard(await web.attachReady())
      holder.cdp = st.cdp
      let previewText = ''
      for (let i = 0; i < 40; i += 1) {
        previewText = String(await holder.cdp.evaluate(`document.querySelector('[data-test="share-preview"]')?.innerText ?? ''`))
        if (previewText.includes(SENT)) break
        await sleep(500)
      }
      // 红的时候把**原生那一侧**的取证一起打出来：这样"原生没写"（TuporShare 一句都没有、或 textLength=-1）
      // 与"写了但没人读"（有 share received 且 textLength>0，屏上却是别的）两种病一眼分得开。
      const nativeEvidence = device.dev('shell', 'logcat', '-d', '-s', 'TuporShare')
        .split('\n').filter((l) => l.includes('TuporShare')).slice(-3).join(' ⏎ ')
      assert.ok(previewText.includes(SENT),
        `SEND 之后确认屏里没有那条分享原文（屏上读到「${previewText.replace(/\s+/g, ' ').slice(0, 90)}」，`
        + `停在 ${String(await holder.cdp.evaluate('location.pathname'))}；原生侧 TuporShare 最近三行「${nativeEvidence || '(一句都没有 ⇒ 原生根本没收到或没写)'}」）`)
      // 等到那枚按钮**真的可点**再动。`canConfirm` 有四道门（有内容 / 不忙 / 没重复 / 有目标清单 / 有标题），
      // 而目标清单是 `onMounted` 里 `ensureInboxList()` 补的 —— 上一版看到预览文字就立刻点，
      // 赶上那一发还没回来时点到的是 `disabled` 的按钮，`done` 永远是空串，红得像"确认流程坏了"。
      let enabled = false
      for (let i = 0; i < 40; i += 1) {
        enabled = await holder.cdp.evaluate(`(() => { const b = document.querySelector('[data-action="confirm-share"]')
          return Boolean(b) && b.disabled === false })()`)
        if (enabled) break
        await sleep(500)
      }
      const gates = String(await holder.cdp.evaluate(`(() => { const t = (s) => document.querySelector(s)?.textContent ?? ''
        return JSON.stringify({ 错误: t('[data-test="share-error"]'), 重复: t('[data-test="share-duplicate"]'),
          待准备: t('[data-test="share-pending"]'), 目标清单: t('[data-test="share-target-list"]') }) })()`))
      assert.ok(enabled, `确认按钮始终不可点，canConfirm 的四道门里有一道没开：${gates}`)
      await holder.cdp.evaluate('document.querySelector(\'[data-action="confirm-share"]\').click()')
      let done = ''
      for (let i = 0; i < 30; i += 1) {
        done = String(await holder.cdp.evaluate(`document.querySelector('[data-test="share-done"]')?.textContent ?? ''`))
        if (done.includes('已加到')) break
        await sleep(500)
      }
      assert.match(done, /已加到/, `点确认后没有出现「已加到…」那句。点完之后的现场：${await shareScene(holder.cdp)}`)
      // 确认之后 settle，服务器侧应多一行（标题走三级退路：正文第一行）。
      let serverRow = 0
      for (let i = 0; i < 40; i += 1) {
        serverRow = db.prepare('SELECT COUNT(*) c FROM tasks WHERE title LIKE ?').get(`%${SENT.split(' ')[0]}%`).c
        if (serverRow >= 1) break
        await sleep(500)
      }
      assert.ok(serverRow >= 1, `确认之后服务器库里没有那一行（settle 之后才该发网络）：count=${String(serverRow)}`)
      record('share-send', 'PASS', [
        outboxKeys === null
          ? 'outbox 那份文件被应用自己的 drain 认领划走了（过路文件，正常）→ 硬判据走后果'
          : `outbox 追加一条，字段名逐字同 core ShareOutboxEntry：[${outboxKeys.join(', ')}]，text 含分享原文`,
        `确认屏里就是那条原文 → 点确认得到「${done}」→ 服务器库该条 count=${String(serverRow)}`,
      ])
      web.close()
    } catch (e) {
      record('share-send', 'FAIL', [String(e instanceof Error ? e.message : e)])
    }

    /* ---------- 格 upgrade-first-frame：升级安装后首帧不注册 SW 且有内容 ---------- */
    if (want('upgrade-first-frame')) try {
      const web = new WebView(device, { hostPort: 9335 })
      device.dev('install', '-r', '-d', APK_PATH)
      device.dev('install', '-r', '-d', APK_PATH)
      device.dev('shell', 'am', 'force-stop', PKG)
      await sleep(800)
      web.launch()
      const a = guard(await web.attachReady())
      const regCount = await a.cdp.evaluate('(async () => (await navigator.serviceWorker.getRegistrations()).length)()')
      // 轮询到首屏真画出内容为止（无头模拟器的 WebView 偶发"数据到了但没 layout" —— `smoke:device-session`
      // 那格 2026-10-10 红过的同一族）。红的时候顺手记一条 `document.visibilityState`（控制器正在查的欠账，
      // 多一条读数是白捡的：把"根本没在渲染"与"渲染了但这一屏空"分开）。
      let firstFrame = ''
      for (let i = 0; i < 40; i += 1) {
        firstFrame = String(await a.cdp.evaluate('document.body ? document.body.innerText : ""'))
        if (firstFrame.replace(/\s+/g, '').length > 0) break
        await sleep(500)
      }
      const visibility = await a.cdp.evaluate('document.visibilityState')
      assert.equal(regCount, 0, `升级安装后 getRegistrations() 不是 0（apk 里注册了离线缓存，与 R-P3-Z2 相反）：${String(regCount)}`)
      assert.ok(firstFrame.replace(/\s+/g, '').length > 0, `升级安装后首屏没有内容（document.body.innerText 为空；visibilityState=${String(visibility)}）`)
      record('upgrade-first-frame', 'PASS', [
        `盘上 apk install -r -d 两次（第二次即升级安装，保留数据）后冷启一次：getRegistrations()=${String(regCount)}、首屏 innerText 非空（visibilityState=${String(visibility)}，${firstFrame.replace(/\s+/g, ' ').slice(0, 60)}…）`,
      ])
      web.close()
    } catch (e) {
      record('upgrade-first-frame', 'FAIL', [String(e instanceof Error ? e.message : e)])
    }

    /* ---------- 格 timezone-on-device：设备读数（若不被认可）那句出现、可改、快照 timezone 跟着变 ---------- */
    if (want('timezone-on-device')) try {
      const web = new WebView(device, { hostPort: 9334 })
      const holder = { cdp: null }
      const NEW_TZ = 'America/New_York'
      await freshLogin(web)
      const settings = await navigateTo(web, holder, '/settings', '[data-test="account-tz"]')
      // 设备读数现取：这台模拟器的 WebView 从 `+00:00` 变成了 `GMT`（合法 IANA 名），
      // 于是产品**不该**再显示"不被认可是时区名"那句。判据跟着读数走，不把环境变化当产品回归。
      const reading = String(await settings.evaluate('Intl.DateTimeFormat().resolvedOptions().timeZone'))
      const canonical = /^(?:[A-Za-z_]+(?:\/[A-Za-z0-9_+\-]+)+|UTC|GMT)$/.test(reading)
      const rejected = String(await settings.evaluate(`document.querySelector('[data-test="tz-device-rejected"]')?.textContent ?? ''`))
      if (canonical) {
        assert.equal(rejected, '', `设备读数是合法 IANA 名（${reading}），设置页不该出现「不被认可」那句`)
      } else {
        assert.match(rejected, /不被认可是时区名/, `设备读数（${reading}）不被认可时，设置页那句话没出现`)
      }
      // 只走设置页改账号时区（不预置 DB、不再整页导航）：整页重载会让 wire 按设备读数再上报一次，
      // 把刚改好的值覆盖回去 —— 与 smoke-widget 2026-11-07 修的是同一个顺序坑。
      await settings.evaluate(`(() => { const sel = document.querySelector('[data-test="tz-select"]')
        const inp = document.querySelector('[data-test="tz-input"]')
        const el = sel ?? inp
        el.value = ${JSON.stringify(NEW_TZ)}
        el.dispatchEvent(new Event(sel ? 'change' : 'input', { bubbles: true })) })()`)
      await sleep(300)
      await settings.evaluate(`document.querySelector('[data-action="save-timezone"]').click()`)
      let saved = ''
      for (let i = 0; i < 30; i += 1) {
        saved = String(await settings.evaluate(`document.querySelector('[data-test="tz-saved"]')?.textContent ?? ''`))
        if (saved.includes('重算')) break
        await sleep(500)
      }
      assert.match(saved, /重算/, `改时区之后没有出现「已按 … 重算」那句：读回「${saved}」`)
      // 先删旧快照再点同步：`readPrivateJson` 只看文件内容，不删就会把上一份当成这一轮写出的。
      device.dev('shell', `run-as ${PKG} sh -c "rm -f ${SNAPSHOT_REL}"`)
      await settings.evaluate(`document.querySelector('[data-action="sync-now"]')?.click?.()`)
      let snapTz = null
      for (let i = 0; i < 40; i += 1) {
        const rj = readPrivateJson(SNAPSHOT_REL)
        if (rj.parsed && rj.parsed.timezone === NEW_TZ) { snapTz = rj.parsed.timezone; break }
        await sleep(500)
      }
      assert.equal(snapTz, NEW_TZ, `改完账号时区后，小组件快照 files/widget-snapshot.json 里的 timezone 没跟着变成 ${NEW_TZ}`)
      record('timezone-on-device', 'PASS', [
        canonical
          ? `设备读数是合法 IANA 名「${reading}」，设置页不显示「不被认可」那句（环境已变，判据跟着读数走）`
          : `设置页出现那句「不被认可是时区名」（设备 ${reading}）`,
        `改成 ${NEW_TZ} 并保存（「${saved.trim()}」）；files/widget-snapshot.json 的 timezone=${snapTz}`,
      ])
      web.close()
    } catch (e) {
      record('timezone-on-device', 'FAIL', [String(e instanceof Error ? e.message : e)])
    }

    /* ---------- 格 no-vendor-kit：读产物，不读配置 ---------- */
    if (want('no-vendor-kit')) try {
      const merged = builder.mergedManifest()
      assert.ok(merged !== null, `读不到这一次构建的 merged manifest（${APK_REL} 的中间产物）—— 这一格只能不验`)
      const gradle = fs.readFileSync(GRADLE_REL, 'utf8')
      const offenders = []
      for (const m of VENDOR_PUSH_MARKERS) {
        if (merged.text.includes(m)) offenders.push(`merged-manifest:${m}`)
        if (gradle.includes(m)) offenders.push(`build.gradle:${m}`)
      }
      assert.equal(offenders.length, 0, `产物里出现厂商 / FCM Kit 前缀（判据写"产物里没有"，不是"配置里没开"）：${offenders.join(', ')}`)
      // 另一半：**那把开关必须在盘上不存在**。`app/build.gradle` 末段是 Capacitor 模板自带的
      // `try { def s = file('google-services.json'); if (s.text) { apply plugin: 'com.google.gms.google-services' } }` ——
      // 也就是说有人往工程里扔一枚 `google-services.json`，google-services 插件就会**真的被 apply**，
      // FCM 的 service/permission/meta-data 从此静默进产物，而上面那些前缀才会跟着出现。
      // 所以这一格先钉开关不在（源码级同一件事由 `apps/web/test/manifest-transport-guard.test.ts` 守着，两边同源）。
      const switchFile = path.join(ROOT, 'apps', 'android', 'android', 'app', 'google-services.json')
      assert.ok(!fs.existsSync(switchFile),
        `出现 google-services.json：那段条件 apply 会真的 apply（本期硬约束是"一个厂商 Kit 都不接"）`)
      assert.ok(gradle.includes("file('google-services.json')"),
        '阳性对照断了 —— app/build.gradle 里那段条件 apply 不见了，上面那条"开关不在"就变成空话')
      record('no-vendor-kit', 'PASS', [
        `这一次构建的 merged manifest 与 apps/android/android/app/build.gradle 依赖名单都不含 ${String(VENDOR_PUSH_MARKERS.length)} 枚前缀（${VENDOR_PUSH_MARKERS.join(' / ')}）`,
        `且那把开关 google-services.json 不在盘上（条件 apply 没被触发，阳性对照：那段 apply 确实住在 build.gradle 里）`,
      ])
    } catch (e) {
      record('no-vendor-kit', 'FAIL', [String(e instanceof Error ? e.message : e)])
    }
  } finally {
    await closeAll()
  }

  /* ---------- 汇总 ---------- */
  clearTimeout(watchdog)
  const failed = results.filter((r) => r.status !== 'PASS')
  say('')
  say('──── smoke:android 汇总（十一格）────')
  for (const r of results) say(`${r.status}  ${r.id}`)
  say(`${String(results.length - failed.length)}/${String(GRIDS.length)} 格 PASS`)
  if (ONLY.length > 0) {
    const missing = GRIDS.filter((g) => !results.some((r) => r.id === g.id)).map((g) => g.id)
    say(`子集模式：未跑 ${String(missing.length)} 格（${missing.join(' ') || '-'}）—— 这一趟不作出口凭证`)
    clearTimeout(watchdog)
    process.exit(2)
  }
  if (results.length !== GRIDS.length) {
    say(`FAIL 只落了 ${String(results.length)} 格（名单有 ${String(GRIDS.length)} 格）—— 缺格按未收，绝不 skip 成绿`)
    process.exit(1)
  }
  if (failed.length > 0) {
    say(`FAIL ${String(failed.length)} 格红：${failed.map((f) => f.id).join(', ')}`)
    process.exit(1)
  }
  say('OK  smoke:android 十一格全绿')
  process.exit(0)
}

main().catch((e) => { die([`smoke-android 抛出（未落进任何一格的早退）：${String(e instanceof Error ? e.stack ?? e.message : e)}`]) })
