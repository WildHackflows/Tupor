/**
 * `tools/deeplink-link.mjs` 的声明。工具那一份是纯 JS（`tools/` 整目录都在 `tsconfig` 的
 * `include` 外面，本仓不给工具层开 `allowJs`），而 `apps/server/test/smoke-deeplink-link.test.ts`
 * 要静态 import 它 —— 没有这一份声明，`tsc -p apps/server/tsconfig.test.json` 会报 TS7016，
 * `npm run typecheck` 是这一刀的门禁之一，所以宁可写这一份薄薄的声明，也不去放宽 `strict`。
 *
 * 这里的类型是**故意窄于**实现的：`pendingFromStore` 收的是那座桥的任何形状（`unknown`），
 * 因为"读到 null / 空串 / 短串"正是那一格要测的东西。
 */

/** 与 `apps/web/src/lib/secure-store.ts` 的 `PENDING_LOGIN_KEY` 同一串。 */
export const PENDING_KEY: string

/** 编号的下界（短到这里就当"设备上还没有"）。 */
export const PENDING_MIN: number

/**
 * 拼一条 `tupor://auth#…` 深链。
 * `nonce` 之所以声明成可空，是**如实描述 JS 那侧的运行时**：调用方在 `tools/` 里，那里没有类型可守，
 * 漏传一枚（`undefined`）或读回空串都会真的发生 —— 所以门的形状是"当场抛"，不是"编译期不许"。
 * 这一格有单测（`smoke-deeplink-link.test.ts`），不许把它改成 `nonce: string` 图省事。
 */
export function linkFor(tag: string, nonce: string | null | undefined): string

/** 把 `TuporSecureStore.get` 的返回值摊平成"这一枚能不能用"；不能用就是 `null`。 */
export function pendingFromStore(raw: unknown): string | null
