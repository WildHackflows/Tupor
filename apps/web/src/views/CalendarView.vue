<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  dayKeyInTz, eventsOnDayFromIndex, indexEventsByDay, monthGrid, monthLabel, shiftMonth, spansMultipleDays,
  WEEK_LABELS, type CalendarDay, type CalendarEvent, type Task,
} from '@tupor/core'
import { addEvent, INBOX_PENDING_NOTE, ensureInboxList, inboxListId, input, patchTask, state } from '../stores/data.js'
import { dueForDrop } from '../lib/reschedule.js'
import { utcToWall, wallToUtc } from '../lib/due.js'
import { openEditor, requestFocusAdd } from '../stores/ui.js'
import CalendarComposer from '../components/CalendarComposer.vue'
import EventEditor from '../components/EventEditor.vue'
import TaskList from '../components/TaskList.vue'
import EmptyState from '../components/EmptyState.vue'

/**
 * 日历视图（spec §11 的 P4「日历视图」那一格）。
 *
 * 三条实现口径：
 * ① **月偏移而不是"当前月"状态**：锚点永远是 `shiftMonth(state.now, 偏移)`，即"从今天数第 N 个月"。
 *    链式传（翻到 2/28 再翻下一月）会把 1 月 31 日那个锚钳成 28 号，之后一路都是"每月 28 日"；
 *    从固定锚点算偏移就没有这个漂移（`calendar.test.ts` 里那两条钉的就是这两种结果的差别）。
 * ② 每一格显示什么、任务归哪一格，全部由 core 的 `monthGrid` 决定（含"日界只按账号时区算"那条纪律），
 *    本组件只画格子；这里再数一遍就会出现"格子上的数字与点开后列表的行数不一致"。
 * ③ 点格子只是**选中原地显示那一天的任务**，不跳路由：日历上"看这天"是瞬时的浏览动作，
 *    而任务详情抽屉是外壳那一份（`stores/ui.ts` 的 id，R38-4 同源）。
 */
const offset = ref(0)
const pickedKey = ref<string | null>(null)

const anchor = computed(() => shiftMonth(state.now, offset.value, state.tz))
const grid = computed(() => monthGrid(input(), anchor.value))
const title = computed(() => monthLabel(anchor.value, state.tz))
const picked = computed<CalendarDay | null>(() => grid.value.find((d) => d.key === pickedKey.value) ?? null)
const monthTotal = computed(() => grid.value.reduce((n, d) => n + (d.inMonth ? d.due.length : 0), 0))

/**
 * 日程（2026-12-16，CalDAV / Nextcloud）与任务**合流显示**，但两边各算各的。
 *
 * 为什么不让日程也进 `monthGrid`：那是 core 里给任务写的纯投影（`due_at` 单点、按 `list_id` 分组），
 * 而日程是区间、有跨天、还有 `all_day` 那套半开区间口径 —— 塞进去会让 `calendar.ts` 长出第二个
 * 概念模型，而那个文件的每一行都被 `calendar.test.ts` 钉着。
 *
 * 所以这里只多一条同源判据：**日键都来自 `dayKeyInTz`**，两边的"哪一天"不可能分叉。
 */
/**
 * 日程按日键**一次分桶**（2026-12-17 的性能修复）。
 *
 * 原来这里是三个各自调 `eventsOnDay` 的 `computed`：`monthEventCount` 42 次、
 * 每格的 `v-if` 42 次、`:data-events` 又 42 次 —— 而 `eventsOnDay` 每次都要把**每一条**日程的
 * 日键重算一遍。500 条日程时一帧实测 **156 秒**（`tools/zz-bench.mjs`），界面直接假死。
 *
 * 分桶把同一份数据从「42×3×500 次日键计算」压成「500 次 + 126 次查表」，实测 0.93s + 0.04ms。
 * 另一半大头在 core 的 `time.ts`：`tzOffsetMs` 现在复用 `Intl.DateTimeFormat`（实测快 14.7 倍）。
 *
 * 依赖只写 `state.calendarEvents` 与 `state.tz`：`state.now` 变了不需要重算分桶
 * （日键只跟日程自己的时刻和时区有关）—— 少一次依赖就少一次全量重算。
 */
const eventsByDay = computed(() => indexEventsByDay(state.calendarEvents, state.tz))

