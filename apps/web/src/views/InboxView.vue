<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { inboxTasks } from '@tupor/core'
import { INBOX_PENDING_NOTE, ensureInboxList, inboxListId, input, state } from '../stores/data.js'
import { openEditor } from '../stores/ui.js'
import QuickAdd from '../components/QuickAdd.vue'
import TaskList from '../components/TaskList.vue'

/**
 * 收集箱视图：所有「没处放」的任务（spec §10）。
 *
 * 口径来自 core 的那一份定义：`inboxTasks` = `list_id` **不在未归档未删除清单集合里**的根任务
 * （`packages/core/src/views.ts:63-70`），所以这一屏同时收着「指向不存在的清单」「在归档清单里」「在回收站
 * 清单里」三种无归属 —— 视图自己不另起一套判据。
 *
 * 快速添加落的那一条是**任意一条归档未删的清单**（R39-13：载体判据不看名字），装配层建的那条只是
 * "还没有任何归档清单时"的默认落点。用户自己归档一条清单，它就会成为载体 —— 建成活跃清单的话，
 * 回车新建的那条任务立刻不算无归属、当场从这一屏消失，所以归档这一半是语义要求，不是实现偏好。
 */
const title = '收集箱'
const list = computed(() => inboxTasks(input()))
const listId = computed(() => inboxListId())
const carrier = computed(() => state.lists.find((l) => l.id === listId.value) ?? null)
/**
 * 标题写着「收集箱」而载体叫别的名字时，把落点说出来（Task 29 §7-1 交下来的那格）。
 *
 * 不说不等于没事：用户在收集箱里敲下的一条任务，实际进了他自己的归档清单「工作」。
 * 按 core 语义那确实是"无归属"，可界面上这是一个用户无法自己发现的错位 ——
 * 而 `lists` 表里没有机器可读的"这就是收集箱载体"标记列（`icon`/`color` 都归用户改），
 * 加一列要动冻结的 core 契约，P1 不做。
 */
const showsCarrier = computed(() => carrier.value !== null && carrier.value.name !== title)

onMounted(() => {
  void ensureInboxList().catch((e: unknown) => {
    console.error('收集箱清单没建起来，快速添加会暂时落不了任务：', e)
  })
})
</script>

<template>
  <section class="view">
    <header class="row">
      <h1>{{ title }}</h1>
      <span class="muted">{{ list.length }} 项</span>
    </header>
    <p v-if="showsCarrier" class="muted note" data-carrier>
      这里的任务实际存放在归档清单「{{ carrier?.name }}」，快速添加也落进它。
    </p>
    <QuickAdd v-if="listId" :list-id="listId" />
    <!-- `ensureInboxList()` 是 onMounted 里发的，输入框若先渲染，用户在这一瞬敲回车拿到的是
         「必须归属某个清单」—— 把装配层的竞态推给用户当自己的错。落点没准备好就不给这个入口。
         同一道门在 `TodayView`（R45-1，那句话本身住在 `stores/data.ts`，两屏不许各写一份）。 -->
    <p v-else class="muted note">{{ INBOX_PENDING_NOTE }}</p>
    <TaskList :tasks="list" :empty-text="`${title}是空的`" @open="openEditor($event.id)" />
  </section>
</template>

<style scoped>
.view { display: grid; gap: var(--sp-2); max-width: 720px; }
.note { margin: 0; }
</style>
