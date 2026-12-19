import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@playwright/test'

/**
 * `apps/web/test/e2e-output-dir.test.ts` 的探针 config —— **只为了真跑一次 Playwright 的落盘路径**，
 * 不是第二份正式配置。
 *
 * 落点从 `E2E_PROBE_OUTPUT_DIR` 拿，而不在这里再 `import` 真 `playwright.config.ts`：
 * ① 真 config 的 `outputDir` 是**求值出来的**（它跟着 `E2E_APP_PORT` 走），父进程已经用子进程
 *    真 import 求出那份值再经 env 交进来 —— 本文件再 import 一遍既不增加证据，又会让
 *    `vue-tsc -p apps/web/tsconfig.json` 报 TS2307（那份 config 文件不在 web tsconfig 的 include 里，
 *    而这里是 `apps/web/test/fixtures/`，不是它的宿主工程）。
 * ② 被验的是"真 config 求值之后把产物放哪"，探针只负责照那个数落盘。
 *
 * 三处与正式 config 不同，都是为了把这条探针压成"一次浏览器、一条用例"：
 * - `testDir` 指到本目录（探针 spec 住在这里，**不在** `apps/web/e2e` —— 否则它会进正式套件的发现清单）；
 * - `globalSetup: undefined`（不拉整条 e2e 栈：这格验的是落盘路径，不是应用行为）；
 * - `trace: 'on'`（正式 config 是 `retain-on-failure`，绿的时候没有 trace 可读；这里要的正是"绿也落盘"的证据）。
 *
 * 落点目录由父进程指定为 `<车道 outputDir>/probe`：车道目录里可能躺着上一次真红 e2e 的
 * trace/截图，探针只清/写自己那一层，不碰那些现场。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OUTPUT = process.env.E2E_PROBE_OUTPUT_DIR
if (OUTPUT === undefined || OUTPUT === '') {
  throw new Error('E2E_PROBE_OUTPUT_DIR 没设置：这一格验的就是真 config 求值出来的 outputDir，探针不许自己编一个')
}

export default defineConfig({
  testDir: HERE,
  outputDir: OUTPUT,
  // `globalSetup` 不写 = 不拉 e2e 栈（config 的缺省就是 undefined；`exactOptionalPropertyTypes` 下
  // 显式写 `undefined` 反而不能赋值给这个可选属性）。
  workers: 1,
  retries: 0,
  projects: [{ name: 'chromium' }],
  use: { trace: 'on' },
  reporter: [['line']],
})
