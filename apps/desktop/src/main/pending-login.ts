import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * 桌面端"这一趟登录是我发起的"那一枚编号的落点（P2 Task 9 / 与 P3 的 R-P3-W 同一口径）。
 *
 * 为什么单独落一份文件而不是只放内存：用户点完登录之后，这一趟可能要走系统浏览器几十秒，
 * 期间应用被关掉、被 Windows 休眠唤醒、或被用户自己关掉再打开都很正常。编号只活 10 分钟，
 * 但"回来时还认得这一趟"是深链登录能不能成立的关键 —— 内存版会让那条路在重启后必然失败。
 *
 * 它不是密钥：一次一换、只在本机、只用来把"我发出去的那一趟"和"别人塞进来的深链"分开。
 * 所以明文落盘是可接受的（与 Keystore 里那份 pending 同一性质）。
 *
 * 坏文件/过期一律当作"没有"：把用户挡在登录页一次，比让一份陈旧编号继续可用安全。
 */
export interface PendingLoginIo {
  exists: (file: string) => boolean
  read: (file: string) => string
  write: (file: string, text: string) => void
  remove: (file: string) => void
}

export interface PendingLoginDeps {
  file: string
  io?: PendingLoginIo
  now?: () => number
  log?: (message: string) => void
}

export interface PendingLogin {
  save: (nonce: string) => void
  /** 读一次并作废（比对只值一次；认不出就整趟重来 —— fail closed）。 */
  take: (now?: number) => string | null
  peek: () => string | null
  clear: () => void
}

/** 与服务器 `native-state.ts` 的 TTL 同一档：登录这一跳的正常耗时是秒级，10 分钟是宽限。 */
export const PENDING_LOGIN_TTL_MS = 10 * 60_000

const fileIo: PendingLoginIo = {
  exists: (f) => existsSync(f),
  read: (f) => readFileSync(f, 'utf-8'),
  write: (f, text) => {
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, text)
  },
  remove: (f) => rmSync(f, { force: true }),
}

interface Stored {
  nonce: string
  at: number
}

/** 形状检查只做"能不能用"：非空字符串 + 有限时间戳。别在这里加编号文法（服务器那一侧才是执法处）。 */
function parse(raw: string): Stored | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const o = parsed as Record<string, unknown>
  if (typeof o.nonce !== 'string' || o.nonce === '') return null
  if (typeof o.at !== 'number' || !Number.isFinite(o.at) || o.at <= 0) return null
  return { nonce: o.nonce, at: o.at }
}

export function createPendingLogin(deps: PendingLoginDeps): PendingLogin {
  const io = deps.io ?? fileIo
  const now = deps.now ?? Date.now
  const log = deps.log ?? (() => undefined)

  const readStored = (): Stored | null => {
    if (!io.exists(deps.file)) return null
    let raw: string
    try {
      raw = io.read(deps.file)
    } catch (e) {
      log(`待完成的登录编号读不出来（${String(e instanceof Error ? e.message : e)}），本次按没发起过处理。`)
      return null
    }
    const stored = parse(raw)
    if (stored === null) {
      log('待完成的登录编号形状不对，已丢弃并作废这一趟。')
      return null
    }
    return stored
  }

  const clear = (): void => {
    try {
      if (io.exists(deps.file)) io.remove(deps.file)
    } catch (e) {
      log(`待完成的登录编号删不掉（${String(e instanceof Error ? e.message : e)}）：下一趟仍会覆盖它。`)
    }
  }

  return {
    save: (nonce: string) => {
      try {
        io.write(deps.file, JSON.stringify({ nonce, at: now() }))
      } catch (e) {
        // 写不进去不是"登录失败"：内存里仍能走完这一趟，只是应用被关掉之后认不回来。
        log(`待完成的登录编号存不下来（${String(e instanceof Error ? e.message : e)}）：这一趟要一次走完。`)
      }
    },
    take: (at: number = now()) => {
      const stored = readStored()
      // 无论认不认得出，这一枚都作废：留着重试等于把一次比对变成无限次。
      clear()
      if (stored === null) return null
      if (at - stored.at > PENDING_LOGIN_TTL_MS) {
        log('这一趟登录放得太久了（超过 10 分钟），已作废；回到应用重新点一次登录即可。')
        return null
      }
      return stored.nonce
    },
    peek: () => readStored()?.nonce ?? null,
    clear,
  }
}
