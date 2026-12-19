import { expect, test, type Page } from '@playwright/test'
import { WRITE_DEBOUNCE_MS } from '@tupor/core/sync/engine'
import {
  addTask, apiMeStatus, appUrl, authorizeUrls, carrierListId, finishLogin, getJson, gotoView, login,
  openTask, pullAllRows, pullTasks, secondDevice, startAuthorization, syncBadge, taskRow, toggleRow, unique,
  waitServerRows, waitServiceWorkerReady, waitSynced, watch, requireEntries, readStableAttr,
} from './helpers.js'

/**
 * Task 34 —— spec §12 那条验收链路，跑在**真 Chromium + 生产 dist** 上。
 *
 * 三条纪律先说清楚，因为它们决定了下面每一格的形状：
 * ① 选择器一律可访问性优先（`getByRole`/`getByLabel`/`getByText`）。仓库里已经有
 *   `data-field`/`data-action`/`data-count`/`data-row`/`data-test` 五种方言，这一层只在
 *   "断的就是那个属性本身"时才读它（`data-carrier`、`data-list-fallback`、`data-row`），
 *   一种新的都没加，也没为 e2e 改过任何组件的属性（R44-8）。
 * ② 每屏都装取证通道（`watch`）+ 全局 afterEach 断"没有未捕获异常"，另有一条用例专门证明
 *   这条通道不是瞎的（R44-10 最后一段那类"取证工具自己数到 0 却照常打印结论"的事不再犯）。
 * ③ "与服务器一致"的判据一律是 `GET /api/sync/pull` 对数，不是界面（R44-6）。
 *
 * 账号与数据：整轮共用一台服务器、一份一次性 DATA_DIR。主链用 `alice`（id 101），
 * 越权面与"清空回收站"这两格用 `root`（id 1）—— 后者会把该账号的墓碑全清掉，同账号跑就会
 * 把别的用例正在断的那行墓碑清没。
 */

const collectors = new WeakMap<Page, ReturnType<typeof watch>>()

/**
 * `waitServerRows` 从本文件的文件内 const 提进了 `e2e/helpers.ts`（1e / R-P3-A2 修2-16 那笔债）：
 * 它原本只在本文件四处用，而将来的 `mobile.spec.ts` 同样要"等服务器真收到那几行"这一句 ——
 * 留在文件里就等于让第二条 e2e 腿自己再手搓一遍那份 40 跳 × 250ms 的轮询。
 * 提取只改位置与导出，判定与超时预算一字未动（三个调用点的语义因此也一字未动）。
 */

test.beforeEach(async ({ page }) => {
  collectors.set(page, watch(page))
})

test.afterEach(async ({ page }, testInfo) => {
  const log = collectors.get(page)
  if (testInfo.status !== testInfo.expectedStatus && log !== undefined) {
    // 红了就把浏览器侧的记录贴出来：少了这一步，失败信息只会是"某个控件没出现"，读的人只能猜
    const dump = [
      `URL: ${page.url()}`,
      `#app: ${(await page.evaluate(() => document.getElementById('app')?.innerText.slice(0, 300) ?? 'NO #app').catch(() => '读不到'))}`,
      `console(${String(log.console.length)}): ${log.console.slice(-8).join(' | ')}`,
      `pageerror(${String(log.errors.length)}): ${log.errors.join(' | ')}`,
      `requestfailed(${String(log.failed.length)}): ${log.failed.slice(-5).join(' | ')}`,
    ].join('\n')
    console.log(`\n---- 取证转储 · ${testInfo.title} ----\n${dump}\n----`)
    await testInfo.attach('e2e-取证转储', { body: dump, contentType: 'text/plain' })
  }
  if (log === undefined) throw new Error('afterEach 拿不到取证记录 —— beforeEach 没跑，这条用例等于没验')
  // 未捕获异常一律红：这一层没有 try/catch，任何一条白屏前兆都必须自己喊出来
  expect(log.errors, `页面未捕获异常：${log.errors.join(' | ')}`).toEqual([])
})

test.describe('栈的形状：这一轮 e2e 打的是什么东西', () => {
  test('跑的是生产 dist，不是 vite dev（R44-2）', async ({ page }) => {
    const res = await page.goto('/today')
    const html = res === null ? '' : await res.text()
    expect(/src="\/assets\/index-[\w-]+\.js"/.test(html), `首页没引带 hash 的构建产物：${html.slice(0, 160)}`).toBe(true)
    expect(html, '引了 /src/main.ts 就是在跑 vite dev，SW 与离线那一格会假绿').not.toContain('/src/main.ts')
    // 入口 chunk 里不能有 vite 的 HMR 客户端
    expect(html).not.toContain('@vite/client')
  })

  test('e2e 没有把单元测试吞进来（R44-3）', async () => {
    const raw = process.env.E2E_DISCOVERY
    if (raw === undefined) throw new Error('E2E_DISCOVERY 没被写出来：globalSetup 的发现护栏没跑')
    const parsed: unknown = JSON.parse(raw)
    const o = (Array.isArray(parsed) ? {} : parsed) as Record<string, unknown>
    const testDir = String(o['testDir'] ?? '')
    const unit = o['unitFiles']
    const spec = o['specFiles']
    expect(Array.isArray(unit) && Array.isArray(spec), '发现护栏的返回形状不对').toBe(true)
    expect(testDir.replace(/\\/g, '/'), 'testDir 没指到 apps/web/e2e').toContain('apps/web/e2e')
    expect((unit as string[]), `testDir 里能看见单元测试文件（config 吞了 vitest 那批）：${(unit as string[]).join(', ')}`).toEqual([])
    expect((spec as string[]).filter((x) => x.endsWith('app.spec.ts')).length, 'e2e 自己的 spec 文件没被发现').toBeGreaterThan(0)
  })

  test('一次性 DATA_DIR 由栈把守，绝不指向本机开发库（R44-4）', async () => {
    const dir = process.env.E2E_DATA_DIR ?? ''
    expect(dir, 'DATA_DIR 没被写出来').not.toBe('')
    expect(dir.replace(/\\/g, '/')).toContain('/tupor-e2e-')
    expect(dir.replace(/\\/g, '/')).not.toContain('apps/server/data')
  })

  test('取证通道不是瞎的（R44-10 末段）', async ({ page }) => {
    const log = collectors.get(page)
    if (log === undefined) throw new Error('没有取证通道可谈')
    const before = log.errors.length
    await page.goto('/today')
    await page.evaluate(() => {
      console.warn('canary-console-通道')
      setTimeout(() => { throw new Error('canary-未捕获异常') }, 0)
    })
    await expect.poll(() => log.errors.length, { timeout: 5_000 }).toBeGreaterThan(before)
    expect(log.errors.join('|'), '通道要能点名那条异常').toContain('canary-未捕获异常')
    // console 通道要单独喂一句它自己的：未捕获异常在 Chromium 里会**同时**打成 console 消息，
    // 而 Firefox 只走 pageerror —— 原先那句 `log.console.length > 0` 测的其实是 Chromium 的附带行为，
    // 换浏览器就红（2026-10-05 整条跑 firefox 时抓到的）。点名一条 warn 才是"这条通道接着"的证据。
    expect(log.console.some((l) => l.includes('canary-console-通道')), 'console 通道没收到那句点名 warn').toBe(true)
    // 这条用例自己造的那发异常要收掉：全局 afterEach 断的是"用例没让页面炸过"，
    // 而这一格的结论恰恰是"页面炸了会被抓到"，两句话不能互相打架。
    log.errors.length = 0
  })
})

