<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { trashTasks } from '@tupor/core'
import { api, serverMessage } from '../lib/api.js'
import { canInstall, installBusy, installMessage, promptInstall, startInstallPrompt } from '../lib/install-prompt.js'
import { SHORTCUTS } from '../lib/shortcuts.js'
import { buildExport, downloadText, exportFileName, isEmptyExport, type ExportFormat } from '../lib/export.js'
import { parseExportFile, planImport, type ImportPlan } from '../lib/importplan.js'
import { momentInTz } from '../lib/due.js'
import {
  PUSH_FAILURE_TEXT, disableBrowserNotifications, enableBrowserNotifications, readPushStatus, type PushAvailability,
} from '../lib/push.js'
import { applyImport, input, reload, state } from '../stores/data.js'
import {
  deviceTimezone, leaveAfterDeletion, leaveSession, requireUser, setAccountTimezone, session, userTimezone, type MeRole,
} from '../stores/session.js'
import { timeZoneChoices, type TimeZoneChoices } from '../lib/timezones.js'
import { calendarAvailable, requestCalendarPermission } from '../lib/calendar-bridge.js'
import { mergeSystemCalendar } from '../stores/data.js'
import { engine, sync } from '../stores/sync.js'
import SyncLog from '../components/SyncLog.vue'
import SmtpSettings from '../components/SmtpSettings.vue'

/**
 * 设置页（spec §10 的最后一屏，R41 全 13 条的落点）。
 *
 * 六条实现口径：
 * ① **用量三档都出，而且只认 `GET /api/me`**（R41-5 / R31-2）：413 错误体里那个 `usage` 是判定式
 *   左边的瞬间值，不是账号用量。取失败就是失败 ——「用量载入失败，点击重试」+ 一个真会再发一发的
 *   按钮；正文那句 setup 顶层 `void loadUsage()` 留下的现场是失败以后永远停在"载入中…"，那是一句谎。
 * ② **退出登录 = 顶栏那颗的同一套行为**（R41-4）：`leaveSession()` 住在 `stores/session.ts`，
 *   「本地没清干净」那句中文的落点是 `lastError`（登录页渲染成 `role="alert"`），因为状态在这次调用里
 *   就变成 `anon`、正在卸载的是外壳那一整棵树 —— 写在本组件的局部状态里用户一个字也看不见。
 * ③ **注销成功之后不再发登出请求**（R41-3②）：`DELETE /api/me` 已经连会话一起把账号物理清了
 *   （`routes/me.ts:125-139`），再补发一发 `POST /api/auth/logout` 必然 401，换来的是一句
 *   「服务器未能吊销本次会话」的**假警告**。走的是 `leaveAfterDeletion()`：只清本机、同样跳 `/login`。
 * ④ **非 200 不许静默**（R41-3①）：服务器说了什么就显示什么（`serverMessage`），取不到才兜一句中文；
 *   不跳登录、不动身份、不动本地库，按钮回到可点。
 * ⑤ **时刻一律按账号时区**（R41-7）：`userTimezone()` + `lib/due.ts` 的 `momentInTz`，
 *   与「今天」那道日界同一个钟；「尚未同步」那一格的判据与文案都和 `SyncBadge` 同一份
 *   （`sync.lastSyncAt === null`）。
 * ⑥ **`trashTasks()` / `sidebarCounts().trash` 在 web 侧的唯一读者就是这里**（R41-13）：R40-9 把侧栏
 *   那格徽章撤掉之后这两个 core 函数一个活读者都没有（core 冻结，删不掉）。同步那张卡片里留一行
 *   诊断用的中文，把「本地墓碑行数 ≠ 服务器回收站里有多少东西」（R33-5）钉成屏幕上看得见的两回事。
 *   两个函数只取 `trashTasks` 这一个来源，不两处都算。
 * ⑦ **安装入口挂在这一屏**（Task 21，本车道的边界）：三态的实现全在 `lib/install-prompt.ts`，
 *   这里只按 `canInstall` 决定那颗按钮渲不渲染 —— **不是渲染出来再 disabled**。顶栏那一格由控制器合并后补。
 * ⑧ **这一屏的控件也是控件**（批3 补格二，R-P3-V-4 留给这一刀的那一类）：`button` 与 `input` 两类各在
 *   `@media (pointer: coarse)` 之内吃一枚 `--touch-min`，桌面档一条都不生效 —— 判据、显式豁免名单与
 *   阳性对照都在 `e2e/mobile.spec.ts` 的「设置页那一类补成真判据」那一格，实测最小值由它现取打印。
 */

/** 同步日志默认给多少条（`SyncLog` 会在取数那一头真截断，R41-6①）。 */
const LOG_LIMIT = 20

const router = useRouter()

