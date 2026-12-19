import { sameWallTimeOnDay, type Task } from '@tupor/core'

/**
 * 拖到某一格之后，那条的 `due_at` 该写成什么（specs/2026-10-03 §13.2）。
 *
 * 时刻守恒本身在 core 的 `sameWallTimeOnDay`（含夏令时那两趟法），这里只做一件事：
 * 让调用方不必自己处理"没有截止日"那一格。`monthGrid` 收进行的是**有 `due_at` 的行**，
 * 面板里根本不会出现 `null`，这个分支是为了让函数是全函数（类型上 `due_at: number | null`），
 * 不是为兜一个可能的错误路径 —— 真给了 `null` 就落到目标日的日界起点，与"全天"那一格同一口径。
 */
export function dueForDrop(task: Task, targetDayStart: number, tz: string): number {
  return task.due_at === null ? targetDayStart : sameWallTimeOnDay(task.due_at, targetDayStart, tz)
}
