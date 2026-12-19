import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Database } from 'better-sqlite3'
import { uuidv7 } from '@tupor/core'
import { writeRow } from '../src/repos/items.js'
import { openDb } from '../src/db/connection.js'
import { loadConfig, type ServerConfig } from '../src/config.js'
import { MAX_DELIVERY_ATTEMPTS, countOutbox, upsertUnifiedPush } from '../src/repos/push.js'
import {
  NTFY_LOOKBACK_MS, startNtfyReminderScheduler, type NtfyReminderScheduler,
} from '../src/services/ntfy-reminder-scheduler.js'
import {
  startUnifiedPushReminderScheduler, type UnifiedPushScheduler,
} from '../src/services/unifiedpush-reminder-scheduler.js'

/**
 * ntfy 与 UnifiedPush 两条投递器的专属用例（2026-12-19 补）。
 *
 * `WORKSPACE-READING.md` §9 登记过这一格：这两条此前只在 `ownership.test.ts` 里被间接钉住出队读法的
 * 参数个数，**没有任何行为用例**。它们与 Web Push 共用同一个出队判据（`findDueOutboxReminders`）
 * 与同一张台账（`push_outbox`，按 `channel` 分档），所以这一族用例只钉两件事：
 * ① 共用判据在各自通道上真的生效（开关、完成、窗口、去重、重试上限）；
 * ② 两条通道各自的特有语义 —— ntfy 未配置时整体 `disabled` 且台账不动；UnifiedPush 没端点时
 *    **不烧重试次数**（用户可能过几分钟才装 distributor），而 Web Push 没订阅时是烧的。
 */

let dir: string | null = null
let db: Database | null = null
let ntfy: NtfyReminderScheduler | null = null
let up: UnifiedPushScheduler | null = null

function freshDb(): Database {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tupor-chan-dispatch-'))
  db = openDb(path.join(dir, 'd.sqlite'))
  return db
}
const need = (): Database => {
  expect(db, '前置：必须先 freshDb()').not.toBeNull()
  return db as Database
}

afterEach(() => {
  ntfy?.stop()
  ntfy = null
  up?.stop()
  up = null
  db?.close()
  db = null
  if (dir !== null) { fs.rmSync(dir, { recursive: true, force: true }); dir = null }
})

const cfg = (over: Record<string, string> = {}): ServerConfig => loadConfig({
  NODE_ENV: 'test', JWT_SECRET: 'z'.repeat(48), SSO_CLIENT_ID: 'c', SSO_CLIENT_SECRET: 's', ...over,
})

function seedUser(id: string, pushOptIn = 1): void {
  need().prepare(`INSERT INTO users (id, username, role, timezone, created_at, push_opt_in) VALUES (?, ?, 'user', 'UTC', 1, ?)`)
    .run(id, `u-${id}`, pushOptIn)
}
function seedTask(userId: string, title = '买牛奶', over: Record<string, unknown> = {}): string {
  const id = uuidv7()
  writeRow(need(), 'tasks', userId, {
    id, user_id: userId, list_id: 'inbox', parent_id: null, title, note: '',
    due_at: null, all_day: 1, priority: 0, done_at: null, sort_order: 1, repeat_rule: null, repeat_from: null,
    deleted_at: null, client_updated_at: 1, updated_at: 1, ...over,
  }, 1, 1)
  return id
}
function seedReminder(userId: string, taskId: string, remindAt: number, over: Record<string, unknown> = {}): string {
  const id = uuidv7()
  writeRow(need(), 'reminders', userId, {
    id, user_id: userId, task_id: taskId, remind_at: remindAt, delivered_at: null, channel: 'push',
    deleted_at: null, client_updated_at: 1, updated_at: 1, ...over,
  }, 1, 2)
  return id
}

const NOW = 1_700_000_000_000
const LOG = { warn: () => {}, error: () => {} }

/* ------------------------------------------------------------------ *
 * ntfy
 * ------------------------------------------------------------------ */

