<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ priority: 0 | 1 | 2 | 3 | 4 }>()

const LABEL = { 1: '低', 2: '中', 3: '高', 4: '紧急' } as const
const COLOR = { 1: '#6b7280', 2: '#2563eb', 3: '#b45309', 4: '#b42318' } as const

/**
 * 无优先级（0）那一格是 `null`，不是一个"类型上写着有、运行时其实没有"的字符串（R36-5）。
 *
 * 正文写的是 `LABEL[props.priority as 1 | 2 | 3 | 4]`：`as` 只是把类型蒙过去，priority 为 0 时
 * `v-if` 虽然挡住了渲染，这两个 computed 仍然算过一次并交出 `undefined`。
 * 这里把渲染条件与 label/color 收成同一个来源：`level === null` 就是不渲染，没有第二套判据。
 */
const level = computed(() => (props.priority === 0 ? null : { label: LABEL[props.priority], color: COLOR[props.priority] }))
</script>

<template>
  <span v-if="level" class="pri" :style="{ background: level.color }" :aria-label="`优先级：${level.label}`" :title="level.label" />
</template>

<style scoped>
.pri { width: 8px; height: 8px; border-radius: 50%; display: inline-block; flex: none; }
</style>
