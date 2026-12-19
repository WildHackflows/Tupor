import { expect, test, type FullProject, type Locator, type Page } from '@playwright/test'
import { addTask, appUrl, carrierListId, gotoView, login, openTask, unique, waitServerRows, watch, type PageLog } from './helpers.js'

/**
 * Task 17 + Task 18（P3 批3 头两格）—— 移动 project 与安全区域。
 * Task 19 + Task 20（同一批的后两格）—— 抽屉的无障碍四件、触摸目标按类实测，
 * 外加 §廿一 收进来的两条批3 遗留（抽屉下缘吃 `--safe-bottom`、抽屉顶边与顶栏下缘对齐）。
 *
 * 这一条腿是 R-P3-V-1 处方落下来的**观测面**：`playwright.config.ts` 现在有两格 project，
 * 各自的 `testMatch` 让两条文件集合不相交（chromium → `app.spec.ts` 那 34 条，一行没动；
 * mobile → 本文件）。所以本文件里每一格天生就是 390×844 + 深色 + coarse 的形状。
 *
 * 三条纪律沿用 `app.spec.ts` 的形状：
 * ① 选择器可访问性优先。这里读 `data-test` 的两句（`app-topbar` / `app-shell`）断的**就是那个挂载点本身**
 *   —— R-P3-V-2 的前置：全仓原本没挂这两枚，漏挂必须当场点名，而不是留一句 `Timeout 30000ms exceeded` 让读者猜。
 * ② 每条用例装取证通道，afterEach 断"页面没有未捕获异常"。
 * ③ 判据一律 computed 级：`getComputedStyle` 的 padding、`getBoundingClientRect` 的 top，
 *   不是"文件里出现过 env()"。无刘海的机器上 `env(safe-area-inset-*)` 算出 0px，所以先注入**非零**变量
 *   断元素真的吃到，再用全 0 的那一格反证"既有值没丢"（`max(既有值, var(--safe-*))` 的两半两头都要有牙）。
 */

const collectors = new WeakMap<Page, PageLog>()

test.beforeEach(async ({ page }) => {
  collectors.set(page, watch(page))
})

test.afterEach(async ({ page }, testInfo) => {
  const log = collectors.get(page)
  if (log === undefined) throw new Error('afterEach 拿不到取证记录 —— beforeEach 没跑，这条用例等于没验')
  if (testInfo.status !== testInfo.expectedStatus) {
    const dump = [
      `URL: ${page.url()}`,
      `project: ${testInfo.project.name}`,
      `console(${String(log.console.length)}): ${log.console.slice(-6).join(' | ')}`,
      `pageerror(${String(log.errors.length)}): ${log.errors.join(' | ')}`,
      `requestfailed(${String(log.failed.length)}): ${log.failed.slice(-4).join(' | ')}`,
    ].join('\n')
    console.log(`\n---- 取证转储 · ${testInfo.title} ----\n${dump}\n----`)
  }
  expect(log.errors, `页面未捕获异常：${log.errors.join(' | ')}`).toEqual([])
})

/**
 * 注入的四枚非零安全区（每一枚都不同 —— 这样"把 --safe-bottom 接到 padding-top"这种接错
  当场红在具名那一句，而不是两边都是 23px 时谁都过得去）。
 */
const SAFE = { top: 23, bottom: 21, left: 19, right: 17 } as const

/**
 * 把四枚安全区写成 CSS 变量：`tokens.css` 里那四枚默认取 `env(...)`，这里覆盖成已知值。
 *
 * 为什么不是计划正文那句 `page.addStyleTag({...})`：生产 CSP 是 `apps/server/src/middleware/security.ts:8`
 * 的 `style-src 'self'`（没有 `unsafe-inline`，也不在本任务的禁改面之外），实测 `addStyleTag` 当场被
 * Chromium 拒掉 —— `Applying inline style violates the following Content Security Policy directive 'style-src 'self''`。
 * 换成 CSSOM：`documentElement.style.setProperty` 走的是 style 属性对象，不是标记里的内联 `<style>`，
 * CSP 管不着它（`Runtime.evaluate` 也不受 script-src 约束），而且**行内声明的优先级本来就高于样式表规则**，
 * 所以这一句确实把 `:root` 上的四枚换掉了 —— 判据仍是 computed 级，没有为了跑通而放松任何一格。
 */
async function injectSafe(page: Page, v: { top: number; bottom: number; left: number; right: number }): Promise<void> {
  await page.evaluate((vals) => {
    const root = document.documentElement
    root.style.setProperty('--safe-top', `${String(vals.top)}px`)
    root.style.setProperty('--safe-bottom', `${String(vals.bottom)}px`)
    root.style.setProperty('--safe-left', `${String(vals.left)}px`)
    root.style.setProperty('--safe-right', `${String(vals.right)}px`)
  }, v)
}

/** 读一枚 CSS 自定义属性的像素值（反证格用它取"既有值"，免得把 8/16 抄成两个地方）。 */
async function tokenPx(page: Page, name: string): Promise<number> {
  return page.evaluate((n) => Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue(n)), name)
}

/** 某个元素某一边的 computed padding（像素）。先用 `toBeAttached` 把"没挂上"变成具名红。 */
type PaddingProp = 'paddingTop' | 'paddingRight' | 'paddingBottom' | 'paddingLeft'

async function paddingOf(page: Page, selector: string, side: PaddingProp): Promise<number> {
  await expect(page.locator(selector), `选择器在 DOM 里找不到，${side} 这一边的安全区也就无从可断：${selector}`).toBeAttached()
  return page.evaluate(({ s, p }) => {
    const el = document.querySelector(s)
    if (el === null) throw new Error(`选择器没挂到任何元素：${s}`)
    return Number.parseFloat(getComputedStyle(el)[p])
  }, { s: selector, p: side })
}

/** 元素顶边在视口里的位置（抽屉那一格断的是它的起点，不是 padding）。 */
async function rectTop(page: Page, selector: string): Promise<number> {
  await expect(page.locator(selector), `元素没出现，谈不到它的顶边：${selector}`).toBeAttached()
  return page.evaluate((s) => {
    const el = document.querySelector(s)
    if (el === null) throw new Error(`选择器没挂到任何元素：${s}`)
    return el.getBoundingClientRect().top
  }, selector)
}

/** 元素下缘在视口里的位置（抽屉顶边与顶栏下缘必须对得上，那一格用的是这一句）。 */
async function rectBottom(page: Page, selector: string): Promise<number> {
  await expect(page.locator(selector), `元素没出现，谈不到它的下缘：${selector}`).toBeAttached()
  return page.evaluate((s) => {
    const el = document.querySelector(s)
    if (el === null) throw new Error(`选择器没挂到任何元素：${s}`)
    return el.getBoundingClientRect().bottom
  }, selector)
}

/** 焦点现在落在哪一格上（无障碍那一族断的就是这一格，不是"没报错"）。 */
async function focusSnapshot(page: Page): Promise<{ dataTest: string | null; insideDrawer: boolean; text: string }> {
  return page.evaluate(() => {
    const el = document.activeElement
    if (el === null || el === document.body) return { dataTest: null, insideDrawer: false, text: 'body' }
    return {
      dataTest: el instanceof HTMLElement ? el.getAttribute('data-test') : null,
      insideDrawer: el.closest('.drawer') !== null,
      text: (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 20),
    }
  })
}

/**
 * 复刻 Playwright 的收集口径（`node_modules/playwright/lib/runner/index.js` 的
 * `collectFilesForProject` → `createFileMatcher`）：regex 打的是**绝对路径**，Windows 下还会再拿
 * posix 形式打一遍。这里统一拿 posix 绝对路径去打，`g` 标志先摘掉（带状态的 regex 会让同一格两次结果不同）。
 *
 * 两格实测到的形状（M1 变异摘掉 mobile 的 testMatch 时抓的）：
 * - project 自己声明的 RegExp 会被序列化再解析回来（`parseRegexPatterns`），到 worker 手里仍是 RegExp；
 * - **没声明的 project 拿到的是 Playwright 默认那条 glob 字符串**（`Array.isArray(raw)` 与
 *   `raw.length === 0` 两种"缺席"形状都按"收全部"回答 —— 默认口径收的就是整个 testDir）。
 * 带通配符的 glob 一律按"收全部"处理：宁可假红（响、可解释），不肯假绿（静默相交）。
 * 要用窄口径就写 RegExp —— 本仓那两格都是 RegExp。
 *
 * 为什么不在用例里直接跑 `npx playwright test --list` 读 JSON：`eslint.config.js` 门 ④ 对
 * `apps/web/**\/*.ts` 禁一切 node 内置模块（`noInlineConfig` 开着，也没有 `eslint-disable` 这条逃生口），
 * 起子进程这件事在本层根本做不了 —— 这正是 `apps/server/test/helpers/e2e-stack.ts:100-101` 记着的那条约束。
 * 所以文件集合用 globalSetup 已经现取好的 `E2E_DISCOVERY`（真 `readdirSync` 的结果）× config 里
 * **解析后**的 `testInfo.config.projects[].testMatch`，两边都不是我手抄的字面量。
 */
const isBroadGlob = (s: string): boolean => /[*?@[\]{}!+()]/.test(s)

function claims(project: FullProject, posixAbsPath: string): boolean {
  const raw: unknown = project.testMatch
  const patterns: Array<string | RegExp> = Array.isArray(raw)
    ? raw as Array<string | RegExp>
    : (raw instanceof RegExp || typeof raw === 'string' ? [raw] : [])
  if (patterns.length === 0) return true
  return patterns.some((m) => {
    if (m instanceof RegExp) return new RegExp(m.source, m.flags.replace(/g/, '')).test(posixAbsPath)
    return isBroadGlob(m) || posixAbsPath.endsWith(m)
  })
}

/** testDir + 发现到的相对文件名 → posix 绝对路径（和 Playwright 打的那串同形）。 */
const absOf = (project: FullProject, relativeFile: string): string =>
  `${String(project.testDir ?? '').replace(/[\\/]/g, '/')}/${relativeFile.replace(/[\\/]/g, '/')}`

