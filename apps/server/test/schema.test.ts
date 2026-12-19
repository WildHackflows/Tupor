import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { Database } from 'better-sqlite3'
import { ALLOWED_COLUMNS, SYNCED_TABLES } from '@tupor/core'
import { MIGRATIONS, migrate, openDb, QUOTA, TRASH_RETENTION_MS } from '../src/db/connection.js'
import { nextRev, writeRow } from '../src/repos/items.js'
import { startMockAuthCenter } from './helpers/mock-auth-center.js'
import { startTestServer } from './helpers/test-server.js'

// 行类型写在 prepare 的显式类型参数上（`prepare<[], T>(sql).all()`）：
// @types/better-sqlite3 的 Result 挂在 prepare 而不是 all/get 上，`all<T>()` 会撞 TS2558。
describe('表结构', () => {
  it('迁移幂等且 user_version 与 MIGRATIONS 长度一致', () => {
    const db = openDb(':memory:')
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length)
  })
  it('每张同步表都有共有列 + effective_updated_at，且没有本地专用列', () => {
    const db = openDb(':memory:')
    for (const t of SYNCED_TABLES) {
      const names = db.prepare<[], { name: string }>(`PRAGMA table_info(${t})`).all().map((c) => c.name)
      for (const c of [...ALLOWED_COLUMNS[t], 'effective_updated_at']) expect(names, `${t}.${c}`).toContain(c)
      // 时钟保护列只在服务器：不在客户端可写白名单里，客户端永远 push 不进它。
      expect(ALLOWED_COLUMNS[t], `${t}.effective_updated_at`).not.toContain('effective_updated_at')
      expect(names).not.toContain('_dirty')
      expect(names).not.toContain('_seq')
    }
  })
  it('task_tags 用复合主键 (task_id, tag_id)，id 唯一', () => {
    const db = openDb(':memory:')
    const pk = db.prepare<[], { name: string; pk: number }>('PRAGMA table_info(task_tags)').all().filter((c) => c.pk > 0)
    expect(pk.map((c) => c.name).sort()).toEqual(['tag_id', 'task_id'])
    db.prepare(`INSERT INTO users (id, username, role, timezone, created_at) VALUES ('u','u','user','UTC',1)`).run()
    const ins = db.prepare(`INSERT INTO task_tags (id,user_id,task_id,tag_id,rev,client_updated_at,updated_at,deleted_at,effective_updated_at)
      VALUES (?,?,?,?,1,1,1,NULL,1)`)
    ins.run('t1|g1', 'u', 't1', 'g1')
    expect(() => ins.run('t1|g1', 'u', 't1', 'g1')).toThrow()
    expect(() => ins.run('t1|g2', 'u', 't1', 'g2')).not.toThrow()
  })
  it('外键 ON DELETE CASCADE：删用户即删其全部任务', () => {
    const db = openDb(':memory:')
    db.prepare(`INSERT INTO users (id, username, role, timezone, created_at) VALUES ('u1','a','user','UTC',1)`).run()
    db.prepare(`INSERT INTO lists (id,user_id,name,color,icon,sort_order,archived_at,rev,client_updated_at,updated_at,deleted_at,effective_updated_at)
      VALUES ('l1','u1','W','#3366ff','list',0,NULL,1,1,1,NULL,1)`).run()
    db.prepare(`INSERT INTO tasks (id,user_id,list_id,parent_id,title,note,due_at,all_day,priority,done_at,sort_order,repeat_rule,repeat_from,rev,client_updated_at,updated_at,deleted_at,effective_updated_at)
      VALUES ('t1','u1','l1',NULL,'x','',NULL,1,0,NULL,1,NULL,NULL,1,1,1,NULL,1)`).run()
    db.prepare(`DELETE FROM users WHERE id = 'u1'`).run()
    expect(db.prepare<[], { c: number }>('SELECT COUNT(*) c FROM tasks').get()?.c).toBe(0)
  })
  it('索引齐备（spec §5 四个索引 + 标签名唯一）', () => {
    const db = openDb(':memory:')
    const idx = db.prepare<[], { name: string }>(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name IN ('tasks','lists','tags')`)
      .all().map((r) => r.name)
    expect(idx).toEqual(expect.arrayContaining(['idx_tasks_user_rev', 'idx_tasks_user_deleted_due', 'idx_tasks_user_parent', 'idx_lists_user_rev', 'uq_tags_user_name']))
  })
  it('配额与保留期逐字对齐 spec §5', () => {
    expect(QUOTA).toEqual({ tasks: 20000, lists: 1000, tags: 500 })
    expect(TRASH_RETENTION_MS).toBe(30 * 24 * 3600_000)
  })
})

/**
 * R23 —— 常设文件库用例。
 * 上面每条都开 `:memory:`，于是 WAL、`mkdirSync` 递归建目录、`busy_timeout`、以及最要紧的一条
 * "重开已存在的库不许重跑迁移"，此前只被一个用完即删的临时脚本覆盖过（脚本本身不该是验证的归宿）。
 * 这里用真实临时文件库把那四件事钉进 `npm test`，跑完清理临时目录。
 */
const TMP_DIRS: string[] = []

/** 独立临时目录（afterAll 统一清理），用来放真实库文件。 */
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tupor-schema-'))
  TMP_DIRS.push(dir)
  return dir
}

/** 临时目录下的库文件路径（父目录可以故意还不存在，用来验 openDb 会递归创建）。 */
const tempDbFile = (rel: string): string => path.join(tempDir(), rel)

afterAll(() => {
  for (const dir of TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true })
})

describe('文件库（真实临时 sqlite 文件）', () => {
  it('开库建目录、WAL/busy_timeout/外键生效、二次 migrate 不重跑、close 重开数据仍在', () => {
    const file = tempDbFile(path.join('nested', 'data', 'tupor.sqlite'))
    expect(fs.existsSync(path.dirname(file)), '开库前目录不该存在').toBe(false)

    const db = openDb(file)
    expect(fs.existsSync(path.dirname(file)), 'openDb 没递归创建 DATA_DIR').toBe(true)
    expect(fs.existsSync(file)).toBe(true)
    // PRAGMA journal_mode 返回结果行，得用 prepare<[], T>，不是 { simple: true }。
    expect(db.prepare<[], { journal_mode: string }>('PRAGMA journal_mode').get()?.journal_mode).toBe('wal')
    expect(db.pragma('busy_timeout', { simple: true })).toBe(5000)
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)

    // 第二次 migrate 必须原样返回同一版本号且不抛：抛了就说明它对老库文件重复建表。
    expect(() => migrate(db)).not.toThrow()
    expect(migrate(db)).toBe(MIGRATIONS.length)

    db.prepare(`INSERT INTO users (id, username, role, timezone, created_at) VALUES ('u1','a','user','UTC',1)`).run()
    db.close()

    // 重开同一个文件：数据仍在，且 openDb 自己也没重跑迁移（否则这一步就撞 "table users already exists"）。
    const again = openDb(file)
    expect(again.prepare<[], { c: number }>('SELECT COUNT(*) c FROM users').get()?.c).toBe(1)
    expect(again.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length)
    expect(again.prepare<[], { journal_mode: string }>('PRAGMA journal_mode').get()?.journal_mode).toBe('wal')
    again.close()
  })

  it('打不开数据库时给中文启动失败，而不是裸英文 OS 错误', () => {
    // DATA_DIR 指到一个已存在的普通文件下面：mkdir 必失败，且不依赖 chmod 语义（Windows 上没有 chmod）。
    const blocker = path.join(tempDir(), 'blocker.txt')
    fs.writeFileSync(blocker, 'not a directory')
    const file = path.join(blocker, 'tupor.sqlite')

    // 先拿到 OS 本人的报错，用来确认中文句子里把原因原样留着（运维要知道到底是 EEXIST 还是 ENOTDIR）。
    let raw = ''
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
    } catch (e) {
      if (e instanceof Error) raw = e.message
    }
    expect(raw, '前置条件：父路径是普通文件时 mkdirSync 必须失败').not.toBe('')

    const run = () => openDb(file)
    expect(run).toThrow(/^启动失败：无法打开数据库 /)
    expect(run).toThrow(file)
    expect(run).toThrow(raw)
    try {
      run()
    } catch (e) {
      expect(e).toBeInstanceOf(Error)
      if (e instanceof Error) expect(e.cause, '原始 OS 错误要留在 cause 上，便于排查').toBeInstanceOf(Error)
    }
  })

  /**
   * H17 —— "开文件"与"跑迁移"必须各自归因。
   * 两步都成功、只有迁移写错时，报 `启动失败：无法打开数据库 …` 会把运维支去查磁盘/权限，
   * 而真正要做的动作是回滚部署（不可重试）。反过来，存储不可用是可以在同一镜像上重试的。
   * 这里用"表还在、user_version 被拨回 0"的库文件必然撞上 `already exists`，把迁移段单独逼出来。
   */
  it('迁移跑不动时报的是迁移句，不是打不开库句，且已开的句柄被关掉', () => {
    const file = tempDbFile('broken-migration.sqlite')
    const good = openDb(file)
    good.pragma('user_version = 0')
    good.close()

    const run = () => openDb(file)
    expect(run).toThrow(/^启动失败：数据库迁移未完成/)
    // 归因不许串台：mkdir 与 new Database 这两步都成功了。
    expect(run).not.toThrow(/无法打开数据库/)
    expect(run).toThrow(file)
    try {
      run()
    } catch (e) {
      expect(e).toBeInstanceOf(Error)
      if (e instanceof Error) {
        expect(e.cause, '迁移的原始错误要留在 cause 上').toBeInstanceOf(Error)
        if (e.cause instanceof Error) expect(e.cause.message).toContain('already exists')
      }
    }
    // 失败路径没 close 的话，Windows 上这个文件会锁到进程结束 —— 删得掉就是关掉了。
    // （POSIX 上这条恒真，但它在唯一受支持的部署平台 Windows 上是真断言。）
    expect(() => fs.rmSync(file)).not.toThrow()
  })

  it('打不开文件那句不许反过来吞掉迁移段', () => {
    // 把迁移段单独打断的能力来自两段 try：这里钉住"存储不可用"那句里不含"迁移"字样，
    // 于是有人把两个 try 并回去时，这条与上一条会一起红。
    const blocker = path.join(tempDir(), 'not-a-dir.txt')
    fs.writeFileSync(blocker, 'x')
    const run = () => openDb(path.join(blocker, 'tupor.sqlite'))
    expect(run).toThrow(/^启动失败：无法打开数据库 /)
    expect(run).not.toThrow(/迁移/)
  })
})

/**
 * P7（spec §7.2 / §7.3、R-P3-5）—— 迁移 004 那两张**服务器专有、不进同步**的表。
 *
 * 这里加的是两条真判据，不是"表存在"那种打勾：
 *
 * 1. `push_outbox` 的唯一键 `(user_id, task_id, remind_at, channel)` 是**重复推送的唯一防线**。
 *    受害者：dispatcher 每 60 秒一趟，同一条提醒每趟都会出队；没有这条约束，用户每分钟收到一次
 *    "买牛奶"。四轴（用户 / 任务 / 时刻 / 通道）必须**各自**都能插入成功，只有一模一样时才拒 ——
 *    只测"第二次失败"的话，把唯一索引写成单列 `(task_id)` 也会绿，而那种写法会让同一任务的
 *    第二条提醒永远发不出去。
 * 2. `push_subscriptions` / `push_outbox` 不许从同步面漏出去。受害者：`endpoint` 与订阅密钥是服务器侧
 *    的投递凭据，一旦成为同步行，客户端的 LWW 就会把它当普通业务行覆盖、删除、在两台设备之间搬动；
 *    R-P3-5 那句"台账在服务器侧另有其名"也全靠这两张表不是同步表才成立。判据走 `/api/sync/pull` 的
 *    **响应**而不是读常量表打勾 —— 真出事的形态是"表被加进同步集合"，只有网络响应能证明它被带出去了。
 */
describe('迁移 004：推送订阅表与投递台账', () => {
  /** 一行台账的最小合法形状（`sent_at`/`last_error` 留空，`attempts` 显式写 0 与迁移缺省一致）。 */
  const putOutbox = (
    db: Database,
    over: { id?: string; user_id?: string; reminder_id?: string; task_id?: string; remind_at?: number; channel?: string } = {},
  ): number => db.prepare(`
    INSERT INTO push_outbox (id, user_id, reminder_id, task_id, remind_at, channel, title, url, created_at, attempts)
    VALUES (@id, @user_id, @reminder_id, @task_id, @remind_at, @channel, @title, @url, @created_at, 0)
  `).run({
    id: over.id ?? 'o1', user_id: over.user_id ?? 'u1', reminder_id: over.reminder_id ?? 'r1',
    task_id: over.task_id ?? 't1', remind_at: over.remind_at ?? 1_700_000_000_000, channel: over.channel ?? 'push',
    title: '提醒：买牛奶', url: '/task/t1', created_at: 1_700_000_000_000,
  }).changes

  const putSubscription = (db: Database, id: string, userId: string, endpoint: string): number => db.prepare(`
    INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at)
    VALUES (?, ?, ?, ?, ?, 1)
  `).run(id, userId, endpoint, 'B'.repeat(86), 'A'.repeat(22)).changes

  it('push_outbox 的去重键是 (user_id, task_id, remind_at, channel)：一模一样才拒，四轴各变一点都许', () => {
    const db = openDb(':memory:')
    db.prepare(`INSERT INTO users (id, username, role, timezone, created_at) VALUES ('u1','a','user','UTC',1)`).run()
    db.prepare(`INSERT INTO users (id, username, role, timezone, created_at) VALUES ('u2','b','user','UTC',1)`).run()
    expect(putOutbox(db), '第一条台账必须写得进去').toBe(1)

    // 这一条就是"重复推送的唯一防线"：四个值全同 → 必拒。
    expect(() => putOutbox(db, { id: 'o2' })).toThrow(/UNIQUE constraint failed/)

    // 下面四条各只挪一个轴，都必须写得进去：唯一索引少写任何一轴都会在这里红。
    for (const [label, over] of [
      ['换用户', { user_id: 'u2' }],
      ['换任务', { task_id: 't2' }],
      ['换提醒时刻', { remind_at: 1_700_000_003_600 }],
      ['换通道', { channel: 'email' }],
    ] as const) {
      expect(() => putOutbox(db, { id: `o-${label}`, ...over }), `只换「${label}」的那一条台账不该被挡住`).not.toThrow()
    }
    expect(db.prepare<[], { c: number }>('SELECT COUNT(*) c FROM push_outbox').get()?.c).toBe(5)
  })

  it('push_subscriptions 按 (user_id, endpoint) 去重，删用户时订阅跟着 CASCADE 消失', () => {
    const db = openDb(':memory:')
    db.prepare(`INSERT INTO users (id, username, role, timezone, created_at) VALUES ('u1','a','user','UTC',1)`).run()
    db.prepare(`INSERT INTO users (id, username, role, timezone, created_at) VALUES ('u2','b','user','UTC',1)`).run()
    expect(putSubscription(db, 's1', 'u1', 'https://push.example/aaa')).toBe(1)
    // 浏览器每次打开应用都会重新订阅一次：同一用户 + 同一 endpoint 只许一行。
    expect(() => putSubscription(db, 's2', 'u1', 'https://push.example/aaa')).toThrow(/UNIQUE constraint failed/)
    // 换一个 endpoint 必须订得上（同一账号在多浏览器 / 多操作系统里各有一条订阅）。
    expect(putSubscription(db, 's3', 'u1', 'https://push.example/bbb')).toBe(1)
    // 别人拿同一串 endpoint 不互相挤掉：归属由 user_id 分开，越权那一关在仓库层的 WHERE 里，不在这条索引上。
    expect(putSubscription(db, 's4', 'u2', 'https://push.example/aaa')).toBe(1)

    // 注销必须带走订阅（spec §13 物理删除）：留着就是往一个已不存在的账号的 endpoint 发通知。
    db.prepare(`DELETE FROM users WHERE id = 'u1'`).run()
    expect(db.prepare<[string], { c: number }>('SELECT COUNT(*) c FROM push_subscriptions WHERE user_id = ?').get('u1')?.c, 'CASCADE 没生效').toBe(0)
    expect(db.prepare<[], { c: number }>('SELECT COUNT(*) c FROM push_subscriptions').get()?.c).toBe(1)
  })

  it('这两张表既不在 SYNCED_TABLES 里，也不会被 /api/sync/pull 带出去（判据是响应，不是常量表）', async () => {
    const mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
    const srv = await startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret' })
    try {
      await srv.login(mock.codeFor('u_alice'))
      const uid = '101'

      // 静态面（单独一条没有牙，所以后面还有一整段网络判据）。
      expect(SYNCED_TABLES).not.toContain('push_subscriptions')
      expect(SYNCED_TABLES).not.toContain('push_outbox')

      // 种一行订阅 + 一行台账 + 一行**真**同步表提醒。最后那一行是阳性对照：没有它，
      // "pull 整体坏了、什么都不带出去"也会让上面两条断言绿。
      putSubscription(srv.db, 's1', uid, 'https://push.example/leak-me')
      srv.db.prepare(`
        INSERT INTO push_outbox (id, user_id, reminder_id, task_id, remind_at, channel, title, url, created_at, attempts)
        VALUES ('o1', ?, 'r1', 't1', 1700000000000, 'push', '提醒：买牛奶', '/task/t1', 1700000000000, 1)
      `).run(uid)
      writeRow(srv.db, 'reminders', uid, {
        id: 'r-1', user_id: uid, task_id: 't-1', remind_at: 1_700_000_000_000, delivered_at: null, channel: 'push',
        client_updated_at: 1_700_000_000_000, updated_at: 1_700_000_000_000, deleted_at: null,
      }, 1_700_000_000_000, nextRev(srv.db, uid))

      const pull = await srv.fetchJson('/api/sync/pull?since=0&limit=1000')
      expect(pull.status, JSON.stringify(pull.body)).toBe(200)
      const rows = (pull.body as { rows: Array<{ table: string; row: Record<string, unknown> }> }).rows
      const tables = rows.map((x) => x.table)
      expect(tables, '阳性对照：真同步表 reminders 必须被带出来，否则"没带出台账"是假绿').toContain('reminders')
      expect(tables, '服务器专有的投递台账不许从同步面漏出去').not.toContain('push_outbox')
      expect(tables, '订阅（含 endpoint 与 p256dh）不许从同步面漏出去').not.toContain('push_subscriptions')
      // 逐行再兜一层：有人把表名换成同义词搬进 pull 时，列里也不许出现 endpoint / p256dh / 台账的 last_error。
      for (const x of rows) {
        expect(Object.keys(x.row), `表 ${x.table} 的列`).not.toContain('endpoint')
        expect(Object.keys(x.row), `表 ${x.table} 的列`).not.toContain('p256dh')
        expect(Object.keys(x.row), `表 ${x.table} 的列`).not.toContain('last_error')
      }
    } finally {
      await Promise.all([srv.close(), mock.close()])
    }
  })
})
