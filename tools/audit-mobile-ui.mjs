#!/usr/bin/env node
// 手机端 UI 适配审计（可复跑）。
//
// 为什么要有这一把工具：手机端适配的缺陷几乎全是"某一档视口下某一屏的某个盒子多出 3px"，
// 靠肉眼在 390×844 上翻十屏看不出来，而 e2e 里那几条按类断的用例只钉住"已经踩过的类"。
// 这一把把"实测值"逐格打出来，修的时候对着清单改、改完重跑同一把 —— 判据不是"CSS 里有某行"。
//
// 它跑的是**真 Chromium + 真生产 dist + 真服务器**（复用 `apps/web/playwright.config.ts` 的那座 e2e 栈：
// `startE2EStack()` 起 mock 认证中心 + 服务器 + 一次性 DATA_DIR）。为什么不写成 `.spec.ts`：
// `apps/web/e2e/mobile.spec.ts` 有一条自证格钉着"mobile project 的文件集合恰好是 mobile.spec.ts"，
// 往里加一条 spec 会当场把那条既有判据弄红；另起一条 project 又会改掉 `--list` 的总数。
// 所以审计住在 tools/ 下、用自己的浏览器会话跑，和 e2e 门禁互不干扰。
//
// 跑法（dist 会被重新构建；`--no-build` 可跳过）：
//   node --import tsx tools/audit-mobile-ui.mjs
//   node --import tsx tools/audit-mobile-ui.mjs --report          # 只报告，问题不清零也 exit 0
//   node --import tsx tools/audit-mobile-ui.mjs --viewports=360x640,844x390
//   node --import tsx tools/audit-mobile-ui.mjs --routes=/today,/inbox,/settings
// 产物：out/mobile-ui-audit.json（机器可读）+ 控制台中文清单（按严重度分组）。
//
// 退出码：发现问题非 0（便于 CI / 复跑），`--report` 时恒 0。
// 纪律：**缺前置就大声失败**（没有 dist、没有 chromium、栈起不来），绝不 skip 成"零问题"。
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { startE2EStack } from '../apps/server/test/helpers/e2e-stack.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const OUT_JSON = join(REPO, 'out', 'mobile-ui-audit.json')

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2)
const has = (name) => argv.includes(`--${name}`)
const argOf = (name, fallback) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}

if (has('help')) {
  console.log('用法：node --import tsx tools/audit-mobile-ui.mjs [--report] [--no-build] [--json=<路径>] [--viewports=360x640,...] [--routes=/today,...]')
  process.exit(0)
}

const REPORT_ONLY = has('report')
const SKIP_BUILD = has('no-build')

/** 五档视口：四档竖屏 + 一档横屏。320 是最窄的那一档（iPhone SE 一代 / 老安卓），
 *  7 列月历在这一档最容易掉到 44px 以下；横屏那一档是最容易漏的（高度只剩 390，弹层与抽屉全挤）。 */
const DEFAULT_VIEWPORTS = [
  { name: '320x568', width: 320, height: 568 },
  { name: '360x640', width: 360, height: 640 },
  { name: '390x844', width: 390, height: 844 },
  { name: '412x915', width: 412, height: 915 },
  { name: '844x390', width: 844, height: 390 },
]

const parseViewports = (text) => {
  if (text === '') return DEFAULT_VIEWPORTS
  return text.split(',').map((item) => {
    const m = /^(\d+)x(\d+)$/.exec(item.trim())
    if (m === null) {
      console.error(`--viewports 里有一格读不懂：${item}（要 360x640 这种形状）`)
      process.exit(2)
    }
    const width = Number(m[1])
    const height = Number(m[2])
    return { name: `${String(width)}x${String(height)}`, width, height }
  })
}

const VIEWPORTS = parseViewports(argOf('viewports', ''))

/** 路由清单：`/list/:id` 的 id 由种子数据现场读出来，不手抄。 */
const ROUTE_SPECS = [
  { key: '/today', label: '今日' },
  { key: '/inbox', label: '收集箱' },
  { key: '/list', label: '清单' },
  { key: '/tags', label: '标签' },
  { key: '/calendar', label: '日历' },
  { key: '/stats', label: '统计' },
  { key: '/focus', label: '专注' },
  { key: '/search', label: '搜索' },
  { key: '/trash', label: '回收站' },
  { key: '/phone-setup', label: '手机通知' },
  { key: '/settings', label: '设置' },
]

const routeFilter = argOf('routes', '')
/**
 * 路由名归一化。
 *
 * Windows 的 Git Bash / MSYS2 会把 `--routes=/inbox` 里那个 `/inbox` 当成 POSIX 路径改写成
 * `C:/Program Files/Git/inbox`（实测：筛选结果为空，于是只跑了弹层那几格、路由巡检静默没跑）。
 * 这里只认最后一段：`/inbox`、`inbox`、`C:/…/Git/inbox` 三种形状都落到同一个 `/inbox`。
 */
