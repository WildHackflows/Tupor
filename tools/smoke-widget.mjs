#!/usr/bin/env node
// 小组件跨进程只读快照的常设实证（P3 批4 / Task 26c，R-P3-1 的验收格）。
// 跑法：`npm run smoke:widget`（= `node --import tsx tools/smoke-widget.mjs`；要 tsx 是因为它直接
// import `packages/core` 的 `todayTasks` —— 工具自己算的那份"今天"必须与设备写出的用同一枚函数）。
//
// 它证明的正是那份裁决的另一半：**JS 写出的文件，小组件那侧真的读到了**。
// 读不到就是裁决错了（spec §3 原话）—— 此时改裁决，不改判据。
//
// 九格（编号按任务书 §3；执行顺序里 ⑧⑨ 对调了，先验路由后果再登出，判据本身没动）：
//   ① 这一次构建的 merged manifest 里 receiver 与 @xml/widget_today_info 都在（不是源清单）。
//   ② 深链登录 + 一轮同步 ⇒ `run-as cat files/widget-snapshot.json` 读得出那份 JSON；
//      `today` 的**逐行 id 序列**与工具用 core.todayTasks 从服务器行现算的一致（内容级，不是体积；
//      条数、id、timezone 全部现取，一个数字都不写死），且 timezone == 账号时区（不是设备的 GMT）。
//   ③ 触发刷新广播 ⇒ logcat 的 TuporWidget 行：条数与逐行 id == 文件里那一份。**R-P3-1 的验收格。**
//   ④ 文件改成坏 JSON ⇒ 再触发：那行说的是降级那一句，进程还在（logcat + 进程读数，不许"没看到异常"）。
//   ⑤ 文件删掉 ⇒ 触发 ⇒ 同一句降级，日志条数为 0。
//   ⑥ 那行的点击 URI：日志里的 uri == tupor://task/<文件第一行的 id>（逐字符相等）。
//   ⑦ 服务端把第一条改成墓碑 → 同步 → 再触发 ⇒ 那一行从**文件与日志一起**消失（条数对账再来一次）。
//   ⑧ `tupor://task/<id>` 落到应用里：路由后果（走到那条任务所在清单屏并把那一行标出来）——
//      小组件点行的那条腿在设备上的真形（无头模拟器点不了桌面像素，点的是同一枚 PendingIntent
//      承载的 intent：`am start -a VIEW -d <同一串>`）。跨引擎形状（host='auth' 类与 host='' 类
//      两份输入走同一分支）的用例在 `apps/web/test/widget-task-link.test.ts`，这里打设备引擎读数。
//   ⑨ 界面上真点一次「退出」⇒ 那份文件被删（Task 26b 的 R-P3-Y-3 设备侧对账，它此前只有 jsdom 判据）。
//
// 四条本机实测到的坑（都在对应位置，别删）：
//  · **`am broadcast -a android.appwidget.action.APPWIDGET_UPDATE` 在 API 34 上是受保护广播，
//    shell 发不出去**（`SecurityException ... from unknown caller`；`cmd appwidget` 回"No shell command
//    implementation"）。所以触发用 receiver 上的自有动作 `REFRESH_WIDGET` —— 走的是**同一条 onUpdate**
//    （同一颗 getFilesDir 读、同一份日志），判据一字未松；任务书那两条命令的订正记在报告。
//  · **登出之后小组件屏上仍会停在旧内容**（26b 报告 §8-1：`deleteFile` 只清盘，`RemoteViews` 归宿主缓存）。
//    这一把把⑧⑨放最后，正是让"登出 ⇒ 触发 ⇒ 读不到"这条链在设备上照一遍给那条已知边界留读数。
//  · **换页之后不能立刻查 DOM**（沿用 `smoke-alarms` 的 `navigate` 形状：轮询到元素出现为止，
//    第三轮不成再重启应用 —— 无头模拟器会把后台应用回收掉）。
//  · **deep link 的 `state` 那一位必须是这台设备"发出去过"的编号**（R-P3-W）：与 `smoke-deeplink` 的⑧
//    同一手，经同一座 `TuporSecureStore` 桥种进去再读回来；手工假编号从此不被应用认出。
//  · 缺设备 / 缺 apk / 缺 JDK / 端口被占一律**大声非 0 并给下一步**（`requireDevice` / `createApkBuilder` /
//    `requireFreePort` 三件套就是干这个的），绝不 skip 成绿 —— 与 `smoke:alarms` 同口径。
import assert from 'node:assert/strict'
import process from 'node:process'
import { WebView, requireDevice, say, sleep, callPlugin } from './webview-cdp.mjs'
import { PENDING_KEY } from './deeplink-link.mjs'
import { createApkBuilder, requireFreePort, startServerStack, APK_REL } from './native-stack.mjs'

