<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { searchTasks } from '@tupor/core'
import { input } from '../stores/data.js'
import { openEditor } from '../stores/ui.js'
import TaskList from '../components/TaskList.vue'
import EmptyState from '../components/EmptyState.vue'

/**
 * 搜索视图：结果 = `searchTasks(input(), q)`，`q` 只从地址栏读（顶栏那颗搜索框负责输入，spec §10）。
 *
 * 三条实现口径：
 * ① **这里没有「数据变了就重算」的信号那套东西**（R39-1：正文要往装配层加的三个符号一个都没落地）。
 *   `input()` 读的是 `reactive` 的 `state.*`，下面这个 computed 求值时就把四个数组追踪上了；
 *   本地写入的「校验 → 落库 → 就地合并」（R33-9）是 `splice` 换元素，当场触发重算。
 *   反过来，那个信号只在 `reload()` 里 ++，而写入路径**故意不 reload** —— 它想修的
 *   「新建一条任务后搜索结果不刷新」那个现场它压根修不了。判据见用例：
 *   停在 `/search?q=关键词` 时 `addTask` 一条命中的任务，结果里立刻出现它，且 `reload()` 一次都没多跑。
 * ② 口径全在 core：`q.trim().toLowerCase()` 命中标题**或备注**、大小写不敏感、空串返回 `[]`
 *   （`packages/core/src/views.ts:144-150`），门槛只有「没进回收站」—— 已完成的任务**故意**搜得到，
 *   所以右列把 `show-completed` 打开，否则「搜到了却写着没有匹配」就是这一屏在骗人。
 * ③ 点行只把 id 交给 `stores/ui.ts`（R39-8）。
 */
const route = useRoute()
const router = useRouter()
const q = computed(() => String(route.query.q ?? ''))
const keyword = ref(q.value)
watch(q, (v) => { keyword.value = v })
function go(): void {
  const next = keyword.value.trim()
  void router.replace({ path: '/search', query: next === '' ? {} : { q: next } })
}
const tasks = computed(() => (q.value.trim() ? searchTasks(input(), q.value) : []))
</script>

<template>
  <section class="view">
    <header class="row">
      <h1>搜索</h1>
      <span v-if="q.trim()" class="muted" data-keyword>关键词：{{ q }}</span>
    </header>
    <form class="search-page" role="search" @submit.prevent="go">
      <input v-model="keyword" type="search" placeholder="搜索标题或备注，回车开始" aria-label="搜索关键词" data-test="search-page-input" />
      <button type="submit" data-test="search-page-go">搜索</button>
    </form>
    <EmptyState v-if="!q.trim()" text="输入关键词搜索任务与备注" />
    <template v-else>
      <p class="muted note" data-test="search-count">找到 {{ tasks.length }} 条</p>
      <TaskList :tasks="tasks" :show-completed="true" empty-text="没有匹配的任务" @open="openEditor($event.id)" />
    </template>
  </section>
</template>

<style scoped>
.view { display: grid; gap: var(--sp-2); max-width: 720px; }
.search-page { display: flex; gap: 8px; }
.search-page input { flex: 1; min-width: 0; height: 40px; padding: 0 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); color: var(--fg); font: inherit; }
.search-page button { min-height: 40px; padding: 0 16px; border: 1px solid var(--accent); border-radius: 10px; background: var(--accent); color: #fff; cursor: pointer; }
.note { font-size: 12px; margin: 0; }
/* 2026-11-09 手机端审计：输入框与「搜索」按钮实测 40px 高（这一屏原先不在 mobile.spec 的探针类里）。 */
@media (pointer: coarse) {
  .search-page input, .search-page button { min-height: var(--touch-min); }
}
</style>
