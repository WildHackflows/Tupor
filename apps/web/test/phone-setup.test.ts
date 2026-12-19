import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory } from 'vue-router'
import AppSidebar from '../src/components/AppSidebar.vue'
import PhoneSetupView from '../src/views/PhoneSetupView.vue'
import { createAppRouter, routes } from '../src/router.js'
import {
  LOCAL_NOTIFICATIONS_PLUGIN, PERMISSION_TEXT, attachLocalNotifications, useNativeLocalNotifications,
} from '../src/lib/alarms.js'
import { addList, addReminder, addTask, reminderInput, state } from '../src/stores/data.js'
import { session } from '../src/stores/session.js'
import { clockNow, loginAndBootstrap, mePayload, must } from './helpers/identity.js'

/**
 * Task 25a —— `/phone-setup` 那三条卡片（通知权限 / 精确闹钟 / 电池优化）。
 *
 * 三条口径各自点名一件事，都不越到系统里去：
 * ① **`check` 与 `request` 分开两态**：装载只读一次状态，问权限是用户那一下点击。
 *    混在一起的现场是"每次进这一屏都顶一次系统弹窗"。
 * ② **精确闹钟为假时给"去系统设置"的深链**（读的是插件的 `checkExactNotificationSetting()`、
 *    跳的是 `changeExactNotificationSetting()`；计划正文那枚 `canScheduleExactAlarms()` 是
 *    Android 原生 API 的名字，插件面上没有它 —— 见 R-P3-X-1 缺陷 D）。
 * ③ **电池优化那格只断"按钮与文案在"**，不断"系统里真改了"：本机没有设备，而那一格连插件都没有对应方法。
 *
 * 另加一条钉**写法**的：这一格要注册在 `router.ts` 那条 catch-all 之前。
 * 但它不是行为判据 —— vue-router 4 的 matcher 按路径打分插入（静态段 40 分 vs 通配参数段 20−50 分），
 * 顺序不决定命中：把这一条挪到兜底之后，下面那条真导航**照样绿**（Task 25a 的 M9 变异实测）。
 * 行为判据只有"真导航一次并落在这一屏"那一条，顺序这条防的是写法漂走。
 */

const globalScope = (): Record<string, unknown> => globalThis as unknown as Record<string, unknown>

interface StubPack {
  plugin: Record<string, unknown>
  calls: string[]
  /** 桩总共被 `schedule` 交出去多少条（排程那一格的读数，不数调用次数而数条数）。 */
  scheduledCount: number
}

