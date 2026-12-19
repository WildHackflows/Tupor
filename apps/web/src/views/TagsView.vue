<script setup lang="ts">
import { computed, ref } from 'vue'
import { sidebarCounts, tasksWithTag } from '@tupor/core'
import { addTag, input, state } from '../stores/data.js'
import { openEditor } from '../stores/ui.js'
import TaskList from '../components/TaskList.vue'
import EmptyState from '../components/EmptyState.vue'

/**
 * 标签视图：左列标签（带未完成计数）与新建，右列是选中标签下的任务（spec §10）。
 *
 * 三条实现口径：
 * ① **徽章数字用 core 的 `sidebarCounts().tags`，不自己数**（R39-5）。它按 `(task_id, tag_id)` 去重、
 *   只数未完成（`packages/core/src/views.ts:152-165` 的注释是权威），与右列 `tasksWithTag` 的返回长度
 *   逐条相等 —— 视图自己数 `state.taskTags` 就是「再算一套」，会出现「列表 1 行、徽章 2」的分叉。
 * ② 建标签只经装配层（`addTag` 走校验、落库、就地合并、标脏），颜色取默认值：
 *   P1 没有取色器（R39-11 记为 Task 31 的输入项）。
 * ③ 点行只把 id 交给 `stores/ui.ts`（R39-8），抽屉是外壳那一份。
 */
const picked = ref<string | null>(null)
const tags = computed(() => state.tags.filter((t) => t.deleted_at === null))
const counts = computed(() => sidebarCounts(input()).tags)
const pickedTasks = computed(() => (picked.value ? tasksWithTag(input(), picked.value) : []))

const creating = ref(false)
const name = ref('')
const error = ref<string | null>(null)

/** 失败就地显示那句中文（R36-8 同一条口径）：吞掉它用户看到的就是「敲了回车什么也没发生」。 */
async function create(): Promise<void> {
  const title = name.value.trim()
  if (!title) return
  error.value = null
  try {
    await addTag(title)
    name.value = ''
    creating.value = false
  } catch (e: unknown) {
    error.value = e instanceof Error ? e.message : '新建标签失败，请稍后重试'
  }
}

/**
 * R37-6 同一条：中文输入法确认候选词的那一下同样是 `keydown` + Enter，`isComposing` 为真。
 * 不挡住就是把半截拼音当标签名存进库 —— 候选词确认之后的普通回车 `isComposing` 已是 false，不误伤。
 */
function onCreateEnter(e: KeyboardEvent): void {
  if (e.isComposing) return
  void create()
}
</script>

<template>
  <section class="view">
    <header class="row">
      <h1>标签</h1>
      <button type="button" data-action="new-tag" @click="creating = !creating">新建标签</button>
    </header>
    <label v-if="creating" class="stack">标签名
      <input v-model="name" data-field="tag-name" type="text" maxlength="30" placeholder="标签名，回车保存" @keydown.enter="onCreateEnter" />
    </label>
    <p v-if="error" class="danger" role="alert">{{ error }}</p>

    <EmptyState v-if="!tags.length" text="还没有标签" />
    <ul v-else class="tags">
      <li v-for="t in tags" :key="t.id">
        <button type="button" :class="{ on: picked === t.id }" :data-tag="t.id" @click="picked = t.id">
          <i class="dot" :style="{ background: t.color }" aria-hidden="true" />
          {{ t.name }}
          <span class="muted count" :data-count="counts[t.id] ?? 0">{{ counts[t.id] ?? 0 }}</span>
        </button>
      </li>
    </ul>

    <TaskList v-if="picked" :tasks="pickedTasks" empty-text="这个标签下没有任务" @open="openEditor($event.id)" />
    <EmptyState v-else text="选一个标签查看任务" />
  </section>
</template>

<style scoped>
.view { display: grid; gap: var(--sp-2); max-width: 720px; }
.tags { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; }
.tags button { display: flex; gap: var(--sp-2); align-items: center; width: 100%; text-align: left; border: 0; background: none; padding: 4px var(--sp-2); border-radius: var(--radius); cursor: pointer; }
.tags button.on { background: var(--soft); color: var(--accent); }
.dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.count { font-variant-numeric: tabular-nums; }
input { font: inherit; padding: 4px var(--sp-2); border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); }
header button { border: 1px solid var(--line); background: var(--bg); border-radius: var(--radius); padding: 4px var(--sp-2); cursor: pointer; }
/* 2026-11-09 手机端审计：标签行与「新建标签」实测 29.7 / 31.7px 高 —— 这一屏原先不在
   `e2e/mobile.spec.ts` 那几类探针里，44px 一直没人量。粗指针档各吃一枚 --touch-min。 */
@media (pointer: coarse) {
  header button { min-height: var(--touch-min); min-width: var(--touch-min); }
  .tags button { min-height: var(--touch-min); }
}
</style>
