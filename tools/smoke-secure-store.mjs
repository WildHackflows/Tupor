#!/usr/bin/env node
// TuporSecureStore 的真机冒烟（P3 批4 / spec §4 R-P3-2、计划 Task 23 那两格验收）。
// 跑法：`npm run smoke:secure-store`（需要一台连着 adb 的安卓设备或模拟器）。
//
// 它证明的是 `apps/web/test/secure-store.test.ts` 在 jsdom 里给不出的那两格，一句都不含糊：
//   格①「强制停止再冷启，登录态还在」—— 真 `am force-stop` 杀进程，重开之后从 JS 侧读回同一串哨兵。
//        这一格量的是 `commit()` 而不是 `apply()`（异步落盘在窗口里被杀就等于没写），
//        以及密钥库的主密钥**重启之后还能再派生出来**（换一台没解锁过的机器它就是拿不到）。
//   格②「磁盘上读不出 token 明文」—— 用 `adb shell run-as <包名> cat shared_prefs/tupor_secure.xml`
//        直接读那个文件，断三件事：不含哨兵明文、不含键名明文（AES256_SIV 那档）、
//        **并且文件里确实有条目**（阳性对照）。最后这条不是装饰：没有它，"根本没写成功"
//        也能把前两句话读成通过 —— 这一类"看着有判据其实空转"在本仓已经印过好几回。
//
// 走 JS 侧调插件而不是直接测 Java，是因为真正没人验过的是**那对跨文件字面量**：
// `@CapacitorPlugin(name = "TuporSecureStore")` 与 WebView 里 `Capacitor.Plugins['TuporSecureStore']`
// 分处两个语言两套构建，改一边不改另一边就是"原生模式永远取不到插件"；MainActivity 里
// `registerPlugin` 挪到 `super.onCreate` 之后也是同一个症状（桥已经建好了）。源码护栏钉得住字面量，
// 钉不住运行时可达性 —— 所以这里要真连进去调一次。
//
// 四条本机实测到的坑，写死在下面对应的位置：
//  · 模拟器**别加** `-qemu -enable-kvm`：这台机器是 Windows + WHPX，加了会得到
//    `qemu-system-x86_64-headless.exe: -machine accel=kvm: No accelerator found` 然后立刻退出。
//    什么加速参数都不写，它自己会选 WHPX（实测 `Windows Hypervisor Platform accelerator is operational`）。
//  · WebView 的 devtools socket 名字**带 pid**（`@webview_devtools_remote_<pid>`），
//    所以 force-stop 之后必须重新取一次，接着转旧端口号会连到一具尸体。
//  · Capacitor 的 `call.reject()` 到 JS 侧是一个**对象**，`String(e)` 得到 `[object Object]`；
//    要取 `e.message`，否则负例那两格永远断不到中文。
//  · `run-as` 只对 debuggable 包装得上（release 包这条口子是关的，那是设计不是 bug）。
import assert from 'node:assert/strict'
import { WebView, callPlugin, requireDevice, say } from './webview-cdp.mjs'

const PKG = 'top.wildcreator.tupor'
const PREF = 'shared_prefs/tupor_secure.xml'
const ACCESS_KEY = 'tupor.access_token'
const REFRESH_KEY = 'tupor.refresh_token'
const PLUGIN = 'TuporSecureStore'

const device = requireDevice(PKG)
say(`设备 ${device.serial}（API ${device.sdk}），apk = ${device.apkSize.toLocaleString('en-US')} 字节`)
const web = new WebView(device)

// 先清成一张白纸：上一轮残留会让"键名也加密"那格读到旧条目，也会让落盘那格分不清是谁写的。
web.forceStop()
try { device.dev('shell', 'run-as', PKG, 'rm', '-rf', 'shared_prefs') } catch { /* 目录本来就没有 */ }
web.launch()

const sentA = `AT-${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`
const sentR = `RT-${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`

let attached = await web.attachReady()
let cdp = attached.cdp
say(`WebView 目标：${attached.url}（标题「${attached.title}」，pid=${attached.pid}）`)