const monthEventCount = computed(() => {
  let n = 0
  for (const d of grid.value) if (d.inMonth) n += eventsOnDayFromIndex(eventsByDay.value, d.key).length
  return n
})
/** 选中那一格里的日程（与 `picked.due` 那份任务并列显示）。 */
const pickedEvents = computed<readonly CalendarEvent[]>(() =>
  picked.value === null ? [] : eventsOnDayFromIndex(eventsByDay.value, picked.value.key),
)
/** 每一格上有几条日程 —— 格子上那枚小圆点用它。 */
const eventCountOf = (key: string): number => eventsOnDayFromIndex(eventsByDay.value, key).length

/**
 * 一条日程的时刻串：`09:00` 或 `09:00–10:30`（跨天的那一半由 `↔` 记号说，这里只给时刻）。
 *
 * 不用 core 的 `formatDueLabel`：那是给任务写的（返回 `{text, tone}`、语义是"昨天/今天/3 天后"），
 * 对一场会没有意义。
 *
 * 换算**复用 `lib/due.ts` 那一份**（`utcToWall` 拆出时分）而不是在这里再写一遍 `Intl`：
 * 那个文件已经兜住了非法 IANA 名（`usableZone`）与 `hour12: false` 在个别引擎上把午夜给成 '24'
 * 的坑。视图里再写一遍 `Intl` 就是第二套钟 —— 而这一屏与编辑器显示的是同一条日程，
 * 两处各算一遍迟早出现"格子上写 09:00、抽屉里写 08:00"。
 */
function clockRange(e: CalendarEvent): string {
  // `utcToWall` 给的是 `YYYY-MM-DDTHH:mm`，这里只取时分那一段。
  const fmt = (ms: number): string => utcToWall(ms, state.tz).slice(11)
  return e.end_at === null ? fmt(e.start_at) : `${fmt(e.start_at)}–${fmt(e.end_at)}`
}
/** 日程详情抽屉的当前条目（`null` = 关着）。 */
const editingEventId = ref<string | null>(null)
const editingEvent = computed<CalendarEvent | null>(() =>
  editingEventId.value === null ? null : state.calendarEvents.find((e) => e.id === editingEventId.value) ?? null,
)

/**
 * 「新增日程」的落点：选中哪一天就建在哪一天；还没选就建在今天。
 *
 * 这一格是 2026-11-07 用户现场报的「日历不能新增日程」：此前这一屏只有翻月和点格子看任务，
 * 没有任何写入入口 —— 不是按钮坏了，是根本没有入口。写路径仍然只有一条：`QuickAdd` →
 * `addTask`（校验、标脏、就地合并、通知引擎都在里面），日历不另开写库的门。
 */
const listId = computed(() => inboxListId())
const addBusy = ref(false)
const addError = ref<string | null>(null)
/**
 * 收集箱不存在时**不在挂载时建**：这一屏的既有契约是"纯读侧投影"（`calendar-stats.test.ts`
 * 那条「翻月 + 点格子之后脏队列一个字节都没多」）。建清单必须由用户点「新增日程」触发；
 * 点下之后才写一条收集箱，再让 `QuickAdd` 挂上来并自动聚焦。
 */
async function startAdd(): Promise<void> {
  if (addBusy.value) return
  addBusy.value = true
  addError.value = null
  requestFocusAdd()
  try {
    await ensureInboxList()
  } catch (e: unknown) {
    addError.value = e instanceof Error && e.message ? e.message : '收集箱没准备好，稍后再试'
  } finally {
    addBusy.value = false
  }
}
/** 建完把选中格挪到它落的那一天：用户要当场看见「刚写的这一条进了哪一格」。 */
function onAdded(tasks: Task[]): void {
  const first = tasks[0]
  if (first?.due_at !== null && first?.due_at !== undefined) pickedKey.value = dayKeyInTz(first.due_at, state.tz)
}

/**
 * 新建一条**日程**（与上面那个「新增日程」按钮建任务不是一回事）。
 *
 * 这一格是 2026-12-16 补的：`addEvent` 与 `EventEditor` 都写好了，而日历屏上**没有入口**调它们 ——
 * 与 2026-11-07 那次「日历不能新增日程」是同一个形状的漏：不是按钮坏了，是根本没有按钮。
 *
 * 落点沿用同一套口径：选中哪一天就建在哪一天的 09:00，还没选就建在今天。
 * 建完立刻打开抽屉 —— 用户刚点的那一下是想写内容，不是想看一条空日程躺在那儿。
 */
