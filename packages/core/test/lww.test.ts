import { describe, it, expect } from 'vitest'
import { isClockBroken, effectiveUpdatedAt, decidePush, shouldApplyRemote, shouldLogConflict } from '../src/sync/lww.js'

const NOW = 1_700_000_000_000
const H = 3600_000

describe('isClockBroken', () => {
  it('偏差 24h 是分界（含等于则算正常）', () => {
    expect(isClockBroken(NOW - 24 * H, NOW)).toBe(false)
    expect(isClockBroken(NOW - 24 * H - 1, NOW)).toBe(true)
    expect(isClockBroken(NOW + 24 * H + 1, NOW)).toBe(true)
  })
})

describe('effectiveUpdatedAt', () => {
  it('正常时钟用自己的 client_updated_at', () => {
    expect(effectiveUpdatedAt({ client_updated_at: NOW - H }, NOW)).toBe(NOW - H)
  })
  it('时钟异常改用服务器参考时刻（received_at 语义）', () => {
    // 降级只用于比较，不许覆写入参行上的 client_updated_at：effectiveUpdatedAt 必须是纯读、零副作用。
    const row = { client_updated_at: NOW + 30 * 24 * H }
    expect(effectiveUpdatedAt(row, NOW)).toBe(NOW)
    expect(row.client_updated_at).toBe(NOW + 30 * 24 * H)
    expect(effectiveUpdatedAt({ client_updated_at: NOW - 30 * 24 * H }, NOW)).toBe(NOW)
  })
  it('恰好 24h 仍在容忍带内，不改用参考时刻（边界含等于）', () => {
    expect(effectiveUpdatedAt({ client_updated_at: NOW + 24 * H }, NOW)).toBe(NOW + 24 * H)
    expect(effectiveUpdatedAt({ client_updated_at: NOW + 24 * H + 1 }, NOW)).toBe(NOW)
  })
})

describe('decidePush', () => {
  it('服务器无此行 → 接受', () => {
    expect(decidePush({ serverRow: null, incoming: { client_updated_at: NOW }, server_now: NOW })).toBe('accept')
  })
  it('服务器版本不比提交值新 → 接受（相等也算接受，客户端幂等重发）', () => {
    expect(decidePush({ serverRow: { effective_updated_at: NOW - 5 }, incoming: { client_updated_at: NOW }, server_now: NOW })).toBe('accept')
    expect(decidePush({ serverRow: { effective_updated_at: NOW }, incoming: { client_updated_at: NOW }, server_now: NOW })).toBe('accept')
  })
  it('服务器版本更新 → 拒绝', () => {
    expect(decidePush({ serverRow: { effective_updated_at: NOW + 1 }, incoming: { client_updated_at: NOW }, server_now: NOW })).toBe('reject')
  })
  it('时钟超前的设备不能永久压制别的设备：它的新写入被降级为服务器时刻', () => {
    // 服务器上是正常设备在 NOW 写入的行
    const serverRow = { effective_updated_at: NOW }
    // 坏时钟设备声称自己在 NOW + 100 天写了更新版本
    const r = decidePush({ serverRow, incoming: { client_updated_at: NOW + 100 * 24 * H }, server_now: NOW + H })
    expect(r).toBe('accept') // 降级后 effective = server_now，相等 → accept（真新写入应当生效）
    // 但同一台坏时钟设备拿旧时间戳来压制，会被拒
    expect(decidePush({ serverRow: { effective_updated_at: NOW + H }, incoming: { client_updated_at: NOW + 100 * 24 * H }, server_now: NOW })).toBe('reject')
  })
  it('降级值会被存成 effective_updated_at，下一轮比较用的就是它', () => {
    // 第一轮：坏时钟设备在 server_now = NOW 提交超前 100 天，服务器落库的是降级后的 NOW（不是它声称的那个值）
    const incoming = { client_updated_at: NOW + 100 * 24 * H }
    const stored = effectiveUpdatedAt(incoming, NOW)
    expect(stored).toBe(NOW)
    // 第二轮：正常设备在 NOW + H 的真实新写入必须赢得该行，超前时钟不会变成永久压制
    expect(decidePush({ serverRow: { effective_updated_at: stored }, incoming: { client_updated_at: NOW + H }, server_now: NOW + 2 * H })).toBe('accept')
    // 反向：正常设备更早的写入仍判负 —— 降级只是把基准拉回服务器时刻，不是把该行压成最小值
    expect(decidePush({ serverRow: { effective_updated_at: stored }, incoming: { client_updated_at: NOW - H }, server_now: NOW })).toBe('reject')
  })
})

describe('shouldApplyRemote / shouldLogConflict', () => {
  it('本地非脏 → 覆盖', () => {
    expect(shouldApplyRemote({ _dirty: 0 }, {})).toBe(true)
    expect(shouldApplyRemote(undefined, {})).toBe(true)
  })
  it('本地脏 → 保持，不覆盖', () => {
    expect(shouldApplyRemote({ _dirty: 1 }, {})).toBe(false)
  })
  it('判定只看本地脏标记，远端行内容不参与（本地脏 + 远端干净仍不覆盖）', () => {
    expect(shouldApplyRemote({ _dirty: 1 }, { _dirty: 0 })).toBe(false)
    expect(shouldApplyRemote({ _dirty: 0 }, { _dirty: 1 })).toBe(true)
  })
  it('脏行遇到远端行才记冲突', () => {
    expect(shouldLogConflict({ _dirty: 1 })).toBe(true)
    expect(shouldLogConflict({ _dirty: 0 })).toBe(false)
  })
  it('本地不存在该行 → 不算冲突，直接落库', () => {
    expect(shouldLogConflict(undefined)).toBe(false)
  })
})