const normalizeRoute = (raw) => {
  const last = raw.trim().split(/[\\/]/).filter(Boolean).pop() ?? ''
  return last === '' ? '' : `/${last}`
}
const wantedRoutes = routeFilter.split(',').map(normalizeRoute).filter((x) => x !== '')
const SELECTED_ROUTES = wantedRoutes.length === 0 ? ROUTE_SPECS : ROUTE_SPECS.filter((r) => wantedRoutes.includes(r.key))
if (SELECTED_ROUTES.length === 0) {
  console.error(`--routes 里没有一条能对上已知路由：${routeFilter}（可选：${ROUTE_SPECS.map((r) => r.key).join(', ')}）`)
  process.exit(2)
}

// ---------------------------------------------------------------------------
// 前置：构建产物 + 真浏览器
// ---------------------------------------------------------------------------
function buildWeb() {
  console.log('[audit] 构建 apps/web/dist（审计量的是生产产物，源码改完不重建 = 量的是上一版）…')
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const run = spawnSync(npm, ['-w', '@tupor/web', 'run', 'build'], { cwd: REPO, stdio: 'inherit', shell: process.platform === 'win32' })
  if (run.status !== 0) {
    console.error('[audit] 构建失败：审计拒绝在旧产物上出清单（那样的"零问题"是假绿）')
    process.exit(1)
  }
}

if (!SKIP_BUILD) buildWeb()
const DIST_INDEX = join(REPO, 'apps', 'web', 'dist', 'index.html')
if (!existsSync(DIST_INDEX)) {
  console.error(`[audit] 缺 ${DIST_INDEX}：先跑 npm -w @tupor/web run build（或去掉 --no-build）`)
  process.exit(1)
}

const gitShort = (() => {
  const r = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO, encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : 'unknown'
})()

// ---------------------------------------------------------------------------
// 登录（真授权码链路；与 apps/web/e2e/helpers.ts 同一形状，但这里不 import 测试框架）
// ---------------------------------------------------------------------------
const SSO_ORIGIN = 'http://localhost:4000'

async function mintCode() {
  const base = process.env.E2E_SSO_MINT_URL
  if (base === undefined || base === '') throw new Error('E2E_SSO_MINT_URL 未设置 —— e2e 栈没起来？')
  const res = await fetch(`${base}/api/mock/new-code?user=u_alice`, { method: 'POST' })
  if (!res.ok) throw new Error(`现场发码失败：HTTP ${String(res.status)}`)
  const body = await res.json()
  if (typeof body.code !== 'string' || body.code === '') throw new Error(`发码响应里没有 code：${JSON.stringify(body)}`)
  return body.code
}

/**
 * 冒充认证中心的授权页（与 `helpers.ts` 同一份形状）：真跨源导航 + 真表单提交 + 现场发的一次性码。
 * 码在 `/authorize` 被请求的那一刻才发 —— 每个上下文各领各的，不会出现"两处共用一枚已兑换的码"。
 */
async function installMockAuthCenter(context) {
  await context.route(`${SSO_ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname !== '/authorize') {
      await route.fulfill({ status: 404, contentType: 'text/plain; charset=utf-8', body: 'mock 认证中心没有这一页' })
      return
    }
    const redirect = url.searchParams.get('redirect_uri')
    if (redirect === null) {
      await route.fulfill({ status: 400, contentType: 'text/plain; charset=utf-8', body: '缺少 redirect_uri' })
      return
    }
    const code = await mintCode()
    const target = new URL(redirect)
    target.searchParams.set('sso_code', code)
    const state = url.searchParams.get('state')
    if (state !== null) target.searchParams.set('state', state)
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      headers: { 'cache-control': 'no-store' },
      body: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>WildAccount 授权</title></head>
<body><h1>授权 Tupor 访问你的账号</h1><p>应用：<strong>${url.searchParams.get('client_id') ?? '未知'}</strong></p>
<form method="get" action="${target.origin}${target.pathname}">
<input type="hidden" name="sso_code" value="${code}">${state === null ? '' : `<input type="hidden" name="state" value="${state}">`}
<button type="submit">同意并继续</button></form></body></html>`,
    })
  })
}

async function login(page) {
  await page.goto('/today')
  await page.getByRole('button', { name: '用 WildAccount 登录' }).click()
  await page.getByRole('button', { name: '同意并继续' }).click()
  await page.waitForURL(/\/auth\/callback\?sso_code=/)
  await page.getByText('检测到授权码，是否用它登录？').waitFor()
  await page.getByRole('button', { name: '用这个账号登录' }).click()
  await page.getByRole('heading', { name: '今日' }).waitFor()
}

