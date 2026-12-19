<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { List } from '@tupor/core'
import { patchList, removeList, state } from '../stores/data.js'

/**
 * 清单设置面板：改名 / 改色 / 归档 / 删除（spec §10 的清单入口）。
 *
 * 四条口径，逐条有用例钉着（`apps/web/test/lists-tags-search.test.ts`）：
 * ① **删除要内联二次确认**（R39-2）：`removeList` 会把该清单里所有活任务一起写墓碑，一键就没等于
 *    让用户一次误点丢一屏。点「删除清单」只把面板换成确认态，真删那一下由「删除」按钮承担；
 *    不用浏览器原生确认框 —— 生产 CSP 与移动端体验都差，测试里还得为它打桩，等于把判据换成桩。
 * ② **三个动作的失败都要看得见**（R39-3）：`patchList` 对墓碑行抛的是中文（`9064200`），
 *    `void promise` 会把它吞成「点了没反应」，而这句话常常是用户唯一能看到的信号。
 * ③ **名称输入框跟着清单身份走，不跟着对象引用走**（R39-4）：见下面 `watch` 那一段。
 * ④ 写入一律走装配层：本组件不改 `props.list`（R36-6 同一条纪律）。
 */
const props = defineProps<{ list: List }>()

const open = ref(false)
const confirming = ref(false)
const name = ref(props.list.name)
const color = ref(props.list.color)
const error = ref<string | null>(null)

/**
 * 重灌表单的判据是 `props.list.id`，**不是** `props.list` 这个对象引用（R39-4，与 R37-4 同一格）。
 *
 * 两个现场要的正好是相反的东西，只有「按身份重灌」能同时满足：
 * - vue-router 在同一条路由记录换 params 时**复用组件实例**：`/list/A` 导航到 `/list/B`，
 *   `ListView` 与 `ListManager` 都不换，面板还开着 —— 名字若停在 A，用户一失焦就把 B 改名成 A 的名字。
 *   身份变了必须重灌。
 * - 装配层每次 `patchList` 都把 `state.lists` 那一格换成**新对象**（R33-9 的「校验 → 落库 → 就地合并」），
 *   父层再把新对象传下来。watch 源若用对象引用，这一次身份没变的合并就会把用户打到一半的名字冲回旧值。
 *
 * 换来的代价是刻意的：面板开着时，同一清单被别的设备改的名字不会实时刷进输入框 —— 关掉再打开就看到新的。
 */
watch(() => props.list.id, () => {
  name.value = props.list.name
  color.value = props.list.color
  confirming.value = false
  error.value = null
})

/**
 * 确认文案里的任务数：`removeList` 真正会一起写墓碑的那一批 —— 「`list_id` 命中且不是墓碑」。
 * 用 `tasksInList` 会少算已完成的行（那道门槛滤掉了它们，而删清单时它们照样进回收站）。
 */
const affected = computed(() => state.tasks.filter((t) => t.list_id === props.list.id && t.deleted_at === null).length)

/** 中文句子直接显示（校验器与装配层只给句子不给机器码，R36-8；控制流不比较中文，H5）。 */
const messageOf = (e: unknown, fallback: string): string => (e instanceof Error ? e.message : fallback)

function showError(message: string): void {
  error.value = message
}

/** 一次写入：成功 true、失败把那句话落到面板的 `role="alert"` 并返回 false。 */
async function run(action: () => Promise<unknown>, fallback: string): Promise<boolean> {
  error.value = null
  try {
    await action()
    return true
  } catch (e: unknown) {
    showError(messageOf(e, fallback))
    return false
  }
}

/** 名称失焦即保存：空串退回清单现在的名字，不拿空名去撞校验器。 */
const saveName = (): Promise<boolean> =>
  run(() => patchList(props.list.id, { name: name.value.trim() || props.list.name }), '清单改名失败，请稍后重试')

const saveColor = (): Promise<boolean> =>
  run(() => patchList(props.list.id, { color: color.value }), '清单颜色保存失败，请稍后重试')

/**
 * 归档时间戳取 `state.now`（装配层那一个时钟源的读数，R33-8），组件不许自己 `Date.now()`。
 * 归档的语义是 core 定的：这条清单里的任务当场变成「无归属」，回到收集箱那一屏
 * （`packages/core/src/views.ts:63-70`）；按 R39-13，它同时也成了收集箱清单的载体。
 */
const archive = (): Promise<boolean> =>
  run(
    () => patchList(props.list.id, { archived_at: props.list.archived_at === null ? state.now : null }),
    '清单归档状态更新失败，请稍后重试',
  )

/**
 * 真删那一下：失败时**不**把确认态收掉（R39-3）—— 面板自己回到表单或被关掉，
 * 等于替用户宣布「删好了」，而那一行其实还活着。
 */
async function del(): Promise<void> {
  if (await run(() => removeList(props.list.id), '删除清单失败，请稍后重试')) confirming.value = false
}
</script>

<template>
  <div class="manager">
    <button type="button" data-action="toggle-panel" :aria-expanded="open" @click="open = !open">清单设置</button>
    <div v-if="open" class="panel stack">
      <template v-if="!confirming">
        <label class="stack">名称
          <input v-model="name" data-field="list-name" type="text" maxlength="50" @blur="saveName" />
        </label>
        <label class="stack">颜色
          <input v-model="color" data-field="list-color" type="color" @change="saveColor" />
        </label>
        <button type="button" data-action="archive" @click="archive">
          {{ list.archived_at === null ? '归档清单' : '取消归档' }}
        </button>
        <button type="button" class="danger" data-action="delete" @click="confirming = true">删除清单</button>
        <p class="muted tip">归档后这个清单里的任务回到收集箱。</p>
      </template>
      <template v-else>
        <p class="tip">确定删除？这个清单里的 <span data-confirm-count>{{ affected }}</span> 个任务会一起进回收站。</p>
        <div class="row">
          <button type="button" class="danger" data-action="confirm-delete" @click="del">删除</button>
          <button type="button" data-action="cancel-delete" @click="confirming = false">取消</button>
        </div>
      </template>
      <p v-if="error" class="danger" role="alert">{{ error }}</p>
    </div>
  </div>
</template>

<style scoped>
.manager { position: relative; }
/* `width: 220px` 在 320–360 档贴着屏幕右缘还算安全，但列表头一旦被别的长内容挤窄，
   绝对定位的面板没有上限就会出界；`min()` 是那道上限（面板仍然贴着触发按钮的右缘）。 */
.panel { position: absolute; right: 0; top: 28px; background: var(--bg); border: 1px solid var(--line); border-radius: var(--radius); padding: var(--sp-2); width: min(220px, calc(100vw - 32px)); z-index: 4; }
.tip { margin: 0; font-size: 12px; }
.row { justify-content: flex-end; }
button { border: 1px solid var(--line); background: var(--bg); border-radius: var(--radius); padding: 4px var(--sp-2); cursor: pointer; }
input { padding: 4px var(--sp-2); border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); }
/* 2026-11-09 手机端审计：「清单设置」那枚实测 31.7px 高，面板里的归档/删除/确认同高。 */
@media (pointer: coarse) {
  button { min-height: var(--touch-min); min-width: var(--touch-min); }
}
</style>
