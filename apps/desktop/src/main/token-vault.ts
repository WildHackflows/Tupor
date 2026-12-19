import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * 会话凭据的存放处（计划 Task 7，spec R-P2-3）。
 *
 * 三条不可协商的形状：
 * ① **只有主进程读得到**。渲染进程发出的每个请求都经 `api-proxy.ts`，令牌在那里现取现用；
 *    preload 里没有这个模块，页面里也没有（spec §2 M7/M15 量的就是这条边界）。
 * ② **落盘是密文**。Windows 上 `safeStorage` 走 DPAPI；`isEncryptionAvailable()` 为假时**不落盘**，
 *    只在内存里留着 —— 把长效凭据写成明文是比"重启要重新登录"严重得多的事故。
 * ③ **冷启动异步灌一次，之后同步读**。`api-proxy` 在请求路径里不能 await 解密，
 *    这条口径来自 `packages/core/src/api/client.ts` 的 `authToken: () => string | null`（同步形状）。
 */

export interface Tokens {
  access: string
  refresh: string
  /** 绝对毫秒时刻：`Date.now() + expires_in * 1000`。AT 过期不是错误，401 那条路会去续。 */
  expiresAt: number
}

/** 加解密端口：生产是 safeStorage，测试是"ENC:" 前缀那种可断言的假实现。 */
export interface VaultCrypto {
  available: () => boolean
  encrypt: (plain: string) => Uint8Array
  decrypt: (bytes: Uint8Array) => string
}

export interface VaultIo {
  read: (file: string) => Uint8Array | null
  write: (file: string, bytes: Uint8Array) => void
  remove: (file: string) => void
}

export interface TokenVaultDeps {
  file: string
  crypto: VaultCrypto
  io: VaultIo
  /** 一切异常都走这里出：一句中文，不许冒出去打断启动。 */
  log: (message: string) => void
}

/** 磁盘格式带版本号：将来换加密方式或换字段时，旧文件必须走"读不懂就丢掉"那条分支，而不是崩。 */
const FILE_VERSION = 1

export interface TokenVault {
  /** 冷启动调用一次：读文件、解密、灌进内存镜像。坏文件删掉并留痕，返回 false。 */
  load: () => boolean
  save: (tokens: Tokens) => boolean
  /** 同步：请求路径上唯一允许的读法。 */
  accessToken: () => string | null
  refreshToken: () => string | null
  clear: () => void
  /** 内存镜像里是否已经有一份（测试与登录那一跳用它，不当控制流用）。 */
  has: () => boolean
}

const isTokens = (v: unknown): v is Tokens => {
  if (typeof v !== 'object' || v === null) return false
  const o = v as Record<string, unknown>
  return typeof o.access === 'string' && o.access !== '' && typeof o.refresh === 'string' && o.refresh !== '' && typeof o.expiresAt === 'number' && Number.isFinite(o.expiresAt)
}

const nodeIo: VaultIo = {
  read: (file) => (existsSync(file) ? new Uint8Array(readFileSync(file)) : null),
  // userData 目录是 Chromium 懒创建的：第一次落凭据时它可能还不存在（实测：冒烟里 /api/me 已经 200，
// 但 tokens.enc 没写出来，因为 ENOENT 被吞成了一句日志）。写之前把父目录立起来。
  write: (file, bytes) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, bytes)
  },
  remove: (file) => rmSync(file, { force: true }),
}

export const defaultIo: VaultIo = nodeIo

export function createTokenVault(deps: TokenVaultDeps): TokenVault {
  let mirror: Tokens | null = null

  const drop = (why: string): false => {
    mirror = null
    try {
      deps.io.remove(deps.file)
    } catch {
      // 删不掉只意味着下一次启动还会走一遍这条分支；不值得把启动弄失败，但必须留下话。
    }
    deps.log(`本地会话凭据读不出来（${why}），需要重新登录。已丢弃那份文件。`)
    return false
  }

  return {
    load() {
      const bytes = deps.io.read(deps.file)
      if (bytes === null) return true
      if (!deps.crypto.available()) return drop('这台机器上的加密不可用')
      let plain: string
      try {
        plain = deps.crypto.decrypt(bytes)
      } catch {
        return drop('解密失败')
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(plain) as unknown
      } catch {
        return drop('内容不是合法 JSON')
      }
      const bag = parsed as { v?: unknown; tokens?: unknown }
      if (bag.v !== FILE_VERSION) return drop(`版本不认识（${String(bag.v)}）`)
      if (!isTokens(bag.tokens)) return drop('字段形状不对')
      mirror = bag.tokens
      return true
    },
    save(tokens) {
      if (!isTokens(tokens)) {
        deps.log('收到的会话凭据形状不对，本次没有落盘。')
        return false
      }
      mirror = tokens
      if (!deps.crypto.available()) {
        deps.log('这台机器上的加密不可用，本次会话凭据只留在内存里，重启后需要重新登录。')
        return false
      }
      try {
        const bytes = deps.crypto.encrypt(JSON.stringify({ v: FILE_VERSION, tokens }))
        deps.io.write(deps.file, bytes)
        // 这一行是给"登录看着成功、重启要重登"那类现场留的：路径与字节数都在，排查时不必猜。
        deps.log(`凭据已写入 ${deps.file}（${String(bytes.byteLength)} 字节，密文）`)
        return true
      } catch (e) {
        deps.log(`凭据写盘失败（目标 ${deps.file}）：${String(e instanceof Error ? e.message : e)}，本次登录只在这台机器的内存里有效。`)
        return false
      }
    },
    accessToken: () => mirror?.access ?? null,
    refreshToken: () => mirror?.refresh ?? null,
    has: () => mirror !== null,
    clear() {
      mirror = null
      try {
        deps.io.remove(deps.file)
      } catch {
        // 删不掉的那一份在下一次 load() 里会因"内存已空"而没人读，最坏是多留一个孤儿文件。
      }
    },
  }
}