const addEventBusy = ref(false)
const addEventError = ref<string | null>(null)

async function startAddEvent(): Promise<void> {
  if (addEventBusy.value) return
  addEventBusy.value = true
  addEventError.value = null
  try {
    const dayKey = picked.value?.key ?? dayKeyInTz(state.now, state.tz)
    // 09:00 是"上班时间"的常识锚点；用户进抽屉第一件事就是改它。
    const start = wallClockOf(dayKey, 9, 0)
    const row = await addEvent({ title: '新日程', start_at: start, end_at: start + 3600_000 })
    pickedKey.value = dayKey
    editingEventId.value = row.id
  } catch (e: unknown) {
    addEventError.value = e instanceof Error && e.message ? e.message : '新建日程失败，请重试'
  } finally {
    addEventBusy.value = false
  }
}

/**
 * 把「某一天 09:00」按**账号时区**折成 UTC 毫秒。
 *
 * 换算本身走 `lib/due.ts` 的 `wallToUtc` —— 那里已经是全仓唯一的墙钟↔UTC 口径
 * （`TaskEditor` / `QuickAdd` / `CalendarComposer` 三处都用它）。这一格原先自己写了一段
 * 「取 longOffset 再减分钟」的等价实现，与 `wallToUtc` 的**两趟校正**不同：
 * 它在夏令时跳表那一天会差一小时，而那种差在一年里只有两天、肉眼永远看不出来。
 *
 * 不写成 `Date.parse(`${dayKey}T09:00`)`：那会按**机器时区**解释，一台设成 UTC 的设备上
 * 建出来的日程会落在当地 17:00，而用户选的是那一天。
 */
function wallClockOf(dayKey: string, hour: number, minute: number): number {
  const hh = String(hour).padStart(2, '0')
  const mi = String(minute).padStart(2, '0')
  const at = wallToUtc(`${dayKey}T${hh}:${mi}`, state.tz)
  // `wallToUtc` 读不出分量时给 null（那是"没有截止日"的语义）。这里落点必须是真时刻，
  // 拿一个 1970 出来会让新日程掉进用户翻不到的月份 —— 所以退回 UTC 直算，而不是塞 null。
  return at ?? Date.UTC(Number(dayKey.slice(0, 4)), Number(dayKey.slice(5, 7)) - 1, Number(dayKey.slice(8, 10)), hour, minute)
}

const pick = (day: CalendarDay): void => { pickedKey.value = day.key }
/**
 * 翻月 = 明确的离开：选中态不跨月复活。
 *
 * 这一句清空**差点没被测到**：`picked` 是从当前网格派生的，那天不在网格里本来就什么都不显示，
 * 所以"翻走之后列表消失"是恒真的断言。有牙的判据是**翻出去再翻回来**那天不再亮着 ——
 * 用例 `选中格不跨月复活` 照这条写（变异 V1：摘掉清空，只测前一半时 12 条全绿）。
 */
function shift(by: number): void {
  offset.value += by
  pickedKey.value = null
}
const backToToday = (): void => {
  offset.value = 0
  pickedKey.value = null
}

/**
 * 拖拽改期（specs/2026-10-03 §13.2）：面板里的行是可拖的，格子是落点。
 *
 * 三条要紧的：
 * ① **不新增写路径** —— 算出新的 `due_at` 之后走的还是 `patchTask`（校验、标脏、就地合并都在里面），
 *   所以另一台设备收得到这次改期；本组件从头到尾没有一次对任务对象的赋值。
 * ② **原地拖回来不许生出一笔待推送的行**：`dueForDrop` 是给日界的，同一格内拖回同一格算出的值
 *   与原来逐毫秒相等，那一跳直接返回。少这一句，"手滑拖回原位"也会让那条任务变脏并推一次。
 * ③ 落点高亮走 `dropKey`：没有它，用户不知道松手会不会落在自己指着的那一格上（`dragover.prevent`
 *   是 HTML5 拖放的硬要求 —— 不 prevent 就没有 drop 事件）。
 *
 * 带重复规则的行只搬**这一次发生**：`repeat_from` 一个字都不动，下一次仍按序列锚点排。
 * 要整条序列换到别的日子，去编辑器里改锚点（`TaskEditor.vue` 那一格），不在拖拽这条路里做。
 */