/* 格 0：插件从 JS 侧真够得着（跨语言那对字面量 + MainActivity 注册位） */
{
  const shape = await cdp.evaluate(`({
    hasCapacitor: Boolean(globalThis.Capacitor),
    native: Boolean(globalThis.Capacitor && globalThis.Capacitor.isNativePlatform && globalThis.Capacitor.isNativePlatform()),
    plugins: Object.keys((globalThis.Capacitor && globalThis.Capacitor.Plugins) || {}).sort(),
  })`)
  assert.ok(shape.hasCapacitor, 'apk 的 WebView 里没有 window.Capacitor')
  assert.ok(shape.native, 'Capacitor.isNativePlatform() 在 apk 里回假 —— 那外壳不是原生模式')
  assert.ok(shape.plugins.includes('TuporSecureStore'),
    `插件没注册进桥。桥里有的是：${shape.plugins.join(', ')}`)
  say(`✓ 0  原生壳认得 TuporSecureStore（桥里的插件：${shape.plugins.join(', ')}）`)
}

/* 格 1：写两枚都成功，keys() 读得回来 */
{
  const a = await callPlugin(cdp, PLUGIN, 'set', { key: ACCESS_KEY, value: sentA })
  assert.ok(a.ok, `写 access_token 失败：${a.message}`)
  const r = await callPlugin(cdp, PLUGIN, 'set', { key: REFRESH_KEY, value: sentR })
  assert.ok(r.ok, `写 refresh_token 失败：${r.message}`)
  const k = await callPlugin(cdp, PLUGIN, 'keys', undefined)
  assert.ok(k.ok, `keys() 失败：${k.message}`)
  const names = [...(k.value?.keys ?? [])].sort()
  assert.deepEqual(names, [ACCESS_KEY, REFRESH_KEY], `keys() 回来的不是那两枚：${JSON.stringify(names)}`)
  const g = await callPlugin(cdp, PLUGIN, 'get', { key: ACCESS_KEY })
  assert.equal(g.value?.value, sentA, '刚写进去就读不回来')
  say(`✓ 1  两枚都写得进、读得回，keys() == [${names.join(', ')}]`)
}

/* 格 2：两条负例 —— set 不许静默删除，空 key 不许当"没有" */
{
  const n1 = await callPlugin(cdp, PLUGIN, 'set', { key: ACCESS_KEY, value: null })
  assert.equal(n1.ok, false, 'set 传了 null 值居然成功了 —— 那"深链没解析出 token"就会把登录态擦掉还报 OK')
  assert.match(n1.message, /要删除请用 remove/, `set 的拒绝没说人话：${n1.message}`)
  const still = await callPlugin(cdp, PLUGIN, 'get', { key: ACCESS_KEY })
  assert.equal(still.value?.value, sentA, '被 null 值那一次调用改掉了 —— 口径 4 破了')

  const n2 = await callPlugin(cdp, PLUGIN, 'get', { key: '' })
  assert.equal(n2.ok, false, '空 key 居然没被拒')
  assert.match(n2.message, /key 不能为空/, `空 key 的拒绝没说人话：${n2.message}`)
  say('✓ 2  set 传空值 / get 传空 key 都当场拒绝，且没把已有凭据改掉')
}

/**
 * xml 里属于"我们的凭据"的那几条条目名。
 * 为什么要剔掉 `__androidx_security_crypto_*_keyset__`：那是 Tink 自己的两枚子密（AES-SIV 键表、
 * AES-GCM 值表），被 Keystore 主密钥包住之后存在同一个文件里 —— 实测 `clear()` 之后它们仍然在（本机：
 * 1144 字节 / 只剩这两条），所以"条目数归零"是个错的判据，会把一次正确的清空读成失败。
 */
function dataEntryNames(xml) {
  return [...xml.matchAll(/<string name="([^"]+)"/g)]
    .map((m) => m[1])
    .filter((name) => !name.startsWith('__androidx_security_crypto'))
}

