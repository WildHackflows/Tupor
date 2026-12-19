<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import type { Reminder, Task } from '@tupor/core'
import { MAX_REMINDERS_PER_TASK, REPEAT_PRESETS, normalizeRepeatRule, relativeOffsetOfReminderId, repeatRuleLabel } from '@tupor/core'
import {
  addReminder, addTask, patchReminder, patchTask, previewTaskReminders, removeReminder, removeTask,
  remindersOfTask, state, takeReminderNotices,
} from '../stores/data.js'
import type { ReminderSpec } from '../stores/data.js'
import { momentInTz, utcToWall, wallToUtc } from '../lib/due.js'
import EmptyState from './EmptyState.vue'
import ListSelect from './ListSelect.vue'
import TagPicker from './TagPicker.vue'

/**
 * 任务编辑器抽屉：备注 / 清单 / 标签 / 子任务 / 优先级 / 截止日 / 重复 / **到时提醒** / 删除
 * （spec §11 + specs/2026-10-03 + specs/2026-10-05 §6.3）。
 *
 * 六条实现口径：
 * ① 灌表单的判据是**任务身份**，不是对象引用（R37-4，见 `watch` 那一段的注释）。
 * ② 四处 async 写入（即时保存 / 提交 / 子任务 / 删除）全部 `try/catch` 并把中文显示到 `role="alert"`，
 *    失败**不** emit close（R37-5，形状照 `QuickAdd.vue`）；`TagPicker` 的失败沿它的 `error` 事件并进来。
 * ③ 子任务那个输入口只收中文，回车必须挡输入法（R37-6，同 `QuickAdd.vue` 的 `onEnter`）。
 * ④ 抽屉是对话框：`role="dialog"` + `aria-modal` + `aria-label`，并且 Esc 关得掉（R37-8）。
 * ⑤ **重复与截止日是一对**：没有截止日就开不了重复（core 判红的那一句会在用户点开后才发现，
 *    所以这里直接把下拉挡住并给一句为什么）；清掉截止日则把规则一起清掉 —— 留着规则的话，
 *    下一次保存会被「重复任务必须有截止日」挡死，用户看到的是"我改了日期却保存不回去"。
 * ⑥ **提醒的算术一律不在这一格里**（spec §6.1：规则在 core 一处）：这一屏只把用户想要的
 *    "哪个时刻"或"提前几分钟"交给装配层，展成绝对时刻、派生行 id、判上限与"永远不会响"
 *    全部是 core 的 `planReminders` 在装配层里做的。少这一条就是第四端各写一份算法。
 */
const props = defineProps<{ task: Task | null }>()
const emit = defineEmits<{ close: [] }>()

const form = reactive({ title: '', note: '', list_id: '', priority: '0', due: '', sub: '', repeat: '' })
const error = ref<string | null>(null)

/**
 * 「到时提醒」那一区的三份用户输入（口径 ⑥）：一个墙钟串、一个分钟数、一个新行的通道。
 * 这里**没有**一行"这条提醒几点响"的算术：分钟数与墙钟串原样交给装配层，
 * `due_at - N`、派生行 id、判上限、判"永远不会响"全部是 core 的 `planReminders` 在算。
 * 组件自己算过一次，就有了第四端各写一份的那件事（spec §6.1 点名的三端漂移）。
 */
const rem = reactive({ at: '', offset: '' })
const remChannel = ref<Reminder['channel']>('local')
/** 提醒区顶部那几句中文（`role="alert"`，留在屏上）：见 `collectReminderIssues`。 */
const remIssues = ref<string[]>([])

/** 通道那一族的文案与可选项：`email` 点不动是**当前事实**（服务器没有 SMTP 配置），不是待办。 */
const CHANNELS: readonly Reminder['channel'][] = ['local', 'email', 'push']
const CHANNEL_LABEL: Record<Reminder['channel'], string> = { local: '本机', email: '邮件', push: '推送' }
const CHANNEL_NOTE: Record<Reminder['channel'], string> = {
  local: '本机通知：应用开着就会响',
  email: '邮件提醒暂未开通（依赖服务器 SMTP 配置）',
  push: '手机 apk 上的这条由本机闹钟负责',
}

