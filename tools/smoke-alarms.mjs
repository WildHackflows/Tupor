#!/usr/bin/env node
// 端上闹钟（通道 A）的真机冒烟（P3 批4 / Task 25b、spec §7.1）。
// 跑法：`npm run smoke:alarms`（= `node --import tsx tools/smoke-alarms.mjs`；要 tsx 是因为它直接 import
// `packages/core` 的 `notificationId`/`upcomingReminders` —— 判据必须与生产读的是同一份实现）。
//
// 它证明的是 `apps/web/test/alarms.test.ts` 在 jsdom 里给不出的那几格，一格都不含糊：
//   格①「权限夹具真的生效」：`pm grant POST_NOTIFICATIONS` + `appops set SCHEDULE_EXACT_ALARM allow` 之后，
//        桥自己读得出 `granted` / `granted`，merged manifest 里那两枚权限在（缺陷 C 那一格的**可执行版本**：
//        计划原先写的"断 merged manifest 里那两枚的来源是本应用"执行不了 —— merger 不保留来源信息）。
//   格②「排上了」：`dumpsys alarm` 里躺着 `origWhen == remind_at` 那一枚毫秒（不是"大概排了"，是**内容级**对上），
//        而且那一格是精确闹钟。
//   格③「条数对上」：`LocalNotifications.getPending()` 的 id 集合 == 设备库里 `meta.scheduled_reminders` 的枚数
//        （两边都现取，一个数字都不写死）。
//   格④「真发出」：过点之后 `dumpsys notification --noredact` 里有那条 `NotificationRecord(pkg=… id=…)`，
//        且 `id` 等于 `notificationId(task_id, remind_at)`（跨语言去重键，不是本地自增），
//        同时那条闹钟从 `dumpsys alarm` 里消失（= 它确实响了，不是还压着）。
//   格⑤「取消那一半」：把提醒在服务端改成墓碑 → 同步 → 再排一次 → 那一枚从 getPending、从 meta、
//        从 `dumpsys alarm` 三处一起消失（§5.8 说的"设备丢了、表里还说排过"就是这一格兜死的）。
//   格⑥「没给通知权限就不响」（25a 清单里那条反向）：**先把第三条提醒排进系统**（此刻权限还在），
//        再 `pm revoke POST_NOTIFICATIONS`，等它过点 —— 那一发从 `dumpsys alarm` 里消失（= 真响了），
//        而 `dumpsys notification` 里查不到它对应的记录。顺序反过来（先撤再排）在本机不成立：
//        通知被关掉的那台机器上点重排，屏幕上出来的是错误那一句，不是"排了 N 条"（实测，写在报告里）。
//        这一格量的正是"三条卡片标红不是静默通过"在设备侧的另一半。
//
// 四条本机实测到的坑（都写在对应位置，别删）：
//  · **夹具必须先 grant + appops**：无头模拟器上 `requestPermissions()` 永远 pending（台账 T5），
//    不 grant 就会把"通知功能坏了"当成结论；而 `SCHEDULE_EXACT_ALARM` 在 API 31+ 默认不是 allow，
//    不给就只会走"降级成不精确闹钟"那一支。
//  · **`dumpsys alarm` 里没有 `exact=true` 这个字面量**（Android 14 / API 34 实测）：精确那一格的真实读数形状是
//    `… origWhen <ms> … top.wildcreator.tupor}` 之后跟着 `window=0 exactAllowReason=permission`。
//    照抄"exact=true"就是一条永远红的判据，所以这里断的是**实测到的那两句**，另外还叠了插件自己给的
//    `isExactNotification: true`（`getPending` 的返回值里）与 `appops get` 的 `allow` —— 三处互相印证。
//  · **中途 `appops set … ignore` 会把应用进程杀掉**（两次实测：CDP 通道当场死，插件调用永不 resolve）——
//    所以这一把的反向格用的是 `pm revoke POST_NOTIFICATIONS`（它不动进程），要改 appops 只能在**下一次启动之前**改。
//  · **`cancel()` 对"已经响过"的通知是空操作**（实测：响过的那条还留在 getPending 里），对"还没到点"的才真消失。
//    所以格⑤要的是一条**还没到点**的提醒（R2，两小时之后），不能拿刚响过的那条去断"消失"。
//  · **`pm revoke POST_NOTIFICATIONS` 之后这座桥回的是 `prompt`，不是 `denied`**（实测）：`denied` 在这个插件里
//    是"用户明确拒过"那一档，撤回授权属于"还可以再问"。所以反向格断的是 `display !== 'granted'`
//    ＋插件自己的 `areEnabled() === false` ＋通知栏里查不到那一条，三枚一起才算把"标红"钉住。
//  · 换页（`location.href = …`）之后**不能立刻查 DOM**：apk 那一趟要过 probe + wire + 懒块，
//    `attachReady()` 只保证"桥在"，不保证"这一屏渲染完了"（本机第一跑就红在'设置页上没有「立即同步」那颗按钮'，
//    而那颗按钮在模板里根本没有 `v-if`）—— 所以下面 `navigate()` 是轮询到按钮出现为止。
import assert from 'node:assert/strict'
import process from 'node:process'
import { WebView, requireDevice, say, sleep, callPlugin } from './webview-cdp.mjs'
import { PENDING_KEY } from './deeplink-link.mjs'
// 「改 tracked 文件构临时 apk → 字节级还原 → 真服务器 + mock 认证中心」与 `smoke-device-session` 共用一份。
import { createApkBuilder, requireFreePort, startServerStack, APK_REL } from './native-stack.mjs'

