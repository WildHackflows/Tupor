import { expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'

/**
 * e2e 侧的栈交互（Task 34 / R44-1、R44-5）。
 *
 * 这个文件只讲浏览器，不讲 Node：`eslint.config.js` 的门 ④ 对 `apps/web/**\/*.ts` 禁一切
 * `node:*` 内置模块，而拉起栈这件事需要 `node:fs`/`node:path` —— 所以栈住在
 * `apps/server/test/helpers/e2e-stack.ts`（那边是本分），这里只消费它写进 `process.env` 的三样东西：
 * `E2E_SSO_MINT_URL`（现场发码的地址）、`E2E_APP_URL`、`E2E_DISCOVERY`。
 */

/**
 * 浏览器侧的取证通道：console / 未捕获异常 / 失败请求。
 *
 * 为什么单列一个函数并强制每条用例都装（R44-10 最后一段）：本仓上一轮刚出过"**取证工具自己瞎了**"
 * 那一类事 —— `execFileSync` 只回 stdout，而 npm 的 http 日志在 stderr，于是样本恒为 0 却照样打印
 * `hosts={}` 当结论。e2e 的同一种瞎法是"界面没出来但没人问浏览器为什么"：不装这条通道，
 * 一条 SW 注册失败、一句 CSP 违规、一个 500 的 `/api/me` 都会变成一条只有 `element not found`
 * 的失败信息，读的人只能猜。`requireEntries()` 就是"拿不到任何记录时判失败"那一句。
 */
export interface PageLog {
  console: string[]
  errors: string[]
  failed: string[]
}

export function watch(page: Page): PageLog {
  const log: PageLog = { console: [], errors: [], failed: [] }
  page.on('console', (m) => { log.console.push(`${m.type()}: ${m.text()}`) })
  page.on('pageerror', (e) => { log.errors.push(String(e)) })
  page.on('requestfailed', (r) => { log.failed.push(`${r.method()} ${r.url()} → ${r.failure()?.errorText ?? '失败'}`) })
  // 把每一次授权码兑换**提交了哪一枚码**记进取证通道：登录失败时"界面给的是 400"这一句
  // 分不出"这枚码被兑换过两次"与"页面提交了一枚从来没用过的码"，而这一行当场就能分开。
  page.on('request', (r) => {
    if (r.url().includes('/api/sso/exchange')) log.console.push(`request: POST /api/sso/exchange body=${String(r.postData())}`)
  })
  return log
}

/** 通道本身是否活着：一条记录都没有时不许把它当"没报错"。 */
export function requireEntries(log: PageLog, label: string): void {
  const total = log.console.length + log.errors.length + log.failed.length
  if (total === 0) throw new Error(`${label}：取证通道零记录 —— console/pageerror/requestfailed 一条都没收到，不能判通过`)
}

/** dist 里烤进去的认证中心地址（`src/env.ts` 的 `VITE_SSO_BASE` 缺省值，构建期常量）。 */
const SSO_ORIGIN = 'http://localhost:4000'

export type Account = 'alice' | 'root'

/** 一次登录现场领一枚码，不再从预发的批次里领（`codesOf` / `pools` / `poolOf` 因此删掉，理由见下）。 */
const mintUrl = (): string => {
  const url = process.env.E2E_SSO_MINT_URL
  if (url === undefined || url === '') throw new Error('E2E_SSO_MINT_URL 未设置 —— globalSetup 没跑成？')
  return url
}

/**
 * 向 mock 认证中心要一枚**刚发的**一次性授权码（`POST /api/mock/new-code`，只有 e2e 那条栈开着这个端点）。
 *
 * 取代"预发一批码、每条用例从末尾领一枚"的理由是实测到的：Playwright 在一条用例红掉之后会换一个
 * worker 进程跑下一条（同一轮里 `process.pid` 49540 → 31112、`TEST_WORKER_INDEX` 0 → 1），
 * 而批次数组是 globalSetup 写进 `process.env` 的快照 —— 新进程读到的还是同一份，
 * 于是它领到的正是上一个进程已经兑换掉的那一枚，服务器答 400「授权码无效或已过期」，
 * 一条红当场变成十几条红。码由发它的那一方在要用的这一刻发，跨进程就没有"谁用过哪一枚"这个问题了。
 *
 * userKey 的两个值与 `mock-auth-center.ts` 的 `MOCK_USERS` 同字面量，但**不能 import 它**：
 * `apps/web/**` 静态 import `apps/server/**` 会炸 TS6059/TS6307（`e2e-stack.ts` 文件头记的就是这条约束）。
 */
async function mintCode(account: Account): Promise<string> {
  const res = await fetch(`${mintUrl()}/api/mock/new-code?user=${account === 'alice' ? 'u_alice' : 'u_root'}`, { method: 'POST' })
  if (!res.ok) throw new Error(`e2e 现场发码失败：HTTP ${String(res.status)}（account=${account}）`)
  const body = await res.json() as unknown
  const code = (body as { code?: unknown }).code
  if (typeof code !== 'string' || code.length === 0) throw new Error(`e2e 现场发码的响应里没有 code：${JSON.stringify(body)}`)
  return code
}

/** 每个上下文一条队列：`login()` 先入队，认证中心的假页面取走它，于是一次登录对应一枚码。 */
const queued = new WeakMap<BrowserContext, string[]>()
const installed = new WeakSet<BrowserContext>()
/**
 * 护栏：一枚一次性授权码只许被**发出去**一次。
 *
 * 现场发码之后它看起来不会又叫响了 —— 留着有三个理由：① 它是"同一枚码被提交两次"这个现场的
 * 唯一读数，那条链路的另一半（`queued` 那枚码与地址栏里那枚对不对得上）只有这一层看得见；
 * ② 换回批量形状时这里会当场喊，而不是让现场只剩一句 `finishLogin` 超时；
 * ③ 它管的是本进程之内，跨进程那一半由上面的现场发码负责，两格各守一段。
 */
const handedOut = new Map<string, number>()
let loginSeq = 0
/** 被拦下来的 `/authorize` 完整地址，供用例断"参数恰好三件"（R34-1 那一格只有浏览器看得见）。 */
export const authorizeUrls: string[] = []

/**
 * 冒充 WildAccount 的**授权页**。
 *
 * 为什么不是"直接用 mock 认证中心那个 .ts 提供的页面"（R44-5 的措辞）：实测 `mock-auth-center.ts` 的
 * `respond()` 只认 `POST /api/token`（外加 e2e 才开的 `POST /api/mock/new-code`），其余一律 404 ——
 * 这个 helper 从来没有 `/authorize` 页面，真实上游才有。
 * 于是这一页由 e2e 侧提供，但**不是一条后门**：
 * - 它是一次真的跨源导航（`location.href` 由应用自己发起，`startLogin` 的默认 `navigate` 那一条）；
 * - 它端出来的是一页真 HTML，「同意并继续」是 `<form method="get">` 里的真按钮，靠真点击产生真导航；
 * - 送进回跳地址的那枚码是 mock 认证中心**在用它的这一刻现场发的**一次性码（`POST /api/mock/new-code?user=u_alice`，
 *   只有 e2e 那条栈开着这个端点），随后仍然要经 `/api/sso/exchange → POST {认证中心}/api/token` 这条真协议才会换成会话。
 * 少掉的那一格只有"上游那页 HTML 由谁端出来"，凭据路径一格没少。
 */
export async function installMockAuthCenter(context: BrowserContext): Promise<void> {
  if (installed.has(context)) return
  installed.add(context)
  await context.route(`${SSO_ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname !== '/authorize') {
      await route.fulfill({ status: 404, contentType: 'text/plain; charset=utf-8', body: 'mock 认证中心没有这一页' })
      return
    }
    authorizeUrls.push(url.toString())
    const queue = queued.get(context)
    const code = queue?.shift()
    if (code === undefined || code.length === 0) {
      await route.fulfill({ status: 500, contentType: 'text/plain; charset=utf-8', body: 'e2e 授权码队列空了' })
      return
    }
    const redirect = url.searchParams.get('redirect_uri')
    if (redirect === null) {
      await route.fulfill({ status: 400, contentType: 'text/plain; charset=utf-8', body: '缺少 redirect_uri' })
      return
    }
    const target = new URL(redirect)
    target.searchParams.set('sso_code', code)
    // 上游会回显 state（`lib/sso.ts` 的 R34-3 讨论的就是这一格）：原样带回去，让 nonce 比对真的发生。
    const state = url.searchParams.get('state')
    if (state !== null) target.searchParams.set('state', state)
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      // `no-store` 是这一页的**必需**头，不是好习惯而已：`route.fulfill` 的响应照样会进 Chromium 的
      // HTTP 缓存，而这一页的正文里烤着一次性授权码。整轮跑到后半段实测过一次：某一格用例失败之后，
      // 后续每一条登录都提交了**同一枚**码（`code-b3c3a…`），界面一律 400「授权码无效或已过期」——
      // 那就是这一页被从缓存里端了出来，队列里的新码根本没被取走。真的上游也是这么发的：授权页不许缓存。
      headers: { 'cache-control': 'no-store' },
      // 参数走 hidden 而不是拼在 action 上：GET 表单提交会**用表单字段整体替换 action 的查询串**，
      // 拼在 action 里的 `sso_code` 会被抹平（实测：落到 /auth/callback 时查询串是空的）。
      body: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>WildAccount 授权</title></head>
<body><h1>授权 Tupor 访问你的账号</h1><p>应用：<strong>${url.searchParams.get('client_id') ?? '未知'}</strong></p>
<form method="get" action="${target.origin}${target.pathname}">
<input type="hidden" name="sso_code" value="${code}">${state === null ? '' : `<input type="hidden" name="state" value="${state}">`}
<button type="submit">同意并继续</button></form></body></html>`,
    })
  })
}

