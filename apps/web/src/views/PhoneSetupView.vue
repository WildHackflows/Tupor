<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import {
  LOCAL_NOTIFICATIONS_PLUGIN, PERMISSION_TEXT, askNotificationPermission, isGrantedRead,
  openExactAlarmSettings, pendingAlarmCount, readExactAlarmPermission, readNotificationPermission,
  syncScheduledAlarms, useNativeLocalNotifications, type PermissionRead,
} from '../lib/alarms.js'
import { isNativePlatform } from '../lib/secure-store.js'
import { bindUnifiedPush } from '../lib/unified-push.js'
import { reminderInput } from '../stores/data.js'

/**
 * `/phone-setup`：装到手机上之后那三格权限（Task 25a / 计划 Task 25 Step 2，spec §7.1）。
 *
 * 三条口径，逐条都有用例钉着（`apps/web/test/phone-setup.test.ts`）：
 * ① **`check` 与 `request` 分开两态**。装载只读一次状态（`checkPermissions` /
 *    `checkExactNotificationSetting`），"问一次权限"是用户那一下点击才走 `requestPermissions`。
 *    混在一起的现场是"每进一次这一屏就顶一次系统弹窗"。
 * ② **精确闹钟为假时给"去系统设置"的深链**（`changeExactNotificationSetting`）。
 *    计划正文那枚 `canScheduleExactAlarms()` 是 Android 原生 API 的名字，插件面上没有它
 *    （R-P3-X-1 缺陷 D），所以这里读的是 `exact_alarm` 那一格。
 * ③ **电池优化那一格只断"按钮与文案在"**：这个插件根本没有对应方法，系统里发生的事本机也不可
 *    控 —— 于是它给的是机型指引，绝不写"已经帮你关掉/已加白"那种没验过的承诺
 *    （用例里那条 `not.toMatch(/已关闭|已允许|已加白|设置成功/)` 钉的就是这张嘴）。
 *
 * 非原生（浏览器）那一半与 Task 16 的"apk 一概不订阅"同形状：三条卡片照样渲染，
 * 而那四枚会敲插件的按钮**根本不出现**（不留一颗点了没反应的死按钮），
 * 屏幕上只多一句"这一屏是给装到手机上的应用用的"。
 */

const native = isNativePlatform()

const notify = ref<PermissionRead>('unavailable')
const exact = ref<PermissionRead>('unavailable')
const pending = ref(0)
const syncResult = ref<string | null>(null)
const alert = ref<string | null>(null)

const messageOf = (e: unknown): string => (e instanceof Error && e.message !== '' ? e.message : '这一格没读出来，稍后再试一次')

/** 装载/重读的唯一路径：三格各读一次，一声都不问权限（口径①）。 */
async function refresh(): Promise<void> {
  if (!native) return
  try {
    await refreshNotify()
    await refreshExact()
    pending.value = await pendingAlarmCount()
  } catch (e: unknown) {
    alert.value = messageOf(e)
  }
}

/** 通知那一格的"重新读一次"只读通知（`checkPermissions` 一发，不牵动别格、更不问权限）。 */
async function refreshNotify(): Promise<void> {
  if (!native) return
  try {
    notify.value = await readNotificationPermission()
  } catch (e: unknown) {
    alert.value = messageOf(e)
  }
}

/** 精确闹钟那一格同理：只读 `checkExactNotificationSetting`。 */
async function refreshExact(): Promise<void> {
  if (!native) return
  try {
    exact.value = await readExactAlarmPermission()
  } catch (e: unknown) {
    alert.value = messageOf(e)
  }
}

async function ask(): Promise<void> {
  if (!native) return
  try {
    notify.value = await askNotificationPermission()
  } catch (e: unknown) {
    alert.value = messageOf(e)
  }
}

/** 那一跳由插件把用户带到系统的「闹钟与提醒」设置页；回来之后这一屏自己再读一次。 */
async function gotoExactSettings(): Promise<void> {
  if (!native) return
  try {
    exact.value = await openExactAlarmSettings()
  } catch (e: unknown) {
    alert.value = messageOf(e)
  }
}

async function reschedule(): Promise<void> {
  if (!native) return
  try {
    const result = await syncScheduledAlarms(reminderInput())
    syncResult.value = `按这台设备重排完：排了 ${String(result.scheduled.length)} 条、取消了 ${String(result.cancelled.length)} 条。`
    await refresh()
  } catch (e: unknown) {
    alert.value = messageOf(e)
  }
}

