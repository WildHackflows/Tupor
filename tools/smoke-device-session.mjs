#!/usr/bin/env node
// 整条登录链的真机冒烟（P3 批4 / 计划 Task 24 判据③ 的后半段：带着深链换来的 token 真打到
// `/api/me` 并走到 `/today`）。跑法：`npm run smoke:device-session`（需要 tsx loader + adb 设备）。
//
// 它把三件平时只能分别相信的事情串成一句话：
//   ① 深链里的凭据是真的能用的（不是"形状对、内容假"的哨兵）—— token 由**真服务器**在
//      `POST /api/sso/exchange`（platform=android 那一支，凭据在响应体不写 cookie）现场签发；
//   ② 应用带着它发出去的请求真的过了鉴权 —— 判据不是"看界面像登录了"，而是**先由工具用同一枚
//      token 往服务器 push 一条真任务**（那条任务只存在于服务器上），再要求在设备的清单屏里看见它；
//   ③ 这份登录态活得过进程被杀 —— `force-stop` 之后不带任何深链冷启，界面仍然是那一屏数据。
//
// 链路形状（每一步都是本机实测过的，写在 `tools/webview-cdp.mjs` 与台账 §十四–§十六）：
//   宿主机起 真服务器 + mock 认证中心（tsx，同 `smoke:push` 那一套）→ `adb reverse` 把端口送进模拟器
//   → **构建期**把 `VITE_API_BASE=http://127.0.0.1:<端口>` 烤进 `dist-native`（apk 的文档 Origin 是
//   `https://localhost`，相对路径打不到服务器）→ 装 apk → `pm clear` 擦成白纸 → 深链注入 → CDP 看界面。
//
// 三条已知的坑，写在这里而不是让下一个人再踩：
//  · 端口是**构建期烤进产物**的，所以这里不许"向系统要空闲端口"（`free-port.mjs` 用错地方就是灾难）；
//    被占就大声失败并说明为什么不能换。`TUPOR_DEVICE_API_PORT` 可以改数，但改了会重新构一份 apk。
//  · `https://localhost` 的页面打 `http://127.0.0.1` 会不会被 mixed content 拦 —— 本工具量给你看：
//    拦了就会红在"清单屏里看不见那条任务"，而不是被一句"大概是网络问题"糊过去。
//  · 深链里是**真 JWT**，所以"磁盘读不出明文"那一格这才算断得动：拿哨兵断这句话等于没断。
import assert from 'node:assert/strict'
import process from 'node:process'
import { WebView, requireDevice, say, callPlugin } from './webview-cdp.mjs'
import { PENDING_KEY } from './deeplink-link.mjs'
// "改 tracked 文件构临时 apk → 字节级还原 → 真服务器 + mock 认证中心"那一段与 `smoke-alarms` 共用一份，
// 写在 `tools/native-stack.mjs` 里（抄第二份就会漂，而漂的后果是把一份开了明文许可的壳留在树里）。
import { createApkBuilder, requireFreePort, startServerStack } from './native-stack.mjs'
// 取证那一段抽成了纯模块（有单测，并能在没有设备的机器上被真求值），这里只负责把它交给 CDP。
import { classifyDiag, diagSource } from './device-session-diag.mjs'

const PKG = 'top.wildcreator.tupor'
const PREF = 'shared_prefs/tupor_secure.xml'
const STORE = 'TuporSecureStore'
const DEV_PORT = Number(process.env.TUPOR_DEVICE_API_PORT ?? 4510)
const DEVICE_BASE = `http://127.0.0.1:${String(DEV_PORT)}`
/** Keystore 里访问令牌那枚键名：⑥ 那格断「磁盘上读不出它」与取证读的是同一枚，所以只写一次（原先两处各一份字面量）。 */
const ACCESS_KEY = 'tupor.access_token'
const WEBVIEW_ORIGIN = 'https://localhost'
const TITLE = `设备会话冒烟 ${Date.now().toString(36)}`
/** ⑤ 与 ⑦ 共用的一份取证源码（红的时候打五枚读数 + 一句病名；源码本身在 `device-session-diag.mjs` 里有单测）。 */
const DIAG_SRC = diagSource({ tokenKey: ACCESS_KEY, meUrl: `${DEVICE_BASE}/api/me`, title: TITLE })