test.describe('移动 project 的形状（R-P3-V-1）', () => {
  test('移动 project 真的在窄视口 + 深色 + coarse 下跑', async ({ page }) => {
    await login(page)
    const got = await page.evaluate(() => ({
      w: window.innerWidth,
      h: window.innerHeight,
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
      coarse: matchMedia('(pointer: coarse)').matches,
    }))
    expect(got.w, `视口不是 390，project 没吃到 viewport：${JSON.stringify(got)}`).toBe(390)
    expect(got.dark, 'colorScheme 没生效：那"深色只在移动断点跟随系统"这一格测的还是浅色环境').toBe(true)
    expect(got.coarse, 'isMobile 没生效：触摸目标那一族断言测的是鼠标环境').toBe(true)
  })

  /**
   * 深色主题**真的生效**（2026-12-16 补的真判据）。
   *
   * 上面那一条断的是 `matchMedia('(prefers-color-scheme: dark)')` —— 那只证明**浏览器**在深色模式，
   * 不证明**页面**用了深色。而这一屏此前恰恰是坏的：CSS 写 `:root[data-theme="auto"]`，
   * 属性却只挂在 `#app-shell` 这个 `<div>` 上，`:root` 是 `<html>` —— 那一整块从未命中，
   * 手机系统深色下打开仍是暖纸浅色，而三层测试（两条断组件属性、一条断 matchMedia）全绿。
   *
   * 所以判据必须是**计算出来的颜色**：深色底 `#141210`（`theme.css` 那一档的 `--bg`）
   * 与浅色底 `#f5f2ec` 是两串不同的值，取 `getComputedStyle(document.body).backgroundColor` 一比就知道。
   */
  test('深色主题真的生效：body 的计算背景色是深色那一档，不是浅色', async ({ page }) => {
    await login(page)
    const got = await page.evaluate(() => ({
      attr: document.documentElement.getAttribute('data-theme'),
      bodyBg: getComputedStyle(document.body).backgroundColor,
      bgVar: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
    }))
    expect(got.attr, '`<html>` 上没有 data-theme：`:root[data-theme="auto"]` 那两条规则永远不命中').toBe('auto')
    // `#141210` = rgb(20, 18, 16)；浅色那一档 `#f5f2ec` = rgb(245, 242, 236)。两者差得很远，不会误判。
    expect(got.bgVar, `--bg 还是浅色那一档（读到 ${got.bgVar}）：深色 media query 没命中`).toBe('#141210')
    expect(got.bodyBg, `body 背景还是浅的（读到 ${got.bodyBg}）：用户看到的仍是暖纸色`).toBe('rgb(20, 18, 16)')
  })

  test('两条 project 的文件集合不相交，mobile 那一侧只含 mobile.spec.ts', async ({}, testInfo) => {
    const raw = process.env.E2E_DISCOVERY
    if (raw === undefined) throw new Error('E2E_DISCOVERY 没被写出来：globalSetup 的发现护栏没跑，这一格等于没断')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const specFiles = Array.isArray(parsed['specFiles']) ? (parsed['specFiles'] as string[]).map((f) => String(f)) : []
    expect(specFiles.length, 'E2E_DISCOVERY 里一个 .spec.ts 都没发现，这一格没有可谈的文件集合').toBeGreaterThan(0)

    const projects = testInfo.config.projects
    expect([...projects].map((p) => p.name).sort(), `project 名单不是 chromium + mobile 两条：${projects.map((p) => p.name).join('/')}`).toEqual(['chromium', 'mobile'])

    const claimed = new Map(projects.map((p) => [p.name, specFiles.filter((f) => claims(p, absOf(p, f))).sort()]))
    const chromiumFiles = claimed.get('chromium') ?? []
    const mobileFiles = claimed.get('mobile') ?? []

    // 处方本身：两条各写自己的 testMatch。谁漏写，谁就退回默认口径把整个 testDir 全收 ——
    // 那当场就是下面两句之一的红（`mobile.spec.ts` 被 chromium 收，或 app.spec.ts 被 mobile 收，
    // 后者就是裁决点名的"34 条在 390 下再跑一遍"，35 条、并且 desktop 那批成片红）。
    expect(mobileFiles, `mobile 那一侧应当只含 mobile.spec.ts，实际收到 ${JSON.stringify(mobileFiles)}`).toEqual(['mobile.spec.ts'])
    expect(chromiumFiles, `chromium 那一侧应当只含 app.spec.ts，实际收到 ${JSON.stringify(chromiumFiles)}`).toEqual(['app.spec.ts'])

    const shared = chromiumFiles.filter((f) => mobileFiles.includes(f))
    expect(shared, `两条 project 的文件集合相交（同一条用例要跑两遍）：${shared.join(', ')}`).toEqual([])

    // 反向那一格：谁都不收 = "看着启了其实没跑"，那条 spec 会静默从整个 test:e2e 里消失。
    const orphans = specFiles.filter((f) => !projects.some((p) => claims(p, absOf(p, f))))
    expect(orphans, `这些 spec 文件不在任何 project 的集合里（等于没跑）：${orphans.join(', ')}`).toEqual([])

    // 运行时再自证一次：本文件确实只被 mobile 认领，而且此刻就跑在 mobile 里。
    const mine = testInfo.file.replace(/[\\/]/g, '/')
    const claimers = projects.filter((p) => claims(p, mine)).map((p) => p.name)
    expect(claimers, `mobile.spec.ts 被 ${claimers.join('/')} 认领，只该被 mobile 认领`).toEqual(['mobile'])
    expect(testInfo.project.name, '本文件跑在了别的 project 里，窄视口那一族断言全部不成立').toBe('mobile')
  })
})

