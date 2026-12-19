import { beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { DOMWrapper, VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, type Router } from 'vue-router'
import AppShell from '../src/components/AppShell.vue'
import { createAppRouter } from '../src/router.js'
import { deviceTimezone, reportTimezone, requireUser, session } from '../src/stores/session.js'
import { jsonResponse, loginAndBootstrap, mePayload, stubFetch } from './helpers/identity.js'

/**
 * R-P3-Z 判据 1：设备那一眼读到 `+00:00` 这种**偏移形态**时，端上先筛、一次 `PATCH` 都不发，
 * 并把这件事变成界面上的一句人话（不再是只有 `console.error`）。
 *
 * 三条实现口径：
 * ① **负向断言不许当唯一判据**：每一格"不许发"都配一条"合法读数时那一跳照发"的阳性对照
 *    （下面第二个 `it`）—— 少了它，把 `reportTimezone()` 改成空函数就能全绿。
 * ② 那句中文**不许写成"已自动修正"**（任务书 §2.3 点名禁止）：账号时区一个字都没被改动，
 *    改口说"修正了"就是把一件没发生的事说成发生了。第三格钉的就是这一句。
 * ③ 读数走 `reportTimezone(reading)` 这个入参注入，不去动 `Intl` 的 prototype：
 *    `canonicalIanaTimezone` 内部也调 `Intl`，桩掉 prototype 会把闸门一起桩掉，
 *    那一格就退化成"闸门永远说 yes"。默认值就是生产那条 `Intl…resolvedOptions()`（`wire.ts` 调的那一行）。
 */

/** IDB 的完成要过宏任务，一次 `flushPromises` 不够（与 `settings.test.ts` 的 `settle()` 同一口径）。 */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

/** 这一屏唯一的网络入口：`GET /api/me`（用量）。任何 `PATCH` 出现在这里都是这一刀的缺陷本身。 */
function settingsStub(patch: string[]): { calls: string[]; restore: () => void } {
  const inner = stubFetch(async (url, init) => {
    const method = typeof init?.method === 'string' ? init.method : 'GET'
    const body = typeof init?.body === 'string' ? init.body : ''
    if (method === 'PATCH') patch.push(`${url} ${body}`)
    if (url === '/api/me' && method === 'GET') return jsonResponse(200, mePayload('u1', 'UTC'))
    return jsonResponse(500, { error: { code: 'SERVER', message: `这一格不该发出去：${method} ${url}` } })
  })
  return { calls: inner.calls, restore: inner.restore }
}

const live: { unmount(): void }[] = []

const mountAt = async (to: string): Promise<{ router: Router; w: VueWrapper }> => {
  const router = createAppRouter(createMemoryHistory())
  await router.push(to)
  const w = mount(AppShell, { global: { plugins: [router] } })
  live.push(w)
  await settle()
  return { router, w }
}

const need = (root: VueWrapper, selector: string, what: string): DOMWrapper<Element> => {
  const found = root.find(selector)
  if (!found.exists()) throw new Error(`${what} 没渲染（选择器 ${selector}），这一屏的文本是：${root.text()}`)
  return found
}

beforeEach(async () => {
  await loginAndBootstrap('u1')
  // 模块级 reactive 状态：不复位就会把上一条用例的读数漏给下一条（`shell.test.ts:159` 同一手）。
  Object.assign(deviceTimezone, { reading: '', state: 'unknown' })
  session.user = { ...requireUser(), timezone: 'UTC' }
})

describe('设备时区读数不合形：不发那一跳，界面上有一句人话（判据 1）', () => {
  it('注入 `+00:00` ⇒ 一个请求都不发、状态落成 rejected、设置页那句点名的中文上屏', async () => {
    const patched: string[] = []
    const stub = settingsStub(patched)
    try {
      // 不发就不该有失败：抛出去会走到 `wire.ts` 那句 console.error，正是这一格要消灭的东西。
      await expect(reportTimezone('+00:00')).resolves.toBeUndefined()
      expect(patched, '偏移形态的读数一次 PATCH 都不许发（省掉一次注定 400 的往返）').toEqual([])
      expect(deviceTimezone.state, '这一位是界面那句话的唯一来源').toBe('rejected')
      expect(deviceTimezone.reading).toBe('+00:00')

      const { w } = await mountAt('/settings')
      const note = need(w, '[data-test="tz-device-rejected"]', '设备读数不被认可那一格')
      expect(note.text(), '句子要点名"这台设备报告的时区读数"').toContain('这台设备报告的时区读数')
      expect(note.text(), '要把量到的那一串原样说出来，不然用户拿什么去提工单').toContain('+00:00')
      expect(note.text(), '要说清后果：今天按账号里那一个算').toContain('今天')
      expect(note.text()).toContain('UTC')
      expect(w.text(), '不许写成"已自动修正"：账号时区一个字节都没被改').not.toMatch(/已?自动修正|已修正/)
      expect(patched, '整屏挂载之后仍然一次 PATCH 都没有').toEqual([])
      w.unmount()
    } finally {
      for (const x of live.splice(0)) x.unmount()
      stub.restore()
    }
  })

  it('阳性对照：注入合法读数 `Asia/Shanghai` 时那一跳照发，且界面上没有那句降级', async () => {
    const patched: string[] = []
    const stub = stubFetch(async (url, init) => {
      const method = typeof init?.method === 'string' ? init.method : 'GET'
      const body = typeof init?.body === 'string' ? init.body : ''
      if (method === 'PATCH') {
        patched.push(`${url} ${body}`)
        return jsonResponse(200, { ok: true, timezone: 'Asia/Shanghai' })
      }
      return jsonResponse(200, mePayload('u1', 'UTC'))
    })
    try {
      await reportTimezone('Asia/Shanghai')
      expect(patched, '合法读数就要发那一跳，否则这一格退化成"永远不发也能过"').toEqual(['/api/me {"timezone":"Asia/Shanghai"}'])
      expect(deviceTimezone.state).toBe('accepted')
      expect(session.user?.timezone, '账号时区跟着服务器回声的那一份走').toBe('Asia/Shanghai')

      const { w } = await mountAt('/settings')
      expect(w.find('[data-test="tz-device-rejected"]').exists(), '合法读数不该看到那句降级').toBe(false)
      expect(need(w, '[data-test="account-tz"]', '时区那一格').text()).toBe('Asia/Shanghai')
      w.unmount()
    } finally {
      for (const x of live.splice(0)) x.unmount()
      stub.restore()
      session.user = { ...requireUser(), timezone: 'UTC' }
    }
  })

  it('那一句说的是"不被认可是时区名"，不是"设备坏了"：账号那一份一个字节都没被改', async () => {
    const patched: string[] = []
    const stub = settingsStub(patched)
    try {
      await reportTimezone('-05:00')
      expect(patched).toEqual([])
      expect(session.user?.timezone, '筛掉那一跳的代价是"什么都不动"，不是"改成本机猜的那个"').toBe('UTC')
      const { w } = await mountAt('/settings')
      const note = need(w, '[data-test="tz-device-rejected"]', '设备读数那一格')
      expect(note.text()).toContain('-05:00')
      expect(note.text(), '要给出出口：下面那一格可以自己挑').toContain('挑')
      w.unmount()
    } finally {
      for (const x of live.splice(0)) x.unmount()
      stub.restore()
    }
  })

  it('宿主连读数都没给（空串）时不发也不判：没有读数不等于读数不合法', async () => {
    const patched: string[] = []
    const stub = settingsStub(patched)
    try {
      await expect(reportTimezone('')).resolves.toBeUndefined()
      expect(patched).toEqual([])
      expect(deviceTimezone.state, '这句降级上屏会写成「」，那是句疯话').toBe('unknown')
      const { w } = await mountAt('/settings')
      expect(w.find('[data-test="tz-device-rejected"]').exists()).toBe(false)
      w.unmount()
    } finally {
      for (const x of live.splice(0)) x.unmount()
      stub.restore()
    }
  })
})
