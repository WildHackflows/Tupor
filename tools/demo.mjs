/**
 * 本地 demo 启动器（2026-12-16）。
 *
 * 一条命令起一个**能真登录、数据持久**的 Tupor：
 *
 * ```bash
 * npm run demo            # = node --import tsx tools/demo.mjs
 * ```
 *
 * 与 `npm run dev:server` 的差别只有一处，但那一处是决定性的：**这个 demo 自带 mock 认证中心**。
 * 仓库里没有独立可执行的认证中心（它只活在 `apps/server/test/helpers/mock-auth-center.ts` 里），
 * 所以 `dev:server` 想走登录必须去 `login.wildcreator.top` 注册一个真客户端；
 * 而 demo 把那一跳换成本机的 mock，于是"打开浏览器 → 点登录 → 点同意 → 进今日"整条链路
 * **不需要外网、不需要真账号、不需要任何外部配置**。
 *
 * 三条与 e2e 那台栈**刻意不同**的地方（所以它不能直接复用 `startE2EStack`）：
 * 1. **数据目录是持久的**：`apps/server/data-demo/`，关掉再开任务还在。e2e 那台用 `mkdtemp` + 退出即删，
 *    因为它的每一格都必须从空库开始；demo 反过来 —— 每次都清空就看不见"同步"这件事。
 * 2. **端口可换且缺省不是 4310**：本机 4310 常被别的程序占着（实测被 QQ 的本地服务占过），
 *    所以缺省 4455，`TUPOR_DEMO_PORT` 可改。**vite 那个 `/api` 代理写死 4310 的前提在这里不成立**，
 *    但 demo 走的是"server 自己托管 dist"那条路（与生产同形），不需要 vite 代理。
 * 3. **不静默失败**：端口被占、dist 没构建、原生模块 ABI 不对，都在**启动那一刻**用中文说清并退出 1，
 *    而不是等浏览器打开之后看到一个白屏。
 *
 * 为什么必须先 `npm run build`：demo 托管的是 `apps/web/dist`（生产产物），不是 vite dev。
 * 这条与 e2e 同源，好处是"你看到的这一份"与线上是同一个形状 —— Service Worker、代码分割、
 * 懒加载路由块全都在。
 */
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../apps/server/src/config.js'
import { openDb } from '../apps/server/src/db/connection.js'
import { createApp } from '../apps/server/src/app.js'
import { startMockAuthCenter } from '../apps/server/test/helpers/mock-auth-center.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')

/** 缺省端口：本机 4310 常被别的程序占（实测是 QQ 的本地服务），所以 demo 挑一枚不常见的。 */
const DEFAULT_PORT = 4455
const PORT_ENV = 'TUPOR_DEMO_PORT'

/**
 * mock 认证中心的**固定**端口（4456）。
 *
 * 为什么必须固定：前端跳认证中心用的是**构建期**烤进 `apps/web/dist` 的 `VITE_SSO_BASE`。
 * 随机端口的话，dist 里写死的是缺省 `http://localhost:4000`，而 mock 在另一个端口上 ——
 * 浏览器当场 `ERR_CONNECTION_REFUSED`（实测过，那一版点登录只看到 `chrome-error://chromewebdata`）。
 * 所以 demo 的构建命令必须带上 `VITE_SSO_BASE=http://127.0.0.1:4456`，见启动失败时那句提示。
 */
const SSO_PORT = 4456
const SSO_ORIGIN = `http://127.0.0.1:${String(SSO_PORT)}`

/** demo 的构建命令：两个构建期变量都必须给（缺任一个 Dockerfile 会拒，这里同理）。 */
const DEMO_BUILD_CMD = `VITE_SSO_BASE=${SSO_ORIGIN} VITE_SSO_CLIENT_ID=tupor-dev npm -w @tupor/web run build`

/** demo 的数据目录：**持久**。`data/` 那条 .gitignore 盖不住它，所以下面自己挡一道（见 assertDataDir）。 */
const DATA_DIR = path.join(REPO_ROOT, 'apps', 'server', 'data-demo')

function die(message) {
  console.error(`\n启动失败：${message}\n`)
  process.exit(1)
}

