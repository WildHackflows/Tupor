#!/usr/bin/env node
// 深链交接的真机冒烟（P3 批4 / spec §4、计划 Task 24 的 Step 3「模拟器真走一遍」与判据③的端上那半段）。
// 跑法：`npm run smoke:deeplink`（需要一台连着 adb 的安卓设备或模拟器）。
//
// 共用夹具在 `tools/webview-cdp.mjs`。九格：
//  ① 普通冷启动（不是深链带起来的）：`getLaunchUrl()` 没有 url，**且私有存储里没有属于我们的条目**
//     —— 两半都是后面每一格的对照；少了后半，⑧"深链落进 Keystore"会被上一轮的残留读成通过。
//  ② 冷启动带深链：`am start -a VIEW -d "<深链>"`（**不带 `-n`** —— 所以这一格同时验的是 manifest
//     那条 VIEW+BROWSABLE+`scheme="tupor"` 过滤器真被系统解析到了本应用，写死组件名就把这件事绕过了）。
//  ③ 运行中再来一条：`handleOnNewIntent` 那一路。
//     ②③ 的判据都是"两条腿任一成立"：插件还认得这条 url，**或者**应用自己的 JS 已经把它吃进
//     Keystore（装配之后应用会先于本工具消费 —— 谁先读到都证明"到得了"，只有两条都不成立才算红）。
//     ⚠ 自 R-P3-W 起这两格注入的是**陌生编号**的链接，所以后一条腿在正常产物上不会成立；
//     两格各自还加了一条"陌生编号不许落盘"的反证，别把它们的 ✓ 读成"登录走通了"。
//  ④ `clearLaunchUrl()` 之后归空。intent 会活过进程重启，不清就是"登出后冷启被旧深链登回来"。
//  ⑤ JS 侧 `openUrl` 监听真的被叫到（`notifyListeners` 那一段唯一的运行时证据）。
//  ⑥ 注入若干条之后文档 URL 仍是 `https://localhost/…`：fragment 从没进过页面地址。
//  ⑦ 两条负例：`openExternal` 只放 http/https（`file://` 与空 url 都当场中文拒绝）。
//     正例那一路**故意不在设备上跑**：它会把应用切到后台（后续每一格都会连不上），
//     而这台模拟器的浏览器本身就不是稳定夹具。
//  ⑧ 端到端：一条带**这台设备那枚 pending 编号**的新哨兵深链 → 应用自己的 JS 把两枚落进 Keystore
//     → 从那座桥读回来 == 哨兵，同时磁盘那份 xml 里**没有**明文，而那枚编号已经作废。
//     编号是从 `TuporSecureStore` 的 `tupor.pending_login_nonce` 读回来的（R-P3-W §3.4 之后
//     `state=${tag}.S` 那种手工假链接应用不认，⑧ 必须用真的那一枚）。设备上还没有时工具经**同一座桥**
//     种一枚再读回来 —— 比对与落盘全程仍是应用自己的代码，但"应用自己点出去的那一枚"这一格没被覆盖，
//     ✓ 行里会点名说出来（要一颗烤了 `VITE_API_BASE` 的 apk 与一次真点击才补得上）。
//  ⑨ 反向（判据②）：与那枚 pending **不同**的编号拼出来的合法形状深链 → 不落 Keystore、
//     停在 `/login`、界面上真有一句中文（`不是这台设备发起的`）。这一格才是这一刀的全部价值：
//     第三方自己走完 start/callback、把它那一趟的深链递进来时，这台设备必须认出来并整条丢弃。
//
// 三条边界要说清（不许当成已覆盖）：
//  · 系统浏览器那一跳（认证中心的 /authorize 页 + Android 的"允许打开该应用"弹窗）不在本工具里 ——
//    那是要人眼与真浏览器的格子；服务器侧那一跳由 `apps/server/test/auth-native.test.ts` 的用例守着。
//  · ②③ 那两格自 R-P3-W 起注入的是陌生编号的链接，所以"应用自己把它吃进 Keystore"那一条腿在正常产物上
//    **不会**成立（应用认不出而整条丢弃）—— 它们验的只是"到得了"，别把 ✓ 读成"登录走通了"。
//  · "带着这枚 token 真打到 /api/me 并走到 /today"需要一台连得通服务器的设备（Task 24 判据③ 的后半段），
//    本工具不含 —— 现在能说的是"凭据落进了 Keystore"，还不能说"整条链走通了"。
import assert from 'node:assert/strict'
import { WebView, callPlugin, requireDevice, say } from './webview-cdp.mjs'
import { PENDING_KEY, linkFor, pendingFromStore } from './deeplink-link.mjs'