// ---------------------------------------------------------------------------
// 种子数据：每一档视口都自己造一份（新上下文 = 新 IndexedDB），
// 覆盖"长中文标题 / 不可断长串 / 标签 / 截止日 / 已完成 / 回收站 / 清单"这几类真实内容。
// ---------------------------------------------------------------------------
async function seed(page, tag) {
  // 判据用"行数变多"而不是按标题找：`parseQuickAdd` 会把「今天/明天」这类词从标题里吃掉，
  // 拿输入原文去 getByText 会等一个永远不会出现的字符串（这一步的失败信息会骗人）。
  const add = async (text) => {
    const box = page.getByLabel('添加任务')
    const before = await page.locator('.task').count()
    await box.fill(text)
    await box.press('Enter')
    await page.waitForFunction((n) => document.querySelectorAll('.task').length > n, before, { timeout: 10_000 })
  }

  await page.goto('/inbox')
  await page.getByRole('heading', { name: '收集箱' }).waitFor()
  const longCjk = `${tag} ` + '这是一个特别长的任务标题，用来检查手机端的换行与溢出'.repeat(2)
  const longToken = `${tag} https://example.com/${'a'.repeat(150)}`
  const todayTitle = `${tag} 今天要做的事 #审计标签 !3`
  const doneTitle = `${tag} 明天开会`
  const trashTitle = `${tag} 待删除的一行`

  await add(longCjk)
  await add(longToken)
  await add(todayTitle)
  await add(doneTitle)
  await add(trashTitle)

  // 删一条：回收站那一屏才有行可量（回收站的数据源是服务器，必须真删）。
  // 交互一律按行序取（插入序 = 行序），不按标题 —— 见上面 `add()` 的理由。
  await page.locator('.task').nth(4).locator('.title').click()
  const dialog = page.getByRole('dialog', { name: '编辑任务' })
  await dialog.waitFor()
  // 载体清单 id：归档清单在抽屉里露出禁用兜底项（`ListSelect.vue` 的 `data-list-fallback`）。
  const listId = await dialog.locator('[data-list-fallback]').first().getAttribute('value')
  await dialog.locator('[data-action="delete"]').click()
  await dialog.waitFor({ state: 'detached' })

  // 完成一条：今日的「已完成」段、统计的柱状图才有内容可量。删除之后它变成最后一行。
  await page.locator('.task').nth(3).getByRole('checkbox').click()
  await page.waitForTimeout(150)

  // 标签视图：再建一个标签（顺带把「新建标签」那颗按钮与输入框跑一遍）。
  await page.goto('/tags')
  await page.getByRole('heading', { name: '标签' }).waitFor()
  await page.locator('[data-action="new-tag"]').click()
  const nameBox = page.locator('[data-field="tag-name"]')
  await nameBox.fill('审计标签2')
  await nameBox.press('Enter')
  await page.locator('[data-tag]').first().waitFor()

  return { listId, longCjk, longToken, doneTitle }
}