/** 下拉的档位与中文文案都来自 core（`REPEAT_PRESETS` / `repeatRuleLabel`），这里不另写一份。 */
const REPEAT_OPTIONS = REPEAT_PRESETS.map((rule) => ({ rule, text: repeatRuleLabel(rule) }))
/**
 * 没有截止日就开不了重复。core 会判红那一句，但那是"点完才看到的错"，
 * 所以这一格先按不住，并把为什么写在 `title` 上（口径 ⑤）。
 */
const canRepeat = computed(() => form.due !== '')
/** `<select>` 交回的是字符串：只有这五个值是真优先级，其余一律归 0（不留 `as` 蒙混，R36-5 同一条口径）。 */
const PRIORITIES = [0, 1, 2, 3, 4] as const
const toPriority = (v: string): Task['priority'] => PRIORITIES.find((p) => p === Number(v)) ?? 0

/**
 * 判据是 `props.task?.id`，**不是** `props.task` 这个对象引用 —— 这就是 R37-4 的全部内容。
 *
 * 装配层每次 `patchTask` 都把 `state.tasks` 那一格换成新对象（R33-9 的「校验 → 落库 → 就地合并」），
 * 父层再把那个新对象当 prop 传下来。watch 源若用对象引用，这一次身份没变的合并就会触发
 * `Object.assign(form, …)`，把用户正在标题框里打的半截句子冲成库里的旧值
 * （现场：打字打到一半顺手切了个优先级，标题回到进来那一刻的样子，打的那些字当场没了）。
 *
 * 换来的代价是刻意的：编辑器开着时，同一任务被别的设备改的内容不会实时刷进这几个输入框 ——
 * 半截输入比"只读预览"值钱，用户关掉再打开抽屉就看到新的那一份。身份变了（换一行）必须重新灌。
 */
watch(() => props.task?.id, () => {
  const t = props.task
  if (!t) return
  Object.assign(form, {
    title: t.title,
    note: t.note,
    list_id: t.list_id,
    priority: String(t.priority),
    due: utcToWall(t.due_at, state.tz),
    sub: '',
    repeat: t.repeat_rule ?? '',
  })
  error.value = null
  rem.at = ''
  rem.offset = ''
  remChannel.value = 'local'
  remIssues.value = props.task ? collectReminderIssues(props.task.id) : []
}, { immediate: true })

const showError = (message: string): void => { error.value = message }

/** 中文句子直接显示（校验器与装配层只给句子不给机器码，R36-8；控制流不比较中文，H5）。 */
const messageOf = (e: unknown, fallback: string): string => (e instanceof Error ? e.message : fallback)

/**
 * 子任务列表：读 `state.tasks` 里那一格被就地合并之后的样子（R33-9），组件不改 `props.task`（R36-6）。
 * 放在 script 里而不是模板里，是因为模板里的箭头函数带不动 `v-if` 对 `task` 的收窄（vue-tsc 报 TS18047）。
 */
const childTasks = computed(() => {
  const cur = props.task
  if (!cur) return []
  return state.tasks.filter((x) => x.parent_id === cur.id && x.deleted_at === null)
})

/**
 * 即时保存的共同入口（备注失焦、清单、优先级、截止日、以及提交那一格）。
 *
 * `patchTask` 在这一行已从 `state.tasks` 里消失时抛「任务不存在」（`stores/data.ts` 的 `if (!cur) throw`，
 * 现场是别的设备删掉 + 一轮同步重读）；不接就是"点了保存什么也没发生"+ 一句没人接的 rejection（R37-5）。
 * 注意另一种现场：墓碑行仍在 `state.tasks` 里时 `patchTask` **不**抛，会把新戳静默写在墓碑上 ——
 * 那是装配层的事（本任务不动 `stores/data.ts`），不是这里能挡的。返回值只用来告诉调用方要不要继续。
 */
