<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { completedToday, endOfDayInTz, overdueTasks, sidebarCounts, todayTasks } from '@tupor/core'
import { INBOX_PENDING_NOTE, ensureInboxList, inboxListId, input, state } from '../stores/data.js'
import { openEditor } from '../stores/ui.js'
import QuickAdd from '../components/QuickAdd.vue'
import TaskList from '../components/TaskList.vue'

/**
 * 今日视图：逾期 / 今天 / 已完成 三段（spec §10 的第一个入口）。
 *
 * 三条实现口径：
 * ① 「今天」这一段把逾期减掉（R38-2）—— core 的 `todayTasks` 定义就是「今日到期 **+ `overdueTasks`**」
 *   （`packages/core/src/views.ts:49-53`），两段各渲染一次就是同一条任务画两行、给两个勾选框：
 *   用户勾第一次它进已完成，勾第二次 `toggleTask` 把 `done_at` 清回 null，等于勾了个来回。
 * ② 快速添加落在那条**归档**的收集箱清单（R38-3）：这一屏要的是「带今天的截止」，与清单是否活跃无关。
 * ③ 点行只把 id 交给 `stores/ui.ts`（R38-4）：抽屉归外壳挂，内容归 store 取。
 */
const v = computed(() => input())
const overdue = computed(() => overdueTasks(v.value))
const done = computed(() => completedToday(v.value))
const counts = computed(() => sidebarCounts(v.value))
const dayLabel = computed(() => new Intl.DateTimeFormat('zh-CN', {
  timeZone: state.tz, month: 'long', day: 'numeric', weekday: 'long',
}).format(new Date(state.now)))

const overdueIds = computed(() => new Set(overdue.value.map((t) => t.id)))
const todayOnly = computed(() => todayTasks(v.value).filter((t) => !overdueIds.value.has(t.id)))

/**
 * 快速添加的落点：`ensureInboxList()` 在挂载时建好，没建好之前是空串。
 *
 * 空串时**不给输入框**（R45-1）：这一格原先的注释写着「那一格会在校验处报中文」，把缺陷当规格记了下来，
 * Task 34 的真浏览器把它抓成了红 —— 用户在瞬态里敲回车，`QuickAdd` 把 `list_id: ''` 交给 core 的校验器，
 * 眼前留下的是自己打的那几个字 + 一句「必须归属某个清单」，任务一条也没建出来。那是装配层的挂载竞态，
 * 不是用户的输入错误。判据与那句话与 `InboxView` 同源（`b9e98ef` 那道门只补在了收集箱那一屏）。
 */
const listId = computed(() => inboxListId())
/** 「今天 23:59」：`endOfDayInTz` 给的是**次日 00:00**（右开区间，`packages/core/src/time.ts:45-50`），减一分钟才还在今天。 */
const endOfToday = computed(() => endOfDayInTz(state.now, state.tz) - 60_000)

onMounted(() => {
  void ensureInboxList().catch((e: unknown) => {
    console.error('收集箱清单没建起来，快速添加会暂时落不了任务：', e)
  })
})
</script>

<template>
  <section class="view">
    <header class="row">
      <h1>今日</h1>
      <span class="muted">{{ dayLabel }} · {{ counts.today }} 项待办</span>
    </header>
    <QuickAdd v-if="listId" :list-id="listId" :due-at="endOfToday" all-day />
    <p v-else class="muted note">{{ INBOX_PENDING_NOTE }}</p>
    <div data-seg="overdue">
      <h2 v-if="overdue.length">逾期 {{ overdue.length }}</h2>
      <TaskList :tasks="overdue" empty-text="" @open="openEditor($event.id)" />
    </div>
    <div data-seg="today">
      <h2 v-if="todayOnly.length">今天</h2>
      <TaskList :tasks="todayOnly" :empty-text="overdue.length ? '' : '今天没有安排'" @open="openEditor($event.id)" />
    </div>
    <div v-if="done.length" data-seg="done">
      <h2>已完成 {{ done.length }}</h2>
      <TaskList :tasks="done" empty-text="" :show-completed="true" @open="openEditor($event.id)" />
    </div>
  </section>
</template>

<style scoped>
.view { display: grid; gap: var(--sp-2); max-width: 720px; }
h2 { margin: var(--sp-3) 0 var(--sp-1); font-size: 13px; color: var(--muted); font-weight: 600; }
.note { margin: 0; }
</style>