// ---------------------------------------------------------------------------
// 浏览器内的一次采集：所有"实测值"都在这一发里取完（一条 evaluate，避免逐元素往返）。
// 返回值只放候选事实，严重度与文案由 Node 侧决定。
// ---------------------------------------------------------------------------
function collectInPage(arg) {
  const MAX = arg.max
  const vw = window.innerWidth
  const vh = window.innerHeight
  // `scope`：只量某个弹层内部（抽屉/编辑器/键位表）。这一档不量遮挡与视口底部
  // （弹层自己就盖在内容上，那一量全是假红），越界判据也换成"相对弹层自身"。
  const scopeEl = arg.scope === null ? null : document.querySelector(arg.scope)
  if (arg.scope !== null && scopeEl === null) return { missing: true }
  const out = {
    doc: { innerWidth: vw, innerHeight: vh, scrollWidth: document.documentElement.scrollWidth, bodyScrollWidth: document.body.scrollWidth },
    mainScroll: null,
    counts: { elements: 0, interactive: 0, inputs: 0 },
    outOfBounds: [],
    touch: [],
    inputFont: [],
    clipped: [],
    occluded: [],
    bottomHits: [],
  }

  const textOf = (el) => (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 48)

  const pathOf = (el) => {
    const bits = []
    let cur = el
    let guard = 0
    while (cur !== null && cur.nodeType === 1 && guard < 8) {
      guard += 1
      let part = cur.tagName.toLowerCase()
      if (cur.id !== '') part += `#${cur.id}`
      const dt = cur.getAttribute('data-test')
      if (dt !== null) part += `[data-test="${dt}"]`
      else {
        const cls = [...cur.classList].filter((c) => !c.startsWith('data-v-')).slice(0, 3)
        if (cls.length > 0) part += `.${cls.join('.')}`
        const act = cur.getAttribute('data-action')
        if (act !== null) part += `[data-action="${act}"]`
      }
      bits.unshift(part)
      if (cur.id !== '') break
      cur = cur.parentElement
    }
    return bits.join(' > ')
  }

  const styleOf = (el) => getComputedStyle(el)
  const isVisible = (el) => {
    const cs = styleOf(el)
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false
    const r = el.getBoundingClientRect()
    return r.width >= 1 && r.height >= 1
  }
  const isDecorative = (el) => el.closest('[aria-hidden="true"]') !== null

  const main = scopeEl === null ? (document.querySelector('main.content') ?? document.querySelector('.content')) : null
  if (main !== null) {
    out.mainScroll = {
      selector: pathOf(main),
      clientWidth: main.clientWidth,
      scrollWidth: main.scrollWidth,
      clientHeight: main.clientHeight,
      scrollHeight: main.scrollHeight,
    }
  }

  const push = (list, item) => { if (list.length < MAX) list.push(item) }

  /** 找最近的滚动/裁剪祖先（不含自己）。 */
  const scrollAncestor = (el) => {
    let p = el.parentElement
    while (p !== null && p !== document.documentElement) {
      const cs = styleOf(p)
      if (/(auto|scroll|hidden)/.test(`${cs.overflowX} ${cs.overflowY}`)) return p
      p = p.parentElement
    }
    return null
  }

  /**
   * 元素是否被某个滚动祖先裁掉了一部分。
   *
   * 为什么要这一格：侧栏的 `.side-scroll`、主区 `.content` 都是滚动容器，滚到中间时"最后一行"
   * 的矩形仍然落在视口里、但已经出了容器的可见框 —— 这时 `elementFromPoint` 命中的是容器后面的
   * 兄弟节点（`.me`、顶栏），那不是"被遮挡"，是"还没滚到"。少了这一句，遮挡那一族会假红成片。
   */
  const clippedByScroll = (el) => {
    const r = el.getBoundingClientRect()
    let p = el.parentElement
    while (p !== null && p !== document.body) {
      const cs = styleOf(p)
      if (/(auto|scroll|hidden)/.test(`${cs.overflowX} ${cs.overflowY}`)) {
        const pr = p.getBoundingClientRect()
        if (r.top < pr.top - 1 || r.bottom > pr.bottom + 1 || r.left < pr.left - 1 || r.right > pr.right + 1) return true
      }
      p = p.parentElement
    }
    return false
  }

  const all = scopeEl === null ? document.querySelectorAll('body *') : scopeEl.querySelectorAll('*')
  out.counts.elements = all.length

  // ① 越界：只报"主滚动区之内"的元素。滚动容器（.editor / 抽屉）内部的越界由容器自己的
  //    scrollWidth 接住（那些元素被容器裁掉，不构成文档级横向溢出）；scoped 那一档改判"相对弹层"。
  const scopeRect = scopeEl === null ? null : scopeEl.getBoundingClientRect()
  for (const el of all) {
    if (isDecorative(el) || !isVisible(el)) continue
    const cs = styleOf(el)
    if (cs.position === 'fixed' || cs.position === 'sticky') continue
    const r = el.getBoundingClientRect()
    if (scopeRect !== null) {
      if (r.right <= scopeRect.right + 1 && r.left >= scopeRect.left - 1) continue
      push(out.outOfBounds, {
        selector: pathOf(el), text: textOf(el), tag: el.tagName.toLowerCase(),
        left: Math.round((r.left - scopeRect.left) * 10) / 10, right: Math.round((r.right - scopeRect.left) * 10) / 10, width: Math.round(r.width * 10) / 10,
        boundary: `弹层宽 ${String(Math.round(scopeRect.width))}px`,
      })
      continue
    }
    if (r.right <= vw + 1 && r.left >= -1) continue
    const sc = scrollAncestor(el)
    if (sc !== null && sc !== main) continue
    push(out.outOfBounds, {
      selector: pathOf(el), text: textOf(el), tag: el.tagName.toLowerCase(),
      left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, width: Math.round(r.width * 10) / 10,
      boundary: `视口 ${String(vw)}px`,
    })
  }

  // ② 触摸目标：勾选框/单选框的"有效点击面"是包着它的 <label>（点标签名也会勾上）。
  const TOUCH = 'button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="switch"], [role="checkbox"]'
  const targetOf = (el) => {
    const type = el.getAttribute('type')
    if ((type === 'checkbox' || type === 'radio') && el.closest('label') !== null) return el.closest('label')
    return el
  }
  const seenTargets = new Set()
  const touchRoot = scopeEl === null ? document : scopeEl
  for (const el of touchRoot.querySelectorAll(TOUCH)) {
    const type = el.getAttribute('type')
    if (type === 'hidden') continue
    const t = targetOf(el)
    if (seenTargets.has(t) || isDecorative(t) || !isVisible(t)) continue
    seenTargets.add(t)
    const r = t.getBoundingClientRect()
    const cs = styleOf(t)
    if (cs.pointerEvents === 'none') continue
    out.counts.interactive += 1
    const minEdge = Math.min(r.width, r.height)
    if (minEdge >= 44) continue
    push(out.touch, {
      selector: pathOf(t), text: textOf(t), tag: t.tagName.toLowerCase(),
      type: type ?? '', width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10,
      minEdge: Math.round(minEdge * 10) / 10,
    })
  }

  // ③ 移动端输入框字号 < 16px：iOS Safari 聚焦时会整页放大。
  const SKIP_FONT_TYPES = new Set(['checkbox', 'radio', 'range', 'hidden', 'file', 'color', 'button', 'submit', 'reset', 'image'])
  for (const el of touchRoot.querySelectorAll('input, select, textarea')) {
    const type = (el.getAttribute('type') ?? '').toLowerCase()
    if (SKIP_FONT_TYPES.has(type)) continue
    if (isDecorative(el) || !isVisible(el)) continue
    out.counts.inputs += 1
    const fs = Number.parseFloat(styleOf(el).fontSize)
    if (!(fs < 16)) continue
    push(out.inputFont, {
      selector: pathOf(el), text: textOf(el), tag: el.tagName.toLowerCase(), type,
      fontSize: Math.round(fs * 100) / 100,
    })
  }

  // ④ 文字被裁切/溢出：自身是裁剪盒（overflow 非 visible）且 scrollWidth 超出 clientWidth。
  //    主滚动区本身排除在外 —— 它的横向溢出由 ① 的 `main-h-scroll` 单独报，别记两遍。
  for (const el of all) {
    if (isDecorative(el) || !isVisible(el)) continue
    if (el === main) continue
    const cs = styleOf(el)
    if (cs.overflowX === 'visible') continue
    if (el.scrollWidth <= el.clientWidth + 1) continue
    push(out.clipped, {
      selector: pathOf(el), text: textOf(el), tag: el.tagName.toLowerCase(),
      scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
      overflowX: cs.overflowX, textOverflow: cs.textOverflow,
    })
  }

  // ⑤ 遮挡：可点元素的中心点命中的是不是它自己（或其子/祖先）。
  //    scoped 那一档（弹层内部）不量这一族：弹层本来就盖在内容上，量出来全是"被自己盖住"。
  const INTERACTIVE = 'button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="gridcell"], .task .title'
  const seenOcclusion = new Set()
  if (scopeEl === null) for (const el of document.querySelectorAll(INTERACTIVE)) {
    const t = targetOf(el)
    if (seenOcclusion.has(t) || isDecorative(t) || !isVisible(t)) continue
    seenOcclusion.add(t)
    if (clippedByScroll(t)) continue
    const r = t.getBoundingClientRect()
    const cx = r.left + r.width / 2
    const cy = r.top + r.height / 2
    if (cx < 0 || cy < 0 || cx > vw || cy > vh) continue
    // 只量"完整落在视口里"的那一批：被滚动裁掉一半的元素谈不到"被谁挡住"。
    if (r.top < -1 || r.left < -1 || r.bottom > vh + 1 || r.right > vw + 1) continue
    const hit = document.elementFromPoint(cx, cy)
    if (hit === null) continue
    if (t.contains(hit) || hit.contains(t)) continue
    push(out.occluded, { selector: pathOf(t), text: textOf(t), hit: pathOf(hit) })
  }

  // ⑥ 视口底部取样：命中的元素是不是被一条固定/粘性层盖着（底栏/抽屉/浮层）。
  if (scopeEl === null) for (const x of [vw / 2, vw / 4, (vw * 3) / 4]) {
    for (const y of [vh - 2, vh - 24]) {
      const hit = document.elementFromPoint(x, y)
      if (hit === null) continue
      let p = hit
      let cover = null
      while (p !== null && p !== document.documentElement && p !== document.body) {
        const cs = styleOf(p)
        if (cs.position === 'fixed' || cs.position === 'sticky') { cover = p; break }
        p = p.parentElement
      }
      out.bottomHits.push({
        x: Math.round(x), y: Math.round(y),
        hit: pathOf(hit),
        cover: cover === null ? null : pathOf(cover),
      })
    }
  }

  return out
}