/** 未登录时 `/today` 会被守卫带回 `/login`，这一句把"点登录之前"的那一屏立起来。 */
export async function openLoginPage(page: Page): Promise<void> {
  await page.goto('/today')
  await expect(page.getByRole('button', { name: '用 WildAccount 登录' })).toBeVisible()
}

/**
 * 真实授权码流程（R44-5：三次点击，一次都不许省）。拆成三段是为了让"没点确认那一格"
 * 能自己停在中间那一屏上，而不是把整条链路复制一遍。
 *
 * ① `startAuthorization`：应用里的「用 WildAccount 登录」→ 真跳认证中心 → 真点「同意并继续」
 *   → 落回 `/auth/callback?sso_code=…`；
 * ② 中间那一屏：守卫只做发现（R35-13），此时服务器**还不给身份**；
 * ③ `finishLogin` = `confirmPendingLogin()` 那一下点击，兑换只发生在这里。
 */
export async function startAuthorization(page: Page, account: Account = 'alice'): Promise<void> {
  const context = page.context()
  await installMockAuthCenter(context)
  // 用之前先领码：领不到（认证中心没答、答的形状不对）就在这里大声失败，
  // 而不是把一枚根本不存在的码送进浏览器、让现场只剩一句「授权码无效或已过期」。
  const code = await mintCode(account)
  loginSeq += 1
  const seenAt = handedOut.get(code)
  if (seenAt !== undefined) {
    throw new Error(`同一枚一次性授权码被发出去两次（第 ${String(seenAt)} 次与第 ${String(loginSeq)} 次登录，account=${account}）—— 发码侧的账本漂了`)
  }
  handedOut.set(code, loginSeq)
  queued.set(context, [...(queued.get(context) ?? []), code])

  await openLoginPage(page)
  await page.getByRole('button', { name: '用 WildAccount 登录' }).click()
  await expect(page.getByRole('button', { name: '同意并继续' })).toBeVisible()
  await page.getByRole('button', { name: '同意并继续' }).click()
  await expect(page).toHaveURL(/\/auth\/callback\?sso_code=/)
  // 前提要钉住：地址栏里那一枚必须就是这一次领到的那一枚。对不上就是"这一页被端错了"（旧缓存、
  // 队列漂移），后面那句 400 全是它的下游 —— 与其让登录在那里超时，不如在这里就点名。
  const landed = new URL(page.url()).searchParams.get('sso_code')
  expect(landed, `回调带回的码不是这次发出去的那一枚（发出 ${code}，带回 ${String(landed)}）`).toBe(code)
  await expect(page.getByText('检测到授权码，是否用它登录？')).toBeVisible()
}

