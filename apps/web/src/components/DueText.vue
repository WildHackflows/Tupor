<script setup lang="ts">
import { computed } from 'vue'
import { formatDueLabel } from '@tupor/core'
import { state } from '../stores/data.js'

/**
 * 截止日文案：`state.now`/`state.tz` 是 store 的派生输入而不是 prop（R36-7），
 * 跟着钟走的机制在 Task 25 的外壳里（分钟级走针写 `state.now`），这里只负责读。
 *
 * 文案口径与 tone 都由 core 的 `formatDueLabel` 定（`packages/core/src/time.ts`）：
 * 「今天 / 明天 / 后天 / 昨天 / 前天 / N 天前 / MM/DD 周X」，tone 只有 `none|today|overdue|future` 四值。
 */
const props = defineProps<{ due_at: number | null; all_day: boolean }>()
const shown = computed(() => formatDueLabel(props.due_at, props.all_day, state.now, state.tz))
</script>

<template><span v-if="shown.text" class="due" :class="shown.tone">{{ shown.text }}</span></template>

<style scoped>
.due { padding: 2px 8px; border-radius: 999px; background: var(--soft); font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.due.overdue { background: #fef3f2; color: var(--danger); font-weight: 600; }
.due.today { background: var(--accent-soft); color: var(--accent); }
</style>