// ---------------------------------------------------------------------------
// 弹层实测（抽屉 / 任务编辑器 / 快速添加详情 / 键位表）
// ---------------------------------------------------------------------------
async function measureBox(page, rootSel, closeSel) {
  return page.evaluate(({ rootSel, closeSel }) => {
    const root = document.querySelector(rootSel)
    if (root === null) return { missing: true }
    const r = root.getBoundingClientRect()
    const cs = getComputedStyle(root)
    const close = closeSel === null ? null : document.querySelector(closeSel)
    let closeInfo = null
    if (close !== null) {
      const cr = close.getBoundingClientRect()
      const cx = cr.left + cr.width / 2
      const cy = cr.top + cr.height / 2
      const hit = document.elementFromPoint(cx, cy)
      closeInfo = {
        rect: { top: cr.top, bottom: cr.bottom, left: cr.left, right: cr.right, width: cr.width, height: cr.height },
        inViewport: cr.top >= -1 && cr.left >= -1 && cr.bottom <= window.innerHeight + 1 && cr.right <= window.innerWidth + 1,
        hitSelf: hit !== null && (hit === close || close.contains(hit)),
        hit: hit === null ? null : `${hit.tagName.toLowerCase()}.${[...hit.classList].join('.')}`,
      }
    }
    return {
      missing: false,
      rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height },
      scroll: { scrollHeight: root.scrollHeight, clientHeight: root.clientHeight, scrollWidth: root.scrollWidth, clientWidth: root.clientWidth },
      overflowX: cs.overflowX,
      overflowY: cs.overflowY,
      close: closeInfo,
    }
  }, { rootSel, closeSel })
}

// ---------------------------------------------------------------------------
// 严重度与中文标签
// ---------------------------------------------------------------------------
const CHECK_TEXT = {
  'doc-overflow': '文档横向溢出',
  'main-h-scroll': '主滚动区横向溢出',
  'out-of-bounds': '元素越界',
  'touch-target': '触摸目标 < 44px',
  'input-font': '输入框字号 < 16px（iOS 聚焦会放大）',
  'text-clipped': '文字被裁切/溢出',
  'text-ellipsis': '文字被省略号截断',
  'occluded': '可点内容被遮挡',
  'bottom-cover': '视口底部被固定层覆盖',
  'overlay': '弹层超出视口 / 关闭按钮不可见',
  'page-error': '页面未捕获异常',
  'route-missing': '路由没渲染出来',
}

const SEVERITY_TEXT = { high: '高', medium: '中', low: '低' }
const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 }

const issues = []
const states = []

function addIssue(issue) {
  issues.push({
    id: `${issue.check}|${issue.viewport}|${issue.route}|${issue.selector ?? ''}`,
    ...issue,
  })
}

