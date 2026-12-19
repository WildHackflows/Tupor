<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import SyncBadge from './SyncBadge.vue'
import AppIcon from './AppIcon.vue'
import { canInstall, installBusy, installMessage, promptInstall, startInstallPrompt } from '../lib/install-prompt.js'
import { leaveSession, requireUser } from '../stores/session.js'
import { showHelp } from '../stores/ui.js'

/**
 * 顶栏：菜单把手 + 搜索 + 同步状态 + 身份 + 键位表/设置/退出。
 *
 * 这一层不发请求（H5 的另一半）：数据都从 store 读，用户名走 `requireUser()` 而不是 `session.user`
 * （R35-15；本组件只在外壳里渲染，外壳存在的条件就是身份在，所以那句「本地数据库尚未就绪」抛不出来）。
 *
 * 两条 Task 18 的账：
 * ① `data-test="app-topbar"` 是 e2e 断"安全区真的进了顶栏内边距"的挂载点（R-P3-V-2 的前置 ——
 *    全仓原本没有 app-topbar/app-shell 这两枚，漏挂只会让用例 timeout，喊不出是谁没挂）；
 * ② `padding-top: max(var(--sp-2), var(--safe-top))` 是顶栏吃 `viewport-fit=cover` 的那一口。
 *    写成 `max` 而不是裸 `var(--safe-top)`：既有那 8px（`--sp-2`）在无刘海的机器上就是全部内边距，
 *    换成裸变量它当场归零。
 *
 * 三条 Task 19（R-P3-V-3）的账，都在这一格：
 * ③ `aria-expanded` 是汉堡唯一的展开态读数，值只有外壳那一格 `menuOpen` 的读者（`stores/ui.ts` 里没有抽屉状态，
 *    这里也不新立一份 —— 传下来的 prop 就是那一格）；`aria-controls` 只在开着的时候挂：
 *    关着的时候抽屉那一格根本不在 DOM 里，指着一处不存在的 id 是无效引用。
 * ④ 关掉抽屉之后焦点必须回到这只汉堡 —— 焦点回还的落点是**这个元素自己**，所以这一段住在顶栏而不是外壳；
 *    挂在 prop 的变化上（关的那一下），不是挂在挂载上。
 * ⑤ 触摸目标：`@media (pointer: coarse)` 之内按钮各吃一枚 `--touch-min`，桌面档一条都不生效。
 *
 * 批3 补格一（task-19-20d）—— 安装入口也挂这一格：
 * ⑥ 三态的实现全在 `lib/install-prompt.ts`（车道 B 的 Task 21），这里只做两件事：挂载时接线
 *   （`beforeinstallprompt` 什么时候来由浏览器决定，常常早于用户走到设置页 —— 顶栏不自己接这一发，
 *   没去过设置页的用户永远看不见入口），以及**按 `canInstall` 决定那颗入口渲不渲染**（不是渲染出来
 *   再 disabled：事件没到达时它就是一颗点了没反应的按钮）。屏幕上那一句只读 `installMessage`，
 *   中文的唯一来源仍是 `INSTALL_PROMPT_TEXT`；顶栏不另抄一份，也不许多说安装之外的事
 *   （spec §7.1 那句"实时推送已开启"式的谎话在这一格同样不许出现）。
 */
const props = defineProps<{ menuOpen?: boolean }>()

const q = ref('')
const router = useRouter()
const emit = defineEmits<{ menu: [] }>()
const burger = ref<HTMLButtonElement | null>(null)

const menuIsOpen = computed(() => props.menuOpen === true)

watch(() => props.menuOpen, (open, before) => {
  // 只有"开着 → 关上"那一下才回还焦点：初次挂载（`undefined → false`）不许抢走用户的焦点。
  if (open === true || before !== true) return
  burger.value?.focus()
})

const username = computed(() => requireUser().username)
const initial = computed(() => username.value.slice(0, 1).toUpperCase() || 'T')

const submit = (): void => {
  const needle = q.value.trim()
  if (needle) void router.push({ path: '/search', query: { q: needle } })
}

const goSettings = (): void => { void router.push('/settings') }

/**
 * 退出：与设置页那颗「退出登录」共用 `stores/session.ts` 的 `leaveSession()`（R41-4）。
 *
 * 「本地没清干净」必须把那句中文送到用户眼前（R35-8 的隐私线 —— 它是「你的数据还在这台浏览器里」
 * 的警告，不是一句可以吞掉的日志），而落点是 `lib/sso.ts` 的 `lastError`、不是本组件的局部状态：
 * `signOut()` 在抛出之前就把 `session.state` 落成了 `anon`，于是先卸载的是这一棵顶栏、catch 后执行。
 * 那段 try/catch 因此抽进了 store（两处各写一份迟早写出两种结果），这里只剩"调那一份实现"。
 */
