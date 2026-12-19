import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { createMemoryHistory } from 'vue-router'
import App from '../src/App.vue'
import { createAppRouter } from '../src/router.js'
import { addList } from '../src/stores/data.js'
import { closeHelp, pendingFocusAdd, showHelp, takeFocusAdd } from '../src/stores/ui.js'
import {
  focusQuickAdd, isTypingTarget, resolveShortcut, runShortcut, SHORTCUTS, type KeyLike,
} from '../src/lib/shortcuts.js'
import { loginAndBootstrap, must } from './helpers/identity.js'
import { untilLanded } from './helpers/landed.js'

/**
 * P4 · 全局快捷键（specs/2026-10-03 §7）。
 *
 * 两层分开测：`resolveShortcut` 是纯函数（豁免规则全在这里，用例直接拼对象、不造事件）；
 * 挂到 `document` 上的那条监听与跳转/焦点要真挂外壳测（焦点只在全局才有意义）。
 */

const key = (over: Partial<KeyLike> = {}): KeyLike => ({ key: 'n', ctrlKey: false, metaKey: false, altKey: false, target: null, ...over })

describe('resolveShortcut：认哪些键', () => {
  it('键位表里列的每一条都真的能触发（表与实现不许两张皮）', () => {
    expect(resolveShortcut(key({ key: 'n' }))).toBe('focus-add')
    expect(resolveShortcut(key({ key: '/' }))).toBe('search')
    expect(resolveShortcut(key({ key: 'k', ctrlKey: true }))).toBe('search')
    expect(resolveShortcut(key({ key: 'K', metaKey: true }))).toBe('search')
    expect(resolveShortcut(key({ key: '?' }))).toBe('help')
    expect(resolveShortcut(key({ key: 'Escape' }))).toBe('close-help')
    expect(['1', '2', '3', '4', '5', '6', '7', '8'].map((d) => resolveShortcut(key({ key: d })))).toEqual(
      ['today', 'inbox', 'tags', 'trash', 'settings', 'calendar', 'stats', 'pomodoro'])
    // 数字位加一格就要同步这张表：`SHORTCUTS` 里那一行写的就是 1..8，两边对不上时上面两条必红一条。
  })
  it('大写锁 / Shift 不影响字母键（N 与 ? 都是 Shift 出来的）', () => {
    expect(resolveShortcut(key({ key: 'N' }))).toBe('focus-add')
    expect(resolveShortcut(key({ key: '?' }))).toBe('help')
  })
  it('带修饰键一律放过，只有 Ctrl/⌘+K 例外（Ctrl+S、⌘R 留给宿主）', () => {
    expect(resolveShortcut(key({ key: 's', ctrlKey: true }))).toBeNull()
    expect(resolveShortcut(key({ key: 'r', metaKey: true }))).toBeNull()
    expect(resolveShortcut(key({ key: 'n', ctrlKey: true }))).toBeNull()
    expect(resolveShortcut(key({ key: 'k', altKey: true, ctrlKey: true }))).toBeNull()
    expect(resolveShortcut(key({ key: '1', ctrlKey: true }))).toBeNull()
  })
  it('认不出的键交回 null（调用方因此不会 preventDefault）', () => {
    // `'8'` 从这一格里出去了：P4 第五批把它绑给了专注那一屏，认得它的键不该在这里被当成噪声。
    // 仍然留在名单里的是 '9' / '0' —— 数字位只到 8，多出来的那两位必须放过给宿主。
    for (const k of ['x', '9', '0', 'Enter', 'Tab', 'ArrowDown', ' ']) expect(resolveShortcut(key({ key: k })), k).toBeNull()
  })

  /**
   * 表与实现不许两张皮的**那一格**（原来只在注释里说着）：
   * 键位表上写着的数字位，必须与 `resolveShortcut` 真的认得的数字位同一批、同一序。
   * f16 的证据：把那一行改回 `1..7` 而实现认到 8，除了这一格没有第二格会红 ——
   * 浮层那条用例遍历的是 `SHORTCUTS` 自己，两边一起改它永远绿。
   */
  it('键位表那一行的数字与实现认得的数字位一格不差', () => {
    const row = must(SHORTCUTS.find((r) => /^\d+( \d+)*$/.test(r.keys)), '那一行数字键')
    const listed = row.keys.split(' ')
    const real = [...'0123456789'].filter((d) => resolveShortcut(key({ key: d })) !== null)
    expect(listed, '表上写的数字位与实现认的必须同一批').toEqual(real)
  })
})

