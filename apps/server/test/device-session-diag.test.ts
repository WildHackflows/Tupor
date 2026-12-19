import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { classifyDiag, diagSource } from '../../../tools/device-session-diag.mjs'

/**
 * `#28` 的另一半：把 `smoke-device-session` 那格红的时候打印的取证行**变成会自己分名的东西**。
 *
 * 为什么这份用例值得存在（三条都是本轮踩出来的）：
 * ① 那段表达式原先住在工具的 if 分支里，没设备就一行测不到 —— 而它恰好坏过一次：
 *   模板字面量里写 `/\s+/g` 会塌成 `/s+/g`，那句不是"压空白"，是**把证据里的字母 s 全删掉**。
 *   本文件下面那一发**真求值**（拿手搭的 stub 全局跑 `new Function`），所以这条有牙：把 `\\s` 写回 `\s` 就红。
 * ② 分类器是纯函数，五种病各一条，判据是"分到哪一句"而不是"有没有输出"。
 * ③ 最后一条是端到端：把求值出来的那枚对象直接喂给分类器 —— 表达式与分类器对"字段名"的约定
 *   必须两边一致，否则现场看到的会是"取证打得出、分名分不出"那种更坏的形状。
 */

const FACTS = { tokenKey: 'tupor.access_token', meUrl: 'http://127.0.0.1:4510/api/me', title: '设备会话冒烟 20261011' }

/**
 * 手搭一整套浏览器侧 stub，好让那段源码**在没有设备的机器上被真跑一遍**。
 * `healthy` 那一档把桥与库都喂成"好的"，为的是让分类器一路走到**渲染那一支** ——
 * 也就是 `#28` 缺的那几枚读数所在的位置；不喂 healthy 就只会停在"凭据断了"，测不到新东西。
 */
interface StubDom { innerText?: string; textContent: string; nodes?: number; ready?: string; vis?: string; path?: string }

function evaluateDiag(src: string, dom: StubDom, healthy = false) {
  const document = {
    body: { innerText: dom.innerText ?? dom.textContent, textContent: dom.textContent },
    querySelectorAll: () => ({ length: dom.nodes ?? 7 }),
    readyState: dom.ready ?? 'complete',
    visibilityState: dom.vis ?? 'visible',
  }
  const location = { pathname: dom.path ?? '/today' }
  const row = { title: '设备会话冒烟 20261011 · 别的标题' }
  const store = {
    TuporSecureStore: { get: async () => ({ value: 'e'.repeat(291) }) },
  }
  const window = healthy ? { Capacitor: { Plugins: store } } : {}
  const fetch = healthy
    ? async () => ({ status: 200 })
    : () => Promise.reject(new Error('no fetch in this stub'))
  const indexedDB = healthy
    ? {
        databases: async () => [{ name: 'tupor-1' }],
        open: () => {
          // 生成的代码是"先 open 再挂 onsuccess"，所以这一枚必须异步回调，不然永远等不到。
          const rq: { onsuccess?: () => void; onerror?: (e: unknown) => void; result: unknown } = {
            result: {
              objectStoreNames: { contains: () => true },
              transaction: () => ({
                objectStore: () => ({
                  getAll: () => {
                    const all: { result?: unknown[]; onsuccess?: () => void; onerror?: () => void } = {}
                    setTimeout(() => { all.result = [row]; all.onsuccess?.() }, 0)
                    return all
                  },
                }),
              }),
              close: () => undefined,
            },
          }
          setTimeout(() => rq.onsuccess?.(), 0)
          return rq
        },
      }
    : { databases: () => Promise.reject(new Error('no indexedDB in this stub')) }
  // 信任边界：这里的源码串**只**由 `diagSource(FACTS)` 用本文件里的常量生成，不接任何外部输入 ——
  // 用 new Function 是为了在没有设备/没有 DOM 引擎的机器上把那段浏览器代码**真编译一次**（否则它只在红的时候才暴露）。
  const fn = new Function('document', 'location', 'window', 'indexedDB', 'fetch', `return ${src}`)
  return fn(document, location, window, indexedDB, fetch) as Promise<string>
}

