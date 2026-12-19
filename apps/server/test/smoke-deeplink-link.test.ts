import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { linkFor, pendingFromStore } from '../../../tools/deeplink-link.mjs'

/**
 * `tools/smoke-deeplink.mjs` 里那两只纯函数的无设备对照（计划 R-P3-W §3.4 / 任务书 §5 那条"改代码但跑不了设备"）。
 *
 * 为什么值得单独钉：⑧ 那一格现在必须用**设备上真正发出去的那枚编号**拼链接，
 * 而那把工具的模块在 import 的瞬间就 `requireDevice()` —— 没有设备的机器上它连被测对象都拿不到。
 * 于是把"拼链接"和"读回来的那一枚算不算数"拆成两只纯函数放 `tools/deeplink-link.mjs`，
 * 这里钉形状，运行时那半截留给 `emulator-5554` 上实跑。
 *
 * 受害者还是那台手机：拼错的链接会让⑧变成"应用认不出 → 不落盘 → 工具报红"，
 * 而**读回来的那一枚如果连"空串"都算有效**，工具就会拼出一条"两边都空所以认出"的链接，
 * 把⑧绿成一次假通过（那正是判据②最恨的那种绿）。
 */

describe('tools/deeplink-link：⑧ 那格的两个可单测零件', () => {
  it('linkFor 把编号原样放在 state 那一位，且 fragment 里没有别的东西', () => {
    const url = linkFor('tag-1', 'deviceNonce-000000000001')
    expect(url.startsWith('tupor://auth#'), url).toBe(true)
    const frag = new URLSearchParams(url.split('#')[1] ?? '')
    expect(frag.get('state'), '端上比对读的就是这一位').toBe('deviceNonce-000000000001')
    expect(frag.get('access_token')).toBe('tag-1.A')
    expect(frag.get('refresh_token')).toBe('tag-1.R')
    expect([...frag.keys()].sort()).toEqual(['access_token', 'expires_in', 'refresh_token', 'state'])
  })

  it('linkFor 不给编号就抛：漏传必须当场红，而不是静默拼出一条应用不认的旧口径链接', () => {
    // 这一格是"负向断言不能当唯一判据"的那个反面：上面那格量的是拼出来的样子，这里量的是抛出来的那句话。
    expect(() => linkFor('tag-2', '')).toThrow(/编号/)
    expect(() => linkFor('tag-3', undefined)).toThrow(/编号/)
  })

  it('pendingFromStore 只把"桥真的读回了一枚够长的编号"算有效', () => {
    expect(pendingFromStore({ value: { value: 'deviceNonce-000000000001' } })).toBe('deviceNonce-000000000001')
    // 这三种都必须算"设备上还没有"：读不回值、值为空串、短到下界。
    for (const raw of [{}, { value: {} }, { value: { value: null } }, { value: { value: '' } }, { value: { value: '短' } }, undefined]) {
      expect(pendingFromStore(raw), `这种返回值不该被当成有效编号：${JSON.stringify(raw)}`).toBeNull()
    }
  })

  it('一座桥的键名两边一致（工具读的那一份必须就是应用写的那一份）', () => {
    // 键名漂了的话⑧会一直读回 null，而 `ensurePending` 会永远走"工具种一枚"那一条分支 ——
    // 症状是"⑧ 每次都绿，但它从来没读过应用自己发出去的那一枚"。这一格把那件事钉在文本上。
    const tool = readFileSync(fileURLToPath(new URL('../../../tools/deeplink-link.mjs', import.meta.url)), 'utf8')
    const app = readFileSync(fileURLToPath(new URL('../../web/src/lib/secure-store.ts', import.meta.url)), 'utf8')
    expect(tool).toContain("export const PENDING_KEY = 'tupor.pending_login_nonce'")
    expect(app).toContain("export const PENDING_LOGIN_KEY = 'tupor.pending_login_nonce'")
  })
})