test.describe('安全区域（R-P3-V-2）', () => {
  test('非零安全区真的进了外壳/顶栏/主区/编辑器的内边距', async ({ page }) => {
    await login(page)
    const title = unique('安全区探针')
    await addTask(page, title)
    await injectSafe(page, SAFE)

    // 顶栏 padding-top：吃 --safe-top（既有 8px 被 23px 顶掉，所以 computed 恰等于注入值）
    const topbarTop = await paddingOf(page, '[data-test="app-topbar"]', 'paddingTop')
    expect(topbarTop, '顶栏没吃到 --safe-top（AppTopbar 的 padding-top 不是 max(--sp-2, --safe-top)）').toBe(SAFE.top)
    // 外壳 padding-bottom：吃 --safe-bottom
    const shellBottom = await paddingOf(page, '[data-test="app-shell"]', 'paddingBottom')
    expect(shellBottom, '外壳没吃到 --safe-bottom（手势条那一圈压住了最后一行）').toBe(SAFE.bottom)
    // 主区 padding-left：吃 --safe-left
    const contentLeft = await paddingOf(page, 'main.content', 'paddingLeft')
    expect(contentLeft, '主区没吃到 --safe-left').toBe(SAFE.left)
    // 任务抽屉（`position: fixed; inset: 0 0 0 auto`）三条边各吃一枚，既有 16px 不许丢
    await openTask(page, title)
    const editor = '[role="dialog"][aria-label="编辑任务"]'
    const eTop = await paddingOf(page, editor, 'paddingTop')
    const eBottom = await paddingOf(page, editor, 'paddingBottom')
    const eRight = await paddingOf(page, editor, 'paddingRight')
    expect(eTop, '任务抽屉没吃到 --safe-top').toBe(SAFE.top)
    expect(eBottom, '任务抽屉没吃到 --safe-bottom').toBe(SAFE.bottom)
    expect(eRight, '任务抽屉没吃到 --safe-right（右侧那一条边贴到了挖孔底下）').toBe(SAFE.right)

    await page.getByRole('button', { name: '关闭' }).click()
  })

  test('抽屉顶边贴住顶栏下缘（不再是写死的那 48px），并且跟着 --safe-top 一起走', async ({ page }) => {
    await login(page)
    const sp2 = await tokenPx(page, '--sp-2')
    await page.getByRole('button', { name: '打开菜单' }).click()
    // `.drawer` 与 `.desktop` 是 AppShell 自己的结构类；两栏同时挂在 DOM 里且 aria-label 相同，
    // 用 role 取会撞 strict mode，所以这里按仓库既有口径读结构类（见 helpers.ts 的 `.task`/`.line`）。
    //
    // 这一格钉的东西换过了，理由是 §廿一 收的那条批3 遗留：原先写死的是 `calc(48px + var(--safe-top))`，
    // 而顶栏的真实高度由它自己的内容决定（这一档实测 53 上下），那个 48 与它差着约 6px ——
    // 抽屉第一行清单项被顶栏压住那一截，而顶栏自己是好的，所以"等于 48"恰恰是病而不是判据。
    // 现在抽屉与遮罩都贴在 `.body` 的顶边上，而 `.body` 在 `#app-shell` 那根 flex 列里就接着顶栏下缘，
    // 两者**结构上**不可能再漂；判据跟着换成实测的那一条：抽屉顶边 === 顶栏下缘。
    const topNoSafe = await rectTop(page, '.drawer')
    const barNoSafe = await rectBottom(page, '[data-test="app-topbar"]')
    expect(Math.abs(topNoSafe - barNoSafe), `抽屉顶边没贴住顶栏下缘：${String(topNoSafe)} vs ${String(barNoSafe)} —— 差多少就是第一行被压住多少`).toBeLessThan(0.5)

    // 安全区那一半的牙齿留着（R-P3-V-2 不许丢）：注入非零 `--safe-top` 之后抽屉顶边往下走的距离
    // 必须正好等于顶栏多出来的那一截（`max(--sp-2, --safe-top)` 从 8 变 23 → +15），
    // 而不是抽屉自己再算一份 48 + safe。摘掉顶栏那句 max() → 这两句一起红。
    await injectSafe(page, { ...SAFE, bottom: 0, left: 0, right: 0 })
    const topSafe = await rectTop(page, '.drawer')
    const barSafe = await rectBottom(page, '[data-test="app-topbar"]')
    expect(Math.abs(topSafe - barSafe), `注入 --safe-top=${String(SAFE.top)} 之后两者又不重合了：${String(topSafe)} vs ${String(barSafe)}`).toBeLessThan(0.5)
    expect(Math.abs((topSafe - topNoSafe) - (SAFE.top - sp2)), `抽屉顶边跟着 --safe-top 走的量不是 ${String(SAFE.top)} - ${String(sp2)}：实际走了 ${String(topSafe - topNoSafe)}`).toBeLessThan(0.5)

    await page.keyboard.press('Escape')
  })

  test('没有安全区时每一处都还是原来那个值（既有值不许丢）', async ({ page }) => {
    await login(page)
    const title = unique('安全区反证')
    await addTask(page, title)

    const sp2 = await tokenPx(page, '--sp-2')
    const sp3 = await tokenPx(page, '--sp-3')
    expect(sp2, '读不到 --sp-2，反证格就没有基准了').toBeGreaterThan(0)
    expect(sp3, '读不到 --sp-3，反证格就没有基准了').toBeGreaterThan(0)

    // **注入之前**先读一次：这一组钉的是 `tokens.css` 里那四枚 `--safe-*: env(safe-area-inset-*, 0px)` 本身。
    // 少写一枚（或名字打错）时 `max(var(--sp-2), var(--safe-top))` 里那个 var 取不到值 → 整条声明在计算值时失效
    // → padding-top 退回初值 0，于是这一句当场红（而不是"看着还是 8px"）。headless 环境里 env() 算出 0px，
    // 既有值原样留着 —— 这是 Web 端能给出的那一半证据；apk 那一侧 env() 吃不吃得到取决于 Android 侧
    // edge-to-edge 有没有开，本机没有设备、没量过，所以这一格不许被写成"apk 安全区已验"。
    expect(await paddingOf(page, '[data-test="app-topbar"]', 'paddingTop'), '未注入时顶栏内边距不是既有值：--safe-top 那枚 env() 声明没落地，或在计算值时把整条 padding 打掉了').toBe(sp2)
    expect(await paddingOf(page, '[data-test="app-shell"]', 'paddingBottom'), '未注入时外壳下内边距不是 0：--safe-bottom 那枚声明有问题').toBe(0)
    expect(await paddingOf(page, 'main.content', 'paddingLeft'), '未注入时主区左内边距不是既有值：--safe-left 那枚声明没落地').toBe(sp3)

    // 全 0：把 `max(既有值, var(--safe-*))` 逼回左半边。这一格红 = 有人把 max() 写成了裸 var，
    // 现场是"没有刘海的机器上顶栏反而比改动前更窄"。
    await injectSafe(page, { top: 0, bottom: 0, left: 0, right: 0 })

    const topbarTop = await paddingOf(page, '[data-test="app-topbar"]', 'paddingTop')
    expect(topbarTop, `顶栏 padding-top 丢了既有值 ${String(sp2)}px（max 被写成了裸 var？）`).toBe(sp2)
    expect(await paddingOf(page, '[data-test="app-topbar"]', 'paddingBottom'), '顶栏下缘的内边距被安全区改动了').toBe(sp2)
    expect(await paddingOf(page, '[data-test="app-shell"]', 'paddingBottom'), '外壳在无安全区时不该凭空多出下内边距').toBe(0)
    expect(await paddingOf(page, 'main.content', 'paddingLeft'), `主区 padding-left 丢了既有值 ${String(sp3)}px`).toBe(sp3)

    // 顺序是有意为之：任务抽屉（z-index 10、`inset: 0 0 0 auto`、宽 min(420px,100%)）在 390 这一档
    // 铺满整屏，它开着的时候汉堡按钮点不到；侧边抽屉（z-index 5）同理会压住任务行 ——
    // 所以先量编辑器（开→量→关），再开侧抽屉量顶边。
    await openTask(page, title)
    const editor = '[role="dialog"][aria-label="编辑任务"]'
    expect(await paddingOf(page, editor, 'paddingTop'), `任务抽屉 padding-top 丢了既有值 ${String(sp3)}px`).toBe(sp3)
    expect(await paddingOf(page, editor, 'paddingBottom'), `任务抽屉 padding-bottom 丢了既有值 ${String(sp3)}px`).toBe(sp3)
    expect(await paddingOf(page, editor, 'paddingRight'), `任务抽屉 padding-right 丢了既有值 ${String(sp3)}px`).toBe(sp3)
    await page.getByRole('button', { name: '关闭' }).click()

    await page.getByRole('button', { name: '打开菜单' }).click()
    // 原来这一句钉的是写死的 48；现在钉的是实测的那一条 —— 没有安全区时抽屉顶边仍然正好接在顶栏下缘
    // （48 那个数一旦与顶栏真实高度漂开，这一句就喊，而它喊的正是"第一行被压住"）。
    const drawerTop = await rectTop(page, '.drawer')
    const barBottom = await rectBottom(page, '[data-test="app-topbar"]')
    expect(Math.abs(drawerTop - barBottom), `无安全区时抽屉顶边不再是顶栏下缘：${String(drawerTop)} vs ${String(barBottom)}`).toBeLessThan(0.5)
    expect(drawerTop, '无安全区时抽屉顶边应当仍是"既有那一条顶栏高度"，也就是 max(--sp-2, 0) + 内容 + --sp-2 + 1px 的那一条，不该被安全区公式凭空抬高').toBeGreaterThan(sp2)
  })
})

/**
 * Task 19（R-P3-V-3）—— 抽屉的无障碍四件在真浏览器里的那两格。
 *
 * 单元层（`apps/web/test/shell.test.ts`）钉的是四件本身；这一层要的是**真 hit-test**：遮罩真的盖在内容之上、
 * 真按键真的关得掉、关掉之后 `document.activeElement` 真的回到汉堡那一只。
 * 判据按裁决写成"点遮罩"那一条，不是"随便点哪儿都会关"。
 */
const menuButton = (page: Page): Locator => page.getByRole('button', { name: '打开菜单' })

