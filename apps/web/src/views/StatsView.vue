<script setup lang="ts">
import { computed } from 'vue'
import { completionStats, doneRatio } from '@tupor/core'
import { input } from '../stores/data.js'

/**
 * 统计视图（spec §11 的 P4「统计」那一格）。
 *
 * 三条实现口径：
 * ① 所有数字来自 core 的 `completionStats`（同一份日界与逾期判据），本组件只画；
 *    「未完成数」那一列还直接复用 `sidebarCounts().lists`，与侧栏徽章不可能分叉。
 * ② **没有"新增趋势"这一格**：`tasks` 表里没有 `created_at` 列（spec §5 那张表是权威），
 *    `client_updated_at` 每次编辑都被抬，拿它当创建时刻画出来是一条假曲线。这一屏宁可少给一栏，
 *    也不给一个假的 —— 界面右下角那句话就是这件事的公开交代。
 * ③ 柱状图是 DOM 高度 + `title`/`aria-label`，不引图表库：14 根柱子的比例尺不值得再拖一个依赖进包体。
 */
const v = computed(() => input())
const stats = computed(() => completionStats(v.value))
const ratios = computed(() => doneRatio(stats.value))
const WINDOW_SHOWN = 14
const bars = computed(() => {
  const days = stats.value.days.slice(-WINDOW_SHOWN)
  const ratiosTail = ratios.value.slice(-WINDOW_SHOWN)
  return days.map((d, i) => ({ ...d, ratio: ratiosTail[i] ?? 0 }))
})
const streakText = computed(() => (stats.value.streak > 0 ? `连续 ${stats.value.streak} 天有完成` : '还没有连续的完成记录'))
const busiestText = computed(() => {
  const b = stats.value.busiest
  return b === null ? '这一段时间里还没有完成记录' : `最忙的一天是 ${b.key.slice(5)}，完成 ${b.done} 条`
})
const totalDone = computed(() => stats.value.doneTotal)
const byList = computed(() => stats.value.byList.filter((l) => l.open > 0 || l.done > 0 || l.overdue > 0))
</script>

<template>
  <section class="view">
    <header class="row">
      <h1>统计</h1>
      <span class="muted">最近 {{ WINDOW_SHOWN }} 天</span>
    </header>

    <div class="cards">
      <p class="card"><b data-test="streak">{{ streakText }}</b><span class="muted">全部完成 {{ totalDone }} 条</span></p>
      <p class="card"><b>{{ stats.openTotal }}</b><span class="muted">未完成</span></p>
      <p class="card"><b :class="{ danger: stats.overdueTotal > 0 }">{{ stats.overdueTotal }}</b><span class="muted">已逾期</span></p>
      <p class="card"><b>{{ stats.dueToday }}</b><span class="muted">今天到期</span></p>
      <p class="card"><b>{{ stats.noDue }}</b><span class="muted">没写截止日</span></p>
    </div>

    <h2>每天完成的条数</h2>
    <p class="muted note">{{ busiestText }}</p>
    <div class="bars" data-test="bars" role="img" :aria-label="`最近 ${WINDOW_SHOWN} 天每天完成的条数`">
      <div
        v-for="b in bars" :key="b.key" class="bar" :data-day="b.key" :data-done="b.done"
        :title="`${b.key}：完成 ${b.done} 条，到期 ${b.due} 条`"
      >
        <i :style="{ height: `${Math.round(b.ratio * 100)}%` }" />
        <span class="tick muted">{{ b.key.slice(8) }}</span>
      </div>
    </div>

    <h2>按清单</h2>
    <p v-if="!byList.length" class="muted note">还没有可统计的清单内容</p>
    <table v-else class="lists">
      <thead><tr><th>清单</th><th>未完成</th><th>已逾期</th><th>已完成</th></tr></thead>
      <tbody>
        <tr v-for="l in byList" :key="l.id" :data-list="l.id">
          <td>{{ l.name }}</td><td>{{ l.open }}</td><td>{{ l.overdue }}</td><td>{{ l.done }}</td>
        </tr>
      </tbody>
    </table>

    <p class="muted note">
      这里只有「完成 / 到期 / 逾期」三类数：任务行里没有记创建时刻，所以画不出「新增趋势」——
      宁可少一栏，也不拿"最后修改时间"糊一条假的上升曲线。
    </p>
  </section>
</template>

<style scoped>
.view { display: grid; gap: var(--sp-2); max-width: 720px; }
h2 { margin: var(--sp-3) 0 0; font-size: 13px; color: var(--muted); font-weight: 600; }
header { justify-content: flex-start; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: var(--sp-2); }
.card { margin: 0; border: 1px solid var(--line); border-radius: var(--radius); padding: var(--sp-2); display: grid; gap: 2px; }
.card b { font-size: 18px; }
.card b.danger { color: var(--danger); }
.note { margin: 0; font-size: 12px; }
.bars { display: flex; align-items: flex-end; gap: 4px; height: 96px; }
.bar { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; height: 100%; gap: 2px; }
.bar i { display: block; width: 100%; min-height: 2px; background: var(--accent); border-radius: 2px 2px 0 0; opacity: .8; }
.tick { font-size: 10px; }
table.lists { width: 100%; border-collapse: collapse; font-size: 13px; }
table.lists th, table.lists td { text-align: left; padding: 4px var(--sp-2); border-bottom: 1px solid var(--line); }
table.lists th { color: var(--muted); font-weight: 500; }
</style>
