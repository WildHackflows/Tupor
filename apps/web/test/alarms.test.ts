import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { META_KEYS, notificationId, upcomingReminders, type MetaRow } from '@tupor/core'
import { ensureAdapter } from '../src/lib/db.js'
import {
  addList, addReminder, addTask, patchReminder, reminderInput, removeReminder, state,
} from '../src/stores/data.js'
import {
  LOCAL_NOTIFICATIONS_PLUGIN, PLUGIN_METHODS, attachLocalNotifications, askNotificationPermission,
  openExactAlarmSettings, pendingAlarmCount, readExactAlarmPermission, readNotificationPermission,
  syncScheduledAlarms, useNativeLocalNotifications,
} from '../src/lib/alarms.js'
import { clockNow, loginAndBootstrap, must } from './helpers/identity.js'

/**
 * Task 25a —— 端上闹钟的排程接线（`apps/web/src/lib/alarms.ts`）。裁决 R-P3-X-1 的四条缺陷都在这一文件里钉着：
 *
 * ① **缺陷 A：时刻不许自己算。** 每一格断的时刻都是**现取** `upcomingReminders(同一份输入)` 的结果，
 *    没有一个写死的毫秒数 —— 于是"改成 `due_at - 5min` 现算"那一发变异必红。
 *    受害者是排程真相的份数：端上、Web、服务端各算一遍"提前多少算迟到"，而只有服务端那一支带 dispatcher 的窗口。
 * ② **缺陷 B：`scheduled_reminders` 是闭合名单之外新加的一格 meta 键，没有护栏兜着**
 *    （`validate-env-surface` 的"每个字段都得有人读"只管 `ServerConfig`）。所以判据自带：
 *    新键有**生产读者**（`alarms.ts` 真读它 —— 冷启动第二次不重复排同一批就是它的观测面）、
 *    **剪集**（去掉剪那一步，消失的 id 永远留在表里，取消那一半就红）。
 * ③ **缺陷 D：插件面是显式桩**。桩只实现 `definitions.d.ts` 里真实存在的那七枚方法；
 *    引用不存在的名字时 `alarms.ts` 必须当场抛中文，而不是 `undefined is not a function`、也不是静默什么也不做。
 * ④ **两条既有形状**：门控走 `isNativePlatform()`（与 Task 16 的"apk 一概不订阅"同形状），
 *    非原生那一格断的是**一次调用都不发生**，而不只是"没报错"。
 *
 * 时钟夹具沿用 `helpers/identity.ts` 那把 2030 基准的指针钟，库是真的 IndexedDB 垫片库：
 * 每条用例都从 `loginAndBootstrap('u1')` 的空库起步（R33-11），于是 meta 里那一格只可能是本用例自己写进去的。
 */

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = path.resolve(WEB_ROOT, '..', '..')
const read = (rel: string): string => readFileSync(path.join(WEB_ROOT, rel), 'utf8')
/** 注释里写着"插件没有 `pending()` 这一枚"是给人看的说明，不是调用点：先剥注释再扫（与 `shell.test.ts` 同一手）。 */
const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
const HOUR = 3_600_000
const DAY = 86_400_000

/** 桩收到的一发 `schedule` 的观测形状（只留本文件要断的那几列）。 */
interface Scheduled { id: number; at: number; title: string; body: string }

interface StubPack {
  plugin: Record<string, unknown>
  calls: string[]
  scheduled: Scheduled[]
  cancelled: number[]
}

/**
 * **显式桩**：只有 `@capacitor/local-notifications` 真实存在的那七枚方法
 * （`schedule` / `getPending` / `cancel` / `checkPermissions` / `requestPermissions` /
 * `checkExactNotificationSetting` / `changeExactNotificationSetting`）。
 * 少一枚就是"这台设备上那座桥不长这样"，用例必须读得出场，不许静默通过。
 */
