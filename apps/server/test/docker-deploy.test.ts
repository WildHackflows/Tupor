import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Task 33：deploy/Dockerfile、deploy/docker-compose.yml、deploy/.env.example、根 .dockerignore 这四份产物
// 在本机**没有任何一条能被执行**（没有 docker 引擎：镜像构建、容器启动、health 转绿、SPA 托管、数据卷可写
// 全部记为未验）。这里存在的意义就是把"能静态钉住的那部分"钉死，并由 tools/validate-docker-artifacts.mjs
// 承担断言本体 —— 用例这边钉的是「护栏的 id 集合 + 全部 ok + 关键锚点」，
// 于是"把某条检查从工具里摘掉"这件事本身会红（见 EXPECTED_IDS 那条），护栏不会静默变成空壳。
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..', '..', '..')
const TOOL = path.join(REPO, 'tools', 'validate-docker-artifacts.mjs')
const dockerfile = fs.readFileSync(path.join(REPO, 'deploy', 'Dockerfile'), 'utf-8').replace(/\r\n/g, '\n')
const compose = fs.readFileSync(path.join(REPO, 'deploy', 'docker-compose.yml'), 'utf-8').replace(/\r\n/g, '\n')
const dockerignore = fs.readFileSync(path.join(REPO, '.dockerignore'), 'utf-8').replace(/\r\n/g, '\n')
const appSrc = fs.readFileSync(path.join(REPO, 'apps', 'server', 'src', 'app.ts'), 'utf-8').replace(/\r\n/g, '\n')

/** 工具里每一条检查的 id。删一条、改名、或提前 return 都会让下面那条用例红。 */
const EXPECTED_IDS = [
  'artifacts:all-four-present',
  'compose:host-port-bound-to-loopback',
  'compose:image-tag-matches-root-version',
  'compose:no-duplicate-healthcheck',
  'compose:volume-target-matches-data-dir',
  'dockerfile:build-stage-requires-vite-sso-args',
  'dockerfile:desktop-excluded-from-image-context',
  'dockerfile:every-stage-on-node-22-slim',
  'dockerfile:healthcheck-path-matches-app-mount',
  'dockerfile:healthcheck-port-matches-env-and-expose',
  'dockerfile:no-npmrc-and-context-excludes-it',
  'dockerfile:runtime-conditions-production',
  'dockerfile:runtime-copies-all-workspace-manifests',
  'dockerfile:runtime-data-dir-explicit',
  'dockerfile:runtime-single-npm-ci',
  'dockerignore:env-example-survives-env-rules',
  'dockerignore:lockfile-and-manifests-and-sources-survive',
  'dockerignore:nested-build-state-excluded',
  'dockerignore:node_modules-never-reaches-copy-dot-dot',
  'dockerignore:user-data-excluded',
  'env-example:covers-every-config-env-name',
  'package:docker-build-script',
  'package:workspace-versions-match-root',
  'self:check-count',
  'server:listen-has-no-host',
  'smoke-docker:passes-required-vite-sso-args',
]

interface Check { id: string, ok: boolean, detail: string }

const runTool = () => {
  const r = spawnSync(process.execPath, [TOOL, '--json'], { encoding: 'utf-8', cwd: REPO, maxBuffer: 16 * 1024 * 1024 })
  return { status: r.status, stderr: r.stderr, checks: JSON.parse(r.stdout || '[]') as Check[] }
}

