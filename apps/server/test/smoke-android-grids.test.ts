import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  GRID_IDS,
  GRIDS,
  TOOL_IMPORT_SHAPE,
  VENDOR_PUSH_MARKERS,
  isDeviceTool,
  preconditionFailures,
} from '../../../tools/android-grids.mjs'

/**
 * `tools/android-grids.mjs` 那枚纯模块的**无设备对照**（计划 R-P3-ZZ-3；任务书 §3）。
 *
 * 为什么要有这一份：`smoke-android` 是一台**编排器**，它把批4 那五把设备工具已证的东西按名单 spawn 一遍，
 * 自己只补 ZZ-1 那五格真空白。而"名单本身对不对"这件事 —— 少一格、改一名、把某把工具从名单删掉 —— 全能在
 * 没有设备的机器上先钉死。照 `tools/deeplink-link.mjs` + `smoke-deeplink-link.test.ts` 那一手：纯逻辑抽成
 * 可 import 的模块，设备侧只留调用。
 *
 * 这四条用例**必须能因真实缺陷而红**（任务书 §3 的 A/B/C/D）：
 *  - A 钉 id 名单逐字 + 顺序（少一格 / 改名 / 换序都红）；
 *  - B 钉每个 `kind==='tool'` 那格指向的工具文件真的在盘上（指不到就红）；
 *  - C **反向对账**：盘上所有 `smoke-*.mjs`（排除编排器自己）里"从 `./webview-cdp.mjs` import 了 `requireDevice`"
 *    的那个集合，必须等于名单里被 spawn 的那几格的 `tool` 集合 —— 新加一把设备工具却忘了登记，当场红；
 *  - D 钉缺前置时五个 code 的下一步命令各说各话（五句不许同词），且 `port-busy` 那句必须点出
 *    "端口是构建期烤进产物"（照 `native-stack.mjs` 的 `requireFreePort` 口径，否则会被读成"随便换个端口"）。
 */

const TOOLS_DIR = fileURLToPath(new URL('../../../tools/', import.meta.url))

