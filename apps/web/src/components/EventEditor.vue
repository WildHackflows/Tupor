<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { type CalendarEvent } from '@tupor/core'
import { patchEvent, removeEvent, state } from '../stores/data.js'
import { utcToWall, wallToUtc } from '../lib/due.js'
import {
  calendarAvailable, listCalendars, needsWriteBack, updateSystemEvent, deleteSystemEvent, writeSystemEvent,
  type NativeCalendar,
} from '../lib/calendar-bridge.js'

/**
 * 日程详情抽屉（2026-12-16，CalDAV / Nextcloud）。
 *
 * 与 `TaskEditor.vue` 的差别只有两处，其余形状刻意保持一致（同一套 `.editor` 样式、
 * 同样的"点遮罩/ESC 关"、同样的 `data-test` 命名）：
 *
 * ① **它有"写回系统日历"这一步**。`caldav` 来源的行改完必须把改动推回 `CalendarContract`，
 *    由 DAVx⁵ 转成 CalDAV PUT —— 否则用户在 Tupor 里改了时间，下次系统同步又被 Nextcloud 覆盖回去，
 *    而界面上完全看不出发生了什么。这一步失败**不回滚本地**：本地那一份已经是用户想要的样子，
 *    回滚只会让他的编辑凭空消失；失败时把中文原因显示出来，让他知道"系统日历里那条还没改"。
 *
 * ② **它不显示"完成"**。日程没有完成态 —— 加一个勾选框只会让人以为能勾掉，
 *    而日历协议里没有这个东西。
 *
 * 与 `TaskEditor` 同一条可达性口径：所有控件在粗指针档吃 `--touch-min`，输入框字号 16px（iOS 聚焦不放大）。
 */
const props = defineProps<{ event: CalendarEvent }>()
const emit = defineEmits<{ close: [] }>()

const title = ref(props.event.title)
const note = ref(props.event.note)
const location = ref(props.event.location)
const startLocal = ref(utcToWall(props.event.start_at, state.tz))
const endLocal = ref(utcToWall(props.event.end_at, state.tz))
const allDay = ref(props.event.all_day)
const remind = ref(props.event.remind_minutes)
const busy = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
/** 标题输入框：抽屉一打开就把焦点给它（键盘用户不用先 Tab 一圈才找得到第一个字段）。 */
const titleInput = ref<HTMLInputElement | null>(null)

/** 打开另一条日程时把表单换成它的值（同一实例复用，`v-if` 只控制挂载）。 */
watch(() => props.event.id, () => {
  title.value = props.event.title
  note.value = props.event.note
  location.value = props.event.location
  startLocal.value = utcToWall(props.event.start_at, state.tz)
  endLocal.value = utcToWall(props.event.end_at, state.tz)
  allDay.value = props.event.all_day
  remind.value = props.event.remind_minutes
  error.value = null
  notice.value = null
})

/**
 * 墙钟↔UTC 的正反两向**不再在本文件里写**（2026-12-16 收口）。
 *
 * 这里原来自己写了两段 `Intl` 换算（`toLocalInput` / `fromLocalInput`），与 `lib/due.ts` 的
 * `utcToWall` / `wallToUtc` 是**同一件事的第二份实现**，而且形状不同：
 * - 取偏移用 `timeZoneName: 'longOffset'` 再解 `GMT±HH:MM`，只做**一趟**校正 ——
 *   夏令时跳表那一天（当地那天的偏移在一天里变过一次）会差一小时；
 * - `lib/due.ts` 那两份是**两趟校正**，而且兜住了非法 IANA 名与 `hour12: false` 在个别引擎上
 *   把午夜给成 `'24'` 的坑，还有 `editor.test.ts` 一整组 DST 边界用例钉着。
 *
 * 两处各写一遍的代价不是"多几行"，而是**同一条日程在两个屏上显示不同的时刻**：
 * 日历格子上那句 `09:00–10:30` 走 `lib/due.ts`，而抽屉里这两个输入框走本文件 ——
 * 只要有一天它们漂开，用户就会看到"格子里 09:00、点开变 08:00"。
 */

const writable = computed(() => calendarAvailable() && needsWriteBack(props.event))

