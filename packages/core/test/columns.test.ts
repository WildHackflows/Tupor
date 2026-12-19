import { describe, it, expect } from 'vitest'
import { SYNCED_TABLES, ALLOWED_COLUMNS, LOCAL_COLUMNS, REV_LOCAL_UNSET, type RowBase } from '../src/columns.js'

describe('列白名单', () => {
  it('每张同步表都含共有列', () => {
    for (const t of SYNCED_TABLES) {
      const cols = ALLOWED_COLUMNS[t]
      for (const c of ['id', 'user_id', 'rev', 'client_updated_at', 'updated_at', 'deleted_at']) {
        expect(cols, `${t}.${c}`).toContain(c)
      }
    }
  })
  it('白名单不含本地专用列，防客户端注入 _dirty/_seq', () => {
    for (const t of SYNCED_TABLES) {
      for (const c of LOCAL_COLUMNS) expect(ALLOWED_COLUMNS[t]).not.toContain(c)
    }
  })
  it('白名单不含服务器独占列 effective_updated_at', () => {
    for (const t of SYNCED_TABLES) expect(ALLOWED_COLUMNS[t]).not.toContain('effective_updated_at')
  })
  it('本地新行的 rev 约定为 0', () => {
    expect(REV_LOCAL_UNSET).toBe(0)
    const r = { id: 'a', user_id: 'u', rev: REV_LOCAL_UNSET, client_updated_at: 1, updated_at: 1, deleted_at: null } satisfies RowBase
    expect(r.rev).toBe(0)
  })
})