const PKG = 'top.wildcreator.tupor'
const PLUGIN = 'TuporDeepLink'
const STORE = 'TuporSecureStore'
const PREF = 'shared_prefs/tupor_secure.xml'
const ACCESS_KEY = 'tupor.access_token'
const REFRESH_KEY = 'tupor.refresh_token'
const SENT = `dl-sentinel-${Math.random().toString(36).slice(2, 10)}`

/**
 * `state` 那一位现在是**端上那枚编号**（服务器只回显它，见 `apps/server/src/routes/auth-native.ts`），
 * 手工拼 `${tag}.S` 那种假链接从此不被应用认出。所以编号必须由调用方给：
 * ⑧ 给"这台设备发出去的那一枚"（从 `TuporSecureStore` 里读回来），
 * ②③⑤⑨ 给一枚陌生的，用来只验"到得了"或"被拒"。
 * `linkFor` / `pendingFromStore` / `PENDING_KEY` 都在 `tools/deeplink-link.mjs`：那两只要能在
 * 没有设备的机器上单测（这把工具的文件头就 `requireDevice()`，import 不进来）。
 */
/** ②③⑤ 那三条只为验"到得了应用"，编号一律给陌生那一枚（正例的编号来自⑧那座桥）。 */
const STRANGER = 'stranger-nonce-00000000'
const LINK = linkFor(SENT, STRANGER)

const device = requireDevice(PKG)
say(`设备 ${device.serial}（API ${device.sdk}），apk = ${device.apkSize.toLocaleString('en-US')} 字节`)
const web = new WebView(device, { hostPort: 9334 })

const urlOf = async (cdp) => (await callPlugin(cdp, PLUGIN, 'getLaunchUrl', undefined)).value?.url ?? null
const storedAccess = async (cdp) => (await callPlugin(cdp, STORE, 'get', { key: ACCESS_KEY })).value?.value ?? null

/**
 * 把"这台设备真正发出去的那一枚 pending 编号"从 Keystore 那座桥里读回来 —— R-P3-W §3.4 之后
 * 这是唯一算数的编号：应用比对读的就是这一份存储里的同一个键。
 * 判定"读回来的这一枚能不能用"的那只纯函数在 `tools/deeplink-link.mjs`（有单测）。
 */
const readPending = async (cdp) => pendingFromStore(await callPlugin(cdp, STORE, 'get', { key: PENDING_KEY }))

/**
 * 设备上还没有那一枚时（这颗 apk 没烤 `VITE_API_BASE`，登录按钮压根发起不了 —— 见 LoginView 那一格）
 * 经**同一座桥**种一枚进去，再走 `readPending` 读回来拼链接。
 * 种的是"发起方那一份存储"，比对与落盘全程走的仍是应用自己的代码（`consumeAuthUrl`），
 * 所以这一格仍然钉住"产物里接上了 native-login/secure-store"；
 * 它没钉住的是"应用自己点出去的那一枚" —— 那要一颗烤了 API 地址的 apk 与一次真点击，
 * 记在上面那条边界里，也打在 ✓ 行里，不许闷着。
 */
async function ensurePending(cdp, nonce) {
  const found = await readPending(cdp)
  if (typeof found === 'string' && found.length >= 16) return { nonce: found, seeded: false }
  const set = await callPlugin(cdp, STORE, 'set', { key: PENDING_KEY, value: nonce })
  assert.ok(set.ok, `种 pending 编号这一步这座桥不肯写：${set.message}`)
  const back = await readPending(cdp)
  assert.equal(back, nonce, '种下去的编号读不回来 —— 那座桥的 set/get 不是同一份存储，⑧ 无从谈起')
  return { nonce: back, seeded: true }
}