describe('tools/android-grids：smoke-android 那张名单的无设备对照（R-P3-ZZ-3）', () => {
  it('A · GRID_IDS 与写死的十一格名单逐字相等（含顺序：少一格 / 改名 / 换序都红）', () => {
    // 顺序也是判据的一部分：编排器按 GRIDS 顺序 spawn（阶段 A 的 tool 格），换序就是换 spawn 序，
    // 而 alarms / device-session / widget 各自会绑构建期烤好的端口 —— 顺序乱到并发就自己跟自己抢端口。
    expect(GRID_IDS).toEqual([
      'apk-install',
      'secure-store',
      'deeplink',
      'device-session',
      'alarms',
      'widget',
      'offline-write',
      'share-send',
      'upgrade-first-frame',
      'timezone-on-device',
      'no-vendor-kit',
    ])
    // 形状对账：每一格都带齐六个字段，且 kind 只能是 tool / native 两枚之一。
    for (const g of GRIDS) {
      expect(Object.keys(g).sort()).toEqual(['cmd', 'evidence', 'id', 'kind', 'title', 'tool'])
      expect(['tool', 'native'], g.id + ' 的 kind').toContain(g.kind)
      expect(g.evidence.length > 0, g.id + ' 的 evidence 不能是空话').toBe(true)
    }
  })

  it('B · 每个 kind===tool 那格 tool 指向的文件在盘上真实存在（指不到就红）', () => {
    const toolCells = GRIDS.filter((g) => g.kind === 'tool')
    expect(toolCells.length).toBe(6) // apk-install + 五把设备冒烟
    for (const g of toolCells) {
      const abs = fileURLToPath(new URL('../../../' + g.tool, import.meta.url))
      expect(existsSync(abs), `${g.id} 指向的工具文件不存在：${g.tool}`).toBe(true)
    }
  })

  it('C · 反向对账：盘上的设备冒烟集合 == 名单里被 spawn 的那几格的 tool 集合（漏登记当场红）', () => {
    // 判据写成 `import … from './webview-cdp.mjs'` 的行形状，而不是裸 `requireDevice(` ——
    // `tools/deeplink-link.mjs:3` 那句命中在注释里（R-P3-ZZ-3 已核实），行形状才是"这把工具真的接了设备"。
    const found = readdirSync(TOOLS_DIR)
      .filter((f) => f.startsWith('smoke-') && f.endsWith('.mjs') && f !== 'smoke-android.mjs')
      .filter((f) => isDeviceTool(readFileSync(TOOLS_DIR + f, 'utf8')))
      .map((f) => `tools/${f}`)
      .sort()
    // apk-install 那格的 tool 是 `webview-cdp.mjs`（requireDevice 的定义处，cmd:null，编排器直接调它），
    // 它既不是 smoke-*.mjs、也不会被上面那趟扫描命中 —— 所以反向对账比的是"被 spawn 出去的那几把冒烟"，
    // 即 kind==='tool' 且 cmd 非空 的那些格。这样"新加一把设备冒烟却忘了登记"与"从名单删掉一把"都能红。
    const registered = [...new Set(GRIDS.filter((g) => g.kind === 'tool' && g.cmd !== null).map((g) => g.tool))].sort()
    expect(registered).toEqual(found)
    expect(found).toEqual([
      'tools/smoke-alarms.mjs',
      'tools/smoke-deeplink.mjs',
      'tools/smoke-device-session.mjs',
      'tools/smoke-secure-store.mjs',
      'tools/smoke-widget.mjs',
    ])
    // TOOL_IMPORT_SHAPE 必须能命中真实那一行（形状漂了这整套对账就空转）。
    expect(TOOL_IMPORT_SHAPE.test(`import { WebView, callPlugin, requireDevice, say } from './webview-cdp.mjs'`)).toBe(true)
  })

  it('D · 五个前置 code 各自命中，且五句下一步的首句两两互不相同', () => {
    const cases = [
      { code: 'no-device', input: { listedDevices: 0, apkExists: true, jdkSet: true, portBusy: false } },
      { code: 'multi-device', input: { listedDevices: 2, apkExists: true, jdkSet: true, portBusy: false } },
      { code: 'no-apk', input: { listedDevices: 1, apkExists: false, jdkSet: true, portBusy: false } },
      { code: 'no-jdk', input: { listedDevices: 1, apkExists: true, jdkSet: false, portBusy: false } },
      { code: 'port-busy', input: { listedDevices: 1, apkExists: true, jdkSet: true, portBusy: true } },
    ] as const
    const firstLines: string[] = []
    for (const c of cases) {
      const failures = preconditionFailures(c.input)
      expect(failures.length, `${c.code} 应当只产出一条失败`).toBe(1)
      expect(failures[0]?.code, `${c.code} 的 code 不对`).toBe(c.code)
      expect((failures[0]?.nextSteps ?? []).length > 0).toBe(true)
      firstLines.push(failures[0]?.nextSteps?.[0] ?? '')
    }
    // 全绿输入 ⇒ 空数组（这一格的存在理由：门看着在其实看不见代码 —— 全绿必须真放行）。
    expect(preconditionFailures({ listedDevices: 1, apkExists: true, jdkSet: true, portBusy: false })).toEqual([])
    // 五句首句两两互不相同（出口判据之一，不许五句同词）。
    expect(new Set(firstLines).size).toBe(5)
  })

  it('D2 · port-busy 那句必须点明端口是构建期烤进产物（照 requireFreePort 的口径）', () => {
    const failures = preconditionFailures({ listedDevices: 1, apkExists: true, jdkSet: true, portBusy: true })
    expect(failures[0]?.code).toBe('port-busy')
    expect((failures[0]?.nextSteps ?? []).join('\n')).toContain('构建期烤进产物')
  })

  it('E · VENDOR_PUSH_MARKERS 是那八枚厂商/FCM 包名前缀（多厂商 Kit 反向钉的名单）', () => {
    expect([...VENDOR_PUSH_MARKERS]).toEqual([
      'com.huawei.',
      'com.xiaomi.',
      'com.oppo.',
      'com.vivo.',
      'com.meizu.',
      'com.google.firebase.',
      'com.google.android.gms',
      'com.google.android.c2dm',
    ])
  })
})
