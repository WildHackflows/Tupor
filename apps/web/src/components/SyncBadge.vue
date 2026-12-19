<script setup lang="ts">
import { computed } from 'vue'
import { useRouter } from 'vue-router'
import { offlineBoot } from '../lib/last-user.js'
import { engine, sync } from '../stores/sync.js'
import { session } from '../stores/session.js'

/**
 * 顶栏那颗同步状态徽章：界面只读 `sync` 这一个对象（spec §6「界面只读这一个对象」）。
 *
 * 控制流一律走 `blocked` / `needsRelogin` / `status`，服务器给的中文只当文案显示（H5）；
 * 文案顺序就是优先级 —— 需要人处理的那两格排在状态前面。
 */
const router = useRouter()

/**
 * 「要重新登录」有两条来源，缺一就会漏掉现场：`sync.needsRelogin` 只有真跑过一轮 401 才置得起来，
 * 而 `session.state === 'expired'` 是装配层自己知道的那一位（离线启动、`wire()` 没跑成、
 * 引擎根本没能去问服务器）。只挂前者的话，失效用户界面上一个入口都没有 —— 那是把
 * `954ba9b` 留下的"不赶他走"做成了"想重新登录也找不到门"。
 *
 * 第三种"长得像 expired 但服务器根本没答过"必须排除（R45-2③）：`offlineBoot.on` 为真的那一格，
 * `expired` 是本地优先的**读侧恢复**（状态借用，不是服务器下的结论），把它读成「登录已失效，需要重新登录」
 * 就是替服务器编造一句它没说过的话，而且它盖掉的恰好是引擎那句真话（「离线，N 条待同步」）。
 * 判据一律是这一位与 `blocked` / `online`，不比较中文（H5）。
 */
const needAuth = computed(() => sync.needsRelogin || (session.state === 'expired' && !offlineBoot.on))
/** 从没成功同步过就不许说「已同步」：`initialStatus()` 是 `online:true / pending:0`，照抄口径会把空状态报成好消息。 */
const neverSynced = computed(() => sync.lastSyncAt === null)

const text = computed(() => {
  if (needAuth.value) return '登录已失效，需要重新登录'
  if (sync.blocked === 'quota') return sync.message ?? '数量已达上限，同步已暂停'
  if (sync.blocked === 'invalid') return sync.message ?? '有数据不符合规则，同步已暂停'
  if (sync.conflicts > 0) return `${sync.conflicts} 条任务以服务器版本为准`
  if (sync.syncing) return '正在同步…'
  // 离线时引擎写进 message 的那句才是事实（5xx 是「服务器繁忙，稍后自动重试」，真断网才是「离线，N 条待同步」）：
  // 自己拼一句「离线」会把服务器繁忙那种可恢复的失败说成用户的网络问题。
  if (!sync.online) return sync.message ?? `离线，${sync.pending} 条待同步`
  if (sync.pending > 0) return `${sync.pending} 条待同步`
  return neverSynced.value ? '尚未同步' : '已同步'
})

const tone = computed(() =>
  needAuth.value || sync.blocked ? 'danger'
    : sync.online && !sync.syncing && !sync.pending && !neverSynced.value ? 'ok'
      : 'muted',
)

/** 只有墙上挂着的时候才给「重试」：`retryNow()` 自己会先把 `blocked` 清掉（R18-5），这一按是真的再去问一次。 */
const retry = (): void => { void engine()?.retryNow() }

/**
 * R35-6：`needsRelogin` 时这颗按钮不许写「重试」，动作也不是 `retryNow()` ——
 * 那只会清状态、重推、再换回一次 401，用户按下去看到的是一次原地空转。这里能做的事只有去登录。
 */
const relogin = (): void => { void router.push('/login') }
</script>

<template>
  <span class="row badge" :class="tone" role="status" aria-live="polite">
    <span>{{ text }}</span>
    <button v-if="needAuth" type="button" data-test="relogin" @click="relogin">重新登录</button>
    <button v-else-if="sync.blocked" type="button" data-test="retry" @click="retry">重试</button>
  </span>
</template>

<style scoped>
.badge { gap: var(--sp-2); font-size: 12px; }
.badge.ok { color: var(--ok); }
.badge.danger { color: var(--danger); }
.badge.muted { color: var(--muted); }
.badge button { border: 1px solid var(--line); background: var(--bg); border-radius: var(--radius); padding: 0 var(--sp-2); cursor: pointer; }
</style>