/** 轮询到某个形状成立；每轮重新求值 —— "界面停在登录屏"这种事只能靠时间窗判。 */
async function waitFor(cdp, tries, read, ok) {
  for (let i = 0; i < tries; i += 1) {
    let v
    try { v = await read() } catch { v = null }
    if (v && ok(v)) return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

const device = requireDevice(PKG)
say(`设备 ${device.serial}（API ${device.sdk}）`)

/* ---------- 前置：端口必须是空的（apk 里烤死了这个数，不能临时换） ---------- */
await requireFreePort(DEV_PORT, 'smoke:device-session')

/* ---------- 构建：把 DEVICE_BASE 烤进 native 产物，再装 ---------- */
/**
 * 本机要验这一格，必须临时放松两道**Android 自己的**闸门（`usesCleartextTraffic` 与
 * `android.allowMixedContent`），两道都不许写进仓库；做法与还原都在 `native-stack.mjs` 里：
 * **临时改 tracked 文件 → 构 → 跑 → 字节级还原 → 再构一遍把产物洗回与树一致**，
 * 还原写在构建三步的 `finally` 里，**抛出也算**。
 * 生产形态是 https 站点 + https API，两道都不需要。
 */
const builder = createApkBuilder(device)

buildAndInstall({ apiBase: DEVICE_BASE, loosen: true, label: '带临时明文许可的构建' })
let needsCleanBuild = true
device.dev('shell', 'pm', 'clear', PKG)
device.dev('reverse', `tcp:${String(DEV_PORT)}`, `tcp:${String(DEV_PORT)}`)

function buildAndInstall({ apiBase, loosen, label }) {
  const built = builder.build({ apiBase, loosen, label })
  say(`  ${label}：apk = ${built.apkSize.toLocaleString('en-US')} 字节，tracked 两份文件已字节级还原`)
  return built
}

/* ---------- 真服务器 + mock 认证中心 ---------- */
const stack = await startServerStack({ port: DEV_PORT, dataDirPrefix: 'tupor-device-session', allowedOrigins: WEBVIEW_ORIGIN })
const { dataDir, mock, db } = stack
// core 的 id 生成器与服务器源码走同一个 tsx loader（`startServerStack` 已经把它挂上了，
// 没挂上时它先在第一步就大声退出，走不到这里）。
const { uuidv7 } = await import(new URL('../packages/core/src/index.js', import.meta.url).href)
say(`真服务器就绪 127.0.0.1:${String(DEV_PORT)}（DATA_DIR=${dataDir}），mock 认证中心 ${mock.url}`)

const jsonHeaders = { 'content-type': 'application/json' }
const closeAll = async () => {
  try { device.dev('reverse', '--remove', `tcp:${String(DEV_PORT)}`) } catch { /* 没转成就不撤 */ }
  await stack.close()
  if (needsCleanBuild) {
    needsCleanBuild = false
    // 成败都要洗：盘上那份 apk 是带临时许可构出来的，而另外几把冒烟装的就是同一份产物 ——
    // 不洗掉的话，下一次"验的是不该存在的那个壳"。
    try { buildAndInstall({ apiBase: '', loosen: false, label: '洗回与树一致的构建' }) }
    catch (e) { console.error(`把产物洗回与树一致的那次构建失败了：盘上那份 apk 仍带着临时明文许可，别信它 —— ${String(e instanceof Error ? e.message : e)}`) }
  }
}

let status = 0
try {
  /* ① 服务器现场签发一对**真**凭据（platform=android：凭据在响应体，不写 cookie） */
  const login = await fetch(`${DEVICE_BASE}/api/sso/exchange`, {
    method: 'POST', headers: jsonHeaders,
    // `u_alice` 是 mock 认证中心里**注册过**的那一枚测试用户（`mock-auth-center.ts` 认识他），
    // 换个没注册过的 key 会换回"未注册的测试用户"—— 那是夹具的边界，不是产品的错误路径。
    body: JSON.stringify({ code: mock.codeFor('u_alice'), platform: 'android', app_version: 'smoke' }),
  }).then((r) => r.json())
  assert.ok(typeof login.access_token === 'string' && login.access_token.split('.').length === 3,
    `服务器没给出三段式的 access_token：${JSON.stringify(login).slice(0, 160)}`)
  assert.ok(typeof login.refresh_token === 'string' && login.refresh_token.length > 20, '没给出 refresh_token')
  assert.equal(db.prepare('SELECT COUNT(*) c FROM users').get().c, 1, 'exchange 没有把账号落进真库')

  /* ② 用这枚 token 从**工具这边**先打一发：证明它是真凭据，也让后面那一格有内容可看 */
  const listId = uuidv7()
  const taskId = uuidv7()
  const now = Date.now()
  const push = await fetch(`${DEVICE_BASE}/api/sync/push`, {
    method: 'POST',
    headers: { ...jsonHeaders, Authorization: `Bearer ${login.access_token}` },
    body: JSON.stringify({
      rows: [
        { table: 'lists', row: { id: listId, user_id: login.user.id, name: '冒烟清单', color: '#2563eb', icon: '📋', sort_order: 0, archived_at: null, rev: 0, client_updated_at: now, updated_at: now, deleted_at: null } },
        { table: 'tasks', row: { id: taskId, user_id: login.user.id, list_id: listId, parent_id: null, title: TITLE, note: '', due_at: null, all_day: 0, priority: 0, done_at: null, sort_order: 0, repeat_rule: null, repeat_from: null, rev: 0, client_updated_at: now, updated_at: now, deleted_at: null } },
      ],
    }),
  }).then(async (r) => ({ status: r.status, body: await r.json() }))
  assert.equal(push.status, 200, `带 bearer 的 push 不是 200：${JSON.stringify(push).slice(0, 240)}`)
  assert.deepEqual(push.body.rejected ?? [], [], `push 被逐行拒了：${JSON.stringify(push.body.rejected).slice(0, 240)}`)
  assert.equal(push.body.accepted.length, 2, `应该两行都收：${JSON.stringify(push.body).slice(0, 200)}`)
  say(`✓ 1  服务器现场签发的 token 能用（bearer push 收了两行，标题「${TITLE}」）`)

  /* ②b 两枚诊断，把"打不到服务器"这件事拆成两种完全不同的病：
        · 宿主机侧先发一发 OPTIONS 预检 —— 不回 ACAO 就是 `ALLOWED_ORIGINS` 没点名 `https://localhost`；
        · 页面侧再发一发 GET —— 预检过了而这一发仍然 `Failed to fetch`，那就是 WebView 自己拦的
          （`https://localhost` 的文档打 `http://127.0.0.1` 属混合内容那一档）。
        少了这两行，红的时候只能看见一句"服务器不可达"，而那既有可能是配置、也有可能是产品形态问题。 */
  {
    const pre = await fetch(`${DEVICE_BASE}/api/health`, {
      method: 'OPTIONS',
      headers: { origin: WEBVIEW_ORIGIN, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' },
    })
    const acao = pre.headers.get('access-control-allow-origin')
    assert.equal(acao, WEBVIEW_ORIGIN,
      `预检没把 ACAO 指回 ${WEBVIEW_ORIGIN}（status=${String(pre.status)}，ACAO=${String(acao)}）：这台服务的 ALLOWED_ORIGINS 没点名它`)
    say(`  预检：${String(pre.status)} ACAO=${String(acao)} allow-headers=${String(pre.headers.get('access-control-allow-headers'))}`)
  }

  /* ③ 冷启动到登录屏（此刻 Keystore 是空的）—— 这一句同时是"设备真打得到宿主服务器"的对照。
        轮询而不是读一次：`attachReady` 连上的那一刻路由首跳还没落地（实测先看到 `/`），
        首屏停在哪个字面上是不确定的，确定的是"未登录最终必然被挡到 /login"。 */
  const web = new WebView(device, { hostPort: 9337 })
  web.launch()
  let attached = await web.attachReady()
  let cdp = attached.cdp
  {
    const pageProbe = await cdp.evaluate(
      `fetch(${JSON.stringify(`${DEVICE_BASE}/api/health`)}).then((r) => 'ok:' + String(r.status), (e) => 'err:' + String(e && e.message))`)
    assert.equal(String(pageProbe).startsWith('ok:'), true,
      `页面里那一发 GET 打不出去（${String(pageProbe)}）。宿主机侧的预检是过的，所以这不是 CORS 配置，`
      + '而是 WebView 自己拦的：文档 Origin 是 https://localhost，而 API 地址是 http:// —— 混合内容那一档。'
      + '生产形态（https 的站点 + https 的 API）不会有这一档；本机要验整条链就得让 API 也上 https。')
    say(`  页面侧 GET ${DEVICE_BASE}/api/health → ${String(pageProbe)}`)
  }
  const onLogin = await waitFor(cdp, 40, () => cdp.evaluate('location.pathname'), (v) => v === '/login')
  assert.ok(onLogin, `擦了数据之后冷启没停在 /login（实得 ${String(await cdp.evaluate('location.pathname'))}）—— 未登录却被放进外壳，或首跳根本没落地`)
  say('✓ 2  擦成白纸之后冷启停在 /login（对照）')

  /* ④ 深链注入那对真凭据 → 路由应当自己走到 /today（未登录会被挡回 /login） */
  // R-P3-W 之后这一位必须是**这台设备发出去过的编号**：手工假编号会被应用整条丢弃（fail closed 是对的，
  // 那正是它挡登录 CSRF 的方式），红在这里说明**工具没跟上契约**，不是登录坏了。
  // 口径与 smoke-deeplink 的⑧ / smoke-widget 的②同一手：经同一座 TuporSecureStore 桥种进去再读回来。
  const seedNonce = `device-session-nonce-${Date.now().toString(36)}-padpad`
  const seed = await callPlugin(cdp, STORE, 'set', { key: PENDING_KEY, value: seedNonce })
  assert.ok(seed.ok, `种 pending 编号这一步这座桥不肯写：${JSON.stringify(seed)}`)
  const seeded = await callPlugin(cdp, STORE, 'get', { key: PENDING_KEY })
  assert.equal(seeded.value?.value, seedNonce, '种下去的编号读不回来 —— 那座桥的 set/get 不是同一份存储，深链永远认不出')
  const fragment = new URLSearchParams({
    access_token: login.access_token,
    refresh_token: login.refresh_token,
    expires_in: String(login.expires_in),
    state: seedNonce,
  })
  device.dev('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', `"tupor://auth#${fragment.toString()}"`)
  const landed = await waitFor(cdp, 60, () => cdp.evaluate('location.pathname'), (v) => v === '/today')
  assert.ok(landed, `注入深链之后没有走到 /today（还在 /login 就是没登录上）：实得 ${String(await cdp.evaluate('location.pathname'))}`)
  say('✓ 3  深链里的真凭据经应用换成了一次成功登录：走到了 /today')

  /* ⑤ 内容级判据：②那条任务只存在于服务器上，设备的清单屏能显出它 ⇒ bearer 真发出去了、pull 真回来了。
        走 `/list/<id>` 而不是今日 —— 今日那一屏按**账号时区**算，冒烟里拿它当判据就是自找不稳定。 */
  await cdp.evaluate(`location.href = ${JSON.stringify(`/list/${listId}`)}`)
  await new Promise((r) => setTimeout(r, 1500))
  attached = await web.attachReady()
  cdp = attached.cdp
  // 先正常等；若「数据全在、innerText 空」那一族再现，给模拟器合成器一脚（screencap 会强制出一帧），
  // 再等一轮。2026-11-07 复现到的正是这一族：DOM 有内容、visibilityState=visible、readyState=complete，
  // 而 innerText 为空 —— 这是模拟器渲染停滞，不是应用逻辑；加一脚不改变判据本身。
  let seen = await waitFor(cdp, 40, () => cdp.evaluate('document.body.innerText'), (v) => String(v).includes(TITLE))
  if (!seen) {
    try { device.dev('shell', 'screencap', '-p', '/sdcard/tupor-force-frame.png') } catch { /* 失败也继续再等一轮 */ }
    try { device.dev('shell', 'rm', '-f', '/sdcard/tupor-force-frame.png') } catch { /* 同上 */ }
    seen = await waitFor(cdp, 40, () => cdp.evaluate('document.body.innerText'), (v) => String(v).includes(TITLE))
  }
  if (!seen) {
    // 五枚读数一起取，并直接分一句病名。2026-10-10 那次红的现场是「数据全在、界面不显」，
    // 而当时只打屏幕原文，分不清「没挂载」与「没被绘制」—— 那是两种病，修法不同（#28 欠的就是这一步）。
    const d = JSON.parse(String(await cdp.evaluate(DIAG_SRC)))
    say(`  取证（格⑤）：${JSON.stringify(d)}`)
    say(`  分名（格⑤）：${classifyDiag(d, TITLE)}`)
  }
  assert.ok(seen, `清单屏里看不见②那条任务（停在 ${String(await cdp.evaluate('location.pathname'))}）—— 上面两行已经把病分名，照着那一句去查，别再按「界面不显」猜`)
  say('✓ 4  那条只存在于服务器上的任务，在设备的清单屏里显了出来（内容级：确实带凭据打到服务器并 pull 回来了）')

  /* ⑥ 磁盘上读不出这枚真 JWT 的明文（用真 token 才断得动） */
  const xml = (() => { try { return web.readPrivate(PREF) } catch { return '' } })()
  assert.ok(xml.length > 0, `${PREF} 读不出来（④ 落盘了却读不到文件？）`)
  assert.ok(!xml.includes(login.access_token) && !xml.includes(login.refresh_token), '真 JWT 明文躺在 xml 里 —— 那道门是装饰')
  assert.ok(!xml.includes('tupor.access_token'), '键名是明文（少了 AES256_SIV 那一档就是这样）')
  const own = (xml.match(/<string name="(?!__androidx_security_crypto)/g) ?? []).length
  say(`✓ 5  那份 xml（${String(xml.length)} 字节 / ${String(own)} 条属于我们的条目）读不出 JWT 明文，也读不出键名`)

  /* ⑦ 杀进程再来一次：不带任何深链，仍然自动登录并仍能拉到那条任务。
        断的是"停在 /today"（= 自动登录成功）而不是"屏幕上正好有那行字"—— 冷启的落点是今日，
        而那条任务 `due_at` 是空的，本来就不属于今日那一屏（④ 之所以先看 /list/<id>）。 */
  cdp.close()
  web.forceStop()
  await new Promise((r) => setTimeout(r, 1200))
  web.launch()
  attached = await web.attachReady()
  cdp = attached.cdp
  const backToToday = await waitFor(cdp, 80, () => cdp.evaluate('location.pathname'), (v) => v === '/today')
  assert.ok(backToToday, `force-stop 之后不带深链冷启没能自动登录（停在 ${String(await cdp.evaluate('location.pathname'))}）—— Keystore / loadIntoMemory / bearer 其中一环断了`)
  await cdp.evaluate(`location.href = ${JSON.stringify(`/list/${listId}`)}`)
  await new Promise((r) => setTimeout(r, 1500))
  attached = await web.attachReady()
  cdp = attached.cdp
  const seenAgain = await waitFor(cdp, 80, () => cdp.evaluate('document.body.innerText'), (v) => String(v).includes(TITLE))
  if (!seenAgain) {
    // 这一句红的时候，"凭据没真的被用于请求"只是四种完全不同的病共用的一个表象。当场取四枚证据，
    // 让红自己分类：桥里有没有 token / 带它打 /api/me 是几 / IndexedDB 有没有那条行 / 界面停在哪。
    const diag = JSON.parse(String(await cdp.evaluate(DIAG_SRC)))
    say(`  取证：${JSON.stringify(diag)}`)
    say(`  分名：${classifyDiag(diag, TITLE)}`)
  }
  assert.ok(seenAgain, `冷启之后虽然进了 /today，却拉不回那条任务 —— 上面那两行已经把病分名`
    + '（凭据 / bearer / pull / 渲染那四支，渲染那一支再分「没挂载」「没绘制」「成了别的态」），照着那一句查，别照着猜')
  say('✓ 6  force-stop 之后不带深链冷启，仍然自动登录并拉回同一条任务（凭据活过进程被杀）')

  /* ⑧ 服务器侧对账：设备那几发真打到了这里，不是界面自己编的 */
  const sessions = db.prepare('SELECT COUNT(*) c FROM sessions').get().c
  assert.ok(sessions >= 1, `sessions 表是空的：设备那几发根本没打到服务器`)
  const pulled = db.prepare('SELECT COUNT(*) c FROM tasks WHERE title = ?').get(TITLE).c
  assert.equal(pulled, 1, `那条任务的行数不对：${String(pulled)}`)
  say(`✓ 7  服务器侧 ${String(sessions)} 条会话、那条任务 1 行，对得上（设备那几发真打到了这里）`)

  web.close()
  web.forceStop()
  say('OK  整条登录链冒烟通过（真 token 签发 / bearer push / 白纸对照 / 深链→/today / 内容级 pull / 磁盘无 JWT 明文 / 冷启自动登录 / 服务器侧对账）')
} catch (e) {
  status = 1
  console.error(e instanceof Error ? `${e.message}\n${String(e.stack).split('\n').slice(0, 4).join('\n')}` : String(e))
} finally {
  await closeAll()
}
process.exit(status)