/** 显式桩：只有 `definitions.d.ts` 里真实存在的那七枚（引用不存在的名字会当场抛，见 `alarms.test.ts`）。 */
const makeStub = (opts: { display?: string; exactAlarm?: string } = {}): StubPack => {
  const calls: string[] = []
  const pack: StubPack = { plugin: {}, calls, scheduledCount: 0 }
  const plugin: Record<string, unknown> = {
    schedule: async (o: { notifications: Array<{ id: number }> }): Promise<{ notifications: Array<{ id: number }> }> => {
      calls.push('schedule')
      pack.scheduledCount += o.notifications.length
      return { notifications: o.notifications.map((n) => ({ id: n.id })) }
    },
    getPending: async (): Promise<{ notifications: Array<{ id: number }> }> => {
      calls.push('getPending')
      return { notifications: [] }
    },
    cancel: async (): Promise<void> => { calls.push('cancel') },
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
  pack.plugin = plugin
  return pack
}

let stub: StubPack = makeStub()

const installNative = (plugin: Record<string, unknown>): void => {
  globalScope()['Capacitor'] = { Plugins: { [LOCAL_NOTIFICATIONS_PLUGIN]: plugin } }
  expect(useNativeLocalNotifications(), '原生支路没把那座桥装上').toBe(true)
}
const uninstallNative = (): void => {
  delete globalScope()['Capacitor']
}

const authedAs = (userId: string): void => {
  session.user = mePayload(userId).user
  session.state = 'authed'
}

const mountView = async (): Promise<ReturnType<typeof mount>> => {
  const router = createAppRouter(createMemoryHistory())
  await router.push('/phone-setup')
  const w = mount(PhoneSetupView, { global: { plugins: [router] } })
  await flushPromises()
  return w
}

const textOf = (w: ReturnType<typeof mount>, test: string): string => w.find(`[data-test=${test}]`).text()

/**
 * 一次 `flushPromises` 不够的那两处（懒路由块 + 真 IndexedDB 垫片的宏任务）都靠它落定 ——
 * 形状抄 `shell.test.ts` 的 `settle()`，本仓为这件事写过一次注释，不是新发明。
 */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

beforeEach(() => {
  authedAs('u1')
  stub = makeStub()
  state.reminders = []
  state.tasks = []
})

afterEach(() => {
  attachLocalNotifications(null)
  uninstallNative()
  session.user = null
  session.state = 'unknown'
})

describe('路由位：注册在 catch-all 之前（判据是"跳过去落在这一屏"，不是"没报错"）', () => {
  it('路由表里 /phone-setup 那一格排在 /:any(.*) 之前', () => {
    const at = routes.findIndex((r) => r.path === '/phone-setup')
    const catchAll = routes.findIndex((r) => r.path === '/:any(.*)')
    expect(at, '这一屏没进路由表：跳过去会被兜底 redirect 带回今日').toBeGreaterThanOrEqual(0)
    expect(catchAll, '兜底那条不见了（本仓既有的形状，不该被删）').toBeGreaterThanOrEqual(0)
    // 钉的是**写法一致**（M9 实测：顺序换了界面照样进得来），行为由下面那条真导航守着。
    expect(at, '注册漂到 catch-all 之后了 —— 命中不受它影响（matcher 按分数插入），但这一格与本仓其余路由的写法要保持一致').toBeLessThan(catchAll)
  })

  it('真导航一次：落在 /phone-setup 并渲染出三条卡片', async () => {
    const router = createAppRouter(createMemoryHistory())
    await router.push('/phone-setup')
    expect(router.currentRoute.value.path, '导航被兜底 redirect 吃掉了').toBe('/phone-setup')
    const w = mount(PhoneSetupView, { global: { plugins: [router] } })
    await flushPromises()
    // 浏览器里不再显示那三格权限，只给安装入口（用户现场要求）。
    expect(w.find('[data-test=desktop-install]').exists()).toBe(true)
    for (const card of ['notify-card', 'exact-card', 'battery-card']) {
      expect(w.find(`[data-test=${card}]`).exists(), `电脑端不该出现 ${card}`).toBe(false)
    }
  })

  it('侧栏那颗入口真的把人带进 /phone-setup（入口不是只有路由表知道）', async () => {
    const router = createAppRouter(createMemoryHistory())
    await router.push('/today')
    const w = mount(AppSidebar, { global: { plugins: [router] } })
    const entry = w.findAll('button').find((b) => b.text().includes('手机通知'))
    expect(entry, '侧栏没有那颗入口').toBeTruthy()
    await must(entry, '侧栏入口').trigger('click')
    await settle()
    expect(router.currentRoute.value.path).toBe('/phone-setup')
  })
})

describe('通知权限那一格：check 与 request 分开两态', () => {
  it('装载只读一次状态，不把系统弹窗顶出来', async () => {
    installNative(stub.plugin)
    await mountView()
    expect(stub.calls).toContain('checkPermissions')
    expect(stub.calls, `进一屏就敲了 requestPermissions = 每次进来顶一次系统弹窗`).not.toContain('requestPermissions')
    expect(stub.calls, '进一屏就替用户改了排程').not.toContain('schedule')
  })

  it('未允许时那一格标出来（不静默通过），点「问一次权限」才 request，回来读到已允许', async () => {
    installNative(stub.plugin)
    const w = await mountView()
    expect(textOf(w, 'notify-status'), '权限没到手却读成好消息').toContain('还没允许')
    expect(w.find('[data-test=notify-request]').exists(), '未允许时没有那一下点击可点').toBe(true)

    await w.get('[data-test=notify-request]').trigger('click')
    await flushPromises()
    expect(stub.calls).toContain('requestPermissions')
    expect(textOf(w, 'notify-status'), '点了之后那一格没跟着变').toContain('已允许')
    expect(w.find('[data-test=notify-request]').exists(), '已经到手了还留着"问一次权限"那颗死按钮').toBe(false)
  })

  it('已经允许时那一格标绿，屏幕上没有多余的"问一次权限"', async () => {
    stub = makeStub({ display: 'granted' })
    installNative(stub.plugin)
    const w = await mountView()
    expect(textOf(w, 'notify-status')).toBe(PERMISSION_TEXT.granted)
    expect(w.find('[data-test=notify-request]').exists()).toBe(false)
    expect(w.find('[data-test=notify-check]').exists(), '读一次状态的入口没了').toBe(true)
  })

  it('点「重新读一次」只再 check 一次，绝不 request', async () => {
    installNative(stub.plugin)
    const w = await mountView()
    stub.calls.length = 0
    await w.get('[data-test=notify-check]').trigger('click')
    await flushPromises()
    expect(stub.calls, `重新读一次敲成了 ${stub.calls.join(',')}：那一句 check 不该顺手把 request 也带上`).toEqual(['checkPermissions'])
  })
})

describe('精确闹钟那一格：为假时给「去系统设置」的深链', () => {
  it('读到未允许时那一格标红并摆出「去系统设置」的按钮', async () => {
    stub = makeStub({ exactAlarm: 'denied' })
    installNative(stub.plugin)
    const w = await mountView()
    expect(textOf(w, 'exact-status'), '精确闹钟没到手却读成好消息').toContain('还没允许')
    expect(w.find('[data-test=exact-settings]').exists(), '为假时没给去系统设置的那条深链').toBe(true)
    expect(w.find('[data-test=exact-settings]').text()).toContain('系统设置')
  })

  it('点那枚按钮走的是 changeExactNotificationSetting()，一次点击一发', async () => {
    stub = makeStub({ exactAlarm: 'denied' })
    installNative(stub.plugin)
    const w = await mountView()
    await w.get('[data-test=exact-settings]').trigger('click')
    await flushPromises()
    expect(stub.calls.filter((c) => c === 'changeExactNotificationSetting'), '那一枚按钮没接进插件').toHaveLength(1)
    expect(textOf(w, 'exact-status'), '插件说已允许而界面上还停在坏消息').toContain('已允许')
  })

  it('已允许时不给那枚深链（屏幕上不留一颗点了没用的按钮）', async () => {
    installNative(stub.plugin)
    const w = await mountView()
    expect(textOf(w, 'exact-status')).toContain('已允许')
    expect(w.find('[data-test=exact-settings]').exists()).toBe(false)
    expect(w.find('[data-test=exact-check]').exists(), '读一次精确闹钟状态的入口没了').toBe(true)
  })
})

describe('电池优化那一格：只断按钮与文案在，不断「系统里真改了」', () => {
  it('按钮与文案都在，点开给出这台的机型指引', async () => {
    installNative(stub.plugin)
    const w = await mountView()
    expect(w.find('[data-test=battery-guide]').exists()).toBe(true)
    expect(w.find('[data-test=battery-text]').exists(), '这一格的判据是"文案在"，缺席就没得断').toBe(true)
    const before = textOf(w, 'battery-text')
    expect(before.length, '文案是空的').toBeGreaterThan(0)

    await w.get('[data-test=battery-guide]').trigger('click')
    await flushPromises()
    expect(textOf(w, 'battery-text'), '点了之后文案一个字都没变（那一枚按钮没接任何事）').not.toBe(before)
    expect(textOf(w, 'battery-text')).toContain('设置')
  })

  it('那一格一声都不敲插件，也不许承诺系统里改成了', async () => {
    installNative(stub.plugin)
    const w = await mountView()
    stub.calls.length = 0
    await w.get('[data-test=battery-guide]').trigger('click')
    await flushPromises()
    expect(stub.calls, `电池优化那格敲了插件：${stub.calls.join(',')}`).toEqual([])
    // 系统里发生的事本机不可控：这一格不许出现"已经帮你办成了"那类读数。
    expect(w.find('[data-test=battery-card]').text(), '电池优化那格把没验过的事说成了已办成')
      .not.toMatch(/已关闭|已允许|已加白|设置成功/)
  })
})

describe('非原生（浏览器）那一半：一次调用都不发生', () => {
  it('浏览器里不显示权限卡，只给安装入口；插件一个都不敲', async () => {
    attachLocalNotifications(null)
    const w = await mountView()
    expect(stub.calls, `浏览器里敲了插件：${stub.calls.join(',')}`).toEqual([])
    expect(w.find('[data-test=desktop-install]').exists()).toBe(true)
    expect(w.text()).toContain('只在 Android 安装版里生效')
    for (const card of ['notify-card', 'exact-card', 'battery-card', 'unifiedpush-card']) {
      expect(w.find(`[data-test=${card}]`).exists(), `电脑端不该出现 ${card}`).toBe(false)
    }
    for (const inert of ['notify-check', 'notify-request', 'exact-check', 'exact-settings']) {
      expect(w.find(`[data-test=${inert}]`).exists(), `非原生却还挂着 ${inert} 那一枚` ).toBe(false)
    }

    // 同一格的对子：原生时上面那些读数是真敲了插件拿回来的。
    installNative(makeStub().plugin)
    const native = await mountView()
    expect(native.find('[data-test=not-native]').exists(), '原生里还挂着"这一屏是给装机版用的"那句').toBe(false)
  })
})

describe('那一屏上的排程入口（接线不是只有单测知道）', () => {
  it('「按这台设备重排一次」那一枚真的敲了 schedule 并给出条数读数', async () => {
    await loginAndBootstrap('u1')
    const list = (await addList('清单')).id
    const task = await addTask({ title: '装机版要响的那条', list_id: list, due_at: clockNow() + 86_400_000 })
    await addReminder(task.id, { kind: 'at', remind_at: clockNow() + 3_600_000 })
    installNative(stub.plugin)

    const w = await mountView()
    expect(w.find('[data-test=reschedule]').exists(), '这一屏没有把排程接出去的入口').toBe(true)
    stub.calls.length = 0
    await w.get('[data-test=reschedule]').trigger('click')
    await settle()

    expect(stub.calls, '那枚按钮没真的去敲插件').toContain('schedule')
    expect(stub.scheduledCount, '排出去的条数不是 1（输入里只有一条将来的提醒）').toBe(1)
    expect(textOf(w, 'reschedule-result'), '点完连一句读数都没有 = 用户不知道那一下算不算').toContain('排了 1 条')
    expect(reminderInput().reminders.length).toBe(1)
  })
})