/**
 * 私有存储里"属于我们的"那几条条目名（剔掉 Tink 自己的两枚 keyset —— 由来见 `smoke-secure-store.mjs`
 * 的格③ 注释）。文件还不存在时算空：那正是"注入之前"的形状。
 */
function dataEntryNames(xml) {
  return [...xml.matchAll(/<string name="([^"]+)"/g)]
    .map((m) => m[1])
    .filter((name) => !name.startsWith('__androidx_security_crypto'))
}
const readPrefsSafe = () => { try { return web.readPrivate(PREF) } catch { return '' } }

/**
 * "这条深链到得了应用"的两种成立形态，轮询取任一：① 插件的 `getLaunchUrl()` 还认得它；
 * ② 应用自己的 JS 已经把它吃进 Keystore（装配之后这是常态）。
 * 只有两条都不成立才算红 —— 反过来，任何一条成立都不足以说"落盘了"，那是⑧的活。
 */
async function delivered(cdp, url, tag, tries = 24) {
  for (let i = 0; i < tries; i += 1) {
    if (await urlOf(cdp) === url) return 'plugin'
    if (await storedAccess(cdp) === `${tag}.A`) return 'app'
    // 陌生编号会被应用**整条消费并清掉**（R-P3-W）：这时 `getLaunchUrl` 已经归空、Keystore 也不会写，
    // 两条老判据同时为假，但"应用收到并拒了"本身就是这一格的证据 —— 界面上那句中文是唯一留痕。
    // 2026-11-07 实测：应用处理得比工具轮询快时，旧判据把"已正确拒绝"误判成"没收到"。
    if ((await cdp.evaluate('document.body.innerText')).includes('不是这台设备发起的')) return 'rejected'
    await new Promise((r) => setTimeout(r, 250))
  }
  return null
}

// 白纸：杀干净 + 擦掉私有存储，然后普通冷启一次。
web.forceStop()
try { device.dev('shell', 'run-as', PKG, 'rm', '-rf', 'shared_prefs') } catch { /* 目录本来就没有 */ }
web.launch()
let attached = await web.attachReady()
let cdp = attached.cdp
say(`WebView 目标：${attached.url}（标题「${attached.title}」，pid=${attached.pid}）`)

/* ① 对照 */
{
  const plugins = await cdp.evaluate(`Object.keys((globalThis.Capacitor && globalThis.Capacitor.Plugins) || {}).sort()`)
  assert.ok(plugins.includes(PLUGIN), `桥里没有 ${PLUGIN}：插件名或注册位错了。桥里有：${plugins.join(', ')}`)
  assert.ok(plugins.includes(STORE), `桥里没有 ${STORE}：⑧ 无从谈起。桥里有：${plugins.join(', ')}`)
  assert.equal(await urlOf(cdp), null, '普通冷启动（不是深链带起来的）却读到了 url')
  const names = dataEntryNames(readPrefsSafe())
  assert.equal(names.length, 0, `注入之前 ${PREF} 里已经有 ${names.length} 条条目，⑧ 量的就只是"上一轮没擦干净"`)
  say('✓ 1  两座桥都在，普通冷启动读不到 url、私有存储里没有残留（后面每一格的对照）')
}

/* ② 冷启动带深链：走 `load()` 里那条 intent */
{
  web.close()
  web.forceStop()
  web.launchWithUrl(LINK)
  attached = await web.attachReady()
  cdp = attached.cdp
  const how = await delivered(cdp, LINK, SENT)
  assert.ok(how !== null, `深链冷启动没把 url 交给应用（manifest 的 VIEW/BROWSABLE 过滤器或 scheme 不对）：期望 ${LINK}`)
  assert.notEqual(await storedAccess(cdp), `${SENT}.A`, '陌生编号的深链竟然落了盘 —— R-P3-W 那一环在产物里没接上')
  say(`✓ 2  冷启动那条 intent 到得了应用（证据：${how === 'app' ? 'JS 已把它落进 Keystore' : '插件 getLaunchUrl'}；陌生编号那一条没有落盘）`)
}