/** 点下「用这个账号登录」：兑换与装配都归这一击。 */
export async function finishLogin(page: Page): Promise<void> {
  await page.getByRole('button', { name: '用这个账号登录' }).click()
  await expect(page.getByRole('heading', { name: '今日' })).toBeVisible()
}

export async function login(page: Page, account: Account = 'alice'): Promise<void> {
  await startAuthorization(page, account)
  // R44-5 那一格：没点确认之前，服务器不该已经给出身份。
  expect(await apiMeStatus(page), '没点「用这个账号登录」之前，服务器不该给出身份').toBe(401)
  await finishLogin(page)
}

/** 页面自己问一次身份（同源带 cookie，走的就是应用那条通路，不是测试进程伪造的 cookie 头）。 */
export async function apiMeStatus(page: Page): Promise<number> {
  return page.evaluate(() => fetch('/api/me', { credentials: 'same-origin' }).then((r) => r.status))
}

/** 浏览器内的 GET，返回 JSON；给"与服务器对数"那一类判据用（R44-6：不许拿"界面看着对"当判据）。 */
export async function getJson(page: Page, path: string): Promise<unknown> {
  return page.evaluate(async (target) => {
    const res = await fetch(target, { credentials: 'same-origin' })
    return { status: res.status, body: await res.json().catch(() => null) }
  }, path).then((v) => v.body)
}

