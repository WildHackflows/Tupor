#!/usr/bin/env node
// 桌面壳的端到端冒烟：起**真 Electron**，加载**真 `apps/web/dist`**，逐格打印 PASS/FAIL 并以失败格数决定退出码。
//
// 为什么需要它：`test:desktop` 那一腿全是 Node 里的纯逻辑，它证明不了"窗口真能开、协议真生效、
// 页面真挂上 Vue"。而这几格恰恰是只有真进程才看得见的（`registerSchemesAsPrivileged` 的调用位置、
// 沙箱 preload 的 CommonJS 形状、CSP 会不会把首屏挡掉 —— 每一格错了都只是"白屏"，日志里一句真话没有）。
//
// 前置与退出码纪律照 `tools/docker-probe.mjs` 的先例：**缺前置就大声非 0 并写明缺什么，绝不 skip 成绿**。
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { createServer } from 'node:http'
import { freePort } from './free-port.mjs'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const HERE = fileURLToPath(import.meta.url)
const REPO = resolve(HERE, '..', '..')

/** 逐格记账，末尾按失败数决定退出码。 */
const results = []
const record = (name, pass, detail) => {
  results.push({ name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  —— ${detail}`}`)
}

const die = (msg) => {
  console.error(`前置不足：${msg}`)
  process.exit(1)
}

// ---- 前置三件：Electron 本体、编好的主进程、web 产物 ----
let electronPath
try {
  electronPath = require('electron')
} catch {
  die('没有 `electron` 这个依赖。本机装法：npm install（Electron 二进制走 npmmirror，见 README §3.6）')
}
if (typeof electronPath !== 'string' || !existsSync(electronPath)) {
  die(`Electron 二进制不在位（解析到 ${JSON.stringify(electronPath)}）。跑一次 npm rebuild electron 或重装依赖`)
}
const MAIN = join(REPO, 'apps', 'desktop', 'dist', 'main', 'main.js')
if (!existsSync(MAIN)) die(`桌面壳还没编译：缺 ${MAIN}，先跑 npm run build:desktop`)
const WEB_INDEX = join(REPO, 'apps', 'web', 'dist', 'index.html')
if (!existsSync(WEB_INDEX)) die('缺 apps/web/dist/index.html，先跑 npm run build（smoke:desktop 跑的是生产 dist，不是 vite dev）')

const { _electron: electron } = require('playwright')
// profile 不放系统 Temp：实测在 Temp 里应用写成功 461 字节的凭据文件，工具在同一秒同一路径查不到
// （两边路径字符串逐字相同，`writeFileSync` 也没抛）。改放到仓库里被 gitignore 的 `out/` 下，
// 是为了把"Temp 目录的清理/杀软动作"这一层从判据里摘出去 —— 判据不该测操作系统对临时目录做了什么。
const profile = join(REPO, 'out', `smoke-desktop-profile`)
rmSync(profile, { recursive: true, force: true })
mkdirSync(profile, { recursive: true })

/** 跑一格并吞掉异常：冒烟工具不该因为某一格炸了就整条不报。 */
// 主进程的 stdout/stderr 进这个缓冲：红了的时候「凭据写盘失败」那类真话要出现在报告里（实测靠它定位过一次）。
const mainLog = []
const step = async (name, fn) => {
  try {
    const detail = await fn()
    record(name, true, detail ?? '')
  } catch (e) {
    const tail = mainLog.join('').replace(/\s+/g, ' ').slice(-260)
    record(name, false, String(e instanceof Error ? e.message : e).slice(0, 200) + (tail === '' ? '' : ' ｜ 主进程日志尾部：' + tail))
  }
}

const EXPECTED_CELLS = 12
// 真后端 + 极小认证上游：深链登录那一跳要在**真的 Express、真的 SQLite、真的 JWT** 上过一遍。
// 上游只实现 `POST /api/token` 这一条（`services/sso-client.ts` 唯一会打的端点），认得本次预发的那枚码；
// 它记下每次兑换，于是"授权码一次性"与"整跳只兑换一次"都是可观测的。
const issuedCodes = new Set(['e2e-code-1'])
const tokenCalls = []
const ssoPort = await freePort()
const ssoStub = createServer((rq, rs) => {
  let raw = ''
  rq.on('data', (c) => { raw += c })
  rq.on('end', () => {
    const url = new URL(rq.url ?? '/', 'http://stub')
    // 认证中心那两跳：`/authorize` 收下 client_id/redirect_uri/state，模拟"用户同意"回跳。
    // 真认证中心不在这里验（那是外部前置），这里只验证**本仓拼出来的 URL**能走完这一条链。
    if (url.pathname === '/authorize') {
      const redirect = url.searchParams.get('redirect_uri') ?? ''
      const state = url.searchParams.get('state') ?? ''
      if (redirect === '') {
        rs.writeHead(400, { 'content-type': 'application/json' })
        rs.end('{"error":"missing redirect_uri"}')
        return
      }
      const to = new URL(redirect)
      to.searchParams.set('sso_code', 'e2e-code-1')
      // 上游**会回显 state**（P2 spec §2 M13 读源码核实）；回显的是服务器签的那一串，
      // 服务器在 callback 里验完签后只把设备编号放回深链（R-P3-W §3.3）。
      to.searchParams.set('state', state)
      // 登录窗口会自己把这一跳走完；工具只需要留下**完整**的 callback URL（带 code 与 state）
      // 给后面"重放必须 400"那一格 —— 少了 code 的那条会以"缺参数"400，测不到"用过即作废"。
      lastCallbackUrl = to.toString()
      rs.writeHead(302, { location: to.toString() })
      rs.end()
      return
    }
    if (url.pathname !== '/api/token') {
      rs.writeHead(404, { 'content-type': 'application/json' })
      rs.end('{}')
      return
    }
    let parsed = {}
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = {}
    }
    const code = String(parsed.code ?? '')
    const ok = issuedCodes.has(code)
    tokenCalls.push({ code, ok })
    if (ok) issuedCodes.delete(code)
    rs.writeHead(ok ? 200 : 400, { 'content-type': 'application/json' })
    rs.end(JSON.stringify(ok
      ? { access_token: 'opaque.upstream.token', token_type: 'Bearer', user: { id: '4321', username: 'e2e-alice', email: 'e2e@example.com', role: 'user' } }
      : { error: '授权码无效或已过期' }))
  })
})
await new Promise((resolveListen, rejectListen) => ssoStub.listen(ssoPort, '127.0.0.1', (e) => (e ? rejectListen(e) : resolveListen())))