test.describe('登录链路（spec §4 + §12 第一格）', () => {
  test('未登录自动跳到登录页，登录按钮是中文', async ({ page }) => {
    await page.goto('/today')
    await expect(page.getByRole('button', { name: '用 WildAccount 登录' })).toBeVisible()
    await expect(page.getByRole('heading', { name: '今日' })).toHaveCount(0)
  })

  /**
   * 登录屏与授权确认屏必须**真的居中**（2026-12-16 修的一处显示问题）。
   *
   * 症状：登录卡片落在 `y≈200` 一带、还偏左。根因是**居中叠了三次**——
   * `#app-shell.public` 是 `justify-content: center` 的纵向 flex，`<main>` 却没 `flex: 1`
   * （只有 459px 高），而 `.login` 自己又写了 `margin: 12vh auto`。
   * 视口越矮越糟，手机横屏能把内容顶出可视区。
   *
   * 为什么这条只能放 e2e：jsdom 不跑布局，`login.test.ts` 里那些 `w.text()` 断言
   * 对"居中"这件事**一格都看不见**。判据必须是 `getBoundingClientRect` 的真实几何。
   *
   * 两档视口都量：一档正常（1280×860），一档矮（1280×600）——
   * 后者是当初把内容顶出去的那个现场，只测正常档会让回归悄悄溜过去。
   */
  // `as const` 让元组推断成 `readonly [1280, 860]` 而不是 `number[]` ——
  // 否则 `noUncheckedIndexedAccess` 会把解构出的 `w`/`h` 判成 `number | undefined`，
  // `setViewportSize` 收不了（上一版就是这么红的）。
  const CENTER_CASES = [[1280, 860], [1280, 600], [390, 844]] as const
  for (const [w, h] of CENTER_CASES) {
    test(`登录屏在 ${String(w)}×${String(h)} 下真居中、且不溢出`, async ({ page }) => {
      await page.setViewportSize({ width: w, height: h })
      await page.goto('/today')
      const card = page.locator('.login')
      await expect(card).toBeVisible()
      const box = await card.boundingBox()
      expect(box, '量不到登录卡片的几何').not.toBeNull()
      const cx = box!.x + box!.width / 2
      const cy = box!.y + box!.height / 2
      // 容差 2px：`place-items: center` 在奇数宽度下会差半像素，那不是缺陷。
      expect(Math.abs(cx - w / 2), `水平没居中：卡片中心 ${String(Math.round(cx))}，视口中心 ${String(w / 2)}`).toBeLessThanOrEqual(2)
      expect(Math.abs(cy - h / 2), `垂直没居中：卡片中心 ${String(Math.round(cy))}，视口中心 ${String(h / 2)}`).toBeLessThanOrEqual(2)
      // 两侧都要有留白：贴边（x=0）是"居中"看起来最像坏掉的那种形态。
      expect(box!.x, '卡片贴着左边').toBeGreaterThan(8)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      expect(overflow, `横向溢出 ${String(overflow)}px`).toBeLessThanOrEqual(1)
    })
  }

  test('授权确认屏（带 sso_code 的那一屏）同样居中', async ({ page }) => {
    // 这一屏与登录屏共用 `.login` 那个容器，但它多两枚按钮、高度不同 ——
    // 只测"没有 code 的那一屏"会让"多一行就把居中弄丢"这类回归漏过去。
    //
    // 必须走 `startAuthorization` 而不是自己点两下：它内部会 `installMockAuthCenter`，
    // 而认证中心那一跳是靠 Playwright 的 `context.route` 拦出来的 —— 自己点的话请求真发出去，
    // 落到 `ERR_CONNECTION_REFUSED`（`localhost:4000` 上没有服务），页面停在 chrome-error。
    await page.setViewportSize({ width: 1280, height: 860 })
    await startAuthorization(page)
    await expect(page.getByText('检测到授权码，是否用它登录？')).toBeVisible()
    const box = await page.locator('.login').boundingBox()
    expect(box).not.toBeNull()
    const cx = box!.x + box!.width / 2
    const cy = box!.y + box!.height / 2
    expect(Math.abs(cx - 640), '确认屏水平没居中').toBeLessThanOrEqual(2)
    expect(Math.abs(cy - 430), '确认屏垂直没居中').toBeLessThanOrEqual(2)
    // 两枚按钮都要够大（粗指针门槛 44 在另一条用例里钉，这里只断桌面档不塌成一条线）
    for (const name of ['用这个账号登录', '取消']) {
      const b = await page.getByRole('button', { name }).boundingBox()
      expect(b!.height, `${name} 太矮`).toBeGreaterThanOrEqual(32)
    }
  })

  test('授权跳转只带三件参数，回跳是注册值（R34-1 / R34-2）', async ({ page }) => {
    authorizeUrls.length = 0
    await login(page)
    expect(authorizeUrls.length, '一次登录该且只该跳一次认证中心').toBe(1)
    const u = new URL(authorizeUrls[0]!)
    expect([...u.searchParams.keys()].sort(), `授权 URL 的参数集不是三件：${u.search}`).toEqual(['client_id', 'redirect_uri', 'state'])
    expect(u.searchParams.get('client_id')).toBe('tupor-dev')
    expect(u.searchParams.get('redirect_uri')).toBe(`${appUrl()}/auth/callback`)
    expect(u.pathname).toBe('/authorize')
  })

  test('没点「用这个账号登录」那一下之前，服务器不给身份（R44-5 / R35-13）', async ({ page }) => {
    await startAuthorization(page)
    // 守卫只做发现：地址栏里那枚码还在，界面给的是问句，服务器一个身份都不给
    expect(page.url(), '确认之前地址栏就该带着授权码（清了就没法点第二次了）').toContain('sso_code=')
    expect(await apiMeStatus(page), '没点确认就换来身份 = 兑换被挪进了守卫').toBe(401)
    expect(await page.evaluate(() => document.cookie), '凭据是 httpOnly，JS 读不到').not.toContain('tupor_at=')
    // （控制器试过在这里补一发"等 1.5 秒再问一次"：判别实验证明单发那一发就已经抓到了
    //  「兑换被挪进守卫」的变异，多等那一发只换来 1.5 秒的无收益等待，故撤掉。
    //  先前两次报"没抓到"的真实原因是 e2e 跑的是已构建的 dist —— 改了 src 不重建，变异根本没进被测产物。）

    await finishLogin(page)
    expect(await apiMeStatus(page)).toBe(200)
    expect(page.url(), '确认之后地址栏里的授权码要被清掉，不然刷新就能重放').not.toContain('sso_code')
  })

  test('凭据不落前端可见存储（安全清单）', async ({ page }) => {
    await login(page)
    const store = await page.evaluate(() => ({
      cookie: document.cookie,
      ss: Object.keys(sessionStorage),
    }))
    expect(store.cookie).not.toContain('tupor_at=')
    expect(store.cookie).not.toContain('tupor_rt=')
    // R45-2① 之后 `localStorage` 不再恒空，而 P4 第五批之后**名单里可能有两把**：
    // ① `tupor:last-user` —— 兑换成功那一次记下"这台浏览器上一次确认过谁"（与 `src/lib/last-user.ts`
    //    的 `LAST_USER_KEY` 同一个字面量，单测钉着它）；
    // ② `tupor:focus-history:<uid>` —— 本机专注轮数，只有真的按下过「开始这一轮」才会出现。
    // 上一版这里写的是"只有这一把钥匙"，第五批之后那句话已经不成立了。判据换成
    // **白名单 + 每一把的值上都不许有凭据形状**，这不是放松：名单之外的任何新键当场红，
    // 而凭据仍然只在 httpOnly cookie 里。
    const values = await page.evaluate((): Record<string, string> => Object.fromEntries(Object.entries(localStorage)))
    const ALLOWED = /^(tupor:last-user|tupor:focus-history:[\w-]+)$/
    for (const key of Object.keys(values)) {
      expect(ALLOWED.test(key), `localStorage 里出现了白名单之外的键：${key}`).toBe(true)
      expect(values[key], `那把钥匙的值里有凭据形状：${key}=${values[key]}`).not.toMatch(/token|tupor_at|tupor_rt|jwt|password|secret/i)
    }
    // 这一格从头到尾没进过专注那一屏，所以第二把不该存在（它在的话就是"什么时候写盘"这件事漏了形）：
    expect(Object.keys(values), `这一格的 localStorage 名单：${Object.keys(values).join(', ')}`).toEqual(['tupor:last-user'])
    expect(values['tupor:last-user'], '离线恢复那一格没记上东西').toContain('"id"')
    expect(store.ss, `sessionStorage 里还留着登录期的键：${store.ss.join(', ')}`).toEqual([])
  })
})

test.describe('spec §12 主链路', () => {
  test('登录 → 建任务 → 打勾 → 刷新仍在', async ({ page }) => {
    await login(page)
    const title = unique('买牛奶')
    await addTask(page, title)
    await toggleRow(page, title)
    await waitSynced(page)
    await page.reload()
    await gotoView(page, '/today', '今日')
    await expect(taskRow(page, title)).toBeVisible()
    // 已完成段渲染的是"取消勾选"那一面（勾第一次进已完成，勾第二次是清回 null）
    await expect(taskRow(page, title).getByRole('checkbox', { name: '标记为未完成' })).toBeChecked()
    const server = await pullTasks(page)
    expect(server.find((t) => t.title === title)?.done_at, '服务器那一侧的 done_at 没落上').not.toBeNull()
  })

  test('断网①（setOffline）改 3 条 → 恢复网络 → 与服务器一致，另一台设备看得见（R44-6①）', async ({ page, browser }) => {
    await login(page)
    const titles = [unique('离线一'), unique('离线二'), unique('离线三')]
    for (const t of titles) await addTask(page, t)
    // 断网之前先要两道闸门，缺一都不成立：① 那三条**已经在服务器上了**（问服务器，不看徽章）；
    // ② 本机知道自己把这一轮跑完了（徽章那句「已同步」）。
    // 只等②是这条用例原先的样子，而它等到的可能是启动那一轮留下的那句话 —— 写入还在 2 秒防抖里排队，
    // 网络就已经断了，于是那一页挂着四条脏行（收集箱载体那条 `lists` 行 + 三条任务），断言 3 恒红。
    // 这就是 §9.1 记了很久的那个"既有的不稳定"，根因在这里，不在数字上。
    await waitServerRows(page, (rows) => titles.every((t) => rows.some((x) => x.title === t)), '那三条离线任务')
    await waitSynced(page)

    await page.context().setOffline(true)
    for (const t of titles) await toggleRow(page, t)
    // 引擎那句"离线，N 条待同步"是真数出来的脏行数，不是界面猜的
    await expect(syncBadge(page)).toHaveText('离线，3 条待同步')
    expect(await page.evaluate(() => navigator.onLine), '这一支测的是真断网').toBe(false)

    await page.context().setOffline(false)
    await waitSynced(page)
    const server = await pullTasks(page)
    for (const t of titles) {
      const row = server.find((x) => x.title === t)
      expect(row, `服务器上找不到 ${t}`).toBeTruthy()
      expect(row?.done_at, `${t} 在服务器仍是未完成`).not.toBeNull()
    }
    const other = await secondDevice(browser)
    await gotoView(other.page, '/today', '今日')
    for (const t of titles) await expect(taskRow(other.page, t)).toBeVisible()
    await other.context.close()
  })

  test('断网②（/api/* 全部 503）走 5xx 退避那一支，而不是"离线"（R44-6②）', async ({ page }) => {
    await login(page)
    await waitSynced(page)
    await page.route('**/api/**', (route) => {
      void route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'SERVER', message: '服务器繁忙' } }),
      })
    })
    const title = unique('服务器繁忙时加的')
    await addTask(page, title)
    // 真服务器活着、协议层失败：文案必须是"服务器繁忙"，说成"离线"就是把服务器的错支给用户
    await expect(syncBadge(page)).toHaveText('服务器繁忙，稍后自动重试', { timeout: 20_000 })
    expect(await page.evaluate(() => navigator.onLine), '这一支的网络是通的，5xx 退避不是离线分支').toBe(true)
    const log = collectors.get(page)
    if (log !== undefined) requireEntries(log, '503 那一轮该有请求记录')

    await page.unroute('**/api/**')
    await waitSynced(page)
    const server = await pullTasks(page)
    expect(server.find((x) => x.title === title)?.deleted_at, '退避之后没补上这一条').toBeNull()
  })

  test('回收站恢复：真实 2 秒防抖窗口内短暂仍在，落定之后两屏一致（R44-7④）', async ({ page }) => {
    await login(page)
    const title = unique('会被删除')
    await addTask(page, title)
    await waitSynced(page)
    await openTask(page, title)
    await page.getByRole('button', { name: '删除' }).click()
    await waitSynced(page)

    await gotoView(page, '/trash', '回收站')
    const row = page.locator('[data-row]').filter({ hasText: title })
    await expect(row).toBeVisible()

    await row.getByRole('button', { name: '恢复' }).click()
    const observedIn = Date.now()
    // 防抖窗口内（`WRITE_DEBOUNCE_MS`，从 core 取而不是在这里再抄一个 `2_000`：那个数一改，
    // 这一格测的就不是"窗口内"而是别的什么时刻，而它照样绿）服务器还躺着那行墓碑：
    // 这一屏是"短暂仍在"，不是立刻消失。
    // Task 30 §6 明说过桩模拟了 push 已落地，真防抖内可能短暂仍在 —— 这一格就是去观测那一瞬。
    await expect(row, '防抖窗口内那一格短暂仍在是预期行为，不是 bug').toBeVisible()
    const elapsed = Date.now() - observedIn
    expect(elapsed, `观察已经掉出 ${String(WRITE_DEBOUNCE_MS)}ms 的防抖窗口（实测 ${String(elapsed)}ms），这一格就没在窗口内看`).toBeLessThan(WRITE_DEBOUNCE_MS)

    await waitSynced(page)
    await gotoView(page, '/trash', '回收站')
    await expect(page.locator('[data-row]').filter({ hasText: title })).toHaveCount(0)
    await gotoView(page, '/today', '今日')
    await expect(taskRow(page, title)).toBeVisible()
    const server = await pullTasks(page)
    expect(server.find((x) => x.title === title)?.deleted_at, '服务器上那行墓碑没被恢复抹掉').toBeNull()
  })

  test('清空回收站之后名单真的空了（换 root 账号，不踩上一格的墓碑）', async ({ page }) => {
    await login(page, 'root')
    const title = unique('要被清空')
    await addTask(page, title)
    await waitSynced(page)
    await openTask(page, title)
    await page.getByRole('button', { name: '删除' }).click()
    await waitSynced(page)
    await gotoView(page, '/trash', '回收站')
    await expect(page.locator('[data-row]').filter({ hasText: title })).toBeVisible()
    await page.getByRole('button', { name: '清空回收站' }).click()
    await expect(page.getByText('回收站是空的')).toBeVisible({ timeout: 15_000 })
    const server = await pullTasks(page)
    expect(server.find((x) => x.title === title), '清空之后服务器还能 pull 到那一行').toBeUndefined()
  })

  test('两个用户互不可见对方的任务（越权面在 UI 与协议两层）', async ({ page, browser }) => {
    await login(page)
    const title = unique('甲的私密任务')
    await addTask(page, title)
    await waitSynced(page)
    const other = await secondDevice(browser, 'root')
    await gotoView(other.page, '/today', '今日')
    await expect(other.page.getByText(title, { exact: true })).toHaveCount(0)
    const foreign = await pullTasks(other.page)
    expect(foreign.some((t) => t.title === title), '归属隔离在 pull 上漏了：另一台设备读到了别人的行').toBe(false)
    await other.context.close()
  })

  test('设置页的用量与危险操作是中文，没有 undefined/NaN 漏到界面上', async ({ page }) => {
    await login(page)
    await gotoView(page, '/settings', '设置')
    await expect(page.getByText('危险操作')).toBeVisible()
    await expect(page.getByRole('heading', { name: '账号' })).toBeVisible()
    // 用量三档：等它从"正在载入用量…"变成带数字的行
    await expect(page.getByText(/条任务$/)).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText(/个清单$/)).toBeVisible()
    await expect(page.getByText(/个标签$/)).toBeVisible()
    await expect(page.locator('body')).not.toContainText('undefined')
    await expect(page.locator('body')).not.toContainText('NaN')
  })
})