export interface PulledRow { table: string; row: Record<string, unknown> }

/**
 * 翻页读回服务器上的全部行（含墓碑）：与 Task 21 那条集成用例同一口径 —— 判据是 `GET /api/sync/pull`
 * 与本地对数，不是界面。`limit` 不给就走服务器默认页，循环靠 `has_more` 收敛。
 */
export async function pullAllRows(page: Page): Promise<PulledRow[]> {
  const out: PulledRow[] = []
  let since = 0
  for (let hop = 0; hop < 40; hop++) {
    const body = await getJson(page, `/api/sync/pull?since=${String(since)}`)
    const page0 = asRecord(body)
    const rows = page0['rows']
    const nextRev = page0['next_rev']
    const hasMore = page0['has_more']
    if (!Array.isArray(rows) || typeof nextRev !== 'number' || typeof hasMore !== 'boolean') {
      throw new Error(`pull 响应形状不对：${JSON.stringify(body).slice(0, 120)}`)
    }
    for (const item of rows) {
      const o = asRecord(item)
      const row = asRecord(o['row'])
      if (typeof o['table'] !== 'string') throw new Error('pull 行缺 table')
      out.push({ table: o['table'], row })
    }
    if (!hasMore) return out
    if (nextRev <= since) throw new Error(`pull 水位线没推进（since=${String(since)}）`)
    since = nextRev
  }
  throw new Error('pull 翻页超过 40 页，e2e 数据集不该这么大')
}

const asRecord = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {}

/** 快速添加：主输入口的真键盘通路（fill + Enter，不是 trigger）。 */
export async function addTask(page: Page, title: string): Promise<void> {
  const box = page.getByLabel('添加任务')
  await box.fill(title)
  await box.press('Enter')
  await expect(page.getByText(title, { exact: true })).toBeVisible()
}

/** 顶栏那颗徽章：`role="status"` 是它自己的可访问性语义（不是为测试加的属性）。 */
export function syncBadge(page: Page): Locator {
  return page.getByRole('status')
}

/** 等到"已同步"—— 一轮真 push 落库之后徽章才会给这句话（`neverSynced` 那格挡的就是假话）。 */
export async function waitSynced(page: Page): Promise<void> {
  await expect(syncBadge(page)).toHaveText(/已同步/, { timeout: 25_000 })
}

/** 第二台设备：新上下文 = 新 IndexedDB + 新 Service Worker 注册，同一台服务器、同一个账号。 */
export async function secondDevice(browser: Browser, account: Account = 'alice'): Promise<{ context: BrowserContext; page: Page }> {
  // 新上下文不继承 config 的 `use.baseURL`，所以把绝对地址给它，否则 `goto('/today')` 直接报 Invalid URL。
  const context = await browser.newContext({ baseURL: appUrl() })
  const page = await context.newPage()
  await login(page, account)
  return { context, page }
}