const srvPort = await freePort()
const srvData = join(profile, 'server-data')
const serverLog = []
const server = spawn(process.execPath, ['--conditions=production', join(REPO, 'apps', 'server', 'dist', 'index.js')], {
  cwd: REPO,
  env: {
    ...process.env,
    NODE_ENV: 'development',
    PORT: String(srvPort),
    DATA_DIR: srvData,
    WEB_DIST_DIR: join(REPO, 'apps', 'web', 'dist'),
    SSO_BASE_URL: 'http://127.0.0.1:' + String(ssoPort),
    SSO_CLIENT_ID: 'tupor-e2e',
    SSO_CLIENT_SECRET: 'e2e-secret',
    JWT_SECRET: '0123456789abcdef0123456789abcdef',
    TRUST_PROXY_HOPS: '0',
    // `/auth/native/start` 只认白名单里的来源：冒烟里站点与 API 是同一台一次性服务器。
    ALLOWED_ORIGINS: 'http://127.0.0.1:' + String(srvPort),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
server.stdout.on('data', (b) => serverLog.push(String(b)))
server.stderr.on('data', (b) => serverLog.push(String(b)))
const serverBase = 'http://127.0.0.1:' + String(srvPort)
// 桌面壳这一侧的环境：三枚 origin 全指向这台一次性服务器（站点与 API 同源）。
// 不再需要"打开浏览器"的桩：登录走应用内窗口（`auth-window.ts`），一次外部进程都不起。
const appEnv = {
  ...process.env,
  TUPO_API_BASE: serverBase,
  TUPO_SSO_BASE: serverBase,
  TUPO_WEB_ORIGIN: serverBase,
}
// **必须去掉这一个**：本机（以及任何从 Electron 宿主里跑命令的终端）可能带着
// `ELECTRON_RUN_AS_NODE=1` —— 那是"把 electron.exe 当纯 Node 用"的开关。带着它启动，
// Electron 根本不开主进程那套内置模块：`import ... from 'electron'` 解析到 npm 包装里的
// 路径字符串，症状是 Playwright 只丢一句 "Process failed to launch!"，而真话在主进程 stderr 里
// （2026-11 实测：`does not provide an export named 'Menu'` / `app` 是 undefined）。
delete appEnv.ELECTRON_RUN_AS_NODE
// 后端起不来就是前置问题，大声非 0（与缺 Electron、缺 dist 同一族处置）
{
  const deadlineHealth = Date.now() + 20_000
  let healthy = false
  while (Date.now() < deadlineHealth && !healthy) {
    try {
      healthy = (await fetch(serverBase + '/api/health')).ok
    } catch {
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  if (!healthy) {
    console.error('前置不足：真后端 20s 内没答 /api/health。先跑 npm run build，再重试。日志尾部：' + serverLog.slice(-6).join(''))
    process.exit(1)
  }
}
// 凭据落在哪儿由应用自己说：工具猜路径会得到「文件不存在」这种假红（实测猜错过一次）。
const tokenFileOf = async () => join(await app.evaluate(({ app: ea }) => ea.getPath('userData')), 'tokens.enc')

let app = null
/** 上面那一格真的打到过的 callback URL（重放那一格拿它再打一次，必须 400）。 */
let lastCallbackUrl = ''
// 看门狗：这一族工具最怕的不是某格红，而是**卡住不出声**（窗口永不 ready 时 Playwright 会挂在 launch 里，
// 外层只能靠 kill，退出码就不是它自己的了）。2026-10-05 做变异时实测到的正是这一格。
const deadline = setTimeout(() => {
  console.error(`FAIL  总超时 240s：只判定出 ${String(results.length)}/${String(EXPECTED_CELLS)} 格，桌面壳没在预算里给出可判定的窗口（白屏或加载挂死）`)
  process.exit(1)
}, 240_000)
/** 起一扇壳（首次与"重启之后"两处共用；参数只影响这一次测试进程）。 */
const launchApp = () => electron.launch({
  executablePath: electronPath,
  // `--no-sandbox --disable-gpu` 是**冒烟夹具**的参数，不是产品默认值：
  // 2026-11 本机实测，Electron 44 在同一台机器上带 `--inspect`（Playwright 必带）启动时，
  // 沙箱/GPU 初始化会当场 exit 3 且一行日志都不留；同一份 dist 裸启动是正常的。
  // 这两枚只影响这一次测试进程，装给用户的 exe 不带它们。
  args: ['--no-sandbox', '--disable-gpu', MAIN, `--user-data-dir=${profile}`],
  env: appEnv,
  timeout: 60_000,
})
try {
  app = await launchApp()
} catch (e) {
  // launch 失败必须**占一格**：少一格就少一格，末尾那句"判定数不等于预期数"会把它拦下来。
  record('起 Electron 进程', false, String(e instanceof Error ? e.message : e).replace(/\s+/g, ' ').slice(0, 220))
}
if (app !== null) {
  app.process().stdout.on('data', (b) => mainLog.push(String(b)))
  app.process().stderr.on('data', (b) => mainLog.push(String(b)))
  await step('真窗口起得来，标题是 Tupor', async () => {
    const win = await app.firstWindow({ timeout: 30_000 })
    const title = await win.title()
    if (!title.includes('Tupor')) throw new Error(`窗口标题是 ${JSON.stringify(title)}`)
    return `标题=${JSON.stringify(title)}`
  })

  await step('页面跑在本地特权协议上：location.origin === app://tupor', async () => {
    const win = app.windows()[0]
    const origin = await win.evaluate(() => location.origin)
    if (origin !== 'app://tupor') throw new Error(`origin=${JSON.stringify(origin)}（协议没按特权方式注册时这里会变成 null 或 http://localhost）`)
    const secure = await win.evaluate(() => window.isSecureContext)
    if (secure !== true) throw new Error(`isSecureContext=${String(secure)}（crypto.subtle 与 SW 都靠它）`)
    return `origin=${origin} / isSecureContext=${String(secure)}`
  })

  await step('Vue 真挂载上了（#app 里不是空的）', async () => {
    const win = app.windows()[0]
    await win.waitForFunction(() => {
      const root = document.getElementById('app')
      return root !== null && root.childElementCount > 0
    }, undefined, { timeout: 20_000 })
    const text = await win.evaluate(() => (document.getElementById('app')?.textContent ?? '').trim().slice(0, 40))
    if (text === '') throw new Error('#app 有子元素但一句文字都没有')
    return `首屏文字=${JSON.stringify(text)}`
  })

  await step('沙箱 preload 只交出那七枚（三个信号 + 三座窄桥 + 应用内登录），一个令牌都没有', async () => {
    const win = app.windows()[0]
    const facade = await win.evaluate(() => {
      const d = globalThis.__tuporDesktop
      if (d === undefined) return null
      return { keys: Object.keys(d).sort().join(','), platform: d.platform, webOrigin: d.webOrigin, appVersion: d.appVersion }
    })
    if (facade === null) throw new Error('window.__tuporDesktop 不存在：preload 没被加载（或不是 .cjs 形状）')
    if (facade.keys !== 'appVersion,onQuickAddText,onReminderFired,platform,scheduleReminders,startLogin,webOrigin') {
      throw new Error(`暴露的键=${facade.keys}（七枚之外多一个都算泄漏：这里绝不该出现令牌）`)
    }
    if (facade.platform !== 'windows') throw new Error(`platform=${JSON.stringify(facade.platform)}`)
    if (!/^https?:\/\/[^/]+$/.test(facade.webOrigin)) throw new Error(`webOrigin=${JSON.stringify(facade.webOrigin)} 不是纯 origin，登录那一跳会被认证中心的前缀比对拒掉`)
    if (facade.appVersion === '') throw new Error('appVersion 是空串：additionalArguments 没传到沙箱 preload')
    return `keys=${facade.keys} / webOrigin=${facade.webOrigin} / version=${facade.appVersion}`
  })

  await step('桌面壳里一次都没有试图注册 SW（判据：重载一轮之后，控制台不留那句注册失败）', async () => {
    const win = app.windows()[0]
    const noisy = []
    win.on('console', (msg) => {
      const t = msg.text()
      if (t.includes('Service Worker 注册失败') || t.includes('这台浏览器不支持 Service Worker')) noisy.push(t)
    })
    await win.reload({ waitUntil: 'load' })
    await win.waitForFunction(() => {
      const root = document.getElementById('app')
      return root !== null && root.childElementCount > 0
    }, undefined, { timeout: 20_000 })
    await win.waitForTimeout(1200)
    if (noisy.length > 0) throw new Error(`sw.ts 的第三道门没生效，控制台留下了：${noisy[0].slice(0, 140)}`)
    // 顺带量一句真相：自定义协议下 SW 本来就不可用（实测 `getRegistrations()` 抛 InvalidStateError、
    // `register()` 报 "The URL protocol of the current origin ('app://tupor') is not supported"）。
    // 所以这道门守的不是"少一层缓存"，而是"每开一次窗少一句没人接的红字"。
    const regs = await win.evaluate(async () => {
      try {
        return String((await navigator.serviceWorker.getRegistrations()).length)
      } catch (e) {
        return `unavailable(${String(e && e.name)})`
      }
    })
    return `0 句注册失败；getRegistrations() → ${regs}`
  })

  await step('/api/* 经主进程反代打到**真后端**：未登录时后端那句 401 + AUTH_EXPIRED 原样透出，盘上没有凭据文件', async () => {
    const win = app.windows()[0]
    const got = await win.evaluate(async () => {
      const res = await fetch('/api/me', { credentials: 'same-origin' })
      return { status: res.status, body: await res.text() }
    })
    if (got.status !== 401) throw new Error('status=' + String(got.status) + '（未登录必须是后端的 401，不许是 501/502/200）')
    if (!got.body.includes('AUTH_EXPIRED')) throw new Error('错误体不是后端那一份：' + got.body.slice(0, 80))
    const file = await tokenFileOf()
    if (existsSync(file)) throw new Error('还没登录就已经有凭据文件落盘：' + file)
    return '401 + AUTH_EXPIRED 透出；应用自报的凭据路径上暂无文件（' + file + '）'
  })

  await step('应用内登录整跳：点登录 → 主进程开窗 → 认证中心回跳被拦下 → 密文落盘 → /api/me 变 200', async () => {
    const win = app.windows()[0]
    // 用户真的点一次登录。渲染进程只发一次 invoke（`desktop.startLogin`）；主进程开一扇
    // **应用内登录窗口**自己走完 SSO：`/auth/native/start` → 认证中心桩 → `/auth/native/callback`
    // → `tupor://auth#…`，回跳在 `webRequest.onHeadersReceived` 里被拦下并落凭据。
    // **全程不碰系统浏览器、不依赖 `tupor://` 协议键** —— 这一格量的正是"安装版点登录不再卡死/不再丢回跳"。
    await win.evaluate(() => {
      const button = document.querySelector('[data-test="login"]')
      if (!(button instanceof HTMLElement)) throw new Error('登录屏上没有 data-test=login 那颗按钮')
      button.click()
    })
    const deadlineLog = Date.now() + 15_000
    let startUrl = ''
    while (Date.now() < deadlineLog && startUrl === '') {
      const hit = mainLog.join('').match(/应用内登录窗口打开：(\S+)/)
      if (hit !== null) startUrl = hit[1]
      else await new Promise((r) => setTimeout(r, 100))
    }
    if (startUrl === '') throw new Error('点了登录之后主进程没有开应用内登录窗口（IPC 没接上？）')
    const start = new URL(startUrl)
    if (!start.pathname.endsWith('/auth/native/start')) throw new Error('登录窗口打开的不是 start：' + startUrl)
    const nonce = start.searchParams.get('nonce') ?? ''
    if (!/^[A-Za-z0-9_-]{22}$/.test(nonce)) throw new Error('start URL 上没有端上编号，或形状不对：' + JSON.stringify(nonce))

    // 窗口自己把那一跳走完；主进程写盘之后渲染进程会 reload，所以这里先等凭据文件、再等页面装载。
    const file = await tokenFileOf()
    const deadlineToken = Date.now() + 30_000
    while (Date.now() < deadlineToken && !existsSync(file)) await new Promise((r) => setTimeout(r, 100))
    if (!existsSync(file)) throw new Error('30s 内盘上没有 tokens.enc：' + file + '；主进程日志尾部：' + mainLog.join('').slice(-400))
    if (!mainLog.join('').includes('在响应头里拦到登录回跳')) throw new Error('主进程没有在响应头里拦到那次回跳（三层拦截一层都没生效）')
    // 凭据写盘发生在关窗之前（`settle` 先 saveTokens 再 close），所以这里要等窗口真的消失，
    // 不能在同一拍上判"还开着"—— 那是一条自己制造出来的假红。
    const deadlineClose = Date.now() + 10_000
    while (Date.now() < deadlineClose && app.windows().some((w) => w !== win)) await new Promise((r) => setTimeout(r, 100))
    if (app.windows().some((w) => w !== win)) throw new Error('登录完成后应用内登录窗口还开着')
    await win.waitForFunction(() => document.getElementById('app')?.childElementCount > 0, undefined, { timeout: 30_000 })
    await win.waitForFunction(async () => (await fetch('/api/me', { credentials: 'same-origin' })).status === 200, undefined, { timeout: 30_000 })
    const me = await win.evaluate(async () => await (await fetch('/api/me', { credentials: 'same-origin' })).json())
    if (me?.user?.username !== 'e2e-alice') throw new Error('/api/me 回来的不是那一位：' + JSON.stringify(me?.user ?? me).slice(0, 80))
    // 路径以**应用自己报的那一句**为准（`token-vault` 写成功时打「凭据已写入 <路径>（N 字节，密文）」）：
    // 上一轮就是靠"工具猜的路径 ≠ 应用写的路径"红过一次，这一次两处不等就当场点名。
    const written = mainLog.join('').match(/凭据已写入 (.+?)（(\d+) 字节/)
    if (written !== null && written[1] !== file) throw new Error('应用写的路径与它自报的 userData 不一致：' + written[1] + ' ≠ ' + file)
    const head = readFileSync(file)
    if (head.includes('e2e-alice') || head.subarray(0, 6).toString('utf8') === 'access') throw new Error('tokens.enc 里看得见明文特征，safeStorage 那一步没生效')
    if (tokenCalls.length !== 1 || !tokenCalls[0].ok) throw new Error('认证上游被打了 ' + String(tokenCalls.length) + ' 次（应当恰好 1 次且成功）')
    return '编号 ' + nonce + '；应用内窗口拦下回跳并关窗；凭据 ' + String(head.length) + ' 字节密文；/api/me 200 且 username=e2e-alice；上游兑换 1 次'
  })

  await step('到点提醒：主进程按时回执 IPC，渲染进程收得到（系统通知归真机/真桌面）', async () => {
    const win = app.windows()[0]
    const key = 'smoke-reminder-1'
    // 先等一轮同步彻底收尾：登录那一轮会在链尾做一次"全量替换"排期（`syncDesktopReminders()`），
    // 它会把此刻不来自数据库的任何一条冲掉 —— 这是产品语义（交什么就是什么），不是 bug。
    // 登录写下的 PATCH/POST 还会触发一次 2s 防抖轮，所以这里等 3.5s 的静默窗口再排。
    await new Promise((r) => setTimeout(r, 3500))
    await win.evaluate((k) => {
      const facade = globalThis.__tuporDesktop
      globalThis.__smokeFired = []
      facade.onReminderFired((fired) => globalThis.__smokeFired.push(fired))
      facade.scheduleReminders([{
        key: k,
        at: Date.now() + 1500,
        title: '冒烟提醒',
        body: '到点了',
        taskId: '018f6b2a-7c1d-7abc-9def-0123456789ab',
      }])
    }, key)
    await win.waitForFunction((k) => (globalThis.__smokeFired ?? []).includes(k), key, { timeout: 15_000 })
    // 再等一拍确认不会重复回执：同一 key 响两次说明"先摘表再弹"那一步没生效。
    await new Promise((r) => setTimeout(r, 800))
    const fired = await win.evaluate((k) => (globalThis.__smokeFired ?? []).filter((x) => x === k).length, key)
    if (fired !== 1) throw new Error(`同一提醒回执了 ${String(fired)} 次（应当恰好 1 次）`)
    return '1.5s 后按时回执一次，没有重复'
  })

  await step('快速添加：小窗那条 IPC 被主窗口接住，今日列表里出现且只出现一条', async () => {
    const win = app.windows()[0]
    // 等输入口真的挂上再发：登录成功会把页面 reload 到 `/today`，那一趟的 bootstrap 要把
    // `onQuickAddText` 监听装好之后才轮得到渲染进程；早发的那一发没有听众，会安静丢掉。
    await win.waitForSelector('[data-test="quick-add"]', { timeout: 20_000 })
    // 这里发的是**主进程转发给渲染进程的那条通道**（`IPC.quickAddText`）：小窗本身收文本→校验→转发的
    // 那一半在 `test/quick-add.test.ts` 的 Node 层用例里，真 Electron 这一格补的是"渲染进程真接住、
    // 真走主输入口写库、界面上真出现"——两段合起来才是整条路。
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.webContents.send('tupor:quick-add:text', { text: '冒烟快速添加' })
    })
    await win.waitForFunction(() => (document.body.innerText || '').includes('冒烟快速添加'), undefined, { timeout: 20_000 })
    // 只出现一条：同一句被提交两次（去重/清空那一格坏掉）时这里会数到 2。
    const count = await win.evaluate(() => ((document.body.innerText || '').match(/冒烟快速添加/g) ?? []).length)
    if (count !== 1) throw new Error(`「冒烟快速添加」在界面上出现了 ${String(count)} 次（应当恰好 1 次）`)
    return '主窗口收到并落库；今日列表里恰好一条'
  })

  await step('重启之后：同一 profile 的新进程仍是登录态，刚建的那条任务还在', async () => {
    await app.close()
    // 旧进程的锁与 profile 句柄要真的落下来再起第二个；并行跑 e2e 时这一跳实测偶发慢半拍。
    await new Promise((r) => setTimeout(r, 500))
    app = await launchApp()
    app.process().stdout.on('data', (b) => mainLog.push(String(b)))
    app.process().stderr.on('data', (b) => mainLog.push(String(b)))
    const win2 = await app.firstWindow({ timeout: 30_000 })
    await win2.waitForFunction(() => {
      const root = document.getElementById('app')
      return root !== null && root.childElementCount > 0
    }, undefined, { timeout: 30_000 })
    // 登录态：凭据从 safeStorage 的密文里解出来，反代自动带上 —— 页面自己不用再登一次。
    await win2.waitForFunction(async () => (await fetch('/api/me', { credentials: 'same-origin' })).status === 200, undefined, { timeout: 30_000 })
    // 本地数据：这条是上一进程在离线队列里写下的，重启后要么已推上去、要么还在本地库里 —— 两种都该看得见。
    await win2.waitForFunction(() => (document.body.innerText || '').includes('冒烟快速添加'), undefined, { timeout: 30_000 })
    return '新进程启动后 /api/me 200，且上一进程建的那条任务仍在今日屏'
  })

  await step('关窗口 = 最小化到托盘：主进程调 win.close() 之后窗口是藏起来而不是销毁，进程还在', async () => {
    // 不能用 Playwright 的 page.close()：它走 CDP Target.closeTarget，绕过 Electron 的关闭请求，
    // 实测那样拿到的是「页面已销毁」而不是我们那个 close 处理器。用户点 × 走的是主进程这一侧。
    const asked = await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]
      if (w === undefined) return { none: true }
      w.close()
      return { none: false }
    })
    if (asked.none === true) throw new Error('主进程里一扇窗口都没有，这一格没测到东西')
    await new Promise((r) => setTimeout(r, 600))
    const after = await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]
      return w === undefined ? { gone: true } : { gone: false, visible: w.isVisible(), destroyed: w.isDestroyed() }
    })
    if (after.gone === true || after.destroyed === true) throw new Error('关窗口把窗口销毁了：' + JSON.stringify(after))
    if (after.visible !== false) throw new Error('窗口还可见，说明 shouldHideOnClose 那条分流没生效：' + JSON.stringify(after))
    // 藏起来之后恢复原状：后面那格还要用这扇窗口。
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.show())
    return 'close 之后 visible=false、未销毁，进程还在'
  })
  await step('重放的 callback 换不出第二段会话；编号对不上的交接不碰凭据（防"网页随手塞一份会话进来"）', async () => {
    // 同一枚 state 已经在上面的 callback 里被消费过：服务器那一侧是"用过即作废"，
    // 端上那一侧手里也没有第二枚 pending 编号 —— 两边都该拒。
    if (lastCallbackUrl === '') throw new Error('上一格没留下 callback URL，这一格没测到东西')
    const replay = await fetch(lastCallbackUrl, { redirect: 'manual' })
    if (replay.status !== 400) throw new Error('用过的 state 又换到了会话：' + String(replay.status))
    const keep = await tokenFileOf()
    const before = readFileSync(keep).toString('base64')
    // 伪造交接：没有发起过登录（pending 已被上面那一趟消费掉），编号再"合法"也不认。
    const forged = 'tupor://auth#access_token=forged.access.bcd&refresh_token=forged-rt&expires_in=3600&state=not-ours'
    const second = spawn(electronPath, ['--no-sandbox', '--disable-gpu', MAIN, '--user-data-dir=' + profile, forged], {
      cwd: REPO,
      env: appEnv,
      stdio: 'ignore',
    })
    await new Promise((resolveExit, rejectExit) => {
      second.once('exit', (code) => (code === 0 ? resolveExit() : rejectExit(new Error('伪造交接的实例退出码 ' + String(code)))))
      second.once('error', rejectExit)
    })
    await new Promise((r) => setTimeout(r, 1000))
    if (readFileSync(keep).toString('base64') !== before) throw new Error('一份编号对不上的交接被接受了，凭据文件被改写')
    return '重放 400；伪造交接没动过凭据文件'
  })

}
clearTimeout(deadline)
if (app !== null) {
  try {
    await app.close()
  } catch {
    // 关不掉也不能让清理跳过：下面照删 profile。
  }
}
server.kill()
ssoStub.close()
rmSync(profile, { recursive: true, force: true })

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} 格通过`)
if (results.length !== EXPECTED_CELLS) {
  console.error(`失败：只判定出 ${String(results.length)}/${String(EXPECTED_CELLS)} 格 —— 有一格连异常都没接住（多半是起进程那一步），这不是通过`)
  process.exit(1)
}
if (failed.length > 0) {
  console.error(`失败：${failed.map((f) => f.name).join(' ｜ ')}`)
  process.exit(1)
}
console.log('OK  桌面壳冒烟通过：真 Electron + 真 dist 起窗、本地协议 origin、Vue 挂载、preload 窄口七枚、SW 零注册、/api 打到真后端、应用内登录整跳、到点提醒回执、快速添加落库、关窗最小化、重放与伪造交接被拒')