/** 交给 store 里那两份收尾函数的那一跳（它们负责"永远跳 /login"，R41-4）。 */
const goto = (to: string): void => { void router.push(to) }

/**
 * 角色中文。键型钉在 `MeRole`（= `stores/session.ts:15` 的 `ROLE_VALUES` 推出来的那个联合）：
 * 服务器加角色时这里是编译错误，而不是运行时把一个陌生角色显示成 `undefined`（R41-9）。
 */
const ROLE_TEXT: Record<MeRole, string> = { superadmin: '超级管理员', admin: '管理员', user: '普通用户' }

/** 显示用的可选读（R41-9）：这一屏不"取身份做事"，取身份一律 `requireUser()`。 */
const accountTz = computed((): string => userTimezone())
/** 预告里那句"改挂到你的账号"要说得出是哪个账号；取不到身份时不编一个名字出来。 */
const who = computed((): string => session.user?.username ?? '当前账号')
const roleText = computed((): string => (session.user ? ROLE_TEXT[session.user.role] : ''))

interface Usage { tasks: number; lists: number; tags: number; quota: { tasks: number; lists: number; tags: number } }

const usage = ref<Usage | null>(null)
const usageState = ref<'loading' | 'ready' | 'error'>('loading')
const confirmText = ref('')
const busy = ref(false)
const deleteError = ref<string | null>(null)

const asRecord = (v: unknown): Record<string, unknown> =>
  (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {})
const numOf = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** 形状不过就不算读到用量（R33-3）：宁可显示"载入失败"，也不把半截对象渲染成 `undefined / undefined`。 */
function parseUsage(body: unknown): Usage | null {
  const o = asRecord(asRecord(body)['usage'])
  const q = asRecord(o['quota'])
  const tasks = numOf(o['tasks'])
  const lists = numOf(o['lists'])
  const tags = numOf(o['tags'])
  const qTasks = numOf(q['tasks'])
  const qLists = numOf(q['lists'])
  const qTags = numOf(q['tags'])
  if (tasks === null || lists === null || tags === null || qTasks === null || qLists === null || qTags === null) return null
  return { tasks, lists, tags, quota: { tasks: qTasks, lists: qLists, tags: qTags } }
}

/** 拉一次账号用量（挂载时一次，失败后由那一格的重试按钮再拉）。 */
async function loadUsage(): Promise<void> {
  usageState.value = 'loading'
  try {
    const r = await api('/api/me')
    const parsed = r.status === 200 ? parseUsage(r.body) : null
    if (parsed === null) {
      usage.value = null
      usageState.value = 'error'
      return
    }
    usage.value = parsed
    usageState.value = 'ready'
  } catch (e: unknown) {
    // 传输失败照旧是抛出来的（`lib/api.ts` 的那句注释：在这里化妆成 200 就是把失败变成假成功），
    // 所以这一发必须由本函数接住并显示 —— 不接就是 unhandled rejection 加一句谎。
    usage.value = null
    usageState.value = 'error'
    console.error('读取账号用量失败（设置页那一格已给出重试入口）：', e)
  }
}
onMounted(loadUsage)

/** `zh-CN` 分组（R41-5：界面按分组写，用例按 `/20,?000/` 两种写法都收）。 */
const num = (n: number): string => n.toLocaleString('zh-CN')
const usageText = (kind: 'tasks' | 'lists' | 'tags', unit: string): string => {
  const u = usage.value
  return u === null ? '' : `${num(u[kind])} / ${num(u.quota[kind])} ${unit}`
}

const syncNow = (): void => { void engine()?.retryNow() }

/** 「尚未同步」与 `SyncBadge` 同一份判据、同一句文案（R41-7）。 */
const lastSyncText = computed((): string =>
  (sync.lastSyncAt === null ? '尚未同步' : momentInTz(sync.lastSyncAt, accountTz.value)))

const tombstones = computed((): number => trashTasks(input()).length)

/**
 * 浏览器通知（Web Push）那一格（P3 批2 / spec §7.1 下界、§7.4）。
 *
 * 三条文案纪律，一条都不许在改样式时被顺手"简化"掉：
 * ① **不许写"实时推送已开启"**。跨设备新建的提醒要等下一次打开应用才排得上（spec §7.1 的下界第 ② 条），
 *   那是"不接厂商 Kit"的已接受代价，不是实现没做完。所以这一格里那句实话是主体而不是脚注。
 * ② 「关掉也不影响手机端闹钟提醒」必须留着：否则用户以为关掉通知等于手机也不响，
 *   于是永远不敢关，或关了之后以为自己的闹钟作废了。
 * ③ 状态只有 未开启 / 已开启 / 浏览器不支持 三档真读数（外加非安全上下文与 apk 两种本站自己的形态），
 *   判据来自 `lib/push.ts` 读到的浏览器订阅，不是 localStorage 里的一句话。
 */
