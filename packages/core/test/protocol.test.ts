import { describe, it, expect } from 'vitest'
import {
  MAX_BATCH, MAX_PAGE, CLOCK_SKEW_MS, SNAPSHOT_COMPACT_AT,
  rowFromWire, stripLocal, stripServerOnly, SyncApiError,
} from '../src/sync/protocol.js'
import { validateTaskTag } from '../src/validation.js'
import { mkTask } from './helpers/adapter-factory.js'

describe('协议常量（逐字对齐 spec §6）', () => {
  it('硬数字不得改动', () => {
    expect(MAX_BATCH).toBe(500)
    expect(MAX_PAGE).toBe(1000)
    expect(CLOCK_SKEW_MS).toBe(24 * 3600_000)
    expect(SNAPSHOT_COMPACT_AT).toBe(5000)
  })
})

describe('stripLocal', () => {
  it('不把本地专用列发给服务器', () => {
    const out = stripLocal({ id: 'x', _dirty: 1, _seq: 9, title: 'a' })
    expect(out).toEqual({ id: 'x', title: 'a' })
  })
  it('不修改入参：调用方还持有同一行的引用（R17 对泛型签名的附加要求）', () => {
    const row = { id: 'x', _dirty: 1, _seq: 9, title: 'a' }
    const out = stripLocal(row)
    expect(out).not.toBe(row)
    expect(row).toEqual({ id: 'x', _dirty: 1, _seq: 9, title: 'a' })
  })
  it('收得住真正的 Row：interface 联合没有隐式索引签名，入参类型不能是 Record（交接项 H1）', () => {
    // 这一条的**主要**牙齿在编译期：签名还是 `Record<string, unknown>` 时这里根本过不了 tsc。
    // 运行时再钉一次：两列本地列确实被剔掉，业务列一个不少。
    const wired = stripLocal(mkTask('t1', { _dirty: 1, _seq: 7 }))
    expect(Object.keys(wired)).not.toContain('_dirty')
    expect(Object.keys(wired)).not.toContain('_seq')
    expect(wired['title']).toBe('任务')
    expect(wired['id']).toBe('t1')
  })
})

describe('stripServerOnly / rowFromWire', () => {
  it('服务器独占列在落库前被剥掉（本地库没有这一列，写进去就是 no such column）', () => {
    const row = { id: 't1', title: 'a', rev: 3, effective_updated_at: 1_000 }
    const out = stripServerOnly(row)
    expect(out).toEqual({ id: 't1', title: 'a', rev: 3 })
    expect(row).toEqual({ id: 't1', title: 'a', rev: 3, effective_updated_at: 1_000 })
  })
  it('rowFromWire 只收窄类型：不校验、不复制字段（协议 → 存储的唯一收窄点）', () => {
    const wire = { id: 't1', user_id: 'u1', rev: 3, client_updated_at: 1, updated_at: 1, deleted_at: null }
    expect(rowFromWire(wire)).toBe(wire)
  })
})

describe('task_tags 复合键', () => {
  const t = '018f0000-0000-7000-8000-000000000001'
  const g = '018f0000-0000-7000-8000-000000000002'
  it('id = "task|tag" 是合法的', () => {
    const r = validateTaskTag({ id: `${t}|${g}`, user_id: 'u1', client_updated_at: 1, task_id: t, tag_id: g })
    expect(r.ok).toBe(true)
  })
  it('裸 UUID 的 id 仍然被拒（防手滑）', () => {
    expect(validateTaskTag({ id: t, user_id: 'u1', client_updated_at: 1, task_id: t, tag_id: g }).ok).toBe(false)
  })
  it('task_id 与 tag_id 拼出的 id 不一致时拒绝（防串）', () => {
    expect(validateTaskTag({ id: `${t}|${t}`, user_id: 'u1', client_updated_at: 1, task_id: t, tag_id: g }).ok).toBe(false)
  })
})

describe('SyncApiError', () => {
  it('携带状态码与子码，客户端按 code 分支而不是按 status', () => {
    const e = new SyncApiError(413, 'QUOTA_EXCEEDED', '超出配额', { usage: 20001 })
    expect(e.status).toBe(413)
    expect(e.code).toBe('QUOTA_EXCEEDED')
    expect(e).toBeInstanceOf(Error)
    expect(e.detail).toEqual({ usage: 20001 })
  })
  it('413 的两个语义必须各带各的子码（BATCH_TOO_LARGE 重切批次 / QUOTA_EXCEEDED 停手）', () => {
    // 这一分裂是对 spec 的故意修正：同一个 HTTP 413 底下藏着两种控制流，
    // Task 11 只许按 code 分支，不许按 status、更不许匹配中文文案。
    const batch = new SyncApiError(413, 'BATCH_TOO_LARGE', '单批行数超过上限')
    const quota = new SyncApiError(413, 'QUOTA_EXCEEDED', '超出配额')
    expect(batch.code).toBe('BATCH_TOO_LARGE')
    expect(quota.code).toBe('QUOTA_EXCEEDED')
    expect(batch.code).not.toBe(quota.code)
    expect(batch.name).toBe('SyncApiError')
  })
  it('包装底层失败时不许把原因弄丢（H4：第 5 个参数透传 ErrorOptions.cause）', () => {
    // 与 storage/adapter.ts 对 AdapterError.cause 的同一条要求对齐：Task 11/12 把 fetch 或
    // 驱动层的失败换成协议错误时，排查要看的是 cause，不是那句给人看的中文。
    const reason = new Error('ECONNRESET')
    const e = new SyncApiError(0, 'SERVER', '无法连接服务器', undefined, { cause: reason })
    expect(e.cause).toBe(reason)
    expect(e.status).toBe(0)
    expect(e.detail).toBeUndefined()
    // 不给 options 时 cause 保持 undefined：第 5 个参数是可选的，不是必填的形状变化。
    expect(new SyncApiError(401, 'AUTH_EXPIRED', '会话已失效').cause).toBeUndefined()
  })
})

describe('根导出（R15）', () => {
  it('server/web 从 @tupor/core 根入口就能拿到 wire 类型与常量', async () => {
    // 走动态 import 而不是顶层 import：这条测的是"根 index 有没有 re-export"，
    // 顶层 import 拼错了名字会直接在编译期炸，看不出"名字在根入口可见"这件事。
    const root = await import('../src/index.js')
    expect(root.MAX_BATCH).toBe(500)
    expect(root.SNAPSHOT_COMPACT_AT).toBe(5000)
    expect(typeof root.stripLocal).toBe('function')
    expect(typeof root.rowFromWire).toBe('function')
    expect(new root.SyncApiError(413, 'QUOTA_EXCEEDED', '超出配额').code).toBe('QUOTA_EXCEEDED')
    // lww 判定与 protocol 常量必须同时可见（Task 19 两端各取一份）
    expect(typeof root.decidePush).toBe('function')
  })
})