// ---------------------------------------------------------------------------
// 单状态审计
// ---------------------------------------------------------------------------
async function auditState(page, meta, scope = null) {
  const raw = await page.evaluate(collectInPage, { max: 30, scope })
  if (raw.missing === true) {
    addIssue({ severity: 'high', check: 'route-missing', ...meta, selector: scope, detail: `${String(scope)} 没有渲染出来` })
    return
  }
  states.push({ ...meta, counts: raw.counts })

  if (raw.doc.scrollWidth > raw.doc.innerWidth + 1) {
    addIssue({
      severity: 'high', check: 'doc-overflow', ...meta,
      selector: 'html', detail: `documentElement.scrollWidth=${String(raw.doc.scrollWidth)} > innerWidth=${String(raw.doc.innerWidth)}`,
      value: raw.doc,
    })
  }
  if (raw.mainScroll !== null && raw.mainScroll.scrollWidth > raw.mainScroll.clientWidth + 1) {
    addIssue({
      severity: 'high', check: 'main-h-scroll', ...meta,
      selector: raw.mainScroll.selector,
      detail: `scrollWidth=${String(raw.mainScroll.scrollWidth)} > clientWidth=${String(raw.mainScroll.clientWidth)}`,
      value: raw.mainScroll,
    })
  }
  for (const item of raw.outOfBounds) {
    addIssue({
      severity: 'high', check: 'out-of-bounds', ...meta,
      selector: item.selector, text: item.text,
      detail: item.left < -1 ? `左缘 ${String(item.left)}px < 0（${String(item.boundary)}）` : `右缘 ${String(item.right)}px > ${String(item.boundary)}`,
      value: item,
    })
  }
  for (const item of raw.touch) {
    addIssue({
      severity: 'medium', check: 'touch-target', ...meta,
      selector: item.selector, text: item.text,
      detail: `${String(item.width)}×${String(item.height)}（最短边 ${String(item.minEdge)}px < 44px）`,
      value: item,
    })
  }
  for (const item of raw.inputFont) {
    addIssue({
      severity: 'medium', check: 'input-font', ...meta,
      selector: item.selector, text: item.text,
      detail: `font-size=${String(item.fontSize)}px < 16px（type=${item.type === '' ? 'text' : item.type}）`,
      value: item,
    })
  }
  for (const item of raw.clipped) {
    const ellipsis = item.textOverflow === 'ellipsis'
    addIssue({
      severity: ellipsis ? 'low' : 'medium', check: ellipsis ? 'text-ellipsis' : 'text-clipped', ...meta,
      selector: item.selector, text: item.text,
      detail: `scrollWidth=${String(item.scrollWidth)} > clientWidth=${String(item.clientWidth)}（overflow-x: ${item.overflowX}${ellipsis ? '，ellipsis' : ''}）`,
      value: item,
    })
  }
  for (const item of raw.occluded) {
    addIssue({
      severity: 'high', check: 'occluded', ...meta,
      selector: item.selector, text: item.text,
      detail: `中心点命中的是 ${item.hit}`,
      value: item,
    })
  }
  for (const item of raw.bottomHits) {
    if (item.cover === null) continue
    addIssue({
      severity: 'high', check: 'bottom-cover', ...meta,
      selector: item.cover, text: item.hit,
      detail: `视口底部取样点 (${String(item.x)}, ${String(item.y)}) 被固定/粘性层盖住`,
      value: item,
    })
  }
}