const makeStub = (opts: { display?: string; exactAlarm?: string; pending?: number[] } = {}): StubPack => {
  const calls: string[] = []
  const scheduled: Scheduled[] = []
  const cancelled: number[] = []
  const plugin: Record<string, unknown> = {
    schedule: async (o: {
      notifications: Array<{ id: number; title: string; body: string; schedule?: { at?: Date } }>
    }): Promise<{ notifications: Array<{ id: number }> }> => {
      calls.push('schedule')
      for (const n of o.notifications) {
        const at = must(n.schedule?.at, `桩收到的第 ${String(n.id)} 条没有 schedule.at（时刻没送出去）`)
        scheduled.push({ id: n.id, at: at.getTime(), title: n.title, body: n.body })
      }
      return { notifications: o.notifications.map((n) => ({ id: n.id })) }
    },
    getPending: async (): Promise<{ notifications: Array<{ id: number }> }> => {
      calls.push('getPending')
      return { notifications: (opts.pending ?? []).map((id) => ({ id })) }
    },
    cancel: async (o: { notifications: Array<{ id: number }> }): Promise<void> => {
      calls.push('cancel')
      for (const n of o.notifications) cancelled.push(n.id)
    },
    checkPermissions: async (): Promise<{ display: string }> => {
      calls.push('checkPermissions')
      return { display: opts.display ?? 'prompt' }
    },
    requestPermissions: async (): Promise<{ display: string }> => {
      calls.push('requestPermissions')
      return { display: 'granted' }
    },
    checkExactNotificationSetting: async (): Promise<{ exact_alarm: string }> => {
      calls.push('checkExactNotificationSetting')
      return { exact_alarm: opts.exactAlarm ?? 'granted' }
    },
    changeExactNotificationSetting: async (): Promise<{ exact_alarm: string }> => {
      calls.push('changeExactNotificationSetting')
      return { exact_alarm: 'granted' }
    },
  }
  return { plugin, calls, scheduled, cancelled }
}

const globalScope = (): Record<string, unknown> => globalThis as unknown as Record<string, unknown>

/** apk 的 WebView 里那枚 `window.Capacitor.Plugins`（R-P3-T 第 12 格实测存在），单测里自己造。 */
const installCapacitor = (plugin: Record<string, unknown> | null): void => {
  globalScope()['Capacitor'] = plugin === null ? {} : { Plugins: { [LOCAL_NOTIFICATIONS_PLUGIN]: plugin } }
}
const uninstallCapacitor = (): void => {
  delete globalScope()['Capacitor']
}

let LIST = ''
let stub: StubPack = makeStub()

/** meta 里那一枚的现读（证据一律从库里拿，不从 `alarms.ts` 的内部变量拿）。`null` = 那一格根本没写。 */
const metaIds = async (): Promise<number[] | null> => {
  const a = await ensureAdapter('u1')
  const row = await a.get<MetaRow>('meta', META_KEYS.scheduled_reminders)
  if (row === undefined) return null
  return JSON.parse(row.value) as number[]
}

const taskWithDue = async (title: string): Promise<string> =>
  (await addTask({ title, list_id: LIST, due_at: clockNow() + DAY })).id

beforeEach(async () => {
  await loginAndBootstrap('u1')
  state.tasks = []
  state.lists = []
  state.tags = []
  state.taskTags = []
  state.reminders = []
  LIST = (await addList('清单')).id
  stub = makeStub()
  installCapacitor(stub.plugin)
  expect(useNativeLocalNotifications(), '原生支路没把那座桥装上').toBe(true)
})

afterEach(() => {
  attachLocalNotifications(null)
  uninstallCapacitor()
})