const PKG = 'top.wildcreator.tupor'
const PLUGIN = 'LocalNotifications'
const STORE = 'TuporSecureStore'
const DEV_PORT = Number(process.env.TUPOR_DEVICE_API_PORT ?? 4510)
const DEVICE_BASE = `http://127.0.0.1:${String(DEV_PORT)}`
const WEBVIEW_ORIGIN = 'https://localhost'
/** 到点那一条：默认 75 秒之后（够把上一格的读数打完，又不用等太久）。 */
const FIRE_IN_MS = Number(process.env.TUPOR_ALARM_FIRE_AFTER ?? 75_000)
/** 不到点那一条：两小时之后 —— 本轮它只可能被取消，不可能被"响过"混进来。 */
const HOLD_IN_MS = 2 * 3_600_000
const TASK_TITLE = `闹钟冒烟 ${Date.now().toString(36)}`
const CLOCK_BUDGET_MS = 5_000

const device = requireDevice(PKG)
say(`设备 ${device.serial}（API ${device.sdk}）`)

/** 插件调用一律带硬超时：上面那条坑（appops 把进程杀掉）的红法就是"调用永远不返回"，那必须红成一句话。 */
async function callLn(cdp, method, arg) {
  const outcome = await Promise.race([
    callPlugin(cdp, PLUGIN, method, arg),
    new Promise((resolve) => setTimeout(() => resolve({ ok: false, message: `${method} 在 30s 内没返回（应用进程不在了？devtools 通道断了？）` }), 30_000)),
  ])
  assert.ok(outcome.ok, `${PLUGIN}.${method}() 失败：${outcome.message}`)
  return outcome.value
}

/** 设备侧的墙上时钟（毫秒）：到点那一格按它算，不按宿主机猜。 */
const deviceNow = () => Number(device.dev('shell', 'date', '+%s%3N').trim())

/** `dumpsys alarm` 里属于本包的那几发闹钟：`{ms, window, exactReason, line}`。 */
function tuporAlarms(text) {
  const lines = text.split('\n')
  const found = []
  for (let i = 0; i < lines.length; i += 1) {
    const m = /Alarm\{\w+ type \d+ origWhen (\d+) [^}]*top\.wildcreator\.tupor\}/.exec(lines[i])
    if (m === null) continue
    const block = lines.slice(i, i + 5).join('\n')
    const win = /window=(\S+)/.exec(block)
    const reason = /exactAllowReason=(\S+)/.exec(block)
    found.push({
      ms: Number(m[1]),
      window: win?.[1] ?? '(没读到 window=)',
      exactReason: reason?.[1] ?? '(没读到 exactAllowReason=)',
      line: lines[i].trim(),
    })
  }
  // 同一发闹钟在 dump 里会出现两次（ offerings 清单 + 按 uid 的那一份），按毫秒去重。
  const byMs = new Map()
  for (const a of found) byMs.set(a.ms, a)
  return [...byMs.values()]
}

const alarmDump = () => device.dev('shell', 'dumpsys', 'alarm')
const notificationDump = () => device.dev('shell', 'dumpsys', 'notification', '--noredact')

/** 设备库里的两格现读：`meta.scheduled_reminders` 那一串 id + `reminders` 表的形状（判据要从库里拿，不从工具里拿）。 */
async function readLocalDb(cdp) {
  const raw = await cdp.evaluate(`(async () => {
    const dbs = await indexedDB.databases()
    const one = dbs.filter((d) => String(d.name).indexOf('tupor') === 0)[0]
    if (!one) return JSON.stringify({ err: '设备上没有 tupor-* 库（还没登录？）' })
    return await new Promise((done) => {
      const rq = indexedDB.open(one.name)
      rq.onerror = () => done(JSON.stringify({ err: String(rq.error) }))
      rq.onsuccess = () => {
        const h = rq.result
        const grab = (store) => new Promise((res) => {
          if (!h.objectStoreNames.contains(store)) return res(null)
          const all = h.transaction(store).objectStore(store).getAll()
          all.onsuccess = () => res(all.result || [])
          all.onerror = () => res(null)
        })
        ;(async () => {
          const meta = await grab('meta')
          const reminders = await grab('reminders')
          const tasks = await grab('tasks')
          h.close()
          done(JSON.stringify({
            name: one.name,
            meta: (meta || []).find((r) => r.key === 'scheduled_reminders')?.value ?? null,
            reminders: (reminders || []).map((r) => ({ id: r.id, task_id: r.task_id, remind_at: r.remind_at, deleted_at: r.deleted_at ?? null })),
            tasks: (tasks || []).map((t) => ({ id: t.id, title: t.title, deleted_at: t.deleted_at ?? null, done_at: t.done_at ?? null })),
          }))
        })()
      }
    })
  })()`)
  const parsed = JSON.parse(String(raw))
  assert.ok(parsed.err === undefined, `读设备的库失败：${String(parsed.err)}`)
  return parsed
}

async function metaIds(cdp) {
  const local = await readLocalDb(cdp)
  if (local.meta === null) return []
  const parsed = JSON.parse(String(local.meta))
  return Array.isArray(parsed) ? parsed : []
}

/** 桥里那份 pending 的 id 集合（现取）。 */
async function pendingIds(cdp) {
  const got = await callLn(cdp, 'getPending', undefined)
  return (got?.notifications ?? []).map((n) => ({ id: n.id, title: n.title, exact: n.isExactNotification }))
}