/** 弹层：高度/横向滚动/关闭按钮三件。`expectInViewport` 为假时只断"不横向溢出 + 关闭按钮可点"。 */
async function auditOverlay(page, meta, rootSel, closeSel, label) {
  const box = await measureBox(page, rootSel, closeSel)
  if (box.missing === true) {
    addIssue({ severity: 'high', check: 'overlay', ...meta, selector: rootSel, detail: `${label}没有渲染出来` })
    return
  }
  const vh = await page.evaluate(() => window.innerHeight)
  const vw = await page.evaluate(() => window.innerWidth)
  const overflowsY = box.rect.top < -1 || box.rect.bottom > vh + 1
  const overflowsX = box.rect.left < -1 || box.rect.right > vw + 1
  if (overflowsY || overflowsX) {
    addIssue({
      severity: 'high', check: 'overlay', ...meta, selector: rootSel,
      detail: `${label}超出视口：top=${String(Math.round(box.rect.top))} bottom=${String(Math.round(box.rect.bottom))} left=${String(Math.round(box.rect.left))} right=${String(Math.round(box.rect.right))}（视口 ${String(vw)}×${String(vh)}）`,
      value: box,
    })
  }
  if (box.scroll.scrollWidth > box.scroll.clientWidth + 1) {
    addIssue({
      severity: 'high', check: 'overlay', ...meta, selector: rootSel,
      detail: `${label}内部横向溢出：scrollWidth=${String(box.scroll.scrollWidth)} > clientWidth=${String(box.scroll.clientWidth)}（overflow-x: ${box.overflowX}）`,
      value: box,
    })
  }
  if (closeSel !== null && box.close !== null) {
    if (!box.close.inViewport || !box.close.hitSelf) {
      addIssue({
        severity: 'high', check: 'overlay', ...meta, selector: closeSel,
        detail: `${label}的关闭按钮不可用：inViewport=${String(box.close.inViewport)} hitSelf=${String(box.close.hitSelf)}（命中 ${String(box.close.hit)}）`,
        value: box.close,
      })
    }
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
const startedAt = new Date().toISOString()
let stack = null
let browser = null

try {
  stack = await startE2EStack()
  browser = await chromium.launch({ headless: true })

  for (const vp of VIEWPORTS) {
    console.log(`\n[audit] 视口 ${vp.name} …`)
    const context = await browser.newContext({
      baseURL: stack.appUrl,
      viewport: { width: vp.width, height: vp.height },
      isMobile: true,
      hasTouch: true,
      colorScheme: 'dark',
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
    })
    await installMockAuthCenter(context)
    const page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', (e) => { pageErrors.push(String(e)) })

    const meta = (route, phase) => ({ viewport: vp.name, route, phase })
    try {
      await login(page)
      const seeded = await seed(page, `审计${vp.name}`)
      const listId = seeded.listId
      if (listId === null || listId === '') throw new Error('种子数据没读出载体清单 id，/list/:id 那一屏无从审计')

      const steps = {
        '/today': [],
        '/inbox': [],
        '/list': [],
        '/tags': [{ label: '选中标签后', run: async () => { await page.locator('[data-tag]').first().click(); await page.locator('.task .title').first().waitFor() } }],
        '/calendar': [{ label: '选中一天后', run: async () => { await page.locator('[data-test="calendar-grid"] button[aria-current="date"]').click(); await page.locator('.day').waitFor() } }],
        '/stats': [],
        '/focus': [],
        '/search': [],
        '/trash': [],
        '/phone-setup': [],
        '/settings': [{ label: '展开 SMTP 后', run: async () => { await page.locator('[data-test="smtp-toggle"]').click(); await page.locator('[data-test="smtp-host"]').waitFor() } }],
      }

      for (const spec of SELECTED_ROUTES) {
        const path = spec.key === '/list' ? `/list/${listId}` : spec.key === '/search' ? '/search?q=%E5%AE%A1%E8%AE%A1' : spec.key
        const routeLabel = spec.key === '/list' ? `/list/:id` : spec.key
        await page.goto(path, { waitUntil: 'load' })
        await page.evaluate(() => document.fonts.ready)
        try {
          await page.locator('section.view h1').first().waitFor({ timeout: 10_000 })
        } catch {
          addIssue({ severity: 'high', check: 'route-missing', ...meta(routeLabel, '首屏'), selector: 'section.view h1', detail: '这一屏没有渲染出 h1（白屏或视图没挂上）' })
          continue
        }
        await page.waitForTimeout(120)
        await auditState(page, meta(routeLabel, '首屏'))

        for (const step of steps[spec.key] ?? []) {
          await step.run()
          await page.waitForTimeout(120)
          await auditState(page, meta(routeLabel, step.label))
        }
      }

      // ---- 弹层：抽屉 / 任务编辑器 / 快速添加详情 / 键位表（在收集箱那一屏上做，有行可点） ----
      await page.goto('/inbox')
      await page.locator('section.view h1').first().waitFor()

      // 抽屉只在窄断点（`max-width: 767px`）存在：844×390 那一档走的是桌面两栏，汉堡是 `display:none`。
      // 这不是缺陷（既有验收就是这么分的），所以那一档跳过抽屉、其余弹层照量。
      const burger = page.locator('[data-test="menu"]')
      if (await burger.isVisible()) {
        await burger.click()
        await page.locator('#app-drawer').waitFor()
        await auditOverlay(page, meta('/inbox', '抽屉'), '#app-drawer', null, '抽屉')
        // 抽屉内部的控件也要按同一把尺子量（它在路由巡检里是 display:none，只有这里量得到）。
        await auditState(page, meta('/inbox', '抽屉'), '#app-drawer')
        await page.keyboard.press('Escape')
        await page.locator('#app-drawer').waitFor({ state: 'detached' })
      }

      await page.locator('.task .title').first().click()
      const dialog = page.getByRole('dialog', { name: '编辑任务' })
      await dialog.waitFor()
      await auditOverlay(page, meta('/inbox', '任务编辑器'), '.editor', '.editor button[aria-label="关闭"]', '任务编辑器')
      // 编辑器里的输入格/下拉/日期控件是"只在这一层存在"的一批，触摸目标与字号必须在这里量。
      await auditState(page, meta('/inbox', '任务编辑器'), '.editor')
      // 滚到底：保存/删除那一行也得真的可点（关闭按钮在顶，底栏在另一头，两头都要量）。
      await page.locator('.editor').evaluate((el) => { el.scrollTop = el.scrollHeight })
      await page.waitForTimeout(80)
      const foot = await page.evaluate(() => {
        const btn = document.querySelector('.editor .foot button')
        if (btn === null) return { missing: true }
        const r = btn.getBoundingClientRect()
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        return { missing: false, top: r.top, bottom: r.bottom, inViewport: r.top >= -1 && r.bottom <= window.innerHeight + 1, hitSelf: hit !== null && (hit === btn || btn.contains(hit)) }
      })
      if (foot.missing !== true && (!foot.inViewport || !foot.hitSelf)) {
        addIssue({
          severity: 'high', check: 'overlay', ...meta('/inbox', '任务编辑器'),
          selector: '.editor .foot button', detail: `滚到底之后保存按钮不可用：inViewport=${String(foot.inViewport)} hitSelf=${String(foot.hitSelf)}`, value: foot,
        })
      }
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'detached' })

      const quick = page.locator('[data-test="quick-add"]')
      await quick.fill('审计详情面板')
      await page.locator('[data-test="quick-details-toggle"]').click()
      await page.locator('[data-test="quick-date"]').waitFor()
      await auditState(page, meta('/inbox', '快速添加详情'), '.quick')
      const details = await page.evaluate(() => {
        const box = document.querySelector('.quick .details')
        if (box === null) return { missing: true }
        const r = box.getBoundingClientRect()
        return { missing: false, left: r.left, right: r.right, width: r.width, viewport: window.innerWidth }
      })
      if (details.missing !== true && (details.right > details.viewport + 1 || details.left < -1)) {
        addIssue({
          severity: 'high', check: 'overlay', ...meta('/inbox', '快速添加详情'),
          selector: '.quick .details', detail: `详情面板右缘 ${String(Math.round(details.right))}px > 视口 ${String(details.viewport)}px`, value: details,
        })
      }
      await quick.fill('')

      await page.locator('section.view h1').first().click()
      await page.keyboard.press('?')
      await page.locator('.help').waitFor()
      await auditOverlay(page, meta('/inbox', '键位表'), '.help', '.help button[data-action="close-help"]', '键位表')
      await auditState(page, meta('/inbox', '键位表'), '.help')
      await page.keyboard.press('Escape')

      if (pageErrors.length > 0) {
        addIssue({
          severity: 'high', check: 'page-error', viewport: vp.name, route: '全局', phase: '汇总',
          selector: 'window', detail: pageErrors.slice(0, 3).join(' | '),
        })
      }
    } finally {
      await context.close()
    }
  }
} catch (e) {
  console.error('[audit] 审计没跑完：', e instanceof Error ? e.stack ?? e.message : e)
  process.exitCode = 1
} finally {
  if (browser !== null) await browser.close()
  if (stack !== null) await stack.close()
}