/**
 * 机型那一格：`apk` 的 WebView 里 UA 带着型号那一段（`Android 14; Pixel 8 Build/…`），
 * 认不出来就退到通用那一档。它只用来把指引话说得具体一点，**不参与任何判据**。
 */
const deviceModel = computed((): string => {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent
  const found = /Android [\d.]+;([^;)]+?)(?:\s+Build[^;)]*)?\)/.exec(ua)
  return (found?.[1] ?? '').trim()
})

const guideOpen = ref(false)
const batteryText = computed((): string => (guideOpen.value
  ? '这一步在本机做不到：请到系统「设置」里按下面那样改 —— ① 应用 → Tupor → 电池 → 选「无限制 / 不允许优化」；'
    + '② 国产 ROM 还要在「自启动管理」或「后台管理」里放行本应用；③ 改完回到这一屏点一次「按这台设备重排一次」。'
    + '这一格界面能做到的只有把入口指出来，改没改成要你自己在那一侧看见。'
  : (deviceModel.value === ''
    ? '这台机器没认出型号'
    : `这台机器认出来是「${deviceModel.value}」`) + '：省电策略各家叫法不同（电池优化 / 后台管理 / 自启动），点开下面看这一台该怎么走。'))

/** 屏幕上有没有那"一下点击"可点：到手之后不许留死按钮（与顶栏那颗安装入口同一条纪律）。 */
const notifyNeeded = computed((): boolean => native && !isGrantedRead(notify.value))
const exactNeeded = computed((): boolean => native && !isGrantedRead(exact.value))

/** UnifiedPush（2026-11-08）：APK 自动发现 ntfy distributor，把端点按当前用户交给服务器。 */
const upEndpoint = ref<string | null>(null)
const upBusy = ref(false)
const upError = ref<string | null>(null)
const upShort = computed((): string => {
  const e = upEndpoint.value
  if (e === null) return ''
  try { return new URL(e).host } catch { return e.slice(0, 32) }
})
async function bindNow(): Promise<void> {
  if (!native || upBusy.value) return
  upBusy.value = true
  upError.value = null
  try {
    const ep = await bindUnifiedPush()
    upEndpoint.value = ep
    if (ep === null) upError.value = '没有拿到推送端点：确认手机装了 ntfy 并允许它作为 UnifiedPush 分发器'
  } catch (e: unknown) {
    upError.value = messageOf(e)
  } finally {
    upBusy.value = false
  }
}

onMounted((): void => {
  if (!native) return
  void bindNow()
  try {
    // 取桥这一步与 `main.ts` 里那两座桥同一口径：原生却没有这座插件是故障，不是降级理由。
    useNativeLocalNotifications()
  } catch (e: unknown) {
    alert.value = `${messageOf(e)}（插件名 ${LOCAL_NOTIFICATIONS_PLUGIN}）`
    return
  }
  void refresh()
})
</script>

