#!/usr/bin/env node
// 冒烟：验证本机 Node 能加载 better-sqlite3 并执行建表/写入/显式事务/PRAGMA user_version，
// 避免后面 30 多个任务踩在坏环境上。用临时文件库而不是 :memory:，因为内存库永远不会启用 WAL。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { createRequire } from 'node:module'

const [major] = process.versions.node.split('.').map(Number)
assert.ok(major >= 22, `Node 需 >= 22，当前 ${process.versions.node}`)

const dir = mkdtempSync(join(tmpdir(), 'tupor-native-'))
const file = join(dir, 'smoke.sqlite')
const db = new Database(file)
try {
  db.pragma('journal_mode = WAL')
  assert.equal(db.pragma('journal_mode', { simple: true }), 'wal', 'WAL 没真正生效')
  db.pragma('foreign_keys = ON')

  db.exec(`CREATE TABLE t (id TEXT PRIMARY KEY, rev INTEGER NOT NULL)`)
  db.prepare(`INSERT INTO t VALUES ('a', 1)`).run()
  const row = db.prepare(`SELECT rev FROM t WHERE id = ?`).get('a')
  assert.ok(row, '插入的行读不回来，原生模块状态不可信')
  assert.equal(row.rev, 1)

  // 显式 BEGIN/COMMIT：服务端与客户端适配器都依赖这种写法能跨 await 使用
  db.exec('BEGIN')
  db.prepare(`INSERT INTO t VALUES ('b', 2)`).run()
  db.exec('COMMIT')
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM t`).get().c, 2)
  db.exec('BEGIN')
  db.prepare(`INSERT INTO t VALUES ('c', 3)`).run()
  db.exec('ROLLBACK')
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM t`).get().c, 2, '回滚没生效')

  db.pragma('user_version = 7')
  assert.equal(db.pragma('user_version', { simple: true }), 7, '迁移用的 user_version 不可写')

  const addon = createRequire(import.meta.url)('../node_modules/better-sqlite3/package.json').version
  console.log(`OK  node=${process.versions.node} better-sqlite3=${addon} sqlite=${db.prepare('SELECT sqlite_version() v').get().v} wal=on`)
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}