describe('ntfy-reminder-scheduler：与 Web Push 共用判据、台账按通道分档', () => {
  it('到期一条 → 发布一次、台账写 sent_at；再跑一轮出队都不出（台账有 sent_at 就不再是候选）', async () => {
    freshDb()
    seedUser('1')
    const r = startNtfyReminderScheduler(need(), cfg({ NTFY_URL: 'https://ntfy.example.invalid', NTFY_TOPIC: 't-1' }), 0, {
      send: async () => true, log: LOG,
    })
    ntfy = r
    const task = seedTask('1')
    seedReminder('1', task, NOW - 1_000)

    const first = await r.runOnce(NOW)
    expect(first, 'candidates 1 / sent 1，其余为 0').toMatchObject({ candidates: 1, sent: 1, retry: 0, deduped: 0, disabled: false })
    const row = need().prepare(`SELECT channel, sent_at, attempts FROM push_outbox WHERE channel = 'ntfy'`).all() as Array<Record<string, unknown>>
    expect(row).toHaveLength(1)
    expect(row[0]!.sent_at).toBe(NOW)

    const second = await r.runOnce(NOW)
    expect(second.candidates, '已发过的不再是候选（台账 sent_at 非空 ⇒ findDueOutboxReminders 不出队）').toBe(0)
    expect(second.sent).toBe(0)
  })

  it('发布失败 → attempts+1 并留中文；第 5 次之后放弃，不再出队', async () => {
    freshDb()
    seedUser('1')
    const r = startNtfyReminderScheduler(need(), cfg({ NTFY_URL: 'https://ntfy.example.invalid', NTFY_TOPIC: 't-1' }), 0, {
      send: async () => false, log: LOG,
    })
    ntfy = r
    const task = seedTask('1')
    seedReminder('1', task, NOW - 1_000)

    for (let i = 1; i <= MAX_DELIVERY_ATTEMPTS; i++) {
      const round = await r.runOnce(NOW)
      expect(round.retry, `第 ${String(i)} 轮：retry 1`).toBe(1)
    }
    const row = need().prepare(`SELECT attempts, sent_at, last_error FROM push_outbox WHERE channel = 'ntfy'`).get() as { attempts: number; sent_at: number | null; last_error: string }
    expect(row.attempts).toBe(MAX_DELIVERY_ATTEMPTS)
    expect(row.sent_at).toBeNull()
    expect(row.last_error).toContain('补投')
    const after = await r.runOnce(NOW)
    expect(after.candidates, 'attempts 达上限后不再出队').toBe(0)
  })

  it('迟到超过窗口的那条不发（两小时前的提醒是噪音），窗口内的照发', async () => {
    freshDb()
    seedUser('1')
    const sent: string[] = []
    const r = startNtfyReminderScheduler(need(), cfg({ NTFY_URL: 'https://ntfy.example.invalid', NTFY_TOPIC: 't-1' }), 0, {
      send: async (row) => { sent.push(row.task_id); return true }, log: LOG,
    })
    ntfy = r
    const old = seedTask('1', '两小时前')
    seedReminder('1', old, NOW - NTFY_LOOKBACK_MS - 1)
    const fresh = seedTask('1', '窗口内')
    seedReminder('1', fresh, NOW - 1_000)

    const round = await r.runOnce(NOW)
    expect(round.candidates).toBe(1)
    expect(sent).toEqual([fresh])
  })

  it('push_opt_in = 0 / 任务已完成：一条都不出队，台账一行不写', async () => {
    freshDb()
    seedUser('1', 0)
    seedUser('2')
    const r = startNtfyReminderScheduler(need(), cfg({ NTFY_URL: 'https://ntfy.example.invalid', NTFY_TOPIC: 't-1' }), 0, {
      send: async () => true, log: LOG,
    })
    ntfy = r
    const t1 = seedTask('1')
    seedReminder('1', t1, NOW - 1_000)
    const t2 = seedTask('2', '做完了', { done_at: NOW - 5_000 })
    seedReminder('2', t2, NOW - 1_000)

    const round = await r.runOnce(NOW)
    expect(round.candidates).toBe(0)
    expect(countOutbox(need(), '1')).toBe(0)
    expect(countOutbox(need(), '2')).toBe(0)
  })

  it('未配置 ntfy（cfg.ntfy === null）→ 整轮 disabled，不出队、台账不动', async () => {
    freshDb()
    seedUser('1')
    const send = vi.fn(async () => true)
    const r = startNtfyReminderScheduler(need(), cfg(), 0, { send, log: LOG })
    ntfy = r
    const task = seedTask('1')
    seedReminder('1', task, NOW - 1_000)

    const round = await r.runOnce(NOW)
    expect(round).toMatchObject({ disabled: true, candidates: 0, sent: 0 })
    expect(send).not.toHaveBeenCalled()
    expect(countOutbox(need(), '1')).toBe(0)
  })

  it('坏时钟那一轮一条都不发；停机之后不再写台账', async () => {
    freshDb()
    seedUser('1')
    let release: (() => void) | null = null
    const r = startNtfyReminderScheduler(need(), cfg({ NTFY_URL: 'https://ntfy.example.invalid', NTFY_TOPIC: 't-1' }), 0, {
      send: () => new Promise<boolean>((resolve) => { release = () => resolve(true) }), log: LOG,
    })
    ntfy = r
    const task = seedTask('1')
    seedReminder('1', task, NOW - 1_000)

    const bad = await r.runOnce(Number.NaN)
    expect(bad.candidates).toBe(0)
    expect(countOutbox(need(), '1')).toBe(0)

    const inflight = r.runOnce(NOW)
    await Promise.resolve()
    r.stop()
    release!()
    const stopped = await inflight
    expect(stopped.stopped).toBe(true)
    expect(need().prepare(`SELECT sent_at FROM push_outbox WHERE channel = 'ntfy'`).get() as { sent_at: number | null }, '停机后回来的那一发不许写 sent_at')
      .toMatchObject({ sent_at: null })
  })
})

