import { describe, expect, it } from 'vitest'
import { pickDeviceSerial } from '../../../tools/webview-cdp.mjs'

/**
 * `tools/webview-cdp.mjs` 里 `pickDeviceSerial` 的**无设备对照**（WORKSPACE-READING D4，2026-12-19 修）。
 *
 * 为什么要有这一份：此前 `requireDevice` 盲取 `listed[0]`，六把设备冒烟里只有 `smoke-android` 编排器
 * 用 `multi-device` 前置挡过，其余五把（secure-store / deeplink / device-session / alarms / widget）
 * 直接撞上"装到哪台看运气"。修法是把**选择规则**抽成纯函数：多设备且未指定 → 拒绝；
 * 指定了但不在列表 → 拒绝；恰好一台 → 用它。规则本身与 adb 无关，所以能在没有设备的机器上钉死。
 *
 * 能 import 是因为 `webview-cdp.mjs` 顶层只定义函数、不 exec —— `requireDevice()` 在被调用时才探测。
 */

/** 把"拒绝"那一支的文案折成一行，便于 contains 断言；`serial` 那一支则在这里就红。 */
const errorOf = (r: ReturnType<typeof pickDeviceSerial>): string[] => {
  expect(r.serial, '本该拒绝却选了一台').toBeUndefined()
  return r.error ?? []
}

describe('tools/webview-cdp：pickDeviceSerial 的取舍规则（D4）', () => {
  it('恰好一台且未指定 → 用它', () => {
    expect(pickDeviceSerial(['emulator-5554'], undefined)).toEqual({ serial: 'emulator-5554' })
    expect(pickDeviceSerial(['emulator-5554'], '')).toEqual({ serial: 'emulator-5554' })
    expect(pickDeviceSerial(['emulator-5554'], '   ')).toEqual({ serial: 'emulator-5554' })
  })

  it('多台且未指定 → 拒绝，且报错要点出 TUPOR_SERIAL 与现有列表', () => {
    const lines = errorOf(pickDeviceSerial(['emulator-5554', 'RFCN30XXXXX'], undefined))
    expect(lines.join('\n')).toContain('2 台')
    expect(lines.join('\n')).toContain('TUPOR_SERIAL')
    expect(lines.join('\n')).toContain('emulator-5554')
    expect(lines.join('\n')).toContain('RFCN30XXXXX')
  })

  it('多台且 TUPOR_SERIAL 命中其中一台 → 用指定的那台（不取 listed[0]）', () => {
    expect(pickDeviceSerial(['emulator-5554', 'RFCN30XXXXX'], 'RFCN30XXXXX')).toEqual({ serial: 'RFCN30XXXXX' })
    // 前后空白容忍
    expect(pickDeviceSerial(['emulator-5554', 'RFCN30XXXXX'], ' RFCN30XXXXX ')).toEqual({ serial: 'RFCN30XXXXX' })
  })

  it('TUPOR_SERIAL 给了但不在列表 → 拒绝（写错序列号比"两台挑一台"更该当场红）', () => {
    const lines = errorOf(pickDeviceSerial(['emulator-5554'], 'RFCN30XXXXX'))
    expect(lines.join('\n')).toContain('RFCN30XXXXX')
    expect(lines.join('\n')).toContain('emulator-5554')
  })

  it('一台都没有 → 拒绝（与 requireDevice 原有的"起一个"提示分支同源）', () => {
    expect(errorOf(pickDeviceSerial([], undefined)).length).toBeGreaterThan(0)
  })
})
