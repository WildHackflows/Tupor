import { defineConfig, devices } from '@playwright/test'

/**
 * Playwright 配置（Task 34 / spec §12 的验收链路）。
 *
 * 四条写死在这里的理由，都是裁决实测过的（R44），不是排版偏好：
 *
 * ① `testDir: './e2e'` 不是可选的。仓库里没有 config 时，`npx playwright test --list` 会去扫
 *   默认的 `apps/web`，把 vitest 那 40 多个 `apps/web/test` 目录下的 `.test.ts` 当成自己的用例吞进来
 *   （实测报 `views.test.ts:48` 的加载错误再 `No tests found`）。写死之后 `--list` 的
 *   `Total: N tests in N files` 必须等于 e2e 用例数 —— 那一行由 `e2e/app.spec.ts` 的
 *   "e2e 没有把单元测试吞进来"那条用例对着 `--list` 的真输出复证。
 * ② 没有 `webServer`。正文那段 `webServer.command: 'node ../../tools/e2e-server.mjs'` 指的是一个
 *   **不存在的文件**（`tools/` 只有 7 个既有脚本，Files 里也没列它），照抄会在 webServer 启动阶段直接失败。
 *   改用 `globalSetup`（R44-1）：mock 认证中心是 `apps/server/test/helpers/mock-auth-center.ts` 那个
 *   `.ts`，`.mjs` 导不动它，而它必须是同一条凭据源。
 * ③ `baseURL` 是静态的：Playwright 先求值 config 再跑 globalSetup，所以端口只能写在这里，
 *   由这里把它交给栈（`process.env.E2E_APP_PORT`）—— 两处共用一个数字，不各写一份。
 *   ③b（`#22`，2026-10-11）"写在这里"不等于"钉死成字面量"：现在它读 `E2E_APP_PORT`，没给才用 4411。
 *   原来只有 4411 一个形状时，两条车道同时跑整条 e2e 第二台必 `EADDRINUSE`（`listen` 在 runner 自己进程里），
 *   只能串行；而那枚端口**没有**烤进产物（认证中心的 url 是运行时 env 交下去的），所以它可以换。
 *   换端口与设备冒烟那条"构建期烤进 apk、不许向系统要空闲端口"的纪律相反，是**两件事**：那边换了数就和盘上
 *   那份 apk 不是同一个地址，这边换了数只是换个监听口。非法值当场拒绝启动，不悄悄回落缺省。
 * ④ `outputDir` 指向被 gitignore 的 `.superpowers/**`：trace/截图不落进工作树，`git status` 才干净
 *   （仓库里没有为 Playwright 产物写 .gitignore 规则，也不该为它加一条新的忽略口径）。
 *   ④b（`#22` 的收尾，2026-11-07）两条车道并行**红**的时候原本会往同一个 outputDir 里写 trace/截图，
 *   两边产物混在一处、事后读不出哪一份属于哪条车道（跑绿不受影响，所以此前只作为"小瑕疵"记在 §9.1-22 末段）。
 *   现在路径里带上**这条车道自己的端口**（`port-4411` / `port-4422`）：两条车道互不覆盖；
 *   同一条车道里 chromium / mobile 两个 project 仍共用一个 outputDir —— 那是同一座栈、同一份现场，
 *   而且 Playwright 的 per-test 目录名里带着 spec 与 project，本就不会撞。
 *   判据不是"读源码断字符串"：`apps/web/test/e2e-output-dir.test.ts` 真起两个 Playwright 进程
 *   （`trace: 'on'`）并行各跑一格，读两边 `testInfo.outputDir` 与盘上的 `trace.zip`，
 *   要求它们各自落在自己那条车道的 `port-<端口>` 下 —— 具名变异把 outputDir 改回静态目录时它当场红。
 */

const RAW_PORT = process.env.E2E_APP_PORT ?? '4411'
const PARSED_PORT = Number(RAW_PORT)
if (!Number.isInteger(PARSED_PORT) || PARSED_PORT <= 0 || PARSED_PORT > 65_535) {
  // 这里必须**抛**而不是回落 4411：悄悄用一个"没在界面上的数"跑完整条 e2e，读者看到的证据全是错的。
  throw new Error(`E2E_APP_PORT 必须是一个 1–65535 的整数端口（e2e 那台一次性服务器的监听口），收到的是「${RAW_PORT}」`)
}

export const E2E_PORT = PARSED_PORT
process.env.E2E_APP_PORT = String(E2E_PORT)

