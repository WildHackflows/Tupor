import { clean } from '@tupor/core'
import type { Db } from './items.js'

/** 用户自定义 SMTP 的一行（`user_smtp_settings`）。密码只以密文列出现，明文绝不进这个类型。 */
export interface UserSmtpRow {
  user_id: string
  host: string
  port: number
  secure: number
  username: string | null
  password_enc: string | null
  from_addr: string
  updated_at: number
}

const COLS = 'user_id, host, port, secure, username, password_enc, from_addr, updated_at'

export function getSmtpSettings(db: Db, userId: string): UserSmtpRow | null {
  return db.prepare<[string], UserSmtpRow>(
    `SELECT ${COLS} FROM user_smtp_settings WHERE user_id = ?`,
  ).get(userId) ?? null
}

export function upsertSmtpSettings(db: Db, input: {
  userId: string
  host: string
  port: number
  secure: boolean
  username: string | null
  passwordEnc: string | null
  from: string
  now: number
}): void {
  db.prepare(
    `INSERT INTO user_smtp_settings (user_id, host, port, secure, username, password_enc, from_addr, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       host = excluded.host, port = excluded.port, secure = excluded.secure,
       username = excluded.username, password_enc = excluded.password_enc,
       from_addr = excluded.from_addr, updated_at = excluded.updated_at`,
  ).run(
    input.userId, clean(input.host, 255), input.port, input.secure ? 1 : 0,
    input.username === null ? null : clean(input.username, 255),
    input.passwordEnc, input.from.trim().slice(0, 255), input.now,
  )
}

export function deleteSmtpSettings(db: Db, userId: string): number {
  return db.prepare<[string]>(`DELETE FROM user_smtp_settings WHERE user_id = ?`).run(userId).changes
}

export function emailOfUser(db: Db, userId: string): string | null {
  const row = db.prepare<[string], { email: string | null }>(
    `SELECT email FROM users WHERE id = ?`,
  ).get(userId)
  return row?.email ?? null
}