async function save(patch: Partial<Task>): Promise<boolean> {
  const cur = props.task
  if (!cur) return false
  error.value = null
  try {
    await patchTask(cur.id, patch)
    // 改期联动那几句中文是 core 交回、由装配层放进取件队列的（`patchTask` 里那一跳没有调用方）。
    // 只在截止日真的写过这一屏时去取：改一次标题不该把提醒区顶部弄出字来。
    if ('due_at' in patch) remIssues.value = collectReminderIssues(cur.id)
    return true
  } catch (e: unknown) {
    showError(messageOf(e, '保存失败，请稍后重试'))
    return false
  }
}

const saveNote = (): Promise<boolean> => save({ note: form.note })

/** 切清单：界面上改了就是改了（不等点保存），否则用户以为任务已经挪走了。 */
function onListChange(v: string): Promise<boolean> {
  form.list_id = v
  return save({ list_id: v })
}

/**
 * `datetime-local` 给的是墙钟串，按 `state.tz` 换算（`lib/due.ts`）。
 * 带时刻就不是"全天"：不一起落 `all_day`，列表那一行会继续显示「今天」而不是「今天 09:00」；
 * 清空截止日则退回 `all_day: true`（新建任务的全天默认值），并把重复一起清掉（口径 ⑤）。
 */
function duePatch(): Partial<Task> {
  const due_at = wallToUtc(form.due, state.tz)
  if (due_at === null) return { due_at, all_day: true, repeat_rule: null, repeat_from: null }
  return { due_at, all_day: false }
}

/**
 * 截止日那一格的保存：清空日期时把表单里的规则一起归零，让下拉与库里那一行说的是同一句话
 * （口径 ⑤）。少了这一步，用户清完日期、下拉却还停在「每周」，下一次保存就被 core 判红。
 */
function onDueChange(): Promise<boolean> {
  if (form.due === '') form.repeat = ''
  return save(duePatch())
}

/**
 * 重复那一格（specs/2026-10-03 §4/§5）。
 *
 * 三件事按顺序判：
 * ① 选「不重复」→ 规则与锚点一起归 null（锚点留着没有读者，比留一个读不懂的串更脏）。
 * ② **系列已经在跑就不碰 `repeat_from`**：那是整条链的常数（月/年钳位从它取），
 *    每次保存都按当前截止日重算的话，勾掉一次之后的下一次就会跟着用户改的日期跑，
 *    锚在 1/31 的「每月」于是漂成「每月 15 日」—— 这条只有用例能抓住，注释也留在这儿。
 * ③ 第一次开重复时锚点 = 当前截止日。没有截止日时这一格根本点不开（模板上的 `:disabled`），
 *    真走到 `anchor === null` 这条路只剩"别的设备刚把日期清掉"这一种，交给 core 判红并把中文显示出来。
 */
function repeatPatch(): Partial<Task> {
  const cur = props.task
  if (!cur) return {}
  const rule = form.repeat === '' ? null : normalizeRepeatRule(form.repeat)
  if (rule === null) return { repeat_rule: null, repeat_from: null }
  if (cur.repeat_rule !== null) return { repeat_rule: rule }
  const anchor = wallToUtc(form.due, state.tz)
  return anchor === null ? { repeat_rule: rule } : { repeat_rule: rule, repeat_from: anchor }
}

async function submit(): Promise<void> {
  if (!props.task) return
  const title = form.title.trim()
  if (!title) {
    showError('标题不能为空')
    return
  }
  const saved = await save({ title, list_id: form.list_id, priority: toPriority(form.priority), ...duePatch(), ...repeatPatch() })
  if (saved) emit('close')
}

