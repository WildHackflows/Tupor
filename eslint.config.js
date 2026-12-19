import tseslint from 'typescript-eslint'
import pluginVue from 'eslint-plugin-vue'

// 平台绑定的白名单只给两个存储适配器；其余 core 源码一律不得触碰宿主能力。
const BUILTINS = ['fs', 'path', 'os', 'crypto', 'http', 'https', 'net', 'child_process', 'worker_threads']
const SERVER_DEPS = ['express*', 'jsonwebtoken*', 'dotenv']
const REVERSE_DEPS = ['@tupor/server', '@tupor/server/*', '@tupor/web', '@tupor/web/*']
// 浏览器里没有 Node 运行时：这些 import 要么构建期炸，要么静默把服务端代码打进前端包。
const NODE_ONLY = [...BUILTINS, 'node:*', 'node:**']
const SERVER_ONLY = [...SERVER_DEPS, 'better-sqlite3', 'fake-indexeddb', 'fake-indexeddb/*']
const SERVER_REVERSE = ['@tupor/server', '@tupor/server/*', '@tupor/server/**']

export default tseslint.config(
  // Global Constraints 写的是「禁止 as any，不许 eslint-disable」，但此前只禁了前一半：
  // 一行 `// eslint-disable-next-line no-explicit-any` 就能同时绕过两条，而 lint 照样 exit 0（实测复现）。
  // noInlineConfig 让行内指令彻底不被解释，reportUnusedDisableDirectives 把残留的旧指令变成错误（改措辞不许留死指令）。
  { linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'error' } },
  // `dist-native/` 是 apk 的 Web 资产构建产物（`vite build --outDir dist-native`）：
  // Task 22 之后它才存在于盘上，只 ignore `dist` 的话 eslint 会把 560 条压缩产物的错算到仓里。
  // `out/` 是 smoke-desktop / electron-builder 的运行时 scratch（已在 `.gitignore` 里），
  // 里面放的是工具自己写的一次性 profile 与探针脚本 —— 让 eslint 去扫它等于让门禁读用户目录。
  { ignores: ['**/dist/**', '**/dist-native/**', '**/node_modules/**', '.worktrees/**', '.superpowers/**', 'apps/android/**', 'out/**'] },
  ...tseslint.configs.recommended,
  {
    // ① core 源码（适配器之外）：最严
    files: ['packages/core/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: [...BUILTINS, 'node:*'], message: 'packages/core 必须平台无关，宿主能力只能通过 storage/ 下的适配器使用' },
          { group: [...SERVER_DEPS, 'better-sqlite3', 'idb', 'fake-indexeddb'], message: 'packages/core 不得依赖服务端框架或存储驱动' },
          { group: REVERSE_DEPS, message: '依赖只能单向：壳层 → core，反向 import 一律禁止' },
        ],
      }],
      'no-restricted-globals': ['error', 'window', 'document', 'localStorage', 'indexedDB', 'navigator', 'process'],
    },
  },
  {
    // ② 两个存储适配器：各自只放行自己那一根绑定；idb.ts 必须用全局 indexedDB，故关 globals 限制
    files: ['packages/core/src/storage/sqlite.ts', 'packages/core/src/storage/idb.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: [...SERVER_DEPS, ...REVERSE_DEPS, 'fake-indexeddb'], message: '存储适配器不得依赖服务端框架、反向依赖或测试替身' },
          { group: ['idb', 'idb/*'], message: '只有 storage/idb.ts 可以用 idb' },
        ],
      }],
      'no-restricted-globals': 'off',
    },
  },
  {
    // ②b sqlite.ts 反过来也不许用 idb 库
    files: ['packages/core/src/storage/idb.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: [...SERVER_DEPS, ...REVERSE_DEPS, 'fake-indexeddb', 'better-sqlite3', ...BUILTINS, 'node:*'], message: 'IndexedDB 适配器不得拖进服务端依赖、原生模块或测试替身' },
        ],
      }],
      'no-restricted-globals': 'off',
    },
  },
  {
    // ③ core 测试：允许 fake-indexeddb 与 node 内置（临时目录、SQLite 文件），但仍禁反向依赖与服务端框架
    files: ['packages/core/test/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: [...SERVER_DEPS, 'express'], message: 'core 测试不许起服务端框架' },
          { group: REVERSE_DEPS, message: '依赖只能单向：壳层 → core' },
        ],
      }],
      'no-restricted-globals': 'off',
    },
  },
  // ④ `.vue` 第一次进 eslint：essential 档只给正确性规则，不给排版规则（recommended 会把 M5 每个模板改成竖排属性，那不是本任务该替设计基线拍的事）；
  //    真正起作用的是它带的 vue-eslint-parser —— 没有它，下面两条门在 SFC 的 <script setup> 上根本看不到 import 与全局引用。
  ...pluginVue.configs['flat/essential'],
  {
    // vue-eslint-parser 默认用 espree 解析 SFC 的内层 script，`lang="ts"` 里的类型标注会先撞 Parsing error
    // （实测：`const a = async (): Promise<void> => …` 在第 3 列就断），于是下面两条边界门对一个真正带类型的
    // 组件根本不会执行。把内层 parser 交给 typescript-eslint 才是"门看得见代码"的那一步。
    files: ['**/*.vue'],
    languageOptions: { parserOptions: { parser: tseslint.parser } },
  },
  {
    files: ['apps/web/**/*.{ts,vue}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: NODE_ONLY, message: 'apps/web 跑在浏览器里：node 内置模块没有 polyfill，打进来就是运行时 undefined' },
          { group: SERVER_ONLY, message: '前端不许拖进服务端框架、原生 SQLite 驱动或测试替身（fake-indexeddb 只属于 test/）' },
          { group: SERVER_REVERSE, message: '依赖只能单向：web → core；反向 import server 会把 Node 代码打进浏览器包' },
        ],
      }],
    },
  },
  {
    // ⑤ 纪律"组件不得直接 fetch，数据入口只有 stores/data.ts"要有牙；stores/**、api/**、lib/auth.ts 不在这一条内（登录与同步要真打 /api/*）。
    files: ['apps/web/src/{views,components}/**/*.{ts,vue}'],
    rules: {
      'no-restricted-globals': ['error', { name: 'fetch', message: '组件不许自己发请求：数据只能经 stores/data.ts 的入口进来（R32-2 ②）' }],
      // 光禁裸 `fetch` 会漏掉 `window.fetch(...)` 与 `globalThis.fetch(...)`：同一扇门，走属性访问就穿过去了。
      'no-restricted-properties': ['error',
        { object: 'window', property: 'fetch', message: '换一种写法也是绕开门：组件的数据只能经 stores/data.ts 进来' },
        { object: 'globalThis', property: 'fetch', message: '换一种写法也是绕开门：组件的数据只能经 stores/data.ts 进来' },
      ],
    },
  },
  {
    // ⑥ web 测试跑在 Node（vitest jsdom 环境仍是 Node 进程）里，结构守卫要读 index.html 的源码；
    //    放行 node 内置与 fake-indexeddb，但反向依赖与服务端驱动照旧禁止。
    files: ['apps/web/test/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: SERVER_DEPS, message: 'web 测试不许起服务端框架：同步用例走 test-server 那条真 HTTP 通路' },
          { group: ['better-sqlite3'], message: '前端用例不许碰原生 SQLite 驱动' },
          { group: SERVER_REVERSE, message: '依赖只能单向：web → core；测试也不许反向 import server 的实现' },
        ],
      }],
    },
  },
  {
    // ⑦ 桌面壳（Task 1）：主进程住 Node，所以 node 内置模块是允许的；但两端依赖必须单向，
    //   而 better-sqlite3 这一条是 spec R-P2-1 的护栏 —— 桌面用渲染进程的 IndexedDB，
    //   主进程里出现 SQLite 驱动就说明有人绕开了那份唯一的库连接（本机还装不上它：prebuild 在 GitHub，实测不通）。
    files: ['apps/desktop/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['@tupor/web', '@tupor/web/*', ...SERVER_REVERSE], message: '依赖单向：desktop → core；反向 import 两端等于把界面源码或 Node 服务端打进安装包' },
          { group: ['better-sqlite3', 'fake-indexeddb', 'fake-indexeddb/*'], message: '桌面不引入第二份存储实现（R-P2-1）：库住渲染进程的 IndexedDB' },
        ],
      }],
    },
  },
  {
    // ⑧ 沙箱 preload 的窄口：`sandbox: true` 下 `require` 不到 node 内置，DOM 也不属于这里（它只做 contextBridge）。
    //   这条门的存在理由与 ⑦ 相反方向：⑦ 放行 node 内置，这一档必须收回来，否则"过 lint、不过运行时"。
    files: ['apps/desktop/src/preload/**/*.{ts,cts}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: NODE_ONLY, message: '沙箱 preload 里 require 不到 node 内置模块：能过 lint 过不了运行时' },
        ],
      }],
    },
  },
  {
    // ⑨ 主进程源码不许出现浏览器全局：它没有 DOM，写了就是"dev 不炸、打包后炸"。
    files: ['apps/desktop/src/**/*.{ts,cts}'],
    rules: {
      'no-restricted-globals': ['error', 'window', 'document', 'localStorage', 'indexedDB', 'navigator'],
    },
  },
  {
    // preload 是渲染进程侧的沙箱脚本，`window` 是它合法的运行环境（如 `quick-add.cts` 的 `window.close()`）。
    // 规则 ⑨ 的 `no-restricted-globals` 只约束主进程源码，preload 目录必须豁免——否则 C2 修复后
    // 这条规则对真实文件开始生效，反而把合法的 preload 用法判成错误。
    files: ['apps/desktop/src/preload/**/*.{ts,cts}'],
    rules: {
      'no-restricted-globals': 'off',
    },
  },
)