test.describe('前面五个任务交下来的七格（R44-7）', () => {
  test('①③ ListManager：真实失焦改名、真 `<input type="color">`，以及收集箱载体提示的可见性', async ({ page }) => {
    await login(page)
    const id = await carrierListId(page)
    await page.goto(`/list/${id}`)
    const oldName = await page.getByRole('heading', { level: 1 }).innerText()
    await page.getByRole('button', { name: '清单设置' }).click()
    const panel = page.locator('.panel')
    await expect(panel).toBeVisible()

    // 真把焦点移走：jsdom 那边是 trigger('blur')，这里点去面板外另一个人畜无害的地方
    const newName = unique('清单改名')
    // 这一格的前提：改之前与改之后必须是两个名字，否则"改成功了"这句话断的是运气。
    expect(newName, `新名字与载体清单现用名相同（${oldName}），这一格就没在改名`).not.toBe(oldName)
    const nameBox = panel.getByLabel('名称')
    await nameBox.click()
    await nameBox.fill(newName)
    await expect(nameBox).toBeFocused()
    await page.getByRole('heading', { level: 1 }).click()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(newName)

    // 颜色：真 color 控件，change 才是保存点（不是 keyup）
    const colorBox = panel.getByLabel('颜色')
    await expect(colorBox, '清单设置里没有颜色控件这一格就没了').toBeVisible()
    await colorBox.fill('#12ab78')
    await colorBox.evaluate((el) => { (el as HTMLInputElement).blur() })
    await page.reload()
    await gotoView(page, `/list/${id}`, newName)
    expect(await panel.count(), '重新进入这一屏时面板本该是收起的').toBe(0)
    await page.getByRole('button', { name: '清单设置' }).click()
    await expect(page.locator('.panel').getByLabel('颜色')).toHaveValue('#12ab78')

    // 载体名字与标题不一致时，收集箱要把落点说出来（Task 29 §7 那一格）
    await gotoView(page, '/inbox', '收集箱')
    const hint = page.locator('[data-carrier]')
    await expect(hint).toBeVisible()
    await expect(hint).toContainText(newName)
    // 与 h1 不打架：两个都在，且各自的盒子不重叠
    const h1 = page.getByRole('heading', { name: '收集箱' })
    await expect(h1).toBeVisible()
    const boxH1 = await h1.boundingBox()
    const boxHint = await hint.boundingBox()
    expect(boxH1, 'h1 没有布局盒').not.toBeNull()
    expect(boxHint, '提示行没有布局盒（被压成 0 高就是看不见）').not.toBeNull()
    const overlap = boxH1!.y + boxH1!.height > boxHint!.y + 1
    expect(overlap, `提示行压到了 h1 上：h1=${JSON.stringify(boxH1)} hint=${JSON.stringify(boxHint)}`).toBe(false)

    // 名字留在这一份一次性 DATA_DIR 里：载体判据看的是 id 不是名字（R39-13），
    // 后面几条用例只关心任务，不受这条清单叫什么影响。
    await waitSynced(page)
    const server = await pullTasks(page)
    expect(server.length, '这一轮连一行任务都没落服务器，前面的写入是空的').toBeGreaterThan(0)
  })

  test('② 中文输入法组合态：回车落在候选词确认之前时不多建一条', async ({ page, browserName }) => {
    // 组合态是 CDP 的 `Input.dispatchKeyEvent` 造出来的，而 CDP 只有 Chromium 有（Firefox 下
    // `newCDPSession` 直接抛 "CDP session is only available in Chromium"）。跳过要写明为什么，
    // 否则下一个看红的人以为测的是输入法本身。
    test.skip(browserName !== 'chromium', '要 CDP 才能造 IME 组合态：这一格只在 Chromium 上有观测面')
    await login(page)
    const box = page.getByLabel('添加任务')
    await box.click()
    const cdp = await page.context().newCDPSession(page)
    const composed = unique('输入法组合')
    const final = `${composed}收尾`

    // 记录每一次 keydown 的 isComposing：这条用例的前提（"这一下真的在组合态里"）也要被证明
    await page.evaluate(() => {
      const w = window as unknown as { __kd: Array<{ composing: boolean }> }
      w.__kd = []
      document.querySelector('[aria-label="添加任务"]')?.addEventListener('keydown', (e) => {
        w.__kd.push({ composing: (e as KeyboardEvent).isComposing })
      })
    })
    await cdp.send('Input.imeSetComposition', { text: composed, selectionStart: composed.length, selectionEnd: composed.length })
    await expect(box).toHaveValue(composed)
    await page.keyboard.press('Enter')
    const kd = await page.evaluate(() => (window as unknown as { __kd: Array<{ composing: boolean }> }).__kd)
    expect(kd.length, '回车根本没到达输入框：这一格没有观测面').toBeGreaterThan(0)
    expect(kd.at(-1)!.composing, 'CDP 造出来的这一发 keydown 不在组合态里，用例前提不成立').toBe(true)
    await expect(page.getByText(composed, { exact: true })).toHaveCount(0)

    // 候选词确认：compositionend 之后的普通回车要正常建那一条
    await cdp.send('Input.insertText', { text: final })
    await expect(box).toHaveValue(final)
    await page.keyboard.press('Enter')
    await expect(page.getByText(final, { exact: true })).toBeVisible()
    const again = await page.evaluate(() => (window as unknown as { __kd: Array<{ composing: boolean }> }).__kd)
    expect(again.at(-1)!.composing, '第二次回车应当在组合态之外').toBe(false)
    // 半截拼音没被建成任务、整条只建了一次
    await expect(page.getByText(composed, { exact: true })).toHaveCount(0)
    await expect(taskRow(page, final)).toHaveCount(1)
    await cdp.detach()
  })

  test('④ 恢复落定之后两屏一致（窗口内那一瞬由主链路那条用例负责）', async ({ page }) => {
    // Task 30 §6 那句"桩模拟了 push 已落地"交下来的另一半：防抖过完之后，
    // 今日视图有这一行、回收站没有、服务器上那行的墓碑也没了 —— 三处必须同时成立。
    await login(page)
    const title = unique('两屏各自说真话')
    await addTask(page, title)
    await waitSynced(page)
    await openTask(page, title)
    await page.getByRole('button', { name: '删除' }).click()
    await waitSynced(page)
    await gotoView(page, '/trash', '回收站')
    await page.locator('[data-row]').filter({ hasText: title }).getByRole('button', { name: '恢复' }).click()
    await waitSynced(page)
    await gotoView(page, '/today', '今日')
    await expect(taskRow(page, title), '恢复之后今日视图看不见这一行').toBeVisible()
    await gotoView(page, '/trash', '回收站')
    await expect(page.locator('[data-row]').filter({ hasText: title }), '服务器名单里还挂着它').toHaveCount(0)
    const server = await pullTasks(page)
    const row = server.find((x) => x.title === title)
    expect(row?.deleted_at, 'pull 回来的那一行还带墓碑').toBeNull()
    expect(row?.done_at, '恢复不该顺手把完成状态也改了').toBeNull()
  })

  test('⑤ `.line` 与 `.task` 一一配对，标题格子非空', async ({ page }) => {
    await login(page)
    for (const t of [unique('形状一'), unique('形状二')]) await addTask(page, t)
    const shape = await page.evaluate(() => {
      const tasks = Array.from(document.querySelectorAll('.task'))
      const lines = Array.from(document.querySelectorAll('.line'))
      return {
        tasks: tasks.length,
        lines: lines.length,
        // 每个 .task 恰好一个直接子 .line（多一个就是同一行画了两遍）
        oneLineEach: tasks.every((t) => Array.from(t.children).filter((c) => c.classList.contains('line')).length === 1),
        // 每个 .line 都活在一个 .task 里（游离的 .line 说明配对漂了）
        lineInsideTask: lines.every((l) => l.parentElement?.classList.contains('task') === true),
        emptyTitles: Array.from(document.querySelectorAll('.line .title'))
          .filter((e) => (e.textContent ?? '').trim() === '')
          .map((e) => e.outerHTML.slice(0, 60)),
      }
    })
    expect(shape.tasks, '一屏里至少要有两行任务才谈得上配对').toBeGreaterThanOrEqual(2)
    expect(shape.oneLineEach, '有 .task 的直系子节点不是恰好一条 .line').toBe(true)
    expect(shape.lineInsideTask, '有游离的 .line 不在任何 .task 里').toBe(true)
    expect(shape.emptyTitles, `渲染出了空标题的行：${shape.emptyTitles.join(' | ')}`).toEqual([])
    expect(shape.lines, `.task(${String(shape.tasks)}) 与 .line(${String(shape.lines)}) 数量不等`).toBe(shape.tasks)
  })

  test('⑥ Service Worker 真装上了，两个桶里没有任何 API 响应（R42-5 的真 Cache API 版）', async ({ page }) => {
    await login(page)
    const title = unique('外壳与桶')
    await addTask(page, title)
    await waitSynced(page)
    await waitServiceWorkerReady(page)
    const facts = await page.evaluate(async () => {
      const keys = await caches.keys()
      const urls: string[] = []
      for (const key of keys) {
        const cache = await caches.open(key)
        for (const req of await cache.keys()) urls.push(req.url)
      }
      const apiSeenByPage = performance.getEntriesByType('resource')
        .map((e) => e.name)
        .filter((n) => n.includes('/api/'))
      return { keys, urls, apiSeenByPage }
    })
    expect(facts.keys, `缓存桶名不对：${facts.keys.join(', ')}`).toEqual(
      expect.arrayContaining(['tupor-shell-v1', 'tupor-assets-v1']))
    expect(facts.urls.some((u) => u.endsWith('/index.html') || u === `${appUrl()}/`), '外壳里没有 index.html，离线打开就是白屏').toBe(true)
    expect(facts.urls.some((u) => u.includes('/assets/')), 'assets 桶是空的，stale-while-revalidate 没生效').toBe(true)
    const cachedApi = facts.urls.filter((u) => new URL(u).pathname.startsWith('/api/'))
    expect(cachedApi, `API 响应被缓存了（第二份真相）：${cachedApi.join(' | ')}`).toEqual([])
    expect(facts.apiSeenByPage.length, '这一轮根本没发过 API 请求，"没缓存 API"就是句空话').toBeGreaterThan(0)
  })

  test('⑦ 离线刷新拿到的是外壳而不是白屏（SW 那一半真的在工作）', async ({ page }) => {
    await login(page)
    const title = unique('离线刷新')
    await addTask(page, title)
    await waitSynced(page)
    await waitServiceWorkerReady(page)
    // 等外壳真的落进桶里，否则"离线能打开"测的是 HTTP 缓存而不是 SW
    await expect.poll(() => page.evaluate(async () => {
      const cache = await caches.open('tupor-shell-v1')
      return (await cache.match('/index.html')) !== undefined
    }), { timeout: 20_000 }).toBe(true)

    await page.context().setOffline(true)
    const res = await page.reload()
    expect(res === null ? 'no-response' : String(res.status()), '离线刷新没有响应（SW 没接住这一跳）').toBe('200')
    expect(await page.title(), '离线刷新拿到的不是 Tupor 的文档').toBe('Tupor · 待办')
    // 挂载是异步的：`reload()` 返回的那一刻 `main.ts` 的装配还在等那一发离线的 `GET /api/me`。
    // 一次性读 `childElementCount` 量的不是"白屏"，是"我读得太早"（实测：同一轮 afterEach 的转储里
    // 外壳与今日视图都齐着，而那一发读数是 0）—— 所以先等到 `#app` 真有东西，再取那一格的三个事实。
    await expect(page.locator('#app'), '外壳进来了但应用没挂载（白屏）').not.toBeEmpty({ timeout: 20_000 })
    const fact = await page.evaluate(() => ({
      controlled: navigator.serviceWorker.controller !== null,
      mounted: (document.getElementById('app')?.childElementCount ?? 0) > 0,
      text: document.body.innerText,
    }))
    expect(fact.controlled, '这一跳不是受控导航：SW 没接管').toBe(true)
    expect(fact.mounted, '等过挂载之后 #app 还是空的：白屏').toBe(true)
    expect(fact.text, `浏览器错误页漏进了界面：${fact.text.slice(0, 80)}`).not.toMatch(/ERR_INTERNET_DISCONNECTED|无法访问此网站/)
    expect(fact.text, '离线冷启动被当成"没有身份"就是把用户送去 /login').not.toContain('正在载入')
    await page.context().setOffline(false)
  })

  // R45-2 之前这一格是红的，而且是用 `test.fail()` 标着进来的 —— 那个写法已经删掉（R45-2④：
  // 不许留藏雷的标注）。下面断的是**修好之后的真实行为**，四条都是它的判据：
  // 进的是今日视图（不是 /login）、本地那条读得到（库被装配）、离线期间写得动（不是只读）、
  // 恢复网络之后那一笔真的跟上服务器。顶栏那句由 `syncBadge` 的读数管，判据是 `online`/`blocked`
  // 那两位（代码侧不比较中文），这里只断"离线时读不出'已同步'"。
  test('⑦ 离线刷新仍然进今日视图，离线可写，恢复网络之后同步跟上（R45-2④）', async ({ page }) => {
    await login(page)
    const title = unique('离线仍要看得见')
    await addTask(page, title)
    await waitSynced(page)
    await waitServiceWorkerReady(page)

    await page.context().setOffline(true)
    await page.reload()
    await expect(page.getByRole('heading', { name: '今日' })).toBeVisible()
    expect(page.url(), '离线冷启动被当成"没有身份"就是把用户送去 /login').not.toContain('/login')
    await expect(taskRow(page, title)).toBeVisible()
    expect(await page.evaluate(() => navigator.onLine), '这一轮必须是离线的').toBe(false)
    await expect(syncBadge(page)).not.toHaveText(/已同步/)

    // 离线不是只读：本地优先的意义是"当场记得下"，那一笔先在队列里躺着。
    const pendingTitle = unique('离线期间加的')
    await addTask(page, pendingTitle)
    await expect(taskRow(page, pendingTitle)).toBeVisible()

    await page.context().setOffline(false)
    await waitSynced(page)
    const server = await pullTasks(page)
    const pushed = server.find((x) => x.title === pendingTitle)
    expect(pushed, '恢复网络之后离线期间那一笔没跟上服务器').toBeTruthy()
    expect(pushed?.deleted_at, '跟上去的那一行不该带墓碑').toBeNull()
    await expect(taskRow(page, title)).toBeVisible()
  })
})