// ---------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------
if (states.length === 0) {
  console.error('[audit] 一个状态都没量到 —— 这一份"零问题"不算数')
  process.exit(1)
}

// 同一枚元素在多个状态里重复出现时只留一条（按 check+selector 去重，保留第一次的视口/路由）。
const deduped = []
const seenIds = new Set()
for (const issue of issues) {
  if (seenIds.has(issue.id)) continue
  seenIds.add(issue.id)
  deduped.push(issue)
}
deduped.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])

const summary = {
  states: states.length,
  elements: states.reduce((n, s) => n + (s.counts?.elements ?? 0), 0),
  interactive: states.reduce((n, s) => n + (s.counts?.interactive ?? 0), 0),
  inputs: states.reduce((n, s) => n + (s.counts?.inputs ?? 0), 0),
  total: deduped.length,
  high: deduped.filter((i) => i.severity === 'high').length,
  medium: deduped.filter((i) => i.severity === 'medium').length,
  low: deduped.filter((i) => i.severity === 'low').length,
  byCheck: {},
}
for (const issue of deduped) summary.byCheck[issue.check] = (summary.byCheck[issue.check] ?? 0) + 1

const payload = {
  tool: 'audit-mobile-ui',
  startedAt,
  finishedAt: new Date().toISOString(),
  git: gitShort,
  appUrl: stack?.appUrl ?? null,
  dist: DIST_INDEX,
  viewports: VIEWPORTS.map((v) => v.name),
  routes: SELECTED_ROUTES.map((r) => r.key),
  summary,
  issues: deduped,
  states,
}
mkdirSync(dirname(OUT_JSON), { recursive: true })
const jsonPath = resolve(argOf('json', OUT_JSON))
writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')

console.log('\n================ 手机端 UI 适配审计 ================')
for (const severity of ['high', 'medium', 'low']) {
  const group = deduped.filter((i) => i.severity === severity)
  console.log(`\n【${SEVERITY_TEXT[severity]}】${String(group.length)} 项`)
  for (const issue of group) {
    console.log(`  · ${CHECK_TEXT[issue.check] ?? issue.check} ｜ ${issue.viewport} ｜ ${issue.route}${issue.phase === '首屏' ? '' : `（${issue.phase}）`}`)
    console.log(`    ${issue.selector}`)
    if (issue.text !== undefined && issue.text !== '') console.log(`    文本：${issue.text}`)
    console.log(`    实测：${issue.detail}`)
  }
}
console.log('\n---------------------------------------------------')
console.log(`共量 ${String(summary.states)} 个状态 / ${String(summary.elements)} 个元素 / ${String(summary.interactive)} 个可点元素 / ${String(summary.inputs)} 个输入框`)
console.log(`问题合计 ${String(summary.total)}（高 ${String(summary.high)} / 中 ${String(summary.medium)} / 低 ${String(summary.low)}）`)
console.log(`JSON：${jsonPath}`)

if (summary.total > 0 && !REPORT_ONLY) {
  console.log('\n[audit] 有未处理的问题：退出码 1（只想看报告加 --report）')
  process.exitCode = 1
} else if (summary.total === 0) {
  console.log('\n[audit] 清单已清零')
}
