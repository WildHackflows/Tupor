// 引擎用例里的"服务器"：只实现 SyncApi 那两个方法，判定规则**刻意不复用** src/sync/lww.ts 的
// decidePush（否则测试变成自己测自己 —— 引擎与 fake 共用同一份判定时，"服务器判成冲突"这条路
// 再也抓不到引擎的错误）。本文件的朴素规则只有一条：
// `server.client_updated_at <= incoming.client_updated_at` 即接受，否则把服务器那行原样退回。
//
// 服务器行的存放形状：`serverRows` 的键是 `"<table>:<id>"`，值**不含** table 字段
// （计划正文给的夹具形态如此，用例也会直接 `serverRows.set('tasks:c1', …)` 手工塞行）。
// 所以 pull 时表名只能从键的前缀还原 —— 不能把 `row.table` 读出来，那会是 undefined。
import type { PullResponse, PushResponse, SyncApi, SyncRow } from '../../src/sync/protocol.js'
import { MAX_PAGE, SyncApiError, stripLocal } from '../../src/sync/protocol.js'
import { SYNCED_TABLES, type SyncedTable } from '../../src/columns.js'

export interface FakeServerOpts {
  /** 前 N 次 push 直接抛 5xx，用于测退避重试 */
  failFirstPush?: number
  /** 服务器已有行的 client_updated_at，返回 'reject' 制造冲突 */
  decide?: (server: Record<string, unknown> | undefined, incoming: Record<string, unknown>) => 'accept' | 'reject'
  /** 让 pull 分页，返回多页 */
  pages?: number
}

const keyOf = (r: SyncRow): string => `${r.table}:${String(r.row['id'])}`

/** 从 `"<table>:<id>"` 还原表名；不在 SYNCED_TABLES 里就是夹具写错了键，大声失败。 */
const tableOf = (k: string): SyncedTable => {
  const name = k.slice(0, k.indexOf(':'))
  const hit = SYNCED_TABLES.find((t) => t === name)
  if (!hit) throw new Error(`fake-server：serverRows 的键 ${k} 不带已知表名`)
  return hit
}

export function createFakeServer(opts: FakeServerOpts = {}) {
  const serverRows = new Map<string, Record<string, unknown>>()
  let rev = 0
  let pushAttempts = 0
  const api: SyncApi = {
    async push(rows: SyncRow[]): Promise<PushResponse> {
      pushAttempts++
      if (opts.failFirstPush !== undefined && pushAttempts <= opts.failFirstPush) {
        throw new SyncApiError(503, 'SERVER', '服务器繁忙，稍后自动重试')
      }
      const accepted: PushResponse['accepted'] = []
      const conflicts: PushResponse['conflicts'] = []
      const now = Date.now()
      for (const r of rows) {
        const clean = stripLocal(r.row)
        const k = keyOf(r)
        const cur = serverRows.get(k)
        const verdict = opts.decide
          ? opts.decide(cur, clean)
          : !cur || Number(cur['client_updated_at'] ?? 0) <= Number(clean['client_updated_at'] ?? 0)
            ? 'accept'
            : 'reject'
        if (verdict === 'accept') {
          const nextRev = ++rev
          serverRows.set(k, { ...clean, rev: nextRev, effective_updated_at: now })
          accepted.push({ table: r.table, id: String(clean['id']), rev: nextRev })
        } else {
          // 判成 reject 却没有服务器行 = 夹具自相矛盾，退回 undefined 会让引擎在更远处炸得看不懂。
          if (!cur) throw new Error(`fake-server：${k} 判成 reject，但服务器上没有这一行`)
          conflicts.push({ table: r.table, id: String(clean['id']), row: cur })
        }
      }
      return { accepted, conflicts, rejected: [], server_now: now, clock_skew: false }
    },
    async pull(since: number): Promise<PullResponse> {
      const all = [...serverRows.entries()]
        .filter(([, row]) => Number(row['rev']) > since)
        .sort((a, b) => Number(a[1]['rev']) - Number(b[1]['rev']))
      // pages 只是"想分几页"，不是"可以超过一页的上限"：一页最多 MAX_PAGE 行（spec §6 的分页 1000），
      // 否则 pages:1 会把 5100 行一次吐光，引擎那条"逐页拉 + 只往上报水位线"的路径就测不到了。
      const wanted = opts.pages ? Math.ceil(all.length / Math.max(1, opts.pages)) : MAX_PAGE
      const take = all.slice(0, Math.min(MAX_PAGE, Math.max(1, wanted)))
      const rows: SyncRow[] = take.map(([k, row]) => ({ table: tableOf(k), row }))
      const last = take[take.length - 1]
      const next_rev = last ? Number(last[1]['rev']) : since
      return { rows, next_rev, has_more: all.length > take.length }
    },
  }
  return { api, serverRows, rev: (): number => rev, pushAttempts: (): number => pushAttempts }
}