/**
 * 换一页并等到那页上某颗按钮真的在 DOM 里。
 * 两条实测形状：`location.href = …` 之后旧的那条 ws 会断（求值可能直接抛，那不影响换页已经发生）；
 * 而 `attachReady()` 认的是"桥在"，**不认**"这一屏渲染完了"—— apk 冷启要过 probe + wire + 懒块，
 * 连上之后立刻查 DOM 就会读成一枚还没有的按钮（本机第一跑就红在「设置页上没有『立即同步』那颗按钮」，
 * 而那颗按钮在模板里根本没有 `v-if`）。所以要轮询到它出现为止。
 */
async function navigate(web, cdp, path, selector, rounds = 8) {
  let last = null
  for (let r = 0; r < rounds; r += 1) {
    try { await cdp.evaluate(`location.href = ${JSON.stringify(path)}`) } catch { /* 页面正在换，ws 断一下就断一下 */ }
    const re = await web.attachReady()
    for (let i = 0; i < 8; i += 1) {
      const present = await re.cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)
      if (present) return re
      await sleep(500)
    }
    // 红的时候要说得出是"没进去这一屏"还是"进去了但这一屏没挂上"，两种病修法不同。
    last = await re.cdp.evaluate(`({ path: location.pathname, title: document.title, body: String(document.body.innerText).replace(/\\s+/g, ' ').slice(0, 180) })`)
    cdp = re.cdp
    // 第三轮还没成的就把应用整个儿重启一次：无头模拟器会在长时间等待之后把后台应用回收掉
    // （本机实测过一次：到点那一格等完 82s 之后换页，`/phone-setup` 那颗按钮 20s 都没出现，
    // 而同一串动作在没被回收的那一趟里是通的）。判据不变，只是把"通道死了"从判据里摘出去。
    if (r === 2) { web.forceStop(); web.launch() }
    await sleep(1_000)
  }
  throw new Error(`${path} 这一屏等了 ${String(rounds * 4_000)}ms 也没出现 ${selector}。最后一眼：${JSON.stringify(last)}`)
}

/**
 * 走一次界面按钮「按这台设备重排一次」（Task 25a 那个生产调用点），并等到**设备侧真的成了这个形状**。
 *
 * 判据一律落在设备读数上，不落在那句界面文案上：接了冷启动排程（Task 25b 第 2 件事）之后，
 * 换页本身就是一次冷启、那一趟已经把该排的排完了，此时按钮那一句是"排了 0 条"——
 * **这是正确行为**（差集幂等），拿文案当判据就会把一次对的运行读成失败。
 * @param {(cdp2: import('./webview-cdp.mjs').Cdp, alarms: ReturnType<typeof tuporAlarms>) => Promise<boolean> | boolean} settled
 */
async function rescheduleViaUi(cdp, web, settled) {
  const re = await navigate(web, cdp, '/phone-setup', '[data-test="reschedule"]')
  let last = null
  for (let i = 0; i < 5; i += 1) {
    await re.cdp.evaluate('document.querySelector(\'[data-test="reschedule"]\').click()')
    let read = null
    for (let t = 0; t < 24; t += 1) {
      read = await re.cdp.evaluate('(() => ({ ok: document.querySelector(\'[data-test="reschedule-result"]\')?.textContent ?? null,'
        + ' err: document.querySelector(\'[data-test="setup-error"]\')?.textContent ?? null }))()')
      if (read.ok !== null || read.err !== null) break
      await sleep(500)
    }
    last = read
    // 屏幕上出现的是**错误那一句**也要看得见（`alarms.ts` 抛中文不静默，这一格红的时候必须说得出是哪一句）。
    assert.ok(read !== null && (read.ok !== null || read.err !== null), '点了重排之后屏幕上既没有结果也没有错误那一句')
    if (read.err !== null && read.ok === null) {
      await sleep(2_000)
      continue
    }
    const alarms = tuporAlarms(alarmDump())
    if (await settled(re.cdp, alarms)) return { cdp: re.cdp, result: read.ok, alarms }
    await sleep(2_000)
  }
  throw new Error(`点了五次「按这台设备重排一次」，设备侧也没成那个形状。屏幕上最后那一句：${JSON.stringify(last)}`)
}

/** 点设置页那颗「立即同步」，并等设备库里真的出现那一行变化。 */
async function pullNow(cdp, web, until) {
  const re = await navigate(web, cdp, '/settings', '[data-action="sync-now"]')
  await re.cdp.evaluate('document.querySelector(\'[data-action="sync-now"]\').click()')
  for (let i = 0; i < 40; i += 1) {
    const local = await readLocalDb(re.cdp)
    if (until(local)) return { cdp: re.cdp, local }
    await sleep(500)
  }
  throw new Error('点了「立即同步」之后 20s 内，设备库里没读到那行变化（pull 没接上，还是服务端那行没写进去？）')
}

/* ---------- 前置：端口 + 构一版能把请求打到宿主机的 apk ---------- */
await requireFreePort(DEV_PORT, 'smoke:alarms')
const builder = createApkBuilder(device)
const built = builder.build({ apiBase: DEVICE_BASE, loosen: true })
say(`带临时明文许可的 apk：${built.apkSize.toLocaleString('en-US')} 字节（${APK_REL}），tracked 两份文件已字节级还原`)
let needsCleanBuild = true

device.dev('shell', 'pm', 'clear', PKG)
device.dev('shell', 'pm', 'grant', PKG, 'android.permission.POST_NOTIFICATIONS')
device.dev('shell', 'appops', 'set', PKG, 'SCHEDULE_EXACT_ALARM', 'allow')
device.dev('reverse', `tcp:${String(DEV_PORT)}`, `tcp:${String(DEV_PORT)}`)

