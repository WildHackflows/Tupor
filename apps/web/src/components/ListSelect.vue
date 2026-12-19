<script setup lang="ts">
import { computed } from 'vue'
import type { List } from '@tupor/core'
import { state } from '../stores/data.js'

/**
 * 清单选择器：候选只有**没进回收站、也没归档**的清单。
 * 归档是用户主动收起来的那一格，从任务抽屉里把任务挪回归档清单该走清单那一屏（Task 29）。
 *
 * 当前值落在候选之外（任务本来就在归档或已删的清单里）时补一条**禁用**项：
 * 不加这一条 `select` 显示成"什么都没选"，用户看不出任务的去处，
 * 顺手改一下标题就提交 → 看着没动过清单，实际表单里那一格还是原值，界面对不上。
 * 禁用而不是可选：点它回去等于把任务塞进归档，那不是这一屏的动作。
 */
const props = defineProps<{ modelValue: string }>()
defineEmits<{ 'update:modelValue': [string] }>()

const isPickable = (l: List): boolean => l.deleted_at === null && l.archived_at === null
const options = computed(() => state.lists.filter(isPickable))
const current = computed(() => state.lists.find((l) => l.id === props.modelValue) ?? null)
const showFallback = computed(() => {
  const cur = current.value
  return cur !== null && !isPickable(cur)
})
const fallbackLabel = computed(() => {
  const cur = current.value
  if (!cur) return ''
  return `${cur.name}（${cur.deleted_at === null ? '已归档' : '已删除'}）`
})
</script>

<template>
  <select :value="modelValue" data-field="list_id" aria-label="所属清单" @change="$emit('update:modelValue', ($event.target as HTMLSelectElement).value)">
    <option v-if="showFallback" :value="modelValue" data-list-fallback disabled>{{ fallbackLabel }}</option>
    <option v-for="l in options" :key="l.id" :value="l.id" :data-list="l.id">{{ l.name }}</option>
  </select>
</template>

<style scoped>
/* 2026-11-09 手机端审计：这枚 `<select>` 住在任务编辑器里，父组件的 scoped 规则够不着它的作用域，
   而它原生高度只有约 28px。触摸目标由这一格自己负责（桌面档不动）。 */
@media (pointer: coarse) {
  select { min-height: var(--touch-min); }
}
</style>