describe('排程接线：只消费 upcomingReminders（R-P3-X-1 缺陷 A）', () => {
  it('排出去的时刻集合 === 同一份输入现取的 upcomingReminders 集合（一个时刻都不自己算）', async () => {
    const taskId = await taskWithDue('交周报')
    await addReminder(taskId, { kind: 'at', remind_at: clockNow() + HOUR })
    await addReminder(taskId, { kind: 'at', remind_at: clockNow() + 2 * HOUR })

    const input = reminderInput()
    // 现取，不写死：这条判据钉的是"两处算出来的必须是同一组毫秒"，不是任何具体数字。
    const due = upcomingReminders(input)
    expect(due.length, '夹具没造出将来的提醒，上面那句就成了空话').toBeGreaterThan(0)

    await syncScheduledAlarms(input)

    expect(stub.scheduled.map((s) => s.at).sort((x, y) => x - y), '排出去的时刻与 core 算出来的那组不是同一组：端上自己算了一遍 remind_at')
      .toEqual(due.map((d) => d.remind_at).sort((x, y) => x - y))
    for (const d of due) {
      const sent = stub.scheduled.find((s) => s.at === d.remind_at)
      expect(must(sent, '这一条没被排出去').title, '通知标题不是 ScheduledReminder.title 那一份').toBe(d.title)
    }
  })

  it('通知 id 只来自 notificationId()（跨端一致，spec §3）', async () => {
    const taskId = await taskWithDue('打卡')
    const at = clockNow() + HOUR
    await addReminder(taskId, { kind: 'at', remind_at: at })
    await syncScheduledAlarms(reminderInput())

    expect(stub.scheduled, '一条都没排出去').toHaveLength(1)
    const sent = must(stub.scheduled[0], '排出去的那一条')
    expect(sent.id, '通知 id 不是 notificationId(task_id, remind_at) 那一份：端上自己编了号').toBe(notificationId(taskId, at))
    // 阳性对照：正文 Step 4 那枚"本地自增"与派生 id 必然不同，否则上面那句是恒真。
    expect(sent.id).not.toBe(1)
  })

  it('窗口之外的一条都不排（判据住在 core 那一份，闹钟这边不许放宽）', async () => {
    const taskId = await taskWithDue('两周之后')
    await addReminder(taskId, { kind: 'at', remind_at: clockNow() + 60 * DAY })
    await syncScheduledAlarms(reminderInput())
    expect(stub.scheduled, '超出 14 天窗口的提醒被排了出去：闹钟这一侧自己放宽了界').toEqual([])
  })
})

describe('差集与那枚 meta 键（R-P3-X-1 缺陷 B）', () => {
  it('冷启动第二次不重复排同一批（scheduled_reminders 的生产读者就是这一格）', async () => {
    const taskId = await taskWithDue('每日站会')
    await addReminder(taskId, { kind: 'at', remind_at: clockNow() + HOUR })

    const first = await syncScheduledAlarms(reminderInput())
    expect(first.scheduled, '第一次什么都没排').toHaveLength(1)
    expect(stub.calls.filter((c) => c === 'schedule'), '第一次该敲一次插件').toHaveLength(1)

    const second = await syncScheduledAlarms(reminderInput())
    expect(second.scheduled, '第二次把同一批又排了一遍：上一次已排的 id 集合没被读到').toEqual([])
    expect(second.cancelled, '什么都没消失，就不该有取消').toEqual([])
    expect(stub.calls.filter((c) => c === 'schedule'), '第二次不许再敲插件').toHaveLength(1)
    expect(stub.calls.filter((c) => c === 'cancel'), '没有消失的 id 就不许敲 cancel').toHaveLength(0)
  })

  it('改了提醒的时刻：新增那枚排上、旧那枚取消，meta 里跟着剪干净', async () => {
    const taskId = await taskWithDue('改期就跟着变')
    const oldAt = clockNow() + HOUR
    const row = await addReminder(taskId, { kind: 'at', remind_at: oldAt })
    await syncScheduledAlarms(reminderInput())
    expect(await metaIds(), '第一次之后表里就该是那一枚').toEqual([notificationId(taskId, oldAt)])

    const nextAt = clockNow() + 3 * HOUR
    await patchReminder(row.id, { remind_at: nextAt })
    const changed = await syncScheduledAlarms(reminderInput())

    expect(changed.scheduled, '新时刻没被排上').toEqual([notificationId(taskId, nextAt)])
    expect(changed.cancelled, '旧时刻那一条没被取消：到点它还会弹一句过期的提醒').toEqual([notificationId(taskId, oldAt)])
    expect(stub.cancelled).toEqual([notificationId(taskId, oldAt)])
    expect(await metaIds(), '剪集那一步没了：旧 id 永远留在表里，下一轮还会再取消一次')
      .toEqual([notificationId(taskId, nextAt)])

    // 第三轮：既不再取消也不把已排过的当新增（表里若写成并集，这一轮就会再敲一次 cancel）。
    const third = await syncScheduledAlarms(reminderInput())
    expect(third.cancelled, '消失的那一枚被取消了第二次').toEqual([])
    expect(third.scheduled, '已经在表里的那枚又被当成新增').toEqual([])
  })

  it('提醒变成墓碑之后那一条被取消（回收站里的任务不该在到点时响）', async () => {
    const taskId = await taskWithDue('删掉就不该响')
    const at = clockNow() + HOUR
    const row = await addReminder(taskId, { kind: 'at', remind_at: at })
    await syncScheduledAlarms(reminderInput())
    await removeReminder(row.id)

    const result = await syncScheduledAlarms(reminderInput())
    expect(result.cancelled, '墓碑提醒没有被取消：到点仍然会弹').toEqual([notificationId(taskId, at)])
    expect(await metaIds(), '取消之后表里还留着它').toEqual([])
  })

  it('scheduled_reminders 进了 META_KEYS 那份闭合名单（键名的唯一来源，不许再拼字面量）', () => {
    expect(Object.values(META_KEYS), '新增一枚必须一起改名单，否则两头各拼一次就漂了').toContain('scheduled_reminders')
  })

  it('排程抛错时不写那枚 meta（不许留下"表里说排过了，设备上什么都没有"）', async () => {
    const taskId = await taskWithDue('半成品不算排好')
    const oldAt = clockNow() + HOUR
    const row = await addReminder(taskId, { kind: 'at', remind_at: oldAt })
    await syncScheduledAlarms(reminderInput())
    expect(await metaIds()).toEqual([notificationId(taskId, oldAt)])

    delete stub.plugin['cancel']
    const other = await taskWithDue('另一条')
    await addReminder(other, { kind: 'at', remind_at: clockNow() + 2 * HOUR })
    await patchReminder(row.id, { remind_at: clockNow() + 4 * HOUR })

    await expect(syncScheduledAlarms(reminderInput())).rejects.toThrow(/方法/)
    expect(await metaIds(), '取消那一步没做成却把表写成新状态：下一轮既不会重试取消，也会把新那条当没排过')
      .toEqual([notificationId(taskId, oldAt)])
  })
})

