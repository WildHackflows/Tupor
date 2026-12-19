import { computed, ref, type ComputedRef } from 'vue'

/**
 * 安装提示（`beforeinstallprompt`）的三态（Task 21 / spec §9 的「装到桌面」那一格）。
 *
 * 四条口径，逐条都有用例守着（`apps/web/test/install-prompt.test.ts`）：
 * ① **事件没到达过就没有入口**。`canInstall` 只在浏览器真的递来那一发事件之后才为真，界面按它渲染按钮；
 *    摆一颗"点了没反应"的安装按钮比没有按钮糟 —— 用户会以为是自己手滑，而现场没有任何一句话能读出来。
 * ② **接不住的事件不算到达**：那一发事件对象上没有可调的 `prompt()`（别的浏览器、别的日子）时
 *    仍然留在第一态，并留一句 warn。"收到了事件"与"这一发我们点得动"是两件事。
 * ③ **一次事件只许用一次**：`prompt()` 调过之后把手上的事件对象放开（Chrome 对同一枚对象调第二次会抛），
 *    入口随之收回，界面上落的是 `accepted` / `dismissed` 那**两句不同的中文**之一。
 *    把这两句写成同一句是本格最贵的一种错：用户刚关掉提示却读到"已经装上了"。
 * ④ 读数只有这一份：`accepted`/`dismissed`/`failed` 三句话住在 `INSTALL_PROMPT_TEXT`，
 *    界面（设置页与顶栏各一处，两边都只念这一份）只读 `installMessage`，不许另抄一份。
 *
 * 为什么不 mock 整个 `window`：本层依赖的浏览器能力只有一件 ——「事件对象上有没有 `prompt()`」。
 * 于是测试侧 `window.dispatchEvent(假事件)` 就是真通路，垫片不会替产品通过判据。
 *
 * `unavailable` 那一档不给话（`installMessage` 回 `null`）：没发生过的事不配占屏幕上的一行。
 */

/** 浏览器那一发事件的名字（字面量只在这一处出现，测试也从这里取）。 */
export const BEFORE_INSTALL_PROMPT = 'beforeinstallprompt'

/** 一次 `prompt()` 的两种读数（Chrome 给的就是这两个字面量）。 */
export type InstallPromptOutcome = 'accepted' | 'dismissed'

/** 五档读数。`prompting` 是"已经点下去、浏览器还没答"那一瞬，只用来把按钮按住。 */
export type InstallPromptPhase = 'unavailable' | 'available' | 'prompting' | 'accepted' | 'dismissed' | 'failed'

/**
 * 用户看得见的四句话。写在这里而不是散在模板里：同一件事在设置页与顶栏该是同一句。
 * `unavailable` 故意是空串 —— 那一档界面上什么都不出现（配合 `installMessage` 的 `null`）。
 */
export const INSTALL_PROMPT_TEXT: Record<InstallPromptPhase, string> = {
  unavailable: '',
  available: '本站可以装到桌面或手机主屏幕，装好之后离线也打得开。',
  prompting: '正在向浏览器要安装确认…',
  accepted: '已经向浏览器发起安装：它问完「添加到主屏幕」就装好了，桌面或主屏幕上会有 Tupor 的图标。',
  dismissed: '你把浏览器的安装提示关掉了。想装的话用浏览器菜单里的「安装 / 添加到主屏幕」，本站不会再自己弹一次。',
  failed: '安装提示没能给出结果（这台浏览器没有按预期回答）。可以用浏览器菜单里的「安装 / 添加到主屏幕」。',
}

/** 浏览器递来的那一发事件里，本层真会读的两件能力（`userChoice` 是 Chrome 老形状那一份兜底）。 */
export interface InstallPromptEventLike extends Event {
  prompt(): Promise<unknown>
  userChoice?: Promise<unknown>
}

/** 这一层手上真正握着的事件对象；`null` = 这一页从没收到过那一发（或已经用掉）。 */
let captured: InstallPromptEventLike | null = null

/** 唯一的状态源。`prompt()` 在途中也只改这一格，界面读它而不是读 `captured`（后者不是响应式的）。 */
const phase = ref<InstallPromptPhase>('unavailable')

/** 只读出口：测试与界面都从这里读，不许自己抄一份状态。 */
export const installPhase: ComputedRef<InstallPromptPhase> = computed((): InstallPromptPhase => phase.value)

/**
 * 「现在点得动吗」。`prompting` 也算真：那一瞬按钮要留在屏幕上，只是被按住（`:disabled`），
 * 否则点下去的瞬间入口消失、用户不知道自己刚才那一下算不算。
 */
export const canInstall: ComputedRef<boolean> = computed(
  (): boolean => phase.value === 'available' || phase.value === 'prompting',
)