const pushAvailability = ref<PushAvailability | 'loading'>('loading')
const pushSubscribed = ref(false)
const pushBusy = ref(false)
const pushMessage = ref<string | null>(null)

const PUSH_STATE_TEXT: Record<PushAvailability, string> = {
  ready: '未开启',
  unsupported: '浏览器不支持',
  insecure: '需要 https 或 localhost',
  native: '应用内由手机闹钟负责',
}

const pushStateText = computed((): string =>
  (pushAvailability.value === 'loading'
    ? '正在读取…'
    : pushAvailability.value === 'ready'
      ? (pushSubscribed.value ? '已开启' : PUSH_STATE_TEXT.ready)
      : PUSH_STATE_TEXT[pushAvailability.value]))

/** 只有"这台设备真能开"那一档才给按钮；apk 与非安全上下文点了也不会有任何后果，就不摆。 */
const pushCanToggle = computed((): boolean => pushAvailability.value === 'ready')
/** 不支持那一档把原因写在状态下面（`PUSH_FAILURE_TEXT` 是唯一来源，界面不再另写一句）。 */
const pushReasonText = computed((): string | null => {
  const a = pushAvailability.value
  return a === 'ready' || a === 'loading' ? null : PUSH_FAILURE_TEXT[a]
})

async function loadPush(): Promise<void> {
  const status = await readPushStatus()
  pushAvailability.value = status.availability
  pushSubscribed.value = status.subscribed
}
onMounted(() => { void loadPush() })

async function togglePush(action: 'enable' | 'disable'): Promise<void> {
  if (pushBusy.value) return
  pushBusy.value = true
  pushMessage.value = null
  try {
    const out = action === 'enable' ? await enableBrowserNotifications() : await disableBrowserNotifications()
    if (out.ok) {
      pushSubscribed.value = action === 'enable'
      pushMessage.value = null
    } else {
      pushMessage.value = out.message
    }
    await loadPush()
  } finally {
    pushBusy.value = false
  }
}

/**
 * 安装到桌面（Task 21 / spec §9）。三态的实现全在 `lib/install-prompt.ts`，这一格只做两件事：
 * ① **挂载时接线**（`beforeinstallprompt` 什么时候来由浏览器决定，常常早于用户走到设置页）；
 * ② 按 `canInstall` 决定那颗按钮**渲不渲染** —— 不是渲染出来再 disabled。事件从没到达过时，
 *    这里连入口都没有（brief 那条纪律：不许留一颗点了没反应的按钮）。
 *
 * 顶栏那颗「安装」用的是同一套出口：`canInstall` / `installBusy` / `installMessage` / `promptInstall()`
 * （批3 补格一已经把它挂上 `AppTopbar.vue` 了；两屏的接线都走 `startInstallPrompt()` 那一份幂等实现）。
 */
onMounted(() => { startInstallPrompt() })

const installNow = async (): Promise<void> => {
  if (installBusy.value) return
  await promptInstall()
}

/**
 * 导出（specs/2026-10-03 §6）。
 *
 * 两条口径：
 * ① **数据源是这台设备的本地库**（`input()` 那份整表读数），含还没推上去的 dirty 行 ——
 *   界面与文件里都写这一句，不假装它是"服务器上的那一份"。
 * ② 生成是同步的字符串拼装，浏览器接管下载后没有"成功"这回事可等：所以只报文件名，
 *   不报"已保存"（用户可能取消，也可能被浏览器拦在"另存为"里）。失败只有拼与发那一格会抛，
 *   接住并把原因说出来。
 */
const exportBusy = ref(false)
const exportNote = ref<string | null>(null)
const exportError = ref<string | null>(null)

function doExport(format: ExportFormat): void {
  const src = { ...input(), userId: requireUser().id }
  if (isEmptyExport(src)) {
    exportError.value = '这台设备还没有任何数据可导出'
    return
  }
  exportBusy.value = true
  exportError.value = null
  try {
    const name = exportFileName(format, src.now, src.tz)
    downloadText(name, format, buildExport(format, src))
    exportNote.value = `已生成 ${name}（浏览器可能还要问你去哪儿）`
  } catch (e: unknown) {
    exportError.value = `导出失败（${messageOf(e)}）`
  } finally {
    exportBusy.value = false
  }
}

const canDelete = computed((): boolean => confirmText.value === '注销')
const messageOf = (e: unknown): string => (e instanceof Error && e.message ? e.message : '操作失败，请稍后重试')

