import { beforeEach, describe, expect, it, vi } from 'vitest'
import { initialStatus, type NotifiedKeyRow, type SyncLogRow } from '@tupor/core'
import { currentAdapter, ensureAdapter } from '../src/lib/db.js'
import { lastSnapshotCompaction, SNAPSHOT_COMPACT_MIN_GAP_MS } from '../src/stores/data.js'
import { noteCompacted, onStatus } from '../src/stores/sync.js'
import { clockNow, loginAndBootstrap, must, tickClock } from './helpers/identity.js'

/** 每个用例：已登录、没挂引擎、从空库起步、时钟可注入 —— 与 `data.test.ts` 同一套口径。 */
beforeEach(() => loginAndBootstrap('u1'))

/** 一轮同步结束 = `syncing` 由真变假那一次跳变（`stores/sync.ts` 判的是跳变不是那一位）。 */
const endRound = (): void => {
  onStatus({ ...initialStatus(), syncing: true })
  onStatus({ ...initialStatus(), syncing: false })
}

/** 把一批本地表行灌进同一笔事务（逐条排队 `put` 会把用例拖成队列演练）。 */
const putNotifiedKeys = async (...rows: NotifiedKeyRow[]): Promise<void> => {
  const a = must(await ensureAdapter('u1'), '当前适配器')
  await a.tx((t) => Promise.all(rows.map((r) => t.put('notified_keys', r))).then(() => undefined))
}

const readNotifiedKeys = async (): Promise<string[]> => {
  const a = must(await ensureAdapter('u1'), '当前适配器')
  const rows = await a.tx((t) => t.all<NotifiedKeyRow>('notified_keys'))
  return rows.map((k) => k.key).sort()
}

const syncLogCount = async (): Promise<number> => {
  const a = must(await ensureAdapter('u1'), '当前适配器')
  return (await a.tx((t) => t.all<SyncLogRow>('sync_log'))).length
}

const notifiedKey = (key: string, at: number): NotifiedKeyRow => ({ key, at })

const DAY = 86_400_000

/**
 * 等轮末链跑完。链是 `void` 的，各刀在非原生环境多半早退、不留可观测的痕迹，所以这里等的是
 * 「`sync_log` 读面连续四次不变」：轮末链第二刀就是 `trimSyncLog`，它之后的压缩那一刀与链尾各刀
 * 都不再碰 `sync_log`；链上没有网络调用，本地 IDB 操作在几十毫秒内必然走完。
 */
const waitForRoundEndChain = async (): Promise<void> => {
  let previous = -1
  let stable = 0
  for (let i = 0; i < 200; i++) {
    const n = await syncLogCount()
    if (n === previous) stable++
    else stable = 0
    previous = n
    if (stable >= 4) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('等待轮末链超时')
}

describe('快照压缩那一刀：只在引擎越线的那一轮跑', () => {
  it('没越线的轮次：去重表一行不动、不写戳', async () => {
    const now = clockNow()
    await putNotifiedKeys(notifiedKey('stale|1', now - 31 * DAY), notifiedKey('fresh|1', now))

    endRound()
    await waitForRoundEndChain()

    expect(await readNotifiedKeys()).toEqual(['fresh|1', 'stale|1'])
    await expect(lastSnapshotCompaction()).resolves.toBeNull()
  })

  it('越线那一轮：去重表清掉 30 天前的键、写戳', async () => {
    const now = clockNow()
    await putNotifiedKeys(notifiedKey('stale|1', now - 31 * DAY), notifiedKey('fresh|1', now))
    noteCompacted(now)

    endRound()
    await waitForRoundEndChain()

    expect(await readNotifiedKeys()).toEqual(['fresh|1'])
    await expect(lastSnapshotCompaction()).resolves.toBe(now)
  })

  it('间距门：距上次压缩不足 SNAPSHOT_COMPACT_MIN_GAP_MS 的越线轮次跳过，戳不动', async () => {
    const first = clockNow()
    await putNotifiedKeys(notifiedKey('stale|1', first - 31 * DAY))
    noteCompacted(first)
    endRound()
    await waitForRoundEndChain()
    await expect(lastSnapshotCompaction()).resolves.toBe(first)

    // 第二次越线离上次只隔 1 小时（< 6 小时）：跳过 —— 新的过期键不清、戳仍是第一次的。
    const gap = 3600_000
    expect(gap, '本用例的前提：1 小时落在间距门之内').toBeLessThan(SNAPSHOT_COMPACT_MIN_GAP_MS)
    tickClock(gap)
    const second = clockNow()
    await putNotifiedKeys(notifiedKey('stale-2|1', second - 31 * DAY))
    noteCompacted(second)
    endRound()
    await waitForRoundEndChain()

    expect(await readNotifiedKeys()).toEqual(['stale-2|1'])
    await expect(lastSnapshotCompaction()).resolves.toBe(first)
  })

  it('失败不写戳：第二刀抛错时戳原样不动，下一次越线重跑', async () => {
    const now = clockNow()
    await putNotifiedKeys(notifiedKey('stale|1', now - 31 * DAY))
    const a = must(currentAdapter(), '当前适配器')
    const originalDelete = a.delete
    let bombArmed = true
    a.delete = async (): Promise<void> => {
      if (!bombArmed) return
      bombArmed = false
      throw new Error('模拟锁超时')
    }
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const logged = (want: string): boolean =>
      err.mock.calls.some((c) => `${String(c[0])} ${c[1] instanceof Error ? c[1].message : ''}`.includes(want))
    try {
      noteCompacted(now)
      endRound()
      for (let i = 0; i < 200 && !logged('快照压缩'); i++) await new Promise((resolve) => setTimeout(resolve, 10))

      await expect(lastSnapshotCompaction(), '删失败的那一轮不许写戳').resolves.toBeNull()
      expect(await readNotifiedKeys()).toEqual(['stale|1'])

      a.delete = originalDelete
      noteCompacted(now + 1000)
      endRound()
      await waitForRoundEndChain()
      await expect(lastSnapshotCompaction(), '下一次越线重跑，戳才写上').resolves.toBe(now + 1000)
      expect(await readNotifiedKeys()).toEqual([])
    } finally {
      a.delete = originalDelete
      err.mockRestore()
    }
  })
})