async function addSub(): Promise<void> {
  const title = form.sub.trim()
  const cur = props.task
  if (!title || !cur) return
  error.value = null
  try {
    await addTask({ title, list_id: cur.list_id, parent_id: cur.id })
    form.sub = ''
  } catch (e: unknown) {
    // 失败不清空输入：把用户刚打的那一句还给他（`QuickAdd.vue` 同一条口径）。
    showError(messageOf(e, '子任务添加失败'))
  }
}

/**
 * R37-6：中文输入法确认候选词的那一下同样是 `keydown` + Enter，`isComposing` 为真。
 * 子任务框是第二个只收中文的输入口，不挡住就是把半截拼音当标题存进库（与 QuickAdd 同一个缺陷）。
 * 候选词确认之后的普通回车 `isComposing` 已是 false，不会误伤。
 */
function onSubEnter(e: KeyboardEvent): void {
  if (e.isComposing) return
  void addSub()
}

/**
 * 库里活着的提醒行。顺序由装配层的 `remindersOfTask` 按 `remind_at` 升序给出，这里不再排第二次
 * （`reminders.test.ts` 钉的就是那一序；组件重排一次就是第二个赢家）。
 */
const remRows = computed<Reminder[]>(() => (props.task ? remindersOfTask(props.task.id) : []))
/** 上限那一格判的是 core 的常数，不在这里另写一个数字。 */
const remAtCap = computed(() => remRows.value.length >= MAX_REMINDERS_PER_TASK)
/**
 * 相对档的落点就是截止日：没有截止日就没有"提前几分钟"的那一格（口径 ⑤ 的同一形状 ——
 * 先在这里按不住，而不是等 core 判红之后用户才看到一句他看不懂为什么的错）。
 */
const canRelative = computed(() => form.due !== '')

/**
 * 这一行是"提前几分钟"还是"某个时刻"：判据**只取行自身的 id**（`relativeOffsetOfReminderId` 的逐字回推）。
 * 不用 `due_at - remind_at` 去猜：用户把一条提醒改成绝对时刻之后那个差值照样可能是整数分钟，
 * 于是它会被"跟着截止日搬走"，而用户明确选过它不该跟着搬（`reminder.ts` 文件头候选①）。
 */
const offsetOf = (r: Reminder): number | null => (props.task ? relativeOffsetOfReminderId(props.task.id, r.id) : null)

/**
 * 每一行 `datetime-local` 的 value（按**账号时区**，不是浏览器时区）。
 * 按 `r.id` 存而不是按 `remind_at` 反推：改一次时刻就是换一行（绝对型的 id 由它自己的时刻派生），
 * 旧行那一份跟着旧行一起退场，界面上不会出现"新行带着旧字符串"。
 */
const remWalls = reactive<Record<string, string>>({})
watch(remRows, (rows) => {
  const live = new Set(rows.map((r) => r.id))
  for (const id of Object.keys(remWalls)) if (!live.has(id)) delete remWalls[id]
  for (const r of rows) if (remWalls[r.id] === undefined) remWalls[r.id] = utcToWall(r.remind_at, state.tz)
}, { immediate: true })

/** 提醒那一区的中文只往区顶摆，不与标题/备注那种全局错误混成一格。 */
const noteReminderIssue = (message: string): void => {
  remIssues.value = [...new Set([...remIssues.value, message])]
}

/**
 * 「为什么少了一条提醒」的两个来源，打开一屏与写完一次截止日各读一次（spec 控制器 裁-1 的可见性）：
 * ① `takeReminderNotices` —— 改期联动那一跳是**没有调用方**的（日历拖拽、别的设备、这一屏保存截止日都会走它），
 *    core 交回的中文由装配层存进取件队列，等这里取一次；
 * ② `previewTaskReminders` —— 只算不写的那一份预览，库里**已经躺着**的"过去时刻"在这一跳就说得出原因。
 * 两个都要：只留①的话用户改完截止日看不到为什么；只留②的话关掉抽屉重开就是一片静默，
 * 而静默在这里等于"提醒凭空消失"。取到的是句子，控制流不看中文（H5）。
 */