/* ---------- 真服务器 + mock 认证中心 ---------- */
const stack = await startServerStack({ port: DEV_PORT, dataDirPrefix: 'tupor-alarms', allowedOrigins: WEBVIEW_ORIGIN })
const { mock, db } = stack
// 判据用的 id 与时刻，全部由 core 那一份算（与设备里跑的 `alarms.ts` 是同一枚函数）。
const { notificationId, uuidv7 } = await import(new URL('../packages/core/src/index.js', import.meta.url).href)
say(`真服务器就绪 127.0.0.1:${String(DEV_PORT)}，mock 认证中心 ${mock.url}`)

const closeAll = async () => {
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
  /* ---------- 格①：夹具与权限实测生效（缺陷 C 的可执行版本） ---------- */
  const drift = Math.abs(deviceNow() - Date.now())
  assert.ok(drift < CLOCK_BUDGET_MS, `设备时钟与宿主机差 ${String(drift)}ms（≥ ${String(CLOCK_BUDGET_MS)}ms）：到点那一格没法判。下一步：`
    + ' `adb shell dumpsys device_idle` 之外，先 `adb shell auto_time true` 或重启模拟器对齐宿主时钟')

  const appops = device.dev('shell', 'appops', 'get', PKG, 'SCHEDULE_EXACT_ALARM').trim()
  assert.match(appops, /SCHEDULE_EXACT_ALARM: allow/, `appops 没给到 allow：${appops}`)
  const pkgDump = device.dev('shell', 'dumpsys', 'package', PKG)
  assert.match(pkgDump, /android\.permission\.POST_NOTIFICATIONS:\s*granted=/, 'dumpsys package 里读不出 POST_NOTIFICATIONS 的 granted 行')
  const grantedLine = /android\.permission\.POST_NOTIFICATIONS:\s*granted=(\w+)/.exec(pkgDump)?.[1]
  assert.equal(grantedLine, 'true', `POST_NOTIFICATIONS 没真的给出去（granted=${String(grantedLine)}）`)
  for (const permission of ['POST_NOTIFICATIONS', 'SCHEDULE_EXACT_ALARM']) {
    assert.match(pkgDump, new RegExp(`android\\.permission\\.${permission}`), `系统侧那份清单里没有 ${permission}`)
  }
  assert.ok(built.merged !== null, `读不到 merged manifest（${APK_REL} 那次构建的中间产物）—— 这一格只能不验`)
  for (const permission of ['POST_NOTIFICATIONS', 'SCHEDULE_EXACT_ALARM']) {
    assert.ok(built.merged.text.includes(`android.permission.${permission}`),
      `merged manifest 里没有 android.permission.${permission}：源清单那一格在装机版上没兑现（缺陷 C）`)
  }

  const web = new WebView(device, { hostPort: 9338 })
  web.launch()
  let attached = await web.attachReady()
  let cdp = attached.cdp

  const bridge = await cdp.evaluate(`({
    native: Boolean(globalThis.Capacitor && globalThis.Capacitor.isNativePlatform && globalThis.Capacitor.isNativePlatform()),
    plugins: Object.keys((globalThis.Capacitor && globalThis.Capacitor.Plugins) || {}).sort(),
  })`)
  assert.ok(bridge.native, 'Capacitor.isNativePlatform() 在 apk 里回假 —— 那外壳不是原生模式，闹钟这一整格都不成立')
  assert.ok(bridge.plugins.includes(PLUGIN), `${PLUGIN} 没注册进桥。桥里有的是：${bridge.plugins.join(', ')}`)
  const permRead = await callLn(cdp, 'checkPermissions', undefined)
  const exactRead = await callLn(cdp, 'checkExactNotificationSetting', undefined)
  assert.equal(permRead?.display, 'granted', `checkPermissions 读出来的不是 granted：${JSON.stringify(permRead)}`)
  assert.equal(exactRead?.exact_alarm, 'granted', `checkExactNotificationSetting 读出来的不是 granted：${JSON.stringify(exactRead)}`)
  say(`✓ 1  夹具生效（appops=${appops} / POST_NOTIFICATIONS granted=${grantedLine} / 桥里 checkPermissions=${permRead.display}、`
    + `checkExactNotificationSetting=${exactRead.exact_alarm} / merged manifest 两枚都在）`)

  /* ---------- 数据：真 token 登录，两条提醒一条到点、一条两小时之后 ---------- */
  const login = await fetch(`${DEVICE_BASE}/api/sso/exchange`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: mock.codeFor('u_alice'), platform: 'android', app_version: 'smoke' }),
  }).then((r) => r.json())
  assert.ok(typeof login.access_token === 'string' && login.access_token.split('.').length === 3, '服务器没给出三段式 access_token')

  const base = deviceNow()
  const listId = uuidv7()
  const taskId = uuidv7()
  const fireRow = uuidv7()
  const holdRow = uuidv7()
  const atFire = base + FIRE_IN_MS
  const atHold = base + HOLD_IN_MS
  const idFire = notificationId(taskId, atFire)
  const idHold = notificationId(taskId, atHold)

  const pushRows = (rows, label) => fetch(`${DEVICE_BASE}/api/sync/push`, {
    method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${login.access_token}` },
    body: JSON.stringify({ rows }),
  }).then(async (r) => ({ status: r.status, body: await r.json() })).then((out) => {
    assert.equal(out.status, 200, `${label} 的 push 不是 200：${JSON.stringify(out).slice(0, 240)}`)
    assert.deepEqual(out.body.rejected ?? [], [], `${label} 被逐行拒了：${JSON.stringify(out.body.rejected).slice(0, 240)}`)
    return out.body
  })

  await pushRows([
    { table: 'lists', row: { id: listId, user_id: login.user.id, name: '闹钟冒烟清单', color: '#2563eb', icon: '📋', sort_order: 0, archived_at: null, rev: 0, client_updated_at: base, updated_at: base, deleted_at: null } },
    { table: 'tasks', row: { id: taskId, user_id: login.user.id, list_id: listId, parent_id: null, title: TASK_TITLE, note: '', due_at: null, all_day: 0, priority: 0, done_at: null, sort_order: 0, repeat_rule: null, repeat_from: null, rev: 0, client_updated_at: base, updated_at: base, deleted_at: null } },
    { table: 'reminders', row: { id: fireRow, user_id: login.user.id, task_id: taskId, remind_at: atFire, delivered_at: null, channel: 'local', rev: 0, client_updated_at: base, updated_at: base, deleted_at: null } },
    { table: 'reminders', row: { id: holdRow, user_id: login.user.id, task_id: taskId, remind_at: atHold, delivered_at: null, channel: 'local', rev: 0, client_updated_at: base, updated_at: base, deleted_at: null } },
  ], '建数据')
  say(`  服务端四行都收了：到点那枚 remind_at=${String(atFire)}（id=${String(idFire)}）、`
    + `两小时那枚 remind_at=${String(atHold)}（id=${String(idHold)}）—— 两枚 id 都是 notificationId(task_id, remind_at) 现算的`)

  // R-P3-W 之后这一位必须是**这台设备发出去过的编号**：手工假编号会被应用整条丢弃（fail closed 是对的，
  // 那正是它挡登录 CSRF 的方式），红在这里说明**工具没跟上契约**，不是登录坏了。
  // 口径与 smoke-deeplink 的⑧ / smoke-widget 的②同一手：经同一座 TuporSecureStore 桥种进去再读回来。
  const seedNonce = `alarms-nonce-${Date.now().toString(36)}-padpad`
  const seed = await callPlugin(cdp, STORE, 'set', { key: PENDING_KEY, value: seedNonce })
  assert.ok(seed.ok, `种 pending 编号这一步这座桥不肯写：${JSON.stringify(seed)}`)
  const seeded = await callPlugin(cdp, STORE, 'get', { key: PENDING_KEY })
  assert.equal(seeded.value?.value, seedNonce, '种下去的编号读不回来 —— 那座桥的 set/get 不是同一份存储，深链永远认不出')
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

  let local = await readLocalDb(cdp)
  for (let i = 0; i < 40 && local.reminders.length < 2; i += 1) {
    await sleep(500)
    local = await readLocalDb(cdp)
  }
  assert.equal(local.reminders.length, 2, `设备上只 pull 回来 ${String(local.reminders.length)} 条提醒（要两条）：pull 或库那一侧断了`)
  // 服务器侧对账：设备那两条不是界面自己编的，库里就躺着两行 `channel='local'`。
  assert.equal(db.prepare("SELECT COUNT(*) c FROM reminders WHERE channel = 'local'").get().c, 2, '服务器库里不是那两行 local 提醒')
  say(`✓ 2  设备 pull 到了那两条提醒（库 ${local.name}：${String(local.reminders.length)} 条提醒、任务标题「${local.tasks[0]?.title}」；服务器侧对账 2 行 local 提醒）`)

  /* ---------- 格③：点一次「按这台设备重排一次」，闹钟落进系统 ---------- */
  const round1 = await rescheduleViaUi(cdp, web, (_c, alarms) => alarms.some((a) => a.ms === atFire) && alarms.some((a) => a.ms === atHold))
  cdp = round1.cdp
  say(`  界面那一句：${round1.result}`)

  const alarms = tuporAlarms(alarmDump())
  say(`  dumpsys alarm 里属于本包的闹钟：${alarms.length} 发`)
  for (const a of alarms) say(`    ${a.line} → window=${a.window} exactAllowReason=${a.exactReason}`)
  for (const [name, ms] of [['到点那枚', atFire], ['两小时那枚', atHold]]) {
    const hit = alarms.find((a) => a.ms === ms)
    assert.ok(hit !== undefined, `${name}的 remind_at=${String(ms)} 没出现在 dumpsys alarm 里（本包现有的是：${alarms.map((a) => String(a.ms)).join(', ')}）`)
    // 精确闹钟那一格（Android 14 实测没有 `exact=true` 这个字面量，见文件头那条坑）：
    assert.equal(hit.window, '0', `${name}不是精确闹钟：window=${hit.window}（appops 给了 allow 才可能是 0）`)
    assert.equal(hit.exactReason, 'permission', `${name}的精确许可来源不是 permission：${hit.exactReason}`)
  }
  say('✓ 3  两枚都排进了系统，且**都是精确闹钟**（origWhen == remind_at 逐毫秒对上、window=0、exactAllowReason=permission）')

  /* ---------- 格④：getPending 的条数 == meta 那一串的枚数（两边现取） ---------- */
  const pend = await pendingIds(cdp)
  const meta = await metaIds(cdp)
  for (const p of pend) assert.equal(p.exact, true, `getPending 里 id=${String(p.id)} 那一条自报 isExactNotification=false`)
  assert.equal(pend.length, meta.length, `条数对不上：getPending ${String(pend.length)} 条 vs meta.scheduled_reminders ${String(meta.length)} 枚`)
  assert.deepEqual([...pend.map((p) => p.id)].sort((x, y) => x - y), [...meta].sort((x, y) => x - y),
    `两边不只是条数、连 id 集合都不是同一组：getPending=[${pend.map((p) => String(p.id))}] meta=[${meta.map(String)}]`)
  assert.ok(pend.some((p) => p.title === TASK_TITLE), `getPending 里没有那条标题（通知标题不是 core 投影里那一份）：${pend.map((p) => p.title).join(' / ')}`)
  say(`✓ 4  getPending ${String(pend.length)} 条 == meta 里 ${String(meta.length)} 枚，且 id 集合相同：[${meta.map(String).join(', ')}]`)

  /* ---------- 格⑤：到点真弹（dumpsys notification 里那条记录，id 是派生的那枚） ---------- */
  // 屏幕不许在等待期间熄掉：无头模拟器的 WebView 一旦随屏休眠，JS 计时器就停了，下一次求值会**永不返回**
  // （本机实测：睡过点之后调一发插件调用挂了 30s，而同一条链路在开着屏的那一趟里是通的）。
  device.dev('shell', 'svc', 'power', 'stayon', 'true')
  device.dev('shell', 'settings', 'put', 'system', 'screen_off_timeout', '900000')
  device.dev('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP')
  const waitMs = atFire - deviceNow() + 12_000
  say(`  等它到点：睡 ${String(Math.max(0, Math.round(waitMs / 1000)))}s`)
  await sleep(Math.max(0, waitMs))
  const notifDump = notificationDump()
  const record = new RegExp(`NotificationRecord\\(0x[0-9a-f]+: pkg=${PKG}[^\\n]*\\bid=${idFire}(?!\\d)`).exec(notifDump)?.[0]
  assert.ok(record !== undefined, `到点之后 dumpsys notification 里没有那条 id=${String(idFire)} 的 NotificationRecord(pkg=${PKG})：`
    + '闹钟响了却没弹出来（通知渠道 / POST_NOTIFICATIONS / 插件的 post 那一步）')
  say(`  ${record}`)
  assert.ok(!notifDump.includes(`id=${idHold}`), `还没到点的那一枚（id=${String(idHold)}）居然已经在通知栏里了`)
  const afterFire = tuporAlarms(alarmDump())
  assert.ok(!afterFire.some((a) => a.ms === atFire), '到点那枚还挂在 dumpsys alarm 上（说明它根本没被消费）—— 那上面那条记录就不是"这次响出来的"')
  // 等了 84 秒之后**重新连一次**再调桥：旧的那条 ws 可能已经随页面换页或屏息作废（`callLn` 那枚 30s 硬超时
  // 就是为这种"看着像判据其实只是连不上"准备的，但它红的时候得是判据红，不是通道红）。
  const afterFireAttach = await web.attachReady()
  cdp = afterFireAttach.cdp
  const delivered = await callLn(cdp, 'getDeliveredNotifications', undefined)
  const deliveredIds = (delivered?.notifications ?? []).map((n) => n.id)
  assert.ok(deliveredIds.includes(idFire), `桥里 getDeliveredNotifications() 看不见那一条（界面侧收到的集合：${deliveredIds.join(', ')}）`)
  say(`✓ 5  到点真弹出了：NotificationRecord(pkg=${PKG} id=${String(idFire)}) 在系统里、桥里也读得到（id 就是 notificationId(task_id, remind_at) 那枚，不是本地自增）`)

  /* ---------- 格⑥：取消那一半 —— 把没到点的那条改成墓碑，再排一次 ---------- */
  await pushRows([{ table: 'reminders', row: { id: holdRow, user_id: login.user.id, task_id: taskId, remind_at: atHold, delivered_at: null, channel: 'local', rev: 0, client_updated_at: deviceNow(), updated_at: deviceNow(), deleted_at: deviceNow() } }], '墓碑')
  const pull = await pullNow(cdp, web, (l) => l.reminders.some((r) => r.id === holdRow && r.deleted_at !== null))
  cdp = pull.cdp
  const round2 = await rescheduleViaUi(cdp, web, async (cdp2) => (await metaIds(cdp2)).length === 0)
  cdp = round2.cdp
  // 界面那一句**只报不判**：接了冷启动排程之后，取消可能由换页那趟冷启先做完，
  // 按钮这一轮就成了"排了 0 条、取消了 0 条"（差集幂等，那是正确行为）。判据在下面三处设备读数。
  say(`  界面那一句：${round2.result}`)
  const pendAfter = await pendingIds(cdp)
  const metaAfter = await metaIds(cdp)
  assert.ok(!pendAfter.some((p) => p.id === idHold), `getPending 里还留着那一枚（cancel 没落到设备上）：[${pendAfter.map((p) => String(p.id)).join(', ')}]`)
  assert.deepEqual(metaAfter, [], `这一轮该排的是空集，表里却还留着东西：[${metaAfter.map(String).join(', ')}]`)
  const alarmsAfter = tuporAlarms(alarmDump())
  assert.ok(!alarmsAfter.some((a) => a.ms === atHold), `dumpsys alarm 里还挂着那一发（origWhen=${String(atHold)}）—— 表里说取消了，系统里还在`)
  // 阳性对照的一部分：响过的那枚按插件的口径**留在** getPending 里（文件头那条坑），所以这里不拿"getPending 空"当判据。
  say(`✓ 6  取消那一半成立：墓碑同步之后，那一枚从 getPending、从 meta、从 dumpsys alarm 三处一起消失`
    + `（meta 现在是空集；本包还剩 ${String(alarmsAfter.length)} 发闹钟；getPending 剩 [${pendAfter.map((p) => String(p.id)).join(', ')}]，`
    + `其中响过的那枚按插件口径留在表里，cancel 只对没到点的生效）`)

  /* ---------- 格⑧：冷启动自己排上 —— 一次按钮都不点 ---------- */
  // 这一格量的是设置页那句"其它设备上新增的提醒会在**下次打开应用时**排好"（spec §7.1 下界第②条）：
  // 服务端塞一条两小时之后的提醒（本轮不会响，免得与⑦那格混），杀干净应用，只用 `am start` 打开一次，
  // 中间**不点任何按钮**。
  //
  // 25c 之前这一格红的原话是"冷启动排程没接上"，**根因却有两条**（这一格只说结论，两条都在代码里钉了用例）：
  // ① 装配层那一脚接在 `await wire(...)` 之后**太早** —— 那一刻第一轮 pull 还没把服务器这条提醒落进本地库，
  //    视图输入是空的 ⇒ 排了 0 条。补上它的是 `stores/data.ts` 轮末观察者**链尾**那一刀
  //    （判据仍只有 `stores/sync.ts` 那一份：`syncing` 的 true→false 跳变）。
  // ② `LocalNotifications` 那座桥**只有 `/phone-setup` 那一屏会装**，而冷启动落在 `/today` ⇒
  //    `alarms.ts` 的 `bridge` 一直是 null ⇒ 每一脚 `pluginCall('schedule')` 都抛「插件里没有 schedule 这一枚方法」，
  //    一条都排不出去、`meta` 一格不写。补上它的是 `main.ts` 的 `initNativeSession()`（单独一个 try）。
  // 这两条都能把这一格判红，而**光看 `meta` 那一句分不出是哪一条** —— 所以这一格现在红的时候把应用
  // 自己的 `Capacitor/Console` 一起打出来（与 `smoke:device-session` 的⑦同一手：红的时候要能当场分类）。
  const atBoot = deviceNow() + HOLD_IN_MS
  const bootRow = uuidv7()
  const idBoot = notificationId(taskId, atBoot)
  await pushRows([{ table: 'reminders', row: { id: bootRow, user_id: login.user.id, task_id: taskId, remind_at: atBoot, delivered_at: null, channel: 'local', rev: 0, client_updated_at: deviceNow(), updated_at: deviceNow(), deleted_at: null } }], '冷启动那枚')
  assert.deepEqual(await metaIds(cdp), [], '还没冷启动，设备表里就已经有东西了 —— 下面那句"是冷启动排的"就没有依据')
  assert.ok(!tuporAlarms(alarmDump()).some((a) => a.ms === atBoot), '还没冷启动系统里就挂着那一发闹钟，同上')

  web.close()
  web.forceStop()
  // `logcat -c` 在缓冲区被禁的机器上会非 0 抛（execFileSync），清不掉就照样跑这一格 —— 取证是附加信息，不是判据。
  try { device.dev('logcat', '-c') } catch { /* 清不了就把旧日志一起打出来，红的时候自己认 */ }
  await sleep(1_500)
  device.dev('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP')
  web.launch()
  const cold = await web.attachReady()
  cdp = cold.cdp
  let coldMeta = null
  for (let i = 0; i < 60; i += 1) {
    const ids = await metaIds(cdp)
    if (ids.includes(idBoot)) { coldMeta = ids; break }
    coldMeta = ids
    await sleep(500)
  }
  // 应用自己那几句 `console.error`（Capacitor 把它转成 `Capacitor/Console` 的一条 E 级日志）。
  // 认不出来的形状（`Msg:` 之外）一律丢掉，免得把整块 main buffer 灌进断言消息里。
  const coldConsoleLines = (() => {
    try {
      return device.dev('logcat', '-d', '-s', 'Capacitor/Console:E', '*:S')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.includes('Msg:'))
        .map((l) => l.slice(l.indexOf('Msg:')))
    } catch (e) {
      return [`（读 logcat 失败：${String(e instanceof Error ? e.message : e)}）`]
    }
  })()
  const coldConsole = coldConsoleLines.length === 0
    ? '（冷启动那 30 秒里应用一句 console.error 都没打 —— 那就是排程那一脚根本没被跑到，看装配顺序）'
    : coldConsoleLines.join('\n    ')
  assert.ok(Array.isArray(coldMeta) && coldMeta.includes(idBoot),
    `只是打开了一次应用（一个按钮都没点），那一枚就没排上：meta 现在是 ${JSON.stringify(coldMeta)} —— 冷启动排程没接上，设置页那句"下次打开应用时排好"是谎话\n`
    + `  取证 · 冷启动这 30 秒里应用自己打的 console.error：\n    ${coldConsole}`)
  const coldAlarms = tuporAlarms(alarmDump()).find((a) => a.ms === atBoot)
  assert.ok(coldAlarms !== undefined, `冷启动之后 dumpsys alarm 里没有 remind_at=${String(atBoot)} 那一发（表里说排了，系统里没有）`)
  assert.equal(coldAlarms.window, '0', `冷启动排的那一发不是精确闹钟：window=${coldAlarms.window}`)
  assert.equal(coldAlarms.exactReason, 'permission', `冷启动排的那一发的精确许可来源不是 permission：${coldAlarms.exactReason}`)
  const coldPend = await pendingIds(cdp)
  assert.ok(coldPend.some((p) => p.id === idBoot), `冷启动排的那一枚在 getPending 里读不到：[${coldPend.map((p) => String(p.id)).join(', ')}]`)
  say(`✓ 8  冷启动自己排上了：只 am start 打开一次、零次点击，那一枚 remind_at=${String(atBoot)} 进了系统`
    + `（${coldAlarms.line.trim()} → window=${coldAlarms.window} exactAllowReason=${coldAlarms.exactReason}）、`
    + `进了 getPending，meta 是 ${JSON.stringify(coldMeta)}；那一趟应用打的 console.error ${String(coldConsoleLines.length)} 句`)

  /* ---------- 格⑦：反向 —— 通知权限撤掉之后，到点的闹钟真响了但通知出不来 ---------- */
  // 顺序是**先排后撤**而不是先撤后排：本机实测过"`pm revoke` 之后点重排"那一趟里，屏幕上出来的是
  // 错误那一句而不是"排了 N 条"（`schedule()` 在通知被关掉的那台机器上并不给你一个静默成功），
  // 拿那个状态去断"闹钟照样排出去"就是把一条产品事实读成判据。这一格要的只有那句界面承诺的另一半 ——
  // **没给通知权限，到点就是不弹** —— 而"到点了"由"那一发从 dumpsys alarm 里消失"来证明（不是还压着）。
  const atSilent = deviceNow() + FIRE_IN_MS
  const silentRow = uuidv7()
  const idSilent = notificationId(taskId, atSilent)
  await pushRows([{ table: 'reminders', row: { id: silentRow, user_id: login.user.id, task_id: taskId, remind_at: atSilent, delivered_at: null, channel: 'local', rev: 0, client_updated_at: deviceNow(), updated_at: deviceNow(), deleted_at: null } }], '静默那枚')
  const pull2 = await pullNow(cdp, web, (l) => l.reminders.some((r) => r.id === silentRow))
  cdp = pull2.cdp
  const round3 = await rescheduleViaUi(cdp, web, (_c, alarms) => alarms.some((a) => a.ms === atSilent))
  cdp = round3.cdp
  say(`  界面那一句：${String(round3.result)}（权限还在的时候先把它排进系统）`)

  device.dev('shell', 'pm', 'revoke', PKG, 'android.permission.POST_NOTIFICATIONS')
  await sleep(1_500)
  // `pm revoke` 有可能把应用进程一起带走（Android 对 runtime permission 的常规处置），先把它叫起来再连。
  web.launch()
  attached = await web.attachReady()
  cdp = attached.cdp
  const revokedRead = await callLn(cdp, 'checkPermissions', undefined)
  // 实测读数：Android 14 上 revoke 之后这座桥回的是 `prompt`（"还可以再问一次"），**不是** `denied`
  // （`denied` 在这个插件里是"用户明确拒过"那一档）。所以这一格断的是"不再是 granted"，
  // 而"系统真的不给弹"由 `areEnabled()` 那枚读数与下面那条"通知栏里查不到"共同兜死。
  assert.notEqual(revokedRead?.display, 'granted', `revoke 之后桥里还读得到 granted：${JSON.stringify(revokedRead)}`)
  const enabled = await callLn(cdp, 'areEnabled', undefined)
  assert.equal(enabled?.value, false, `revoke 之后插件自己还报"通知是开的"：${JSON.stringify(enabled)}`)
  say(`  revoke 之后的两枚读数：checkPermissions.display=${String(revokedRead?.display)}、areEnabled.value=${String(enabled?.value)}`)
  const denyRow = /android\.permission\.POST_NOTIFICATIONS:\s*granted=(\w+)/.exec(device.dev('shell', 'dumpsys', 'package', PKG))?.[1]
  assert.equal(denyRow, 'false', `dumpsys package 里那枚权限还是 granted=${denyRow}（revoke 没落地）`)

  const silentWait = atSilent - deviceNow() + 12_000
  say(`  等它到点（这一次通知权限已经撤掉）：睡 ${String(Math.max(0, Math.round(silentWait / 1000)))}s`)
  device.dev('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP')
  await sleep(Math.max(0, silentWait))
  const goneFromAlarm = !tuporAlarms(alarmDump()).some((a) => a.ms === atSilent)
  assert.ok(goneFromAlarm, '那一发闹钟到点之后还挂在系统里：它没被消费，下面那句"通知里查不到"就是空转')
  const notifAfterRevoke = notificationDump()
  assert.ok(!new RegExp(`NotificationRecord\\(0x[0-9a-f]+: pkg=${PKG}[^\\n]*\\bid=${idSilent}(?!\\d)`).test(notifAfterRevoke),
    `revoke 之后到点还是弹出了（id=${String(idSilent)}）：界面上那三条卡片标红就是在骗人`)
  say('✓ 7  反向格成立：那一发闹钟到点被系统消费掉了（从 dumpsys alarm 里消失），而通知栏里查不到它对应的记录'
    + `（checkPermissions.display=${String(revokedRead?.display)}、areEnabled=${String(enabled?.value)}；界面上标红不是静默通过）`)

  web.close()
  web.forceStop()
  say(`OK  端上闹钟真机冒烟通过（夹具与两枚权限实测生效 / 深链登录并 pull 到两条提醒 / 两枚闹钟进系统且 window=0+exactAllowReason=permission / `
    + `getPending 条数==meta 枚数且 id 集合相同 / 到点真弹且 id 是派生那枚 / 墓碑之后三处一起消失 / revoke 之后照样响而不弹）`)
} catch (e) {
  status = 1
  console.error(e instanceof Error ? `${e.message}\n${String(e.stack).split('\n').slice(0, 4).join('\n')}` : String(e))
} finally {
  await closeAll()
}
process.exit(status)