describe('meta 那一格读不出来时的口径（Task 25b 第 3 件事：25a 只留了注释，这一格没有护栏兜着）', () => {
  /** 直接把那一格写成任意字符串（绕过 `writeScheduledIds` 的去重与排序），用来造"库里躺着坏值"的现场。 */
  const writeRawMeta = async (value: string): Promise<void> => {
    const a = await ensureAdapter('u1')
    await a.put<MetaRow>('meta', { key: META_KEYS.scheduled_reminders, value })
  }

  it('那一串是坏 JSON：不抛、按空集重排、下一轮不再重复排（读不回来不等于排不出去）', async () => {
    const taskId = await taskWithDue('坏表也要重排')
    const at = clockNow() + HOUR
    await addReminder(taskId, { kind: 'at', remind_at: at })
    await syncScheduledAlarms(reminderInput())
    const nid = notificationId(taskId, at)
    expect(await metaIds()).toEqual([nid])

    const errored = vi.spyOn(console, 'error').mockImplementation(() => {})
    await writeRawMeta('[1, 2, ')

    // ① 不抛：坏值是"这一台设备的表读不出来"，不是"闹钟功能坏了"。
    const again = await syncScheduledAlarms(reminderInput())
    expect(again.ran, '坏 JSON 把这一整轮判成了"不在应用内"').toBe(true)
    // ② 按空集重排：previous 认不出来就当没排过 ⇒ 这一批 due 全部当成新增（同一枚 id 在 Android 那边只覆盖自己）。
    expect(again.scheduled, '坏 JSON 之后没有"当作没排过"重排这一批').toEqual([nid])
    // ③ 代价也钉住（25a §5.8 那句话的实现形状）：认不出旧 id 就**不会**去取消它们，
    //    这一格断的是"cancel 一次都没敲"，别让它被读成"取消也兜住了"。
    expect(again.cancelled, '按空集重排却顺手敲了 cancel：那是在猜一个读不出来的集合').toEqual([])
    expect(stub.calls.filter((c) => c === 'cancel'), '坏 JSON 那一轮敲了插件的 cancel').toHaveLength(0)
    // ④ 口径要看得见：一句中文 console.error（静默把坏值当空集 = 下一次出事没人知道从哪来的）。
    expect(errored.mock.calls.some((c) => /scheduled_reminders 读不回来/.test(String(c[0]))), '读不出来那句中文不见了').toBe(true)
    // ⑤ 这一轮把表写回去了 ⇒ 下一轮不再重复排（"重排一次"不变成"每轮都重排"）。
    expect(await metaIds(), '坏 JSON 那一轮之后表里还是坏的（没被本轮的结果覆盖）').toEqual([nid])
    const third = await syncScheduledAlarms(reminderInput())
    expect(third.scheduled, '第二轮还在重复排同一批：说明坏的那一轮根本没把 id 写回去').toEqual([])
    errored.mockRestore()
  })

  it('那一串是合法 JSON 但不是数组（被写成对象 / 字符串 / 数 / null）：同样当空集，不许抛', async () => {
    const taskId = await taskWithDue('形状不对也是空集')
    const at = clockNow() + HOUR
    await addReminder(taskId, { kind: 'at', remind_at: at })
    const nid = notificationId(taskId, at)

    for (const bad of ['{"scheduled":[1]}', '"1,2"', '42', 'null']) {
      await writeRawMeta(bad)
      const result = await syncScheduledAlarms(reminderInput())
      expect(result.scheduled, `值是 ${bad} 时没按空集重排`).toEqual([nid])
      expect(result.cancelled, `值是 ${bad} 时去猜了一个读不出来的集合`).toEqual([])
      expect(await metaIds(), `值是 ${bad} 时没把表写回成本轮的结果`).toEqual([nid])
    }
  })

  it('那一串里混进认不出的成员（浮点 / 字符串 / null）：只留认得出的整数，取消与排程都按这一组算', async () => {
    const taskId = await taskWithDue('一半认得出一半认不出')
    const at = clockNow() + HOUR
    await addReminder(taskId, { kind: 'at', remind_at: at })
    const nid = notificationId(taskId, at)
    const stale = 555_001
    await writeRawMeta(JSON.stringify([nid, stale, 1.5, '7', null]))

    const result = await syncScheduledAlarms(reminderInput())
    expect(result.cancelled, '消失那枚没被取消，或认不出的那几枚被当成 id 去取消了').toEqual([stale])
    expect(stub.cancelled, '敲进插件的取消名单与差集不是同一组').toEqual([stale])
    expect(result.scheduled, '还在表里的那枚被当成新增又排了一遍').toEqual([])
    expect(await metaIds(), '剪集之后表里还留着认不出的那几枚').toEqual([nid])
  })
})