function collectReminderIssues(taskId: string): string[] {
  const taken = takeReminderNotices(taskId)
  let previewed: string[] = []
  try {
    previewed = previewTaskReminders(taskId).errors
  } catch {
    // 任务不在这份视图里（别的设备刚删掉它）：这一格不该把整个抽屉带坏，行都读不到就没话可说。
    previewed = []
  }
  return [...new Set([...taken, ...previewed])]
}

/** 加一条提醒：交出去的只有"哪个时刻"或"提前几分钟"，加不上时 core 的中文原样摆进区顶。 */
async function addOne(): Promise<void> {
  const cur = props.task
  if (!cur || remAtCap.value) return
  let spec: ReminderSpec
  if (rem.at !== '') {
    const at = wallToUtc(rem.at, state.tz)
    if (at === null) {
      noteReminderIssue('这条提醒的时刻读不出来，请重新填')
      return
    }
    spec = { kind: 'at', remind_at: at }
  } else if (rem.offset !== '') {
    if (!canRelative.value) {
      noteReminderIssue('相对提醒需要先设截止日')
      return
    }
    spec = { kind: 'before', minutes: Number(rem.offset) }
  } else {
    noteReminderIssue('先填一个提醒时刻，或者填"提前几分钟"')
    return
  }
  try {
    await addReminder(cur.id, spec, remChannel.value)
    rem.at = ''
    rem.offset = ''
  } catch (e: unknown) {
    // 装配层抛的就是 `planReminders` 的那几句中文（整批拒写），这里不另编一句原因。
    noteReminderIssue(messageOf(e, '这条提醒没能加上'))
  }
}

/**
 * 改一行提醒的时刻：走 `patchReminder`，由装配层换成"旧行墓碑 + 新 id 那一行"。
 * 清空不算改时刻（`remind_at` 没有"空"这个值），那种意图在界面上就是删除那一钮。
 */
async function onRemTime(r: Reminder): Promise<void> {
  const wall = remWalls[r.id] ?? ''
  if (wall === '') {
    noteReminderIssue('提醒的时刻不能空着：不要它了就按那一行的删除')
    return
  }
  const at = wallToUtc(wall, state.tz)
  if (at === null) {
    noteReminderIssue('这条提醒的时刻读不出来，请重新填')
    return
  }
  try {
    await patchReminder(r.id, { remind_at: at })
  } catch (e: unknown) {
    noteReminderIssue(messageOf(e, '这条提醒没能改时刻'))
  }
}

/** 删一行提醒：装配层写墓碑，`remRows` 随之少一格（界面上不许留一条已经不响的铃铛）。 */
async function dropReminder(id: string): Promise<void> {
  try {
    await removeReminder(id)
  } catch (e: unknown) {
    noteReminderIssue(messageOf(e, '这条提醒没能删除'))
  }
}

async function del(): Promise<void> {
  const cur = props.task
  if (!cur) return
  error.value = null
  try {
    await removeTask(cur.id)
  } catch (e: unknown) {
    showError(messageOf(e, '删除失败，请稍后重试'))
    return
  }
  // 删除不做二次确认：回收站 30 天 + `restoreTask` 就是撤销路径（R37-11 只对**删清单**要求确认）。
  emit('close')
}

/**
 * Esc 关闭（R37-8）。`@keydown.esc` 挂在 `<aside>` 上只有焦点落进抽屉才收得到，键盘用户进得来出不去；
 * 挂 `document` 是唯一能覆盖"焦点还在外面"那条路径的位置。`onBeforeUnmount` 摘的是同一个函数引用，
 * 漏摘就是给下一个抽屉之外的一切留一只幽灵手（重复 add 靠引用相同去重，挂两次也只走一次）。
 */
function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || !props.task) return
  emit('close')
}

