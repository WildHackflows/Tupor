/**
 * 全应用唯一的时间读数（R33-8 在装配层的那一半）。
 *
 * 为什么要有这一层：`state.now` 有两个写者（`reload()` 与外壳的分钟级走针，R35-7），写入戳还有第三个
 * （`stores/data.ts` 的 `commit` 与 `lib/db.ts` 的 `nextStamp`）。三个写者读**同一个函数**才是"一个源"，
 * 各自 `Date.now()` 就是三套时间 —— 视图边界与墓碑戳会互相打脸。
 * `main.ts` 用 `setClock(nowStamp)` 把它接进数据装配层，测试用 `setNowSource` 换成指针时钟。
 */
let read: () => number = Date.now

/** 此刻：写入戳、`state.now`、走针都从这里取。 */
export function nowStamp(): number {
  return read()
}

/** 换掉时间源（测试注入接缝；生产只在 `main.ts` 装一次）。 */
export function setNowSource(fn: () => number): void {
  read = fn
}
