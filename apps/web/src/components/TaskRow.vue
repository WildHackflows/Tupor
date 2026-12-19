<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Task, TaskNode } from '@tupor/core'
import { repeatRuleLabel } from '@tupor/core'
import { state, toggleTask, unreadReminderCount } from '../stores/data.js'
import { highlightedTaskId } from '../stores/ui.js'
import PriorityDot from './PriorityDot.vue'
import DueText from './DueText.vue'

/**
 * 任务行：勾选框 + 优先级圆点 + 标题 + 截止 + 提醒徽章 + 标签 + 子任务折叠。
 *
 * 四条实现口径：
 * ① **组件不改 `props.task`**（R36-6）：勾选一律走 `toggleTask`，绕开它就是绕开校验与标脏，
 *    另一台设备永远收不到这次勾选；渲染等 `state.tasks` 里那一格被就地合并成新对象再跟上（R33-9）。
 *    `state.tasks` 里没有这一格（回收站那一屏、或视图自己手上的快照）才退回 `props.task`。
 * ② 子任务**只由本组件递归渲染**，视图层只交根行 + `children` 数组：两处都渲染就是同一子任务出现两次。
 *    递归那一格必须把 `c.children` 一起传下去 —— 只传 `task` 的话第三层及更深的行虽然还在
 *    `buildTree` 给出的树里，却没有一层会去渲染它，用户看到的是"给子任务再建子任务，那条孙当场消失"
 *    （`TaskEditor.vue:125` 的「新建子任务」对任意任务开放，三层是可达的）。
 * ③ 可见文案全中文，控制流只看布尔与 id，不比较中文（H5）。
 * ④ 徽章的数字**不在这个数**：`unreadReminderCount` 读的是装配层那一份按任务计数，
 *    而计数的判据来自 core 的 `upcomingReminders`（已完成 / 在回收站 / 墓碑 / 出了 14 天窗口都不排）。
 *    本组件自己数 `state.reminders` 就是第四端各写一份排程判据 —— 界面上那枚不会兑现的铃铛正是本仓最严厉的那类假状态。
 *    宿主只能是这一格：`DueText.vue` 的 props 是 `{due_at, all_day}`，没有 task id 就查不到提醒。
 */
const props = defineProps<{ task: Task; children?: TaskNode[]; depth?: number; draggable?: boolean; selectMode?: boolean; selectedIds?: string[] }>()
const emit = defineEmits<{ open: [task: Task]; drag: [task: Task]; select: [id: string] }>()
const open = ref(true)

const shown = computed(() => state.tasks.find((x) => x.id === props.task.id) ?? props.task)
const isDone = computed(() => shown.value.done_at !== null)

const tagNames = computed(() =>
  state.taskTags
    .filter((x) => x.task_id === props.task.id && x.deleted_at === null)
    .map((x) => state.tags.find((t) => t.id === x.tag_id && t.deleted_at === null)?.name)
    .filter((n): n is string => !!n),
)

/**
 * 重复那一格：文案唯一的来源是 core（`repeatRuleLabel`），三端不会写出两种说法。
 * 读不懂的老脏值给空串 → `v-if` 直接把这一格合上，界面上不留「未知重复」这种问号。
 */
const repeatText = computed(() => repeatRuleLabel(shown.value.repeat_rule))

/**
 * 还欠着没响的那几条：数字来自装配层那一份按任务的计数（口径 ④），0 就整格合上。
 * 用 `shown.value.id` 而不是 `props.task.id`：两者今天恒等，但 `shown` 才是库里那一格的样子。
 */
const remindersPending = computed(() => unreadReminderCount(shown.value.id))

/**
 * 小组件点进来的那一行（Task 26c）：`highlightedTaskId` 命中才有标记，别的行一律没有。
 * 判 id 用 `shown.value.id` 与 `props.task.id` 恒等的那条同款理由无关 —— 这里必须用**身份**而不是位置，
 * 行序会随同步重排，按位置高亮会把用户带去另一条任务上。
 */
const marked = computed(() => highlightedTaskId.value === shown.value.id)
const picked = computed(() => props.selectedIds?.includes(shown.value.id) === true)

/** 写入只经 store：本组件从头到尾没有一次对 `props.task` 的赋值。 */
const flip = (): void => { void toggleTask(props.task.id) }

