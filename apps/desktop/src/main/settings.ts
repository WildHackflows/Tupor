import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * 桌面自己的设置（计划 Task 10）。一份 `settings.json`，读—改—写**整份**。
 *
 * 为什么整份写而不是各写各的键：分文件会漂（改了 A 忘了 B），分键写则要读—改—写同一个文件，
 * 而"只写变化的那一格"这种实现的典型事故是并发下把别的格覆盖成缺省 —— 用户改过的
 * 「关闭时最小化到托盘」就这样无声消失。判据在 `settings.test.ts` 的「其余格保留」那条。
 *
 * 环境变量是**优先级最高的一档**（`TUPO_API_BASE` 等）：冒烟与本机联调要靠它指到临时端口，
 * 用户能改的那一份在设置页。两档的先后只在 `resolveSettings()` 里判一次。
 */
export interface Settings {
  /** 开机自启。缺省**关**：改用户机器的启动项必须由他明确点一次（spec R-P2-7、§2 M11）。 */
  openAtLogin: boolean
  /** 关闭按钮=最小化到托盘（不是退出）。 */
  minimizeToTray: boolean
  /** Electron accelerator 形状；被占用时界面要说得出那句话（spec R-P2-6）。 */
  shortcut: string
  /** 空串 = 用内置缺省。三枚 origin 都是"不带 path 的 http(s) origin"。 */
  apiBase: string
  ssoBase: string
  webOrigin: string
}

export const DEFAULT_SETTINGS: Settings = {
  openAtLogin: false,
  minimizeToTray: true,
  shortcut: 'CommandOrControl+Alt+N',
  apiBase: '',
  ssoBase: '',
  webOrigin: '',
}

export interface SettingsIo {
  exists: (file: string) => boolean
  read: (file: string) => string
  write: (file: string, text: string) => void
}

export interface SettingsDeps {
  file: string
  io?: SettingsIo
  log: (message: string) => void
  env?: Readonly<Record<string, string | undefined>>
}

const fileIo: SettingsIo = {
  exists: (f) => existsSync(f),
  read: (f) => readFileSync(f, 'utf-8'),
  write: (f, text) => {
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, text)
  },
}

const isBool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback)

/**
 * 形状检查**只挡一眼是垃圾的那几种**（空、以 `+` 收尾、连续的 `++`、超长、含非法字符）。
 *
 * 为什么不自定义一份 accelerator 文法：2026-10-05 在 Electron 44 上实测（spec §2 M22），
 * `Ctrl+Alt+N` 与 `Ctrl+Plus` 都注册得起来，而官方文档只列 `Control`、也没有 `Plus` ——
 * 自己写白名单一定会把合法写法判死，症状是"用户在设置页改了、界面说成功了、下次启动悄悄回到缺省"。
 * 真正的判据是注册那一刻：`main.ts` 里注册失败会回落到旧的组合键并把这句话显示给用户。
 */
const ACCELERATOR_JUNK = /(\+\+|^\s*$|\+$|\s{2,})/

const isAccelerator = (v: unknown, fallback: string): string => {
  if (typeof v !== 'string') return fallback
  const one = v.trim()
  if (one === '' || one.length > 64 || ACCELERATOR_JUNK.test(one) || !/^[\w+ -]+$/.test(one)) return fallback
  return one
}

/** 只收"协议 + 主机 + 端口"那一种 URL：带 path 会让反代的拼接有两种语义（spec Task 10 Step 1）。 */
const originOf = (v: unknown): string => {
  if (typeof v !== 'string') return ''
  const one = v.trim().replace(/\/+$/, '')
  if (one === '') return ''
  try {
    const u = new URL(one)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return ''
    // `new URL('http://a/b/c').origin` 会把 path 剪掉；这里要求**进来时就没有 path**，
    // 否则"指到 /api 那层"这种写法会被静默改写，用户看不出来自己配错了。
    return u.pathname === '/' || u.pathname === '' ? u.origin : ''
  } catch {
    return ''
  }
}

const pick = (raw: Record<string, unknown>, key: keyof Settings): string | boolean => {
  const v = raw[key]
  if (key === 'openAtLogin' || key === 'minimizeToTray') return isBool(v, DEFAULT_SETTINGS[key] as boolean)
  if (key === 'shortcut') return isAccelerator(v, DEFAULT_SETTINGS.shortcut)
  return typeof v === 'string' ? v : ''
}