/* 格 3（验收格②）：磁盘那个 xml 里既没有值明文，也没有键名明文 —— 带阳性对照 */
{
  const xml = web.readPrivate(PREF)
  const names = dataEntryNames(xml)
  assert.ok(names.length >= 2,
    `阳性对照红：${PREF} 里属于我们的条目只有 ${names.length} 条，等于"根本没落盘"，那下面两句"读不出明文"就是空话`)
  assert.ok(!xml.includes(sentA), 'access_token 明文就躺在 xml 里 —— 这道门是装饰')
  assert.ok(!xml.includes(sentR), 'refresh_token 明文就躺在 xml 里 —— 这道门是装饰')
  assert.ok(!xml.includes(ACCESS_KEY) && !xml.includes(REFRESH_KEY),
    '键名是明文（少了 PrefKeyEncryptionScheme.AES256_SIV 的话就是这样，磁盘上连"存了哪两枚"都能读出来）')
  const sample = xml.replace(/\s+/g, ' ').slice(0, 160)
  say(`✓ 3  ${PREF}：${xml.length} 字节 / ${names.length} 条属于我们的密文条目，值与键名都读不出明文（片段：${sample}…）`)
}

/* 格 4（验收格①）：force-stop 杀干净，冷启之后那两枚还在 */
{
  web.close()
  web.forceStop()
  await new Promise((r) => setTimeout(r, 1200))
  web.launch()
  attached = await web.attachReady()
  cdp = attached.cdp
  assert.notEqual(attached.pid, undefined, '重启之后没拿到 pid')
  const a = await callPlugin(cdp, PLUGIN, 'get', { key: ACCESS_KEY })
  const r = await callPlugin(cdp, PLUGIN, 'get', { key: REFRESH_KEY })
  assert.ok(a.ok && r.ok, `冷启读不回来：${a.message ?? ''} ${r.message ?? ''}`)
  assert.equal(a.value?.value, sentA, '强制停止之后 access_token 变了或没了 —— commit 那一格白写了')
  assert.equal(r.value?.value, sentR, '强制停止之后 refresh_token 变了或没了 —— commit 那一格白写了')
  say(`✓ 4  force-stop（旧 pid）→ 冷启（新 pid=${attached.pid}）→ 那两枚原样读回（Keystore 重启可解 + 真的落过盘）`)
}

/* 格 5：clear() 之后属于我们的那两条都没了（keyset 那两枚是库自己的，不含用户凭据） */
{
  const c = await callPlugin(cdp, PLUGIN, 'clear', undefined)
  assert.ok(c.ok, `clear() 失败：${c.message}`)
  const a = await callPlugin(cdp, PLUGIN, 'get', { key: ACCESS_KEY })
  assert.ok(a.ok, `clear 之后连读都读不了：${a.message}`)
  assert.ok(a.value?.value == null, 'clear() 没把 access_token 清掉')
  const r = await callPlugin(cdp, PLUGIN, 'get', { key: REFRESH_KEY })
  assert.ok(r.value?.value == null, 'clear() 没把 refresh_token 清掉')
  const xml = web.readPrivate(PREF)
  assert.ok(!xml.includes(sentA) && !xml.includes(sentR), 'clear 之后磁盘上还能读到那两枚')
  const left = dataEntryNames(xml)
  assert.equal(left.length, 0, `clear 之后还留着 ${left.length} 条属于我们的条目：${left.join(', ')}`)
  const k = await callPlugin(cdp, PLUGIN, 'keys', undefined)
  assert.deepEqual(k.value?.keys ?? [], [], `clear 之后 keys() 还回东西：${JSON.stringify(k.value?.keys)}`)
  say('✓ 5  clear() 之后属于我们的条目归零、keys() 空、磁盘读不到那两枚 —— 登出这一跳不留凭据')
}

/* 收尾：别把 app 留在后台、别占着端口号 */
web.close()
web.forceStop()

say(`OK  TuporSecureStore 真机冒烟通过（插件可达 / 读写与两条负例 / 磁盘无明文含阳性对照 / force-stop 之后还在 / clear 清干净）`)