/** 屏幕上那一句（没有可说的话就是 `null`，界面按它渲不渲染那一格）。 */
export const installMessage: ComputedRef<string | null> = computed((): string | null => {
  const text = INSTALL_PROMPT_TEXT[phase.value]
  return text === '' ? null : text
})

/** 提示中那一档给界面用来按住按钮。 */
export const installBusy: ComputedRef<boolean> = computed((): boolean => phase.value === 'prompting')

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** 把浏览器答回来的那一份读成一个 outcome；读不出就是 `null`（不猜）。 */
const outcomeOf = (raw: unknown): InstallPromptOutcome | null => {
  const outcome = isRecord(raw) ? raw['outcome'] : undefined
  return outcome === 'accepted' || outcome === 'dismissed' ? outcome : null
}

/**
 * 这一发事件我们点不点得动：只认「`prompt` 是个函数」这一件（口径②）。
 * 返回 `null` 时上层什么都不做 —— 宁可不出现入口，也不出现一颗死按钮。
 */
function asPromptEvent(event: Event): InstallPromptEventLike | null {
  const candidate = event as Event & { prompt?: unknown; userChoice?: unknown }
  if (typeof candidate.prompt !== 'function') return null
  return candidate as InstallPromptEventLike
}

function onBeforeInstallPrompt(event: Event): void {
  const held = asPromptEvent(event)
  if (held === null) {
    console.warn('beforeinstallprompt 这一发没有可调的 prompt()，安装入口这次不出现')
    return
  }
  // Chrome 67 及更早会在事件不 preventDefault 时自己弹一次；本站要的是用户那一下点击（口径①的另一半）。
  event.preventDefault()
  captured = held
  phase.value = 'available'
}

let dispose: (() => void) | null = null

/**
 * 接线（`SettingsView` 挂载时调一次；重复调用返回**同一份** dispose，不会挂第二份监听）。
 *
 * 监听的寿命是**这一页**，不是这一个组件：`beforeinstallprompt` 什么时候来由浏览器决定，
 * 常常在用户还没走到设置页那一格之前。摘掉监听的唯一后果是这个机会再也收不到。
 */
export function startInstallPrompt(): () => void {
  if (dispose !== null) return dispose
  window.addEventListener(BEFORE_INSTALL_PROMPT, onBeforeInstallPrompt)
  dispose = (): void => {
    window.removeEventListener(BEFORE_INSTALL_PROMPT, onBeforeInstallPrompt)
    dispose = null
  }
  return dispose
}

/** 拆接线（测试收尾用；应用里不调 —— 见上面那句监听寿命）。 */
export function stopInstallPrompt(): void {
  dispose?.()
}

/**
 * 用户那一下点击：走 `prompt()`，把浏览器答回来的那一格落成 `accepted` / `dismissed`。
 *
 * 三件事按顺序做，缺一件事现场就换一个读法：
 * ① 手上没有事件（第一态）时**什么都不做**并原样返回 `unavailable` —— 这里没有第二条路可以"装"，
 *    界面上那颗按钮由 `canInstall` 管着，走到这一格只能是有人绕开了门。
 * ② 先把 `captured` 放开再 await：口径③，同一枚事件对象不能被问第二次。
 * ③ 答回来的形状读不出时退到 `userChoice`（Chrome 老形状），两份都读不出落 `failed` 那一句。
 */
export async function promptInstall(): Promise<InstallPromptPhase> {
  const held = captured
  if (held === null) {
    console.warn('安装入口在没有 beforeinstallprompt 的页面上被点了：这一次什么都不做')
    return phase.value
  }
  captured = null
  phase.value = 'prompting'

  let answer: unknown = undefined
  try {
    answer = await held.prompt()
  } catch (e: unknown) {
    console.warn(`浏览器没有接受这一次安装提示（${e instanceof Error ? e.message : String(e)}）`)
    phase.value = 'failed'
    return phase.value
  }

  let outcome = outcomeOf(answer)
  if (outcome === null && held.userChoice !== undefined) {
    try {
      outcome = outcomeOf(await held.userChoice)
    } catch (e: unknown) {
      console.warn(`安装提示的 userChoice 读不出来（${e instanceof Error ? e.message : String(e)}）`)
    }
  }
  phase.value = outcome ?? 'failed'
  return phase.value
}

/**
 * 测试接缝：把手上的事件与读数归零（`stores/focus.ts` 的 `resetFocus()` 同一族）。
 * 应用代码里不许调它 —— 那等于把浏览器已经递来的那一发机会扔掉。
 */
export function resetInstallPrompt(): void {
  captured = null
  phase.value = 'unavailable'
}
