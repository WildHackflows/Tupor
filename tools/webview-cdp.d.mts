/**
 * `tools/webview-cdp.mjs` 的声明（照 `tools/android-grids.d.mts` 那份的形状与写法）。
 *
 * 只声明**纯函数** `pickDeviceSerial`：它是 `apps/server/test/pick-device-serial.test.ts` 静态 import 的那一个，
 * 与 adb 无关、可在没有设备的机器上钉死。`requireDevice` / `WebView` 等有副作用的那一面**不声明** ——
 * 声明了就会有人从测试里 import 它们，而那份文件头写着"没有设备时根本 import 不进来"的老口径正是为这个。
 */

/** `adb devices` 里 device 状态的序列号列表（已去掉 `offline` / `unauthorized` 行）。 */
export type ListedSerials = string[]

export type PickResult = { serial: string, error?: undefined } | { serial?: undefined, error: string[] }

/**
 * 选出本次要用的设备：`envSerial`（`TUPOR_SERIAL`）命中 → 用它；未给且恰好一台 → 用它；
 * 否则返回 `error`（调用方 die）。规则本身被 `pick-device-serial.test.ts` 钉住（WORKSPACE-READING D4）。
 */
export function pickDeviceSerial(listed: ListedSerials, envSerial: string | undefined): PickResult
