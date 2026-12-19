import { Router, type Request, type Response } from 'express'
import type { AppDeps } from '../app.js'
import { deleteSmtpSettings, emailOfUser, getSmtpSettings, upsertSmtpSettings } from '../repos/smtp.js'
import { encryptSmtpPassword, decryptSmtpPassword } from '../services/smtp-secret.js'
import { loadSmtpTransport } from '../services/mail-transport.js'

/**
 * 用户自定义 SMTP（2026-11-08）。挂在 `/api/me/smtp`，全部在 `requireAuth` 之后。
 *
 * 三条纪律：
 * 1. 密码**只进不出**：GET 只回 `hasPassword`；PUT 空密码 = 保留旧密码；日志/错误体不出现密码。
 * 2. 落库是 AES-256-GCM 密文（`smtp-secret.ts`），换 `JWT_SECRET` 会让旧密文解不开 ——
 *    这是有意的，换主密钥后请重新填一次 SMTP 密码。
 * 3. 测试信走和提醒同一条 `loadSmtpTransport`，不在路由里另建一套 SMTP 客户端。
 */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
/** 允许 `显示名 <addr@example.com>`；校验的是尖括号里的地址，存的是整串（nodemailer 认这种形状）。 */
function isEmailAddress(v: string): boolean {
  const m = /<([^>]+)>/.exec(v)
  return EMAIL_SHAPE.test((m?.[1] ?? v).trim())
}

type FailCode = 'INVALID_ROW' | 'SERVER'

const fail = (res: Response, status: number, code: FailCode, message: string): void => {
  res.status(status).json({ error: { code, message } })
}

function bodyOf(req: Request): Record<string, unknown> {
  const b: unknown = req.body
  return typeof b === 'object' && b !== null && !Array.isArray(b) ? b as Record<string, unknown> : {}
}

function text(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

function portOf(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN
  return Number.isInteger(n) && n >= 1 && n <= 65_535 ? n : null
}

function redacted(row: ReturnType<typeof getSmtpSettings>): Record<string, unknown> {
  if (row === null) return { configured: false }
  return {
    configured: true,
    host: row.host,
    port: row.port,
    secure: row.secure === 1,
    username: row.username,
    from: row.from_addr,
    hasPassword: row.password_enc !== null,
  }
}

export function createSmtpRouter(deps: AppDeps): Router {
  const r = Router()
  const now = deps.now ?? Date.now

  r.get('/', (req: Request, res: Response) => {
    res.json(redacted(getSmtpSettings(deps.db, req.user!.id)))
  })

  r.put('/', (req: Request, res: Response) => {
    const body = bodyOf(req)
    const host = text(body.host, 255)
    const port = portOf(body.port)
    const from = text(body.from, 255)
    const username = text(body.username, 255)
    const password = typeof body.password === 'string' ? body.password : ''
    if (host === '') return void fail(res, 400, 'INVALID_ROW', 'SMTP 主机不能为空')
    if (port === null) return void fail(res, 400, 'INVALID_ROW', 'SMTP 端口必须是 1..65535 的整数')
    if (!isEmailAddress(from)) return void fail(res, 400, 'INVALID_ROW', '发件人必须是一个邮箱地址')
    if (username !== '' && password === '') {
      const old = getSmtpSettings(deps.db, req.user!.id)
      if (old?.password_enc === null || old === null) {
        return void fail(res, 400, 'INVALID_ROW', '填了用户名就必须填密码（或清空用户名用匿名中继）')
      }
    }
    const old = getSmtpSettings(deps.db, req.user!.id)
    // 用户名清空 = 改用匿名中继：旧密码必须一起清掉，否则 GET 还会说「有密码」。
    const passwordEnc = username === ''
      ? null
      : password !== ''
        ? encryptSmtpPassword(password, deps.config.jwtSecret)
        : old?.password_enc ?? null
    upsertSmtpSettings(deps.db, {
      userId: req.user!.id, host, port, secure: body.secure === true,
      username: username === '' ? null : username, passwordEnc, from, now: now(),
    })
    res.json(redacted(getSmtpSettings(deps.db, req.user!.id)))
  })

  r.delete('/', (req: Request, res: Response) => {
    const removed = deleteSmtpSettings(deps.db, req.user!.id)
    res.json({ ok: true, removed })
  })

  r.post('/test', async (req: Request, res: Response) => {
    const row = getSmtpSettings(deps.db, req.user!.id)
    if (row === null) return void fail(res, 400, 'INVALID_ROW', '还没有保存 SMTP 设置')
    const to = emailOfUser(deps.db, req.user!.id)
    if (to === null || to === '') return void fail(res, 400, 'INVALID_ROW', '这个账号没有邮箱，发不出测试信')
    const transport = await loadSmtpTransport({
      host: row.host, port: row.port, secure: row.secure === 1,
      user: row.username,
      pass: row.password_enc === null ? null : decryptSmtpPassword(row.password_enc, deps.config.jwtSecret),
      from: row.from_addr,
    })
    if (transport === null) {
      return void fail(res, 502, 'SERVER', '没装 nodemailer 或 SMTP 配置不可用，测试信没发出去')
    }
    try {
      await transport.send({
        from: row.from_addr, to,
        subject: '[Tupor] SMTP 测试',
        text: '这是一封 Tupor 的 SMTP 测试信。收到它说明你的发件配置可用。',
      })
      res.json({ ok: true, to })
    } catch (e: unknown) {
      fail(res, 502, 'SERVER', `测试信没发出去：${e instanceof Error ? e.message : String(e)}`)
    }
  })

  return r
}
