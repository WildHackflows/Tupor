import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

/**
 * 用户 SMTP 密码的落库加密（2026-11-08）。
 *
 * 为什么用 AES-256-GCM：密码要能被服务器还原出来交给 SMTP（不是校验哈希），所以必须是可逆加密；
 * GCM 同时给完整性校验，密文被改动会在解密时抛错，而不是把一段垃圾当密码去登录。
 *
 * 密钥从 `JWT_SECRET` 派生（`sha256("tupor-smtp:" + jwtSecret)`）：部署方只需要守住一枚已有的
 * 进程密钥，不必再引入第三枚环境变量；换 `JWT_SECRET` 会让已存的 SMTP 密码解不开 ——
 * 这是有意的：换主密钥就该重新填一次 SMTP 密码，而不是让旧密文继续可用。
 *
 * 存储格式：`base64(iv[12] || tag[16] || ciphertext)`。
 */
const PREFIX = 'tupor-smtp:'

function keyOf(jwtSecret: string): Buffer {
  return createHash('sha256').update(PREFIX + jwtSecret).digest()
}

export function encryptSmtpPassword(plain: string, jwtSecret: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', keyOf(jwtSecret), iv)
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, enc]).toString('base64')
}

/** 解不开（换过 JWT_SECRET、密文损坏）返回 `null`：调用方据此当作"没有可用密码"，不崩。 */
export function decryptSmtpPassword(stored: string, jwtSecret: string): string | null {
  try {
    const buf = Buffer.from(stored, 'base64')
    if (buf.length < 12 + 16) return null
    const iv = buf.subarray(0, 12)
    const tag = buf.subarray(12, 28)
    const enc = buf.subarray(28)
    const decipher = createDecipheriv('aes-256-gcm', keyOf(jwtSecret), iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}