describe('resolveShortcut：三条豁免', () => {
  it('输入控件里不劫持（input / textarea / select）', () => {
    for (const tag of ['input', 'textarea', 'select'] as const) {
      const el = document.createElement(tag)
      expect(resolveShortcut(key({ target: el })), tag).toBeNull()
      expect(isTypingTarget(el), tag).toBe(true)
    }
  })
  it('contenteditable 也算"正在打字"（判属性而不是判 isContentEditable：后者 jsdom 不实现，用例就会假绿）', () => {
    const el = document.createElement('div')
    el.setAttribute('contenteditable', 'true')
    expect(isTypingTarget(el)).toBe(true)
    expect(resolveShortcut(key({ target: el }))).toBeNull()

    el.setAttribute('contenteditable', '')
    expect(isTypingTarget(el), '空值就是真值').toBe(true)

    el.setAttribute('contenteditable', 'false')
    expect(isTypingTarget(el), '显式关掉的那一块不算打字').toBe(false)
    expect(resolveShortcut(key({ target: el }))).toBe('focus-add')

    const plain = document.createElement('div')
    expect(isTypingTarget(plain)).toBe(false)
    expect(isTypingTarget(document)).toBe(false)
    expect(isTypingTarget(null)).toBe(false)
  })
  it('中文输入法组合中不劫持（R36-4 同一条）', () => {
    expect(resolveShortcut(key({ isComposing: true }))).toBeNull()
    expect(resolveShortcut(key({ key: '?', isComposing: true }))).toBeNull()
  })
})

describe('runShortcut：跳转与焦点', () => {
  const pushed: string[] = []
  const router = { push: async (path: string): Promise<void> => { pushed.push(path) } }
  beforeEach(() => { pushed.length = 0 })

  it('数字键各去一屏，搜索去 /search（P4 新增的三屏也在这一张表里）', async () => {
    await runShortcut('today', router)
    await runShortcut('inbox', router)
    await runShortcut('tags', router)
    await runShortcut('trash', router)
    await runShortcut('settings', router)
    await runShortcut('calendar', router)
    await runShortcut('stats', router)
    await runShortcut('pomodoro', router)
    await runShortcut('search', router)
    expect(pushed).toEqual(['/today', '/inbox', '/tags', '/trash', '/settings', '/calendar', '/stats', '/focus', '/search'])
  })
  it('help / close-help 不在这里做（那是浮层状态，不是跳转），交回 false', async () => {
    expect(await runShortcut('help', router)).toBe(false)
    expect(await runShortcut('close-help', router)).toBe(false)
    expect(pushed).toEqual([])
  })
  it('focus-add：当前屏有输入口就聚焦它，一屏都不跳', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const input = document.createElement('input')
    input.setAttribute('data-test', 'quick-add')
    host.append(input)

    expect(await runShortcut('focus-add', router)).toBe(true)
    expect(pushed, '能直接聚焦就不该把用户从他在看的那一屏带走').toEqual([])
    expect(document.activeElement).toBe(input)

    host.remove()
  })
  it('focus-add：输入口在但焦点落不上（正在提交的忙态把它禁用了）→ 老实说没聚焦', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const input = document.createElement('input')
    input.setAttribute('data-test', 'quick-add')
    input.disabled = true
    host.append(input)

    expect(focusQuickAdd(), '只看 querySelector 拿到没拿到就会假绿：禁用元素的 focus() 什么也不做').toBe(false)
    host.remove()
  })

  it('focus-add：这一屏没有输入口时登记待聚焦 + 跳今日（不在 DOM 上赌运气）', async () => {
    expect(focusQuickAdd()).toBe(false)
    expect(await runShortcut('focus-add', router)).toBe(true)
    expect(pushed).toEqual(['/today'])
    expect(pendingFocusAdd.value, '输入口还没出现时把请求登记下来，由它挂载时自己兑现').toBe(true)
    expect(takeFocusAdd()).toBe(true)
    expect(takeFocusAdd(), '取完就归位：第二次挂载不许莫名抢焦点').toBe(false)
  })
})

// —— 挂着外壳的那条 document 监听 ————————————————————————————
const settle = async (): Promise<void> => {
  // 视图是懒加载的：第一次进某一屏要等模块到位，轮数给足才不把"模块还没到"读成"快捷键没生效"。
  for (let i = 0; i < 20; i += 1) {
    await flushPromises()
    await new Promise((resolve) => { setTimeout(resolve, 0) })
  }
}