/**
 * demo 的数据目录**不许**是开发库或 e2e 的 scratch。
 *
 * 这一句不是洁癖：`apps/server/data` 是 `dev:server` 的默认库，而 demo 会用同一份 schema 写它 ——
 * 一旦有人把 `DATA_DIR` 指错，两个实例会同时写同一个 sqlite 文件（WAL 下不报错，只是各自看见半截数据）。
 * 而 `.superpowers/sdd/**` 是 e2e 的一次性区，demo 写进去会在下一次 e2e 之前被 `rm -rf` 带走。
 */
function assertDataDir(dir) {
  const resolved = path.resolve(dir)
  const devDb = path.join(REPO_ROOT, 'apps', 'server', 'data')
  if (resolved === devDb || resolved.startsWith(devDb + path.sep)) {
    die(`数据目录指向了本机开发库 ${devDb}。demo 用自己那一份：${DATA_DIR}`)
  }
  const scratch = path.join(REPO_ROOT, '.superpowers', 'sdd')
  if (resolved === scratch || resolved.startsWith(scratch + path.sep)) {
    die(`数据目录落在 e2e 的一次性区 ${scratch} 里 —— 它会被下一次 e2e 删掉。demo 用自己那一份：${DATA_DIR}`)
  }
}

const port = Number(process.env[PORT_ENV] ?? String(DEFAULT_PORT))
if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
  die(`端口不合法（${PORT_ENV}=${String(process.env[PORT_ENV])}），要是 1..65535 的整数`)
}

const webDist = path.join(REPO_ROOT, 'apps', 'web', 'dist')
if (!fs.existsSync(path.join(webDist, 'index.html'))) {
  die(
    `前端产物不在（${webDist}/index.html）。demo 托管的是**生产 dist**，先构建一次：\n` +
      `    ${DEMO_BUILD_CMD}\n` +
      '  （只想要前端的话 `npm -w @tupor/web run build` 也够，但那条不烤 demo 的认证中心地址。）',
  )
}

/**
 * **dist 里烤着的认证中心地址必须就是本 demo 的 mock**。
 *
 * 这一格是本文件最长的一段，因为它踩过两次、两次的症状都离根因很远：
 * - 第一次：mock 用随机端口，而 dist 里烤的是缺省 `http://localhost:4000` —— 点登录
 *   `ERR_CONNECTION_REFUSED`，浏览器停在 `chrome-error://chromewebdata`，应用自己一条日志都没有；
 * - 第二次：dist 是**别的用途**构建的（e2e 用 `VITE_SSO_BASE=https://sso.example.test`），
 *   症状是跳到那个不存在的域名。
 *
 * 两次都只能靠"去 dist 里搜那个串"才查得出来，所以这里把它变成启动期的**硬闸门**：
 * 搜得到本 demo 的 mock 地址就放行，搜不到就打印**确切的构建命令**并退出 1。
 * 判据是"注入的那个值出现在产物里"——与 `docs/DEPLOY.md` §1.0 那条同一条口径
 * （"搜不到缺省值"不算证据，因为兜底字面量永远在 bundle 里）。
 */
const baked = (() => {
  const assets = path.join(webDist, 'assets')
  if (!fs.existsSync(assets)) return false
  for (const f of fs.readdirSync(assets)) {
    if (!f.endsWith('.js')) continue
    if (fs.readFileSync(path.join(assets, f), 'utf8').includes(SSO_ORIGIN)) return true
  }
  return false
})()
if (!baked) {
  die(
    `这份 dist 里的认证中心地址不是本 demo 的 mock（${SSO_ORIGIN}）。\n` +
      '  前端跳认证中心的地址是**构建期**烤进产物的，运行期改不动 —— 重新构建一次：\n\n' +
      `    ${DEMO_BUILD_CMD}\n\n` +
      '  （用别的方式构建出来的 dist 会跳到别的地址，现场是点登录之后浏览器停在错误页、应用自己一条日志都没有。）\n\n' +
      '  **注意 dist 只有一份，demo 与 e2e 会争它**：跑完 demo 想再跑 `npm run test:e2e`，必须先用\n' +
      '  `VITE_SSO_BASE=http://localhost:4000 VITE_SSO_CLIENT_ID=tupor-dev npm -w @tupor/web run build`\n' +
      '  构回去（e2e 的 mock 认证中心拦的是那个 origin）。反过来也一样。\n' +
      '  争用时的症状很离奇：e2e 报「回调带回的码不是这次发出去的那一枚」—— 因为它拦的 origin\n' +
      '  与 dist 里烤的不是同一个，请求根本没经过它那层路由拦截（2026-12-16 实测踩过）。',
  )
}

