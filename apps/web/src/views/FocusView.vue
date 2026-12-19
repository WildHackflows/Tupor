<script setup lang="ts">
import { computed, onMounted, onUnmounted } from 'vue'
import { focusByDay, focusRoundsOnDay, focusStreak, phaseLabel } from '@tupor/core'
import { clockText, focus, loadFocus, remainingMs, setPhaseMinutes, startFocusTicker, startRound, stopFocusTicker, stopRound } from '../stores/focus.js'
import { state } from '../stores/data.js'
import { session } from '../stores/session.js'

/**
 * 专注那一屏（specs/2026-10-03 §14）。
 *
 * 三条口径：
 * ① 界面不自己算时长：`phaseMinutes` / `nextPhase` / 日界全在 core 与 store，这里只画。
 * ② 倒计时每秒一跳靠的是 store 那一条走针，读数来自 `endsAt - now`；组件卸载时把走针摘掉
 *   （没人看着的时候不需要每秒醒一次，回到这一屏时 `loadFocus` 会先把已经过去的那一轮补上账）。
 * ③ **播报的只有阶段那一句话**：`aria-live` 包的是 `.phase-say`，倒计时用的是 `role="timer"`。
 *   每秒都播报是噪声，读屏用户要的是"什么时候换了阶段"。
 */
const WINDOW_DAYS = 14

const tz = computed(() => state.tz)
const remaining = computed(() => clockText(remainingMs()))
const running = computed(() => focus.endsAt !== null)
const todayRounds = computed(() => focusRoundsOnDay(focus.history, tz.value, state.now))
const streak = computed(() => focusStreak(focus.history, tz.value, state.now))
const days = computed(() => focusByDay(focus.history, tz.value, state.now, WINDOW_DAYS))
const maxRounds = computed(() => Math.max(1, ...days.value.map((d) => d.rounds)))

const say = computed(() => {
  if (running.value) return `${phaseLabel(focus.phase)}中`
  if (focus.justFinished === 'focus') return '这一轮专注完了，去休息'
  if (focus.justFinished !== null) return '休息完了，可以开始下一轮专注'
  return `${phaseLabel(focus.phase)}还没开始`
})

const phaseMinutesShown = computed(() => {
  if (focus.phase === 'focus') return focus.settings.focus
  if (focus.phase === 'break') return focus.settings.break
  return focus.settings.longBreak
})
const actionLabel = computed(() => (running.value
  ? '停止这一轮'
  : `开始${phaseLabel(focus.phase)}（${phaseMinutesShown.value} 分钟）`))

function changeMinutes(phase: 'focus' | 'break' | 'longBreak', event: Event): void {
  const input = event.target as HTMLInputElement
  const n = Number(input.value)
  const current = phase === 'focus' ? focus.settings.focus : phase === 'break' ? focus.settings.break : focus.settings.longBreak
  if (!Number.isInteger(n) || n < 1 || n > 180) {
    // 非法值不能静默留在框里：DOM 与按钮各说一套，用户会以为 0 分钟真的生效了。
    input.value = String(current)
    return
  }
  setPhaseMinutes(phase === 'longBreak' ? 'long-break' : phase, n)
}

const toggle = (): void => { (running.value ? stopRound : startRound)() }

onMounted((): void => {
  loadFocus(session.user?.id ?? null, tz.value)
  startFocusTicker(() => state.tz)
})
onUnmounted((): void => { stopFocusTicker() })
</script>

<template>
  <section class="view">
    <header class="row">
      <h1>专注</h1>
      <span class="muted" data-test="focus-today">今天 {{ todayRounds }} 轮 · 连续 {{ streak }} 天</span>
    </header>

    <div class="card timer">
      <p class="phase-say" aria-live="polite" data-test="phase-say">{{ say }}</p>
      <p class="clock" role="timer" :aria-label="`剩余时间 ${remaining}`" data-test="focus-clock">{{ remaining }}</p>
      <div class="actions">
        <button type="button" :class="{ stop: running }" data-action="focus-toggle" @click="toggle">{{ actionLabel }}</button>
      </div>
      <p v-if="focus.problem !== null" class="muted note" role="status" data-test="focus-note">{{ focus.problem }}</p>
      <p v-else-if="focus.stored === false" class="muted note" data-test="focus-note" data-empty="1">
        这一屏现在只是只读的演示：计时照跑，但一轮都不会被记下来。
      </p>
    </div>

    <div class="card durations" data-test="focus-durations">
      <h2>时长</h2>
      <label>专注<input :value="focus.settings.focus" type="number" min="1" max="180" :disabled="running" data-test="focus-minutes" @change="changeMinutes('focus', $event)" /><span>分钟</span></label>
      <label>短休息<input :value="focus.settings.break" type="number" min="1" max="180" :disabled="running" data-test="break-minutes" @change="changeMinutes('break', $event)" /><span>分钟</span></label>
      <label>长休息<input :value="focus.settings.longBreak" type="number" min="1" max="180" :disabled="running" data-test="long-break-minutes" @change="changeMinutes('longBreak', $event)" /><span>分钟</span></label>
    </div>

    <p class="muted note">轮次只存这台浏览器，不跟账号走。</p>

    <h2>最近 {{ WINDOW_DAYS }} 天</h2>
    <div class="bars" data-test="focus-bars" role="img" :aria-label="`最近 ${WINDOW_DAYS} 天每天完成的轮数`">
      <div
        v-for="d in days" :key="d.key" class="bar" :data-day="d.key" :data-rounds="d.rounds"
        :title="`${d.key}：完成 ${d.rounds} 轮`"
      >
        <i :style="{ height: `${Math.round((d.rounds / maxRounds) * 100)}%` }" />
        <span class="tick muted">{{ d.key.slice(8) }}</span>
      </div>
    </div>

  </section>
</template>

<style scoped>
.view { display: grid; gap: var(--sp-3); max-width: 720px; }
h2 { margin: var(--sp-2) 0 0; font-size: 14px; font-weight: 600; }
.row { display: flex; align-items: baseline; gap: var(--sp-2); }
.card { display: grid; gap: var(--sp-2); padding: var(--sp-3); border: 1px solid var(--line); border-radius: var(--radius); }
.phase-say { margin: 0; font-size: 14px; }
.clock { margin: 0; font-size: clamp(38px, 12vw, 56px); line-height: 1; font-variant-numeric: tabular-nums; }
.actions { display: flex; gap: var(--sp-2); }
.stop { color: var(--danger); }
.note { font-size: 12px; margin: 0; }
.durations { grid-template-columns: repeat(3, minmax(0, 1fr)); align-items: end; }
.durations h2 { grid-column: 1 / -1; }
.durations label { display: grid; gap: 4px; font-size: 12px; color: var(--muted); }
.durations label span { font-size: 11px; }
.durations input { width: 100%; height: 38px; padding: 0 8px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--fg); font: inherit; }
@media (max-width: 520px) { .durations { grid-template-columns: 1fr; } }
.bars { display: flex; gap: 3px; align-items: flex-end; height: 88px; }
.bar { flex: 1; display: grid; gap: 2px; align-content: end; height: 100%; }
.bar i { display: block; background: var(--accent); border-radius: 2px 2px 0 0; min-height: 2px; }
.tick { font-size: 10px; text-align: center; }
/* 2026-11-09 手机端审计：开始/停止那一枚实测 27.7px 高，三枚时长输入 38px —— 触摸档都不够 44。 */
@media (pointer: coarse) {
  .actions button { min-height: var(--touch-min); min-width: var(--touch-min); }
  .durations input { min-height: var(--touch-min); }
}
</style>
