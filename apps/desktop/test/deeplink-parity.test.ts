import { describe, expect, it } from 'vitest'
import {
  newClientNonce as coreNonce, nonceMatches as coreMatches, parseDeeplink as coreParse, startLoginUrl as coreStartUrl,
} from '@tupor/core'
import {
  newClientNonce as desktopNonce, nonceMatches as desktopMatches, parseDeepLink as desktopParse, startLoginUrl as desktopStartUrl,
} from '../src/main/deep-link.js'

/**
 * 桌面主进程**不能**在运行态 import `@tupor/core`（根入口在开发态解析到 `.ts`，Electron 的 Node
 * ESM 加载器读不了 —— spec §2 M18 的实测），所以 `deep-link.ts` 里留了一份实现。
 *
 * 留一份可以，漂了不行：这份用例拿同一组语料逐项对账。它不是在测"两份代码写得像"，
 * 而是在测"两端读同一条深链会得到同一个结论" —— 那一格漂掉的症状是"apk 能登、桌面点了没反应"，
 * 而它只会在某一台机器的某一次点击里出现。
 */
const corpus = [
  'tupor://auth#access_token=AT&refresh_token=RT&expires_in=900&state=nonce-1',
  'tupor://auth#access_token=AT&refresh_token=RT&expires_in=0&state=nonce-1',
  'tupor://auth#access_token=AT&refresh_token=RT&expires_in=abc&state=nonce-1',
  'tupor://auth#access_token=AT&refresh_token=RT&expires_in=-5&state=nonce-1',
  'tupor://auth#access_token=AT&refresh_token=RT',
  'tupor://auth#refresh_token=RT&state=n',
  'tupor://auth#access_token=AT&state=n',
  'tupor://auth?access_token=AT&refresh_token=RT',
  'tupor://auth',
  'tupor://auth/',
  'tupor://other#access_token=AT&refresh_token=RT',
  'tupor://task/018f6b2a-7c1d-7abc-9def-0123456789ab',
  'tupor://task/018f6b2a-7c1d-7abc-9def-0123456789ab/',
  'tupor://task/018f6b2a-7c1d-7abc-9def-0123456789ab#frag',
  'tupor://task/',
  'tupor://task',
  'tupor://task/a/b',
  'tupor://task/?x=1',
  'https://evil.test/#access_token=AT&refresh_token=RT',
  'not a url at all',
  'tupor://auth#access_token=A%20B&refresh_token=C%2BD&expires_in=60&state=%E4%B8%AD%E6%96%87',
]

describe('桌面解析器与 core 解析器同一结论', () => {
  it('同一组语料逐项相等（含拒收那一档）', () => {
    for (const raw of corpus) {
      expect(desktopParse(raw), raw).toEqual(coreParse(raw))
    }
  })

  it('编号的生成界一致：同一个形状，且互不相等', () => {
    const a = desktopNonce()
    const b = coreNonce()
    const shape = /^[A-Za-z0-9_-]{22}$/
    expect(a).toMatch(shape)
    expect(b).toMatch(shape)
    expect(a).not.toBe(b)
    expect(desktopNonce()).not.toBe(a)
  })

  it('比对口径一致：空 expected 永远假、不同长度/不同字符都假', () => {
    const n = 'nonce-1'
    for (const expected of ['', null, undefined] as const) {
      expect(desktopMatches(n, expected)).toBe(coreMatches(n, expected))
      expect(desktopMatches(n, expected)).toBe(false)
    }
    for (const expected of [n, 'nonce-2', 'nonce-11', 'nonce-']) {
      expect(desktopMatches(n, expected)).toBe(coreMatches(n, expected))
    }
  })

  it('发起 URL 一致（尾斜杠两种写法）', () => {
    for (const base of ['https://api.test', 'https://api.test/', 'https://api.test//']) {
      expect(desktopStartUrl(base, 'abc')).toBe(coreStartUrl(base, 'abc'))
    }
  })
})
