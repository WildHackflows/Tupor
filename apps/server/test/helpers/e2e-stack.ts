import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../src/app.js'
import { loadConfig } from '../../src/config.js'
import { openDb } from '../../src/db/connection.js'
import { startMockAuthCenter } from './mock-auth-center.js'

/**
 * Task 34 的 e2e 栈（Playwright `globalSetup` 的实体）。
 *
 * 为什么住在 `apps/server/test/helpers/` 而不是 `apps/web/e2e/`（两处硬约束，都是实跑撞出来的）：
 * ① **lint**：`eslint.config.js` 的门 ④ 对 `apps/web` 下每一个 `.ts`/`.vue` 禁一切 node 内置模块
 *   （`node:fs` / `node:path` / `node:url`…），只有门 ⑥ 给 `apps/web/test` 目录放行；
 *   拉起栈非读剪贴板不可地要用 `node:fs`（建/删一次性 DATA_DIR）与 `node:path`。
 * ② **typecheck**：`apps/web/tsconfig.json` 的 `rootDir` 是 `apps/web`，从 web 侧静态 import
 *   `apps/server/**` 的任何源码都会炸 TS6059 + TS6307（实测：一条 `import { createApp } from
 *   '../../server/src/app.js'` 报出 8 条错误，因为 `app.ts` 的整棵依赖树都不在 web 的文件清单里）。
 *   而在 server 侧，这些 import 是本分。
 * 于是这里同时是 **Playwright 的 globalSetup**（`export default`）与 server 测试基座的一员，
 * `npm run typecheck` 的 `tsc -p apps/server/tsconfig.test.json`（include: `test` + `src`）看得见它。
 *
 * 与正文那段 `tools/e2e-server.mjs` 的差别（R44-1）：那是个 `.mjs`，导不动本目录
 * `mock-auth-center.ts`（仓库没有给 tools/ 配 TS 运行时的先例），而 mock 认证中心是这条链路的
 * 唯一凭据源；这里直接 import 它，整条栈与 Playwright 同进程树，teardown 由 globalSetup 的返回值负责。
 *
 * 三条不可谈的边界：
 * - **一次性 `DATA_DIR`**（R44-4）：路径里必须含 `tupor-e2e-`，且必须落在被 gitignore 的
 *   `.superpowers/sdd` 运行目录的 scratch 下；否则**拒绝启动**（不是警告）。默认 `apps/server/data` 是
 *   本机开发库，被 e2e 写一次就把用户的任务清掉了。
 * - **跑生产产物**（R44-2）：`WEB_DIST_DIR` 显式指向 `apps/web/dist`，即 `npm run build` 的那一份；
 *   不是 vite dev。`lib/sw.ts` 的 `import.meta.env.PROD` 门只在 dist 里为真，Service Worker 与离线
 *   这两格只有这个形状才验得到。
 * - **`NODE_ENV=production`**：`cookieSecure` 与两层限流走生产那一支（`config.ts:87` 与 `:92-94`）。
 *   限流阈值取 `config.ts` 允许的上界 `100000`（`MAX_RL_WINDOW_LIMIT`），因为一条 e2e 链路就要
 *   七八次 `/api/sso/exchange`，缺省 `RL_SSO=6` 会把第三台"设备"的登录 429 掉。
 */

/** 与 `playwright.config.ts` 的 `baseURL` 同一个数字：那边把自己的端口写进 env，这边只认 env。 */
const PORT_ENV = 'E2E_APP_PORT'
const DEFAULT_PORT = 4411
const HERE = path.dirname(fileURLToPath(import.meta.url))
/** helpers → test → server → apps → 仓库根：少算一层会得到 `apps/apps/web/...` 这种不存在的路径（实测踩过）。 */
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..')
/** mock 认证中心的凭据：`SSO_CLIENT_ID` 要与前端 dist 里烤进去的那一份同值，见下 `CLIENT_ID`。 */
const SSO_CLIENT_ID = 'tupor-dev'
const SSO_CLIENT_SECRET = 'test-secret'
/** 每条用例一次登录一枚码，码由认证中心在用它的那一刻现场发（见下面 `mintEndpoint: true` 那一格的理由）。 */

const fail = (message: string): never => {
  throw new Error(`e2e 栈启动失败：${message}`)
}

export interface E2EStack {
  appUrl: string
  dataDir: string
  close: () => Promise<void>
}

/**
 * 数据目录的守门人：R44-4 要求"不含 `tupor-e2e-` 就拒绝启动"，而且要把用户开发库那条路单独点名 ——
 * 少了后半句，一次手滑的 `E2E_DATA_ROOT=apps/server/data` 只会换来一句"路径里没有 tupor-e2e-"，
 * 读者得反过来推才知道自己刚才把哪个目录交给了 e2e。
 */
