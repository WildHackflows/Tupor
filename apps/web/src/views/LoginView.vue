<script setup lang="ts">
import { computed, ref } from 'vue'
import { authEntryKind, startAuth } from '../lib/auth-entry.js'
import { cancelPendingLogin, confirmPendingLogin, lastError, pendingCode } from '../lib/sso.js'
import { handoffNotice } from '../lib/native-login.js'
import { session } from '../stores/session.js'

/**
 * 「用 WildAccount 登录」在三端指的是三件不同的事，但界面只有这一颗按钮：
 * ① 桌面壳：主进程开**应用内登录窗口**（不碰系统浏览器，也不依赖 `tupor://` 协议键）；
 * ② 原生壳（apk）：应用内 WebView 登录（`lib/native-login.ts`），没有那座桥才回落系统浏览器；
 * ③ 网页：整页跳认证中心，回跳落在 `/auth/callback`。
 * 分支全部收在 `lib/auth-entry.ts` 一处，本视图只负责"点了之后把结果那句话显示出来"。
 */
const kind = authEntryKind()
const handoffHint = ref<string | null>(null)
const busy = ref(false)

const go = async (): Promise<void> => {
  if (busy.value) return
  busy.value = true
  // 重新发起时把上一趟留下的拒绝理由擦掉：那句话讲的是上一次，留着会让用户以为这一次也失败了。
  handoffNotice.value = null
  handoffHint.value = kind === 'web' ? null : '正在应用内打开登录页…'
  try {
    const r = await startAuth()
    if (!r.ok) {
      handoffHint.value = r.reason ?? '登录没有完成，请重试。'
      return
    }
    if (kind === 'web') return
    if (kind === 'desktop') {
      // 桌面：主进程已经把凭据落进加密凭据库，重新装载一次让 `probe()` 读到新会话。
      handoffHint.value = '登录成功，正在载入…'
      location.reload()
      return
    }
    // 原生：`openLoginPage` 内部已经把深链交给 `deliver()`（落 Keystore → 探身份 → 装配 → 回今日），
    // 这里只留一句兜底提示；成功后路由守卫会自己离开这一屏。
    handoffHint.value = '登录完成，正在载入…'
  } finally {
    busy.value = false
  }
}
const onConfirm = (): void => { void confirmPendingLogin() }

/**
 * `'expired'`（会话失效）不是 `'anon'`：身份与本地库都还在，写入照常进队列（Task 23 复核的那一格）。
 * 所以这里只提示"重新登录后继续可用"，既不清库，也不把登录按钮禁掉——
 * 把 expired 当 anon 处理的现场是"用户在线时数据突然用不了"。
 */
const expiredNotice = computed(() =>
  session.state === 'expired' ? '登录已失效。你的数据还在这台设备上，重新登录后继续可用。' : null,
)
</script>

<template>
  <section class="login" aria-label="登录">
    <h1>Tupor</h1>
    <p class="muted">多平台待办 · 与 WildCommunity 共用一个账号</p>

    <div v-if="pendingCode" class="stack">
      <p class="confirm">检测到授权码，是否用它登录？</p>
      <div class="row">
        <button type="button" data-test="use-code" @click="onConfirm">用这个账号登录</button>
        <button type="button" data-test="cancel" class="ghost" @click="cancelPendingLogin">取消</button>
      </div>
    </div>
    <button v-else type="button" data-test="login" :disabled="busy" @click="go">
      {{ busy ? '正在打开登录页…' : '用 WildAccount 登录' }}
    </button>

    <p v-if="handoffHint" class="muted" data-test="handoff-hint">{{ handoffHint }}</p>
    <!-- 深链被拒时的那句话（R-P3-W 判据②）。它是这一刀唯一面向用户的证据：没有这一行，
         "整条丢弃"就是一次静默失败 —— 用户看见的是"浏览器里登录完了，回到应用还是登录屏"。 -->
    <p v-if="handoffNotice" class="danger" role="alert" data-test="handoff-notice">{{ handoffNotice }}</p>
    <p v-if="expiredNotice" class="muted">{{ expiredNotice }}</p>
    <p v-if="lastError" class="danger" role="alert">{{ lastError }}</p>
    <p class="muted small">登录后数据只属于你，不与他人共享。</p>
  </section>
</template>

<style scoped>
/* 居中由外层 `.public-view` 的 `place-items: center` 负责（见 `App.vue`）。
   这里原来写的是 `margin: 12vh auto` —— 那个 `12vh` 与父容器的 flex 居中叠在一起，
   等于垂直方向居中两次，视口 860 时整块被推到 y=200 一带，矮视口上更糟。
   现在只留"最宽 360、宽度不超父容器"，竖直方向交给父容器。

   `width: min(360px, 100%)` 还不够：`100%` 算的是父容器的**内容宽**（已经扣过它自己的 padding），
   所以 360 档下卡片仍然取满 360，左距变成 0 —— 贴着屏幕边。
   用 `calc(100% - 2 * var(--sp-4))` 把父容器那圈内边距显式让出来，
   手机上左右各留 16px，桌面档仍是 360 宽居中。 */
.login {
  width: min(360px, calc(100% - 2 * var(--sp-4)));
  display: grid; gap: var(--sp-3); text-align: center;
}
.login h1 { margin: 0; font-size: 28px; letter-spacing: 2px; }
button { padding: 10px 16px; border: 1px solid var(--accent); background: var(--accent); color: #fff; border-radius: var(--radius); cursor: pointer; }
button.ghost { background: var(--bg); color: var(--fg); border-color: var(--line); }
.confirm { margin: 0; }
.small { font-size: 12px; }
/* 粗指针：按钮至少 44px 高（与全站同一条门槛） */
@media (pointer: coarse) { button { min-height: var(--touch-min); } }
</style>
