<script setup lang="ts">
import { computed, ref } from 'vue'
import { buildTree, type Task, type TaskNode } from '@tupor/core'
import { input, removeTask } from '../stores/data.js'
import TaskRow from './TaskRow.vue'
import EmptyState from './EmptyState.vue'

/**
 * 任务列表容器：把视图算出来的那批行组织成树交给 `TaskRow` 渲染（今日 / 收集箱 / 清单 / 标签共用一个形状）。
 *
 * 三条口径：
 * ① 树由 core 的 `buildTree` 组装（父不在批里的子任务自动上浮成根，一行都不许丢），本组件不自己配对父子；
 * ② 子任务**只由 `TaskRow` 递归渲染**（R36-7），视图层再渲染一次就是同一子任务出现两遍；
 * ③ `emit('open', task)` 是 Task 26/27 定下的契约，本组件只往上转交，不自己决定点开什么。
 *
 * 2026-11-08 加「批量选择 / 批量删除」：选择态只活在这一层（视图不关心），删除仍走 `removeTask`
 * 这一条墓碑写路径；不弹 `window.confirm`（e2e 与移动端都不吃系统弹窗），改成栏内二次确认。
 */
const props = defineProps<{ tasks: Task[]; emptyText: string; showCompleted?: boolean; draggable?: boolean }>()
const emit = defineEmits<{ open: [task: Task]; drag: [task: Task] }>()

const selecting = ref(false)
const selected = ref<string[]>([])
const confirming = ref(false)
const busy = ref(false)
const error = ref<string | null>(null)

const tree = computed(() => {
  const live = props.tasks.filter((t) => (props.showCompleted ? true : t.done_at === null))
  return buildTree({ ...input(), tasks: live }, live)
})

const allIds = computed((): string[] => {
  const out: string[] = []
  const walk = (nodes: TaskNode[]): void => {
    for (const n of nodes) { out.push(n.id); walk(n.children) }
  }
  walk(tree.value)
  return out
})

/** 选中父任务时把它的整棵子树一起选中：只删父行会把子任务留成孤儿。 */
function subtreeIds(id: string): string[] {
  const find = (nodes: TaskNode[]): TaskNode | null => {
    for (const n of nodes) {
      if (n.id === id) return n
      const hit = find(n.children)
      if (hit !== null) return hit
    }
    return null
  }
  const node = find(tree.value)
  if (node === null) return [id]
  const out: string[] = []
  const walk = (n: TaskNode): void => { out.push(n.id); n.children.forEach(walk) }
  walk(node)
  return out
}

const toggle = (id: string): void => {
  confirming.value = false
  const group = subtreeIds(id)
  const had = selected.value.includes(id)
  selected.value = had
    ? selected.value.filter((x) => !group.includes(x))
    : [...new Set([...selected.value, ...group])]
}

const toggleAll = (): void => {
  confirming.value = false
  selected.value = selected.value.length === allIds.value.length ? [] : [...allIds.value]
}

const start = (): void => {
  selecting.value = true
  selected.value = []
  confirming.value = false
  error.value = null
}

const cancel = (): void => {
  selecting.value = false
  selected.value = []
  confirming.value = false
  error.value = null
}

async function removeSelected(): Promise<void> {
  if (selected.value.length === 0) return
  if (!confirming.value) { confirming.value = true; return }
  busy.value = true
  error.value = null
  const failed: string[] = []
  try {
    for (const id of [...selected.value]) {
      try { await removeTask(id) } catch { failed.push(id) }
    }
    if (failed.length > 0) error.value = `${String(failed.length)} 条没删掉，请重试`
    selected.value = []
    confirming.value = false
    if (failed.length === 0) selecting.value = false
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <EmptyState v-if="!tree.length" :text="emptyText" />
  <div v-else class="wrap">
    <div class="batch">
      <button v-if="!selecting" type="button" class="ghost" data-action="batch-start" @click="start">批量选择</button>
      <template v-else>
        <span class="count" data-test="batch-count">已选 {{ selected.length }} 条</span>
        <button type="button" class="ghost" data-action="batch-all" @click="toggleAll">
          {{ selected.length === allIds.length ? '取消全选' : '全选' }}
        </button>
        <button
          type="button" class="danger" :disabled="busy || selected.length === 0"
          data-action="batch-delete" @click="removeSelected"
        >
          {{ busy ? '正在删除…' : confirming ? `确认删除 ${selected.length} 条` : '删除选中' }}
        </button>
        <button type="button" class="ghost" data-action="batch-cancel" @click="cancel">取消</button>
      </template>
    </div>
    <p v-if="error" class="danger note" role="alert" data-test="batch-error">{{ error }}</p>
    <div class="list">
      <TaskRow
        v-for="node in tree" :key="node.id" :task="node" :children="node.children" :draggable="draggable"
        :select-mode="selecting" :selected-ids="selected"
        @open="emit('open', $event)" @drag="emit('drag', $event)" @select="toggle"
      />
    </div>
  </div>
</template>

<style scoped>
.wrap { display: grid; gap: 6px; }
.batch { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 6px; min-height: 32px; }
.batch button { min-height: 30px; padding: 0 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--muted); cursor: pointer; font-size: 12px; }
.batch button:hover { color: var(--fg); }
.batch .danger { border-color: color-mix(in srgb, var(--danger) 35%, var(--line)); color: var(--danger); }
.batch .danger:disabled { opacity: .5; cursor: not-allowed; }
.batch .count { margin-right: auto; font-size: 12px; color: var(--accent); font-weight: 600; }
.list { display: grid; }
.note { margin: 0; font-size: 12px; }
@media (pointer: coarse) { .batch button { min-height: var(--touch-min); min-width: var(--touch-min); } }
</style>
