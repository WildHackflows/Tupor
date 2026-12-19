<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import AppSidebar from './AppSidebar.vue'
import AppTopbar from './AppTopbar.vue'
import TaskEditor from './TaskEditor.vue'
import ShortcutHelp from './ShortcutHelp.vue'
import { nowStamp } from '../lib/clock.js'
import { resolveShortcut, runShortcut } from '../lib/shortcuts.js'
import { state } from '../stores/data.js'
import { closeEditor, closeHelp, editingId, showHelp } from '../stores/ui.js'

/**
 * 应用外壳：桌面两栏（侧栏 + 内容），移动断点把侧栏收进汉堡抽屉（spec §10）。
 *
 * `#app-shell` 与 `data-theme="auto"` 两个锚点住在 `App.vue`（Task 26 的深浅色与 Task 34 的 e2e 读它们），
 * 本组件只负责壳内的骨架：顶栏 + 侧栏 + `<main>` + 任务抽屉。
 *
 * 抽屉挂在这里而不是逐层往视图里传（R38-4）：`RouterView` 保持不带 `v-slot` 的原样，
 * 视图的 `emit('open', task)` 由视图自己接进 `stores/ui.ts`，本组件只读 `editingId`。
 *
 * Task 19（R-P3-V-3）四件的落点口径：抽屉的开合状态**只有 `menuOpen` 这一格**（下面那个局部 ref），
 * `stores/ui.ts` 里没有、也不许再有第二份抽屉状态 —— 那里没有抽屉状态（导出面是 `editingId` / `showHelp` /
 * `pendingFocusAdd` / `openEditor`），新立一份就是两处真相，ESC 与遮罩谁先跑决定结果。
 * 遮罩复用仓库既有那对形状（`ShortcutHelp.vue` 的 `data-test="help-backdrop"` + `document` 上的 Escape），
 * 不发明第三种遮罩口径。
 */

/** 走针周期：分钟级够了 —— 「今日/逾期」的边界是用户时区的一天，不是秒。 */
const NOW_TICK_MS = 60_000

const menuOpen = ref(false)
const router = useRouter()
/** 抽屉本体（`AppSidebar` 的那一层包装），焦点要落进它里面的第一个可点元素。 */
const drawerEl = ref<HTMLElement | null>(null)

/** 能接住键盘的那一类元素 —— 与 `shell.test.ts` 里那条判据同一份口径。 */
const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])'

/** 关闭只有一条路：把那一格局部状态归位。遮罩、ESC、导航项三条入口都走这一份。 */
const closeDrawer = (): void => { menuOpen.value = false }

/**
 * ESC 关掉抽屉。这只监听**只挂在开合上**：抽屉关着的时候 `document` 上不许留着它
 * （同一形状的理由见 `TaskEditor.vue:357` 与 `ShortcutHelp.vue:16`，摘的是同一个函数引用）。
 */
function onDrawerKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  closeDrawer()
}

watch(menuOpen, (open) => {
  if (!open) {
    document.removeEventListener('keydown', onDrawerKeydown)
    return
  }
  document.addEventListener('keydown', onDrawerKeydown)
  // 打开之后把焦点交给抽屉里第一个可点的（今日那一格）：汉堡是 `display:none` 之外唯一的入口，
  // 焦点不进去，键盘用户按开抽屉等于什么都没发生。`nextTick` 是因为抽屉本体此刻还没渲染出来。
  void nextTick(() => { drawerEl.value?.querySelector<HTMLElement>(FOCUSABLE)?.focus() })
})

/**
 * 全局快捷键（specs/2026-10-03 §7）。判据与豁免都在 `lib/shortcuts.ts` 那一份里，
 * 这里只做三件事：**认得出键才 `preventDefault`**（认不出就原样交回宿主，`Ctrl+S` 那种留给浏览器）、
 * 键位表的开关只改状态（浮层自己渲染），跳转走 `runShortcut`。
 */
function onKeydown(e: KeyboardEvent): void {
  const action = resolveShortcut(e)
  if (action === null) return
  e.preventDefault()
  if (action === 'help') {
    showHelp.value = !showHelp.value
    return
  }
  if (action === 'close-help') {
    closeHelp()
    return
  }
  void runShortcut(action, router)
}

/**
 * 抽屉里那一行：按 id 从 store 取，**不是**打开那一刻的快照（R38-4 / R37-4 同源）。
 *
 * 装配层每次写入都是「校验 → 落库 → 就地合并」（R33-9），保存之后 `state.tasks` 里那一格是新对象；
 * 存快照的抽屉会一直显示保存前那一份。id 取不到（那一行被删干净、或本轮重读没带回来）时交回 null，
 * `TaskEditor` 的 `v-if` 就把抽屉自己合上。
 */
const editingTask = computed(() => state.tasks.find((t) => t.id === editingId.value) ?? null)

let ticker: ReturnType<typeof setInterval> | null = null

/**
 * `state.now` 只在 `reload()` 里更新（Task 23），于是应用挂着跨过午夜，"今日"与"逾期"会全停在装载那一刻
 * （R35-7）。这里挂一条分钟级走针把唯一的时钟源读数推进去；装载与一轮同步结束仍然由 `reload()` 负责。
 */
