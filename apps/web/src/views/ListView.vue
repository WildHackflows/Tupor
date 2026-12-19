<script setup lang="ts">
import { computed } from 'vue'
import { tasksInList } from '@tupor/core'
import { input, state } from '../stores/data.js'
import { openEditor } from '../stores/ui.js'
import TaskList from '../components/TaskList.vue'
import QuickAdd from '../components/QuickAdd.vue'
import ListManager from '../components/ListManager.vue'
import EmptyState from '../components/EmptyState.vue'

/**
 * 清单视图（spec §10 的第三个入口）：一条清单的标题、快速添加与它的任务列表。
 *
 * 三条实现口径：
 * ① `id` 来自路由 params（`/list/:id` 的 `props: true`）。用例走真路由而不是直接给组件塞 props，
 *   要验的就是「路由参数 → props」这一条链路（R39-9）。
 * ② 列表内容交给 core 的 `tasksInList`（未完成 + 未删除 + 该清单），视图自己不复算一遍门槛；
 *   树由 `TaskList` 组（子任务只由 `TaskRow` 递归渲染一次）。
 * ③ 点行只把 id 交给 `stores/ui.ts`（R39-8，与今日/收集箱同一形状）：抽屉挂在外壳里那一份，
 *   视图各挂一份就是三个抽屉、三份 `editingId`。
 *   `ListManager` 的删除会连带把该清单的活任务一起写墓碑，于是这一屏当场换成下面那句空态。
 */
const props = defineProps<{ id: string }>()

/** 墓碑行不算存在：`deleted_at !== null` 时这一屏给「清单不存在或已被删除」，不给一块死面板。 */
const list = computed(() => state.lists.find((l) => l.id === props.id && l.deleted_at === null) ?? null)
const tasks = computed(() => (list.value ? tasksInList(input(), props.id) : []))
</script>

<template>
  <EmptyState v-if="!list" text="清单不存在或已被删除" />
  <section v-else class="view">
    <header class="row">
      <h1>{{ list.name }}</h1>
      <ListManager :list="list" />
    </header>
    <!-- 落点就是这一条清单，它在 `v-else` 分支里已经存在了，所以不需要今日/收集箱那种「等落点」的闸门。 -->
    <QuickAdd :list-id="list.id" />
    <TaskList :tasks="tasks" empty-text="这个清单还没有任务" @open="openEditor($event.id)" />
  </section>
</template>

<style scoped>
.view { display: grid; gap: var(--sp-2); max-width: 720px; }
</style>