export default defineConfig({
  testDir: './e2e',
  // §9.1-22 末段那条"两条并行车道的 trace/截图混在一处"的收尾：车道由端口区分，产物目录跟着端口走。
  // 端口在 config 求值阶段就定下来了（见文件头第 ③ 条），所以这里能拿到；不需要 runner 自报进程名。
  outputDir: `../../.superpowers/sdd/2026-09-30-tupor-p1/e2e-artifacts/port-${String(E2E_PORT)}`,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  // 一台服务器 + 一份一次性 DATA_DIR + workers:1：并发跑等于让多条链路抢同一个 sqlite 与同一批授权码。
  workers: 1,
  fullyParallel: false,
  // 红了就红，不许靠重试把"真实时序问题"洗成绿（防抖窗口、退避、SW 安装这三格都是会被重试掩盖的）。
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${String(E2E_PORT)}`,
    trace: 'retain-on-failure',
    // 真浏览器才有的两件事：Service Worker 与 IndexedDB 都是默认开着，不需要额外权限。
    // 这里**不再写** `viewport`：原先那一行 `{ width: 1280, height: 800 }` 从来没有生效过 ——
    // 下面每一格 project 都 `use: { ...devices['Desktop Chrome'] }`，project 级的 `use` 覆盖顶层，
    // 生效值一直是那台设备里的 1280×720（R-P3-V-1 实测）。留着一个改了也没人看见的数字，
    // 比留着没有更坏：读配置的人会以为顶栏那族断言跑在 800 高上。视口只在 project 里各写一份。
  },
  // R-P3-V-1：两条 project **各写自己的 `testMatch`**，两条文件集合不相交。
  // 少了这一格（谁都不写）就是默认口径「testDir 下所有 .spec.ts」，于是 34 条 desktop 用例会在
  // 390×844 + 深色 + coarse 下再跑一遍（`--list` 当场从 34 变 35），而 `AppShell.vue` 的
  // `@media (max-width: 767px)` 一生效，desktop 那一批「侧栏可见 / 快捷键 / 逐屏跳离线」会成片红 ——
  // 那时候最省事的"求绿"是给既有用例加 test.skip，正是本仓禁的那条路。
  // `e2e/mobile.spec.ts` 里有一条自证格对着 `E2E_DISCOVERY`（真发现结果）× 解析后的 `testMatch` 钉住这件事。
  projects: [
    { name: 'chromium', testMatch: /app\.spec\.ts/, use: { ...devices['Desktop Chrome'] } },
    // R-P3-7：Task 19–21 那四格补齐必须有窄视口的观测面。此前"深色只在移动断点跟随系统"只由一条
    // 断 `data-theme="auto"` **属性存在**的用例守着，而顶栏/抽屉/触摸目标在 390 那一档根本没被看过。
    // 这四枚是这台 project 的全部意义：viewport 390×844（`@media (max-width: 767px)` 那一档）、
    // colorScheme dark（`tokens.css` 里唯一那条深色规则要同时满足 prefers-color-scheme: dark 与窄断点）、
    // isMobile + hasTouch（`(pointer: coarse)` 与触摸事件；摘掉任何一枚，`mobile.spec.ts` 的自证格当场红）。
    {
      name: 'mobile',
      testMatch: /mobile\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 390, height: 844 }, colorScheme: 'dark', isMobile: true, hasTouch: true },
    },
    /**
     * ⑤（2026-11-07）Firefox **取证入口**，不是门禁：`E2E_FIREFOX=1` 才挂上这枚 project。
     *
     * 默认不挂的现状与理由来自实测，不是"忘了配"（§9.1-14 的 2026-10-05 结论，本轮 2026-11-07 复现）：
     * Firefox 下 Playwright 的 `context.route`（mock 认证中心就靠它挂）会把 Service Worker 挤掉，
     * 离线导航那一族当场 `NS_ERROR_OFFLINE`；而 route 是登录链路的必需件，摘掉它 = 摘掉登录，
     * 那是**削弱判据**而不是修好。把它挂成默认 project 只会得到一条恒红的门禁，
     * 本仓禁的路（红 skip 成绿）同样不许走。留这个入口是为了让"哪天 Firefox 修好了"有现成的复现命令：
     * `E2E_FIREFOX=1 npx playwright test --project=firefox`。
     * `mobile.spec.ts` 不挂在这枚 project 下（`testMatch` 只认 app.spec.ts）：那几枚判据量的是
     * 390×844 + coarse 指针，Firefox 桌面引擎给不了那套观测面。
     */
    ...(process.env.E2E_FIREFOX === '1'
      ? [{ name: 'firefox', testMatch: /app\.spec\.ts/, use: { ...devices['Desktop Firefox'] } }]
      : []),
  ],
  globalSetup: '../server/test/helpers/e2e-stack.ts',
})