onMounted(() => { document.addEventListener('keydown', onKeydown) })
onBeforeUnmount(() => { document.removeEventListener('keydown', onKeydown) })
</script>

<template>
  <aside v-if="task" class="editor" role="dialog" aria-modal="true" aria-label="编辑任务">
    <form @submit.prevent="submit">
      <div class="row head">
        <h2>编辑任务</h2>
        <button type="button" @click="emit('close')" aria-label="关闭">×</button>
      </div>
      <label class="stack">标题<input v-model="form.title" data-field="title" type="text" maxlength="500" /></label>
      <label class="stack">备注<textarea v-model="form.note" data-field="note" rows="4" @blur="saveNote" /></label>
      <div class="row grid">
        <label class="stack">清单<ListSelect :model-value="form.list_id" @update:model-value="onListChange" /></label>
        <label class="stack">优先级
          <select v-model="form.priority" data-field="priority" @change="save({ priority: toPriority(form.priority) })">
            <option value="0">无</option><option value="1">低</option><option value="2">中</option>
            <option value="3">高</option><option value="4">紧急</option>
          </select>
        </label>
        <label class="stack">截止日
          <input v-model="form.due" data-field="due" type="datetime-local" @change="onDueChange" />
        </label>
        <label class="stack">重复
          <select
            v-model="form.repeat" data-field="repeat" :disabled="!canRepeat"
            :title="canRepeat ? '' : '重复需要先设截止日'" @change="save(repeatPatch())"
          >
            <option value="">不重复</option>
            <option v-for="o in REPEAT_OPTIONS" :key="o.rule" :value="o.rule">{{ o.text }}</option>
          </select>
          <span v-if="!canRepeat" class="muted label" data-test="repeat-hint">重复需要先设截止日</span>
        </label>
      </div>

      <section class="stack">
        <p class="muted label">子任务</p>
        <ul class="subs">
          <li v-for="c in childTasks" :key="c.id">
            {{ c.title }}<span v-if="c.done_at" class="muted">（已完成）</span>
          </li>
        </ul>
        <input v-model="form.sub" data-field="subtask" type="text" placeholder="添加子任务，回车保存" @keydown.enter.prevent="onSubEnter" />
      </section>

      <section class="stack">
        <p class="muted label">标签</p>
        <TagPicker :task-id="task.id" @error="showError" />
      </section>

      <section class="stack" data-test="reminders">
        <p class="muted label">到时提醒</p>

        <div v-if="remIssues.length" class="danger issues" role="alert" data-test="reminder-issues">
          <p v-for="(m, i) in remIssues" :key="i" class="issue">{{ m }}</p>
        </div>

        <EmptyState v-if="remRows.length === 0" text="还没有提醒：加一条，或者让它比截止日早一点响。" />
        <ul v-else class="reminders">
          <li v-for="r in remRows" :key="r.id" :data-reminder="r.id" class="reminder">
            <input
              v-model="remWalls[r.id]" data-field="reminder-time" type="datetime-local"
              :aria-label="`提醒时刻 ${momentInTz(r.remind_at, state.tz)}`" @change="onRemTime(r)"
            />
            <span v-if="offsetOf(r) !== null" class="muted" data-test="reminder-relative">提前 {{ offsetOf(r) }} 分钟</span>
            <span v-else class="muted" data-test="reminder-absolute">到时那一刻</span>
            <button type="button" class="danger" data-action="remove-reminder" @click="dropReminder(r.id)">删除</button>
          </li>
        </ul>

        <div class="row grid">
          <label class="stack">提醒时刻
            <input v-model="rem.at" data-field="reminder-at" type="datetime-local" />
          </label>
          <label class="stack">提前几分钟
            <input
              v-model="rem.offset" data-field="reminder-offset" type="number" min="1" step="1"
              :disabled="!canRelative" :title="canRelative ? '' : '相对提醒需要先设截止日'"
            />
          </label>
        </div>
        <span v-if="!canRelative" class="muted label" data-test="reminder-relative-hint">相对提醒需要先设截止日</span>

        <div class="row channels">
          <label v-for="c in CHANNELS" :key="c" class="channel" :data-channel="c">
            <input v-model="remChannel" type="radio" name="reminder-channel" :value="c" :disabled="c === 'email'" />
            {{ CHANNEL_LABEL[c] }}
            <span class="muted">{{ CHANNEL_NOTE[c] }}</span>
          </label>
        </div>

        <button type="button" data-action="add-reminder" :disabled="remAtCap" @click="addOne">添加提醒</button>
        <span v-if="remAtCap" class="muted label" data-test="reminder-cap-hint">
          一条任务最多 {{ MAX_REMINDERS_PER_TASK }} 条提醒，这一条已经到顶了。
        </span>
      </section>

      <p v-if="error" class="danger" role="alert">{{ error }}</p>
      <div class="row foot">
        <button type="submit">保存</button>
        <button type="button" class="danger" data-action="delete" @click="del">删除</button>
      </div>
    </form>
  </aside>