/**
 * `settle()` 那 20 轮只够把微任务与渲染推完，**不够等一发真动态 import**：
 * 数字键切的是懒加载路由，满载并跑那一轮里它先耗尽过（红的形状与"快捷键没生效"一字不差，单跑全绿）。
 * 所以那一格改用 `untilLanded`（墙上 2 秒预算），判据没变。第三处现场，前两处见 `helpers/landed.ts` 的注释。
 */
/** 在 `document` 上派一发真事件：监听就挂在那一层，`target` 是 document（不是打字那一格）。 */
const press = async (k: string, mod: { ctrl?: boolean; meta?: boolean } = {}): Promise<void> => {
  document.dispatchEvent(new KeyboardEvent('keydown', {
    key: k, bubbles: true, cancelable: true, ctrlKey: mod.ctrl ?? false, metaKey: mod.meta ?? false,
  }))
  await settle()
}

let w: VueWrapper | null = null

const bootShell = async (path: string): Promise<VueWrapper> => {
  const router = createAppRouter(createMemoryHistory())
  await router.push(path)
  w = mount(App, { global: { plugins: [router] }, attachTo: document.body })
  await settle()
  return w
}

beforeEach(async () => {
  await loginAndBootstrap('u1')
  closeHelp()
  pendingFocusAdd.value = false
  await addList('工作')
})

afterEach(() => {
  w?.unmount()
  w = null
  closeHelp()
  document.body.replaceChildren()
})

describe('外壳上的快捷键', () => {
  it('? 打开键位表，Esc 关掉（浮层内容就是那份 SHORTCUTS）', async () => {
    const shell = await bootShell('/today')
    expect(shell.find('[role="dialog"][aria-label="快捷键"]').exists()).toBe(false)

    await press('?')
    const dialog = shell.find('[role="dialog"][aria-label="快捷键"]')
    expect(dialog.exists(), '按 ? 之后浮层没出来').toBe(true)
    for (const row of SHORTCUTS) expect(dialog.text()).toContain(row.keys)

    await press('Escape')
    expect(shell.find('[role="dialog"][aria-label="快捷键"]').exists()).toBe(false)
    expect(showHelp.value).toBe(false)
  })

  it('数字键切屏：3 去标签、5 去设置', async () => {
    const shell = await bootShell('/today')
    await press('3')
    expect(await untilLanded(() => shell.find('h1').text(), '标签'), '按 3 该去标签').toBe('标签')
    await press('5')
    expect(await untilLanded(() => shell.find('h1').text(), '设置'), '按 5 该去设置').toBe('设置')
    expect(shell.text()).toContain('快捷键')
  })

  it('n 聚焦快速添加；站在没有输入口的标签页时先把人带去今日', async () => {
    await bootShell('/tags')
    await press('n')
    expect(must(document.activeElement, '焦点').getAttribute('data-test')).toBe('quick-add')
  })

  it('在输入框里按 n 就是打字：不跳转、不聚焦、什么都不发生', async () => {
    const shell = await bootShell('/today')
    const box = shell.find<HTMLInputElement>('[data-test="quick-add"]')
    box.element.focus()
    box.element.value = 'n'

    box.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }))
    await settle()

    expect(shell.find('h1').text(), '不该被快捷键劫持走').toBe('今日')
    expect(box.element.value).toBe('n')
    expect(document.activeElement).toBe(box.element)
  })

  it('认得出的键会被 preventDefault（? 是 Shift+/，不挡就撞进浏览器的快速查找）', async () => {
    await bootShell('/today')
    let prevented = false
    const guard = (e: Event): void => { prevented = e.defaultPrevented }
    document.addEventListener('keydown', guard)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true, cancelable: true }))
    await settle()
    document.removeEventListener('keydown', guard)
    expect(prevented, '认出的键却什么都没挡，等于让浏览器一起响应').toBe(true)
  })

  it('Ctrl+S 一类的组合键原样交回宿主（不许被 preventDefault 抢掉）', async () => {
    const shell = await bootShell('/today')
    let prevented = false
    const guard = (e: Event): void => { prevented = e.defaultPrevented }
    document.addEventListener('keydown', guard)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }))
    await settle()
    document.removeEventListener('keydown', guard)

    expect(prevented, '认不出的键不该 preventDefault').toBe(false)
    expect(shell.find('h1').text()).toBe('今日')
  })
})
