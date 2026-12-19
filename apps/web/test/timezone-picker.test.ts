import { beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { DOMWrapper, VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, type Router } from 'vue-router'
import { startOfDayInTz } from '@tupor/core'
import AppShell from '../src/components/AppShell.vue'
import { createAppRouter } from '../src/router.js'
import { choicesFrom, hostTimeZones, type TimeZoneChoices } from '../src/lib/timezones.js'
import { addList, addTask, reload, state } from '../src/stores/data.js'
import { deviceTimezone, requireUser, setAccountTimezone, session } from '../src/stores/session.js'
import { jsonResponse, loginAndBootstrap, mePayload, must, stubFetch } from './helpers/identity.js'

/**
 * R-P3-Z 判据 3：设置页那一格从只读改成**可选**，并且挑完真的把日界重算。
 *
 * 三条口径：
 * ① 后果判据不是"文本变了"：`[data-test="account-tz"]` 那一份文字是 `session.user.timezone` 的直接回声，
 *    谁都能改绿。真正有牙的是**「今天」那一屏的两段归属跟着搬**，以及 `state.tz` 跟着落 ——
 *    把 `saveTimezone()` 里的 `await reload()` 摘掉（变异 ③），账号那一格照样显示新值、
 *    而 `state.tz` 与前两格原样，红的就是这一格。
 * ② 时刻的判据要能与机器时区分叉（`settings.test.ts` 纪律 ④ 同一手）：账号现值取 `UTC`、
 *    挑走的那一个是 `Pacific/Kiritimati`（UTC+14），两个期望值都是硬编码的字面量。
 *    本机钟正好等于其中一个也会红另一半 —— 不存在"我的机器是这个区所以测不出来"的等价变异。
 * ③ 非法值不许在端上悄悄放行：服务器那句中文原样上屏，账号那一份与 `state.tz` 一个字都不动。
 */

const HOUR = 3_600_000
/**
 * 夹具：一条"按 UTC 算已经逾期、按 UTC+14 算还在今天"的任务。
 *
 * 时刻是硬编码的字面量（`settings.test.ts` 纪律 ④ 同一手）：`state.now` 由测试钟钉在
 * 2030-01-01T00:00:00Z，UTC 那一档的日界就是它本身；`Pacific/Kiritimati`（UTC+14）那一档
 * 的"今天"是 [2029-12-31T10:00Z, 2030-01-01T10:00Z) —— 本条 18:00Z 落在里面。
 * 本机钟不可能同时等于 UTC 与 +14，所以"退回不带 timeZone"这一处变异在任何机器上都至少红一半。
 */
const DUE = Date.UTC(2029, 11, 31, 18)
const TITLE = '日界那头的一条'

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

interface Stub { patches: string[]; calls: string[]; restore: () => void }

/** 设置页那一屏的网络面：`GET /api/me`（用量）+ `PATCH /api/me`（这一格）。 */
function pickerStub(reply: () => Response): Stub {
  const patches: string[] = []
  const inner = stubFetch(async (url, init) => {
    const method = typeof init?.method === 'string' ? init.method : 'GET'
    if (method === 'PATCH') {
      patches.push(`${url} ${typeof init?.body === 'string' ? init.body : ''}`)
      return reply()
    }
    return jsonResponse(200, mePayload('u1', session.user?.timezone ?? 'UTC'))
  })
  return { patches, calls: inner.calls, restore: inner.restore }
}

const mountAt = async (to: string): Promise<{ router: Router; w: VueWrapper }> => {
  const router = createAppRouter(createMemoryHistory())
  await router.push(to)
  const w = mount(AppShell, { global: { plugins: [router] } })
  await settle()
  return { router, w }
}

const need = (root: VueWrapper, selector: string, what: string): DOMWrapper<Element> => {
  const found = root.find(selector)
  if (!found.exists()) throw new Error(`${what} 没渲染（选择器 ${selector}），这一屏的文本是：${root.text()}`)
  return found
}

const seg = (root: VueWrapper, name: string): string => {
  const found = root.find(`[data-seg="${name}"]`)
  if (!found.exists()) throw new Error(`「今天」那一屏的 ${name} 段没渲染，屏幕文本：${root.text()}`)
  return found.text()
}

beforeEach(async () => {
  await loginAndBootstrap('u1')
  Object.assign(deviceTimezone, { reading: '', state: 'unknown' })
  session.user = { ...requireUser(), timezone: 'UTC' }
  const list = await addList('日界清单')
  await addTask({ title: TITLE, list_id: list.id, due_at: DUE })
  await reload()
})

describe('时区选择器：挑一个就写进账号，并且「今天」那两条日界跟着搬（判据 3）', () => {
  it('选一个与账号现值不同的区 ⇒ PATCH 带的是那一个、界面显示它、「今天」那一屏随之重算', async () => {
    const stub = pickerStub(() => jsonResponse(200, { ok: true, timezone: 'Pacific/Kiritimati' }))
    try {
      const { router, w } = await mountAt('/settings')
      expect(need(w, '[data-test="account-tz"]', '时区那一格').text()).toBe('UTC')

      await need(w, '[data-test="tz-select"]', '时区下拉').setValue('Pacific/Kiritimati')
      await need(w, '[data-action="save-timezone"]', '保存时区那颗').trigger('click')
      await settle()

      expect(stub.patches, '那一跳带的必须是用户挑的那一个，不是本机读数、也不是账号旧值').toEqual([
        '/api/me {"timezone":"Pacific/Kiritimati"}',
      ])
      expect(need(w, '[data-test="account-tz"]', '保存之后的时区那一格').text()).toBe('Pacific/Kiritimati')
      expect(session.user?.timezone).toBe('Pacific/Kiritimati')
      expect(state.tz, '视图输入的那一份没跟着走 —— 「今天」就还是按旧日界算').toBe('Pacific/Kiritimati')
      expect(need(w, '[data-test="tz-saved"]', '保存成功那一句').text()).toContain('重算')

      // 后果判据：同一条任务从「逾期」搬进「今天」。
      const startUtc = startOfDayInTz(state.now, 'UTC')
      const startKir = startOfDayInTz(state.now, 'Pacific/Kiritimati')
      expect(state.now, '前置：测试钟必须钉在那一刻，否则下面三行都是空转').toBe(Date.UTC(2030, 0, 1))
      expect(startKir, '前置：UTC+14 的日界必须比 UTC 那一天早 14 小时').toBe(startUtc - 14 * HOUR)
      expect(DUE, '前置：这条按 UTC 是逾期、按 UTC+14 还在今天').toBeLessThan(startUtc)
      expect(DUE).toBeGreaterThanOrEqual(startKir)

      await router.push('/today')
      await settle()
      expect(seg(w, 'overdue'), '日界搬过去之后这条不该还躺在逾期里').not.toContain(TITLE)
      expect(seg(w, 'today'), '而应该出现在「今天」那一段').toContain(TITLE)
      w.unmount()
    } finally {
      stub.restore()
    }
  })

  it('服务器不同意时那一句中文原样上屏，账号与日界一个字都不动（收不收是服务器说了算）', async () => {
    const stub = pickerStub(() => jsonResponse(400, {
      error: { code: 'INVALID_ROW', message: '时区不是合法的 IANA 名称（形如 Asia/Shanghai），请重新选择' },
    }))
    try {
      const { router, w } = await mountAt('/settings')
      await need(w, '[data-test="tz-select"]', '时区下拉').setValue('America/New_York')
      await need(w, '[data-action="save-timezone"]', '保存时区那颗').trigger('click')
      await settle()

      expect(stub.patches, '那一跳必须真发出去：端上不代替服务器放行，也不代替它判非法').toEqual([
        '/api/me {"timezone":"America/New_York"}',
      ])
      expect(need(w, '[data-test="tz-error"]', '时区失败那一格').text())
        .toContain('时区不是合法的 IANA 名称（形如 Asia/Shanghai），请重新选择')
      expect(need(w, '[data-test="account-tz"]', '被拒之后不该改成用户挑的那个').text()).toBe('UTC')
      expect(state.tz).toBe('UTC')
      expect(w.find('[data-test="tz-saved"]').exists(), '失败那一格与成功那一格不许同时上屏').toBe(false)

      await router.push('/today')
      await settle()
      expect(seg(w, 'overdue'), '被拒的请求不许把日界搬走 —— 那条任务必须还在逾期里').toContain(TITLE)
      expect(seg(w, 'today')).not.toContain(TITLE)
      w.unmount()
    } finally {
      stub.restore()
    }
  })

  it('挑的就是现值时不发那一跳（阳性对照是上面那格：合法且不同就必须发）', async () => {
    const stub = pickerStub(() => jsonResponse(200, { ok: true, timezone: 'UTC' }))
    try {
      const { w } = await mountAt('/settings')
      await need(w, '[data-test="tz-select"]', '时区下拉').setValue('UTC')
      expect(need(w, '[data-action="save-timezone"]', '保存时区那颗').attributes('disabled'), '同值就不该给一次空往返').toBeDefined()
      await need(w, '[data-action="save-timezone"]', '保存时区那颗').trigger('click')
      await settle()
      expect(stub.patches, '把同一枚值再 PATCH 一次会把"设置里点了一下"变成一次真写入').toEqual([])
      w.unmount()
    } finally {
      stub.restore()
    }
  })
})

describe('写这一格的那一跳（store 侧）：非法值由服务器拒，界面拿的就是服务器那句中文', () => {
  /**
   * 下拉这一态挑不出非法值，手输那一态（`choicesFrom(null, …)` 的 `manual`）挑得出 ——
   * 而 jsdom 里 `Intl.supportedValuesOf` 存在，视图层拿不到 manual 那一态（已记进"未经设备实跑的格"）。
   * 所以这一族在 store 这一层钉：`setAccountTimezone` 收到什么就发什么，收不收是服务器那道门说的。
   */
  it('把用户输的那一串原样发出去，服务器回 400 就带着它那一句中文抛回来', async () => {
    const patched: string[] = []
    const stub = stubFetch(async (url, init) => {
      patched.push(`${url} ${typeof init?.body === 'string' ? init.body : ''}`)
      return jsonResponse(400, {
        error: { code: 'INVALID_ROW', message: '时区不是合法的 IANA 名称（形如 Asia/Shanghai），请重新选择' },
      })
    })
    try {
      await expect(setAccountTimezone('Mars/Olympus')).rejects.toThrow(/时区不是合法的 IANA 名称/)
      expect(patched, '端上不许自己拦掉：拦了就等于在 core 那道门之外再判一次').toEqual(['/api/me {"timezone":"Mars/Olympus"}'])
      expect(session.user?.timezone, '被拒就不许把用户输的那一串写进身份').toBe('UTC')
    } finally {
      stub.restore()
    }
  })

  it('阳性对照：合法值 200 回显规范名 ⇒ 身份跟着落那一份（不是用户敲的那一份）', async () => {
    const stub = stubFetch(async (url, init) => {
      if (typeof init?.method === 'string' && init.method === 'PATCH') {
        return jsonResponse(200, { ok: true, timezone: 'America/Buenos_Aires' })
      }
      return jsonResponse(200, mePayload('u1', 'UTC'))
    })
    try {
      const applied = await setAccountTimezone('America/Argentina/Buenos_Aires')
      expect(applied).toBe('America/Buenos_Aires')
      expect(session.user?.timezone, '入库的是 ICU 的规范名，界面显示别的就等于显示着一个库里没有的值').toBe('America/Buenos_Aires')
    } finally {
      stub.restore()
      session.user = { ...requireUser(), timezone: 'UTC' }
    }
  })
})

describe('候选清单：浏览器给的那一份，或退回手输（裁决 4：不维护白名单）', () => {
  it('宿主给得出清单就是 primary time zones 那一份，账号现值永远并进候选（`UTC` 不在宿主清单里）', () => {
    const list = hostTimeZones()
    expect(Array.isArray(list), '宿主（Node 24 / Chromium）没有 supportedValuesOf —— 这一格要的是清单态').toBe(true)
    const zones = must(list, '宿主清单')
    expect(zones.length, '候选只有一条两条的话，这一格退化成"挑一个 UTC"').toBeGreaterThan(100)
    expect(zones.includes('Pacific/Kiritimati'), '挑走的那一枚必须真在候选里（用户挑不到就等于没有出口）').toBe(true)
    // 这一句是"我们不维护白名单"的证据本身：宿主那份清单里恰恰**没有**库里缺省值 `UTC`。
    expect(zones.includes('UTC'), '宿主清单里本来就没有 UTC —— 正因为没有才必须并，别把这一句改成 toBe(true)').toBe(false)

    const choices = choicesFrom(zones, 'UTC')
    expect(choices.kind).toBe('list')
    const options = choices.kind === 'list' ? choices.options : []
    expect(options).toContain('UTC')
    expect(options.length, '并进来不该把宿主那份挤掉一格').toBe(zones.length + 1)
  })

  it('拿不到宿主清单就退回手输那一态（没有候选也不能没有出口）', () => {
    const manual: TimeZoneChoices = choicesFrom(null, 'Asia/Shanghai')
    expect(manual.kind, 'supportedValuesOf 缺席的老引擎要落到文本框，而不是渲染一枚谁也选不中的空下拉').toBe('manual')
    expect(choicesFrom([], 'UTC'), '空清单等于没有清单：同样是手输那一态').toEqual({ kind: 'manual' })
    expect(choicesFrom(['Asia/Shanghai'], '')).toEqual({ kind: 'list', options: ['Asia/Shanghai'] })
    expect(choicesFrom(['Asia/Shanghai', 'UTC'], 'UTC').kind).toBe('list')
  })

  it('现值已经在清单里就不重复并一份（同一枚区名出现两遍的下拉没人敢点）', () => {
    const merged = choicesFrom(['Asia/Shanghai', 'UTC'], 'UTC')
    expect(merged.kind === 'list' ? merged.options : []).toEqual(['Asia/Shanghai', 'UTC'])
  })
})