describe('原生门控与插件面（R-P3-X-1 缺陷 D + 两条既有形状）', () => {
  it('非原生（浏览器）一次调用都不发生，meta 一格都不写', async () => {
    const taskId = await taskWithDue('浏览器里不该响')
    await addReminder(taskId, { kind: 'at', remind_at: clockNow() + HOUR })
    uninstallCapacitor()
    attachLocalNotifications(null)

    const result = await syncScheduledAlarms(reminderInput())
    expect(stub.calls, `非原生却敲了插件：${stub.calls.join(',')}`).toEqual([])
    expect(result.ran, '非原生不该谎称排过程序').toBe(false)
    expect(await metaIds(), '浏览器里也把 id 集合写进了库（这台设备的表凭空多一格）').toBeNull()

    // 同一格的对子：原生时确实敲了插件 —— 上面那句不是"永远什么都不做"的恒真。
    installCapacitor(stub.plugin)
    expect(useNativeLocalNotifications()).toBe(true)
    const native = await syncScheduledAlarms(reminderInput())
    expect(native.ran).toBe(true)
    expect(stub.calls).toContain('schedule')
  })

  it('桩里少一枚方法就当场抛中文，而不是 undefined is not a function', async () => {
    const withoutCancel: Record<string, unknown> = { ...stub.plugin }
    delete withoutCancel['cancel']
    attachLocalNotifications(withoutCancel)

    const taskId = await taskWithDue('缺一枚方法')
    const at = clockNow() + HOUR
    await addReminder(taskId, { kind: 'at', remind_at: at })
    await syncScheduledAlarms(reminderInput())
    await removeReminder(must(state.reminders[0], '那一行').id)

    await expect(syncScheduledAlarms(reminderInput())).rejects.toThrow(/LocalNotifications.*cancel/)
  })

  it('alarms.ts 引用的每一枚方法名都在 definitions.d.ts 里真实存在', () => {
    const dts = readFileSync(
      path.join(REPO_ROOT, 'node_modules', '@capacitor', 'local-notifications', 'dist', 'esm', 'definitions.d.ts'),
      'utf8',
    )
    const declared = new Set([...dts.matchAll(/^\s{4}(?:readonly\s)?([A-Za-z][\w$]*)\s*\(/gm)].map((m) => String(m[1])))
    expect(declared.size, 'definitions.d.ts 读不出方法面（插件换版本了？这一格先红在夹具上）').toBeGreaterThan(10)

    const used = [...stripComments(read('src/lib/alarms.ts')).matchAll(/pluginCall\(\s*'([A-Za-z][\w$]*)'/g)].map((m) => String(m[1]))
    expect(used.length, 'alarms.ts 里一处插件调用都没扫到 —— 扫描器空转，这条判据就是假的').toBeGreaterThan(0)
    const ghosts = used.filter((name) => !declared.has(name))
    expect(ghosts, `这几枚方法在这个插件上根本不存在：${ghosts.join(', ')}`).toEqual([])

    // 台账点名的三枚幽灵名：`pending()` 是 T6 实测过的，`areNotificationsEnabled` 与 `canScheduleExactAlarms`
    // 是 Android 原生 API 的名字，不是这个插件的。调用面里一个字都不许出现。
    const bare = stripComments(read('src/lib/alarms.ts'))
    for (const ghost of ['pending(', 'areNotificationsEnabled', 'canScheduleExactAlarms']) {
      expect(bare.includes(ghost), `源码里出现了 ${ghost}`).toBe(false)
    }

    // 显式名单本身也必须全是真名，且缺陷 D 那五枚都在里面。
    for (const name of ['schedule', 'getPending', 'cancel', 'checkPermissions', 'requestPermissions']) {
      expect(PLUGIN_METHODS, `显式名单里少了 ${name}`).toContain(name)
      expect([...declared], `definitions.d.ts 里没有 ${name}`).toContain(name)
    }
  })

  it('pendingAlarmCount() 读的是 getPending()，非原生时归零且不敲插件', async () => {
    stub = makeStub({ pending: [1, 2, 3] })
    attachLocalNotifications(stub.plugin)
    expect(await pendingAlarmCount()).toBe(3)
    expect(stub.calls).toEqual(['getPending'])

    uninstallCapacitor()
    attachLocalNotifications(null)
    expect(await pendingAlarmCount(), '浏览器里读了插件的 pending 集合').toBe(0)
    expect(stub.calls, '非原生仍然敲了 getPending').toEqual(['getPending'])
  })

  it('check 与 request 是分开的两枚方法：读状态不会把权限弹窗顶出来', async () => {
    expect(await readNotificationPermission()).toBe('prompt')
    expect(stub.calls, '读一次状态就把 requestPermissions 也敲了 = 每次进这一屏都顶一次弹窗').toEqual(['checkPermissions'])
    expect(await askNotificationPermission()).toBe('granted')
    expect(stub.calls).toEqual(['checkPermissions', 'requestPermissions'])

    stub.calls.length = 0
    expect(await readExactAlarmPermission()).toBe('granted')
    expect(stub.calls).toEqual(['checkExactNotificationSetting'])
    expect(await openExactAlarmSettings()).toBe('granted')
    expect(stub.calls).toEqual(['checkExactNotificationSetting', 'changeExactNotificationSetting'])
  })

  it('那座桥在原生模式下取不到就抛中文（不静默降级，与 useNativeSecureStore 同一口径）', () => {
    attachLocalNotifications(null)
    globalScope()['Capacitor'] = { Plugins: {} }
    expect(() => { useNativeLocalNotifications() }).toThrow(/LocalNotifications/)
    expect(() => { useNativeLocalNotifications() }).toThrow(/没有拿到/)
  })

  it('非原生时 useNativeLocalNotifications() 回 false，一格插件都不取', () => {
    uninstallCapacitor()
    expect(useNativeLocalNotifications()).toBe(false)
  })
})

describe('那枚键在生产侧有人读（缺陷 B 的判据①，源码级）', () => {
  it('alarms.ts 真的读也真的写 META_KEYS.scheduled_reminders', () => {
    const src = stripComments(read('src/lib/alarms.ts'))
    expect(src, '键名只许来自 META_KEYS（那份闭合名单是唯一来源）').toContain('META_KEYS.scheduled_reminders')
    expect(src, '读那一格的那一句不见了：新键成了只写不读的死人键').toMatch(/get<MetaRow>\(\s*'meta',\s*META_KEYS\.scheduled_reminders/)
    expect(src).toMatch(/put\(\s*'meta',/)
  })
})

/**
 * 缺陷 C 的**源码级那一半**（本刀没有设备，`dumpsys` 那一半是 25b 的事）：
 * 这两枚权限以前只由 `@capacitor/local-notifications` 带进 merged manifest，本应用自己没有声明 ——
 * 于是"装机版能不能弹通知"取决于插件哪天还带着它。写进源清单之后它是本应用的声明。
 *
 * 这一格断的只有"清单里写着这两枚"，**不断**"系统真给了权限"（那要真机，见 25b 的清单）。
 */
describe('装机版清单里的两枚权限来自本应用（缺陷 C，源码级）', () => {
  const xml = readFileSync(path.join(REPO_ROOT, 'apps', 'android', 'android', 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8')

  it('POST_NOTIFICATIONS 与 SCHEDULE_EXACT_ALARM 都写进了源清单', () => {
    for (const permission of ['POST_NOTIFICATIONS', 'SCHEDULE_EXACT_ALARM']) {
      expect(xml, `源清单里没有 android.permission.${permission}：装机版能不能弹通知就只看插件心情`).toContain(
        `<uses-permission android:name="android.permission.${permission}" />`)
    }
    // 阳性对照：不是整份文件为空，也不是只靠那一枚 INTERNET 撑着。
    expect(xml).toContain('android.permission.INTERNET')
    // 权限枚数钉死，逼着"新加一枚"必须回来登记（2026-12-16 加日历那两枚时，这一格正是这样红的）。
    expect([...xml.matchAll(/<uses-permission/g)].length, '权限枚数与这一格钉的五枚不相等（有人新加了一枚却没进用例）').toBe(5)
  })

  it('日历那两枚也在源清单里（2026-12-16，系统日历桥）', () => {
    // 它们与上面两枚同一条纪律：**本应用自己声明**，不依附第三方插件带进 merged manifest。
    // 少了它们 `TuporCalendarPlugin` 每个方法都会中文拒绝，而现场看起来像"日历功能没做"。
    for (const permission of ['READ_CALENDAR', 'WRITE_CALENDAR']) {
      expect(xml, `源清单里没有 android.permission.${permission}：系统日历一条都读不到/写不进`).toContain(
        `<uses-permission android:name="android.permission.${permission}" />`)
    }
    // 不声明 READ_CONTACTS：`CalendarContract` 里确实有参与人表，但本应用一个字段都不读。
    // 判据只看**真正的 `<uses-permission>` 行**，不看全文 —— 清单里那句"不声明 READ_CONTACTS"的
    // 注释本身含这个词，拿全文比会红在注释上（实测踩过）。
    const declared = [...xml.matchAll(/<uses-permission[^>]*android:name="android\.permission\.([A-Z_]+)"/g)]
      .map((m) => m[1])
    expect(declared, '没读参与人却声明通讯录权限，只会让安装时的权限清单多一条用户看不懂的东西')
      .not.toContain('READ_CONTACTS')
  })

  it('USE_EXACT_ALARM 不引，而且那句取舍写在注释里', () => {
    expect(xml, 'USE_EXACT_ALARM 是上架要逐项声明用途的特权权限；本站要的降级路径是"去系统设置"')
      .not.toContain('USE_EXACT_ALARM"')
    expect(xml).toMatch(/USE_EXACT_ALARM[^\n]*不引|不引[^\n]*USE_EXACT_ALARM/)
  })
})