test.describe('P4：重复任务、语法糖、快捷键与数据导出', () => {
  /** 带语法糖的那一发回车：`addTask` 断的是"输入与标题同字"，这里两者不同，所以另走一次主输入口。 */
  const typeIntoQuickAdd = async (page: Page, typed: string): Promise<void> => {
    const box = page.getByLabel('添加任务')
    await box.fill(typed)
    await box.press('Enter')
  }

  test('「每天 X」建的是循环任务；勾掉这一次，明天那条真的存在（对数走服务器）', async ({ page }) => {
    await login(page)
    const title = unique('喝水')
    await typeIntoQuickAdd(page, `每天 ${title}`)

    const row = taskRow(page, title)
    await expect(row).toBeVisible()
    await expect(row.getByText('↻ 每天')).toBeVisible()

    await toggleRow(page, title)

    const server = await waitServerRows(page, (rows) => rows.filter((x) => x.title === title).length >= 2, '服务器上那两条同名的任务')
    const series = server.filter((x) => x.title === title)
    expect(series, '服务器上该有被勾掉的那一次与排出来的下一次（多出来就是重复生成）').toHaveLength(2)
    const done = series.find((x) => x.done_at !== null)
    const next = series.find((x) => x.done_at === null)
    expect(done, '没有一条带完成时刻').toBeTruthy()
    expect(next, '下一次没出现').toBeTruthy()
    // 机器时区不参与判据：只断"这是两个先后有序的当地日历日"，DST 那 23/25 小时的日长也过。
    const day = (ms: number): string => new Intl.DateTimeFormat('en-CA').format(new Date(ms))
    const doneDue = done?.due_at
    const nextDue = next?.due_at
    if (typeof doneDue !== 'number' || typeof nextDue !== 'number') {
      throw new Error(`两条里有一条没有截止日：被勾掉那次 ${String(doneDue)} / 下一次 ${String(nextDue)}`)
    }
    expect(day(nextDue) > day(doneDue), '下一次没有落在被勾掉那一次的之后').toBe(true)
    expect(next?.repeat_rule).toBe('every:1:d')

    await gotoView(page, '/inbox', '收集箱')
    await expect(taskRow(page, title)).toBeVisible()
  })

  test('语法糖里的日期字样在句子里时不咬字（「今天要做的」整句都是标题）', async ({ page }) => {
    await login(page)
    // 站在收集箱而不是今日：今日视图的快速添加**按设计**给没写日期的任务带上今天（Task 27 的 dueAt prop），
    // 那一格的判据是"标题一个字都没少、也没顺手设重复"，不能被这层默认值混进来。
    await gotoView(page, '/inbox', '收集箱')
    const title = unique('今天要做的')
    await addTask(page, title)
    const server = await waitServerRows(page, (rows) => rows.some((x) => x.title === title), `标题为「${title}」的那一行`)
    const row = server.find((x) => x.title === title)
    expect(row, '标题被语法糖啃掉过').toBeTruthy()
    expect(row?.due_at, '「今天」在词内却把截止日设上了').toBeNull()
    expect(row?.repeat_rule).toBeNull()
  })

  test('快捷键在真浏览器里生效，输入框里打字不被劫持', async ({ page }) => {
    await login(page)
    await gotoView(page, '/tags', '标签')

    await page.keyboard.press('n')
    await expect(page.getByRole('heading', { name: '今日' })).toBeVisible()
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-test')),
      '按 n 之后焦点没落在主输入口上').toBe('quick-add')

    // 先把焦点从主输入口里摘出来：`?` 落在输入框里就是打一个问号（口径①，界面上就该这样），
    // 不 blur 的话这一键永远到不了全局监听 —— 那是用例的错，不是应用的错。
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.press('?')
    const help = page.getByRole('dialog', { name: '快捷键' })
    await expect(help).toBeVisible()
    await expect(help.getByText('1 2 3 4 5')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(help).toHaveCount(0)

    await page.keyboard.press('3')
    await expect(page.getByRole('heading', { name: '标签' })).toBeVisible()

    // 输入控件里按 n 就是打一个字母：不跳转、不吞字。
    const title = unique('n开头的一句话')
    await page.goto('/today')
    await expect(page.getByRole('heading', { name: '今日' })).toBeVisible()
    const add = page.getByLabel('添加任务')
    await add.click()
    await add.press('n')
    await expect(add).toHaveValue('n')
    await expect(page.getByRole('heading', { name: '标签' })).toHaveCount(0)
    await typeIntoQuickAdd(page, title)
    await expect(taskRow(page, title)).toBeVisible()
  })

  /**
   * 侧栏那一跳是 SPA 路由（不是 `page.goto`），这一格决定了下面所有数字判据的成立方式。
   *
   * 整轮 e2e 共用 `alice` 一个账号：今天这一格里前面用例留下的条数**不是 1**，
   * 上一版在这里断 `toContainText('1')` / `[data-done="1"]` 各一条，红的就是这两格 ——
   * 它断的是"这一轮数据集恰好有多大"，不是功能。改成读同一份会话状态上的**增量**之后，
   * 判据与数据集大小无关，仍然有牙（变异 V2：把 `monthGrid` 的桶键换成 UTC 日键，两处都红）。
   *
   * 必须走 SPA 是因为增量怕重载：`page.goto` 会重新引导应用并触发一次新的 pull，
   * 那等于让"前后两次读数"和服务器数据集赛跑。
   */
  const navTo = async (page: Page, label: string, heading: string): Promise<void> => {
    await page.getByRole('button', { name: label }).click()
    await expect(page.getByRole('heading', { name: heading })).toBeVisible()
  }

  test('日历那一格与统计那一屏：真浏览器里点得动、数字跟着勾选走', async ({ page }) => {
    await login(page)

    // 「今天」由页面自己给，测试侧一律不算（机器时区 +8、账号时区由服务器给，跨零点那两小时两种"今天"会不一样）。
    await navTo(page, '统计', '统计')
    // 这两格原本是**不带轮询地读一次属性**，1e 改成了有界轮询（判据与两条实测见 `helpers.ts` 的 `readStableAttr`）。
    // 先等第一轮同步落定：装配层的 `state.now` 由外壳走针先写好、`state.tasks` 还在从 IndexedDB 读，
    // 那一帧统计柱是有的、`data-done` 却是 0 —— 拿它当基准，勾掉一条之后期望 '1' 而真值是 '6'
    // （1c 报过一发，1e 在 `6bb1998` 上量到第二发：`app.spec.ts:714` 的 `Expected: "1" Received: "6"`）。
    // 断言的语义没动：仍然是"最后一天有 data-day 与 data-done"，只是**等到**它有了才读。
    await waitSynced(page)
    const todayBar = page.locator('[data-test="bars"] .bar').last()
    const dayKey = await readStableAttr(page, todayBar, 'data-day', /\d{4}-\d{2}-\d{2}/, '柱状图最后一天')
    expect(dayKey, '柱状图最后一天没有 data-day').toMatch(/\d{4}-\d{2}-\d{2}/)
    const doneBefore = Number(await readStableAttr(page, todayBar, 'data-done', /^\d+$/, '柱状图最后一天'))
    expect(Number.isNaN(doneBefore), '柱状图最后一天没有 data-done').toBe(false)

    await navTo(page, '日历', '日历')
    const cell = page.locator('[aria-current="date"]')
    await expect(cell).toHaveAttribute('data-date', /\d{4}-\d{2}-\d{2}/)
    expect(await cell.getAttribute('data-date'), '日历与统计对"今天是不是这一天"给了两个答案').toBe(dayKey)

    const t1 = unique('今天要做的事甲')
    const t2 = unique('今天要做的事乙')
    await navTo(page, '今日', '今日')
    await addTask(page, t1)
    await addTask(page, t2)

    await navTo(page, '日历', '日历')
    // 徽章那一格挂在格子里的 `<span class="n" :data-count>` 上（`v-if="d.open"`），不在按钮上 —— 读错元素就是读回 null。
    const badge = cell.locator('[data-count]')
    // 两条都建好之后才取基准：这样"勾掉一条"前后的徽章都 >= 1，那一格不会整个消失。
    const openWith = Number(await badge.getAttribute('data-count'))
    expect(openWith >= 2, `今天这一格的待办徽章只数到 ${String(openWith)}，两条新建的一条也没落进来`).toBe(true)
    await cell.click()
    await expect(page.getByText(t1, { exact: true }).first()).toBeVisible()
    await expect(page.getByText(t2, { exact: true }).first()).toBeVisible()

    await toggleRow(page, t1)
    await expect(badge).toHaveText(String(openWith - 1))
    await waitServerRows(page, (rows) => rows.some((x) => x.title === t1 && x.done_at !== null), '被勾掉的那一行')

    await navTo(page, '统计', '统计')
    const barFor = (key: string) => page.locator(`[data-test="bars"] [data-day="${key}"]`)
    await expect(barFor(String(dayKey))).toHaveCount(1)
    await expect(barFor(String(dayKey))).toHaveAttribute('data-done', String(doneBefore + 1))
    await expect(page.locator('[data-test="streak"]')).toHaveText(/连续 \d+ 天有完成/)

    // 快捷键 6/7 也走一遍：帮助浮层那张表里写着这两个键，浮层与路由必须是同一口径（表在 `lib/shortcuts.ts`）。
    await page.keyboard.press('6')
    await expect(page.getByRole('heading', { name: '日历' })).toBeVisible()
    await expect(page.locator('[aria-current="date"]')).toHaveAttribute('data-date', String(dayKey))
    await page.keyboard.press('7')
    await expect(page.getByRole('heading', { name: '统计' })).toBeVisible()

    // 翻出去再翻回来：选中态不跨月复活，而"今天"这一格仍然是今天。
    // 单元用例「选中格不跨月复活」钉的是同一件事，这一格要的是真路由 + 真点击那一条通路。
    //
    // 判据必须是**正向**的（`aria-pressed` 从 true 回到 false），不能只断"任务不在面板里"：
    // `toHaveCount(0)` 第一次轮询就命中"还没重渲染"的空 DOM 当场通过 —— 变异 M3（翻月不清选中格）
    // 就是这么在 e2e 里逃掉的（同一轮里它红在单元用例上，界面上却是绿的）。末尾那条缺席断言
    // 现在站在"已经等到 pressed=false"之后，才不是空转。
    await navTo(page, '日历', '日历')
    const monthTitle = page.locator('[data-test="month-title"]')
    const thisMonth = await monthTitle.textContent()
    await page.locator('[aria-current="date"]').click()
    await expect(page.locator('[aria-current="date"]')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByText(t2, { exact: true }).first()).toBeVisible()

    await page.getByRole('button', { name: '下一月' }).click()
    await expect(monthTitle).not.toHaveText(String(thisMonth))
    await page.getByRole('button', { name: '回到本月' }).click()
    await expect(page.locator('[aria-current="date"]')).toHaveAttribute('data-date', String(dayKey))
    await expect(page.locator('[aria-current="date"]')).toHaveAttribute('aria-pressed', 'false')
    await expect(page.getByText(t2)).toHaveCount(0)

    // 纯翻月（不点「回到本月」，出去再回来）是同一条判据的另一个入口
    await page.locator('[aria-current="date"]').click()
    await expect(page.locator('[aria-current="date"]')).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: '下一月' }).click()
    await page.getByRole('button', { name: '上一月' }).click()
    await expect(monthTitle).toHaveText(String(thisMonth))
    await expect(page.locator('[aria-current="date"]')).toHaveAttribute('aria-pressed', 'false')
    await expect(page.getByText(t2)).toHaveCount(0)
  })

  test('日历上新建一条日程：抽屉打开、改标题、保存，那一格真的出现它', async ({ page }) => {
    // 2026-12-16：日程（CalDAV / Nextcloud）那一族在**浏览器里**的整条通路。
    //
    // 这一格守的是一类**曾经反复出现的漏**：`addEvent` 与 `EventEditor` 都写好了，而日历屏上没有入口
    // 调它们 —— 与 2026-11-07 那次「日历不能新增日程」同形（不是按钮坏了，是根本没有按钮）。
    // 所以判据必须走"点按钮 → 抽屉真出现 → 改内容 → 保存 → 那一格真显示"，不是断某个函数被调用。
    await login(page)
    await gotoView(page, '/calendar', '日历')

    // 先选一天（今天），让落点确定下来 —— 不选就落在今天，但显式点一下更接近用户的做法。
    const today = page.locator('[aria-current="date"]')
    const todayKey = await today.getAttribute('data-date')
    expect(todayKey, '今天那一格没给出日期').toMatch(/\d{4}-\d{2}-\d{2}/)
    await today.click()

    await page.getByRole('button', { name: '新建日程' }).click()
    const drawer = page.locator('[data-test="event-editor"]')
    await expect(drawer, '「新建日程」点下去没有抽屉：那两枚文件就是死代码').toBeVisible()
    // 新建的日程带一个占位标题，用户进来第一件事就是改它。
    await expect(drawer.locator('[data-field="title"]')).toHaveValue('新日程')

    const title = unique('产品评审')
    await drawer.locator('[data-field="title"]').fill(title)
    // 提前提醒那个下拉：0 = 开始时。这一格是"调用系统以发起提醒"在浏览器侧的落点
    // （真到点由系统日历弹，浏览器里只验它被存下来了）。
    await drawer.locator('[data-field="remind"]').selectOption('15')
    await drawer.getByRole('button', { name: '保存' }).click()
    await expect(drawer, '保存之后抽屉该关掉').toHaveCount(0)

    // 那一格的面板里真的出现它（不是"库里有一行"——用户看的是这一屏）。
    await expect(page.locator('[data-test="day-events"]')).toContainText(title)
    // 格子上那枚小圆点也在：它是"这天有会"的唯一记号。
    await expect(page.locator(`[data-date="${String(todayKey)}"] [data-events]`)).toHaveCount(1)

    // 刷新一次仍然在：它已经落进本地库（并会由同步推上去），不是只活在内存里。
    await page.reload()
    await gotoView(page, '/calendar', '日历')
    await page.locator(`[data-date="${String(todayKey)}"]`).click()
    await expect(page.locator('[data-test="day-events"]')).toContainText(title)
  })

  test('日历上真拖一次：那条任务落到目标那一格，今天那格的数字跟着少一', async ({ page }) => {
    // 同一个 alice 账号在整条 e2e 里累积了很多今天的任务，源行会落到 720 高视口之外；
    // 拖拽要求源与落点同时在视口里，这里给这一格一张高一点的纸（不改变任何应用行为）。
    await page.setViewportSize({ width: 1280, height: 1800 })
    await login(page)
    const title = unique('拖一下就走')
    const keeper = unique('留在今天的那条')
    await addTask(page, title)                        // 今日屏的快速添加：带今天的截止
    await addTask(page, keeper)
    await gotoView(page, '/calendar', '日历')

    const today = page.locator('[aria-current="date"]')
    const todayKey = await today.getAttribute('data-date')
    expect(todayKey, '今天那一格没给出日期').toMatch(/\d{4}-\d{2}-\d{2}/)
    // 落点按"今天之后的那一格"选，不按位置猜：网格最后一格在月末那天**就是今天**
    // （实测：跑过午夜之后今天是 10-04，而 10 月那一月的最后一格也是 10-04 —— 拖到"自己"身上
    // 是同天 no-op，用例红的就是这一格前提）。找不到后一格就退到前一格，两头都有必是不同的日子。
    const keys = await page.locator('[role="gridcell"]').evaluateAll((els) =>
      els.map((e) => e.getAttribute('data-date') ?? ''))
    const i = keys.indexOf(String(todayKey))
    expect(i, '今天不在网格里').toBeGreaterThanOrEqual(0)
    const targetDate = keys[i + 1] ?? keys[i - 1]
    expect(targetDate, '网格只剩一格，落点无从选起').toBeTruthy()
    expect(targetDate).not.toBe(todayKey)
    const openBefore = Number(await today.locator('[data-count]').getAttribute('data-count'))

    await today.click()
    await expect(page.getByText(title, { exact: true }).first()).toBeVisible()
    // 今天那一格故意留两条：拖走一条之后徽章仍在（`v-if="d.open"` 会让 0 的那一格整个消失，
    // 那时"数字跟着少一"就变成断一个不存在的元素 —— 与单元里"两条都建好才取基准"同一条理由）。
    await expect(page.getByText(keeper, { exact: true }).first()).toBeVisible()
    const before = (await pullTasks(page)).find((x) => x.title === title)?.due_at
    expect(typeof before, '服务器上还没有这一条').toBe('number')

    const dropCell = page.locator(`[data-date="${String(targetDate)}"]`)
    // 前面的用例可能把主区滚到别处；先把源和落点都拉回稳定位置，再拖。
    await page.locator('main.content').evaluate((el) => { el.scrollTop = 0 })
    await page.getByText(title, { exact: true }).first().scrollIntoViewIfNeeded()
    await dropCell.scrollIntoViewIfNeeded()
    await page.getByText(title, { exact: true }).first().dragTo(dropCell)
    // Chromium 的 HTML5 dragTo 在整条 e2e 跑久之后偶尔只发出 mousemove、不发 drop；
    // 先补一次同一落点，判据仍是「目标格必须变成 aria-pressed=true」，不把失败洗成绿。
    if ((await dropCell.getAttribute('aria-pressed')) !== 'true') {
      await page.getByText(title, { exact: true }).first().dragTo(dropCell)
    }
    await expect(dropCell).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByText(title, { exact: true }).first()).toBeVisible()
    await expect(today.locator('[data-count]')).toHaveText(String(openBefore - 1))

    // 界面之外还要对一次服务器：改期真的推上去了，而且方向与落点一致
    //（往后拖就必然更晚；不拿 UTC 日界去夹一个账号时区的日子，那一格是 off-by-one 的老坑）。
    const later = keys.indexOf(String(targetDate)) > i
    const after = await waitServerRows(page, (rows) => {
      const hit = rows.find((x) => x.title === title)
      return hit !== undefined && hit.due_at !== null && hit.due_at !== before
    }, '改期之后的那一行')
    const due = after.find((x) => x.title === title)?.due_at
    expect(typeof due, '改期后没有截止日了').toBe('number')
    expect(later ? due! > before! : due! < before!, `往后拖之后 due_at 反而更早：${String(before)} → ${String(due)}`).toBe(true)
  })

  test('设置页点导出 → 浏览器真的收到一个 JSON 文件，内容就是本机那一份', async ({ page }) => {
    await login(page)
    const title = unique('导出来的那条')
    await addTask(page, title)
    await gotoView(page, '/settings', '设置')

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      // 名字必须写全：Chromium 把 `<input type="file">` 也暴露成 button，而它那个 label 里就带着
      // "JSON" 这个词（导入那一格），`/JSON/` 这种宽松匹配当场命中两枚按钮。
      // 断的是"点的是导出那颗"，所以用完整无障碍名而不是 `data-action`。
      page.getByRole('button', { name: 'JSON（给机器与备份）' }).click(),
    ])
    // blob 下载在 CSP `default-src 'self'` 之下能不能成事，判据就是这一行有没有真的给出文件
    expect(download.suggestedFilename()).toMatch(/^tupor-\d{8}-\d{4}\.json$/)

    const stream = download.createReadStream()
    expect(stream, '下载里没有内容（blob 被 CSP 或 SW 拦掉了）').toBeTruthy()
    let text = ''
    if (stream !== null) {
      for await (const chunk of await stream) text += String(chunk)
    }
    const body = JSON.parse(text) as {
      app: string; source: string; counts: { tasks: number }; data: { tasks: { title: string }[] }
    }
    expect(body.app).toBe('tupor')
    expect(body.source).toContain('本机')
    expect(body.counts.tasks).toBeGreaterThan(0)
    expect(body.data.tasks.some((t) => t.title === title), '导出的文件里找不到刚建的那一条').toBe(true)
    expect(await page.locator('[data-test="export-error"]').count(), '导出那一格报了错').toBe(0)
  })

  /**
   * 文件里那两条行的主键：校验器只认 36 位的 UUID 形状（`packages/core/src/validation.ts` 的 `UUID_RE`），
   * 所以这里不能拿 `unique()` 那种带随机字母的串当 id —— 那会被判成"id 必须是 UUID"，
   * 用例红的就变成自己的前置而不是导入这件事。
   */
  const uuidish = (): string =>
    Array.from({ length: 36 }, (_, i) =>
      (i === 8 || i === 13 || i === 18 || i === 23 ? '-' : Math.floor(Math.random() * 16).toString(16))).join('')

  const listOf = (id: string, name: string, at: number): Record<string, unknown> => ({
    id, user_id: 'somebody-else', rev: 7, client_updated_at: at, updated_at: at, deleted_at: null,
    name, color: '#2563eb', icon: 'list', sort_order: 1, archived_at: null,
  })
  const taskOf = (id: string, listId: string, title: string, at: number): Record<string, unknown> => ({
    id, user_id: 'somebody-else', rev: 7, client_updated_at: at, updated_at: at, deleted_at: null,
    list_id: listId, parent_id: null, title, note: '', due_at: null, all_day: true,
    priority: 0, done_at: null, sort_order: 1, repeat_rule: null, repeat_from: null,
  })
  const fileOf = (data: Record<string, unknown[]>): Buffer =>
    Buffer.from(JSON.stringify({ app: 'tupor', export_version: 1, user_id: 'somebody-else', data }), 'utf8')

  test('导入：选一份真文件 → 预告 → 确认，那两条在服务器上也在了', async ({ page }) => {
    await login(page)
    const listName = unique('导入回来的清单')
    const title = unique('导入回来的任务')
    const at = Date.now()
    const listId = uuidish()
    const file = fileOf({ lists: [listOf(listId, listName, at)], tasks: [taskOf(uuidish(), listId, title, at)], tags: [], task_tags: [] })

    await gotoView(page, '/settings', '设置')
    await page.locator('[data-field="import-file"]').setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: file })

    // 预告那两句话：写几行、以及"挂在别人名下的行会被改挂"。确认之前库里一条都没多（那条判据在单元用例里断脏队列）。
    const preview = page.locator('[data-test="import-preview"]')
    await expect(preview).toContainText('写 2 行')
    await expect(preview).toContainText('改挂到你当前的账号')

    await page.getByRole('button', { name: '确认导入' }).click()
    await expect(page.locator('[data-test="import-note"]')).toContainText('已导入 2 行')

    // 服务器才是唯一真相源：这两行要真的被推上去（`rev` 归 0 之后由服务器重新分配）。
    await waitServerRows(page, (rows) => rows.some((x) => x.title === title && x.deleted_at === null), '导入回来的那条任务')

    // 侧栏于是多了一条真清单，点进去看得见那条任务 —— 导入不是只在库里长了一行。
    await gotoView(page, '/today', '今日')
    await page.getByRole('button', { name: listName }).click()
    await expect(page.getByRole('heading', { name: listName })).toBeVisible()
    await expect(taskRow(page, title)).toBeVisible()
  })

  test('导入认那份 JSON，不认给人读的那两份；报错之后换对的文件能接着走', async ({ page }) => {
    await login(page)
    await gotoView(page, '/settings', '设置')
    const box = page.locator('[data-field="import-file"]')

    await box.setInputFiles({ name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# Tupor 数据导出\n', 'utf8') })
    await expect(page.locator('[data-test="import-error"]')).toContainText('JSON')
    await expect(page.locator('[data-test="import-preview"]')).toHaveCount(0)

    // 换一份合法的 JSON：上一句错误该被清掉，预告该出来（同一格复用，状态不许粘着不走）。
    const at = Date.now()
    const listId = uuidish()
    const file = fileOf({ lists: [listOf(listId, unique('能读的清单'), at)], tasks: [], tags: [], task_tags: [] })
    await box.setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: file })
    await expect(page.locator('[data-test="import-preview"]')).toContainText('写 1 行')
    await expect(page.locator('[data-test="import-error"]')).toHaveCount(0)
  })
})