/**
 * 手建日程要写进哪个系统日历。
 *
 * 只在**需要写**的时候才去问系统（`onMounted` 里那一段）：`listCalendars()` 是一次跨进程查询，
 * 每打开一条日程就问一遍是白花的。挑第一个**可写**的 —— 只读日历（订阅的、别人共享只读的）
 * 写进去会被系统 reject，而那句英文错看起来像"日历功能坏了"。
 *
 * 用户没有可写日历时保持 `null`，保存那条路径会如实告诉他"到点不会响"，而不是静默失败。
 */
const targetCalendarId = ref<string | null>(null)
const targetName = ref('')
const calendarList = ref<NativeCalendar[]>([])

async function loadTargets(): Promise<void> {
  if (!calendarAvailable()) return
  try {
    calendarList.value = await listCalendars()
    const first = calendarList.value.find((c) => c.writable)
    targetCalendarId.value = first?.id ?? null
    targetName.value = first?.name ?? ''
  } catch (e: unknown) {
    // 列不出来不是致命错：日程照样本机保存，只是不写系统日历。错误留给保存那一句说。
    console.error('列系统日历时出错（本机日程照常保存，只是不会写进系统日历）：', e)
  }
}

/**
 * Esc 关抽屉 —— 与 `TaskEditor.vue:361` 逐字同一口径（R37-8）。
 *
 * `@keydown.esc` 挂在 `<aside>` 上只有焦点落进抽屉才收得到，而键盘用户完全可能焦点还在外面
 * （比如刚从格子上点开这一条）：挂 `document` 是唯一能覆盖那条路径的位置。
 * `onBeforeUnmount` 摘的是**同一个函数引用**，漏摘就是给下一个抽屉之外的一切留一只幽灵手。
 *
 * 两个编辑器长得一样、位置一样，却只有一个关得掉 —— 用户会以为应用卡住了。
 */
function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  // 保存/删除正在进行时不关：那会把用户刚点的动作连同一句结果提示一起吞掉。
  if (busy.value) return
  emit('close')
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown)
  // 焦点交给标题框：抽屉一出现，键盘用户的第一下 Tab 才落在"下一个字段"而不是"从头开始"。
  // 用 `nextTick` 之后其实也不必 —— 挂载钩子里 DOM 已经在了，但 `v-if` 与 ref 的赋值顺序
  // 在 SFC 编译产物里不保证，`?.` 兜住"ref 还没挂上"的那一瞬（那不是错误，只是白跑一次）。
  titleInput.value?.focus()
  void loadTargets()
})

onBeforeUnmount(() => { document.removeEventListener('keydown', onKeydown) })

async function save(): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = null
  notice.value = null
  try {
    const start = wallToUtc(startLocal.value, state.tz)
    if (start === null) throw new Error('开始时间填得不对，请重新选一次')
    // 结束留空是**合法**的（零时长日程在库里就是 `end_at: null`），所以这里不把 null 当错误。
    const end = wallToUtc(endLocal.value, state.tz)
    // **"结束必须晚于开始"这条规则不在这里再写一遍**：它在 core 的 `validateCalendarEvent` 里
    // （唯一真相，三端共用同一份中文），`patchEvent` 走的就是那个校验器。这里再判一次等于给同一条
    // 规则开第二个家 —— 而"两处各写一遍、改漏一处"正是本仓反复抓到的同一类缺陷。
    // 这里只兜**类型上必须有**的那一格：`start_at` 是 `number`，`null` 进不了 patch。
    await patchEvent(props.event.id, {
      title: title.value,
      note: note.value,
      location: location.value,
      start_at: start,
      end_at: end,
      all_day: allDay.value,
      remind_minutes: remind.value,
    })
    // 写回系统日历。两条分支，缺任何一条都会让"到点由系统提醒"这件事对一半用户失效：
    // ① `caldav` 来源（从系统日历读回来的）→ `updateEvent`，改的是系统里那一行；
    // ② `local` 来源（在 Tupor 里手建的）且**本机有系统日历** → `insertEvent`，第一次保存才写进去。
    //    少了这一支，用户手建的日程永远不会出现在系统日历里，也就永远不会响 ——
    //    而界面上"提前提醒"那个下拉框会安静地什么都不做。
    if (writable.value) {
      const fresh = state.calendarEvents.find((e) => e.id === props.event.id)
      const eventId = eventIdOf(fresh)
      if (eventId !== null && fresh !== undefined) {
        try {
          await updateSystemEvent(eventId, fresh)
        } catch (e: unknown) {
          // **不回滚本地**：本地那一份已经是用户想要的样子，回滚只会让他的编辑凭空消失。
          notice.value = `本机已改，但系统日历里那一条没改成功（${e instanceof Error ? e.message : '未知原因'}）。下次同步可能把它覆盖回去。`
        }
      } else {
        // 走到这里说明这条是 caldav 来源却没有系统行号（多半是从别的设备同步过来的行，
        // 而本机还没跟系统日历对过一次）。如实说出来，不假装写成功了。
        notice.value = '本机已改；但这条日程还没和本机的系统日历对上号，系统日历里那一条要等下一次同步才会更新。'
      }
    } else if (calendarAvailable() && props.event.source === 'local' && props.event.android_event_id === null) {
      // 手建的第一条：写进系统日历，并把返回的行号存回本机。
      const target = targetCalendarId.value
      if (target === null) {
        notice.value = '本机已保存；但这台设备上没有可写的系统日历，所以到点不会响。去系统日历里建一个日历，或让 DAVx⁵ 同步一个可写的过来。'
      } else {
        const fresh = state.calendarEvents.find((e) => e.id === props.event.id)
        if (fresh !== undefined) {
          try {
            const newId = await writeSystemEvent(fresh, target, state.tz)
            // 把系统行号存回本机：下一次改它走 `updateEvent`，不再 insert 第二遍。
            await patchEvent(props.event.id, { android_event_id: newId, calendar_name: targetName.value })
          } catch (e: unknown) {
            notice.value = `本机已保存，但没能写进系统日历（${e instanceof Error ? e.message : '未知原因'}），所以到点不会响。`
          }
        }
      }
    }
    emit('close')
  } catch (e: unknown) {
    error.value = e instanceof Error && e.message ? e.message : '保存失败，请重试'
  } finally {
    busy.value = false
  }
}