/* ------------------------------------------------------------------ *
 * UnifiedPush
 * ------------------------------------------------------------------ */

describe('unifiedpush-reminder-scheduler：端点按用户隔离、无端点不烧次数', () => {
  it('到期一条 → 每个端点各发一发、台账只写一行 sent_at；再跑一轮不再出队', async () => {
    freshDb()
    seedUser('1')
    const sends: string[] = []
    const r = startUnifiedPushReminderScheduler(need(), cfg(), 0, {
      send: async (endpoint) => { sends.push(endpoint); return true }, log: LOG,
    })
    up = r
    upsertUnifiedPush(need(), { userId: '1', endpoint: 'https://up.example.invalid/a', now: 1 })
    upsertUnifiedPush(need(), { userId: '1', endpoint: 'https://up.example.invalid/b', now: 2 })
    const task = seedTask('1')
    seedReminder('1', task, NOW - 1_000)

    const first = await r.runOnce(NOW)
    expect(first).toMatchObject({ candidates: 1, sent: 2, retry: 0, noEndpoint: 0, deduped: 0 })
    expect(sends).toHaveLength(2)
    const rows = need().prepare(`SELECT channel, sent_at, attempts FROM push_outbox WHERE channel = 'unifiedpush'`).all() as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0]!.sent_at).toBe(NOW)

    const second = await r.runOnce(NOW)
    expect(second.candidates).toBe(0)
  })

  it('没端点 → 不发、不烧 attempts（用户可能稍后才装 distributor），台账留着等下一轮', async () => {
    freshDb()
    seedUser('1')
    const r = startUnifiedPushReminderScheduler(need(), cfg(), 0, { send: async () => true, log: LOG })
    up = r
    const task = seedTask('1')
    seedReminder('1', task, NOW - 1_000)

    for (let i = 0; i < 3; i++) {
      const round = await r.runOnce(NOW)
      expect(round.noEndpoint).toBe(1)
    }
    const row = need().prepare(`SELECT attempts, sent_at FROM push_outbox WHERE channel = 'unifiedpush'`).get() as { attempts: number; sent_at: number | null }
    expect(row.attempts, '三轮都没端点，attempts 必须仍是 0').toBe(0)
    expect(row.sent_at).toBeNull()
    // 装上 distributor 之后的下一轮：同一条提醒仍然出队、照发，没有被"没端点"吃掉重试次数。
    upsertUnifiedPush(need(), { userId: '1', endpoint: 'https://up.example.invalid/late', now: 9 })
    const late = await r.runOnce(NOW)
    expect(late.sent).toBe(1)
    expect((need().prepare(`SELECT sent_at FROM push_outbox WHERE channel = 'unifiedpush'`).get() as { sent_at: number | null }).sent_at).toBe(NOW)
  })

  it('端点全部失败 → attempts+1 并留中文，第 5 次之后放弃', async () => {
    freshDb()
    seedUser('1')
    const r = startUnifiedPushReminderScheduler(need(), cfg(), 0, { send: async () => false, log: LOG })
    up = r
    upsertUnifiedPush(need(), { userId: '1', endpoint: 'https://up.example.invalid/a', now: 1 })
    const task = seedTask('1')
    seedReminder('1', task, NOW - 1_000)

    for (let i = 1; i <= MAX_DELIVERY_ATTEMPTS; i++) {
      expect((await r.runOnce(NOW)).retry).toBe(1)
    }
    const row = need().prepare(`SELECT attempts, sent_at, last_error FROM push_outbox WHERE channel = 'unifiedpush'`).get() as { attempts: number; sent_at: number | null; last_error: string }
    expect(row.attempts).toBe(MAX_DELIVERY_ATTEMPTS)
    expect(row.sent_at).toBeNull()
    expect(row.last_error).toContain('未成功')
    expect((await r.runOnce(NOW)).candidates).toBe(0)
  })

  it('一个用户的多条端点里有一条成功就算发出：sent_at 落台账，失败那条端点留 error', async () => {
    freshDb()
    seedUser('1')
    upsertUnifiedPush(need(), { userId: '1', endpoint: 'https://up.example.invalid/ok', now: 1 })
    upsertUnifiedPush(need(), { userId: '1', endpoint: 'https://up.example.invalid/bad', now: 2 })
    const r = startUnifiedPushReminderScheduler(need(), cfg(), 0, {
      send: async (ep) => ep.endsWith('/ok'), log: LOG,
    })
    up = r
    const task = seedTask('1')
    seedReminder('1', task, NOW - 1_000)

    const round = await r.runOnce(NOW)
    expect(round.sent).toBe(1)
    expect(round.retry).toBe(1)
    const outbox = need().prepare(`SELECT sent_at FROM push_outbox WHERE channel = 'unifiedpush'`).get() as { sent_at: number | null }
    expect(outbox.sent_at).toBe(NOW)
    const err = need().prepare(`SELECT last_error FROM unifiedpush_subscriptions WHERE endpoint LIKE '%/bad'`).get() as { last_error: string | null }
    expect(err.last_error).toContain('未成功')
  })

  it('坏时钟不发；停机之后回来的那一发不写台账', async () => {
    freshDb()
    seedUser('1')
    upsertUnifiedPush(need(), { userId: '1', endpoint: 'https://up.example.invalid/a', now: 1 })
    let release: (() => void) | null = null
    const r = startUnifiedPushReminderScheduler(need(), cfg(), 0, {
      send: () => new Promise<boolean>((resolve) => { release = () => resolve(true) }), log: LOG,
    })
    up = r
    const task = seedTask('1')
    seedReminder('1', task, NOW - 1_000)

    expect((await r.runOnce(Number.NaN)).candidates).toBe(0)
    const inflight = r.runOnce(NOW)
    await Promise.resolve()
    r.stop()
    release!()
    const stopped = await inflight
    expect(stopped.stopped).toBe(true)
    expect((need().prepare(`SELECT sent_at FROM push_outbox WHERE channel = 'unifiedpush'`).get() as { sent_at: number | null }).sent_at).toBeNull()
  })

  it('两条通道同一提醒各记一行：ntfy 的台账不吞 UnifiedPush 的出队（反之亦然）', async () => {
    freshDb()
    seedUser('1')
    const n = startNtfyReminderScheduler(need(), cfg({ NTFY_URL: 'https://ntfy.example.invalid', NTFY_TOPIC: 't-1' }), 0, { send: async () => true, log: LOG })
    ntfy = n
    const u = startUnifiedPushReminderScheduler(need(), cfg(), 0, { send: async () => true, log: LOG })
    up = u
    upsertUnifiedPush(need(), { userId: '1', endpoint: 'https://up.example.invalid/a', now: 1 })
    const task = seedTask('1')
    seedReminder('1', task, NOW - 1_000)

    expect((await n.runOnce(NOW)).sent).toBe(1)
    expect((await u.runOnce(NOW)).sent, 'ntfy 已发过不影响 UnifiedPush 出队（去重键含 channel）').toBe(1)
    const channels = need().prepare(`SELECT channel FROM push_outbox ORDER BY channel`).all().map((x) => (x as { channel: string }).channel)
    expect(channels).toEqual(['ntfy', 'unifiedpush'])
  })
})
