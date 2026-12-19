import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { createMemoryHistory } from 'vue-router'
import AppShell from '../src/components/AppShell.vue'
import { createAppRouter } from '../src/router.js'
import {
  BEFORE_INSTALL_PROMPT, canInstall, installMessage, installPhase, promptInstall,
  resetInstallPrompt, startInstallPrompt, stopInstallPrompt,
} from '../src/lib/install-prompt.js'
import { jsonResponse, loginAndBootstrap, mePayload, stubFetch } from './helpers/identity.js'

/**
 * Task 21 · 安装提示的三态（spec §9 的「装到桌面」那一格）。
 *
 * 三条判据形状，先说清为什么是这个形状：
 * ① **三态全靠手动 dispatch 那一个假事件对象**（`window.dispatchEvent(fakeEvent(...))`），
 *    不 mock 整个 `window`：本层唯一依赖的浏览器能力就是「事件对象上有没有 `prompt()`」，
 *    把 window 换掉就同时测了"垫片本身"，红了读不出是产品还是垫片。
 * ② 「没触发过就不出现入口」测在**两处**：`canInstall` 的读数 + 设置屏上那颗按钮真的没渲染。
 *    只断读数是半条判据 —— 界面完全可以照渲一颗点了没反应的按钮（brief 那条纪律：不许留死按钮）。
 * ③ `accepted` / `dismissed` 各断"那一句中文**是哪一句**"而不是"都有字"：两句话调换了位置，
 *    用户读到的就是与浏览器刚问过他的那件事相反的话。
 *
 * 一次性的那一格（`prompt()` 只许被调一次）钉的是真实现场：Chrome 对同一枚事件对象调第二次
 * `prompt()` 会抛，界面上留着一颗"再点一次就坏了"的按钮比不装还糟。
 */

interface FakeChoice { outcome: 'accepted' | 'dismissed' }

/** 假事件对象：`Event` 加上浏览器那两件真能力；形状不对时 TS 当场拦（不许 `as any`）。 */
type FakePromptEvent = Event & {
  prompt?: () => Promise<unknown>
  userChoice?: Promise<unknown>
}

const fakeEvent = (init: {
  prompt?: () => Promise<unknown>
  userChoice?: Promise<unknown>
}): FakePromptEvent => Object.assign(new Event(BEFORE_INSTALL_PROMPT, { cancelable: true }), init)

const acceptedEvent = (): FakePromptEvent => fakeEvent({ prompt: async (): Promise<FakeChoice> => ({ outcome: 'accepted' }) })
const dismissedEvent = (): FakePromptEvent => fakeEvent({ prompt: async (): Promise<FakeChoice> => ({ outcome: 'dismissed' }) })

/** 中文各一句，界面只读这里（两处各写一份迟早写出两种说法）。 */
const TEXT = {
  available: '本站可以装到桌面或手机主屏幕，装好之后离线也打得开。',
  accepted: '已经向浏览器发起安装：它问完「添加到主屏幕」就装好了，桌面或主屏幕上会有 Tupor 的图标。',
  dismissed: '你把浏览器的安装提示关掉了。想装的话用浏览器菜单里的「安装 / 添加到主屏幕」，本站不会再自己弹一次。',
  failed: '安装提示没能给出结果（这台浏览器没有按预期回答）。可以用浏览器菜单里的「安装 / 添加到主屏幕」。',
} as const

const live: VueWrapper[] = []

/** 真路由 + 真外壳挂到 `/settings`（Task 21 的车道边界：安装入口挂设置页，不碰顶栏）。 */
async function mountSettings(): Promise<VueWrapper> {
  const router = createAppRouter(createMemoryHistory())
  await router.push('/settings')
  const w = mount(AppShell, { global: { plugins: [router] } })
  live.push(w)
  await flushPromises()
  return w
}

const installButton = (w: VueWrapper): boolean => w.find('[data-action="install-prompt"]').exists()

let stub: { restore: () => void } | null = null

beforeEach(async () => {
  vi.useRealTimers()
  resetInstallPrompt()
  await loginAndBootstrap('u1')
  stub = stubFetch(async (url) => (
    url === '/api/me'
      ? jsonResponse(200, mePayload('u1'))
      : jsonResponse(500, { error: { code: 'SERVER', message: `安装提示用例不该打到这一条：${url}` } })
  ))
  // 与真实应用同一顺序：先接线，再让浏览器有机会把那一发事件递过来。
  startInstallPrompt()
})