async function remove(): Promise<void> {
  if (busy.value) return
  if (!confirm(`删除日程「${props.event.title}」？`)) return
  busy.value = true
  error.value = null
  try {
    const eventId = eventIdOf(props.event)
    await removeEvent(props.event.id)
    if (writable.value && eventId !== null) {
      try {
        await deleteSystemEvent(eventId)
      } catch (e: unknown) {
        notice.value = `本机已删，但系统日历里那一条没删掉（${e instanceof Error ? e.message : '未知原因'}）。`
      }
    }
    emit('close')
  } catch (e: unknown) {
    error.value = e instanceof Error && e.message ? e.message : '删除失败，请重试'
  } finally {
    busy.value = false
  }
}

/**
 * 系统日历那边的 `Events._ID` —— 写回与删除都靠它。
 *
 * 它存在 `calendar_events.android_event_id` 这一列上，由 `lib/calendar-sync.ts` 在合并时写进去
 * （系统读回来的行本来就带着 `eventId`）。**手建的行是 null**，那是正确行为：
 * `needsWriteBack` 只放 `source='caldav'` 的行进来，手建的在系统日历里还不存在。
 *
 * 这一格最初写成永远返回 null，等于"写回这条路从来没跑过"—— 而界面上它会安静地什么都不发生。
 */
function eventIdOf(e: CalendarEvent | undefined): string | null {
  return e?.android_event_id ?? null
}

/**
 * 开始/结束的展示串（抽屉头部那一句 `09:00–10:30`）。
 *
 * 不用 core 的 `formatDueLabel`：那个函数是给**任务**写的（返回 `{text, tone}`、语义是"昨天/今天/3 天后"），
 * 而日程要的是"几点到几点"。硬套过来会得到「今天 09:00」这种对一场会没用的说法 ——
 * 用户看的是这一天的安排，不是"离现在几天"。
 *
 * 时刻换算走 `lib/due.ts` 的 `utcToWall`（与日历格子上那一句是**同一份实现**）：
 * 本文件此前自己写了一段 `Intl` + `hourCycle: 'h23'`，而那正是"两个屏显示同一场会、
 * 时刻却不一致"这类缺陷的温床。
 */
const startLabel = computed(() => {
  const hm = (ms: number): string => utcToWall(ms, state.tz).slice(11)
  return props.event.end_at === null ? hm(props.event.start_at) : `${hm(props.event.start_at)}–${hm(props.event.end_at)}`
})
</script>