const draggingId = ref<string | null>(null)
const dropKey = ref<string | null>(null)

async function onDropDay(day: CalendarDay): Promise<void> {
  dropKey.value = null
  const id = draggingId.value
  draggingId.value = null
  if (id === null) return
  const task = state.tasks.find((t) => t.id === id)
  if (task === undefined || task.deleted_at !== null) return
  const due = dueForDrop(task, day.start, state.tz)
  if (task.due_at === due) return
  await patchTask(id, { due_at: due })
  pickedKey.value = day.key
}
</script>

<template>
  <section class="view calendar">
    <header class="row">
      <h1>日历</h1>
      <span class="muted">{{ monthTotal }} 项任务<template v-if="monthEventCount"> · {{ monthEventCount }} 个日程</template>在本月</span>
    </header>

    <div class="add" data-test="calendar-add">
      <h2 class="add-title">新增日程<span class="muted">（建在 {{ picked ? picked.key : '今天' }}）</span></h2>
      <!-- 两个入口，语义不同，所以并排放而不是合成一个：
           左边那枚建的是**任务**（有完成态、进收集箱），右边那枚建的是**日程**（有开始/结束区间、
           能写进系统日历并在到点由系统提醒）。合成一个按钮就得让用户在点完之后再选一次类型，
           而这两个词在中文里本来就不一样。 -->
      <div class="row add-row">
        <CalendarComposer
          v-if="listId" :list-id="listId" :day-key="picked?.key ?? null"
          :today="dayKeyInTz(state.now, state.tz)" :tz="state.tz" @added="onAdded"
        />
        <button v-else type="button" data-action="calendar-add-start" :disabled="addBusy" @click="startAdd">
          {{ addBusy ? '正在准备…' : '新增任务' }}
        </button>
        <button type="button" data-action="calendar-add-event" :disabled="addEventBusy" @click="startAddEvent">
          {{ addEventBusy ? '正在新建…' : '新建日程' }}
        </button>
      </div>
      <p v-if="addEventError" class="danger note" role="alert" data-test="calendar-add-event-error">{{ addEventError }}</p>
      <p v-if="addError" class="danger note" role="alert">{{ addError }}</p>
      <p v-else-if="!listId" class="muted note">{{ INBOX_PENDING_NOTE }}</p>
    </div>

    <div class="row nav">
      <button type="button" data-action="prev-month" aria-label="上一月" @click="shift(-1)">‹</button>
      <strong data-test="month-title">{{ title }}</strong>
      <button type="button" data-action="next-month" aria-label="下一月" @click="shift(1)">›</button>
      <button v-if="offset !== 0" type="button" data-action="today" @click="backToToday">回到本月</button>
    </div>

    <div class="grid" role="grid" data-test="calendar-grid">
      <span v-for="w in WEEK_LABELS" :key="w" class="wd muted" aria-hidden="true">{{ w }}</span>
      <button
        v-for="d in grid" :key="d.key" type="button" role="gridcell"
        :class="{ out: !d.inMonth, today: d.isToday, on: pickedKey === d.key, dropping: dropKey === d.key }"
        :data-date="d.key" :aria-pressed="pickedKey === d.key"
        :aria-current="d.isToday ? 'date' : undefined"
        :aria-label="`${d.key}，${d.open ? `${d.open} 项待办` : d.due.length ? '无待办' : '空白'}`"
        @click="pick(d)" @dragover.prevent="dropKey = d.key" @dragleave="dropKey = null" @drop.prevent="onDropDay(d)"
      >
          <span class="d">{{ Number(d.key.slice(8)) }}</span>
        <!-- 任务数优先显示（那是"还要做几件事"），没有待办时退回"这一天有安排"的记号。
             日程另画一枚小圆点：把它加进 `d.open` 会让"待办 2 项"变成"待办 4 项"，
             而日程根本没有"待办"这回事。 -->
        <span v-if="d.open" class="n" :data-count="d.open">{{ d.open }}</span>
        <span v-else-if="d.due.length" class="muted ok">✓</span>
        <span v-if="eventCountOf(d.key)" class="ev" :data-events="eventCountOf(d.key)" aria-hidden="true">•</span>
      </button>
    </div>

    <div v-if="picked" class="day">
      <h2>{{ picked.key }}<span class="muted">（{{ picked.due.length + pickedEvents.length }} 条）</span></h2>

      <!-- 日程排在任务前面：一场会有固定的开始时刻，而任务是"这一天要做的事"，没有具体钟点。 -->
      <ul v-if="pickedEvents.length" class="events" data-test="day-events">
        <li v-for="e in pickedEvents" :key="e.id">
          <button type="button" class="event" :data-event="e.id" @click="editingEventId = e.id">
            <span class="t">{{ e.title }}</span>
            <span class="muted time">
              {{ e.all_day ? '全天' : clockRange(e) }}
              <template v-if="spansMultipleDays(e, state.tz)"> ↔</template>
              <template v-if="e.calendar_name"> · {{ e.calendar_name }}</template>
            </span>
          </button>
        </li>
      </ul>

      <!-- 行是可拖的，上面那一片格子就是落点；拖完把选中格挪到目标那天，让用户当场看到它过去了。 -->
      <TaskList
        :tasks="picked.due" empty-text="这一天没有安排" draggable
        @open="openEditor($event.id)" @drag="draggingId = $event.id"
      />
    </div>
    <EmptyState v-else text="点一天看它的任务与日程" />

    <EventEditor v-if="editingEvent" :event="editingEvent" @close="editingEventId = null" />
  </section>
