import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, loadSettings, resolveSettings, writeSetting, type Settings, type SettingsIo } from '../src/main/settings.js'

/**
 * `settings.json` 的读—改—写（Task 10）。
 * 最要紧的一条是「整份写」：只写变化的那一格那种实现，典型事故是把用户改过的另一格覆盖成缺省。
 */
const memIo = (initial: Record<string, string> = {}): SettingsIo & { files: Record<string, string | undefined>; writes: number } => {
  const files: Record<string, string | undefined> = { ...initial }
  const self = { writes: 0 }
  return Object.assign(self, {
    files,
    exists: (f: string): boolean => files[f] !== undefined,
    read: (f: string): string => files[f] ?? '',
    write: (f: string, text: string): void => {
      self.writes++
      files[f] = text
    },
  })
}

const make = (io: SettingsIo, env: Record<string, string | undefined> = {}) => {
  const logs: string[] = []
  const deps = { file: 'S:/settings.json', io, log: (m: string) => logs.push(m), env }
  return { logs, deps }
}

describe('loadSettings：坏文件一律回落缺省，且不动那份文件', () => {
  it('文件不存在 = 直接给缺省，一句留痕都不该有', () => {
    const io = memIo()
    const { deps, logs } = make(io)
    expect(loadSettings(deps)).toEqual(DEFAULT_SETTINGS)
    expect(logs).toEqual([])
  })

  it('半截 JSON / 不是对象 / 数组 三种：回落缺省 + 留一句中文 + 一次都不写盘', () => {
    for (const text of ['{"minimizeToTray": ', 'not json at all', '[1,2,3]', '"字符串"', '42']) {
      const io = memIo({ 'S:/settings.json': text })
      const { deps, logs } = make(io)
      expect(loadSettings(deps), text).toEqual(DEFAULT_SETTINGS)
      expect(logs.some((l) => l.includes('缺省') || l.includes('不是对象')), text).toBe(true)
      expect(io.writes, text).toBe(0)
    }
  })

  it('单个键形状不对只回落那一格，别的照收', () => {
    const io = memIo({ 'S:/settings.json': JSON.stringify({ openAtLogin: 'yes', minimizeToTray: false, shortcut: 42, apiBase: 'https://api.test' }) })
    const { deps } = make(io)
    const got = loadSettings(deps)
    expect(got.openAtLogin).toBe(false)
    expect(got.minimizeToTray).toBe(false)
    expect(got.shortcut).toBe(DEFAULT_SETTINGS.shortcut)
    expect(got.apiBase).toBe('https://api.test')
  })
})

describe('三枚 origin 的形状', () => {
  it('尾部斜杠被剪掉；带 path 的直接拒（那种写法是配错了，不许被静默改写）', () => {
    const cases: Array<[string, string]> = [
      ['https://tupor.wildcreator.top/', 'https://tupor.wildcreator.top'],
      ['https://tupor.wildcreator.top/api', ''],
      ['http://127.0.0.1:4310', 'http://127.0.0.1:4310'],
      ['ftp://x.test', ''],
      ['app://tupor', ''],
      ['   ', ''],
    ]
    for (const [raw, want] of cases) {
      const io = memIo({ 'S:/settings.json': JSON.stringify({ apiBase: raw }) })
      const { deps } = make(io)
      expect(loadSettings(deps).apiBase, raw).toBe(want)
    }
  })

  it('环境变量优先于文件，两档都空就留空串（由 main 决定缺省）', () => {
    const io = memIo({ 'S:/settings.json': JSON.stringify({ apiBase: 'https://file.test', webOrigin: 'https://site.test' }) })
    const { deps } = make(io, { TUPO_API_BASE: 'http://127.0.0.1:5555' })
    const got = resolveSettings(deps)
    expect(got.apiBase).toBe('http://127.0.0.1:5555')
    expect(got.webOrigin).toBe('https://site.test')
  })

  it('环境变量写错形状时不让它生效，回落文件那一档（而不是把登录与反代弄坏）', () => {
    const io = memIo({ 'S:/settings.json': JSON.stringify({ ssoBase: 'https://account.test' }) })
    const { deps } = make(io, { TUPO_SSO_BASE: '不是个 URL' })
    expect(resolveSettings(deps).ssoBase).toBe('https://account.test')
  })
})

describe('writeSetting：读—改—写整份', () => {
  it('只改一格时，其余格必须保留（这是"整份写"的全部理由）', () => {
    const stored: Settings = { openAtLogin: false, minimizeToTray: true, shortcut: 'Alt+Space', apiBase: 'https://api.test', ssoBase: '', webOrigin: 'https://site.test' }
    const io = memIo({ 'S:/settings.json': JSON.stringify(stored) })
    const { deps } = make(io)
    const next = writeSetting(deps, { openAtLogin: true })
    expect(next.openAtLogin).toBe(true)
    expect(next.minimizeToTray).toBe(true)
    expect(next.shortcut).toBe('Alt+Space')
    expect(next.apiBase).toBe('https://api.test')
    expect(next.webOrigin).toBe('https://site.test')
    // 落盘的那一份必须读得回来，且与返回值一致（写坏文件 = 下一次启动悄悄回到缺省）
    expect(JSON.parse(io.files['S:/settings.json'] ?? 'null')).toEqual(next)
  })

  it('文件写不进去时不抛，只留一句中文，返回值仍是内存里那一份', () => {
    const io: SettingsIo = { exists: () => false, read: () => '', write: () => { throw new Error('EBUSY') } }
    const { deps, logs } = make(io)
    const next = writeSetting(deps, { minimizeToTray: false })
    expect(next.minimizeToTray).toBe(false)
    expect(logs.some((l) => l.includes('只在当前进程里有效'))).toBe(true)
  })

  it('一眼是垃圾的组合键不改掉已有的那一格；合法写法一律原样收下', () => {
    const io = memIo({ 'S:/settings.json': JSON.stringify({ shortcut: 'Ctrl+Alt+M' }) })
    const { deps } = make(io)
    // `Ctrl+Alt+M` 与 `Ctrl+Plus` 都在 Electron 44 上实测注册得起来（spec §2 M22），
    // 所以这里不许被自写文法判死；判死的结果是"设置页说成功了，下次启动悄悄回缺省"。
    expect(writeSetting(deps, { shortcut: '   ' }).shortcut).toBe('Ctrl+Alt+M')
    expect(writeSetting(deps, { shortcut: 'Alt+' }).shortcut).toBe('Ctrl+Alt+M')
    expect(writeSetting(deps, { shortcut: 'Ctrl++Alt+N' }).shortcut).toBe('Ctrl+Alt+M')
    expect(writeSetting(deps, { shortcut: 'Ctrl+Alt+Plus' }).shortcut).toBe('Ctrl+Alt+Plus')
    expect(writeSetting(deps, { shortcut: 'CommandOrControl+Alt+N' }).shortcut).toBe('CommandOrControl+Alt+N')
  })
})
