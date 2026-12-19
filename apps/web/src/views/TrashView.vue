<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { dayKeyInTz } from '@tupor/core'
import { api, serverMessage } from '../lib/api.js'
import { purgeTrash, restoreTask, state } from '../stores/data.js'
import EmptyState from '../components/EmptyState.vue'

/**
 * 回收站视图（spec §10 的第七屏，R40 全 14 条的落点）。
 *
 * 四条实现口径：
 * ① **数据源是服务器**（R40-1）：名单来自 `GET /api/trash` 的 `{ rows, retention_ms, server_now }`
 *   （跨五张同步表的 `{table, row}`，服务器已按 `deleted_at` 倒序），视图自己**不**从
 *   `state.tasks` 算回收站 —— R33-5 之后本地墓碑在 purge 之后仍留在库里，本地算会得出
 *   "清空了却一格不动"的名单；别的设备删的行本机也根本看不见。
 * ② **天数只用服务器给的数**（R40-3）：`deleted_at + retention_ms - server_now` 向上取整。
 *   本机时钟在这一格没有发言权 —— 一台偏 24 小时的设备拿 `state.now` 去减，会把已被服务器
 *   清除的行显示成"剩 29 天"。`retention_ms` 还决定顶部那句保留期文案的数字。
 * ③ **一行只有「恢复 / 还剩几天」**（R40-4 / R40-12）：不复用 `TaskRow`（点它的勾选框就是
 *   墓碑上的 `patchTask` 中文错）；只有 `tasks` 的行给恢复按钮，清单/标签/关联/提醒的墓碑
 *   渲染一句人话 —— P1 的装配层只有 `restoreTask`，给它们挂恢复按钮就是挂一个必失败的按钮。
 * ④ 每一处 async 都 catch（R40-5），失败中文显示在行内 `role="alert"`；恢复与清空之后
 *   都重新拉一次服务器名单。单行「彻底删除」本视图不给（R40-13③：服务器按单行物理删，
 *   而装配层的恢复与删除都是整枝一层，那一屏解释不了半棵树的物理删除）。
 */

const DAY_MS = 86_400_000

interface TrashEntry { table: string; id: string; row: Record<string, unknown> }

const entries = ref<TrashEntry[]>([])
const retentionMs = ref(0)
const serverNow = ref(0)
const loaded = ref(false)
const purging = ref(false)
const error = ref<string | null>(null)

const asRecord = (v: unknown): Record<string, unknown> | null =>
  (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null)

const numOf = (v: unknown): number | null =>
  (typeof v === 'number' && Number.isFinite(v) ? v : null)

/**
 * 只认到"哪张表的哪一格 + 倒计时要用的两个数"这一层（与 `lib/api.ts` 的 `isTrashList` 同一口径）：
 * 少了 `retention_ms` / `server_now` 的响应算不出天数，按失败处理而不是拿本机时钟兜底（R40-3）。
 */
function parseTrash(body: unknown): { rows: TrashEntry[]; retention: number; now: number } | null {
  const o = asRecord(body)
  if (!o) return null
  const rows = o['rows']
  const retention = numOf(o['retention_ms'])
  const now = numOf(o['server_now'])
  if (!Array.isArray(rows) || retention === null || retention < 0 || now === null) return null
  const out: TrashEntry[] = []
  for (const item of rows) {
    const e = asRecord(item)
    const row = asRecord(e?.['row'])
    const table = e?.['table']
    const id = row?.['id']
    if (typeof table !== 'string' || row === null || typeof id !== 'string') return null
    out.push({ table, id, row })
  }
  return { rows: out, retention, now }
}

const messageOf = (e: unknown): string =>
  (e instanceof Error && e.message ? e.message : '回收站操作失败，请稍后重试')

/** 拉一次服务器名单：挂载时一次，`purge` / `restore` 之后各一次（R40-1 / R40-5）。 */
async function load(): Promise<void> {
  try {
    const r = await api('/api/trash')
    if (r.status !== 200) throw new Error(serverMessage(r.body) ?? '读取回收站失败，请稍后重试')
    const parsed = parseTrash(r.body)
    if (!parsed) throw new Error('回收站响应缺少保留期或服务器时刻，暂时算不出剩余天数')
    entries.value = parsed.rows
    retentionMs.value = parsed.retention
    serverNow.value = parsed.now
    error.value = null
    loaded.value = true
  } catch (e: unknown) {
    error.value = messageOf(e)
  }
}
onMounted(load)

const field = (x: TrashEntry, key: string): string =>
  (typeof x.row[key] === 'string' ? x.row[key] as string : '')

const deletedAtOf = (x: TrashEntry): number | null => numOf(x.row['deleted_at'])

