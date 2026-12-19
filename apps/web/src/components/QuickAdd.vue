<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { dayKeyInTz, type Task } from '@tupor/core'
import { addReminder, addTag, addTask, attachTag, state } from '../stores/data.js'
import { pendingQuickAddText, takeFocusAdd, takeQuickAdd } from '../stores/ui.js'
import { nowStamp } from '../lib/clock.js'
import { describeQuickAdd, parseQuickAdd } from '../lib/quickadd.js'
import { wallToUtc } from '../lib/due.js'

/**
 * 快速添加：这个应用的主输入口（spec §11）。
 * 标题语法糖（`今天/明天/后天/大后天/周X/每天…/!1..!4/#标签`）住在 `lib/quickadd.ts`，本组件只负责
 * 「解析 → 交装配层写 → 把解析结果回显给用户」。
 *
 * 三条口径：
 * ① **只有一条写路径**：解析出来的是 `addTask` 的入参形状，落库仍然走「校验 → 写入 → 就地合并 → 通知引擎」；
 *    语法糖不许另开第二条写入的门（否则重复任务的锚点、脏标记与 LWW 的戳就有一套自己的算法了）。
 * ② **回显是语法糖的一部分**：`hint` 那一行写的就是"这句话被理解成了什么"，用户不必猜。
 * ③ 打了 `#标签` 却没建上任务才算失败；任务已经建上、标签失败时**只说标签**（`applyTags`），
 *    不能因为后置步骤把用户已经记下的那一句抹掉。
 *
 * `dueAt`/`allDay` 两个 prop 是今日视图（Task 27）建「今天的任务」的入口，保留（R36-9）。
 * 用户在同一句里写了日期语法糖时**以语法糖为准**：那句「明天」是这一行里最明确的意图，
 * 而 prop 只是"你现在站在哪一屏"。
 */
const props = defineProps<{ listId: string; parentId?: string | null; dueAt?: number | null; allDay?: boolean }>()
const emit = defineEmits<{ added: [task: Task] }>()

const text = ref('')
const box = ref<HTMLInputElement | null>(null)
const error = ref<string | null>(null)
const busy = ref(false)
const showDetails = ref(false)
const dueDate = ref('')
const dueTime = ref('')
const priorityChoice = ref(-1)

/**
 * 挂载时兑现那一笔「按 n 要聚焦主输入口」的请求（`stores/ui.ts` 的 `takeFocusAdd`）。
 * 取走即归位：没有请求的那次挂载不许抢焦点（否则进某一屏就被莫名定位到输入框）。
 *
 * 同一刻兑现桌面快速添加小窗递来的那一行（P2 Task 12）：先填进输入框再走**同一个** `submit()` ——
 * 解析、校验、标脏、就地合并、通知引擎全部复用主输入口这一条路，不为小窗另开写入口。
 * 输入口挂载时取走即归位；窗口还开着时由下面那条 watch 兑现（用户可能刚切到别的屏）。
 */
const applyQueuedQuickAdd = (): void => {
  const queued = takeQuickAdd()
  if (queued === null) return
  resetDetails()
  text.value = queued
  void submit()
}
onMounted(() => {
  if (takeFocusAdd()) box.value?.focus()
  applyQueuedQuickAdd()
})
watch(pendingQuickAddText, (value) => {
  if (value !== null) applyQueuedQuickAdd()
})

const draft = computed(() => parseQuickAdd(text.value, nowStamp(), state.tz))
const hint = computed(() => {
  const bits: string[] = []
  if (dueDate.value !== '') bits.push(`${dueDate.value}${dueTime.value === '' ? ' 全天' : ` ${dueTime.value}`}`)
  else if (dueTime.value !== '') bits.push(`今天 ${dueTime.value}`)
  if (priorityChoice.value >= 0) bits.push(['无优先级', '低优先级', '中优先级', '高优先级', '紧急'][priorityChoice.value] ?? '')
  const base = describeQuickAdd(draft.value, nowStamp(), state.tz)
  return bits.length === 0 ? base : `${base} · ${bits.filter(Boolean).join(' · ')}`
})

function resetDetails(): void {
  dueDate.value = ''
  dueTime.value = ''
  priorityChoice.value = -1
  showDetails.value = false
}
watch(text, (v) => { if (v.trim() === '') resetDetails() })

const messageOf = (e: unknown): string => (e instanceof Error && e.message ? e.message : '操作失败，请稍后重试')

/** 逐个标签各自失败各自说：前面打上的仍然算数。 */
async function applyTags(taskId: string, names: string[]): Promise<void> {
  for (const name of names) {
    try {
      // 同名复用：标签表没有唯一约束，服务器也不合并（README §9-1 那条同源的事），
      // 每次打标签都新建一条就会长出一排「重要」。
      const known = state.tags.find((t) => t.deleted_at === null && t.name === name)
      const tag = known ?? await addTag(name)
      await attachTag(taskId, tag.id)
    } catch (e: unknown) {
      error.value = `任务已记下，但标签 #${name} 没打上（${messageOf(e)}）`
    }
  }
}