assertDataDir(DATA_DIR)
fs.mkdirSync(DATA_DIR, { recursive: true })

// mock 认证中心先起来：server 的 config 要拿它的 url 当 SSO_BASE_URL。
// `mintEndpoint: true` 开着，浏览器侧的同意页每登录一次就现要一枚码（与 e2e 同一套形状）。
const mock = await startMockAuthCenter({
  clientId: 'tupor-dev',
  clientSecret: 'demo-secret',
  mintEndpoint: true,
  // demo 独有：浏览器里没有 Playwright 的路由拦截，所以认证中心必须端出一页**真 HTML** 的同意页，
  // 否则点「登录」跳过去只会看到 404（现场是 `chrome-error://chromewebdata`）。
  authorizePage: true,
  // 固定端口：dist 里烤着的 `VITE_SSO_BASE` 指的就是它。
  port: SSO_PORT,
})

const db = openDb(path.join(DATA_DIR, 'tupor.sqlite'))

/**
 * 配置：**故意用 `NODE_ENV=development`**，与 `npm run dev:server` 一致。
 *
 * 不用 production 的原因很具体：production 下两枚 cookie 带 `Secure`，而 demo 跑在
 * `http://127.0.0.1` 上 —— 浏览器会**静默丢掉**它们，现场是"点了登录又回登录页，服务器一条错都不报"。
 * 那正是 `docs/DEPLOY.md` §3 记的"全站最贵的一次什么都没报错"。demo 是开发形态，就该是开发形态。
 * 代价是限流关掉、cookie 不带 Secure —— 本机自己用可以接受，而且**启动横幅里写明了这是 demo**。
 */
const config = loadConfig({
  NODE_ENV: 'development',
  DATA_DIR,
  JWT_SECRET: 'demo-secret-not-for-production-'.repeat(2),
  SSO_BASE_URL: mock.url,
  SSO_PUBLIC_BASE_URL: mock.url,
  SSO_CLIENT_ID: 'tupor-dev',
  SSO_CLIENT_SECRET: 'demo-secret',
  WEB_DIST_DIR: webDist,
  PORT: String(port),
})

const app = createApp({ db, config })

const server = app.listen(port, '127.0.0.1')
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    die(
      `端口 ${String(port)} 已被占用。换一枚：\n` +
        `    ${PORT_ENV}=4466 npm run demo\n` +
        '  （本机 4310 常被别的程序占着，所以 demo 缺省用 4455。）',
    )
  }
  die(`无法监听端口 ${String(port)}：${e instanceof Error ? e.message : String(e)}`)
})

const url = `http://127.0.0.1:${String(port)}`

server.once('listening', () => {
  console.log(`
  Tupor 本地 demo 已就绪

    应用        ${url}
    认证中心    ${mock.url}   （mock：任意账号都能登，见下）
    数据目录    ${DATA_DIR}
    前端产物    ${webDist}

  打开 ${url} 点「登录」即可 —— 不需要外网，也不需要真的 WildAccount 账号。
  mock 认证中心认这两个身份：alice（普通用户）/ root（管理员）。

  数据是**持久**的：关掉再开，任务还在。想从空库开始就删掉上面那个数据目录。

  停止：Ctrl+C
`)
})

/**
 * 优雅关闭：与 `apps/server/src/index.ts` 那条同形（先停止接受新连接，再关库与 mock）。
 * demo 没有那台服务的 janitor / dispatcher（它们由 `index.ts` 的 `listening` 回调启动，这里没走那条路），
 * 所以关闭链短得多 —— 但**顺序仍然是"先关服务、再关库"**，反过来会让在途请求打到已关闭的句柄上。
 */
let closing = false
const shutdown = (signal) => {
  if (closing) return
  closing = true
  console.log(`\n收到 ${signal}，正在关闭 demo…`)
  server.close(() => {
    void mock.close().then(() => {
      db.close()
      console.log('demo 已关闭（数据留在磁盘上）')
    })
  })
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown(signal))
