<script setup lang="ts">
import { computed, onMounted } from 'vue'
import AppShell from './components/AppShell.vue'
import { isPublicShell } from './router.js'
import { session } from './stores/session.js'

/**
 * 应用根节点：两个锚点（`#app-shell` 与 `data-theme="auto"`）不许动 —— Task 26 的深浅色与
 * Task 34 的 e2e 都读它们（R35-3）。
 *
 * 三格渲染口径：
 * ① `unknown`：身份还没探明，只给一句「正在载入…」，不给白屏；
 * ② `anon`：这台浏览器没有属于任何人的库，公开壳（登录页 / 回调页）；
 * ③ `authed` 与 **`expired`**：完整外壳。`'expired'` 走这一格是 R35-2 的全部理由 ——
 *    会话失效时身份、本地库、未推的改动都还在、还能写，把它当未登录就是把用户的数据藏起来。
 *    判据只有 `isPublicShell()` 一处（`router.ts`），这里不再自己比较 `session.state`。
 */
const isPublic = computed(() => isPublicShell())

/**
 * 把主题标记同步到 `<html>` 上（2026-12-16 修的真缺陷）。
 *
 * 深色那两条规则的写法是 `:root[data-theme="auto"]`（`styles/tokens.css` 与 `styles/theme.css`），
 * 而 `data-theme` 一直只挂在 `#app-shell` 这个 `<div>` 上 —— `:root` 是 `<html>`，那个属性永远不在它身上，
 * 于是 `@media (prefers-color-scheme: dark)` 那一整块**从未生效**：手机系统深色下打开仍是暖纸浅色。
 *
 * 三层测试全在空转、没抓到它，原因各不相同，值得记下来：
 * - `smoke.test.ts` / `shell.test.ts` 断的是**组件属性** `w.attributes('data-theme') === 'auto'` —— 断的是"写没写"；
 * - `mobile.spec.ts` 断的是 `matchMedia('(prefers-color-scheme: dark)').matches` —— 断的是**浏览器**在深色模式，
 *   不是**页面**用了深色。
 * 所以这一格真正的判据只能是"计算出来的背景色"，见 `mobile.spec.ts` 里补的那一条。
 *
 * 两处都写是刻意的：`#app-shell` 那个锚点被 e2e 与既有用例读着，不能撤；
 * `<html>` 这一份才是 CSS 实际认的那一份。
 */
onMounted(() => {
  document.documentElement.setAttribute('data-theme', 'auto')
})
</script>

<template>
  <div id="app-shell" data-theme="auto" :class="{ public: isPublic }">
    <p v-if="session.state === 'unknown'" class="empty">正在载入…</p>
    <!-- 每页恰好一个 `<main>`：公开壳在这儿给，外壳在 `AppShell` 里给，视图自己一律不用 `<main>` 当根
         （`expired` 用户主动打开 /login 时视图会嵌进外壳的 main 里，两个 landmark 是 HTML 校验噪声）。 -->
    <main v-else-if="isPublic" class="public-view"><RouterView /></main>
    <AppShell v-else />
  </div>
</template>

<style scoped>
#app-shell { display: flex; flex-direction: column; height: 100%; }
/**
 * 公开壳那一屏（登录页 / 授权确认屏）的容器。
 *
 * 2026-12-16 修的一处显示问题：这里原来是 `#app-shell.public { justify-content: center }`，
 * 而 `<main>` 没有 `flex: 1`、只有 459px 高 —— "居中"作用在一个不撑满的子项上，
 * 内容实际落在 `y=200` 一带（视口 860 时），看起来是"整体偏下、还偏左"。
 * 偏左是另一半原因：`main` 撑满 1280 宽，而登录卡片自己有 `margin: 12vh auto` ——
 * 水平靠 `auto` 居中，竖直那个 `12vh` 又和 flex 的居中叠在一起，等于居中两次。
 *
 * 现在两边各管一件事：这里让 `main` 撑满并 `place-items: center`；
 * 登录卡片那边去掉 `12vh`（见 `LoginView.vue` 的 `.login`）。
 * **父容器的 `justify-content: center` 一并撤掉** —— 留着它就会与 `place-items` 叠加成第三次居中，
 * 而那种叠加在矮视口（手机横屏、小窗）上会直接把内容顶出可视区。
 */
.public-view {
  flex: 1;
  min-height: 0;
  display: grid;
  place-items: center;
  padding: var(--sp-5) var(--sp-4);
  overflow: auto;
}
</style>