test.describe('抽屉的无障碍四件（Task 19 / R-P3-V-3）', () => {
  test('390 档点遮罩关掉抽屉：抽屉消失、aria-expanded 翻回 false、焦点回到 burger', async ({ page }) => {
    await login(page)
    await expect(menuButton(page), '汉堡把手上的 aria-expanded 是读屏软件唯一的展开态读数').toHaveAttribute('aria-expanded', 'false')

    await menuButton(page).click()
    const drawer = page.locator('.drawer')
    await expect(drawer, '抽屉没开起来').toBeVisible()
    await expect(menuButton(page)).toHaveAttribute('aria-expanded', 'true')

    const sheet = page.locator('[data-test="drawer-backdrop"]')
    await expect(sheet, '遮罩没挂出来 —— R-P3-V-3② 要的是仓库既有那对形状（`data-test="…-backdrop"` + `document` 上的 Escape），不是第三种口径').toBeVisible()
    await expect(sheet).toHaveAttribute('aria-hidden', 'true')

    // 点这一格的左上那一条（不是元素正中）：正中在 232px 宽的抽屉面板底下，命中的是抽屉而不是遮罩 ——
    // 而 Playwright 的 hit-test 会把"被自己该盖住的东西挡住"当场喊出来，这正是"遮罩真的盖在内容之上"的证据。
    await sheet.click({ position: { x: 8, y: 200 } })
    await expect(drawer, '点遮罩没关掉抽屉').toHaveCount(0)
    await expect(sheet, '抽屉关了，遮罩却还盖在屏幕上').toHaveCount(0)
    await expect(menuButton(page), '遮罩那条关闭路径没翻 aria-expanded').toHaveAttribute('aria-expanded', 'false')
    const back = await focusSnapshot(page)
    expect(back.dataTest, `关掉抽屉后焦点没回到 burger（现在在「${back.text}」）`).toBe('menu')

    // 这一条只关遮罩，不该把用户送走：仍然停在今日那一屏。
    await expect(page.getByRole('heading', { name: '今日' })).toBeVisible()
  })

  test('390 档按 ESC 关掉抽屉：焦点回到 burger，抽屉关着时再按 ESC 是空操作', async ({ page }) => {
    await login(page)
    await menuButton(page).click()
    await expect(page.locator('.drawer')).toBeVisible()

    const inside = await focusSnapshot(page)
    expect(inside.insideDrawer, `抽屉打开后焦点没进抽屉（现在在「${inside.text}」）`).toBe(true)

    await page.keyboard.press('Escape')
    await expect(page.locator('.drawer'), 'ESC 关不掉抽屉').toHaveCount(0)
    const back = await focusSnapshot(page)
    expect(back.dataTest, `ESC 关掉之后焦点没回到 burger（现在在「${back.text}」）`).toBe('menu')

    // 关着的时候那只监听必须已经摘掉：再按一次 ESC 不许动任何东西（单元层用注册计数钉同一件事）。
    await page.keyboard.press('Escape')
    await expect(page.locator('.drawer')).toHaveCount(0)
    await expect(menuButton(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(page.getByRole('heading', { name: '今日' })).toBeVisible()
  })
})

/**
 * §廿一 收进来的批3 遗留第一条：`.drawer` 的下缘原来不吃 `--safe-bottom`。
 * 抽屉现在与遮罩一样锚在 `.body` 之内（顶边接顶栏下缘），下缘铺到视口底 ——
 * 手势条那一圈压在最后一行清单项（回收站）上的那条路必须由这一格钉住。
 */
test.describe('抽屉下缘的安全区（§廿一 批3 遗留）', () => {
  test('抽屉下缘吃 --safe-bottom：注入 21px 就是 21px，没有安全区时是 0', async ({ page }) => {
    await login(page)
    await menuButton(page).click()
    await expect(page.locator('.drawer')).toBeVisible()
    expect(await paddingOf(page, '.drawer', 'paddingBottom'), '没有安全区时抽屉下缘凭空多出一截内边距（max() 写成了裸 var？）').toBe(0)

    await injectSafe(page, { ...SAFE, top: 0, left: 0, right: 0 })
    expect(await paddingOf(page, '.drawer', 'paddingBottom'), '手势条那一圈压在抽屉最后一行清单项上：下缘没吃 --safe-bottom').toBe(SAFE.bottom)

    const bottom = await page.evaluate(() => {
      const el = document.querySelector('.drawer')
      if (el === null) throw new Error('.drawer 没挂出来')
      return el.getBoundingClientRect().bottom
    })
    expect(Math.abs(bottom - 844), `抽屉下缘没铺到视口底（读到 ${String(bottom)}），那"下缘吃 --safe-bottom"落在哪儿都不确定`).toBeLessThan(0.5)

    await page.keyboard.press('Escape')
  })
})

/**
 * Task 20（R-P3-V-4）—— 触摸目标量出来。
 *
 * 三条 anti-假覆盖的口径都是裁决点名的，逐条都有牙：
 * ① 断言按**类**遍历（每一类里所有渲染出来的可点元素都要 ≥44），不是"挑三个好的量"；
 *    每一类还必须真的量到至少一枚 —— 某一类被悄悄删空就是空转。
 * ② 豁免是**显式名单 + 每条一句理由**，而且"既不在覆盖类、又不在豁免名单"的元素一律算漏网；
 *    豁免与覆盖类重叠也算漏网（否则豁免就成了掏空断言的后门）。`checkVisibility()` 只用来滤掉
 *    此刻 `display: none` 的那一栏（没有渲染就没有触摸目标），它不是豁免名单的替身 ——
 *    名单里每一条都必须真被命中一次，不然就是死条目。
 * ③ 阳性对照：把 `--touch-min` 置 0 再量一遍，**每一类**都得有几枚是靠这枚变量才到 ≥44 的，
 *    否则"本来全都够大"也算绿。
 *
 * 桌面档那一格（fine pointer）看的是另一半：`@media (pointer: coarse)` 之外一条都不许生效。
 */
const TOUCH_MIN = 44

/** 按类覆盖的名单。选择器是 DOM 结构类（仓库既有口径，见 `helpers.ts` 的 `.task`/`.line`）。 */
const TOUCH_CLASSES: ReadonlyArray<{ name: string; selector: string }> = [
  { name: '顶栏按钮', selector: '.topbar button' },
  { name: '侧栏清单项', selector: '.sidebar button' },
  { name: '编辑器按钮', selector: '.editor button' },
  { name: '行主点击区', selector: '.task .title' },
  { name: '行内开关', selector: '.task input[type="checkbox"], .task .toggle' },
  { name: '编辑器通道单选', selector: '.editor input[type="radio"]' },
]

/** 显式豁免名单，每条一句理由（不许拿通用过滤当豁免）。 */
const TOUCH_EXEMPT: ReadonlyArray<{ selector: string; why: string }> = [
  {
    selector: '.picker input[type="checkbox"]',
    why: '标签芯片的点击目标是整枚 .chip（含标签名那两个字），而它的样式住在 TagPicker 自己的作用域里 —— Task 20 的 Files 不含 TagPicker，这一类排进补格',
  },
]

/**
 * 遍历的全集：正文 Step 1 那串（`button, [role=button], a, input[type=checkbox], input[type=radio]`）
 * 加上 R-P3-V-4 点名要覆盖、而那串抓不到的「行主点击区」—— 它是个挂了 `@click` 的 `<span class="title">`。
 */
const TOUCH_UNIVERSE = 'button, [role="button"], a[href], input[type="checkbox"], input[type="radio"], .task .title'
/**
 * 一遍遍历要用的三份名单：覆盖类、显式豁免、全集。
 * Task 20 那六类是一份（`DEFAULT_TOUCH_SET`），批3 补格二给设置页另起一份 —— 两份跑的是同一套判据形状
 * （按类遍历 + 每一类都要真量到 + 显式豁免名单 + 阳性对照），但名单互不相干：
 * 把设置页那一类并进那六类里，会同时改掉「触摸目标按类实测」与「阳性对照」这两条既有用例的语义 ——
 * 它们走的三个现场（列表屏 / 抽屉 / 任务编辑器）根本不去设置页，并进来就成了"某一类一枚都没量到"的假红。
 */
interface TouchSet {
  classes: ReadonlyArray<{ name: string; selector: string }>
  exempt: ReadonlyArray<{ selector: string; why: string }>
  universe: string
}

const DEFAULT_TOUCH_SET: TouchSet = { classes: TOUCH_CLASSES, exempt: TOUCH_EXEMPT, universe: TOUCH_UNIVERSE }

/**
 * 补格二（task-19-20d）：设置页这一类。
 * `.settings` 是 `SettingsView.vue` 根节点上那一格结构类，与 `.topbar` / `.sidebar` / `.editor` 同一口径
 * （不是为测试新加的属性，而是这一屏自己的样式钩子 —— 那两条 `@media (pointer: coarse)` 规则就挂在它身上）。
 * 这一屏的控件除了按钮还有两枚输入格（导入用的 `type=file` 与注销确认用的 `type=text`），它们同样是触摸目标，
 * 所以这一份 universe 比默认那一份多抓 `input`。
 */
const SETTINGS_TOUCH_CLASSES: ReadonlyArray<{ name: string; selector: string }> = [
  { name: '设置页按钮', selector: '.settings button' },
  { name: '设置页输入格', selector: '.settings input' },
]

/**
 * 设置页这一类的显式豁免名单：每条一句理由，而且每一条都必须真被命中（名单里留死条目 = 下次真漏一枚也照样绿）。
 * 与覆盖类重叠的那一条同样算漏网（见「既算进覆盖类又被豁免接住」那一句），所以名单里的每一格都必须
 * **不属于**上面任何一个类 —— 这一份名单目前是空的：实测这一屏每一枚都到了 44（读数由用例现取打印）。
 */
const SETTINGS_TOUCH_EXEMPT: ReadonlyArray<{ selector: string; why: string }> = []

const SETTINGS_TOUCH_SET: TouchSet = {
  classes: SETTINGS_TOUCH_CLASSES,
  exempt: SETTINGS_TOUCH_EXEMPT,
  universe: 'button, [role="button"], a[href], input',
}


interface TouchRow {
  desc: string
  cls: string | null
  exemptBy: string | null
  h: number
  w: number
  h0: number
  w0: number
}

/**
 * 当前这一屏的触摸目标普查：先按真值量一遍，再把 `--touch-min` 置 0 量第二遍，
 * 然后把这枚变量摘回样式表那一份并量第三遍（第三遍必须与第一遍逐格相同 —— 不然变异自证时
 * 分不清是规则没生效还是我在页面上留了一枚行内声明）。
 *
 * 置 0 走的是 CSSOM（`documentElement.style.setProperty`），与 `injectSafe` 同一份写法：
 * 生产 CSP 是 `apps/server/src/middleware/security.ts:8` 的 `style-src 'self'`，
 * `page.addStyleTag()` 那种动态内联 `<style>` 会被 Chromium 直接拒掉（Task 18 已经为此换过一次写法）。
 */
async function touchSurvey(page: Page, set: TouchSet = DEFAULT_TOUCH_SET, scope?: string): Promise<TouchRow[]> {
  return page.evaluate(({ classes, exempt, universe, root }) => {
    const sizeOf = (el: Element): [number, number] => {
      const r = el.getBoundingClientRect()
      return [Math.round(r.height * 100) / 100, Math.round(r.width * 100) / 100]
    }
    const describe = (el: Element): string => {
      const label = (el.getAttribute('aria-label') ?? (el.textContent ?? '')).trim().replace(/\s+/g, ' ').slice(0, 18)
      const cls = (el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean).slice(0, 2).join('.')
      return `${String(el.tagName).toLowerCase()}${cls.length > 0 ? `.${cls}` : ''}｜${label}`
    }
    const collect = (): Array<{ desc: string; cls: string | null; exemptBy: string | null; h: number; w: number }> =>
      Array.from(document.querySelectorAll(universe))
        // `root` 是补格二那一遍的取景框：给了它就只量那一格里面的可点元素（不给就是整页，Task 20 那三条的口径）。
        .filter((el) => el.checkVisibility() && (root === null || el.closest(root) !== null))
        .map((el) => {
          const [h, w] = sizeOf(el)
          return {
            desc: describe(el),
            cls: classes.find((c) => el.matches(c.selector))?.name ?? null,
            exemptBy: exempt.find((e) => el.matches(e.selector))?.selector ?? null,
            h,
            w,
          }
        })
    const atReal = collect()
    document.documentElement.style.setProperty('--touch-min', '0px')
    const atZero = collect()
    document.documentElement.style.removeProperty('--touch-min')
    const atBack = collect()
    if (atReal.length !== atZero.length || atReal.length !== atBack.length) {
      throw new Error(`三次遍历的元素数量对不上（${String(atReal.length)}/${String(atZero.length)}/${String(atBack.length)}）：中途 DOM 变了，阳性对照无从比对`)
    }
    const out: TouchRow[] = []
    for (let i = 0; i < atReal.length; i += 1) {
      const a = atReal[i]
      const z = atZero[i]
      const b = atBack[i]
      if (a === undefined || z === undefined || b === undefined) {
        throw new Error(`第 ${String(i)} 格在三遍里取不到（三遍长度对得上却读出空值），这一遍的读数不可用`)
      }
      if (a.desc !== b.desc || a.h !== b.h || a.w !== b.w) {
        throw new Error(`第 ${String(i)} 格「${a.desc}」在摘掉行内声明之后回不到原值（${String(a.h)} → ${String(b.h)}）：那枚 --touch-min 的还原没成功，后面每一格都不可信`)
      }
      out.push({ desc: a.desc, cls: a.cls, exemptBy: a.exemptBy, h: a.h, w: a.w, h0: z.h, w0: z.w })
    }
    return out
  }, { classes: set.classes, exempt: set.exempt, universe: set.universe, root: scope ?? null })
}

/**
 * 三个现场：列表屏（顶栏 + 行）→ 抽屉（侧栏清单项）→ 任务编辑器（编辑器按钮 + 通道单选 + 标签芯片）。
 * 顺手挂一枚标签，让豁免名单里那一条**真的被命中**（名单里有死条目 = 下次真漏一枚也照样绿）。
 */
async function surveyThreeScenes(page: Page): Promise<TouchRow[]> {
  const title = unique('触摸探针行')
  const box = page.getByLabel('添加任务')
  await box.fill(`${title} #触摸探针`)
  await box.press('Enter')
  await expect(page.getByText(title, { exact: true }), '探针行没建出来（快速添加的 #标签 语法糖漂了？）').toBeVisible()

  const rows: TouchRow[] = [...(await touchSurvey(page))]

  await menuButton(page).click()
  await expect(page.locator('.drawer')).toBeVisible()
  rows.push(...(await touchSurvey(page)))
  await page.keyboard.press('Escape')

  await openTask(page, title)
  rows.push(...(await touchSurvey(page)))
  await page.getByRole('button', { name: '关闭' }).click()
  return rows
}

/** 一枚元素这一遍的"最短那一条边"—— 44 那条门槛量的就是这个数（不是面积、也不是对角线）。 */
const edgeOf = (r: TouchRow): number => Math.min(r.h, r.w)

/**
 * 一份名单的那五句判据（补格二给设置页那一遍用）。
 *
 * 为什么不顺手把上面那三条既有用例改成调它：那三条是 Task 20 交下来的既有判据，本刀的纪律是
 * 既有用例一行不许改；判据形状在这里是同一份，但两份各自钉着各自的名单 —— 谁动了名单里的类，
 * 红的是对应那一条用例，不会牵动另一条。
 */
function expectTouchSet(rows: TouchRow[], set: TouchSet, label: string): void {
  const covered = rows.filter((r) => r.cls !== null)

  const overlap = covered.filter((r) => r.exemptBy !== null)
  expect(overlap, `${label}：这些元素既算进覆盖类又被豁免名单接住 —— 豁免就成了掏空断言的后门：${JSON.stringify(overlap)}`).toEqual([])

  const small = covered.filter((r) => r.h < TOUCH_MIN || r.w < TOUCH_MIN)
  expect(small, `${label}：不足 ${String(TOUCH_MIN)}px 的可点元素（按类断的，点名到每一枚）：${JSON.stringify(small)}`).toEqual([])

  for (const c of set.classes) {
    const inClass = covered.filter((r) => r.cls === c.name)
    expect(inClass.length, `${label}：类「${c.name}」(${c.selector}) 一枚都没量到 —— 选择器漂了或那一格根本没渲染，这一类的断言就是空转`).toBeGreaterThan(0)
  }

  const unknown = rows.filter((r) => r.cls === null && r.exemptBy === null && (r.h < TOUCH_MIN || r.w < TOUCH_MIN))
  expect(unknown, `${label}：这些可点元素既不在覆盖类名单里、也不在显式豁免名单里：${JSON.stringify(unknown)}`).toEqual([])

  for (const e of set.exempt) {
    const hit = rows.filter((r) => r.exemptBy === e.selector).length
    expect(hit, `${label}：豁免名单里「${e.selector}」一条都没命中（理由：${e.why}）—— 名单里留了死条目`).toBeGreaterThan(0)
  }
}

/**
 * 把"实测到的最小值与所属类"印出来（README §6 抄的就是这几行，不是 44 那枚常数）。
 * 阳性对照那一份读数（`--touch-min` 置 0 之后的自然值）一起印，否则"靠不靠这枚变量"没人看得见。
 */
function printTouchReadout(rows: TouchRow[], set: TouchSet, label: string): void {
  const covered = rows.filter((r) => r.cls !== null)
  console.log(`---- 触摸目标实测（${label}，门槛 ${String(TOUCH_MIN)}px）----`)
  for (const c of set.classes) {
    const inClass = covered.filter((r) => r.cls === c.name)
    const min = inClass.reduce((a, r) => Math.min(a, edgeOf(r)), Number.POSITIVE_INFINITY)
    const sample = inClass.find((r) => edgeOf(r) === min)
    const natural = inClass.reduce((a, r) => Math.min(a, Math.min(r.h0, r.w0)), Number.POSITIVE_INFINITY)
    console.log(`类「${c.name}」 ${c.selector}：${String(inClass.length)} 枚 ｜ 最小边长 ${String(min.toFixed(2))}px ｜ 最小那枚 ${sample?.desc ?? '（空）'} ｜ 这一类置 0 后的自然最小值 ${String(Number.isFinite(natural) ? natural.toFixed(2) : 'n/a')}px`)
  }
  const lo = covered.reduce<TouchRow | null>((acc, r) => (acc === null || edgeOf(r) < edgeOf(acc) ? r : acc), null)
  console.log(`全场最小：${lo === null ? '无' : `${String(edgeOf(lo).toFixed(2))}px 属于「${String(lo.cls)}」—— ${lo.desc}`}｜共量 ${String(covered.length)} 枚`)
  const exemptHits = [...new Set(rows.filter((r) => r.exemptBy !== null).map((r) => `${String(r.exemptBy)}=${r.desc}:${String(r.h)}x${String(r.w)}`))]
  console.log(`豁免命中：${JSON.stringify(exemptHits)}`)
}

test.describe('触摸目标按类实测（Task 20 / R-P3-V-4）', () => {
  test('每一类可点元素在粗指针档都 ≥44：实测最小值与所属类由这一格现取', async ({ page }) => {
    await login(page)
    const rows = await surveyThreeScenes(page)
    const covered = rows.filter((r) => r.cls !== null)

    const overlap = covered.filter((r) => r.exemptBy !== null)
    expect(overlap, `这些元素既算进覆盖类又被豁免名单接住 —— 豁免就成了掏空断言的后门：${JSON.stringify(overlap)}`).toEqual([])

    const small = covered.filter((r) => r.h < TOUCH_MIN || r.w < TOUCH_MIN)
    expect(small, `不足 ${String(TOUCH_MIN)}px 的可点元素（按类断的，点名到每一枚）：${JSON.stringify(small)}`).toEqual([])

    for (const c of TOUCH_CLASSES) {
      const inClass = covered.filter((r) => r.cls === c.name)
      expect(inClass.length, `类「${c.name}」(${c.selector}) 一枚都没量到 —— 选择器漂了或那一格根本没渲染，这一类的断言就是空转`).toBeGreaterThan(0)
    }

    const unknown = rows.filter((r) => r.cls === null && r.exemptBy === null && (r.h < TOUCH_MIN || r.w < TOUCH_MIN))
    expect(unknown, `这些可点元素既不在覆盖类名单里、也不在显式豁免名单里：${JSON.stringify(unknown)}`).toEqual([])

    for (const e of TOUCH_EXEMPT) {
      const hit = rows.filter((r) => r.exemptBy === e.selector).length
      expect(hit, `豁免名单里「${e.selector}」一条都没命中（理由：${e.why}）—— 名单里留了死条目`).toBeGreaterThan(0)
    }

    // 实测最小值与它属于哪一类：README 里写的就是这两行现取的读数（正文 Step 3 那句保留）。
    const edge = (r: TouchRow): number => Math.min(r.h, r.w)
    const lo = covered.reduce<TouchRow | null>((acc, r) => (acc === null || edge(r) < edge(acc) ? r : acc), null)
    console.log('---- 触摸目标实测（粗指针档，门槛 44px）----')
    for (const c of TOUCH_CLASSES) {
      const inClass = covered.filter((r) => r.cls === c.name)
      const min = inClass.reduce((a, r) => Math.min(a, edge(r)), Number.POSITIVE_INFINITY)
      const sample = inClass.find((r) => edge(r) === min)
      console.log(`类「${c.name}」 ${c.selector}：${String(inClass.length)} 枚 ｜ 最小边长 ${String(min.toFixed(2))}px ｜ 最小那枚 ${sample?.desc ?? '（空）'}`)
    }
    console.log(`全场最小：${lo === null ? '无' : `${String(edge(lo).toFixed(2))}px 属于「${String(lo.cls)}」—— ${lo.desc}`}｜共量 ${String(covered.length)} 枚`)
    console.log(`豁免命中：${JSON.stringify([...new Set(rows.filter((r) => r.exemptBy !== null).map((r) => `${String(r.exemptBy)}=${r.desc}:${String(r.h)}x${String(r.w)}`))])}`)
  })

  test('阳性对照：每一类里都有元素确实是靠 --touch-min 才到 ≥44 的', async ({ page }) => {
    await login(page)
    const rows = (await surveyThreeScenes(page)).filter((r) => r.cls !== null && r.exemptBy === null)
    const relying = rows.filter((r) => Math.min(r.h, r.w) >= TOUCH_MIN && Math.min(r.h0, r.w0) < TOUCH_MIN)
    expect(relying.length, '把 --touch-min 置 0 之后没有任何元素掉到 44 以下 —— 那就是"本来全都够大"，前面那条 ≥44 是空转').toBeGreaterThan(0)

    for (const c of TOUCH_CLASSES) {
      const inClass = relying.filter((r) => r.cls === c.name)
      expect(inClass.length, `类「${c.name}」(${c.selector}) 里没有一枚是靠 --touch-min 撑上来的：那句 min-height 在这一类上是装饰，删掉也没人红`).toBeGreaterThan(0)
      const sample = inClass[0]
      console.log(`靠 --touch-min 撑上来的样本：类「${c.name}」${String(sample?.h0)}px → ${String(sample?.h)}px（${sample?.desc ?? ''}）`)
    }
    console.log(`---- 阳性对照合计：${String(relying.length)} / ${String(rows.length)} 枚 ----`)
  })

  /**
   * 桌面档（fine pointer + 1280×720）。这一格就是 R-P3-V-4 那半句"把所有按钮撑到 44 把桌面排版先炸"的守门人：
   * 谁把 `@media (pointer: coarse)` 摘掉，这里的 `min-height` 立刻不再是初值 `0px`，当场具名红。
   *
   * 为什么不用 `helpers.ts` 的 `secondDevice()`：实测 `browser.newContext()` 会**继承本 project 的 `use`**
   * （第一跑就在这里红出 `coarse=true` —— 那台"第二台设备"跟着 mobile 一起被 `isMobile: true` 装了），
   * 所以这一格自己造上下文，把那四枚逐条写回桌面档的值，并且**在用例里自证**这台设备真的是 fine + 1280
   * （自证失败就是这一整格失效，不留"看着在验桌面档其实还在验触摸档"的那种假绿）。
   */
  test('桌面档（fine pointer / 1280×720）里 --touch-min 一条都不生效', async ({ browser }) => {
    const context = await browser.newContext({
      baseURL: appUrl(),
      viewport: { width: 1280, height: 720 },
      isMobile: false,
      hasTouch: false,
      colorScheme: 'light',
    })
    const page = await context.newPage()
    try {
      await login(page)
      // 现场自己造一行：这一格量的是"桌面档没被撑坏"，不该靠同一轮里别的用例留在共享 DATA_DIR 的那几行撑着
      // （单独 `--grep` 跑这一格也必须有行可量）。
      await addTask(page, unique('桌面档探针'))
      const shape = await page.evaluate(() => ({
        w: window.innerWidth,
        coarse: matchMedia('(pointer: coarse)').matches,
        token: getComputedStyle(document.documentElement).getPropertyValue('--touch-min').trim(),
      }))
      expect(shape.coarse, `这台"设备"的指针不是 fine（coarse=${String(shape.coarse)}）：那一族断言测的还是触摸环境`).toBe(false)
      expect(shape.w, `视口不是 1280（读到 ${String(shape.w)}）：桌面排版有没有被撑坏根本没在看`).toBe(1280)
      // `--touch-min` 作为**值**在 `:root` 上是全域可读的（这是有意的，理由写在 `tokens.css` 那段注释里）；
      // 生效与否的证据是"fine pointer 下有没有任何规则引用它"，也就是下面逐格的 min-height。
      console.log(`---- 桌面档：--touch-min 读数 ${shape.token}（应当仍在，但不许有任何规则吃到它）----`)

      // 只量**桌面档真的渲染出来了**的那些格：`.burger` 在 ≥768 是 `display: none`，量它等于没量。
      const probes = ['.topbar button:not(.burger)', '.sidebar button', '.task .title', '.task input[type="checkbox"]']
      const measured = await page.evaluate((sel) => sel.map((s) => {
        const el = document.querySelector(s)
        if (el === null) throw new Error(`桌面档里找不到这一格，"没被撑坏"也就无从可断：${s}`)
        const r = el.getBoundingClientRect()
        return { s, h: Math.round(r.height * 100) / 100, w: Math.round(r.width * 100) / 100, minH: getComputedStyle(el).minHeight }
      }), probes)
      for (const m of measured) {
        // min-height 的"没被撑"读数在 Chromium 里有两种形状（实测：flex 项上的 button 是 `auto`，
        // 复选框那格是 `0px`），所以这里判的是"绝不是 44 那一条"，加上下面那句实测高度 < 44 —— 两句各是独立的一格牙：
        // 谁把 `@media (pointer: coarse)` 摘掉，这两句一起红。
        const declared = m.minH === 'auto' ? 0 : Number.parseFloat(m.minH)
        expect(Number.isFinite(declared) && declared < TOUCH_MIN, `${m.s} 的 min-height 读回来是 ${m.minH} —— 那条规则漏在 @media (pointer: coarse) 之外，桌面档被 --touch-min 撑到了`).toBe(true)
        expect(m.h, `${m.s} 在桌面档高到 ${String(m.h)}px（≥44）：触摸目标那一族渗进桌面档了`).toBeLessThan(TOUCH_MIN)
      }
      console.log(`---- 桌面档实测：${measured.map((m) => `${m.s}=${String(m.h)}px`).join(' ｜ ')}`)
    } finally {
      await context.close()
    }
  })

  /**
   * 批3 补格二（task-19-20d）—— 设置页那一类**从读数升级成真判据**。
   *
   * 这一格原来叫「本轮不断言，只现取」：车道 B 正在同一文件挂安装提示入口，两边同改必然互相覆盖，
   * 控制器把它留给补派。今天那一刀落地了，判据形状照 Task 20 那一条：
   * ① 按**类**遍历（每一类里所有渲染出来的可点元素都要 ≥44，而且每一类必须真量到至少一枚）；
   * ② 豁免是**显式名单 + 每条一句理由**，与覆盖类重叠算漏网，名单里的死条目也算漏网；
   *    取景用的是 `.settings` 这一格结构类（`SettingsView.vue` 根节点自己带的），不是通用过滤；
   * ③ 阳性对照：把 `--touch-min` 置 0 再量一遍（`touchSurvey` 那三遍里的第二遍），
   *    设置页这两类各都必须有一枚真是靠这枚变量才到 ≥44 —— 否则"本来全都够大"也算绿。
   *
   * README §6 里那两行"实测最小值 + 所属类"就是下面 `printTouchReadout` 现取的那几行，不是 44 那枚常数。
   * 其余六屏仍然只现取读数（本刀只裁设置页那一类，裁到它们身上就要动既有的三个现场）。
   */
  test('设置页那一类补成真判据：按类遍历 ≥44 + 显式豁免 + 阳性对照（其余六屏仍只现取）', async ({ page }) => {
    await login(page)
    await gotoView(page, '/settings', '设置')

    const rows = await touchSurvey(page, SETTINGS_TOUCH_SET, '.settings')
    expectTouchSet(rows, SETTINGS_TOUCH_SET, '设置页（.settings 取景 · 粗指针档）')

    const relying = rows.filter((r) => r.cls !== null && r.exemptBy === null && edgeOf(r) >= TOUCH_MIN && Math.min(r.h0, r.w0) < TOUCH_MIN)
    expect(relying.length, '把 --touch-min 置 0 之后设置页没有任何元素掉到 44 以下 —— 上面那句 ≥44 就是空转').toBeGreaterThan(0)
    for (const c of SETTINGS_TOUCH_CLASSES) {
      const inClass = relying.filter((r) => r.cls === c.name)
      expect(inClass.length, `设置页类「${c.name}」(${c.selector}) 里没有一枚是靠 --touch-min 撑上来的：那条 min-height 在这一类上是装饰，删掉也没人红`).toBeGreaterThan(0)
      const sample = inClass[0]
      console.log(`设置页靠 --touch-min 撑上来的样本：类「${c.name}」${String(sample?.h0)}px → ${String(sample?.h)}px（${sample?.desc ?? ''}）`)
    }
    printTouchReadout(rows, SETTINGS_TOUCH_SET, '设置页 · 粗指针档')

    // 其余六屏：本刀不裁它们，读数照旧印出来（少了这一段，"下一格该补谁"就只能靠猜）。
    const others: TouchRow[] = []
    for (const [path, heading] of [['/calendar', '日历'], ['/stats', '统计'], ['/tags', '标签'], ['/trash', '回收站'], ['/focus', '专注'], ['/search', '搜索']] as const) {
      await gotoView(page, path, heading)
      others.push(...(await touchSurvey(page)))
    }
    const small = others.filter((r) => r.exemptBy === null && (r.h < TOUCH_MIN || r.w < TOUCH_MIN))
    console.log(`---- 仍未纳入断言的屏：量到 ${String(others.length)} 枚可点元素，其中不足 ${String(TOUCH_MIN)}px 的 ${String(small.length)} 枚 ----`)
    const byKind = new Map<string, { n: number; min: number }>()
    for (const r of small) {
      const key = r.cls ?? `未分类：${r.desc.split('｜')[0]}`
      const cur = byKind.get(key) ?? { n: 0, min: Number.POSITIVE_INFINITY }
      byKind.set(key, { n: cur.n + 1, min: Math.min(cur.min, edgeOf(r)) })
    }
    for (const [k, v] of byKind) console.log(`  候选：${k} —— ${String(v.n)} 枚，最小 ${String(v.min.toFixed(2))}px（补格按 --touch-min: 44px 同一口径收）`)
    expect(others.length, '其余各屏一枚可点元素都没量到：选择器漂了，或者这些屏根本没渲染出可点控件 —— 候选值就成了编的').toBeGreaterThan(0)
  })

  /**
   * 批3 补格二的桌面档那一半：设置页那两条 `min-height` 必须在 `@media (pointer: coarse)` 之内。
   *
   * 上面那条既有的「桌面档里 --touch-min 一条都不生效」量的是列表屏那三处（顶栏 / 侧栏 / 任务行），
   * 它管不到 `SettingsView.vue` 新加的那一段 —— 谁把设置页的 @media 外壳摘掉，红的就是这一格。
   * 上下文自证的三句照上面那条的写法（`browser.newContext()` 会继承本 project 的 `use`，
   * 四枚逐条写回桌面档，然后当场量 `coarse` 与视口）。
   */
  test('桌面档里设置页那条 --touch-min 一条都不生效（补格二的另一半）', async ({ browser }) => {
    const context = await browser.newContext({
      baseURL: appUrl(),
      viewport: { width: 1280, height: 720 },
      isMobile: false,
      hasTouch: false,
      colorScheme: 'light',
    })
    const page = await context.newPage()
    try {
      await login(page)
      await gotoView(page, '/settings', '设置')
      const shape = await page.evaluate(() => ({
        w: window.innerWidth,
        coarse: matchMedia('(pointer: coarse)').matches,
      }))
      expect(shape.coarse, `这台"设备"的指针不是 fine（coarse=${String(shape.coarse)}）：下面那些读数量的还是触摸环境`).toBe(false)
      expect(shape.w, `视口不是 1280（读到 ${String(shape.w)}）：桌面排版有没有被撑坏根本没在看`).toBe(1280)

      const probes = ['.settings button', '.settings input[type="text"]', '.settings input[type="file"]']
      const measured = await page.evaluate((sel) => sel.map((s) => {
        const el = document.querySelector(s)
        if (el === null) throw new Error(`桌面档里找不到这一格，"没被撑坏"也就无从可断：${s}`)
        const r = el.getBoundingClientRect()
        return { s, h: Math.round(r.height * 100) / 100, w: Math.round(r.width * 100) / 100, minH: getComputedStyle(el).minHeight }
      }), probes)
      for (const m of measured) {
        // 与上面那条桌面档用例同一判据形状：min-height 的"没被撑"读数在 Chromium 里有两种形状（`auto` / `0px`），
        // 所以判的是"绝不是 44 那一条"，再加一句实测高度 < 44 —— 两句各是一格独立的牙。
        const declared = m.minH === 'auto' ? 0 : Number.parseFloat(m.minH)
        expect(Number.isFinite(declared) && declared < TOUCH_MIN, `${m.s} 的 min-height 读回来是 ${m.minH} —— 设置页那条规则漏在 @media (pointer: coarse) 之外，桌面档被 --touch-min 撑到了`).toBe(true)
        expect(m.h, `${m.s} 在桌面档高到 ${String(m.h)}px（≥44）：设置页那一类渗进桌面档了`).toBeLessThan(TOUCH_MIN)
      }
      console.log(`---- 桌面档 · 设置页实测：${measured.map((m) => `${m.s}=${String(m.h)}px`).join(' ｜ ')}`)
    } finally {
      await context.close()
    }
  })

})

/**
 * 2026-11-09 手机端适配审计的回归格。
 *
 * 这一批钉的是 `tools/audit-mobile-ui.mjs` 在 360/390/412/844×390 四档上量出来的真实缺陷，
 * 每一条都量**实测值**（宽度、最短边、scrollWidth、字号），不是"CSS 里有没有某一行"：
 * - 长串标题把主区撑到 1434px（别的应用分享进来的 URL 是最常见的现场）；
 * - 390 档顶栏一行塞不下，搜索框被挤到约 80px、中心点被提交按钮压住；
 * - 360 档月历格子 40.8px、搜索框 38px；
 * - 标签行/回收站/翻月/专注/搜索页/清单设置/键位表关闭按钮等 29–40px 的触摸目标；
 * - 全仓输入框 12–14px 的字号（iOS 聚焦会整页放大）；任务编辑器里那批控件另有一套（37–40.8px / 14px），
 *   由审计的 scoped 那一档单独量（把 `TaskEditor.vue` 的粗指针规则摘掉，5 枚控件当场掉到 44 以下）。
 *
 * 任务编辑器那一格是**守卫**而不是"修过的缺陷"：实测它在 360/390 都没有横向溢出（摘掉
 * `minmax(0, 1fr)` 也量不到），所以那里只钉"关闭按钮在视口内且可点"与控件尺寸，不假装它修过溢出。
 *
 * 不新开 `mobile-layout.spec.ts` 的理由：本文件里那条自证格钉着
 * 「mobile project 的文件集合恰好是 mobile.spec.ts」，另开一个文件会当场把那条既有判据弄红。
 */

/** 一枚元素的最短边（44 那条门槛量的就是它，不是面积也不是对角线）。 */
async function minEdgeOf(page: Page, selector: string): Promise<number> {
  const n = await page.evaluate((s) => {
    const el = document.querySelector(s)
    if (el === null) return null
    const r = el.getBoundingClientRect()
    return Math.round(Math.min(r.width, r.height) * 100) / 100
  }, selector)
  if (n === null) throw new Error(`选择器没挂到任何元素，44px 无从可断：${selector}`)
  return n
}

interface TouchProbe { path: string; selector: string; label: string }

/** 逐屏量一组选择器的最短边；每一枚都必须真的渲染出来（选择器漂了要当场点名）。 */
async function expectTouchProbes(page: Page, probes: TouchProbe[]): Promise<void> {
  let current = ''
  for (const p of probes) {
    if (p.path !== current) {
      // 不用 `gotoView` 的标题参数：清单那一屏的标题是用户可改的清单名（同一条栈上别的用例会改名）。
      await page.goto(p.path)
      await expect(page.locator('section.view h1').first(), `${p.path} 这一屏没渲染出来`).toBeVisible()
      current = p.path
    }
    await expect(page.locator(p.selector).first(), `${p.label}：${p.selector} 没渲染出来，这一格就是空转`).toBeVisible()
    const edge = await minEdgeOf(page, p.selector)
    expect(edge, `${p.label}：${p.selector} 的最短边是 ${String(edge)}px < 44px`).toBeGreaterThanOrEqual(44)
  }
}

test.describe('手机端适配回归（2026-11-09 审计）', () => {
  test('任务标题里的不可断长串不会把主区撑出横向滚动', async ({ page }) => {
    await login(page)
    const token = `${unique('长串审计')} https://example.com/${'a'.repeat(150)}`
    await addTask(page, token)
    await gotoView(page, '/inbox', '收集箱')
    const shape = await page.evaluate(() => {
      const main = document.querySelector('main.content')
      const title = Array.from(document.querySelectorAll('.task .title'))
        .find((el) => (el.textContent ?? '').includes('长串审计')) ?? null
      return {
        inner: window.innerWidth,
        doc: document.documentElement.scrollWidth,
        mainClient: main === null ? 0 : main.clientWidth,
        mainScroll: main === null ? 0 : main.scrollWidth,
        titleScroll: title === null ? 0 : title.scrollWidth,
        titleClient: title === null ? 0 : title.clientWidth,
        titleRight: title === null ? 0 : title.getBoundingClientRect().right,
      }
    })
    expect(shape.doc, `documentElement.scrollWidth=${String(shape.doc)} > innerWidth=${String(shape.inner)}：整页横向滚动了`).toBeLessThanOrEqual(shape.inner + 1)
    expect(shape.mainScroll, `主滚动区 scrollWidth=${String(shape.mainScroll)} > clientWidth=${String(shape.mainClient)}：长串把内容撑出了屏幕`).toBeLessThanOrEqual(shape.mainClient + 1)
    expect(shape.titleRight, `那一行标题的右缘到了 ${String(Math.round(shape.titleRight))}px > 视口 ${String(shape.inner)}px`).toBeLessThanOrEqual(shape.inner + 1)
    expect(shape.titleScroll, `标题自己被裁了：scrollWidth=${String(shape.titleScroll)} > clientWidth=${String(shape.titleClient)}（应该换行，不该溢出）`).toBeLessThanOrEqual(shape.titleClient + 1)
  })

  test('390 档顶栏搜索框不再被提交按钮压住', async ({ page }) => {
    await login(page)
    const shape = await page.evaluate(() => {
      const input = document.querySelector('[data-test="search-box"]')
      if (input === null) throw new Error('顶栏搜索框没挂上')
      const r = input.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return {
        width: Math.round(r.width * 100) / 100,
        height: Math.round(r.height * 100) / 100,
        hit: hit === null ? null : (hit.getAttribute('data-test') ?? hit.tagName.toLowerCase()),
      }
    })
    // 修之前实测约 80px 宽：中心点被 `search-go`（44×44）整个盖住，输入框点不到。
    expect(shape.width, `搜索框只有 ${String(shape.width)}px 宽：顶栏又挤回一行了`).toBeGreaterThan(240)
    expect(shape.height, `搜索框高 ${String(shape.height)}px < 44px（粗指针档）`).toBeGreaterThanOrEqual(44)
    expect(shape.hit, '搜索框中心点命中的不是它自己：提交按钮又压上来了').toBe('search-box')
  })

  test('360×640 档：月历格子与顶栏搜索框都守住 44px', async ({ browser }) => {
    // `browser.newContext()` 会继承本 project 的 `use`，所以四枚逐条写死；随后当场自证 360 + coarse。
    const context = await browser.newContext({
      baseURL: appUrl(),
      viewport: { width: 360, height: 640 },
      isMobile: true,
      hasTouch: true,
      colorScheme: 'dark',
    })
    const page = await context.newPage()
    try {
      await login(page)
      const shape = await page.evaluate(() => ({
        w: window.innerWidth,
        coarse: matchMedia('(pointer: coarse)').matches,
      }))
      expect(shape.w, `这台"设备"的视口不是 360（读到 ${String(shape.w)}）`).toBe(360)
      expect(shape.coarse, '这台"设备"的指针不是 coarse：触摸目标那一族量的还是鼠标环境').toBe(true)

      await gotoView(page, '/calendar', '日历')
      const cells = await page.evaluate(() => Array.from(document.querySelectorAll('[data-test="calendar-grid"] button')).map((el) => {
        const r = el.getBoundingClientRect()
        return { w: Math.round(r.width * 100) / 100, h: Math.round(r.height * 100) / 100 }
      }))
      expect(cells.length, '月历一枚格子都没量到：选择器漂了').toBeGreaterThan(27)
      const small = cells.filter((c) => Math.min(c.w, c.h) < 44)
      expect(small, `360 档这些月历格子小于 44px：${JSON.stringify(small.slice(0, 3))}`).toEqual([])

      const search = await page.evaluate(() => {
        const el = document.querySelector('[data-test="search-box"]')
        if (el === null) throw new Error('顶栏搜索框没挂上')
        const r = el.getBoundingClientRect()
        return { w: Math.round(r.width * 100) / 100, h: Math.round(r.height * 100) / 100 }
      })
      expect(search.h, `360 档搜索框高 ${String(search.h)}px < 44px`).toBeGreaterThanOrEqual(44)
      expect(search.w, `360 档搜索框只有 ${String(search.w)}px 宽`).toBeGreaterThan(200)
    } finally {
      await context.close()
    }
  })

  test('320×568 档：月历格子仍 ≥44px，整屏没有横向滚动', async ({ browser }) => {
    // 320 是 iPhone SE 一代 / 老安卓的宽度。7 列 × 44px 需要 308px 可用宽，而内容区左右各 16px
    // 只剩 288 —— `theme.css` 的 ≤340 档只给日历让出 11px 边距并把格子 padding/gap 归零。
    // 这一格钉的是"让出之后真的到了 44"，不是"CSS 里有那条规则"。
    const context = await browser.newContext({
      baseURL: appUrl(),
      viewport: { width: 320, height: 568 },
      isMobile: true,
      hasTouch: true,
      colorScheme: 'dark',
    })
    const page = await context.newPage()
    try {
      await login(page)
      const shape = await page.evaluate(() => ({
        w: window.innerWidth,
        coarse: matchMedia('(pointer: coarse)').matches,
      }))
      expect(shape.w, `这台"设备"的视口不是 320（读到 ${String(shape.w)}）`).toBe(320)
      expect(shape.coarse, '这台"设备"的指针不是 coarse：触摸目标那一族量的还是鼠标环境').toBe(true)

      await gotoView(page, '/calendar', '日历')
      const cells = await page.evaluate(() => Array.from(document.querySelectorAll('[data-test="calendar-grid"] button')).map((el) => {
        const r = el.getBoundingClientRect()
        return { w: Math.round(r.width * 100) / 100, h: Math.round(r.height * 100) / 100 }
      }))
      expect(cells.length, '月历一枚格子都没量到：选择器漂了').toBeGreaterThan(27)
      const small = cells.filter((c) => Math.min(c.w, c.h) < 44)
      expect(small, `320 档这些月历格子小于 44px：${JSON.stringify(small.slice(0, 3))}`).toEqual([])

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      expect(overflow, `320 档整屏横向溢出 ${String(overflow)}px：日历让边距让出了滚动条`).toBeLessThanOrEqual(1)
    } finally {
      await context.close()
    }
  })

  test('任务编辑器在 390 档不横向溢出，关闭按钮在视口内且可点', async ({ page }) => {
    await login(page)
    const title = unique('编辑器审计')
    await addTask(page, title)
    await openTask(page, title)
    const shape = await page.evaluate(() => {
      const editor = document.querySelector('.editor')
      const close = document.querySelector('.editor button[aria-label="关闭"]')
      const due = document.querySelector('[data-field="due"]')
      if (editor === null || close === null || due === null) throw new Error('编辑器或它的控件没挂上')
      const cr = close.getBoundingClientRect()
      const hit = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2)
      const dr = due.getBoundingClientRect()
      return {
        scrollWidth: editor.scrollWidth,
        clientWidth: editor.clientWidth,
        closeTop: cr.top,
        closeBottom: cr.bottom,
        closeHit: hit === close || close.contains(hit),
        innerH: window.innerHeight,
        dueEdge: Math.min(dr.width, dr.height),
        dueFont: Number.parseFloat(getComputedStyle(due).fontSize),
      }
    })
    expect(shape.scrollWidth, `编辑器内部横向溢出：scrollWidth=${String(shape.scrollWidth)} > clientWidth=${String(shape.clientWidth)}（日期控件把两列轨道顶宽了）`).toBeLessThanOrEqual(shape.clientWidth + 1)
    expect(shape.closeTop, `关闭按钮顶边 ${String(Math.round(shape.closeTop))}px 出了视口`).toBeGreaterThanOrEqual(-1)
    expect(shape.closeBottom, `关闭按钮底边 ${String(Math.round(shape.closeBottom))}px 出了视口（视口高 ${String(shape.innerH)}）`).toBeLessThanOrEqual(shape.innerH + 1)
    expect(shape.closeHit, '关闭按钮中心点命中的不是它自己：它被别的东西盖住了').toBe(true)
    expect(shape.dueEdge, `截止日输入框最短边 ${String(shape.dueEdge)}px < 44px`).toBeGreaterThanOrEqual(44)
    expect(shape.dueFont, `截止日输入框字号 ${String(shape.dueFont)}px < 16px（iOS 聚焦会放大）`).toBeGreaterThanOrEqual(16)
  })

  test('审计新增的那几类触摸目标在 390 档都 ≥44', async ({ page }) => {
    await login(page)
    // 标签行要有一条活标签、回收站要有一行真墓碑：都现场造，不靠同一轮别的用例留下的数据。
    const tag = unique('回归标签')
    const box = page.getByLabel('添加任务')
    const before = await page.locator('.task').count()
    await box.fill(`${unique('标签探针')} #${tag}`)
    await box.press('Enter')
    await expect.poll(() => page.locator('.task').count(), { timeout: 10_000 }).toBeGreaterThan(before)

    const trashTitle = unique('回收站探针')
    await addTask(page, trashTitle)
    await openTask(page, trashTitle)
    await page.getByRole('dialog', { name: '编辑任务' }).locator('[data-action="delete"]').click()
    await expect(page.getByRole('dialog', { name: '编辑任务' })).toBeHidden()
    // 回收站的数据源是服务器：删除要先推上去。判据问服务器（`pullTasks`），**不靠反复重进 /trash** ——
    // 实测反复 `goto` 会把在途的 push 打断（每次导航都取消 fetch），那条删除永远推不上去。
    await waitServerRows(page, (rows) => rows.some((r) => r.title === trashTitle && r.deleted_at !== null), '那条删除推上去')
    await gotoView(page, '/trash', '回收站')
    await expect(page.locator('[data-action="restore"]').first(), '服务器上已有墓碑，回收站里却没有「恢复」那一行').toBeVisible()

    const listId = await carrierListId(page)

    await expectTouchProbes(page, [
      { path: '/tags', selector: '.tags button', label: '标签行' },
      { path: '/tags', selector: '[data-action="new-tag"]', label: '新建标签' },
      { path: '/calendar', selector: '.nav button', label: '翻月按钮' },
      { path: '/calendar', selector: '[data-test="calendar-grid"] button', label: '月历格子' },
      { path: '/calendar', selector: '[data-test="calendar-submit"]', label: '添加到日历' },
      { path: '/focus', selector: '[data-action="focus-toggle"]', label: '开始/停止专注' },
      { path: '/focus', selector: '[data-test="focus-minutes"]', label: '专注时长输入' },
      { path: '/search?q=x', selector: '[data-test="search-page-go"]', label: '搜索页按钮' },
      { path: '/phone-setup', selector: '.download', label: '下载安装包' },
      { path: '/trash', selector: '[data-action="restore"]', label: '恢复' },
      { path: '/trash', selector: '[data-action="purge"]', label: '清空回收站' },
      { path: `/list/${listId}`, selector: '[data-action="toggle-panel"]', label: '清单设置' },
    ])

    // 弹层里的两枚：键位表的关闭按钮、快速添加的「时间/优先级」开关。
    await gotoView(page, '/today', '今日')
    await page.locator('section.view h1').first().click()
    await page.keyboard.press('?')
    await expect(page.locator('.help')).toBeVisible()
    expect(await minEdgeOf(page, '[data-action="close-help"]'), '键位表关闭按钮 < 44px').toBeGreaterThanOrEqual(44)
    await page.keyboard.press('Escape')

    const quick = page.locator('[data-test="quick-add"]')
    await quick.fill('审计详情开关')
    await page.locator('[data-test="quick-details-toggle"]').click()
    await expect(page.locator('[data-test="quick-date"]')).toBeVisible()
    expect(await minEdgeOf(page, '[data-test="quick-details-toggle"]'), '「时间/优先级」开关 < 44px').toBeGreaterThanOrEqual(44)
    expect(await minEdgeOf(page, '[data-test="quick-date"]'), '快速添加的日期输入 < 44px').toBeGreaterThanOrEqual(44)
    await quick.fill('')

    // 编辑器里的下拉与标签芯片（它们住在子组件作用域里，父组件的 scoped 规则够不着）。
    const probe = unique('控件探针')
    await addTask(page, probe)
    await openTask(page, probe)
    for (const sel of ['[data-field="list_id"]', '[data-field="priority"]', '.picker .chip']) {
      expect(await minEdgeOf(page, sel), `编辑器里的 ${sel} 最短边 < 44px`).toBeGreaterThanOrEqual(44)
    }
  })

  test('粗指针档的输入框字号都 ≥16px（iOS 聚焦不放大）', async ({ page }) => {
    await login(page)
    const screens: Array<{ path: string; heading: string }> = [
      { path: '/today', heading: '今日' },
      { path: '/search?q=a', heading: '搜索' },
      { path: '/focus', heading: '专注' },
      { path: '/settings', heading: '设置' },
    ]
    for (const s of screens) {
      await gotoView(page, s.path, s.heading)
      const small = await page.evaluate(() => {
        const skip = new Set(['checkbox', 'radio', 'range', 'hidden', 'file', 'color', 'button', 'submit', 'reset', 'image'])
        const out: Array<{ tag: string; type: string; font: number }> = []
        for (const el of Array.from(document.querySelectorAll('input, select, textarea'))) {
          const type = (el.getAttribute('type') ?? '').toLowerCase()
          if (skip.has(type)) continue
          const cs = getComputedStyle(el)
          if (cs.display === 'none' || cs.visibility === 'hidden') continue
          const font = Number.parseFloat(cs.fontSize)
          if (font < 16) out.push({ tag: el.tagName.toLowerCase(), type, font })
        }
        return out
      })
      expect(small, `${s.path} 这些输入框字号 < 16px：${JSON.stringify(small)}`).toEqual([])
    }

    // 编辑器里的输入格也要在那一档之内（它们是"只在这一层存在"的一批）。
    // 上面那一轮停在 /settings（那一屏没有快速添加输入口），先回到有输入口的今日。
    await gotoView(page, '/today', '今日')
    const title = unique('字号探针')
    await addTask(page, title)
    await openTask(page, title)
    const editorSmall = await page.evaluate(() => {
      const out: Array<{ field: string; font: number }> = []
      for (const el of Array.from(document.querySelectorAll('.editor input, .editor select, .editor textarea'))) {
        const type = (el.getAttribute('type') ?? '').toLowerCase()
        if (type === 'checkbox' || type === 'radio') continue
        const font = Number.parseFloat(getComputedStyle(el).fontSize)
        if (font < 16) out.push({ field: el.getAttribute('data-field') ?? el.tagName.toLowerCase(), font })
      }
      return out
    })
    expect(editorSmall, `编辑器里这些控件字号 < 16px：${JSON.stringify(editorSmall)}`).toEqual([])
  })
})