/**
 * 系统日历那一段（2026-12-16）。
 *
 * `calendarUi` 决定整块卡片出不出现：浏览器与桌面壳里 `calendarAvailable()` 为假 ——
 * 那一格**不是**"还没做完"，是"这台设备上没有系统日历"，所以整块藏掉，
 * 而不是显示一个点了没反应的按钮。
 */
const calendarUi = computed(() => calendarAvailable())
const calendarPermission = ref(false)
const calendarBusy = ref(false)
const calendarNote = ref<string | null>(null)
const calendarError = ref<string | null>(null)

/** 申请权限。必须由用户手势触发（Android 的运行时权限要求），所以只在按钮里调。 */
async function askCalendar(): Promise<void> {
  if (calendarBusy.value) return
  calendarBusy.value = true
  calendarError.value = null
  calendarNote.value = null
  try {
    calendarPermission.value = await requestCalendarPermission()
    if (!calendarPermission.value) {
      calendarError.value = '没有拿到日历权限。日程那一段会一直空着 —— 想用的话请在系统设置里允许 Tupor 访问日历。'
    } else {
      calendarNote.value = '权限已开。点「立即从系统日历同步」把 Nextcloud 的日程拉进来。'
    }
  } catch (e: unknown) {
    calendarError.value = `申请日历权限时出错（${messageOf(e)}）`
  } finally {
    calendarBusy.value = false
  }
}

/** 立刻拉一次。与链尾那一刀是同一个函数（`mergeSystemCalendar`），所以两处不可能给出不同结果。 */
async function syncCalendar(): Promise<void> {
  if (calendarBusy.value) return
  calendarBusy.value = true
  calendarError.value = null
  calendarNote.value = null
  try {
    const n = await mergeSystemCalendar()
    calendarPermission.value = true
    calendarNote.value = n === 0
      ? '系统日历里没有新的日程（已经同步过的不会重复写）。'
      : `已并进 ${String(n)} 条日程，改动会由同步推给服务器。`
  } catch (e: unknown) {
    calendarError.value = `从系统日历同步失败（${messageOf(e)}）`
  } finally {
    calendarBusy.value = false
  }
}

/**
 * 导入（specs/2026-10-03 §12）。这一格的全部判断都在 `lib/importplan.ts` 那一层纯函数里，
 * 界面只做三件事：读文件、把**预告**摆出来、等用户那一下「确认导入」。
 *
 * ① 确认之前一行都不写。计划是算出来的，写不写由用户决定 —— 少这一格，导入就是一次
 *   用户看不见后果的批量写。
 * ② 失败那一句必须说"一行都没落"。落库走一次事务（`stores/data.ts` 的 `applyImport`），
 *   所以这句话是真的；界面不许含混地说"导入失败"让用户以为留下了一半。
 * ③ 选完文件把 `<input>` 的值清掉：同一个文件改完再导一次是常态，不清就触发不了 `change`。
 */
const importBusy = ref(false)
const importError = ref<string | null>(null)
const importNote = ref<string | null>(null)
const importPlan = ref<ImportPlan | null>(null)

/** jsdom 与老浏览器都没有 `File#text()`，`FileReader` 两边都有 —— 这一格要能在两种现场跑同一个通路。 */
function readFileText(file: File): Promise<string> {
  return new Promise((resolve, reject): void => {
    const fr = new FileReader()
    fr.onload = (): void => { resolve(String(fr.result ?? '')) }
    fr.onerror = (): void => { reject(new Error('文件读不出来，请重新选择')) }
    fr.readAsText(file)
  })
}

async function onImportFile(e: Event): Promise<void> {
  const box = e.target as HTMLInputElement
  const file = box.files?.[0] ?? null
  box.value = ''
  importError.value = null
  importNote.value = null
  importPlan.value = null
  if (file === null) return
  importBusy.value = true
  try {
    const parsed = parseExportFile(await readFileText(file))
    if (!parsed.ok) { importError.value = parsed.errors.join('；'); return }
    const planned = planImport(parsed.doc, state, requireUser().id)
    if (!planned.ok) { importError.value = planned.errors.join('；'); return }
    importPlan.value = planned.plan
  } catch (err: unknown) {
    importError.value = `导入没能开始（${messageOf(err)}）`
  } finally {
    importBusy.value = false
  }
}

async function confirmImport(): Promise<void> {
  const plan = importPlan.value
  if (plan === null) return
  importBusy.value = true
  importError.value = null
  try {
    const n = await applyImport(plan)
    importNote.value = `已导入 ${String(n)} 行（新增 ${String(plan.counts.fresh)}、覆盖 ${String(plan.counts.overwrite)}），改动会由同步推给服务器`
    importPlan.value = null
  } catch (err: unknown) {
    importError.value = `导入失败，一行都没落（${messageOf(err)}）`
  } finally {
    importBusy.value = false
  }
}

const cancelImport = (): void => { importPlan.value = null; importNote.value = null }

