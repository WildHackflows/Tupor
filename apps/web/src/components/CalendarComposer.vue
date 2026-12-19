<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { isHoliday } from 'chinese-days'
import type { Task } from '@tupor/core'
import { addTask } from '../stores/data.js'
import { wallToUtc } from '../lib/due.js'

/**
 * 日历的「新增日程」表单（2026-11-08 用户现场要求：能设时间、批量排期、跳过法定节假日）。
 *
 * 为什么不是复用 `QuickAdd`：那个输入口是「一句话快速记一条」，它的 `dueAt` 只有一个时刻、
 * 没有时间选择、也没有批量；硬塞三个开关进去会把今日页的主输入口也一起变形。
 * 这里仍然只走 `addTask` 这一条写路径（校验、标脏、就地合并、通知引擎都在里面），
 * 不另开写库的门。
 *
 * 节假日数据来自 `chinese-days`（官方公告的 2004–2026 法定节假日/调休表）；批量的星期筛选
 * 已经排除了周末，所以 `isHoliday` 在这里等价于"法定节假日"（含调休放假日）。
 */
const props = defineProps<{ listId: string; dayKey: string | null; today: string; tz: string }>()
const emit = defineEmits<{ added: [tasks: Task[]] }>()

const mode = ref<'single' | 'batch'>('single')
const title = ref('')
const time = ref('09:00')
const allDay = ref(false)
const startDate = ref(props.dayKey ?? props.today)
const endDate = ref(props.dayKey ?? props.today)
const weekdays = ref<number[]>([1, 2, 3, 4, 5])
const skipHolidays = ref(false)
const busy = ref(false)
const error = ref<string | null>(null)
const result = ref<string | null>(null)

const WEEK = [
  { value: 1, label: '一' }, { value: 2, label: '二' }, { value: 3, label: '三' },
  { value: 4, label: '四' }, { value: 5, label: '五' }, { value: 6, label: '六' }, { value: 0, label: '日' },
] as const

watch(() => props.dayKey, (key) => {
  if (key === null) return
  startDate.value = key
  endDate.value = key
})

const dateOf = (key: string): Date => new Date(`${key}T00:00:00Z`)
const keyOf = (d: Date): string => d.toISOString().slice(0, 10)

/** 起止之间的每一天（含两端）。上限 366 天：一个手滑的年份输入不该在浏览器里造一万条任务。 */
const range = computed((): string[] => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate.value) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate.value)) return []
  const a = dateOf(startDate.value)
  const b = dateOf(endDate.value)
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime()) || b < a) return []
  const out: string[] = []
  for (let d = a; d <= b && out.length < 366; d = new Date(d.getTime() + 86_400_000)) out.push(keyOf(d))
  return out
})

const pickedDates = computed((): string[] => range.value.filter((key) => {
  const dow = dateOf(key).getUTCDay()
  if (!weekdays.value.includes(dow)) return false
  if (skipHolidays.value) {
    // chinese-days 收录到 2026；2027 之后的官方安排还没公布，读不到就按「不是假日」处理，
    // 不让一次跨年排期因为数据边界直接抛错。
    try { if (isHoliday(key)) return false } catch { /* 数据未收录 */ }
  }
  return true
}))

const countText = computed((): string => {
  if (mode.value === 'single') return props.dayKey ?? props.today
  return `${String(pickedDates.value.length)} 天（${startDate.value} 至 ${endDate.value}）`
})

function toggleWeekday(v: number): void {
  weekdays.value = weekdays.value.includes(v)
    ? weekdays.value.filter((x) => x !== v)
    : [...weekdays.value, v]
}