/** 坏文件（不是 JSON / 不是对象 / 数组）一律回落缺省 + 一句中文，且**不动那份文件**：那是用户的手写内容。 */
export function loadSettings(deps: SettingsDeps): Settings {
  const io = deps.io ?? fileIo
  const base: Settings = { ...DEFAULT_SETTINGS }
  if (!io.exists(deps.file)) return base
  let parsed: unknown
  try {
    parsed = JSON.parse(io.read(deps.file))
  } catch (e) {
    deps.log(`桌面设置读不出来（${String(e instanceof Error ? e.message : e)}），本次按缺省值起，文件保留原样。`)
    return base
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    deps.log('桌面设置不是对象，本次按缺省值起，文件保留原样。')
    return base
  }
  const raw = parsed as Record<string, unknown>
  return {
    openAtLogin: isBool(raw.openAtLogin, base.openAtLogin),
    minimizeToTray: isBool(raw.minimizeToTray, base.minimizeToTray),
    shortcut: String(pick(raw, 'shortcut')),
    apiBase: originOf(raw.apiBase ?? ''),
    ssoBase: originOf(raw.ssoBase ?? ''),
    webOrigin: originOf(raw.webOrigin ?? ''),
  }
}

/**
 * 写之前把非法值摘掉：**非法的那一格不改掉已有的值**。
 * 空串是"清空这一档、回到内置缺省"的合法写法，与"写错了"必须分得开：
 * 前者原样收下，后者整格丢掉（症状差别很大 —— 收下来的话下一次启动会静默回到缺省端口）。
 */
const sanitizePatch = (current: Settings, patch: Partial<Settings>): Partial<Settings> => {
  const next: Partial<Settings> = {}
  if (typeof patch.openAtLogin === 'boolean') next.openAtLogin = patch.openAtLogin
  if (typeof patch.minimizeToTray === 'boolean') next.minimizeToTray = patch.minimizeToTray
  if (patch.shortcut !== undefined) next.shortcut = isAccelerator(patch.shortcut, current.shortcut)
  for (const key of ['apiBase', 'ssoBase', 'webOrigin'] as const) {
    const raw = patch[key]
    if (raw === undefined) continue
    if (typeof raw !== 'string') continue
    if (raw.trim() === '') {
      next[key] = ''
      continue
    }
    const one = originOf(raw)
    if (one !== '') next[key] = one
  }
  return next
}

/** 整份读—改—写：拿当前盘上的值打底，只覆盖传进来的那几格。 */
export function writeSetting(deps: SettingsDeps, patch: Partial<Settings>): Settings {
  const io = deps.io ?? fileIo
  // 打底那份**不许**再走一遍留痕：写盘时"文件本来就读不出来"这件事已经在 loadSettings 说过一次了。
  const current = loadSettings({ file: deps.file, io, log: () => undefined, env: {} })
  const next: Settings = { ...current, ...sanitizePatch(current, patch) }
  try {
    io.write(deps.file, `${JSON.stringify(next, null, 2)}\n`)
  } catch (e) {
    deps.log(`桌面设置写不进去（${String(e instanceof Error ? e.message : e)}），本次的改动只在当前进程里有效。`)
  }
  return next
}

/**
 * 三档优先级：**环境变量 > settings.json > 内置缺省**。
 * 冒烟与本机联调靠前者指到临时端口，用户改的那一份靠设置页，缺省保证裸装也能起得来。
 */
export function resolveSettings(deps: SettingsDeps): Settings {
  const loaded = loadSettings(deps)
  const env = deps.env ?? process.env
  const fromEnv = (name: string): string => {
    const v = originOf(env[name] ?? '')
    return v === '' ? '' : v
  }
  return {
    ...loaded,
    apiBase: fromEnv('TUPO_API_BASE') || loaded.apiBase,
    ssoBase: fromEnv('TUPO_SSO_BASE') || loaded.ssoBase,
    webOrigin: fromEnv('TUPO_WEB_ORIGIN') || loaded.webOrigin,
  }
}
