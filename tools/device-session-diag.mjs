// `smoke-device-session` 那一格红的时候用的取证表达式 + 它的分类器（P3 欠账 `#28`，README §9.1 第 18 项）。
//
// 为什么要单独成一份（照 `tools/android-grids.mjs` 那一手）：取证表达式住在工具的一个 if 分支里，
// 没跑过设备就一行都测不到；而它恰好是本仓最容易坏的那类字符串 —— **模板字面量里写 `/\s+/g` 会塌成 `/s+/g`**
// （JS 在模板里把 `\s` 当未知转义消化成 `s`），于是那一句不是"把空白压成一个空格"，而是**把证据里的字母 s 全删掉**。
// 这个错已经在盘上待了一轮没人发现，因为读它的人只看"有没有那段文字"，而它只在红的时候才打印。
// 抽出来之后：分类器是纯函数（有单测），表达式本身可以在 jsdom 里真求值（另一层单测）。
//
// 四条读数各自把"红"切到哪一支，是这一份存在的理由：
//  · token  —— Keystore 有没有把凭据交出来（none / len:N / err:…）
//  · me     —— 拿那枚凭据真打 /api/me 的 HTTP 状态（bearer 或会话断在这里现形）
//  · rows/has —— IndexedDB 里有没有那条任务（有 = pull 到了；没有 = 冷启那轮 pull 没触发）
//  · text/childNodes/readyState/visibilityState —— **界面那一支再拆成三种**：
//      DOM 里根本没有内容（没挂载 / 停在别的屏）
//      DOM 有内容而 innerText 空（页面没被绘制：后台、被遮、WebView 暂停）
//      innerText 有内容但不含那条标题（渲染的是别的态：空态、加载态、列表被过滤）
'use strict'

/** 把空白压成一个空格。**注意**：这里必须是 `\\s` —— 这一串是要交给浏览器求值的源码文本。 */
const COLLAPSE = '.replace(/\\s+/g, " ")'

/**
 * 生成浏览器侧那段 async IIFE 的源码。
 * @param {{ tokenKey: string, meUrl: string, title: string, limit?: number }} facts
 * @returns {string} 可以直接交给 CDP `Runtime.evaluate(returnByValue)` 的表达式
 */
export function diagSource({ tokenKey, meUrl, title, limit = 200 }) {
  const q = (v) => JSON.stringify(String(v))
  return `(async () => {
  const out = { path: location.pathname, token: 'none', me: '-', rows: -1, has: false, text: '-', nodes: -1, ready: '-', vis: '-' }
  try {
    const P = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins['TuporSecureStore']
    const r = P ? await P.get({ key: ${q(tokenKey)} }) : null
    const tok = r && r.value
    out.token = tok ? 'len:' + String(tok.length) : 'none'
    if (tok) out.me = String((await fetch(${q(meUrl)}, { headers: { Authorization: 'Bearer ' + tok } })).status)
  } catch (e) { out.token = 'err:' + String((e && e.message) || e) }
  try {
    const dbs = await indexedDB.databases()
    const one = dbs.filter((d) => String(d.name).indexOf('tupor') === 0)[0]
    if (one) out.idb = await new Promise((done) => {
      const rq = indexedDB.open(one.name)
      rq.onerror = () => done({ err: String(rq.error) })
      rq.onsuccess = () => {
        const handle = rq.result
        if (!handle.objectStoreNames.contains('tasks')) { handle.close(); return done({ err: 'no-tasks-store' }) }
        const all = handle.transaction('tasks').objectStore('tasks').getAll()
        all.onsuccess = () => { handle.close(); done({ rows: (all.result || []).length, has: (all.result || []).some((t) => String(t && t.title).indexOf(${q(title)}) > -1) }) }
        all.onerror = () => { handle.close(); done({ err: 'getAll-failed' }) }
      }
    })
    if (out.idb && typeof out.idb === 'object') { out.rows = out.idb.rows; out.has = out.idb.has }
  } catch (e) { out.rows = 'err' }
  try {
    out.text = String(document.body.innerText || '')${COLLAPSE}.slice(0, ${String(limit)})
    out.textContent = String(document.body.textContent || '')${COLLAPSE}.slice(0, ${String(limit)})
    out.nodes = document.querySelectorAll('#app *').length
    out.ready = document.readyState
    out.vis = document.visibilityState
  } catch (e) { out.text = 'err:' + String((e && e.message) || e) }
  return JSON.stringify(out)
})()`
}

/**
 * 纯分类器：把那一行取证切成**一句病名**，让红自己点名，而不是留下"数据全在、页面不绘制"这种要人再猜的描述。
 * 顺序是有讲究的：先分凭据（token/me），再分同步（rows/has），最后才分渲染那一支（三种病各有各的修法）。
 * @param {Record<string, unknown>} d 已经 parse 过的取证对象
 * @param {string} [title] 那条任务标题，用来区分"渲染成别的态"
 * @returns {string} 一句病名 + 下一步
 */
export function classifyDiag(d, title = '') {
  const s = (v) => String(v ?? '')
  if (s(d.token) === 'none') return '凭据断了：Keystore 里读不出 access token（查 `TuporSecureStore` 那条桥与深链那一步有没有落盘）'
  if (s(d.token).startsWith('err')) return `桥断了：读 token 这一步自己抛了（${s(d.token)}）—— 先确认插件名与 cap sync 之后的原生注册`
  if (s(d.me) !== '200') return `bearer 或会话断了：带着那枚 token 打 /api/me 回 ${s(d.me)}（不是 200 就不是界面问题）`
  if (Number(d.rows) === -1 || s(d.rows) === 'err') return '本地库读不出来：IndexedDB 那一侧连库都开不了（与界面无关）'
  if (Number(d.rows) === 0) return '冷启没触发那一轮 pull：库是空的（凭据是好的，缺的是同步接线）'
  if (d.has === false) return `pull 到了库里但没有那条：库里 ${s(d.rows)} 行而找不到「${title}」—— 查合并口径/墓碑，不是渲染`
  const inner = s(d.text)
  const dom = s(d.textContent)
  if (inner === '' && dom !== '') {
    return `DOM 有内容而页面没绘制：textContent 有 ${String(dom.length)} 字、innerText 空、visibilityState=${s(d.vis)}、readyState=${s(d.ready)} —— 这一支是"屏幕没有被画"（后台/暂停/被遮），不是应用逻辑断了`
  }
  if (inner === '' && dom === '') {
    return `应用根本没挂载：#app 里 ${s(d.nodes)} 个元素、readyState=${s(d.ready)}、停在 ${s(d.path)} —— 这一支才要去看启动/路由`
  }
  return `渲染成了别的东西：屏幕上是「${inner}」（库里已经有那条），按 path=${s(d.path)} 与 nodes=${s(d.nodes)} 再细分是哪一屏`
}
