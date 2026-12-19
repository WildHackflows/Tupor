/**
 * `tools/device-session-diag.mjs` 的声明（照 `android-grids.d.mts` / `native-stack.d.mts` 那两份的形状）。
 * `tools/` 在 tsconfig 的 include 之外、本仓不给工具层开 `allowJs`，而 `apps/server/test/device-session-diag.test.ts`
 * 要静态 import 它 —— 没有这一份就是 TS7016，`npm run typecheck` 红、`npm run build` 跟着红（`#27` 那一刀实测过这条路）。
 */

export interface DiagFacts {
  /** Keystore 里那枚访问令牌的键名。 */
  tokenKey: string
  /** 带着令牌去打的那条 URL（设备侧 Origin 与宿主端口都算进去了，由调用方给全）。 */
  meUrl: string
  /** 那条只存在于服务器上的任务标题 —— 取证要能在库里认出它。 */
  title: string
  /** 屏幕原文取多长，缺省 200 字。 */
  limit?: number
}

/** 交给 CDP `Runtime.evaluate(returnByValue)` 的那段 async IIFE 源码（返回值是 JSON 字符串）。 */
export function diagSource(facts: DiagFacts): string

/** 一条红要分到的那一支病名 + 下一步（返回一句中文，五种病五句不同话）。 */
export function classifyDiag(d: Record<string, unknown>, title?: string): string
