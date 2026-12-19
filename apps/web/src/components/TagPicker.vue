<script setup lang="ts">
import { computed } from 'vue'
import { attachTag, detachTag, state } from '../stores/data.js'

/**
 * 标签勾选器：勾即 `attachTag`、取消即 `detachTag`（写入一律走装配层，组件不碰行对象，R36-6）。
 *
 * 只列**活标签**：墓碑标签勾上去就是一条指向不存在标签的关联行，另一台设备同步回来是脏数据。
 *
 * 失败沿 `error` 事件交回抽屉显示（R37-5）：正文那句 `void attachTag(...)` 把校验器的中文
 * 吞成一句没人接的 rejection，用户看到的是"点了复选框什么也没发生"。
 */
const props = defineProps<{ taskId: string }>()
const emit = defineEmits<{ error: [string] }>()

const tags = computed(() => state.tags.filter((t) => t.deleted_at === null))
const on = (id: string): boolean =>
  state.taskTags.some((x) => x.task_id === props.taskId && x.tag_id === id && x.deleted_at === null)

async function toggle(id: string, checked: boolean): Promise<void> {
  try {
    if (checked) await attachTag(props.taskId, id)
    else await detachTag(props.taskId, id)
  } catch (e: unknown) {
    emit('error', e instanceof Error ? e.message : '标签更新失败，请稍后重试')
  }
}
</script>

<template>
  <div class="picker row">
    <label v-for="t in tags" :key="t.id" class="row chip">
      <input type="checkbox" :checked="on(t.id)" :data-tag="t.id" @change="toggle(t.id, ($event.target as HTMLInputElement).checked)" />
      {{ t.name }}
    </label>
    <span v-if="!tags.length" class="muted">还没有标签</span>
  </div>
</template>

<style scoped>
.picker { flex-wrap: wrap; }
.chip { gap: var(--sp-1); border: 1px solid var(--line); border-radius: var(--radius); padding: 2px var(--sp-2); }
/* 2026-11-09 手机端审计：芯片整条实测 26px 高 —— 它才是"点一下勾上"的有效点击面
   （里面那枚 checkbox 只有 13px，`e2e/mobile.spec.ts` 对它有显式豁免，但豁免的是那枚框，
   不是整条芯片）。粗指针档让芯片自己到 44px。 */
@media (pointer: coarse) {
  .chip { min-height: var(--touch-min); }
}
</style>