/**
 * `draggable` 只决定"这一行的 div 能不能被拖起来"，不改任何数据：拖起来的那一刻只把行本身交出去
 * （`emit('drag', shown)`），要写成什么、写不写，全在接收方的那一格（日历的落点，`lib/reschedule.ts`）。
 * 递归的那几层要一起带上这个开关：只有根行可拖，用户会发现"子任务拖不动"而不知道为什么不。
 *
 * `setData('text/plain', id)` 不是给跨应用拖拽用的，是**Chromium 的硬要求**：`dragstart` 里
 * 不往 `dataTransfer` 放任何东西，这次拖拽会被判成空拖直接取消，落点那一格永远收不到 `drop`。
 * 可选链留给 jsdom（那边 `dataTransfer` 是 undefined），代价是这一格在两层测试里都可能"看着绿"：
 * jsdom 走不到分支，Playwright 的合成拖拽又不复现那条取消策略（实测删掉下面三行重建 dist，
 * e2e 的「日历上真拖一次」照旧绿）。所以唯一的牙在 `apps/web/test/drag-reschedule.test.ts` 末那一格 ——
 * 它递一个记账的假 transfer，写没写由 `calls` 说话。别把 e2e 全绿当成这一格的凭据。
 */
function onDragStart(e: DragEvent): void {
  if (props.draggable !== true) return
  if (e.dataTransfer) {
    e.dataTransfer.setData('text/plain', props.task.id)
    e.dataTransfer.effectAllowed = 'move'
  }
  emit('drag', shown.value)
}
</script>

<template>
  <div
    class="task" :class="{ done: isDone, marked }" :data-test="marked ? 'task-mark' : undefined"
    :style="{ paddingLeft: `${(depth ?? 0) * 18}px` }"
    :draggable="draggable ? 'true' : undefined" @dragstart="onDragStart"
  >
    <div class="row line" :class="{ picking: selectMode }">
      <input
        v-if="selectMode" type="checkbox" class="pick" :checked="picked"
        :aria-label="picked ? '取消选择' : '选择这条任务'" @change="emit('select', shown.id)"
      />
      <input v-else type="checkbox" :checked="isDone" :aria-label="isDone ? '标记为未完成' : '标记为完成'" @change="flip" />
      <PriorityDot :priority="shown.priority" />
      <span class="title" @click="emit('open', shown)">{{ shown.title }}</span>
      <DueText :due_at="shown.due_at" :all_day="shown.all_day" />
      <span v-if="repeatText" class="repeat muted" data-test="repeat-badge">↻ {{ repeatText }}</span>
      <span v-if="remindersPending > 0" class="remind muted" data-test="reminder-badge" aria-label="待响的提醒">铃 ×{{ remindersPending }}</span>
      <span v-if="tagNames.length" class="tags muted">· {{ tagNames.join(' · ') }}</span>
      <button v-if="children?.length" class="toggle muted" type="button" :aria-expanded="open" @click="open = !open">
        {{ open ? '▾' : '▸' }} {{ children.length }}
      </button>
    </div>
    <div v-if="open && children?.length" class="kids">
      <TaskRow
        v-for="c in children" :key="c.id" :task="c" :children="c.children" :depth="(depth ?? 0) + 1"
        :draggable="draggable" :select-mode="selectMode" :selected-ids="selectedIds ?? []"
        @open="(t) => emit('open', t)" @drag="(t) => emit('drag', t)" @select="(id) => emit('select', id)"
      />
    </div>
  </div>
</template>

<style scoped>
.task { border-bottom: 1px solid var(--line); }
/* Task 26c：从桌面小组件点进来的那一行。标记只由 `highlightedTaskId` 命中决定（身份不是位置）。 */
.marked { background: color-mix(in srgb, var(--accent) 14%, transparent); border-radius: 6px; }
.line { padding: 6px 0; gap: var(--sp-2); }
.title { flex: 1; cursor: pointer; }
.done .title { color: var(--muted); text-decoration: line-through; }
.tags { font-size: 12px; }
.remind { font-size: 12px; font-variant-numeric: tabular-nums; }
.toggle { border: 0; background: none; cursor: pointer; font-size: 12px; }
/* Task 20（R-P3-V-4）两类的落点都在这里，只在粗指针档生效：
   ① 「行主点击区」= 那一枚挂了 `@click` 的 `<span class="title">`（正文 Step 1 那串选择器抓不到它，
      裁决点名要覆盖它，所以 e2e 的遍历全集把它补了进去）。它是 `.line` 这个 flex 项，`min-height` 吃得动。
   ② 「行内开关」= 勾选框与子任务折叠钮，两枚都要 ≥44×44。
   桌面档一行 33px 的那一份密度不动（`e2e/mobile.spec.ts` 的「桌面档里 --touch-min 一条都不生效」看着它）。 */
@media (pointer: coarse) {
  .title { min-height: var(--touch-min); }
  .line input[type="checkbox"], .toggle { min-height: var(--touch-min); min-width: var(--touch-min); }
}
</style>