test.describe('P4 第五批：本机专注计时（番茄钟）', () => {
  /** `mm:ss` → 毫秒。读数形状不对就大声失败，不把 NaN 交给下面去比大小。 */
  const mmss = (text: string | null): number => {
    const hit = /^(\d{2}):(\d{2})$/.exec((text ?? '').trim())
    if (hit === null) throw new Error(`倒计时读数不是 mm:ss：${String(text)}`)
    return Number(hit[1]) * 60_000 + Number(hit[2]) * 1_000
  }

  test('真浏览器里跑一轮：读数在往下走，刷新之后不是从头开始', async ({ page }) => {
    await login(page)
    const title = unique('专注与它无关')
    await addTask(page, title)

    await gotoView(page, '/focus', '专注')
    const clock = page.locator('[data-test="focus-clock"]')
    const say = page.locator('[data-test="phase-say"]')
    const today = page.locator('[data-test="focus-today"]')
    await expect(clock).toHaveText('25:00')
    await expect(say).toHaveText('专注还没开始')

    await page.getByRole('button', { name: /开始专注/ }).click()
    await expect(say).toHaveText('专注中')
    // 真的在走：走针一秒一次，读数必然离开 25:00。判据是"离开"而不是"少了几秒"——
    // 后者会把 CI 的抖动算成失败，而"离开 25:00"这件事除了定时器在跑没有第二种成因。
    await expect(clock).not.toHaveText('25:00')
    const before = mmss(await clock.textContent())

    // 这一跳是 §14.2 的正面判据：进度住在"这一轮什么时候结束"里，不在内存计数器里。
    // 每秒 -1 的那一种写法在这里会露形：重载把计数器清零，读数回到 25:00。
    await page.reload()
    await expect(clock).toBeVisible()
    const after = mmss(await clock.textContent())
    expect(after, '刷新之后读数回到 25:00 或归零 = 那一轮被重开或判成了跑完').toBeLessThanOrEqual(before)
    expect(after, '刷新也不许把这一轮判成结束').toBeGreaterThan(23 * 60_000)

    await page.getByRole('button', { name: '停止这一轮' }).click()
    await expect(today).toContainText('今天 0 轮')
    await expect(say).toHaveText('专注还没开始')

    // 那份本机记录：钥匙按身份分、值里没有凭据形状、也没有刚才那条任务的内容。
    const store = await page.evaluate(() => Object.entries(localStorage))
    const asMap = new Map(store)
    const remembered = JSON.parse(String(asMap.get('tupor:last-user'))) as { id: string }
    const key = `tupor:focus-history:${remembered.id}`
    expect(store.filter(([k]) => k.startsWith('tupor:focus-history')).map(([k]) => k),
      `专注那把钥匙的形状：${store.map(([k]) => k).join(', ')}`).toEqual([key])
    const doc = String(asMap.get(key))
    expect(JSON.parse(doc), '停止之后 running 归 null、history 空').toEqual({ running: null, history: [], settings: { focus: 25, break: 5, longBreak: 15 } })
    expect(doc, '专注那份记录里漏出了任务内容').not.toContain(title)
    expect(doc, '专注那份记录里出现了凭据形状').not.toMatch(/token|tupor_at|tupor_rt|jwt/i)
  })

  test('登出之后那把钥匙跟着本地一起没（真浏览器版，另一台设备看不见）', async ({ page }) => {
    await login(page)
    await gotoView(page, '/focus', '专注')
    await page.getByRole('button', { name: /开始专注/ }).click()
    await expect(page.locator('[data-test="phase-say"]')).toHaveText('专注中')
    expect(await page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith('tupor:focus-history'))),
      '前置：这一位已经写了一份本机记录').toBe(true)

    await page.getByRole('button', { name: '退出' }).click()
    await expect(page.getByRole('heading', { name: 'Tupor' })).toBeVisible()
    expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tupor:focus-history'))),
      '登出之后那把钥匙必须不在了：B 在这台浏览器上登录，不该看见 A 跑过几轮').toEqual([])
  })
})
/**
 * 离线逐屏跳转的名单 —— 与 `src/router.ts` 里那批 `() => import('./views/XView.vue')` 一一对应。
 * 为什么要有这一串（2026-10-05 审查复现出来的 Critical）：原先这一格只跳 `/search` 一屏，而把
 * `dist/precache.json` 里没被访问过的那几枚（CalendarView / StatsView 各 js+css）删掉，整条 e2e 仍然
 * 33 全绿 —— 修好了 /search，别的路由照样没人守。观测面从 1/10 补到全部，缺一块就红在缺的那一屏。
 * `/login` 与 `/auth/callback` 不在名单里：用例的登录那一步已经把 LoginView 那块取过一遍了。
 */