/* ③ 运行中再来一条：走 `handleOnNewIntent` */
{
  const tag = `${SENT}-second`
  const url = linkFor(tag, STRANGER)
  web.launchWithUrl(url)
  const how = await delivered(cdp, url, tag)
  assert.ok(how !== null, `应用已在运行时那条 intent 没落到应用（onNewIntent 那一路断了）：期望 ${url}`)
  assert.notEqual(await storedAccess(cdp), `${tag}.A`, '陌生编号的深链在运行中那一条路上竟然落了盘')
  say(`✓ 3  运行中收到的深链也到得了（证据：${how === 'app' ? 'JS 已把它落进 Keystore' : '插件 getLaunchUrl'}；陌生编号那一条没有落盘）`)
}

/* ④ clearLaunchUrl 之后归空 */
{
  const c = await callPlugin(cdp, PLUGIN, 'clearLaunchUrl', undefined)
  assert.ok(c.ok, `clearLaunchUrl 失败：${c.message}`)
  assert.equal(await urlOf(cdp), null, 'clearLaunchUrl 之后还读得到 —— 登出后冷启会被旧深链悄悄登回来')
  say('✓ 4  clearLaunchUrl 之后归空（同一条链接不会被吃两次）')
}

/* ⑤ openUrl 事件真的发出来 */
{
  await cdp.evaluate(`globalThis.__dl = []; Capacitor.Plugins['${PLUGIN}'].addListener('openUrl', (e) => { globalThis.__dl.push((e && e.url) ?? null) }); globalThis.__dl.length`)
  const url = linkFor(`${SENT}-third`, STRANGER)
  web.launchWithUrl(url)
  let seen = []
  for (let i = 0; i < 24; i += 1) {
    seen = await cdp.evaluate('globalThis.__dl || []')
    if (seen.includes(url)) break
    await new Promise((r) => setTimeout(r, 300))
  }
  assert.ok(seen.includes(url), `JS 侧的 openUrl 监听没被叫到，收到的是：${JSON.stringify(seen)}`)
  say(`✓ 5  运行中收到新 intent 时 openUrl 事件真的发到了 JS（本监听累计收到 ${seen.length} 条，含注册前补发的）`)
}

/* ⑥ fragment 从不进文档 URL */
{
  const href = await cdp.evaluate('location.href')
  assert.ok(!String(href).includes(SENT), `深链里的哨兵出现在文档 URL 上：${href}`)
  assert.ok(String(href).startsWith('https://localhost'), `SPA 的文档 Origin 不是 https://localhost：${href}`)
  say(`✓ 6  注入三条深链之后，文档 URL 仍然是 ${href}（fragment 从没进过页面地址）`)
}

/* ⑦ 两条负例：openExternal 只放 http/https */
{
  const bad1 = await callPlugin(cdp, PLUGIN, 'openExternal', { url: `file:///data/data/${PKG}/${PREF}` })
  assert.equal(bad1.ok, false, 'file:// 居然能从这座桥开出去 —— 那是白送的任意文件读')
  assert.match(bad1.message, /只能用 http 或 https/, `file:// 的拒绝没说人话：${bad1.message}`)
  const bad2 = await callPlugin(cdp, PLUGIN, 'openExternal', { url: '' })
  assert.equal(bad2.ok, false, '空 url 没被拒')
  assert.match(bad2.message, /url 不能为空/, `空 url 的拒绝没说人话：${bad2.message}`)
  say('✓ 7  openExternal 拒掉 file:// 与空 url（中文），只认 http/https')
}

