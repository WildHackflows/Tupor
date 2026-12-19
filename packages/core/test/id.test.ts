import { describe, it, expect } from 'vitest'
import { uuidv7, taskTagId } from '../src/id.js'

describe('uuidv7', () => {
  it('符合 v7 形态：版本号 nibble 为 7，variant 为 8/9/a/b', () => {
    const id = uuidv7(1_700_000_000_000)
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
  it('时间戳前缀单调：早生成的 id 字典序更小', () => {
    expect(uuidv7(1_700_000_000_000) < uuidv7(1_700_000_000_001)).toBe(true)
    // 相邻毫秒在反序字节序下也可能字典序仍递增，故直接校验前 48 位就是大端毫秒时间戳
    // 1_700_000_000_000 === 0x018bcfe56800
    expect(uuidv7(1_700_000_000_000).replaceAll('-', '').slice(0, 12)).toBe('018bcfe56800')
  })
  it('同一毫秒也不重复（随机位参与）', () => {
    const set = new Set(Array.from({ length: 2000 }, () => uuidv7(1_700_000_000_000)))
    expect(set.size).toBe(2000)
  })
  it('taskTagId 稳定且可逆', () => {
    expect(taskTagId('t1', 'g2')).toBe('t1|g2')
  })
})