const PKG = 'top.wildcreator.tupor'
const REFRESH_ACTION = 'top.wildcreator.tupor.action.REFRESH_WIDGET'
const RECEIVER = `${PKG}/.TodayWidgetProvider`
const SNAPSHOT_REL = 'files/widget-snapshot.json'
const SNAPSHOT_TMP_REL = 'files/widget-snapshot.json.tmp'
const STORE = 'TuporSecureStore'

const DEV_PORT = Number(process.env.TUPOR_WIDGET_API_PORT ?? 4512)
const DEVICE_BASE = `http://127.0.0.1:${String(DEV_PORT)}`
const WEBVIEW_ORIGIN = 'https://localhost'
const ACCOUNT_TZ = 'Asia/Shanghai'
const TASK_TITLE = `小组件冒烟 ${Date.now().toString(36)}`

const device = requireDevice(PKG)
const deviceTz = device.dev('shell', 'getprop', 'persist.sys.timezone').trim()
say(`设备 ${device.serial}（API ${device.sdk}），设备时区 ${deviceTz}`)

/* ---------- 设备读数的三枚小手：文件 / 日志 / 广播 ---------- */
/** 读设备上那份文件；不存在回 null。实测形状：文件缺失时 `exec-out run-as cat` 并不非 0 抛出，
 *  而是把 `cat: files/...：No such file or directory` 混进 stdout —— 所以"存在"的判据是**能解析成 JSON**，
 *  拿错误文本去 JSON.parse 会把整把冒烟红成一个假语法错（本机第一跑就是这个）。 */
function readSnapshotBuf() {
  try {
    const buf = device.devBuf('exec-out', 'run-as', PKG, 'cat', SNAPSHOT_REL)
    JSON.parse(buf.toString('utf8'))
    return buf
  } catch {
    return null
  }
}
/** 原样读（不判可解析性）—— 格④的阳性对照要的正是"那份现在是解析不出的东西"。 */
function readRawBuf() {
  try {
    return device.devBuf('exec-out', 'run-as', PKG, 'cat', SNAPSHOT_REL)
  } catch {
    return null
  }
}
function triggerWidget() {
  const out = device.dev('shell', 'am', 'broadcast', '-a', REFRESH_ACTION, '-n', RECEIVER)
  assert.match(out, /Broadcast completed/, `触发刷新广播没完成：${out}`)
}
/** 清 logcat、触发、抓最后一条 TuporWidget 行（10 轮 × 500ms，读不到就抛 —— 判据不许空转）。 */
async function lastWidgetLine() {
  try { device.dev('logcat', '-c') } catch { /* 缓冲区禁清的老机器上带着旧日志跑，红的时候自己认 */ }
  triggerWidget()
  for (let i = 0; i < 20; i += 1) {
    const dump = device.dev('shell', 'logcat', '-d', '-s', 'TuporWidget')
    const lines = dump.split('\n').map((l) => l.trim()).filter((l) => l.includes('TuporWidget'))
    if (lines.length > 0) return lines[lines.length - 1]
    await sleep(500)
  }
  throw new Error(`触发广播后 10s 内 logcat 里没有一条 TuporWidget —— provider 没跑到，还是注册漂了？（广播回执见上）`)
}
/** `snapshot bytes=… today=N ids=a,b uri=…` / `fallback=…` 那两型的解析。 */
function parseWidgetLine(line) {
  const today = /today=(\d+)/.exec(line)?.[1]
  const idsRaw = / ids=([^ ]*)( |$)/.exec(line)?.[1] ?? ''
  const uri = /uri=(\S+)/.exec(line)?.[1] ?? null
  const fallback = /fallback=(\w+)/.exec(line)?.[1] ?? null
  const bytes = /bytes=(\d+)/.exec(line)?.[1] ?? null
  assert.ok(today !== undefined, `TuporWidget 那行读不出 today=：${line}`)
  return { today: Number(today), ids: idsRaw === '' ? [] : idsRaw.split(','), uri, fallback, bytes, line }
}
const processAlive = () => device.dev('shell', 'pidof', PKG).trim() !== ''
const crashLines = () => {
  try { return device.dev('shell', 'logcat', '-d', '-b', 'crash') } catch { return '' }
}