/** 与顶栏那颗「退出」共用 `leaveSession()`：一份实现，两种入口（R41-4）。 */
const logout = (): Promise<void> => leaveSession(goto)

type DeleteOutcome = { kind: 'ok' } | { kind: 'failed'; message: string }

/** 注销那一发：HTTP 失败与传输失败分开说，两种都不许留下"看起来注销了"（R41-3①）。 */
async function requestDeletion(): Promise<DeleteOutcome> {
  try {
    const r = await api('/api/me', { method: 'DELETE' })
    if (r.status === 200) return { kind: 'ok' }
    return { kind: 'failed', message: serverMessage(r.body) ?? '注销账号失败，请稍后重试' }
  } catch (e: unknown) {
    return { kind: 'failed', message: `无法连接服务器，账号未能注销（${messageOf(e)}）` }
  }
}

/**
 * 永久删除账号。`r` 不是 200 就只把话说出来，一个收尾都不做（身份、本地库、那一跳都不许动）；
 * 是 200 才走 `leaveAfterDeletion()` —— 它里面没有登出请求（R41-3②），而"本地没清干净"那句中文
 * 仍然活到登录页（R41-4 那个卸载后 catch 的坑，注销这条路上同样成立）。
 */
async function deleteAccount(): Promise<void> {
  if (!canDelete.value || busy.value) return
  busy.value = true
  deleteError.value = null
  try {
    const out = await requestDeletion()
    if (out.kind === 'failed') {
      deleteError.value = out.message
      return
    }
    await leaveAfterDeletion(goto)
  } finally {
    busy.value = false
  }
}

/* ------------------------------------------------------------------ *
 * 时区：设备读数那一格的说辞 + 一个真能改的出口（R-P3-Z 裁决 3、4）
 * ------------------------------------------------------------------ */

/** 读数不合形时那句人话的开关；唯一来源是 `stores/session.ts` 的 `deviceTimezone`（装配层取的那一眼）。 */
const deviceTzRejected = computed((): boolean => deviceTimezone.state === 'rejected')

/** 候选两态：浏览器给的清单（`Intl.supportedValuesOf('timeZone')`），或拿不到时退回手输。见 `lib/timezones.ts`。 */
const tzChoices = computed((): TimeZoneChoices => timeZoneChoices(accountTz.value))
const tzOptions = computed((): string[] | null => (tzChoices.value.kind === 'list' ? tzChoices.value.options : null))

const pickedTz = ref('')
const tzBusy = ref(false)
const tzError = ref<string | null>(null)
const tzSaved = ref<string | null>(null)

/** 没挑、挑的就是现值、或正在保存 —— 都不许再发那一跳（多发的代价是两条中文同时在屏上打架）。 */
const canSaveTz = computed((): boolean => {
  const raw = pickedTz.value.trim()
  return !tzBusy.value && raw.length > 0 && raw !== accountTz.value
})

/**
 * 把挑的那一个写进账号，并**当场把日界重算一次**（判据 3 的后果半边）。
 *
 * `reload()` 不是顺手刷列表：`views.ts` 的 `dayBounds` 吃的是 `stores/data.ts` 的 `state.tz`，
 * 而 `state.tz` 只在 `reload()` / `bootstrap()` 里从 `userTimezone()` 取。少了这一句，
 * 这一格就变成"改了设置里的字，「今天」那一屏还是原来那一套" —— 用户会以为设置没生效，
 * 或者更糟：以为自己的任务凭空少了/多了几条。
 */
async function saveTimezone(): Promise<void> {
  if (!canSaveTz.value) return
  tzBusy.value = true
  tzError.value = null
  tzSaved.value = null
  try {
    const applied = await setAccountTimezone(pickedTz.value.trim())
    await reload()
    tzSaved.value = `「今天」与「逾期」已按 ${applied} 重算`
  } catch (e: unknown) {
    // 服务器说了什么就显示什么（H5）：非法时区的判据在 core 那道形状门那一侧，不在这里猜。
    tzError.value = `时区没改成功，「今天」还是按 ${accountTz.value} 算（${messageOf(e)}）`
  } finally {
    tzBusy.value = false
  }
}
</script>

