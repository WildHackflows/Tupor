<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'
import { SHORTCUTS } from '../lib/shortcuts.js'
import { closeHelp } from '../stores/ui.js'

/**
 * 键位表浮层：内容只读 `SHORTCUTS` 那一份（设置页渲染的是同一个来源）。
 * 三条：`role="dialog"` + `aria-modal` + 标签（与 TaskEditor 同一个对话框口径）；
 * Esc 关得掉（挂在 `document` 上，理由同 `TaskEditor.vue:158`）；点背景也关。
 */
function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  closeHelp()
}

onMounted(() => { document.addEventListener('keydown', onKeydown) })
onBeforeUnmount(() => { document.removeEventListener('keydown', onKeydown) })
</script>

<template>
  <div class="backdrop" data-test="help-backdrop" @click="closeHelp">
    <aside class="help" role="dialog" aria-modal="true" aria-label="快捷键" @click.stop>
      <div class="row head">
        <h2>快捷键</h2>
        <button type="button" aria-label="关闭" data-action="close-help" @click="closeHelp">×</button>
      </div>
      <dl>
        <template v-for="row in SHORTCUTS" :key="row.keys">
          <dt>{{ row.keys }}</dt>
          <dd>{{ row.what }}</dd>
        </template>
      </dl>
      <p class="muted note">在输入框里打字时这些键都不生效。</p>
    </aside>
  </div>
</template>

<style scoped>
.backdrop { position: fixed; inset: 0; background: rgba(15, 23, 42, .28); display: flex; align-items: center; justify-content: center; z-index: 20; }
.help { width: min(420px, 92%); background: var(--bg); border: 1px solid var(--line); border-radius: var(--radius); padding: var(--sp-3); box-shadow: 0 8px 28px rgba(15, 23, 42, .18); }
.head { justify-content: space-between; }
h2 { margin: 0; font-size: 15px; }
dl { display: grid; grid-template-columns: auto 1fr; gap: 6px var(--sp-3); margin: var(--sp-3) 0 0; }
dt { font-family: var(--mono, ui-monospace, monospace); font-size: 12px; color: var(--accent); white-space: nowrap; }
dd { margin: 0; font-size: 13px; }
.note { margin: var(--sp-2) 0 0; font-size: 12px; }
button { padding: 2px 8px; border: 1px solid var(--line); background: var(--bg); border-radius: var(--radius); cursor: pointer; }
/* 2026-11-09 手机端审计：关闭按钮实测 27.6×27.7 —— 这枚 × 是这个浮层唯一的关闭入口（触摸档）。 */
@media (pointer: coarse) {
  button { min-height: var(--touch-min); min-width: var(--touch-min); }
}
</style>