/** globalSetup 写进 env 的应用地址；读不到就是栈没起来，宁可在这里大声失败。 */
export function appUrl(): string {
  const url = process.env.E2E_APP_URL
  if (url === undefined || url === '') throw new Error('E2E_APP_URL 未设置 —— Playwright 的 globalSetup 没有跑成')
  return url
}

/**
 * 任务行：`.task` 与 `.line` 是 TaskList/TaskRow 自己的结构类（不是为测试加的属性）。
 * 勾选框的无障碍名在同一屏里会重复（每行都有「标记为完成」），所以必须先按标题把行圈出来再取控件 ——
 * 这一格也正是 R44-7⑤ 要断的那对形状，用它当唯一入口。
 */
export function taskRow(page: Page, title: string): Locator {
  return page.locator('.task').filter({ has: page.getByText(title, { exact: true }) })
}

/** 勾选/取消勾选某一行：真点击，走的是 `@change` → `toggleTask` 那一条唯一写路径。 */
export async function toggleRow(page: Page, title: string): Promise<void> {
  await taskRow(page, title).getByRole('checkbox').click()
}

/** 点开某一行的标题 → 任务抽屉（`role="dialog"` + aria-label="编辑任务"）。 */
export async function openTask(page: Page, title: string): Promise<Locator> {
  await page.getByText(title, { exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '编辑任务' })
  await expect(dialog).toBeVisible()
  return dialog
}