const OFFLINE_SCREENS: Array<[string, string]> = [
  ['/today', '今日'], ['/inbox', '收集箱'], ['/tags', '标签'], ['/calendar', '日历'],
  ['/stats', '统计'], ['/focus', '专注'], ['/trash', '回收站'], ['/settings', '设置'],
]
test.describe('PWA 离线外壳：§9.3 里这两格不需要真机', () => {
  /**
   * §9.3 那九条里有两条其实当场可验：**切 Offline 之后刷新真的进今日视图**、以及
   * `skipWaiting()` + `clients.claim()` 的**实际接管时序**。此前它们只被间接覆盖：
   * 「外壳桶里有 index.html」证的是缓存里有 ≠ 刷新时真从它那里出；`serviceWorker.ready`
   * resolve 证的是注册成功 ≠ 这一页被它控制。这里两件事一起直接断。
   *
   * 一条走过的弯路，写下来省得下次再踩：这一格最初是**在今日视图里**断那条任务的，
   * 而在本机 00:0x（账号时区还是 UTC 的前一天）那两小时里它必红 —— QuickAdd 给的
   * `due_at` 是**机器时区那一天的末尾**，账号时区 UTC 一说"今天"还是昨天，那条任务合理地不属于今日那一屏
   * （README §9.1-8 记的就是这两种"今天"会打架）。库是读回来了的（`indexedDB.databases()` 里那一行在），
   * 红的是判据选错了地方。所以"数据真从本机来"这一条走**搜索屏**：它的命中只看关键词，与日界无关。
   *
   * 仍然留在 §9.3 没动的，是这台机器给不出的：iOS「添加到主屏幕」实际取哪张图、各自主启动器里
   * maskable 的裁切、Chrome 的安装提示、真机弱网下 install 部分失败。
   */
  test('切 Offline 之后刷新：外壳从缓存里出、身份还在、这一页真的被 SW 控制着、数据从 IndexedDB 里出', async ({ page, context }) => {
    await login(page)
    const title = unique('离线刷新也要看得见')
    await addTask(page, title)
    await waitSynced(page)
    await waitServiceWorkerReady(page)

    await context.setOffline(true)
    await page.reload()
    // 先自证"真的离线"：这一句不成立，后面每一条都可能是在线跑的，整格就成了空话。
    expect(await page.evaluate(() => navigator.onLine), 'setOffline 没生效，这一格等于没测').toBe(false)
    await expect(page.getByRole('heading', { name: '今日' })).toBeVisible()
    // 接管时序：`clients.claim()` 要的就是"这一次导航也归 SW 管"，controller 为 null 就是没接管。
    expect(await page.evaluate(() => navigator.serviceWorker.controller !== null),
      'controller 仍是 null：外壳装了但这一页没被接管，离线刷新走的就不是它').toBe(true)

    // 数据是不是真从本机库里回来的（与日界无关的判据）。这一跳导航本身也走缓存：离线路径上
    // 换一个路由地址，验的就是 sw.js 那条"非 /api 的网络优先、失败回落外壳"。
    await page.goto(`/search?q=${encodeURIComponent(title)}`)
    await expect(taskRow(page, title)).toBeVisible()

    // 其余每一屏都在离线里跳一次。判据为什么有牙：懒加载块下不来时那次 dynamic import reject，
    // vue-router 会把这次导航整个中止，pathname 停在上一屏 —— 所以"这一屏的 h1 出来了"是具体断言，
    // 不是"页面没崩"那种恒真。
    for (const [path, heading] of OFFLINE_SCREENS) {
      await page.goto(path)
      await expect(page.getByRole('heading', { name: heading }), `离线进 ${path} 那一屏（清单里少了它的块就停在这儿）`)
        .toBeVisible()
    }
    // 带参路由那一块：给一个不存在的 id，落点是「清单不存在或已被删除」那句 EmptyState ——
    // 要的是 ListView 那枚 chunk 到没到，与有没有这条清单无关。
    await page.goto('/list/no-such-list-offline')
    await expect(page.getByText('清单不存在或已被删除'), '离线进带参路由 /list/:id 那一屏').toBeVisible()

    await context.setOffline(false)
    // 回到在线要还能同步：不然"离线可用"只是把坏消息藏起来（与主链路断网那两格同一口径）。
    await waitSynced(page)
    // 回到在线之后仍然跳得动：这一句不是重复断外壳，是断"离线那一路缓存下来的东西没有把应用钉死"。
    await page.goto(`/search?q=${encodeURIComponent(title)}`)
    await expect(page.getByRole('heading', { name: '搜索' })).toBeVisible()
    await expect(taskRow(page, title), '回到在线之后那条任务仍然在').toBeVisible()
  })
})