<template>
  <section class="view stack settings">
    <h1>设置</h1>

    <div class="card stack">
      <h2>账号</h2>
      <p class="row"><span class="k">用户名</span><span data-test="account-username">{{ session.user?.username }}</span></p>
      <p class="row"><span class="k">角色</span><span data-test="account-role">{{ roleText }}</span></p>
      <p class="row"><span class="k">时区</span><span data-test="account-tz">{{ session.user?.timezone }}</span></p>

      <!-- 设备那一眼读到了不被认可是时区名的东西（那台 Android 14 的 WebView 实测给 `+00:00`）。
           这一句是 R-P3-Z 裁决 3 的"人话"半边：它点名读数、说清后果（今天按账号里那一个算）、
           并把下面那一格指成出口。**不许**改成"已自动修正"之类 —— 账号时区一个字节都没被改动。 -->
      <p v-if="deviceTzRejected" class="muted note" role="status" data-test="tz-device-rejected">
        这台设备报告的时区读数「{{ deviceTimezone.reading }}」不被认可是时区名，「今天」与「逾期」
        按账号里那一个算（{{ accountTz }}）。要换就在下面那一格里自己挑一个。
      </p>
      <p class="row tz-edit">
        <span class="k">改成</span>
        <select v-if="tzOptions" v-model="pickedTz" data-test="tz-select">
          <option v-for="t in tzOptions" :key="t" :value="t">{{ t }}</option>
        </select>
        <input v-else v-model="pickedTz" type="text" data-test="tz-input" placeholder="Asia/Shanghai" autocomplete="off" />
        <button type="button" data-action="save-timezone" :disabled="!canSaveTz" @click="saveTimezone">
          {{ tzBusy ? '正在保存…' : '保存时区' }}
        </button>
      </p>
      <p v-if="tzError" class="failed note" role="alert" data-test="tz-error">{{ tzError }}</p>
      <p v-else-if="tzSaved" class="muted note" data-test="tz-saved">{{ tzSaved }}</p>
      <p v-else class="muted note" data-test="tz-hint">
        这一格决定「今天」与「逾期」那两条日界线；挑完「今天」那一屏立刻跟着重算。
      </p>

      <p v-if="usageState === 'loading'" class="row"><span class="k">用量</span><span class="muted">正在载入用量…</span></p>
      <template v-else-if="usageState === 'ready'">
        <p class="row"><span class="k">任务</span><span data-test="usage-tasks">{{ usageText('tasks', '条任务') }}</span></p>
        <p class="row"><span class="k">清单</span><span data-test="usage-lists">{{ usageText('lists', '个清单') }}</span></p>
        <p class="row"><span class="k">标签</span><span data-test="usage-tags">{{ usageText('tags', '个标签') }}</span></p>
      </template>
      <p v-else class="row failed" role="alert" data-test="usage-error">
        <span class="k">用量</span>
        <span>用量载入失败，点击重试 <button type="button" data-action="retry-usage" @click="loadUsage">重试</button></span>
      </p>
    </div>

    <SmtpSettings />

    <div class="card stack">
      <h2>同步</h2>
      <p class="row"><span class="k">状态</span><span data-test="pending-count">{{ sync.pending }} 条待同步</span></p>
      <p class="row"><span class="k">上次同步</span><span data-test="last-sync">{{ lastSyncText }}</span></p>
      <button type="button" data-action="sync-now" @click="syncNow">立即同步</button>
      <p v-if="tombstones > 0" class="muted note" data-test="local-tombstones">
        清空回收站后本机仍保留 {{ tombstones }} 行墓碑（不参与同步）
      </p>
      <h3>同步日志</h3>
      <SyncLog :limit="LOG_LIMIT" />
    </div>

    <div class="card stack">
      <h2>浏览器通知</h2>
      <p class="row"><span class="k">状态</span><span data-test="push-state">{{ pushStateText }}</span></p>
      <button
        v-if="pushCanToggle && !pushSubscribed" type="button" data-action="push-enable"
        :disabled="pushBusy" @click="togglePush('enable')"
      >
        {{ pushBusy ? '正在开启…' : '开启浏览器通知' }}
      </button>
      <button
        v-else-if="pushCanToggle && pushSubscribed" type="button" data-action="push-disable"
        :disabled="pushBusy" @click="togglePush('disable')"
      >
        {{ pushBusy ? '正在关闭…' : '关闭浏览器通知' }}
      </button>
      <p v-if="pushReasonText" class="muted note" data-test="push-reason">{{ pushReasonText }}</p>
      <p v-if="pushMessage" class="failed note" role="alert" data-test="push-message">{{ pushMessage }}</p>
      <!-- 下面两句是 spec §7.1 下界的原文，不是装饰：删掉任何一句，这一格就变成一句谎。 -->
      <p class="muted note" data-test="push-honesty">
        手机上的提醒由本机闹钟负责，其它设备上新增的提醒会在下次打开应用时排好。
      </p>
      <p class="muted note" data-test="push-alarm-note">关掉也不影响手机端闹钟提醒。</p>
    </div>

    <div class="card stack">
      <h2>安装本站</h2>
      <!-- 三态在这一格里落地：`canInstall` 为假时按钮整颗不渲染（事件从没到达过就没有入口），
           为真时点一下走的就是浏览器那一次 `prompt()`，答回来的两句中文由 `installMessage` 给。 -->
      <button
        v-if="canInstall" type="button" data-action="install-prompt" :disabled="installBusy" @click="installNow"
      >
        {{ installBusy ? '正在发起安装…' : '安装到桌面' }}
      </button>
      <p v-if="installMessage" class="muted note" data-test="install-message">{{ installMessage }}</p>
      <p class="muted note" data-test="install-hint">没有看到安装入口时，用浏览器菜单里的「安装 / 添加到主屏幕」也能装。</p>
    </div>

    <div class="card stack">
      <h2>导出我的数据</h2>
      <p class="muted note">导出的是<b>这台设备的本地库</b>（含还没推上去的改动）；服务器才是唯一真相源。</p>
      <button type="button" data-action="export-json" :disabled="exportBusy" @click="doExport('json')">JSON（给机器与备份）</button>
      <button type="button" data-action="export-md" :disabled="exportBusy" @click="doExport('markdown')">Markdown（给人读）</button>
      <button type="button" data-action="export-csv" :disabled="exportBusy" @click="doExport('csv')">CSV（表格软件）</button>
      <p v-if="exportNote" class="muted note" data-test="export-note">{{ exportNote }}</p>
      <p v-if="exportError" class="failed note" role="alert" data-test="export-error">{{ exportError }}</p>
    </div>

    <div class="card stack">
      <h2>导入我的数据</h2>
      <p class="muted note">
        只认<b>「JSON」那一份产物</b>。Markdown 与 CSV 是给人读的，字段边界不再可逆（标题里一个逗号就能改掉列的含义），
        拿它们当数据源等于让你猜自己的数据长什么样。
      </p>
      <label class="stack">选择导出的那份 JSON
        <input type="file" accept="application/json,.json" data-field="import-file" :disabled="importBusy" @change="onImportFile" />
      </label>
      <p v-if="importError" class="failed note" role="alert" data-test="import-error">{{ importError }}</p>

      <!-- 预告：确认之前一行都没写。少这一格，导入就是一次用户看不见后果的批量写。 -->
      <div v-if="importPlan" class="stack" data-test="import-preview">
        <p class="note">
          这份文件要写 <b>{{ importPlan.puts.length }}</b> 行：新增 {{ importPlan.counts.fresh }} 行、覆盖 {{ importPlan.counts.overwrite }} 行；
          跳过 {{ importPlan.counts.keptLocal + importPlan.counts.tombstoneSkipped + importPlan.counts.localTombstoneSkipped }} 行。
        </p>
        <p v-if="importPlan.counts.keptLocal" class="muted note">
          其中 {{ importPlan.counts.keptLocal }} 行本机这一份不比文件旧 —— 导入不会把本机更新的数据洗成旧的一份。
        </p>
        <p v-if="importPlan.counts.tombstoneSkipped + importPlan.counts.localTombstoneSkipped" class="muted note">
          {{ importPlan.counts.tombstoneSkipped + importPlan.counts.localTombstoneSkipped }} 行带删除标记，没有导入：
          删除这件事由回收站说了算，导入不替你做，也不把已删的行复活回来。
        </p>
        <p v-if="importPlan.counts.reassigned" class="muted note">
          {{ importPlan.counts.reassigned }} 行原本挂在别的账号下，落库时改挂到你当前的账号「{{ who }}」。
        </p>
        <p v-if="importPlan.counts.sameNameTags" class="muted note">
          {{ importPlan.counts.sameNameTags }} 个标签与本机某个标签同名但 id 不同 —— <b>按 id 导入了，没有合并</b>
          （按名字合并要先定义"哪个颜色算真的"，那是另一个问题）。
        </p>
        <p class="muted note">
          导入之后本机有 {{ importPlan.after.tasks }} 条活任务。这一格不检查账号上限：真超了会被同步挡下，那句中文由服务器给。
        </p>
        <button type="button" data-action="confirm-import" :disabled="importBusy" @click="confirmImport">确认导入</button>
        <button type="button" data-action="cancel-import" :disabled="importBusy" @click="cancelImport">取消</button>
      </div>
      <p v-if="importNote" class="muted note" data-test="import-note">{{ importNote }}</p>
    </div>

    <div v-if="calendarUi" class="card stack" data-test="calendar-card">
      <h2>系统日历（Nextcloud）</h2>
      <p class="muted note">
        日程通过<strong>系统日历</strong>与 Nextcloud 同步：先在 DAVx⁵ 里登录你的 Nextcloud 账号、
        勾上要同步的日历，Tupor 就能读到它们。提醒由系统日历在到点时弹出，<strong>不依赖 Tupor 在后台运行</strong>。
      </p>
      <p v-if="!calendarPermission" class="muted note">
        还没有日历权限。Tupor 只会读写你在系统日历里选中的那几个日历，不碰别的。
      </p>
      <div class="row">
        <button v-if="!calendarPermission" type="button" data-action="calendar-permission" :disabled="calendarBusy" @click="askCalendar">
          {{ calendarBusy ? '正在请求…' : '允许访问系统日历' }}
        </button>
        <button v-else type="button" data-action="calendar-sync" :disabled="calendarBusy" @click="syncCalendar">
          {{ calendarBusy ? '正在同步…' : '立即从系统日历同步' }}
        </button>
      </div>
      <p v-if="calendarNote" class="muted note" data-test="calendar-note">{{ calendarNote }}</p>
      <p v-if="calendarError" class="failed note" role="alert" data-test="calendar-error">{{ calendarError }}</p>
    </div>

    <div class="card stack">
      <h2>快捷键</h2>
      <!-- 与键位表浮层同一个来源（`lib/shortcuts.ts` 的 SHORTCUTS）：两处各写一份迟早写出两种说法。
           触屏用户没有键盘，这一格是他们唯一的"知道有这些键"的入口，所以留在设置页而不是只在浮层里。 -->
      <dl class="keys">
        <template v-for="row in SHORTCUTS" :key="row.keys">
          <dt>{{ row.keys }}</dt>
          <dd>{{ row.what }}</dd>
        </template>
      </dl>
    </div>

    <div class="card stack danger-zone">
      <h2>危险操作</h2>
      <button type="button" data-action="logout" @click="logout">退出登录</button>
      <p class="muted note">退出会清空本机数据，服务器上的任务不受影响。</p>
      <label class="stack">输入「注销」以确认删除账号
        <input v-model="confirmText" data-field="confirm" type="text" autocomplete="off" />
      </label>
      <button
        type="button" class="danger" data-action="delete-account"
        :disabled="!canDelete || busy" @click="deleteAccount"
      >
        {{ busy ? '正在删除…' : '永久删除我的账号与全部数据' }}
      </button>
      <p v-if="deleteError" class="failed note" role="alert" data-test="delete-error">{{ deleteError }}</p>
      <p class="muted note">删除后任务连同回收站一并物理清除，无法恢复。</p>
    </div>
  </section>
