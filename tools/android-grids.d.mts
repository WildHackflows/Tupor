/**
 * `tools/android-grids.mjs` 的声明（照 `tools/deeplink-link.d.mts` 那份的形状与写法）。
 *
 * 工具那一份是纯 JS（`tools/` 整目录都在 `tsconfig` 的 `include` 外面，本仓不给工具层开 `allowJs`），
 * 而 `apps/server/test/smoke-android-grids.test.ts` 要静态 import 它 —— 没有这一份声明，
 * `tsc -p apps/server/tsconfig.test.json` 会报 TS7016，`npm run typecheck` 是这一刀的门禁之一，
 * 所以宁可写这一份薄薄的声明，也不去放宽 `strict`。
 */

export type GridKind = 'tool' | 'native'

export interface GridCell {
  id: string
  title: string
  kind: GridKind
  /** `kind==='tool'` 那格指向证明它的工具文件（apk-install 指 `webview-cdp.mjs`）；native 那几格为 `null`。 */
  tool: string | null
  /** 编排器要 spawn 的命令；apk-install（`requireDevice` 直接调）与 native 那几格为 `null`。 */
  cmd: string | null
  /** 一句"要在那把工具的输出里读到什么"，不是"符合预期"。 */
  evidence: string
}

export interface PreconditionFacts {
  listedDevices: number
  apkExists: boolean
  jdkSet: boolean
  portBusy: boolean
}

export interface PreconditionFailure {
  code: 'no-device' | 'multi-device' | 'no-apk' | 'no-jdk' | 'port-busy'
  nextSteps: string[]
}

/** 十一格有序名单：6 格 tool + 5 格 native。 */
export const GRIDS: GridCell[]

/** id 名单（用例 A 逐字钉这份顺序）。 */
export const GRID_IDS: string[]

/** "这把工具真的接了设备"的行形状正则。 */
export const TOOL_IMPORT_SHAPE: RegExp

/** 一把工具的源码文本是不是"接了设备的那把"。 */
export function isDeviceTool(text: string): boolean

/** 反向钉"没接厂商 Kit"的包名前缀。 */
export const VENDOR_PUSH_MARKERS: string[]

/** 缺前置的判据（纯：不 exec、不 print、不 exit）；全绿交出空数组。 */
export function preconditionFailures(facts: PreconditionFacts): PreconditionFailure[]