function assertScratchDir(dataDir: string): void {
  const resolved = path.resolve(dataDir)
  const developmentDb = path.join(REPO_ROOT, 'apps', 'server', 'data')
  if (resolved === developmentDb || resolved.startsWith(developmentDb + path.sep)) {
    fail(`DATA_DIR 指向本机开发库 ${developmentDb}，e2e 会清掉你自己的任务；已拒绝启动（数据未写入）`)
  }
  if (!path.basename(resolved).startsWith('tupor-e2e-')) {
    fail(`DATA_DIR 的目录名必须以 tupor-e2e- 开头（一次性数据才敢在 teardown 里删），当前是 ${resolved}`)
  }
  const scratch = path.join(REPO_ROOT, '.superpowers', 'sdd')
  if (resolved !== scratch && !resolved.startsWith(scratch + path.sep)) {
    fail(`DATA_DIR 必须落在被 gitignore 的 ${scratch} 之下（teardown 要 rm -rf 它），当前是 ${resolved}`)
  }
}

async function listen(app: ReturnType<typeof createApp>, port: number): Promise<import('node:http').Server> {
  const server = app.listen(port, '127.0.0.1')
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve)
    // 端口被占（上一轮 e2e 的孤儿、或用户自己的服务）时只说一句 EADDRINUSE 是不够的：
    // Playwright 会把这看成测试框架自身的失败，而现场真正要做的是腾出端口。
    server.once('error', (e: NodeJS.ErrnoException) => {
      reject(new Error(
        e.code === 'EADDRINUSE'
          // 换端口不需要改文件（`#22`）：config 现在读同一枚 env，缺省才是 4411。
          // 这句Advice 写给"两条车道同时要跑 e2e"的现场 —— 上一版它让人去改 playwright.config.ts，那是一条会污染工作树的建议。
          ? `端口 ${String(port)} 已被其他进程占用，e2e 拒绝复用别人的实例（关掉它，或换一枚口：E2E_APP_PORT=<端口> npm run test:e2e）`
          : `无法监听端口 ${String(port)}：${e.message}`,
      ))
    })
  })
  return server
}

/**
 * "config 不许吞掉单元测试"的启动护栏（R44-3）。
 *
 * 这一格为什么放在 globalSetup 而不是用例里：`apps/web/**` 那一侧禁 node 内置模块（门 ④），
 * 用不了 `node:fs`；而"发现阶段收进了哪些文件"这件事，用例层拿不到 Playwright 的收集结果。
 * 于是把它做成**启动即校验**：testDir 缺省、或 testDir 底下还躺着 `*.test.ts`，就直接拒绝启动 ——
 * 少这一句时现场是 Playwright 去 load `apps/web/test/views.test.ts` 报一句 vitest 的加载错误，
 * 再 `No tests found`（实测），读者只会以为是 e2e 写坏了。
 * 数字随 env 交给用例（`E2E_DISCOVERY`）断言，所以"护栏跑了"这件事本身也在套件里可见。
 */
function checkDiscovery(testDir: string): { testDir: string; unitFiles: string[]; specFiles: string[] } {
  const configText = readFileSync(path.join(REPO_ROOT, 'apps', 'web', 'playwright.config.ts'), 'utf8')
  const declared = /testDir:\s*'([^']+)'/.exec(configText)?.[1]
  if (declared === undefined) {
    fail('playwright.config.ts 没有写死 testDir：默认的 apps/web 会把 vitest 那批 .test.ts 当自己的用例吞进去')
  }
  if (readdirSync(testDir).length === 0) fail('testDir 是空的目录，e2e 一条用例都没有')
  const all = readdirSync(testDir, { recursive: true })
  const names = all.map((x) => String(x))
  const unitFiles = names.filter((x) => x.endsWith('.test.ts'))
  const specFiles = names.filter((x) => x.endsWith('.spec.ts'))
  if (unitFiles.length > 0) fail(`testDir 里躺着 ${String(unitFiles.length)} 个单元测试文件：${unitFiles.join(', ')}`)
  if (specFiles.length === 0) fail('testDir 里一个 .spec.ts 都没有，e2e 等于空跑')
  return { testDir, unitFiles, specFiles }
}