const leave = (): Promise<void> => leaveSession((to) => { void router.push(to) })

/**
 * 安装这一格（批3 补格一）：接线挂在挂载上，点击只把那一发交给 `lib/install-prompt.ts`。
 *
 * `startInstallPrompt()` 在设置页也调过一次，它是幂等的（重复调用返回**同一份** dispose）——
 * 这里的这一发不是多余的：用户可能一辈子没走到设置页，而 `beforeinstallprompt` 来的那一瞬间
 * 通常在应用刚起来的时候。
 */
onMounted(() => { startInstallPrompt() })

const installNow = async (): Promise<void> => {
  if (installBusy.value) return
  await promptInstall()
}
</script>

<template>
  <header class="topbar row" data-test="app-topbar">
    <button
      ref="burger"
      class="burger"
      type="button"
      aria-label="打开菜单"
      data-test="menu"
      :aria-expanded="menuIsOpen ? 'true' : 'false'"
      :aria-controls="menuIsOpen ? 'app-drawer' : undefined"
      @click="emit('menu')"
    ><AppIcon name="menu" /></button>
    <form class="search" role="search" @submit.prevent="submit">
      <input v-model="q" type="search" placeholder="搜索任务与备注…" aria-label="搜索任务" data-test="search-box" />
      <button type="submit" class="search-go" aria-label="搜索" data-test="search-go">
        <AppIcon name="search" :size="16" />
      </button>
    </form>
    <SyncBadge />
    <span class="who" :data-initial="initial"><span class="name">{{ username }}</span></span>
    <!-- 批3 补格一：`v-if="canInstall"` 是这颗入口唯一的出现条件 —— 那一发事件从没到达过时它整颗不在 DOM 里
         （不是渲染出来再 disabled 的那颗死按钮）。屏幕上那一句只读 `installMessage`。 -->
    <button
      v-if="canInstall" type="button" data-test="topbar-install" :disabled="installBusy" @click="installNow"
    >
      {{ installBusy ? '正在发起安装…' : '安装' }}
    </button>
    <span v-if="installMessage" class="muted install-note" data-test="topbar-install-message">{{ installMessage }}</span>
    <button type="button" data-test="help" title="快捷键（按 ? 打开）" @click="showHelp = true">
      <AppIcon name="help" :size="16" /><span class="btn-label">键盘</span>
    </button>
    <button type="button" data-test="settings" @click="goSettings">
      <AppIcon name="settings" :size="16" /><span class="btn-label">设置</span>
    </button>
    <button type="button" data-test="leave" @click="leave">
      <AppIcon name="logout" :size="16" /><span class="btn-label">退出</span>
    </button>
  </header>
</template>

<style scoped>
.topbar { padding: max(var(--sp-2), var(--safe-top)) var(--sp-3) var(--sp-2); border-bottom: 1px solid var(--line); gap: var(--sp-2); }
.topbar .search { flex: 1; min-width: 0; position: relative; display: flex; }
.topbar .search .search-go { position: absolute; right: 4px; top: 50%; transform: translateY(-50%); width: 30px; height: 30px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--muted); display: grid; place-items: center; }
.topbar .search .search-go:hover { background: var(--soft); color: var(--accent); }
.topbar input { width: 100%; padding: 6px var(--sp-2); border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); }
.topbar button { border: 1px solid var(--line); background: var(--bg); border-radius: var(--radius); padding: 6px var(--sp-2); cursor: pointer; }
.topbar .burger { display: none; }
.topbar .who { font-size: 12px; white-space: nowrap; }
.topbar button { display: inline-flex; align-items: center; gap: 6px; }
@media (max-width: 767px) { .topbar .burger { display: inline-flex; } .topbar .btn-label { display: none; } }
/* 安装那一句读数（`installMessage`）：顶栏只负责把它念出来，句子本身住在 `INSTALL_PROMPT_TEXT`。
   限一个宽度并允许折行，否则那一长句会把搜索框挤没 —— 这一段与 `--touch-min` 无关，桌面档也在。 */
.topbar .install-note { font-size: 12px; line-height: 1.35; max-width: 28ch; overflow-wrap: anywhere; }
@media (max-width: 767px) { .topbar .burger { display: inline-flex; } }
/* Task 20（R-P3-V-4）：触摸目标只在粗指针档生效。四枚按钮 + 汉堡各吃一枚 `--touch-min`，
   而"每一类都真的有一枚是靠这枚变量撑上来的"由 `e2e/mobile.spec.ts` 的阳性对照钉着；
   桌面档那半边由同文件的「桌面档里 --touch-min 一条都不生效」钉着（这句红 = 有人把 @media 摘了）。 */
@media (pointer: coarse) { .topbar button { min-height: var(--touch-min); min-width: var(--touch-min); } }
</style>