/* ---------- 时区换算（服务器侧现算"今天"用，口径与 core 一致：按账号时区的日界） ---------- */
function tzOffsetMs(tz, ms) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date(ms))
  const f = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  const asUtc = Date.UTC(Number(f.year), Number(f.month) - 1, Number(f.day), Number(f.hour) % 24, Number(f.minute), Number(f.second))
  return asUtc - ms
}
/** `tz` 那一侧"今天"的墙上时刻（hour 时整点）折成 epoch ms。 */
function tzTodayAt(tz, ms, hour) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms))
  const f = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  const wallUtc = Date.UTC(Number(f.year), Number(f.month) - 1, Number(f.day), hour, 0, 0)
  return wallUtc - tzOffsetMs(tz, wallUtc)
}

/* ---------- 前置：端口 + 构一版能把请求打到宿主机、且带这刀全部安卓改动的 apk ---------- */
await requireFreePort(DEV_PORT, 'smoke:widget')
const builder = createApkBuilder(device)
const built = builder.build({ apiBase: DEVICE_BASE, loosen: true })
say(`apk：${built.apkSize.toLocaleString('en-US')} 字节（${APK_REL}），tracked 两份文件已字节级还原`)
let needsCleanBuild = true

device.dev('shell', 'pm', 'clear', PKG)
device.dev('reverse', `tcp:${String(DEV_PORT)}`, `tcp:${String(DEV_PORT)}`)

/* ---------- 真服务器 + mock 认证中心 ---------- */
const stack = await startServerStack({ port: DEV_PORT, dataDirPrefix: 'tupor-widget', allowedOrigins: WEBVIEW_ORIGIN })
const { mock } = stack
const { uuidv7, todayTasks } = await import(new URL('../packages/core/src/index.js', import.meta.url).href)
say(`真服务器就绪 127.0.0.1:${String(DEV_PORT)}，mock 认证中心 ${mock.url}`)

const closeAll = async () => {
  try {
    device.dev('shell', `run-as ${PKG} sh -c "rm -f ${SNAPSHOT_REL} ${SNAPSHOT_TMP_REL}"`)
  } catch { /* 清不掉（设备没连上）也不能把后面的还原挡掉 */ }
  try { device.dev('reverse', '--remove', `tcp:${String(DEV_PORT)}`) } catch { /* 没转成就不撤 */ }
  await stack.close()
  if (needsCleanBuild) {
    needsCleanBuild = false
    try { builder.wash() }
    catch (e) { console.error(`把产物洗回与树一致的那次构建失败了：盘上那份 apk 仍带着临时明文许可，别信它 —— ${String(e instanceof Error ? e.message : e)}`) }
  }
}