describe('classifyDiag：一句红要分得出是哪一支病', () => {
  it('① 凭据那一支：token 读不出来 vs 桥自己抛，是两种病', () => {
    expect(classifyDiag({ token: 'none' })).toContain('Keystore')
    expect(classifyDiag({ token: 'err:boom' })).toContain('桥断了')
  })

  it('② bearer / 会话：带 token 打 /api/me 不是 200 就轮不到界面说话', () => {
    const one = classifyDiag({ token: 'len:291', me: '401' })
    expect(one).toContain('bearer')
    expect(one).toContain('401')
  })

  it('③ 同步那一支：库空（pull 没触发）vs 库有行但没那条（合并口径），修法不同', () => {
    expect(classifyDiag({ token: 'len:291', me: '200', rows: 0 })).toContain('pull')
    expect(classifyDiag({ token: 'len:291', me: '200', rows: 3, has: false })).toContain('不是渲染')
    expect(classifyDiag({ token: 'len:291', me: '200', rows: 'err' })).toContain('IndexedDB')
  })

  it('④ 渲染那一支被拆成三种（这条就是 #28 缺的那几枚读数）', () => {
    const notPainted = classifyDiag({ token: 'len:291', me: '200', rows: 1, has: true, text: '', textContent: '设备会话冒烟 20261011 收集箱', nodes: 42, vis: 'hidden', ready: 'complete' })
    expect(notPainted).toContain('没绘制')
    expect(notPainted).toContain('visibilityState=hidden')
    const notMounted = classifyDiag({ token: 'len:291', me: '200', rows: 1, has: true, text: '', textContent: '', nodes: 0, ready: 'loading' })
    expect(notMounted).toContain('根本没挂载')
    const otherState = classifyDiag({ token: 'len:291', me: '200', rows: 1, has: true, text: '还没有任务', textContent: '还没有任务' })
    expect(otherState).toContain('渲染成了别的东西')
  })

  it('⑤ 五种病各给一句互不相同的话（同型判据：拿 Set 数，不许两句其实是一句）', () => {
    const lines = [
      classifyDiag({ token: 'none' }),
      classifyDiag({ token: 'err:x' }),
      classifyDiag({ token: 'len:1', me: '401' }),
      classifyDiag({ token: 'len:1', me: '200', rows: 0 }),
      classifyDiag({ token: 'len:1', me: '200', rows: 2, has: false }),
      classifyDiag({ token: 'len:1', me: '200', rows: 1, has: true, text: '', textContent: 'x', vis: 'hidden' }),
      classifyDiag({ token: 'len:1', me: '200', rows: 1, has: true, text: '', textContent: '' }),
      classifyDiag({ token: 'len:1', me: '200', rows: 1, has: true, text: 'y', textContent: 'y' }),
    ]
    expect(new Set(lines).size, `有两句病名撞了：\n${lines.join('\n')}`).toBe(lines.length)
  })
})

describe('diagSource：那段浏览器侧源码的形状与真求值', () => {
  const src = diagSource(FACTS)

  it('⑥ 正则里必须是 \\s —— 模板字面量会把它塌成 /s+/g（那个错已经在盘上活过一轮）', () => {
    expect(src, '压空白的那一枚必须是反斜杠 s，否则它删的是字母 s').toContain('/\\s+/g')
    expect(src, '出现 /s+/g 就是塌掉了').not.toMatch(/[^\\]\/s\+\/g/)
  })

  it('⑦ 四枚新读数都在源码里（少一枚，红的时候还是得分不清"没绘制"与"渲染断了"）', () => {
    for (const key of ['visibilityState', 'textContent', 'readyState', 'querySelectorAll']) {
      expect(src, `取证表达式里没有 ${key}`).toContain(key)
    }
  })

  it('⑧ 真求值一次：能 parse、字段齐、"DOM 有内容而 innerText 空"这一发必须落到"没绘制"', async () => {
    const raw = await evaluateDiag(src, { textContent: 'ses  sions', innerText: '', nodes: 42, vis: 'prerender' }, true)
    const d = JSON.parse(raw) as Record<string, unknown>
    expect(Object.keys(d)).toEqual(expect.arrayContaining(['path', 'token', 'me', 'rows', 'has', 'text', 'textContent', 'nodes', 'ready', 'vis']))
    expect(d.vis).toBe('prerender')
    // 塌掉的写法会把 'ses  sions' 变成 'te ion'；正确的写法只压空白。
    expect(d.textContent).toBe('ses sions')
    expect(classifyDiag(d, FACTS.title)).toContain('没绘制')
  })

  it('⑨ 桥与库都取不到时也要留下读数（catch 分支被真跑到，不是猜的）', async () => {
    const raw = await evaluateDiag(diagSource(FACTS), { textContent: 'x' }, false)
    const d = JSON.parse(raw) as Record<string, unknown>
    expect(d.token).toBe('none')
    expect(d.me).toBe('-')
    expect(d.rows).toBe('err')
    expect(classifyDiag(d)).toContain('Keystore')
  })

  it('⑩ 交进去的那三枚值原样出现在源码里（键名 / url / 标题各一枚，拼错就取不到东西）', () => {
    expect(src).toContain('"tupor.access_token"')
    expect(src).toContain('"http://127.0.0.1:4510/api/me"')
    expect(src).toContain(`"${FACTS.title}"`)
  })
})

describe('工具那一边：只剩一份取证，不许再各写一遍', () => {
  // 这一格是形状断言（读源码），它的**真执行同伴**是上面 ⑧⑨：那两发在 node 里把同一份源码编译跑过。
  // 为什么还要这一格：这轮之前，工具里那份内联表达式与测试里那份是两段文字，改了这段、忘了那段，
  // 现场就会变成"分类器有单测、而设备红的时候打的根本不是被测过的那段"。
  const tool = readFileSync(new URL('../../../tools/smoke-device-session.mjs', import.meta.url), 'utf8')
  const srcHere = diagSource(FACTS)

  it('⑪ 工具确实 import 了这两枚，并且只留一处取证源码', () => {
    expect(tool).toMatch(/import \{[^}]*\bdiagSource\b[^}]*\} from '\.\/device-session-diag\.mjs'/)
    expect(tool).toMatch(/classifyDiag/)
    expect(tool, '工具里又长出一段内联的 async IIFE 取证 —— 那份是测不到的').not.toMatch(/\(async \(\) => \{/)
  })

  it('⑫ 那枚塌掉的 /s+/g 不许回来（它删的是字母 s，不是空白）', () => {
    expect(tool, '工具里出现了没有反斜杠的 /s+/g').not.toMatch(/[^\\]\/s\+\/g/)
    expect(srcHere, '共享源码里出现了没有反斜杠的 /s+/g').not.toMatch(/[^\\]\/s\+\/g/)
  })
})