async function submit(): Promise<void> {
  const text = title.value.trim()
  if (text === '') { error.value = '先写一件具体的事'; return }
  if (mode.value === 'batch' && pickedDates.value.length === 0) {
    error.value = '这个范围里没有可排的日期：换一段日期、勾上星期，或关掉「跳过法定节假日」'
    return
  }
  error.value = null
  result.value = null
  busy.value = true
  try {
    const dates = mode.value === 'single' ? [props.dayKey ?? props.today] : pickedDates.value
    const made: Task[] = []
    for (const key of dates) {
      const due = allDay.value ? wallToUtc(`${key}T00:00`, props.tz) : wallToUtc(`${key}T${time.value}`, props.tz)
      if (due === null) throw new Error(`读不出 ${key} ${time.value} 这个时刻（时区 ${props.tz}）`)
      made.push(await addTask({
        title: text, list_id: props.listId, due_at: due, all_day: allDay.value,
      }))
    }
    emit('added', made)
    result.value = `已添加 ${String(made.length)} 条${allDay.value ? '（全天）' : `（${time.value}）`}`
    title.value = ''
  } catch (e: unknown) {
    error.value = e instanceof Error && e.message !== '' ? e.message : '没添上，稍后再试一次'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="composer" data-test="calendar-composer">
    <div class="tabs" role="tablist" aria-label="新增方式">
      <button type="button" role="tab" :aria-selected="mode === 'single'" :class="{ on: mode === 'single' }" @click="mode = 'single'">单次</button>
      <button type="button" role="tab" :aria-selected="mode === 'batch'" :class="{ on: mode === 'batch' }" @click="mode = 'batch'">批量排期</button>
    </div>

    <label class="field title-field">
      <span>日程</span>
      <input v-model="title" type="text" maxlength="500" placeholder="例如：晨会 / 跑步 / 读书" data-test="calendar-title" @keydown.enter.prevent="submit" />
    </label>

    <div class="line">
      <label v-if="mode === 'single'" class="field">
        <span>日期</span>
        <strong>{{ dayKey ?? today }}</strong>
      </label>
      <template v-else>
        <label class="field">
          <span>从</span>
          <input v-model="startDate" type="date" data-test="calendar-start" />
        </label>
        <label class="field">
          <span>到</span>
          <input v-model="endDate" type="date" data-test="calendar-end" />
        </label>
      </template>
      <label class="field">
        <span>时间</span>
        <input v-model="time" type="time" :disabled="allDay" data-test="calendar-time" />
      </label>
      <label class="check">
        <input v-model="allDay" type="checkbox" data-test="calendar-allday" /> 全天
      </label>
    </div>

    <template v-if="mode === 'batch'">
      <div class="weekdays" role="group" aria-label="星期">
        <button
          v-for="w in WEEK" :key="w.value" type="button"
          :class="{ on: weekdays.includes(w.value) }" :aria-pressed="weekdays.includes(w.value)"
          @click="toggleWeekday(w.value)"
        >{{ w.label }}</button>
      </div>
      <button
        type="button" class="holiday-toggle" :class="{ on: skipHolidays }"
        :aria-pressed="skipHolidays" data-test="calendar-skip-holidays"
        @click="skipHolidays = !skipHolidays"
      >
        {{ skipHolidays ? '已跳过法定节假日' : '跳过法定节假日' }}（{{ pickedDates.length }} 天可排）
      </button>
    </template>

    <p class="muted hint">将建在 {{ countText }}</p>
    <p v-if="error" class="danger hint" role="alert" data-test="calendar-error">{{ error }}</p>
    <p v-else-if="result" class="ok hint" role="status" data-test="calendar-result">{{ result }}</p>

    <div class="actions">
      <button class="primary" type="button" :disabled="busy" data-test="calendar-submit" @click="submit">
        {{ busy ? '正在添加…' : mode === 'single' ? '添加到日历' : `批量添加 ${pickedDates.length} 条` }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.composer { display: grid; gap: 10px; }
.tabs { display: inline-flex; gap: 4px; padding: 3px; border-radius: 10px; background: var(--soft); width: fit-content; }
.tabs button { border: 0; background: transparent; padding: 5px 12px; border-radius: 8px; cursor: pointer; color: var(--muted); font-size: 13px; }
.tabs button.on { background: var(--surface); color: var(--fg); box-shadow: 0 1px 2px rgba(0,0,0,.06); }
.field { display: grid; gap: 3px; min-width: 0; }
.field > span { font-size: 11px; color: var(--muted); }
.field input { height: 36px; padding: 0 10px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); color: var(--fg); font: inherit; }
.field strong { font-size: 14px; padding-top: 8px; }
.title-field input { height: 42px; font-size: 15px; }
.line { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; }
.check { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--muted); padding-bottom: 8px; }
.check input { width: 16px; height: 16px; accent-color: var(--accent); }
.weekdays { display: flex; gap: 4px; flex-wrap: wrap; }
.weekdays button { width: 34px; height: 34px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); cursor: pointer; color: var(--muted); }
.weekdays button.on { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.holiday-toggle { justify-self: start; min-height: 32px; padding: 0 12px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); color: var(--muted); cursor: pointer; }
.holiday-toggle.on { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.hint { margin: 0; font-size: 12px; }
.ok { color: var(--ok); }
.actions { display: flex; justify-content: flex-end; }
.primary { min-height: 38px; padding: 0 18px; border: 0; border-radius: 10px; background: var(--accent); color: #fff; font-weight: 600; cursor: pointer; }
.primary:disabled { opacity: .6; cursor: progress; }
@media (pointer: coarse) {
  .tabs button, .weekdays button, .primary { min-height: var(--touch-min); min-width: var(--touch-min); }
  .field input { min-height: var(--touch-min); }
  /* 2026-11-09 手机端审计：`全天` 那枚标签 30px、`跳过法定节假日` 32px —— 勾选框的有效点击面是标签。 */
  .check, .holiday-toggle { min-height: var(--touch-min); }
}
</style>