</template>

<style scoped>
.view { max-width: 640px; }
h2 { margin: 0; font-size: 15px; font-weight: 600; }
h3 { margin: var(--sp-2) 0 0; font-size: 13px; color: var(--muted); }
.card { border: 1px solid var(--line); border-radius: var(--radius); padding: var(--sp-3); display: grid; gap: var(--sp-2); }
.row { justify-content: space-between; }
.k { color: var(--muted); }
.note { margin: 0; font-size: 12px; }
.keys { display: grid; grid-template-columns: auto 1fr; gap: 4px var(--sp-2); margin: 0; }
.keys dt { font-size: 12px; color: var(--accent); white-space: nowrap; }
.keys dd { margin: 0; font-size: 13px; }
.failed { color: var(--danger); }
button { padding: 6px var(--sp-3); border: 1px solid var(--line); background: var(--bg); border-radius: var(--radius); cursor: pointer; justify-self: start; }
button.danger { border-color: var(--danger); color: var(--danger); }
button:disabled { opacity: .5; cursor: not-allowed; }
input { padding: 6px var(--sp-2); border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); }
label { font-size: 13px; color: var(--muted); }
/* 批3 补格二（R-P3-V-4 的同一口径，前一刀刻意留给这一格的那一类）：设置页这一屏的控件按类吃 `--touch-min`，
   而且**只在粗指针档之内** —— 桌面档一条都不许生效（`e2e/mobile.spec.ts` 的「桌面档里设置页那条 --touch-min
   一条都不生效」钉着这一句；把 `@media (pointer: coarse)` 摘掉，红的就是那一格）。
   两类各自有牙：`.settings button`（本屏那些按钮）与 `.settings input`（导入那枚 `type=file` 与注销确认那枚
   `type=text`）—— 每一类里都真有一枚是靠这枚变量才到 ≥44 的，由同文件的阳性对照钉着，实测读数也在那儿印。 */
@media (pointer: coarse) {
  .settings button { min-height: var(--touch-min); min-width: var(--touch-min); }
  .settings input { min-height: var(--touch-min); }
  /* R-P3-Z 新加的那一枚下拉：同一档、同一条规则，不给它留一格 21px 的触摸目标。
     注意 e2e 那三类探针（button / input[type=text] / input[type=file]）**量不到 select** —— 它是这一刀
     交回时点名"未经设备实跑"的一格，补格时把它并进 SETTINGS_TOUCH_SET。 */
  .settings select { min-height: var(--touch-min); }
}
</style>