onMounted(() => {
  ticker = setInterval(() => { state.now = nowStamp() }, NOW_TICK_MS)
  document.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown)
  // 抽屉那只监听跟着壳一起摘：开着抽屉登出，树被卸了却留下一只幽灵手（`menuOpen` 也一起归位）。
  document.removeEventListener('keydown', onDrawerKeydown)
  menuOpen.value = false
  // 键位表跟着外壳一起收：登出把树卸了却留下 `showHelp = true`，下次登录就顶着一屏没人要的浮层。
  closeHelp()
  if (ticker === null) return
  clearInterval(ticker)
  ticker = null
})
</script>

<template>
  <AppTopbar :menu-open="menuOpen" @menu="menuOpen = !menuOpen" />
  <!-- `data-test="app-shell"` 挂在这一格的主体上（`#app-shell` 那个锚点在 `App.vue`，R35-3 记着它不许动）：
       e2e 对着这一格断下缘的安全区真的把内容从手势条底下抬起来了。
       `position: relative` 是 Task 19/20 那一格的新增：抽屉与遮罩都改成锚在这一格之内（见下面那段注释），
       它们的顶边就正好接在顶栏下缘，不再靠一个写死的数。 -->
  <div class="body" data-test="app-shell">
    <AppSidebar class="desktop" />
    <div v-if="menuOpen" id="app-drawer" ref="drawerEl" class="drawer" @click="closeDrawer">
      <AppSidebar />
    </div>
    <!-- 遮罩：形状照 `ShortcutHelp.vue:21` 那一对（`data-test="…-backdrop"` + 点它就关），
         `aria-hidden="true"` 是因为它是一层纯装饰的可点区域，不进无障碍树（关掉它的第二条路是 ESC）。
         它盖住的只有 `.body` 那一片，顶栏不在遮罩底下：顶栏自己已经吃满 `--safe-top`，
         而抽屉的关闭入口本来就是顶栏上那只汉堡。
         类名故意不叫 `.backdrop`：scoped 样式会连**子组件根节点**一起命中（那是 Vue 的既有行为，
         同一件事在 e2e 里看得见 —— `<nav class="sidebar drawer" data-v-壳 data-v-侧栏>` 带着两个 scope id）。
         叫 `.backdrop` 的话这一条 `display: none` 会盖到 `ShortcutHelp` 的根节点上，
         键位表整个从无障碍树里消失，`app.spec.ts` 的「快捷键在真浏览器里生效」当场红（本轮实测到的）。 -->
    <div v-if="menuOpen" class="drawer-shade" data-test="drawer-backdrop" aria-hidden="true" @click="closeDrawer" />
    <main class="content"><RouterView /></main>
    <!-- 抽屉在 `.content` 之后、`.body` 之内：它是脱离文档流的对话框，
         关闭时只留一个注释节点，不参与这一行的 flex 布局。 -->
    <TaskEditor :task="editingTask" @close="closeEditor()" />
    <ShortcutHelp v-if="showHelp" />
  </div>
</template>

<style scoped>
/* Task 18 安全区（`viewport-fit=cover` 的配套，四枚变量见 `styles/tokens.css`）。
   每一处都写成 `max(既有值, var(--safe-*))` —— 既有值丢了，没有刘海/手势条的机器上反而凭空变窄。 */
.body { position: relative; flex: 1; display: flex; min-height: 0; padding-bottom: max(0px, var(--safe-bottom)); }
.content { flex: 1; overflow: auto; padding: var(--sp-3) var(--sp-3) var(--sp-3) max(var(--sp-3), var(--safe-left)); }
/* 抽屉的顶边（Task 19/20 收掉的那条 §廿一 遗留）：**不再有一个写死的 48**。
   原先那句是 `position: fixed; inset: calc(48px + var(--safe-top)) 0 0 auto`，48 是"顶栏高度"的抄件，
   而顶栏的真实高度由它自己的内容决定（390 档实测 52.69px，粗指针档触摸目标再撑到 60.69px）——
   抄件与原本差 4.69px 起步，抽屉第一行清单项就被顶栏压住那一截，而顶栏自己是好的。
   现在抽屉与遮罩都锚在 `.body` 之内（`.body` 在 `#app-shell` 那根 flex 列里就接着顶栏下缘），
   两者**结构上**不可能再漂：判据也跟着换成实测那一条（`mobile.spec.ts` 的「抽屉顶边贴住顶栏下缘」）。
   Task 18 那一半牙齿没丢：顶栏吃 `--safe-top` → 抽屉顶边跟着往下走，量的那一句仍然红得起来。
   下缘同理由 `.drawer` 自己吃 `--safe-bottom`（`inset-bottom: 0` 落在视口底，手势条压在最后一项上）。 */
.drawer { display: none; position: absolute; inset: 0 0 0 auto; background: var(--bg); z-index: 5; box-shadow: 0 0 12px rgba(0, 0, 0, .12); padding-bottom: max(0px, var(--safe-bottom)); }
.drawer-shade { display: none; position: absolute; inset: 0; background: rgba(15, 23, 42, .28); z-index: 4; }
@media (max-width: 767px) { .desktop { display: none; } .drawer, .drawer-shade { display: block; } }
</style>
