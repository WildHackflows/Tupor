import { requestFocusAdd } from '../stores/ui.js'

/**
 * 全局快捷键（specs/2026-10-03 §7）。P1 全站只有两处 `Enter` 与一处 `Esc`，这一格是欠项。
 *
 * 三条硬约束，逐条都有用例：
 * ① **输入控件里不劫持**：`input` / `textarea` / `select` / `contenteditable` 里按 `n` 就是打一个字母，
 *    按 `/` 就是写斜杠 —— 全站键位最典型的做坏方式就是把自己变成打字劫持。
 * ② **输入法组合中不劫持**（`isComposing`，与 `QuickAdd.vue:48` 同一条 R36-4）。
 * ③ **带修饰键不误触**：`Ctrl+S`、`⌘R` 这类留给宿主与浏览器；只有 `Ctrl/⌘+K` 是本站的键。
 *
 * `SHORTCUTS` 是**键位表的唯一来源**：帮助浮层与设置页渲染的都是它，两处各写一份迟早写出两种说法。
 */

export type ShortcutAction =
  | 'focus-add' | 'search' | 'today' | 'inbox' | 'tags' | 'calendar' | 'stats' | 'pomodoro' | 'trash' | 'settings' | 'help' | 'close-help'

export interface ShortcutRow { keys: string; what: string }

export const SHORTCUTS: readonly ShortcutRow[] = [
  { keys: 'N', what: '聚焦快速添加（当前屏没有输入口时先去今日）' },
  { keys: '/　或 Ctrl / ⌘ + K', what: '搜索' },
  { keys: '1 2 3 4 5 6 7 8', what: '今日 / 收集箱 / 标签 / 回收站 / 设置 / 日历 / 统计 / 专注' },
  { keys: '?', what: '打开或关掉这份键位表' },
  { keys: 'Esc', what: '关掉当前抽屉或这份键位表' },
]

const DIGIT_ROUTE: Record<string, ShortcutAction> = {
  '1': 'today', '2': 'inbox', '3': 'tags', '4': 'trash', '5': 'settings', '6': 'calendar', '7': 'stats', '8': 'pomodoro',
}
const ROUTE_OF: Partial<Record<ShortcutAction, string>> = {
  search: '/search', today: '/today', inbox: '/inbox', tags: '/tags', trash: '/trash', settings: '/settings',
  calendar: '/calendar', stats: '/stats', pomodoro: '/focus',
}
const FIELD_TAGS = ['INPUT', 'TEXTAREA', 'SELECT']

/** 事件的落点是不是"用户正在打字"的那一格。非元素目标（document / window）不算。 */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (el === null || typeof el.tagName !== 'string') return false
  if (FIELD_TAGS.includes(el.tagName)) return true
  // `contenteditable` 看属性而不是 `isContentEditable`：后者是浏览器的派生读数，
  // jsdom 不实现它（用例那一格就会假绿）。属性写 `'false'` 是"我在可编辑宿主里关掉这一块"，不算打字。
  const attr = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null
  return attr !== null && attr !== 'false'
}

/** 一条按键事件的最小形状（用例可以直接拼一个对象，不必造真事件）。 */
export interface KeyLike {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  isComposing?: boolean
  target: EventTarget | null
}

/** 认得出这一键就交回动作，认不出交回 `null`（调用方什么都不做，也绝不 `preventDefault`）。 */
export function resolveShortcut(e: KeyLike): ShortcutAction | null {
  if (e.isComposing === true) return null
  if (isTypingTarget(e.target)) return null
  // `Ctrl/⌘+K` 是唯一的组合键，必须排在"带修饰键一律放过"之前判掉。
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') return 'search'
  if (e.ctrlKey || e.metaKey || e.altKey) return null
  // 大小写都认：开着大写锁按 N 也是"新建"（`?` 是 Shift+/，`e.key` 直接就是 '?'）。
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key
  if (key === 'n') return 'focus-add'
  if (key === '/') return 'search'
  if (key === '?') return 'help'
  if (key === 'Escape') return 'close-help'
  return DIGIT_ROUTE[key] ?? null
}

/**
 * 聚焦主输入口。**焦点真的落上去了才算成功**（返回 `true`）：
 * 只看 `querySelector` 有没有拿到元素是不够的 —— 元素在但被禁用/隐藏时 `focus()` 什么也没发生，
 * 而调用方要根据这个布尔值决定"要不要先跳去今日再试一次"。
 */
export function focusQuickAdd(): boolean {
  const el = document.querySelector<HTMLInputElement>('[data-test="quick-add"]')
  if (el === null) return false
  el.focus()
  return document.activeElement === el
}

const focusSearchBox = (): void => {
  document.querySelector<HTMLInputElement>('[data-test="search-box"]')?.focus()
}

/** 只用到 `push` 这一件事：结构化类型让用例能喂一个替身，而不必造整台 `Router`。 */
export interface ShortcutRouter { push(path: string): Promise<unknown> }

/** 执行一个动作。`help` / `close-help` 由调用方（挂着浮层状态的那一层）自己接，这里只管跳转与焦点。 */
export async function runShortcut(action: ShortcutAction, router: ShortcutRouter): Promise<boolean> {
  const path = ROUTE_OF[action]
  if (path !== undefined) {
    await router.push(path)
    if (action === 'search') focusSearchBox()
    return true
  }
  if (action === 'focus-add') {
    if (focusQuickAdd()) return true
    // 这一屏没有输入口（标签页 / 搜索页 / 回收站）：登记一笔"待聚焦"再跳去今日 ——
    // 今日那一句 QuickAdd 要等视图自己的 `ensureInboxList()` 落库之后才渲染，跳完立刻查 DOM 有相当概率查不到。
    // 轮询等待等于把这一键交给渲染时序，登记请求则由输入口挂载那一刻自己兑现。
    requestFocusAdd()
    await router.push('/today')
    return true
  }
  return false
}