/* ⑧ 端到端：一条带**这台设备那枚 pending 编号**的新哨兵深链，经应用自己的 JS 落进 Keystore，磁盘上没有明文 */
{
  const tag = `dl-final-${Math.random().toString(36).slice(2, 10)}`
  // 编号从桥上读回来 —— 这是口径变更之后唯一算数的一枚（手工 `${tag}.S` 那种假链接应用不认）。
  const pending = await ensurePending(cdp, `pending-${SENT}`)
  const url = linkFor(tag, pending.nonce)
  web.launchWithUrl(url)
  let stored = null
  for (let i = 0; i < 40 && stored !== `${tag}.A`; i += 1) {
    stored = await storedAccess(cdp)
    if (stored !== `${tag}.A`) await new Promise((r) => setTimeout(r, 250))
  }
  assert.equal(stored, `${tag}.A`, `注入深链之后应用没有把 access_token 落进 Keystore（产物里没接上，或 drain/监听那条路断了，或比对没认出编号 ${pending.nonce}）`)
  const rg = await callPlugin(cdp, STORE, 'get', { key: REFRESH_KEY })
  assert.equal(rg.value?.value, `${tag}.R`, 'refresh_token 没落进去')
  const xml = readPrefsSafe()
  assert.ok(dataEntryNames(xml).length >= 2, `磁盘上属于我们的条目只有 ${dataEntryNames(xml).length} 条`)
  assert.ok(!xml.includes(tag), '凭据明文躺在磁盘上 —— 落错了地方（与 smoke:secure-store 的格③ 是同一道门的两端）')
  // 用过即作废：落盘之后那一枚 pending 必须已经从桥上没了（判据③ 的设备侧证据）。
  assert.equal(await readPending(cdp), null, '编号用过之后还躺在桥上 —— 同一条链还能再被吃一次')
  say(`✓ 8  深链里的两枚凭据经应用自己的 JS 落进了 Keystore（读回 ${tag}.A…，磁盘上读不出明文；`
    + `编号来自${pending.seeded ? '工具经同一座桥种下去的那一枚（"应用自己点出去的那一枚"仍欠，见文件头边界）' : '应用自己发出去、桥上读回的那一枚'}，用过之后已作废）`)
}

/* ⑨ 反向（R-P3-W 判据②）：陌生编号的合法形状深链 —— 不落盘、停在登录屏、界面上真有一句中文 */
{
  // 先把⑧落进去的那两枚抹掉并重启，让屏幕确实停在 /login：
  // 否则这一格红的时候分不清是"被拒"还是"已经登录了所以没地方显示那句话"。
  const cleared = await callPlugin(cdp, STORE, 'clear', undefined)
  assert.ok(cleared.ok, `clear 那座桥不肯擦：${cleared.message}`)
  web.close()
  web.forceStop()
  web.launch()
  attached = await web.attachReady()
  cdp = attached.cdp
  assert.equal(await storedAccess(cdp), null, '重启之后 Keystore 里还留着⑧那两枚，这一格的"没落盘"就读不出来了')
  // 这一枚是"这台设备刚刚发出去的"，下面那条链的编号与它**不同** —— 于是拒的理由只能是比对不等，
  // 而不是"手里根本没有可比对的值"（那两种病在界面上长得一样，在判据上完全不同）。
  const pending = await ensurePending(cdp, `pending-${SENT}-stranger-host`)
  const tag = `dl-stranger-${Math.random().toString(36).slice(2, 10)}`
  const url = linkFor(tag, `${pending.nonce}-not-mine`)
  web.launchWithUrl(url)
  let line = ''
  for (let i = 0; i < 40 && !line.includes('不是这台设备发起的'); i += 1) {
    line = String(await cdp.evaluate('document.body ? document.body.innerText : ""'))
    if (!line.includes('不是这台设备发起的')) await new Promise((r) => setTimeout(r, 250))
  }
  assert.notEqual(await storedAccess(cdp), `${tag}.A`, '陌生编号的深链落了盘 —— 这台手机会登在别人账号上，界面上毫无异常')
  assert.match(line, /不是这台设备发起的/, `屏幕上没有那句中文，用户只看见"点了登录没反应"；当前屏幕文本：${line.slice(0, 160)}`)
  const href = String(await cdp.evaluate('location.href'))
  assert.match(href, /\/login/, `被拒之后屏幕不该离开登录屏，实际停在：${href}`)
  say(`✓ 9  陌生编号的深链被整条丢弃：没落 Keystore、停在 ${href}、界面上有那句中文`)
}

web.close()
web.forceStop()
say('OK  深链交接冒烟通过（对照 / 冷启与运行中两条路径 / clear 归空 / openUrl 事件 / fragment 不进文档 URL / openExternal 两条负例 / 用这台设备那枚编号端到端落进 Keystore 且用过即作废 / 陌生编号整条丢弃且屏幕上有那句中文）')