async function submit(): Promise<void> {
  const raw = text.value
  if (!raw.trim()) return
  const parsed = draft.value
  if (!parsed.title) {
    // 只写了「今天 #家」这种纯语法糖：句子本身不能当标题，但这句话要说明白（否则用户以为点没反应）。
    error.value = '标题不能为空：除了日期、标签和优先级，还要写一件具体的事'
    return
  }
  busy.value = true
  error.value = null
  try {
    // 输入框里的日期语法糖仍是主路径；下面那排控件是「显式选择」，一旦选了就以控件为准。
    let due_at = parsed.due_at ?? props.dueAt ?? null
    let allDay = parsed.due_at !== null ? parsed.all_day : props.allDay ?? false
    if (dueDate.value !== '') {
      due_at = wallToUtc(`${dueDate.value}T${dueTime.value === '' ? '00:00' : dueTime.value}`, state.tz)
      allDay = dueTime.value === ''
    } else if (dueTime.value !== '') {
      const baseDate = dayKeyInTz(parsed.due_at ?? props.dueAt ?? nowStamp(), state.tz)
      due_at = wallToUtc(`${baseDate}T${dueTime.value}`, state.tz)
      allDay = false
    }
    const priority = (priorityChoice.value >= 0 ? priorityChoice.value : parsed.priority) as 0 | 1 | 2 | 3 | 4
    const t = await addTask({
      title: parsed.title,
      list_id: props.listId,
      parent_id: props.parentId ?? null,
      ...(due_at !== null ? { due_at, all_day: allDay } : {}),
      priority,
      repeat_rule: parsed.repeat_rule,
    })
    text.value = ''
    resetDetails()
    emit('added', t)
    await applyTags(t.id, parsed.tagNames)
    // `@` 那一档解析出的提醒必须在这里真的交出去：1e 只做到"预告里看得见"，
    // 于是 `买牛奶 @18:30` 吃掉字符、念出预告、库里一条都不建 —— 用户会以为提醒设好了。
    // 口径照 `#标签` 那一族：任务已经建成，提醒写失败就只说提醒这一句（外层 catch 显示中文原话）。
    for (const r of parsed.reminders) await addReminder(t.id, { kind: 'at', remind_at: r.remind_at }, r.channel)
  } catch (e: unknown) {
    // 校验器只给中文句子、不给机器码，所以错误就地显示这句话（R36-8）：
    // 只 console.error 然后静默过去，用户看到的是"敲了回车什么也没发生"。
    error.value = messageOf(e)
  } finally {
    busy.value = false
  }
}

/**
 * R36-4：中文输入法确认候选词的那一下同样是 `keydown` + Enter，`isComposing` 为真。
 * 不挡住就是把「顺手多建一条任务」或「半截拼音当标题」放进主输入口 —— 这是 P1 主路径上的数据污染，
 * 不是国际化锦上添花。候选词确认之后（`compositionend`）的普通回车 `isComposing` 已是 false，不会误伤。
 */
function onEnter(e: KeyboardEvent): void {
  if (e.isComposing) return
  void submit()
}
</script>

<template>
  <form class="quick row" @submit.prevent="submit">
    <input
      ref="box"
      v-model="text"
      type="text"
      data-test="quick-add"
      :disabled="busy"
      placeholder="添加任务：今天 / 周五 / 每天 / #标签 / !3（关键词前后空一格），回车保存"
      aria-label="添加任务"
      @keydown.enter.prevent="onEnter"
    />
    <button v-if="text.trim() !== ''" type="button" class="details-toggle" data-test="quick-details-toggle" @click="showDetails = !showDetails">
      {{ showDetails ? '收起时间/优先级' : '时间/优先级' }}
    </button>
    <div v-if="showDetails && text.trim() !== ''" class="details">
      <label>日期<input v-model="dueDate" type="date" data-test="quick-date" /></label>
      <label>时间<input v-model="dueTime" type="time" data-test="quick-time" /></label>
      <label>优先级
        <select v-model.number="priorityChoice" data-test="quick-priority">
          <option :value="-1">按输入</option>
          <option :value="0">无</option>
          <option :value="1">低</option>
          <option :value="2">中</option>
          <option :value="3">高</option>
          <option :value="4">紧急</option>
        </select>
      </label>
    </div>
    <p v-if="hint" class="muted hint" data-test="quick-hint">理解为：{{ hint }}</p>
    <p v-if="error" class="danger hint" role="alert">{{ error }}</p>
  </form>
</template>

<style scoped>
.quick { flex-wrap: wrap; }
.quick > input { flex: 1; min-width: 0; padding: 8px var(--sp-2); border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); }
.quick > input:focus { border-color: var(--accent); }
.quick > input:disabled { opacity: .6; cursor: progress; }
.hint { width: 100%; margin: 0; font-size: 12px; }
.details-toggle { border: 1px solid var(--line); background: var(--surface); color: var(--muted); border-radius: 8px; padding: 0 10px; height: 32px; cursor: pointer; font-size: 12px; }
.details { width: 100%; display: flex; flex-wrap: wrap; gap: 8px; padding-top: 4px; }
.details label { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }
.details input, .details select { height: 32px; padding: 0 8px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--fg); font: inherit; }
/* 2026-11-09 手机端审计：`时间/优先级` 开关 32px、展开后的日期/时间/优先级三枚 32px。
   输入口本体（34px）由 `theme.css` 的粗指针档统一抬到 44。 */
@media (pointer: coarse) {
  .details-toggle { min-height: var(--touch-min); }
  .details input, .details select { min-height: var(--touch-min); }
}
</style>