test.describe('快速添加的 @ 提醒语法（1f 补的那格 e2e）', () => {
  /**
   * 这一格的存在理由：1e 报告点名"e2e 对 `@` 零覆盖"，于是接线断掉（`QuickAdd.vue` 没把
   * `draft.reminders` 交给装配层）时**整条 e2e 全绿** —— 组件级用例能红是因为它手喂 draft，
   * 而真实用户走的是提交流。判据落在**服务器侧**：界面有铃铛不等于库里有提醒行。
   */
  test('打字提交 `@18:30` 之后，提醒行真的同步到了服务器', async ({ page }) => {
    await login(page)
    // 落点在收集箱而不是今日：`/today` 那个 QuickAdd 会预填 `dueAt`（**机器时区**那一天末尾），
    // 而"今天"是按**账号时区**算的 —— 两者错开时这条任务合理地不在今日那一屏（本仓 §9.3 记过同一形状）。
    // 这一格要验的是 `@` 的接线，不该被那两小时的错位牵住。
    await page.goto('/inbox')
    const title = unique('买牛奶')
    const box = page.getByLabel('添加任务')
    await expect(box, '收集箱没出来，添加框等不到').toBeVisible()
    await box.fill(`${title} @18:30`)
    await box.press('Enter')
    // 任务本体先要落服务器（沿用既有判据：轮询 pull，不许只等"已同步"那个角标）。
    await waitServerRows(page, (rows) => rows.some((r) => r.title === title), '那条 @ 任务')

    // 判据只落在**服务器侧**：断的就是"QuickAdd 有没有把那发提醒交出去"。
    // 界面上那一枚铃铛不在这里断 —— 它由 `apps/web/test/reminder-ui.test.ts` 与
    // `quickadd-reminder.test.ts` 那两格组件级用例守着，而在 e2e 里它要额外穿过
    // 会话续期（本文件跑到这里会有一串 401→重登）与 `state.now` 只在装载/外壳 tick 才动这两层噪声，
    // 那些噪声与 `@` 的接线无关，把它们算进这一格的成败就是假判据。
    const pending = async (): Promise<number> =>
      (await pullAllRows(page)).filter((x) => x.table === 'reminders' && x.row.deleted_at === null).length
    await expect
      .poll(pending, { message: '库里一条提醒都没有：预告念了 18:30，用户会以为提醒设好了', timeout: 30_000 })
      .toBe(1)
    const reminder = (await pullAllRows(page)).find((x) => x.table === 'reminders' && x.row.deleted_at === null)
    const taskId = (await pullTasks(page)).find((r) => r.title === title)?.id
    expect(taskId, 'pull 回来的任务行里找不到那条 @ 任务').toBeTruthy()
    expect(reminder?.row['task_id'], '提醒挂错了任务').toBe(taskId)
    expect(reminder?.row['channel'], '@ 只该建 local 提醒（其它通道本期不投递）').toBe('local')
  })
})