afterEach(async () => {
  for (const w of live.splice(0)) w.unmount()
  stopInstallPrompt()
  resetInstallPrompt()
  stub?.restore()
  stub = null
  vi.restoreAllMocks()
  await flushPromises()
})

describe('第一态：从没触发过 beforeinstallprompt（入口不出现）', () => {
  it('没有事件在手：installPhase 是 unavailable、canInstall 为假、一句安装文案都不给', () => {
    expect(installPhase.value, '初始态就是"这台浏览器还没给过这个机会"').toBe('unavailable')
    expect(canInstall.value, 'canInstall 为真时界面会摆一颗按钮，而这时点上根本不会有提示').toBe(false)
    expect(installMessage.value, '没有事件就没有可说的话，留一句"可以安装"就是凭空许诺').toBeNull()
  })

  it('设置屏上没有那颗「安装到桌面」按钮（不是渲染出来再 disabled，而是不出现）', async () => {
    const w = await mountSettings()
    expect(installButton(w), '事件没到达之前不许出现安装入口：那是一颗点了没反应的按钮').toBe(false)
    expect(w.find('[data-test="install-message"]').exists(), '没有读数就不该有那一格（"可以装到桌面"这句在无事件在手时是凭空许诺）').toBe(false)
    // 注意这里不能用整屏 `not.toContain('装到桌面')`：`lib/push.ts` 那句"不支持通知"的原文里就有这四个字，
    // 那一句测的是别的模块的措辞，红起来读不出现场。
  })

  it('没有事件在手时 promptInstall 什么都不做，也不抛（不许凭空造一次安装）', async () => {
    await expect(promptInstall()).resolves.toBe('unavailable')
    expect(installPhase.value, '没发生过的事不能被一次调用化妆成发生过').toBe('unavailable')
    expect(installMessage.value, '静悄悄的失败也是一种谎，这里给的是"什么都没发生"').toBeNull()
  })
})