let status = 0
try {
  /* ---------- 格①：这一次构建的 merged manifest（不是源清单） ---------- */
  assert.ok(built.merged !== null, `读不到 merged manifest（${APK_REL} 那次构建的中间产物）—— 这一格只能不验`)
  const merged = built.merged.text
  assert.ok(merged.includes('TodayWidgetProvider'), 'merged manifest 里没有 TodayWidgetProvider 这个 receiver —— 装机版上小组件不存在')
  assert.ok(merged.includes('android.appwidget.action.APPWIDGET_UPDATE'), 'merged manifest 的 receiver 没有 APPWIDGET_UPDATE 过滤器')
  assert.ok(merged.includes('android.appwidget.provider'), 'merged manifest 里没有 android.appwidget.provider 那枚 meta-data')
  assert.ok(merged.includes('widget_today_info'), 'meta-data 没指到 @xml/widget_today_info —— 广播永远"没反应"（R-P3-Y-5）')
  say(`✓ 1  merged manifest：receiver、APPWIDGET_UPDATE 过滤器、provider meta-data、@xml/widget_today_info 四件都在（这一次构建的产物）`)

  /* ---------- 数据：账号时区改成 Asia/Shanghai，四条任务三种"今天"形状 ---------- */
  const login = await fetch(`${DEVICE_BASE}/api/sso/exchange`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: mock.codeFor('u_alice'), platform: 'android', app_version: 'smoke' }),
  }).then((r) => r.json())
  assert.ok(typeof login.access_token === 'string' && login.access_token.split('.').length === 3, '服务器没给出三段式 access_token')
  const deviceNow = () => Number(device.dev('shell', 'date', '+%s%3N').trim())
  const base = deviceNow()
  const listId = uuidv7()
  const mkTask = (title, due_at, over = {}) => ({
    id: uuidv7(), user_id: login.user.id, list_id: listId, parent_id: null, title, note: '',
    due_at, all_day: 0, priority: 0, done_at: null, sort_order: 0, repeat_rule: null, repeat_from: null,
    rev: 0, client_updated_at: base, updated_at: base, deleted_at: null, ...over,
  })
  const tOverdue = mkTask(`${TASK_TITLE} · 逾期三天`, base - 3 * 86_400_000)
  // 账号时区（Asia/Shanghai）的今天凌晨：设备（GMT）那边它属于**昨天** ——
  // "Java 自己按 due_at 现算今天"那颗变异就是红在这条的行数差上（时区注入那一格，计划 Task 26 Step 5 的口径）。
  const tLateNight = mkTask(`${TASK_TITLE} · 上海凌晨`, tzTodayAt(ACCOUNT_TZ, base, 1) + 30 * 60_000)
  const tDaytime = mkTask(`${TASK_TITLE} · 今天晚些`, base + 3_600_000)
  const tFuture = mkTask(`${TASK_TITLE} · 明天以后`, base + 40 * 3_600_000)
  const tasks = [tOverdue, tLateNight, tDaytime, tFuture]

  const pushRows = (rows, label) => fetch(`${DEVICE_BASE}/api/sync/push`, {
    method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${login.access_token}` },
    body: JSON.stringify({ rows }),
  }).then(async (r) => ({ status: r.status, body: await r.json() })).then((out) => {
    assert.equal(out.status, 200, `${label} 的 push 不是 200：${JSON.stringify(out).slice(0, 240)}`)
    assert.deepEqual(out.body.rejected ?? [], [], `${label} 被逐行拒了：${JSON.stringify(out.body.rejected).slice(0, 240)}`)
    return out.body
  })
  await pushRows([
    { table: 'lists', row: { id: listId, user_id: login.user.id, name: `${TASK_TITLE} 清单`, color: '#2563eb', icon: '📋', sort_order: 0, archived_at: null, rev: 0, client_updated_at: base, updated_at: base, deleted_at: null } },
    ...tasks.map((t) => ({ table: 'tasks', row: t })),
  ], '建数据')
  say(`  服务端五行都收了：1 清单 + 4 任务（逾期 / 上海凌晨=设备昨天 / 今天晚些 / 四十小时后）`)

  /* ---------- 格②：深链登录 + 一整轮同步 ⇒ 盘上那份读得出，且内容与服务器现算逐行相等 ---------- */
  const web = new WebView(device, { hostPort: 9339 })
  web.launch()
  let attached = await web.attachReady()
  let cdp = attached.cdp
  // 经同一座桥种"这台设备发出去的编号"，再读回来拼链接（口径与 smoke-deeplink 的⑧同一手）。
  const seedNonce = `widget-nonce-${Date.now().toString(36)}-pad`
  const seed = await callPlugin(cdp, STORE, 'set', { key: PENDING_KEY, value: seedNonce })
  assert.ok(seed.ok, `种 pending 编号这一步这座桥不肯写：${seed.message}`)
  const back = await callPlugin(cdp, STORE, 'get', { key: PENDING_KEY })
  assert.equal(back.value?.value, seedNonce, '种下去的编号读不回来')
  const fragment = new URLSearchParams({
    access_token: login.access_token, refresh_token: login.refresh_token,
    expires_in: String(login.expires_in), state: seedNonce,
  })
  device.dev('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', `"tupor://auth#${fragment.toString()}"`)
  for (let i = 0; i < 60; i += 1) {
    if (await cdp.evaluate('location.pathname') === '/today') break
    await sleep(500)
  }
  assert.equal(await cdp.evaluate('location.pathname'), '/today', '注入深链之后没走到 /today（登录没成，后面的格子都不用看了）')
  const waitForSnapshot = async (timeoutMs, why) => {
    const deadline = Date.now() + timeoutMs
    let buf = null
    while (Date.now() < deadline) {
      buf = readSnapshotBuf()
      if (buf !== null && buf.length > 0) return buf
      await sleep(1_000)
    }
    // 红的时候把应用自己的 console.error 打出来（写出失败那句中文点名"小组件那份快照"，26b 链尾那条）。
    let consoleDump = ''
    try { consoleDump = device.dev('logcat', '-d', '-s', 'Capacitor/Console:E', '*:S') } catch { /* 读不到就算了 */ }
    const hint = consoleDump.split('\n').filter((l) => l.includes('快照')).join('\n    ')
    throw new Error(`${why}：${timeoutMs / 1000}s 内设备上没等到 ${SNAPSHOT_REL}\n    取证 · 应用打过且提到快照的 console.error：\n    ${hint || '（一句都没有 —— 写出那一脚没被跑到，看轮末链尾）'}`)
  }
  let snapBuf = await waitForSnapshot(45_000, '登录并第一轮同步之后，盘上没有那份快照')
  // 深链注入到登录成功可能已经跨了一轮同步，也可能第一轮在文件写出前就完成 —— 点一次「立即同步」把轮末那一刀再敲实。
  const nav = async (path, selector, rounds = 8) => {
    let last = null
    for (let r = 0; r < rounds; r += 1) {
      try { await cdp.evaluate(`location.href = ${JSON.stringify(path)}`) } catch { /* 换页会把这条 ws 弄断一下，页面已经换到了 */ }
      const re = await web.attachReady()
      cdp = re.cdp
      for (let i = 0; i < 8; i += 1) {
        const present = await re.cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)
        if (present) return re.cdp
        await sleep(500)
      }
      last = await re.cdp.evaluate('({ path: location.pathname, title: document.title })')
      if (r === 2) { web.forceStop(); web.launch() }
      await sleep(1_000)
    }
    throw new Error(`${path} 那一屏没等到 ${selector}。最后一眼：${JSON.stringify(last)}`)
  }
  const syncNow = async (cdp2, minTasks = 4) => {
    await cdp2.evaluate('document.querySelector(\'[data-action="sync-now"]\').click()')
    for (let i = 0; i < 40; i += 1) {
      const local = await cdp2.evaluate('(async () => { const dbs = await indexedDB.databases(); const one = dbs.filter((d)=>String(d.name).indexOf("tupor")===0)[0]; if(!one) return 0; return await new Promise((done)=>{ const rq=indexedDB.open(one.name); rq.onsuccess=()=>{ const h=rq.result; if(!h.objectStoreNames.contains("tasks")){h.close();done(0);return} const all=h.transaction("tasks").objectStore("tasks").getAll(); all.onsuccess=()=>{h.close();done((all.result||[]).filter((t)=>!t.deleted_at).length)}; all.onerror=()=>{h.close();done(0)} }; rq.onerror=()=>done(0) }) })()')
      if (Number(local) >= minTasks) return
      await sleep(500)
    }
    throw new Error('点了「立即同步」之后 20s，设备库里没等到那四条任务（pull 没接上？）')
  }
  // 账号时区走**产品自己的设置页**改：应用登录/冷启会按设备（GMT）上报一次 timezone（UTC），
  // 直接改库会被下一发 PATCH 覆盖，而改库后不同步会话也不会刷新 `user.timezone`（同步轮末的 reload
  // 读的仍是登录那一刻缓存的会话）。设置页那一跳同时改服务器与 session.user，是唯一一处两边都对的口径。
  const cdpTz = await nav('/settings', '[data-test="account-tz"]')
  const hasSelect = await cdpTz.evaluate(`Boolean(document.querySelector('[data-test="tz-select"]'))`)
  if (hasSelect) {
    await cdpTz.evaluate(`(()=>{const s=document.querySelector('[data-test="tz-select"]');s.value='Asia/Shanghai';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  } else {
    await cdpTz.evaluate(`(()=>{const i=document.querySelector('[data-test="tz-input"]');i.value='Asia/Shanghai';i.dispatchEvent(new Event('input',{bubbles:true}))})()`)
  }
  await cdpTz.evaluate(`document.querySelector('[data-action="save-timezone"]').click()`)
  for (let i = 0; i < 40; i += 1) {
    if (await cdpTz.evaluate(`Boolean(document.querySelector('[data-test="tz-saved"]'))`)) break
    await sleep(250)
  }
  assert.ok(await cdpTz.evaluate(`Boolean(document.querySelector('[data-test="tz-saved"]'))`), '设置页保存 Asia/Shanghai 之后没出现「已保存」')
  assert.equal(await cdpTz.evaluate(`document.querySelector('[data-test="account-tz"]').textContent`), 'Asia/Shanghai', '保存之后账号时区那一格不是 Asia/Shanghai')
  // 先删掉上一轮写出的那份：`waitForSnapshot` 只等「文件存在」，不删就会把旧文件当成新写出的那份。
  device.dev('shell', `run-as ${PKG} sh -c "rm -f ${SNAPSHOT_REL}"`)
  // **不要在这里再导航一次**：`nav()` 用的是 `location.href`，那是整页重载 → bootstrap → wire →
  // `reportTimezone()` 会按设备（GMT）把账号时区再写回 UTC。设置页此刻就在眼前，直接点它的同步按钮。
  await syncNow(cdpTz)
  let cdp2 = cdpTz
  snapBuf = await waitForSnapshot(20_000, '点了「立即同步」之后，那份快照没有再写出来')
  const snapText = snapBuf.toString('utf8')
  const snap = JSON.parse(snapText)
  const expected = todayTasks({ tasks, lists: [], tags: [], taskTags: [], now: snap.written_at, tz: snap.timezone })
  assert.equal(snap.timezone, ACCOUNT_TZ,
    `那份快照的 timezone 不是账号时区：${snap.timezone}（设备是 ${deviceTz} —— 写出侧把账号时区写成设备时区，两种"今天"的分裂就从这里长出来）`)
  assert.deepEqual(snap.today.map((t) => t.id), expected.map((t) => t.id),
    `文件的 today 与工具用同一枚 core.todayTasks 从服务器行现算的那份不相等：文件=[${snap.today.map((t) => t.id)}] 现算=[${expected.map((t) => t.id)}]`)
  assert.ok(snap.today.length >= 2, `夹具没立起来：现算的"今天"只有 ${String(snap.today.length)} 条（要 ≥2：逾期 + 上海凌晨至少两条）`)
  const fileIds = snap.today.map((t) => t.id)
  say(`✓ 2  深链登录 + 同步之后 run-as 读得出那份 JSON（${String(snapBuf.length)} 字节）：today ${String(fileIds.length)} 条、`
    + `id 序列与服务器侧现算逐行相等、timezone=${snap.timezone}（设备 ${deviceTz} —— 账号时区赢，这正是 R-P3-Y-6 要的）`)

  /* ---------- 格③（R-P3-1 的验收格）+ 格⑥：触发刷新 ⇒ 小组件那侧日志的条数与 id == 文件那份 ---------- */
  const w3 = parseWidgetLine(await lastWidgetLine())
  assert.equal(w3.fallback, null, `小组件把那份文件读成了降级：${w3.line}`)
  assert.equal(w3.today, fileIds.length, `跨进程对账失败：小组件读到 ${String(w3.today)} 条，文件里是 ${String(fileIds.length)} 条 —— 这就是 R-P3-1 的验收格`)
  assert.deepEqual(w3.ids, fileIds, `条数相等但内容不同：小组件=[${w3.ids}] 文件=[${fileIds}] —— 读到的是另一份/旧的那份`)
  assert.equal(w3.bytes, String(snapBuf.length), `日志字节数与文件实际大小不等：${String(w3.bytes)} vs ${String(snapBuf.length)}`)
  say(`✓ 3  **验收格**：广播触发 provider（受保护广播 shell 发不出去，用 receiver 上的自有动作 —— 同一条 onUpdate），`
    + `logcat 那行 today=${String(w3.today)} ids=[${w3.ids.join(', ')}] 与文件逐字符一致（bytes=${String(w3.bytes)} 也对上）`)
  assert.equal(w3.uri, `tupor://task/${fileIds[0]}`,
    `点击 URI 不对：日志=${String(w3.uri)}，应为 tupor://task/<文件第一行 id>=${fileIds[0]}（逐字符）`)
  say(`✓ 6  第一行的点击 URI 与文件里那枚 id 逐字符相等：${w3.uri}`)

  /* ---------- 格④：坏 JSON ⇒ 降级那一句，且不许崩 ---------- */
  // **引号形状**：`adb shell` 把 shell 之后的参数用空格拼成一条交给设备 sh —— 分开传 `sh -c` 的整串
  // 会被拆散，重定向 `>` 会落在设备 shell（uid 2000）头上而不是 run-as 里面，写不进私有目录。
  // 所以整条命令一个参数传进去，内外两层引号各归各。
  device.dev('shell', `run-as ${PKG} sh -c "echo '{oops' > ${SNAPSHOT_REL}"`)
  const backBad = readRawBuf()?.toString('utf8') ?? ''
  assert.match(backBad, /\{oops/, '写坏那一步没落上（run-as 写不进去？），下面的"降级"就成空转')
  assert.equal(readSnapshotBuf(), null, '坏 JSON 那一份竟然还能解析 —— 夹具没坏成')
  const w4 = parseWidgetLine(await lastWidgetLine())
  assert.equal(w4.fallback, 'bad_json', `坏 JSON 那格读出的不是 bad_json 降级：${w4.line}`)
  assert.equal(w4.today, 0, `坏 JSON 还报出条数 = 假装读懂了那份垃圾：${w4.line}`)
  assert.ok(processAlive(), `坏 JSON 广播之后应用进程没了 —— 小组件崩了（判据：pidof 读数，不是"没看到异常"）`)
  const crash4 = crashLines()
  assert.ok(!crash4.includes(PKG), `crash buffer 里有本包的崩溃记录：${crash4.split('\n').filter((l) => l.includes(PKG)).join('\n')}`)
  say(`✓ 4  坏 JSON：降级行 fallback=bad_json today=0（那句"打开 Tupor 同步一次"由渲染画，日志钉的是同一条路径），进程还在（pidof 有值 + crash buffer 干净）`)

  /* ---------- 格⑤：文件删掉 ⇒ 同一句降级，条数 0 ---------- */
  device.dev('shell', 'run-as', PKG, 'rm', '-f', SNAPSHOT_REL)
  assert.equal(readSnapshotBuf(), null, 'rm 之后文件还在（run-as 没删动），下面那句"missing"就没有依据')
  const w5 = parseWidgetLine(await lastWidgetLine())
  assert.equal(w5.fallback, 'missing', `缺文件那格读出的不是 missing 降级：${w5.line}`)
  assert.equal(w5.today, 0, `文件都没有还报得出条数（那就是"上一份缓存"还魂）：${w5.line}`)
  assert.ok(processAlive(), '缺文件广播之后应用进程没了 —— 缺文件那格崩了')
  say('✓ 5  缺文件：fallback=missing bytes=0 today=0，不崩、不拿旧内容装样子')

  /* ---------- 把那份文件请回来（同步一轮），再走 ⑦ ---------- */
  cdp2 = await nav('/settings', '[data-action="sync-now"]')
  await syncNow(cdp2)
  const regenBuf = await waitForSnapshot(20_000, '点了「立即同步」之后那份快照没回来')
  const regen = JSON.parse(regenBuf.toString('utf8'))
  assert.deepEqual(regen.today.map((t) => t.id), fileIds, '重新写出的那份与格②不相等（同一批行应当交同一份 —— 写出侧的确定性）')

  /* ---------- 格⑦：服务端把第一条改成墓碑 → 同步 → 那一行从文件与日志一起消失 ---------- */
  const victim = regen.today[0]
  const tomb = tasks.find((t) => t.id === victim.id)
  const at = deviceNow()
  await pushRows([{ table: 'tasks', row: { ...tomb, rev: 1, client_updated_at: at, updated_at: at, deleted_at: at } }], '墓碑')
  let goneBuf = null
  for (let i = 0; i < 40; i += 1) {
    cdp2 = await nav('/settings', '[data-action="sync-now"]', 3)
    await syncNow(cdp2, 3)
    goneBuf = readSnapshotBuf()
    if (goneBuf !== null && !JSON.parse(goneBuf.toString('utf8')).today.some((t) => t.id === victim.id)) break
    await sleep(500)
  }
  assert.ok(goneBuf !== null && !JSON.parse(goneBuf.toString('utf8')).today.some((t) => t.id === victim.id),
    `墓碑同步了 20s，文件的 today 里还有那条（${victim.id}）—— 设备侧没跟上服务器的删除`)
  const gone = JSON.parse(goneBuf.toString('utf8'))
  const goneIds = gone.today.map((t) => t.id)
  const w7 = parseWidgetLine(await lastWidgetLine())
  assert.equal(w7.fallback, null, `格⑦触发后小组件读的是降级而不是新那份：${w7.line}`)
  assert.deepEqual(w7.ids, goneIds, `墓碑之后文件与日志没对账：日志=[${w7.ids}] 文件=[${goneIds}]`)
  assert.ok(!w7.ids.includes(victim.id), '那一行还在小组件的读数里（文件没了日志没跟着更新 = 第二份真相）')
  say(`✓ 7  墓碑那条（${victim.id}）从文件与小组件日志里**一起**消失：条数 ${String(fileIds.length)} → ${String(goneIds.length)}，两边逐行相等`)

  /* ---------- 格⑧：tupor://task/<id> 落到应用里 —— 路由后果（那一屏 + 标出那一行） ---------- */
  const target = gone.today[gone.today.length - 1]
  const engine = await cdp2.evaluate('navigator.userAgent')
  await web.launchWithUrl(`tupor://task/${target.id}`)
  let routed = false
  let marked = null
  for (let i = 0; i < 30 && !routed; i += 1) {
    routed = (await cdp2.evaluate('location.pathname')) === `/list/${listId}`
    if (!routed) await sleep(500)
  }
  assert.ok(routed, `任务深链没把应用带到那条任务所在的清单屏：pathname=${String(await cdp2.evaluate('location.pathname'))}（要 /list/${listId}）`)
  for (let i = 0; i < 20 && marked === null; i += 1) {
    marked = await cdp2.evaluate('(() => { const el = document.querySelector(\'[data-test="task-mark"]\'); return el ? String(el.textContent).trim() : null })()')
    if (marked === null) await sleep(500)
  }
  assert.ok(marked !== null, '到了那一屏却没把那一行标出来（点小组件=开盲盒）')
  assert.ok(String(marked).includes(target.title), `标出来的那行不是那条任务：屏上=「${marked}」，要=「${target.title}」`)
  say(`✓ 8  真深链落到应用：走到 /list/${listId} 并标出了「${target.title}」；设备引擎读数 ${String(engine).slice(0, 64)}…`
    + '（跨引擎两份形状的输入用例在 web 单测：widget-task-link.test.ts）')

  /* ---------- 格⑨：界面上真点一次「退出」⇒ 那份文件被删（R-P3-Y-3 的设备侧对账） ---------- */
  assert.notEqual(readSnapshotBuf(), null, '点退出之前盘上那份就没了 —— ⑧ 的路由与这条的"删除"都成了空转')
  cdp2 = await nav('/settings', '[data-action="sync-now"]', 3)
  const clicked = await cdp2.evaluate(`(() => {
    const btn = document.querySelector('[data-test="leave"]');
    if (!btn) return 'no-button';
    btn.click();
    return 'clicked';
  })()`)
  assert.equal(clicked, 'clicked', `点不到退出那颗按钮（形状漂了？读数：${String(clicked)}）`)
  let removed = false
  for (let i = 0; i < 40 && !removed; i += 1) {
    const probe = device.dev('shell', `run-as ${PKG} sh -c "test -f ${SNAPSHOT_REL}; echo $?"`).trim()
    removed = probe.endsWith('1') || readSnapshotBuf() === null
    if (!removed) await sleep(500)
  }
  assert.ok(removed, '登出之后那份文件还在盘上 —— B 登录之后小组件会继续显示 A 的今天（R-P3-Y-3 的那个现场）')
  const w9 = parseWidgetLine(await lastWidgetLine())
  assert.equal(w9.fallback, 'missing', `登出清掉了盘上那份，小组件却没读成"缺文件"：${w9.line}（已知边界：宿主缓存的旧画面到下一次刷新为止，26b §8-1）`)
  say('✓ 9  界面上真点了一次退出：那份文件被删（run-as test -f 回 1）、小组件下一次刷新读到 fallback=missing today=0')

  say(`OK  小组件跨进程只读真机冒烟通过（merged manifest 四件在 / 登录同步后文件可读且与服务器现算逐行相等且 timezone=${snap.timezone} / `
    + `广播触发后条数与 id 跨进程相等【R-P3-1 验收格】/ 坏 JSON 与缺文件两格降级不崩 / 点击 URI 逐字符 / 墓碑一行两处一起消失 / `
    + `真深链走到那一屏并标出那一行 / 界面点退出后那份文件被删）`)
} catch (e) {
  status = 1
  console.error(e instanceof Error ? `${e.message}\n${String(e.stack).split('\n').slice(0, 4).join('\n')}` : String(e))
} finally {
  await closeAll()
}
process.exit(status)