export async function startE2EStack(): Promise<E2EStack> {
  const port = Number(process.env[PORT_ENV] ?? String(DEFAULT_PORT))
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) fail(`PORT 非法：${process.env[PORT_ENV]}`)

  const dataRoot = process.env.E2E_DATA_ROOT ?? path.join(REPO_ROOT, '.superpowers', 'sdd', '2026-09-30-tupor-p1', 'scratch')
  mkdirSync(dataRoot, { recursive: true })
  const dataDir = mkdtempSync(path.join(dataRoot, 'tupor-e2e-'))
  assertScratchDir(dataDir)
  const discovery = checkDiscovery(path.join(REPO_ROOT, 'apps', 'web', 'e2e'))

  const webDist = path.join(REPO_ROOT, 'apps', 'web', 'dist')
  const appUrl = `http://127.0.0.1:${String(port)}`

  // mock 认证中心先起来：server 的 config 要拿它的 url 当 SSO_BASE_URL。
  const mock = await startMockAuthCenter({ clientId: SSO_CLIENT_ID, clientSecret: SSO_CLIENT_SECRET, mintEndpoint: true })
  const db = openDb(path.join(dataDir, 'tupor.sqlite'))
  let httpServer: import('node:http').Server | null = null
  try {
    const config = loadConfig({
      NODE_ENV: 'production',
      DATA_DIR: dataDir,
      JWT_SECRET: 'e'.repeat(48),
      SSO_BASE_URL: mock.url,
      SSO_CLIENT_ID,
      SSO_CLIENT_SECRET,
      WEB_DIST_DIR: webDist,
      RL_SSO: '100000',
      RL_GENERAL: '100000',
      PORT: String(port),
    })
    // config 读回来的必须就是这一份：`loadConfig` 有一整套缺省与校验，走岔了现场只会看到
    // "前端尚未构建"或"cookie 换不到身份"那种间接症状。
    if (path.resolve(config.dataDir) !== dataDir) fail(`config.dataDir (${config.dataDir}) 与一次性目录 (${dataDir}) 不一致`)
    if (config.webDistDir !== webDist) fail(`config.webDistDir (${config.webDistDir}) 不指向生产 dist (${webDist})`)
    if (!config.cookieSecure) fail('NODE_ENV=production 却没有 cookieSecure，cookie 那一支不是生产形状')
    if (config.rateLimit === null) fail('NODE_ENV=production 却把限流整关，测的不是生产形状')

    const app = createApp({ db, config })
    httpServer = await listen(app, port)
  } catch (e) {
    if (httpServer !== null) httpServer.close()
    await mock.close()
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
    throw e instanceof Error ? e : new Error(String(e))
  }

  // 一次性授权码：不再在这里预发一批交给 env。浏览器侧的"认证中心同意页"（apps/web/e2e/helpers.ts）
  // 每登录一次就向 mock 要一枚**刚发的**码（`mintEndpoint: true` 才开的那条 `POST /api/mock/new-code`）。
  // 换成现场发码的原因是实测到的进程边界：一条用例红掉之后 Playwright 换一个新 worker 跑下一条，
  // 而批次数组是 globalSetup 写进 env 的快照 —— 新进程从末尾领到的正是上一个进程已经兑换掉的那一枚，
  // 于是服务器答 400「授权码无效或已过期」，一条红变成十几条红。发码方在要用的那一刻发，跨进程就没有这个问题。
  // 两个身份照旧（`MOCK_USERS` 的 alice / root，id 分别是 101 与 1）：整轮 e2e 共用一台服务器与一份
  // DATA_DIR，只有一个身份的话，"两个用户互不可见"与"清空回收站"就会互相踩数据。
  process.env.E2E_SSO_MINT_URL = mock.url

  process.env.E2E_APP_URL = appUrl
  process.env.E2E_DATA_DIR = dataDir
  process.env.E2E_SSO_CLIENT_ID = SSO_CLIENT_ID
  process.env.E2E_DISCOVERY = JSON.stringify(discovery)
  console.log(`[e2e] 栈已就绪 ${appUrl}（一次性 DATA_DIR=${dataDir}，生产 dist=${webDist}）`)

  return {
    appUrl,
    dataDir,
    close: async (): Promise<void> => {
      const pending = httpServer
      await new Promise<void>((resolve) => {
        if (pending === null) resolve()
        else pending.close(() => resolve())
      })
      await mock.close()
      db.close()
      assertScratchDir(dataDir) // 删之前再核一次身份：这一句是"只删自己造的目录"的最后一道门
      rmSync(dataDir, { recursive: true, force: true })
      console.log(`[e2e] 栈已关闭，一次性目录已删除：${dataDir}`)
    },
  }
}

/** Playwright `globalSetup` 入口：返回值就是 teardown。 */
export default async function e2eGlobalSetup(): Promise<() => Promise<void>> {
  const stack = await startE2EStack()
  return () => stack.close()
}