<template>
  <section class="view stack phone-setup">
    <h1>手机通知与闹钟</h1>

    <div v-if="!native" class="card stack desktop-install" data-test="desktop-install">
      <h2>手机端提醒</h2>
      <p class="note">到点提醒、UnifiedPush 和精确闹钟只在 Android 安装版里生效；电脑上不需要开这些权限。</p>
      <p><a class="download" href="/download/tupor.apk" download target="_blank" rel="noopener">下载 Android 安装包</a></p>
    </div>

    <template v-if="native">

    <p v-if="alert !== null" class="failed note" role="alert" data-test="setup-error">{{ alert }}</p>

    <div class="card stack" data-test="unifiedpush-card">
      <h2>后台推送（UnifiedPush）</h2>
      <p v-if="upEndpoint" class="ok note" data-test="up-status">
        已自动绑定 {{ upShort }}。到期提醒会按当前账号单独投递，不会和别人共用频道。
      </p>
      <p v-else class="muted note" data-test="up-status">
        点一次「自动绑定」：会列出系统里的 UnifiedPush 分发器（装了 ntfy 就自动选它），
        拿到端点后交给服务器；以后到期提醒只发到这个账号的端点。
      </p>
      <div class="row">
        <button type="button" :disabled="upBusy" data-test="up-bind" @click="bindNow">
          {{ upBusy ? '正在绑定…' : upEndpoint ? '重新绑定' : '自动绑定' }}
        </button>
      </div>
      <p v-if="upError" class="failed note" role="alert" data-test="up-error">{{ upError }}</p>
    </div>

    <div class="card stack" data-test="notify-card">
      <h2>通知权限</h2>
      <p :class="['note', isGrantedRead(notify) ? 'ok' : 'warn']" data-test="notify-status">{{ PERMISSION_TEXT[notify] }}</p>
      <p v-if="native" class="muted note" data-test="notify-pending">系统里现在还压着 {{ pending }} 条待发通知。</p>
      <div class="row">
        <button v-if="native" type="button" data-test="notify-check" @click="refreshNotify">重新读一次</button>
        <button v-if="notifyNeeded" type="button" data-test="notify-request" @click="ask">问一次权限</button>
      </div>
    </div>

    <div class="card stack" data-test="exact-card">
      <h2>精确闹钟</h2>
      <p :class="['note', isGrantedRead(exact) ? 'ok' : 'warn']" data-test="exact-status">{{ PERMISSION_TEXT[exact] }}</p>
      <p v-if="exactNeeded" class="muted note" data-test="exact-why">
        没拿到这一格时，到点的那一条会被系统并进"大概那个时间附近"，可能晚几分钟才响。
      </p>
      <div class="row">
        <button v-if="native" type="button" data-test="exact-check" @click="refreshExact">重新读一次</button>
        <button v-if="exactNeeded" type="button" data-test="exact-settings" @click="gotoExactSettings">去系统设置放行精确闹钟</button>
      </div>
    </div>

    <div class="card stack" data-test="battery-card">
      <h2>电池优化</h2>
      <p class="note" data-test="battery-text">{{ batteryText }}</p>
      <div class="row">
        <!-- 这一格系统里没有可编程的入口（这个插件根本没有对应方法），所以屏上只给指引，不给承诺。 -->
        <button type="button" data-test="battery-guide" @click="guideOpen = !guideOpen">
          {{ guideOpen ? '收起这一台的步骤' : '看这一台的电池优化步骤' }}
        </button>
      </div>
    </div>

    <div class="card stack" data-test="reschedule-card">
      <h2>按这台设备重排一次</h2>
      <p class="muted note">
        排程读的是本站算好的那一份（未来 14 天、已完成与回收站里的一律不排）。
        这里点一次只补差集：新增的排上，已经消失的取消掉。
      </p>
      <div class="row">
        <button v-if="native" type="button" data-test="reschedule" @click="reschedule">按这台设备重排一次</button>
      </div>
      <p v-if="syncResult !== null" class="note" data-test="reschedule-result">{{ syncResult }}</p>
    </div>
    </template>
  </section>
</template>

<style scoped>
.view { max-width: 640px; }
h2 { margin: 0; font-size: 15px; font-weight: 600; }
.card { border: 1px solid var(--line); border-radius: var(--radius); padding: var(--sp-3); gap: var(--sp-2); }
.note { margin: 0; font-size: 13px; white-space: pre-line; }
.muted { color: var(--muted); }
.ok { color: var(--accent); }
.warn { color: var(--danger); }
.failed { color: var(--danger); }
.row { display: flex; gap: var(--sp-2); flex-wrap: wrap; }
.download { display: inline-flex; min-height: 36px; align-items: center; padding: 0 14px; border-radius: 9px; background: var(--accent); color: #fff; text-decoration: none; font-weight: 600; }
button { padding: 6px var(--sp-3); border: 1px solid var(--line); background: var(--bg); border-radius: var(--radius); cursor: pointer; }
.ntfy-link { display: inline-flex; align-items: center; min-height: 36px; padding: 6px var(--sp-3); border-radius: var(--radius); background: var(--accent); color: #fff; text-decoration: none; font-weight: 600; }
/* 与设置页同一口径（批3 补格二）：粗指针档这一屏的按钮吃 `--touch-min`。
   2026-11-09 手机端审计：下载安装包那枚 `<a>` 实测 36px 高（它是这一屏唯一的链接，也是触摸目标）；
   同一批 e2e 的「审计新增的那几类触摸目标」已经真量了这一屏的 `.download`，不再是"规则先跟上"。 */
@media (pointer: coarse) {
  .phone-setup button { min-height: var(--touch-min); min-width: var(--touch-min); }
  .phone-setup .download, .phone-setup .ntfy-link { min-height: var(--touch-min); }
}
</style>