<template>
  <aside class="editor" data-test="event-editor" role="dialog" aria-modal="true" aria-label="日程详情">
      <header class="row">
        <h2>日程</h2>
        <button type="button" class="close" data-action="close-editor" aria-label="关闭" @click="emit('close')">✕</button>
      </header>

      <p class="muted meta">{{ startLabel }}<template v-if="event.calendar_name"> · {{ event.calendar_name }}</template></p>

      <label>标题<input ref="titleInput" v-model="title" data-field="title" type="text" maxlength="500" /></label>
      <label>地点<input v-model="location" data-field="location" type="text" maxlength="50" /></label>

      <label class="row check">
        <input v-model="allDay" data-field="all-day" type="checkbox" /> 全天
      </label>

      <label>开始<input v-model="startLocal" data-field="start" type="datetime-local" /></label>
      <label>结束<input v-model="endLocal" data-field="end" type="datetime-local" /></label>

      <label>
        提前提醒
        <select v-model="remind" data-field="remind">
          <option :value="null">不提醒</option>
          <option :value="0">开始时</option>
          <option :value="5">5 分钟前</option>
          <option :value="15">15 分钟前</option>
          <option :value="30">30 分钟前</option>
          <option :value="60">1 小时前</option>
          <option :value="1440">1 天前</option>
        </select>
      </label>
      <!-- 这一句原来写成 `提醒由**系统日历**在到点时弹出` —— 模板里那两枚 `**` 会被原样渲染成
           字面上的星号（Markdown 的加粗语法在 HTML 里没有语义）。要强调就用 `<b>`。 -->
      <p class="muted note">提醒由<b>系统日历</b>在到点时弹出，不依赖 Tupor 在后台运行。</p>

      <label>备注<textarea v-model="note" data-field="note" rows="3" maxlength="20000" /></label>

      <p v-if="error" class="danger note" role="alert">{{ error }}</p>
      <p v-else-if="notice" class="muted note" role="status">{{ notice }}</p>

      <footer class="row">
        <button type="button" class="primary" data-action="save-event" :disabled="busy" @click="save">
          {{ busy ? '保存中…' : '保存' }}
        </button>
        <button type="button" class="danger-btn" data-action="delete-event" :disabled="busy" @click="remove">删除</button>
      </footer>
  </aside>
</template>

<style scoped>
/* 与 `TaskEditor.vue` 的抽屉同一形状：`position: fixed` 贴右边、不吃遮罩、四边吃安全区。
   两个编辑器长得不一样，用户会以为进了两个不同的应用。 */
.editor {
  position: fixed; inset: 0 0 0 auto; width: min(420px, 100%); z-index: 10;
  background: var(--bg); border-left: 1px solid var(--line); overflow: auto;
  padding: max(var(--sp-3), var(--safe-top)) max(var(--sp-3), var(--safe-right)) max(var(--sp-3), var(--safe-bottom)) var(--sp-3);
  display: flex; flex-direction: column; gap: var(--sp-2);
}
header { justify-content: space-between; }
h2 { margin: 0; font-size: 16px; }
.close { border: 0; background: transparent; font-size: 16px; cursor: pointer; padding: 4px 8px; border-radius: 8px; }
.close:hover { background: var(--soft); }
label { display: grid; gap: 4px; font-size: 13px; color: var(--muted); }
label.check { display: flex; align-items: center; gap: var(--sp-1); }
input[type="text"], input[type="datetime-local"], select, textarea {
  font: inherit; color: var(--fg); padding: 6px var(--sp-2); border: 1px solid var(--line);
  border-radius: var(--radius); background: var(--bg); min-width: 0;
}
input:focus, select:focus, textarea:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.note { font-size: 12px; margin: 0; }
.meta { font-size: 13px; margin: 0; }
footer { justify-content: flex-end; gap: var(--sp-2); margin-top: auto; padding-top: var(--sp-2); }
footer button { min-height: 36px; padding: 6px var(--sp-3); border-radius: var(--radius); border: 1px solid var(--line); background: var(--bg); font: inherit; cursor: pointer; }
.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.primary:hover { background: var(--accent-strong); }
.danger-btn { color: var(--danger); border-color: var(--danger); }
/* 粗指针档：所有控件吃 --touch-min，输入框字号 16px（iOS 聚焦不放大）。与 TaskEditor 同一条口径。 */
@media (pointer: coarse) {
  .close, footer button, select { min-height: var(--touch-min); min-width: var(--touch-min); }
  input[type="text"], input[type="datetime-local"], textarea { min-height: var(--touch-min); font-size: 16px; }
}
</style>
