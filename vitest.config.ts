import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'

// `**/` 而不是单层：只写 `test/idb-*.test.ts` 时，放进 `test/helpers/` 之类子目录的 IDB 用例
// 会静默落回 core-node 环境（node 里没有 window / indexedDB），而同一个文件在 --project core-idb 下
// 报 "No test files found" —— 两边都不红，等于那批用例从没在 jsdom 下跑过（实测复现）。
const IDB_PATTERNS = ['packages/core/test/**/idb-*.test.ts', 'packages/core/test/**/*-idb.test.ts']

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'core-node',
          environment: 'node',
          include: ['packages/core/test/**/*.test.ts'],
          exclude: ['**/node_modules/**', ...IDB_PATTERNS],
        },
      },
      { test: { name: 'core-idb', environment: 'jsdom', include: IDB_PATTERNS } },
      { test: { name: 'server', environment: 'node', include: ['apps/server/test/**/*.test.ts'] } },
      {
        // `plugins` 与 `test` 平级（R32-5）：SFC 编译只在 project 级挂，core/server 那三台拿不到 vue 插件。
        test: {
          name: 'web',
          environment: 'jsdom',
          include: ['apps/web/test/**/*.test.ts'],
          setupFiles: ['apps/web/test/setup.ts'],
        },
        plugins: [vue()],
      },
      {
        // 桌面主进程的逻辑全在 node 环境里测（Task 1）：起真 Electron 的那一格归 `smoke:desktop`，
        // 不归 vitest —— 前者慢且吃 GUI，后者要能在没有窗口的机器上跑。
        test: { name: 'desktop', environment: 'node', include: ['apps/desktop/test/**/*.test.ts'] },
      },
    ],
  },
})
