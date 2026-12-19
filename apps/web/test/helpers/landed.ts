import type { Router } from 'vue-router'
import { flushPromises } from '@vue/test-utils'

/**
 * 等一次跳转**真的落地**，预算给墙上时间。
 *
 * 三处现场（`settings.test.ts` 登出/注销、`calendar-stats.test.ts` 侧栏按钮、`shortcuts.test.ts`
 * 数字键切屏）踩的是同一条教训：这些路径都走 `void router.push(path)`，而每条路由都是**懒加载块**
 * （`() => import('./views/X.vue')`）。拿"N 轮 flushPromises + setTimeout(0)"当预算时，
 * 全量并跑那一轮里它先耗尽过 —— 红的形状与"按钮接错了路由 / 快捷键没生效"一字不差，
 * 而单跑全绿。轮次数是机器速度的函数，判据不是：所以预算换成墙上 2 秒，断的东西一个字没改。
 * 证据（本仓实测过三次）：把轮次预算调到 5，同一句话立刻红；调回原值连跑两轮绿、满载那一轮红一次。
 *
 * 保留一个大的轮次上限只为止血（假定时器或桩把 `setTimeout` 冻住时不许无限转），它不参与判据。
 *
 * 只"等"不"断"：把最终落在哪儿交给调用方去 `expect(...).toBe(...)`，
 * 免得辅助函数自己把判据变成恒真。
 */
export const untilLanded = async (read: () => string, want: string, budgetMs = 2_000): Promise<string> => {
  const deadline = Date.now() + budgetMs
  for (let i = 0; i < 5_000; i += 1) {
    if (read() === want || Date.now() >= deadline) break
    await flushPromises()
    await new Promise((resolve) => { setTimeout(resolve, 2) })
  }
  await flushPromises()
  return read()
}

/** 路由那一层的收窄：读 `currentRoute.path`。 */
export const landedAt = (router: Router, want: string): Promise<string> =>
  untilLanded(() => router.currentRoute.value.path, want)