/** 随机后缀：整轮 e2e 共用一份 DATA_DIR 与同一个账号，标题不唯一就会互相看见。 */
export function unique(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`
}

export interface ServerTask {
  title: string; done_at: unknown; deleted_at: unknown; id: string
  // P4 的重复任务要看这三格：哪一次到期、规则是什么、锚在哪一天。
  due_at: number | null; repeat_rule: string | null; repeat_from: number | null
}
const numOf = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const strOf = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/** 服务器上的任务行（`GET /api/sync/pull` 全量翻页之后的 `table === 'tasks'` 那一批）。 */
export async function pullTasks(page: Page): Promise<ServerTask[]> {
  const rows = await pullAllRows(page)
  return rows.filter((r) => r.table === 'tasks').map((r) => ({
    title: String(r.row['title'] ?? ''),
    done_at: r.row['done_at'],
    deleted_at: r.row['deleted_at'],
    id: String(r.row['id'] ?? ''),
    due_at: numOf(r.row['due_at']),
    repeat_rule: strOf(r.row['repeat_rule']),
    repeat_from: numOf(r.row['repeat_from']),
  }))
}

/**
 * 等到服务器真的收到符合条件的那几行，最多 10 秒。
 *
 * 为什么不能只靠 `waitSynced`：登录后徽章本来就写着「已同步」，本地那一笔要过防抖窗口才把它翻成
 * 「N 条待同步」，`toHaveText(/已同步/)` 在第一轮轮询就可能命中**上一轮**的那句已同步而立刻通过 ——
 * 于是拉数拉得比推送早，判据假红（这一格本轮实测踩过：界面有那条任务，`pullTasks` 却给 0 行）。
 * 服务器才是唯一真相源，那就直接问它，问到为止。
 *
 * 「断网①」那条既有的不稳定追到底也是这一格：那条用例要在"三条改动都已经在服务器上了"的时刻断网，
 * 用它当闸门才谈得上"断网之后恰好三条脏行"（原来只等徽章，等到的那句是启动那一轮留下的）。
 *
 * 1e 把它从 `app.spec.ts` 的文件内 const 提进本文件并导出（R-P3-A2 修2-16 那笔债）：将来的
 * `mobile.spec.ts` 要的是同一句闸门。**判定、40 跳、250ms、那一句错误信息都一字未动** ——
 * 提取只改位置，否则 `app.spec.ts` 那四个调用点的语义就跟着漂了。
 */
export async function waitServerRows(page: Page, want: (rows: ServerTask[]) => boolean, what: string): Promise<ServerTask[]> {
  for (let hop = 0; hop < 40; hop += 1) {
    const rows = await pullTasks(page)
    if (want(rows)) return rows
    await page.waitForTimeout(250)
  }
  const seen = (await pullTasks(page)).map((x) => x.title)
  throw new Error(`等不到${what}；服务器上的标题是 ${JSON.stringify(seen.slice(0, 12))}`)
}

/**
 * 有界轮询地把某一格的属性读成**定下来的那一个值**（1e 为统计那一格的偶红改的判据）。
 *
 * 一句 `await locator.getAttribute(...)` 为什么不够 —— 两条都是实测过的失效，不是推测：
 * ① **属性缺席时 `getAttribute` 回 `null`，而 `Number(null)` 是 0 不是 NaN** ——
 *   「柱状图最后一天没有 data-done」那一句守卫当场假绿。变异 M-D（最后一格不发 `data-done`）
 *   量到的就是这一条：红落在后面那条 `doneBefore + 1` 的算式上（`Expected: "1" Received: ""`），
 *   守卫本身一声不吭 —— 断错地方的红等于没有断言。
 * ② **属性在、值却是没灌完数据那一帧的**：`state.now` 由外壳走针先写好、`state.tasks` 还在
 *   从 IndexedDB 读，统计柱于是给 `data-done="0"`。拿 0 当基准，勾掉一条之后期望 '1' 而真值是 '6'。
 *   1c 报过一次 32 passed / 1 failed，1e 在 `6bb1998` 上量到第二发（`Expected: "1" Received: "6"`，
 *   `app.spec.ts:714`）—— 这一条不是"够不着"，是量出来的。
 *
 * 于是判据两步：先 `toHaveAttribute` 等这一格**真的有**这个属性（Playwright 的有界轮询，
 * 超时即大声红，不再把 null 交出去），再要求**连续两次采样同值**才当基准用 —— 值还在变就说明
 * 这一屏没定下来。两处都不猜"今天到底是哪天"：那一天仍由页面自己给（沿用本文件既有的口径）。
 */
export async function readStableAttr(page: Page, locator: Locator, name: string, want: RegExp, what: string): Promise<string> {
  await expect(locator, `${what} 没有 ${name} 这个属性（或它不是 ${String(want)} 的形状）`).toHaveAttribute(name, want)
  let prev: string | null = null
  for (let hop = 0; hop < 40; hop += 1) {
    const cur = await locator.getAttribute(name)
    if (cur !== null && cur === prev) return cur
    prev = cur
    await page.waitForTimeout(250)
  }
  throw new Error(`${what} 的 ${name} 在 10 秒里一直在变（最后读到 ${String(prev)}），不敢当基准值用`)
}

/**
 * 收集箱载体清单的 id（R44-7①/③ 两格的入口）。
 *
 * P1 没有"新建清单"那个界面（唯一的清单是装配层 `ensureInboxList()` 建的那条归档载体），
 * 而侧栏只列未归档的清单 —— 所以 `/list/:id` 这一屏在 UI 上走不到，只能从任务抽屉里那条
 * **禁用**的兜底选项读出 id（`ListSelect.vue` 的 `data-list-fallback`，仓库里已有的属性）。
 */
export async function carrierListId(page: Page): Promise<string> {
  await gotoView(page, '/inbox', '收集箱')
  const title = unique('载体探针')
  await addTask(page, title)
  await openTask(page, title)
  const fallback = page.locator('[data-list-fallback]')
  await expect(fallback, '任务落的归档清单要在抽屉里露出禁用兜底项，否则读不出载体 id').toBeAttached()
  const id = await fallback.getAttribute('value')
  await page.getByRole('button', { name: '关闭' }).click()
  if (id === null || id.length === 0) throw new Error('载体清单 id 读不出来（兜底项的 value 是空的）')
  return id
}

/** 换一屏：等懒加载的视图真的换过来（`goto` 返回时 RouterView 可能还是上一屏）。 */
export async function gotoView(page: Page, path: string, heading: string): Promise<void> {
  await page.goto(path)
  await expect(page.getByRole('heading', { name: heading })).toBeVisible()
}

/**
 * 等 Service Worker 真的装上了（R44-7⑥ 的前置：没装好的 SW 谈不上"离线外壳"）。
 * `navigator.serviceWorker.ready` 只有在 install + activate（`skipWaiting` + `clients.claim`）之后才 resolve。
 */
export async function waitServiceWorkerReady(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready
    return registration.active !== null
  }), { timeout: 20_000, intervals: [200, 500] }).toBe(true)
}