test.describe('Task 21：系统分享落到 /share-target（清单里的 share_target 只能是 GET）', () => {
  /** 浏览器读回来的清单只做一件事：把 `unknown` 收成形状，不许 `as any`。 */
  const recordOf = (v: unknown): Record<string, unknown> =>
    (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {})
  const stringOf = (v: unknown): string => (typeof v === 'string' ? v : '')

  test('浏览器读的清单说 GET → GET 打开那一屏 → 确认 → 收集箱出现那一行 → 服务器也有', async ({ page }) => {
    await login(page)

    // ① 这一格读的是**浏览器实际拿到的那份清单**（同源 GET 静态），不是盘上那个文件：
    //    `public/manifest.webmanifest` 由 vite 原样搬进 dist，两边漂了（例如没重新 build）这里会红在下面那句上。
    const manifest = recordOf(await getJson(page, '/manifest.webmanifest'))
    const shareTarget = recordOf(manifest['share_target'])
    expect(shareTarget['method'], 'method 写成 POST 时系统分享落到 app.ts 那条 JSON 404（smoke-entry 钉着的那条），界面上什么都不发生').toBe('GET')
    expect(
      stringOf(shareTarget['action']),
      'GET 的取值只能从 query 进来：action 必须自带 {title}/{text}/{url} 三个占位符',
    ).toBe('/share-target?title={title}&text={text}&url={url}')

    // ② 为什么 GET 是唯一可选的 method：同一个 action 用 POST 打，拿回来的就是那条 JSON 404（而不是这一屏的文档）。
    const post = await page.evaluate(() => fetch('/share-target?title=x&text=y&url=z', { method: 'POST' }).then((r) => r.status))
    expect(post, 'POST 那一发如果回 200，上面那句 GET 的判据就该换了').toBe(404)

    // ③ 真导航（GET）进那一屏：预告先摆出来，此时服务器与本机都还没有这一行。
    const title = unique('分享过来的那条')
    const text = '分享正文的第一行\n第二行也要带上'
    const sharedUrl = 'https://example.com/shared?x=1'
    await page.goto(`/share-target?title=${encodeURIComponent(title)}&text=${encodeURIComponent(text)}&url=${encodeURIComponent(sharedUrl)}`)
    const preview = page.locator('[data-test="share-preview"]')
    await expect(preview, 'GET 打开 /share-target 却没有预告那一块：要么路由没接，要么 query 没读进来').toBeVisible()
    await expect(page.getByLabel('标题')).toHaveValue(title)
    await expect(page.locator('[data-test="share-note"]')).toContainText('分享正文的第一行')
    await expect(page.locator('[data-test="share-note"]')).toContainText(sharedUrl)
    // 目标清单那一格断的是"念得出一个名字"，不是"它一定叫收集箱"：载体清单只看「归档 + 未删」这个身份
    // （R39-13），而整轮 e2e 共用一份 DATA_DIR —— 前面 ①③ 那格 `ListManager` 会把载体**改过名**，
    // 这里钉死 '收集箱' 就是拿数据集的大小当判据（实测红过：Received "清单改名-umrrrr"）。
    const targetName = ((await page.locator('[data-test="share-target-list"]').textContent()) ?? '').trim()
    expect(targetName.length, '目标清单那一格念不出名字：落点是一条读不出来的清单').toBeGreaterThan(0)
    const beforeConfirm = await pullTasks(page)
    expect(beforeConfirm.some((x) => x.title === title), '确认之前就写库了：预览一次就是一条任务').toBe(false)

    // ④ 用户那一下确认之后才落库，而且是同一条写路径（`addTask` → 同步引擎 → 服务器）。
    await page.getByRole('button', { name: '确认添加' }).click()
    await expect(page.locator('[data-test="share-done"]'), '确认之后那句要念出落在哪条清单，而且念的必须是预告里那一条')
      .toContainText(`已加到「${targetName}」`)

    await gotoView(page, '/inbox', '收集箱')
    await expect(taskRow(page, title), '清单里没有那一行：落库与视图之间那一跳断了').toBeVisible()

    // ⑤ 等服务器（不许只等徽章那句「已同步」，理由见 `helpers.ts` 的 `waitServerRows` 注释）。
    await waitServerRows(page, (rows) => rows.some((x) => x.title === title && x.deleted_at === null), '那条系统分享建出来的任务')

    // ⑥ 再分享同一发（同一枚标题 + 同一份正文）：去重要在界面上说出来，并且**一行都不许多建**。
    await page.goto(`/share-target?title=${encodeURIComponent(title)}&text=${encodeURIComponent(text)}&url=${encodeURIComponent(sharedUrl)}`)
    await expect(page.locator('[data-test="share-duplicate"]'), '去重没了：这一屏会把同一篇分享再建一条').toContainText('没有重复建')
    await expect(page.getByRole('button', { name: '确认添加' })).toBeDisabled()

    await gotoView(page, '/inbox', '收集箱')
    await expect(taskRow(page, title), '同一发分享在清单上是两行').toHaveCount(1)
    await waitSynced(page)
    const afterSecond = await pullTasks(page)
    expect(afterSecond.filter((x) => x.title === title), '去重只在界面上做、库里仍然多了一条').toHaveLength(1)
  })
})

/**
 * 批3 补格一（task-19-20d）—— 顶栏那颗「安装」入口在 e2e 里唯一能测到的那一格。
 *
 * 为什么只断"缺席"：`beforeinstallprompt` 由浏览器自己决定什么时候发，而 Chromium 在 e2e 这套环境里
 * 根本不发它（无安装资格、也无用户手势可问）。所以这一层能断的只有
 * **「默认状态下顶栏没有安装入口」**那一半；三态的另一半（到达→出现、点过→那两句中文）
 * 住在 `apps/web/test/shell.test.ts`，那里手动 dispatch 假事件对象。
 *
 * 两条纪律：① **不 mock 整个 window** —— 那样这一格测的是垫片而不是产品；
 * ② 这一句不是恒真断言。它的牙由变异自证钉着（批3 补格报告 M1）：把入口的 `v-if="canInstall"` 摘掉，
 * 这一格当场红。下面那两句"顶栏确实渲染出来了、既有按钮确实在"就是把"缺席"变成可证伪的那一份前提。
 */
test.describe('顶栏安装入口的默认状态（批3 补格一，e2e 只能测到的那一格）', () => {
  test('浏览器没发过 beforeinstallprompt：顶栏渲染出来了，却没有安装入口', async ({ page }) => {
    await login(page)
    const topbar = page.locator('[data-test="app-topbar"]')
    await expect(topbar, '顶栏没挂出来 —— 那"没有安装入口"就是空房子，什么都证明不了').toBeVisible()

    const names = await topbar.getByRole('button').allInnerTexts()
    expect(names.length, '顶栏一个可访问的按钮都没量到：这一屏没渲染出来，缺席那句就成了空话').toBeGreaterThan(0)
    expect(names.filter((t) => /安装|装到桌面/.test(t)), `顶栏出现了安装入口（这一屏的按钮是 ${JSON.stringify(names)}）`).toEqual([])
    await expect(topbar.locator('[data-test="topbar-install"]'), 'canInstall 为假时那颗入口整颗都不该在 DOM 里（不是渲染出来再 disabled）').toHaveCount(0)
    await expect(topbar.locator('[data-test="topbar-install-message"]'), '没发生过的事不配占顶栏一行').toHaveCount(0)
  })
})