const daysLeft = (x: TrashEntry): number => {
  const at = deletedAtOf(x)
  if (at === null) return 0
  return Math.max(0, Math.ceil((at + retentionMs.value - serverNow.value) / DAY_MS))
}

const deletedDay = (x: TrashEntry): string => {
  const at = deletedAtOf(x)
  return at === null ? '' : dayKeyInTz(at, state.tz)
}

/** 非 `tasks` 的行只渲染一句人话（R40-12②）：墓碑清单没有 `title`、墓碑标签没有 `list_id`，
 *  对它们读 `row.title` 就是把 `undefined` 送进模板的那一类崩。`reminders` 也算这一格 ——
 *  它从 P3 批1 起确实装在本地 `state` 上，但"躺在回收站"这件事仍然只有服务器说了算：
 *  本地那一枚墓碑可能还没推上去，服务器压根不知道它被删过。 */
const labelOf = (x: TrashEntry): string => {
  if (x.table === 'lists') return `清单「${field(x, 'name')}」`
  if (x.table === 'tags') return `标签「${field(x, 'name')}」`
  if (x.table === 'task_tags') return '一条任务与标签的关联'
  if (x.table === 'reminders') return '一条提醒'
  if (x.table === 'calendar_events') return `日程「${field(x, 'title')}」`
  return '一条记录'
}

const hasNonTask = (): boolean => entries.value.some((x) => x.table !== 'tasks')

const restore = async (id: string): Promise<void> => {
  try {
    await restoreTask(id)
    await load()
  } catch (e: unknown) {
    error.value = messageOf(e)
  }
}

const purge = async (): Promise<void> => {
  if (purging.value) return
  purging.value = true
  try {
    await purgeTrash()
    await load()
  } catch (e: unknown) {
    error.value = messageOf(e)
  } finally {
    purging.value = false
  }
}
</script>

<template>
  <section class="view">
    <header class="row">
      <h1>回收站</h1>
      <button v-if="loaded && entries.length" type="button" data-action="purge" :disabled="purging" @click="purge">
        {{ purging ? '清空中…' : '清空回收站' }}
      </button>
    </header>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="loaded" class="muted note">删除的内容保留 {{ Math.round(retentionMs / DAY_MS) }} 天，到期后由服务器自动彻底清除。</p>
    <EmptyState v-if="loaded && !entries.length" text="回收站是空的" />
    <div v-else-if="loaded" class="list">
      <template v-for="x in entries" :key="`${x.table}:${x.id}`">
        <div v-if="x.table === 'tasks'" class="row item" :data-row="x.id">
          <span class="title">{{ field(x, 'title') }}</span>
          <span class="muted deleted">删除于 {{ deletedDay(x) }}</span>
          <span class="muted days">剩 {{ daysLeft(x) }} 天</span>
          <button type="button" data-action="restore" @click="restore(x.id)">恢复</button>
        </div>
        <div v-else class="row item" :data-entry="`${x.table}:${x.id}`">
          <span class="title muted">{{ labelOf(x) }}</span>
        </div>
      </template>
    </div>
    <p v-if="loaded && hasNonTask()" class="muted note">清单、标签、标签关联、提醒与日程的删除只能等它过期自动清理，或现在清空回收站。</p>
  </section>
</template>

<style scoped>
.view { display: grid; gap: var(--sp-2); max-width: 720px; }
.note { margin: 0; font-size: 12px; }
.error { margin: 0; color: var(--danger); font-size: 13px; }
.item { justify-content: space-between; flex-wrap: wrap; gap: 4px var(--sp-2); }
/* 2026-11-09 手机端审计：一行里「标题 + 删除于 + 剩 N 天 + 恢复」四件在 360 档挤不下，
   长标题（分享进来的 URL 那种不可断长串）会把整行撑出屏幕。标题独占一行、长串可断；
   日期与天数保持 nowrap（它们本来就短，断行只会更难读）。 */
.item .title { min-width: 0; overflow-wrap: anywhere; }
@media (max-width: 560px) {
  /* 窄屏上标题独占一行：日期/天数/按钮留在一行，长标题不再把整行撑出屏幕。 */
  .item .title { flex: 1 1 100%; }
}
.days, .deleted { font-size: 12px; white-space: nowrap; }
button { border: 1px solid var(--line); background: var(--bg); border-radius: var(--radius); padding: 4px var(--sp-2); cursor: pointer; }
/* 同一把尺子：清空/恢复两枚按钮实测 31.7px 高、恢复按钮 35.7px 宽。 */
@media (pointer: coarse) {
  button { min-height: var(--touch-min); min-width: var(--touch-min); }
}
</style>
