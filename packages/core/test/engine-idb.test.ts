import 'fake-indexeddb/auto'
import { openIdbAdapter } from '../src/storage/idb.js'
import { describeSyncEngine } from './helpers/engine-suite.js'

// IndexedDB 那一端的入口（跑在 core-idb project，jsdom + fake-indexeddb）。
// 库名逐个用例递增：每个实例都是干净的存储，与 SQLite 端"每次 makeAdapter 一个新文件"同构。
//
// 这一端**不再**有按端参数化的时间上限（R18-7）：那两条批量用例断的都是工作量
// （一批最多 MAX_BATCH 行 / 5100 行就是 11 次 push + 两端最终一致），不再断挂钟；
// 套件只剩一个两端同款的 it() 兜底超时。
// 实测本端这条 >5000 行的用例 ≈ 36 秒（SQLite 端 ≈ 3.8 秒）。拆开量过：5100 行一次性塞进
// 一个 tx() 只要 0.14 秒，而同一批行走完引擎那一轮（11 批 push + markClean + 5100 次 get/putRemote）
// 要 30.9 秒 —— 慢的是"引擎每个存储入口都是一次排队的 IDB 事务"，而 fake-indexeddb 每覆盖写一行
// 都得在 `_dirty` 这个非唯一索引里线性扫一遍才能摘掉旧条目（真浏览器里这一步是原生的），
// 不是引擎的算法成本。摊到五张同步表（每表 1020 行）已经把它按了 5 倍（单表 5100 行时 ≈ 200 秒）；
// 再往下压就得少测东西，那是 weaken，不是优化。
let n = 0
describeSyncEngine('IndexedDB', () => openIdbAdapter(`tupor-engine-${++n}`, '101'))
