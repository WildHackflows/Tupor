import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Database } from 'better-sqlite3'
import { openDb } from '../src/db/connection.js'
import { findDueOutboxReminders } from '../src/repos/items.js'

const u = 'u1'

function insertTask(over: Record<string, unknown> = {}) {
  const r = {
    id: 't1', user_id: u, list_id: 'l1', title: '买牛奶', note: '', sort_order: 1,
    rev: 1, client_updated_at: 1, updated_at: 1, done_at: null, deleted_at: null, effective_updated_at: 1, ...over,
  }
  db.prepare(
    `INSERT INTO tasks (id, user_id, list_id, title, note, sort_order, done_at, rev, client_updated_at, updated_at, deleted_at, effective_updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.id, r.user_id, r.list_id, r.title, r.note, r.sort_order, r.done_at, r.rev, r.client_updated_at, r.updated_at, r.deleted_at, r.effective_updated_at)
}

function insertReminder(over: Record<string, unknown> = {}) {
  const r = {
    id: 'r1', user_id: u, task_id: 't1', remind_at: 1000, channel: 'push',
    rev: 1, client_updated_at: 1, updated_at: 1, deleted_at: null, effective_updated_at: 1, ...over,
  }
  db.prepare(
    `INSERT INTO reminders (id, user_id, task_id, remind_at, channel, rev, client_updated_at, updated_at, deleted_at, effective_updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.id, r.user_id, r.task_id, r.remind_at, r.channel, r.rev, r.client_updated_at, r.updated_at, r.deleted_at, r.effective_updated_at)
}

function insertOutbox(over: Record<string, unknown> = {}) {
  const r = {
    id: 'o1', user_id: u, reminder_id: 'r1', task_id: 't1', remind_at: 1000, channel: 'push',
    title: '买牛奶', created_at: 1, sent_at: null, attempts: 0, ...over,
  }
  db.prepare(
    `INSERT INTO push_outbox (id, user_id, reminder_id, task_id, remind_at, channel, title, created_at, sent_at, attempts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.id, r.user_id, r.reminder_id, r.task_id, r.remind_at, r.channel, r.title, r.created_at, r.sent_at, r.attempts)
}

let db: Database

beforeEach(() => {
  db = openDb(':memory:')
  db.prepare(`INSERT INTO users (id, username, email, role, timezone, created_at, push_opt_in) VALUES (?, 'n', 'e@x', 'user', 'UTC', 1, 1)`).run(u)
  db.prepare(`INSERT INTO lists (id, user_id, name, color, icon, sort_order, archived_at, rev, client_updated_at, updated_at, deleted_at, effective_updated_at)
    VALUES ('l1', ?, 'L', '#000', 'list', 0, NULL, 1, 1, 1, NULL, 1)`).run(u)
})

afterEach(() => {
  db.close()
})

describe('repos/items findDueOutboxReminders', () => {
  it('三条通道共用一份到期读法：到点、开开关、任务活着且未完成时各自取到自己的候选', () => {
    insertTask()
    insertReminder({ remind_at: 1000 })

    const call = (channel: 'push' | 'ntfy' | 'unifiedpush') =>
      findDueOutboxReminders(db, { channel, now: 2000, minRemindAt: 1000, maxAttempts: 5 })

    expect(call('push')).toHaveLength(1)
    expect(call('ntfy')).toHaveLength(1)
    expect(call('unifiedpush')).toHaveLength(1)
    expect(call('push')[0]!.reminder_id).toBe('r1')
  })

  it('台账按通道各自记账：一条已发的 push 去重不吞 ntfy，反之亦然', () => {
    insertTask()
    insertReminder({ remind_at: 1000 })
    insertOutbox({ channel: 'push', sent_at: 1500 })

    // push 台账已发 → push 通道不再取到；ntfy 台账没有这一行 → 照常取到。
    expect(findDueOutboxReminders(db, { channel: 'push', now: 2000, minRemindAt: 1000, maxAttempts: 5 })).toHaveLength(0)
    expect(findDueOutboxReminders(db, { channel: 'ntfy', now: 2000, minRemindAt: 1000, maxAttempts: 5 })).toHaveLength(1)
  })

  it('未发出且重试次数没到顶的那条仍被取出（补投），已发的不再取出', () => {
    insertTask()
    insertReminder({ remind_at: 1000 })
    insertOutbox({ channel: 'push', sent_at: null, attempts: 2 })

    expect(findDueOutboxReminders(db, { channel: 'push', now: 2000, minRemindAt: 1000, maxAttempts: 5 })).toHaveLength(1)

    insertOutbox({ id: 'o2', channel: 'ntfy', sent_at: 1500 })
    expect(findDueOutboxReminders(db, { channel: 'ntfy', now: 2000, minRemindAt: 1000, maxAttempts: 5 })).toHaveLength(0)
  })

  it('任务做完、任务或提醒被删、用户关掉推送开关，一律不出队', () => {
    insertTask()
    insertReminder({ remind_at: 1000 })

    expect(findDueOutboxReminders(db, { channel: 'push', now: 2000, minRemindAt: 1000, maxAttempts: 5 })).toHaveLength(1)

    insertTask({ id: 't2', title: 'done', done_at: 1200 })
    insertReminder({ id: 'r2', task_id: 't2', remind_at: 1000 })
    expect(findDueOutboxReminders(db, { channel: 'push', now: 2000, minRemindAt: 1000, maxAttempts: 5 })).toHaveLength(1)

    insertReminder({ id: 'r3', remind_at: 1000, deleted_at: 1 })
    expect(findDueOutboxReminders(db, { channel: 'push', now: 2000, minRemindAt: 1000, maxAttempts: 5 })).toHaveLength(1)

    insertTask({ id: 't3', title: 'del', deleted_at: 1 })
    insertReminder({ id: 'r4', task_id: 't3', remind_at: 1000 })
    expect(findDueOutboxReminders(db, { channel: 'push', now: 2000, minRemindAt: 1000, maxAttempts: 5 })).toHaveLength(1)

    db.prepare(`UPDATE users SET push_opt_in = 0 WHERE id = ?`).run(u)
    expect(findDueOutboxReminders(db, { channel: 'push', now: 2000, minRemindAt: 1000, maxAttempts: 5 })).toHaveLength(0)
  })

  it('出队窗口外（迟到超过下限）的提醒不取', () => {
    insertTask()
    insertReminder({ remind_at: 1000 })

    expect(findDueOutboxReminders(db, { channel: 'push', now: 2000, minRemindAt: 1000, maxAttempts: 5 })).toHaveLength(1)
    expect(findDueOutboxReminders(db, { channel: 'push', now: 2000, minRemindAt: 2000, maxAttempts: 5 })).toHaveLength(0)
  })

  /**
   * 读路径的护栏（架构评审后续项 3）：上面的用例只验"结果对"，不验"真走了索引"。
   * 到期扫描每 60 秒跨用户跑一次，如果查询计划退回 `SCAN reminders`，用例照常绿、
   * 而提醒表越大每轮投递越慢。这里直接读 `EXPLAIN QUERY PLAN`，只认一件事：
   * `reminders` 那一行必须用 `idx_reminders_channel_due`（迁移 008 的部分索引）。
   * 不比对整段 `detail` 文字 —— 那串措辞随 SQLite 版本变，钉它等于把版本号写进用例。
   */
  it('到期扫描真走 idx_reminders_channel_due，不是全表扫（EXPLAIN QUERY PLAN）', () => {
    insertTask()
    insertReminder({ remind_at: 1000 })
    // 命名参数随便给个合法值：查询计划只看形状，不看参数取值。
    const plan = db.prepare(
      `EXPLAIN QUERY PLAN
       SELECT r.id FROM reminders r
       JOIN tasks t ON t.id = r.task_id AND t.user_id = r.user_id
       JOIN users u ON u.id = r.user_id
       WHERE r.channel = 'push' AND r.deleted_at IS NULL AND t.deleted_at IS NULL AND t.done_at IS NULL
         AND u.push_opt_in = 1 AND r.remind_at <= 2000 AND r.remind_at >= 1000`,
    ).all() as Array<{ id: number; parent: number; notused: number; detail: string }>

    const reminderLine = plan.find((p) => /reminders/i.test(p.detail))
    expect(reminderLine, `计划里没有 reminders 这一行：${JSON.stringify(plan)}`).toBeDefined()
    expect(reminderLine!.detail).toContain('idx_reminders_channel_due')
    expect(reminderLine!.detail).not.toMatch(/\bSCAN reminders\b/)
  })
})