describe('Docker 产物的静态护栏（无引擎时唯一可跑的那一半）', () => {
  const run = runTool()

  it('护栏脚本自己跑得出退出码 0（跑不出来就是产物坏了，不是测试坏了）', () => {
    expect(run.status, `stderr:\n${run.stderr}\nstdout 前 4000 字：\n${JSON.stringify(run.checks).slice(0, 4000)}`).toBe(0)
  })

  it('护栏的 id 集合与用例里钉住的那一份一字不差', () => {
    expect(run.checks.map((c) => c.id).sort()).toEqual(EXPECTED_IDS)
  })

  it('每一条护栏都通过，并且带着一句可独立读懂的诊断', () => {
    expect(run.checks.filter((c) => !c.ok).map((c) => `${c.id}  ${c.detail}`)).toEqual([])
    for (const c of run.checks) expect(c.detail, c.id).not.toBe('')
  })

  // 下面四条是**不依赖工具**的同一条不变量（R43-10 的 ①②④⑤ 靶子）：
  // 工具被摘掉检查、或工具与用例同时被人改松时，产物本身的错误仍然会被这里逮住。
  it('runtime 的启动命令显式带 production 导出条件', () => {
    expect(dockerfile).toContain('CMD ["node", "--conditions=production", "/app/apps/server/dist/index.js"]')
    expect(dockerfile).not.toMatch(/ENV\s+NODE_OPTIONS=.*--conditions/)
  })

  it('HEALTHCHECK 的路径就是 app.ts 里 health 路由的挂载点', () => {
    const mounted = /app\.use\('(\/[^']+)',\s*createHealthRouter\(/.exec(appSrc)?.[1] ?? ''
    expect(mounted).toBe('/api/health')
    expect(dockerfile).toContain(`curl -fsS http://127.0.0.1:4310${mounted}`)
  })

  it('compose 的每个端口映射都收紧在 127.0.0.1 上', () => {
    // 两段与三段两种形状都要认出来，否则 `- '4310:4310'` 会被当成"不是端口映射"而整条漏掉。
    const isPortMapping = (v: string): boolean => /^[^\s:]+:\d+(?::\d+)?$/.test(v)
      && v.split(':').every((s) => /^\d+$/.test(s) || /^\d+\.\d+\.\d+\.\d+$/.test(s))
    const mappings = compose
      .split('\n')
      .map((l) => l.split('#')[0] ?? '')
      .map((l) => /^\s*-\s*['"]?([^'"\s]+)['"]?\s*$/.exec(l)?.[1] ?? '')
      .filter(isPortMapping)
    expect(mappings.length).toBeGreaterThan(0)
    for (const m of mappings) expect(m, `端口映射 ${m} 没带 127.0.0.1: 前缀`).toMatch(/^127\.0\.0\.1:\d+:\d+$/)
  })

  it('runtime 阶段把该带的 workspace manifest 都 COPY 了，而桌面壳那一份被**断言**排除在镜像外', () => {
    const lock = JSON.parse(fs.readFileSync(path.join(REPO, 'package-lock.json'), 'utf-8')) as { packages: Record<string, unknown> }
    const workspaces = Object.keys(lock.packages).filter((k) => k !== '' && !k.includes('node_modules'))
    // 五个 workspace：apps/android（P3）与 apps/desktop（P2）都进来了。这一串是**故意写死的触发器**：
    // 新开 workspace 必须同时改这里与 Dockerfile 的 COPY —— 少一份 manifest 时 npm **不报错**，
    // 只是静默少装一批包（与 validate-docker-artifacts 的 runtime-copies-all-workspace-manifests 同源）。
    // `apps/desktop` 是唯一豁免：Electron 是 devDep（114MB）、electron-updater 只对桌面壳有意义，
    // 而服务端镜像里没有一行代码读它们；豁免必须是**正面断言**（既没 COPY，又被 .dockerignore 挡住）。
    expect(workspaces.sort()).toEqual(['apps/android', 'apps/desktop', 'apps/server', 'apps/web', 'packages/core'])
    const EXCLUDED = ['apps/desktop']
    const runtimeStage = dockerfile.slice(dockerfile.lastIndexOf('AS runtime'))
    for (const w of workspaces.filter((k) => !EXCLUDED.includes(k))) {
      expect(runtimeStage, `${w} 的 manifest 没进 runtime 阶段`).toContain(`COPY ${w}/package.json ${w}/`)
    }
    // "少一份 manifest"在 npm 里是**静默少装**（Task 33 实测少 28 个包），所以豁免必须是正面断言：
    // 既没被 COPY，又被 .dockerignore 挡在构建上下文外。只满足一半时 —— 比如有人日后加一句
    // `COPY . .` 到 runtime —— 桌面依赖就会静默漂进镜像，而这句话本来是靠这两行看着的。
    const patterns = dockerignore.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'))
    for (const w of EXCLUDED) {
      expect(runtimeStage, `${w} 不该被 COPY 进服务端镜像`).not.toContain(`COPY ${w}/package.json`)
      expect(patterns, `${w} 没被 .dockerignore 挡住，豁免只是口头说的`).toContain(w)
    }
  })

  it('.dockerignore 在仓库根而不在 deploy/，且忽略任意层级的 node_modules', () => {
    expect(fs.existsSync(path.join(REPO, '.dockerignore'))).toBe(true)
    // Docker 只读构建上下文根那一份；deploy/.dockerignore 存在会让人以为已经有护栏了。
    expect(fs.existsSync(path.join(REPO, 'deploy', '.dockerignore'))).toBe(false)
    const patterns = dockerignore.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'))
    expect(patterns).toContain('**/node_modules')
    expect(patterns).toContain('node_modules')
  })
})