</template>

<style scoped>
/* 任务抽屉是 `inset: 0 0 0 auto` 的全高 fixed 面板：上下右三条边都直接贴到视口边上，
   所以三边各吃一枚安全区，既有那 16px（`--sp-3`）写成 max 的左半边保住（Task 18）。 */
.editor { position: fixed; inset: 0 0 0 auto; width: min(420px, 100%); background: var(--bg); border-left: 1px solid var(--line); overflow: auto; padding: max(var(--sp-3), var(--safe-top)) max(var(--sp-3), var(--safe-right)) max(var(--sp-3), var(--safe-bottom)) var(--sp-3); z-index: 10; }
form { display: grid; gap: var(--sp-3); }
.head { justify-content: space-between; }
.head h2 { margin: 0; font-size: 16px; }
input, select, textarea { padding: 6px var(--sp-2); border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); width: 100%; }
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: var(--sp-2); }
.label { margin: 0; font-size: 12px; }
.subs { margin: 0; padding-left: var(--sp-3); }
.issues { margin: 0; display: grid; gap: 2px; }
.issue { margin: 0; font-size: 12px; }
.reminders { margin: 0; padding: 0; list-style: none; display: grid; gap: var(--sp-2); }
.reminder { display: grid; grid-template-columns: 1fr auto auto; gap: var(--sp-2); align-items: center; }
.channels { display: grid; gap: var(--sp-2); }
.channel { display: flex; gap: 6px; align-items: baseline; font-size: 12px; }
.channel .muted { font-size: 12px; }
.foot { justify-content: space-between; }
button { padding: 6px var(--sp-3); border: 1px solid var(--line); background: var(--bg); border-radius: var(--radius); cursor: pointer; }
.foot button:first-child { border-color: var(--accent); background: var(--accent); color: #fff; }
/* Task 20（R-P3-V-4）：「编辑器按钮」与「编辑器通道单选」这两类只在粗指针档吃 `--touch-min`。
   这一格只管**本组件模板里的**控件：scoped 规则加的是自己的 `data-v-*`，
   `TagPicker` 的标签芯片与 `ListSelect` 的 `<select>` 住在子组件作用域里，够不着（前者进了 e2e 的显式豁免名单）。
   那一行提醒的删除钮也在这条规则底下 —— 它是本组件模板里的 `<button>`。 */
@media (pointer: coarse) {
  button { min-height: var(--touch-min); min-width: var(--touch-min); }
  input[type="radio"] { min-height: var(--touch-min); min-width: var(--touch-min); }
  /* 2026-11-09 手机端审计：编辑器里的文本框/下拉/日期控件原生高度只有 28–30px（触摸档不够 44）。
     勾选框与单选不在这一条里：它们各有自己的规则（行内开关 / 通道单选）。 */
  input:not([type="checkbox"]):not([type="radio"]), select, textarea { min-height: var(--touch-min); }
}
</style>