describe('第二态：事件到达（入口出现，点下去真的走 prompt()）', () => {
  it('dispatch 一发带 prompt() 的事件：canInstall 转真，设置屏那颗按钮出现', async () => {
    const w = await mountSettings()
    expect(installButton(w)).toBe(false)

    window.dispatchEvent(acceptedEvent())
    await flushPromises()
    expect(installPhase.value).toBe('available')
    expect(canInstall.value).toBe(true)
    expect(installButton(w), '浏览器已经递来这一发事件，界面却不出现入口 = 这个机会被吞掉了').toBe(true)
    expect(installMessage.value, '入口出现了要说清这是干什么').toBe(TEXT.available)
  })

  it('事件被 preventDefault（Chrome 67 及更早会自己弹，本站要的是用户那一下点击）', () => {
    const event = acceptedEvent()
    window.dispatchEvent(event)
    expect(event.defaultPrevented, '接下了这一发却不 preventDefault，浏览器会把它自己的提示也弹出来').toBe(true)
  })

  it('点「安装到桌面」真的调 event.prompt()，并给出 accepted 那一句中文', async () => {
    let calls = 0
    window.dispatchEvent(fakeEvent({
      prompt: async (): Promise<FakeChoice> => {
        calls += 1
        return { outcome: 'accepted' }
      },
    }))
    await flushPromises()
    expect(canInstall.value).toBe(true)

    await expect(promptInstall()).resolves.toBe('accepted')
    expect(calls, '入口出现了、用户也点了，prompt() 却没被调 = 这一发安装根本没发生').toBe(1)
    expect(installMessage.value).toBe(TEXT.accepted)
  })

  it('用户关掉提示时是另一句中文（dismissed 不许与 accepted 共用一句话）', async () => {
    window.dispatchEvent(dismissedEvent())
    await flushPromises()
    await expect(promptInstall()).resolves.toBe('dismissed')
    expect(installMessage.value).toBe(TEXT.dismissed)
    expect(installMessage.value, '把"你关掉了"说成"已经装上了"是本格最贵的一种错').not.toContain('已经向浏览器发起安装')
  })

  it('一次事件只许用一次：accepted 之后入口收回，再点不许第二次调 prompt()', async () => {
    let calls = 0
    window.dispatchEvent(fakeEvent({
      prompt: async (): Promise<FakeChoice> => {
        calls += 1
        return { outcome: 'accepted' }
      },
    }))
    await flushPromises()
    await promptInstall()
    expect(canInstall.value, '已经问过了还留着入口，用户第二次点下去拿到的是 Chrome 的一个异常').toBe(false)
    await promptInstall()
    expect(calls, 'Chrome 对同一枚事件对象调第二次 prompt() 会抛：这一发只能问一次').toBe(1)
  })

  it('prompt() 没给结果时读 userChoice 那一份（Chrome 的老形状仍然算数）', async () => {
    window.dispatchEvent(fakeEvent({
      prompt: async (): Promise<unknown> => undefined,
      userChoice: Promise.resolve({ outcome: 'dismissed' }),
    }))
    await flushPromises()
    await expect(promptInstall()).resolves.toBe('dismissed')
  })

  it('两份读数都拿不出来时给一句中文而不是静默（现场读起来就像"按了没反应"）', async () => {
    window.dispatchEvent(fakeEvent({ prompt: async (): Promise<unknown> => undefined }))
    await flushPromises()
    await expect(promptInstall()).resolves.toBe('failed')
    expect(installMessage.value, '读不出结果也要说清下一步做什么').toBe(TEXT.failed)
  })

  it('prompt() 抛错时只留一句中文，不把异常冒到调用方（一次安装失败不该拖垮界面）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    window.dispatchEvent(fakeEvent({
      prompt: async (): Promise<never> => {
        throw new Error('Only user gestures allowed')
      },
    }))
    await flushPromises()
    await expect(promptInstall()).resolves.toBe('failed')
    expect(installMessage.value).toBe(TEXT.failed)
    expect(warn, '吞掉一次安装失败而不留一句 warn，现场就只剩"点了没反应"').toHaveBeenCalled()
  })

  it('事件对象没带 prompt() 时入口不出现（那会是一颗点了没反应的按钮）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    window.dispatchEvent(new Event(BEFORE_INSTALL_PROMPT))
    await flushPromises()
    expect(installPhase.value, '接不住的事件不该当成"可以安装"').toBe('unavailable')
    expect(canInstall.value).toBe(false)
    const w = await mountSettings()
    expect(installButton(w), 'prompt() 都不在的那一发，界面上出现的就是死按钮').toBe(false)
    expect(warn, '接不住也要留一句痕迹，否则运维读不出为什么没有入口').toHaveBeenCalled()
  })

  it('重复接线只留一份监听（第二次返回同一份 dispose），拆完就真的收不到事件', async () => {
    const stop = startInstallPrompt()
    expect(stop, 'startInstallPrompt 要交回拆接线的那一手').toBeTypeOf('function')
    expect(startInstallPrompt(), '挂第二份监听就是把同一枚事件对象收两次').toBe(stop)

    stopInstallPrompt()
    window.dispatchEvent(acceptedEvent())
    await flushPromises()
    expect(installPhase.value, 'dispose 之后监听已经不在了：拆接线要真的拆得掉').toBe('unavailable')
  })
})

describe('第三态：设置页那一下点击真的接进了 promptInstall（不是只出现了一颗按钮）', () => {
  it('点按钮 → prompt() 被调一次 → 屏幕上落的是 accepted 那一句', async () => {
    let calls = 0
    const w = await mountSettings()
    window.dispatchEvent(fakeEvent({
      prompt: async (): Promise<FakeChoice> => {
        calls += 1
        return { outcome: 'accepted' }
      },
    }))
    await flushPromises()
    expect(installButton(w)).toBe(true)

    await w.find('[data-action="install-prompt"]').trigger('click')
    await flushPromises()
    expect(calls, '这颗按钮若没接进 promptInstall()，用户拿到的就是"出现了一个入口，点了什么都没有"').toBe(1)
    expect(w.find('[data-test="install-message"]').text()).toBe(TEXT.accepted)
    expect(installButton(w), '问过之后就收回入口（同一枚事件对象第二次 prompt() 会抛）').toBe(false)
  })
})
