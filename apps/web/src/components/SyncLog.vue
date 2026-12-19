<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { SyncLogRow } from '@tupor/core'
import { momentInTz } from '../lib/due.js'
import { readSyncLog } from '../stores/data.js'
import { userTimezone } from '../stores/session.js'
import EmptyState from './EmptyState.vue'

/**
 * 同步日志：本地 `sync_log` 表里最近 N 条（spec §10「设置 · 同步日志」、R41-6）。
 *
 * 三条口径：
 * ① **`limit` 真的生效**（`stores/data.ts` 的 `readSyncLog` 在取数那一头截断），并且界面写明
 *   「仅显示最近 N 条」—— 这张表会涨到几万行，屏幕上这一小段不是全部，别假装它是。
 * ② **三种 `kind` 分得开**（`packages/core/src/types.ts:70`）：`conflict` 是"这一行服务器赢了"、
 *   `rejected` 是"服务器不收这一行"、`error` 是"引擎这一轮没跑成"。正文把整张表当"冲突历史"渲染，
 *   用户就永远看不见后两类；标签的键型钉在 `SyncLogRow['kind']` 上，加一位就编译不过。
 * ③ **`error` 那一类不许拿 `table_name` 当清单名**：轮级异常挂的是引擎自己的名字
 *   （`sync/engine.ts:47-53` 的 `ROUND_TABLE = 'sync-engine'`，那段注释写明了"挂到真实表上会让日志页
 *   把引擎自己炸了显示成那一行的数据有问题"）。所以这一屏不显示 `table_name`，只显示
 *   种类 + 时刻 + 引擎写好的那句中文。
 *
 * 时刻按**账号时区**（R41-7）：与「今天」那道日界同一个钟，`momentInTz` 是本仓唯一的显示换算口径。
 */

/** 没传 `limit` 时生效的那一个：界面那句「仅显示最近 N 条」报的就是实际生效的数，不是 props 的原样。 */
const DEFAULT_LIMIT = 20

const props = defineProps<{ limit?: number }>()

const KIND_TEXT: Record<SyncLogRow['kind'], string> = {
  conflict: '冲突',
  rejected: '服务器拒收',
  error: '同步异常',
}

const shown = computed((): number => {
  const raw = props.limit ?? DEFAULT_LIMIT
  const n = Number.isFinite(raw) ? Math.floor(raw) : 0
  return n > 0 ? n : DEFAULT_LIMIT
})

const rows = ref<SyncLogRow[]>([])
const loaded = ref(false)
const error = ref<string | null>(null)

/** 读一次（只在挂载时）。失败必须看得见，绝不因为"读不到"就宣布「还没有同步记录」（R40-5 同一条纪律）。 */
async function load(): Promise<void> {
  try {
    rows.value = await readSyncLog(shown.value)
    error.value = null
  } catch (e: unknown) {
    rows.value = []
    error.value = e instanceof Error && e.message ? e.message : '读取同步日志失败，请稍后重试'
  } finally {
    loaded.value = true
  }
}
onMounted(load)
</script>

<template>
  <div class="sync-log">
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <template v-else-if="loaded">
      <EmptyState v-if="!rows.length" text="还没有同步记录" />
      <div v-else>
        <p class="muted note" data-test="log-limit">仅显示最近 {{ shown }} 条</p>
        <ul class="log">
          <li v-for="r in rows" :key="r.id" :data-log="r.id" :data-kind="r.kind" class="row">
            <span class="kind" :class="r.kind">{{ KIND_TEXT[r.kind] }}</span>
            <span class="at muted">{{ momentInTz(r.at, userTimezone()) }}</span>
            <span class="msg">{{ r.message }}</span>
          </li>
        </ul>
      </div>
    </template>
  </div>
</template>

<style scoped>
.sync-log { display: grid; gap: var(--sp-1); }
.note { margin: 0; font-size: 12px; }
.error { margin: 0; color: var(--danger); font-size: 13px; }
.log { list-style: none; margin: 0; padding: 0; display: grid; gap: var(--sp-1); }
.log .row { align-items: baseline; gap: var(--sp-2); font-size: 13px; }
.kind { font-size: 12px; padding: 0 6px; border: 1px solid var(--line); border-radius: var(--radius); white-space: nowrap; }
.kind.conflict { color: var(--muted); }
.kind.rejected { color: var(--danger); }
.kind.error { color: var(--danger); }
.at { font-size: 12px; white-space: nowrap; }
.msg { flex: 1; }
</style>
