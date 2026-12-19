import { describe, expect, it } from 'vitest'
import {
  PENDING_LOGIN_TTL_MS, createPendingLogin, type PendingLoginIo,
} from '../src/main/pending-login.js'

/** 内存 io：只记录"文件里现在是什么"，不碰盘。 */
const memIo = (): PendingLoginIo & { file: Map<string, string>; removed: number } => {
  const file = new Map<string, string>()
  let removed = 0
  return {
    file,
    get removed() {
      return removed
    },
    exists: (f) => file.has(f),
    read: (f) => file.get(f) ?? '',
    write: (f, text) => {
      file.set(f, text)
    },
    remove: (f) => {
      removed += 1
      file.delete(f)
    },
  }
}

const FILE = 'C:/appdata/tupor/pending-login.json'
const T0 = 1_700_000_000_000

describe('待完成的登录编号（P2 Task 9）', () => {
  it('存进去、读一次就作废（比对只值一次）', () => {
    const io = memIo()
    const p = createPendingLogin({ file: FILE, io, now: () => T0 })
    p.save('nonce-1')
    expect(io.file.has(FILE)).toBe(true)
    expect(p.take()).toBe('nonce-1')
    expect(io.file.has(FILE), '一次比对之后还留着，同一个编号还能再试一次').toBe(false)
    expect(p.take(), '第二读取仍应给 null').toBeNull()
  })

  it('超过 10 分钟的编号作废，并给一句人话', () => {
    const io = memIo()
    const logs: string[] = []
    const p = createPendingLogin({ file: FILE, io, now: () => T0, log: (m) => logs.push(m) })
    p.save('stale')
    const later = T0 + PENDING_LOGIN_TTL_MS + 1
    expect(p.take(later)).toBeNull()
    expect(logs.join('\n')).toMatch(/10 分钟/)
    expect(io.file.has(FILE)).toBe(false)
  })

  it('坏 JSON / 形状不对 → 当作没有，且不把坏文件留在盘上', () => {
    for (const bad of ['{', 'null', '[]', '{"nonce":""}', '{"nonce":"x","at":"y"}']) {
      const io = memIo()
      io.file.set(FILE, bad)
      const logs: string[] = []
      const p = createPendingLogin({ file: FILE, io, log: (m) => logs.push(m) })
      expect(p.take(), bad).toBeNull()
      expect(logs.length, bad).toBeGreaterThan(0)
    }
  })

  it('peek 不消费；clear 之后既读不到也不报错', () => {
    const io = memIo()
    const p = createPendingLogin({ file: FILE, io, now: () => T0 })
    p.save('n')
    expect(p.peek()).toBe('n')
    expect(p.peek()).toBe('n')
    p.clear()
    expect(p.peek()).toBeNull()
    p.clear()
  })

  it('写失败不抛（这一趟还能在内存里走完），但留一句中文', () => {
    const logs: string[] = []
    const io: PendingLoginIo = {
      exists: () => false,
      read: () => '',
      write: () => {
        throw new Error('磁盘满了')
      },
      remove: () => undefined,
    }
    const p = createPendingLogin({ file: FILE, io, log: (m) => logs.push(m) })
    expect(() => p.save('n')).not.toThrow()
    expect(logs.join('\n')).toMatch(/存不下来/)
  })
})
