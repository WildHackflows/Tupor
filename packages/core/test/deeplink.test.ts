import { describe, expect, it } from 'vitest'
import {
  DEEP_LINK_BAD, newClientNonce, nonceMatches, parseDeeplink, startLoginUrl,
} from '../src/deeplink.js'

const uuid = '018f6b2a-7c1d-7abc-9def-0123456789ab'

describe('深链编号：生成与比对', () => {
  it('生成的编号落在服务器接受的形状里（base64url、16 字节）', () => {
    const n = newClientNonce()
    expect(n).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(newClientNonce()).not.toBe(n)
  })

  it('相同才真；空 expected（没发起过登录）永远假', () => {
    const n = newClientNonce()
    expect(nonceMatches(n, n)).toBe(true)
    expect(nonceMatches(n, `${n.slice(0, -1)}x`)).toBe(false)
    expect(nonceMatches(n, n.slice(0, -1))).toBe(false)
    // 2026-11 并流时收紧：旧实现在两边都是空串时判真，等于"本机没发起过登录 + 深链没带 state"
    // 就能把一份会话塞进设备。桌面车道一直是"expected 为空永远为假"，两端现在同一口径。
    expect(nonceMatches('', '')).toBe(false)
    expect(nonceMatches('', null)).toBe(false)
    expect(nonceMatches('', undefined)).toBe(false)
  })
})

describe('发起 URL', () => {
  it('尾斜杠先剪掉，拼出来的查询串只有 nonce 一枚', () => {
    expect(startLoginUrl('https://api.test/', 'abc')).toBe('https://api.test/auth/native/start?nonce=abc')
    expect(startLoginUrl('https://api.test', 'abc')).toBe('https://api.test/auth/native/start?nonce=abc')
  })
})

describe('深链解析（登录回跳 / 任务跳转）', () => {
  const auth = (state: string): string =>
    `tupor://auth#access_token=AT-1&refresh_token=RT-1&expires_in=900&state=${state}`

  it('登录回跳：四件齐时给出凭据与编号', () => {
    const r = parseDeeplink(auth('nonce-1'))
    expect(r.kind).toBe('auth')
    if (r.kind !== 'auth') return
    expect(r.handoff).toEqual({ access: 'AT-1', refresh: 'RT-1', expiresIn: 900 })
    expect(r.clientNonce).toBe('nonce-1')
  })

  it('缺凭据、把凭据放进 query、协议不对 —— 一律拒', () => {
    expect(parseDeeplink('tupor://auth#access_token=A&state=n').kind).toBe('reject')
    expect(parseDeeplink('tupor://auth#refresh_token=R&state=n').kind).toBe('reject')
    expect(parseDeeplink('tupor://auth?access_token=A&refresh_token=R#state=n').kind).toBe('reject')
    expect(parseDeeplink('https://auth#access_token=A&refresh_token=R').kind).toBe('reject')
  })

  it('缺 state 仍然解析成 auth（编号为空），由比对那一环拒 —— 不把两种错混成一句话', () => {
    const r = parseDeeplink('tupor://auth#access_token=A&refresh_token=R&expires_in=900')
    expect(r.kind).toBe('auth')
    if (r.kind === 'auth') expect(r.clientNonce).toBe('')
  })

  it('expires_in 读不懂时给 0（不知道），不因此判整条坏', () => {
    const r = parseDeeplink('tupor://auth#access_token=A&refresh_token=R&expires_in=abc&state=n')
    expect(r.kind).toBe('auth')
    if (r.kind === 'auth') expect(r.handoff.expiresIn).toBe(0)
  })

  it('任务深链：一段非空 id，尾斜杠认但不进 id', () => {
    expect(parseDeeplink(`tupor://task/${uuid}`)).toEqual({ kind: 'task', taskId: uuid })
    expect(parseDeeplink(`tupor://task/${uuid}/`)).toEqual({ kind: 'task', taskId: uuid })
    expect(parseDeeplink(`tupor://task/${uuid}#frag`)).toEqual({ kind: 'task', taskId: uuid })
  })

  it('任务深链的空 id、第二段、查询串混进路由段都拒', () => {
    for (const raw of ['tupor://task/', 'tupor://task', `tupor://task/${uuid}/extra`, 'tupor://task/?x=1']) {
      const r = parseDeeplink(raw)
      expect(r.kind, raw).toBe('reject')
      if (r.kind === 'reject') expect(r.reason).toBe(DEEP_LINK_BAD)
    }
  })
})