</template>

<style scoped>
.view { display: grid; gap: var(--sp-2); max-width: 720px; }
h2 { margin: var(--sp-3) 0 var(--sp-1); font-size: 14px; font-weight: 600; }
.add { display: grid; gap: var(--sp-1); padding: var(--sp-2); border: 1px solid var(--line); border-radius: var(--radius); background: var(--soft); }
.add-title { margin: 0; font-size: 13px; }
.add-row { flex-wrap: wrap; gap: var(--sp-2); }
.add button { justify-self: start; min-height: 36px; padding: 4px var(--sp-2); border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); font: inherit; cursor: pointer; }
.add button:disabled { opacity: .6; cursor: progress; }
header, .nav { justify-content: flex-start; gap: var(--sp-2); }
.nav strong { font-size: 15px; min-width: 7em; text-align: center; }
.grid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 2px; }
.wd { text-align: center; font-size: 12px; padding: 2px 0; }
.grid button { display: flex; flex-direction: column; align-items: center; gap: 2px; min-height: 44px; padding: 4px 2px; border: 1px solid var(--line); background: var(--bg); border-radius: var(--radius); cursor: pointer; font: inherit; }
.grid button.out { opacity: .38; }
.grid button.on { border-color: var(--accent); background: var(--soft); }
.grid button.today .d { color: var(--accent); font-weight: 700; }
/* 手指停在落点上那一刻的提示：不亮这一格，用户不知道松手会不会落在自己指着的位置上。 */
.grid button.dropping { outline: 2px solid var(--accent); outline-offset: -2px; background: var(--soft); }
.d { font-size: 13px; }
.n { font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
.ok { font-size: 11px; }
/* 日程那一枚小圆点：与任务数分开画，见模板里那段注释。 */
.ev { font-size: 11px; line-height: 1; color: var(--accent); }
.events { list-style: none; margin: 0 0 var(--sp-2); padding: 0; display: grid; gap: 2px; }
.event {
  width: 100%; display: flex; flex-direction: column; align-items: flex-start; gap: 2px;
  padding: 6px var(--sp-2); border: 1px solid var(--line); border-left: 3px solid var(--accent);
  border-radius: var(--radius); background: var(--soft); font: inherit; text-align: left; cursor: pointer;
}
.event .t { font-size: 14px; }
.event .time { font-size: 12px; }
@media (pointer: coarse) { .event { min-height: var(--touch-min); } }
/* 2026-11-09 手机端审计：翻月那两枚 ‹ › 实测 20.4×27.7（图标按钮最容易漏），「新增日程」36px 高。
   粗指针档各吃一枚 --touch-min；月历格子那 44px 由 `theme.css` 的窄档内边距收紧守住。 */
@media (pointer: coarse) {
  .nav button, .add button { min-height: var(--touch-min); min-width: var(--touch-min); }
}
</style>
