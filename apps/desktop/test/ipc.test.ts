import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isQuickAddText, isScheduleItem, isScheduleList, isTaskFocus, IPC } from '../src/ipc.js'
import { DESKTOP_CSP, respond, routeStatic, type IncomingRequest } from '../src/main/scheme.js'

const here = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(here, '..', '..', '..')
/** 用一个"看得见"的 dist 根：断言里的期望路径也跟着它拼，免得把平台分隔符写死进用例。 */
const DIST = join(REPO, 'apps', 'web', 'dist')
const inside = (p: string): string => join(DIST, p)
/** 造一个满足 IncomingRequest 的假请求：scheme.ts 只用到这四样。 */
const fakeRequest = (method: string, url: string): IncomingRequest => ({
  method,
  url,
  headers: new Headers(),
  text: async () => '',
})

const uuid = '018f6b2a-7c1d-7abc-9def-0123456789ab'

const item = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  key: `${uuid}|1730000000000`,
  at: 1_730_000_000_000,
  title: '给花浇水',
  body: '',
  taskId: uuid,
  ...over,
})

describe('IPC 契约（Task 2）', () => {
  it('恰好六条通道，且都以 `tupor:` 开头', () => {
    const channels = Object.values(IPC)
    expect(channels.sort()).toEqual([
      'tupor:auth:start',
      'tupor:quick-add:notice',
      'tupor:quick-add:text',
      'tupor:reminders:fired',
      'tupor:reminders:set',
      'tupor:window:focus-task',
    ])
  })

  it('通道名不许在两端各写一遍：任何一处出现字面量就说明有人绕开了 IPC', () => {
    const sources = [
      'apps/desktop/src/main/main.ts',
      'apps/desktop/src/preload/preload.cts',
      'apps/desktop/src/main/notifications.ts',
      'apps/desktop/src/main/quick-add.ts',
    ].map((f) => {
      try {
        return readFileSync(join(REPO, f), 'utf-8')
      } catch {
        return ''
      }
    })
    for (const src of sources) {
      for (const channel of Object.values(IPC)) {
        // 允许 `IPC.xxx` 的取值写法，不许出现裸字符串（除了 ipc.ts 自己的定义处）。
        expect(src.includes(`'${channel}'`), `字面量通道名 '${channel}' 不该出现在壳层源码里`).toBe(false)
      }
    }
  })

  it('isScheduleItem 认得合法那条', () => {
    expect(isScheduleItem(item())).toBe(true)
  })

  it('排期守卫拒掉五种坏形状：null、数组、NaN 时刻、超长标题、非 uuid 的 taskId', () => {
    expect(isScheduleItem(null)).toBe(false)
    expect(isScheduleItem([])).toBe(false)
    expect(isScheduleItem(item({ at: Number.NaN }))).toBe(false)
    expect(isScheduleItem(item({ title: 'x'.repeat(501) }))).toBe(false)
    expect(isScheduleItem(item({ taskId: 'not-a-uuid' }))).toBe(false)
  })

  it('全量替换那张表还要过条数上界（把"未来 N 天"写成"未来 N 年"就靠这一格挡）', () => {
    expect(isScheduleList(Array.from({ length: 257 }, () => item()))).toBe(false)
    expect(isScheduleList([item(), item({ taskId: uuid.replace(/a/g, 'b') })])).toBe(true)
  })

  it('快速添加不认空串与纯空白', () => {
    expect(isQuickAddText({ text: '  ' })).toBe(false)
    expect(isQuickAddText({ text: '' })).toBe(false)
    expect(isQuickAddText({ text: '买牛奶' })).toBe(true)
  })

  it('聚焦任务那一条只认 uuid', () => {
    expect(isTaskFocus({ taskId: '<script>alert(1)</script>' })).toBe(false)
    expect(isTaskFocus({ taskId: uuid })).toBe(true)
  })
})

describe('桌面壳与 core 之间那份不许漂的数字', () => {
  it('ipc.ts 里的 TITLE_MAX 与 core 的 LIMITS.title 同值（主进程 import 不动 core，见 spec §2 M18）', () => {
    const digits = (src: string, marker: string): string | null => {
      const line = src.split(/\r?\n/).find((l) => l.includes(marker)) ?? ''
      const found = line.match(/[0-9]+/)
      return found ? found[0] : null
    }
    const core = readFileSync(join(REPO, 'packages', 'core', 'src', 'validation.ts'), 'utf-8')
    const shell = readFileSync(join(REPO, 'apps', 'desktop', 'src', 'ipc.ts'), 'utf-8')
    const inCore = digits(core, 'title:')
    const inShell = digits(shell, 'const TITLE_MAX =')
    expect(inCore, 'core 的 LIMITS.title 读不出来，这条比对在空转').not.toBeNull()
    expect(inShell, 'ipc.ts 里那份 TITLE_MAX 不见了').not.toBeNull()
    expect(inShell, '两处数字漂了：小窗会把自己写得进的标题当成非法 payload 丢掉').toBe(inCore)
  })
})

describe('app://tupor 的分流（Task 3）', () => {
  it('/api/* 走反代，其余走静态', () => {
    expect(routeStatic('/api/sync/pull?since=0', DIST)).toEqual({ kind: 'api', pathname: '/api/sync/pull?since=0' })
    expect(routeStatic('/', DIST)).toEqual({ kind: 'file', filePath: inside('index.html') })
    expect(routeStatic('/today', DIST)).toEqual({ kind: 'file', filePath: inside('today') })
  })

  it('穿越那一族的不变量：要么当场拒掉，要么落在 dist 之内 —— 绝不把外面的东西给出去', () => {
    const cases = [
      '/../../etc/passwd',
      '/%2e%2e%2f%2e%2e%2fwindows/win.ini',
      '/a/../../b',
      '/..%5C..%5Cwindows%5Cwin.ini',
      '/C:\\Windows\\win.ini',
      '/a/%00/../b',
    ]
    const root = DIST.endsWith(sep) ? DIST : DIST + sep
    for (const p of cases) {
      const got = routeStatic(p, DIST)
      if (got.kind === 'file') {
        expect(got.filePath.startsWith(root), `${p} 走到了 dist 之外：${got.filePath}`).toBe(true)
      } else {
        expect(got.kind, `${p} 的分类`).toBe('reject')
      }
    }
    // 两条最直白的必须被拒（不只是"落在里面"）：挡不住它们就等于把整台机器当静态目录。
    expect(routeStatic('/../../etc/passwd', DIST)).toHaveProperty('kind', 'reject')
    expect(routeStatic('/%2e%2e%2f%2e%2e%2f', DIST)).toHaveProperty('kind', 'reject')
    expect(routeStatic('/%zz', DIST)).toHaveProperty('reason', '路径百分号编码不合法')
  })

  it('大小写与斜杠形状不影响判定：Windows 上 \\ 也是分隔符', () => {
    expect(routeStatic('\\..\\secret.txt', DIST)).toHaveProperty('kind', 'reject')
    expect(routeStatic('/assets/index-abc.js', DIST)).toEqual({ kind: 'file', filePath: inside(join('assets', 'index-abc.js')) })
  })

  it('缺了一块 JS 时返回 404，而不是把 HTML 顶上去（白屏最难查的那一种）', async () => {
    const deps = {
      distRoot: DIST,
      read: async (p: string) => (p.endsWith('index.html') ? new Uint8Array(Buffer.from('<!doctype html>ok')).buffer : null),
    }
    const res = await respond(fakeRequest('GET', 'app://tupor/assets/missing-Chunk.js'), deps)
    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toContain('application/json')
  })

  it('路由未命中才回 index.html，并且带 CSP 与 nosniff', async () => {
    const deps = { distRoot: DIST, read: async (p: string) => (p.endsWith('index.html') ? new Uint8Array(Buffer.from('<!doctype html>ok')).buffer : null) }
    const res = await respond(fakeRequest('GET', 'app://tupor/calendar'), deps)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('<!doctype html>')
    expect(res.headers.get('content-security-policy')).toBe(DESKTOP_CSP)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('/api 还没接上反代时必须大声 501（不许假装 200）', async () => {
    const res = await respond(fakeRequest('GET', 'app://tupor/api/me'), { distRoot: DIST, read: async () => null })
    expect(res.status).toBe(501)
  })

  it('桌面那一份 CSP 与服务端源码里的逐字节相同（两处只许写一遍的那个约定，靠这条看着）', () => {
    const server = readFileSync(join(REPO, 'apps', 'server', 'src', 'middleware', 'security.ts'), 'utf-8').replace(/\r\n/g, '\n')
    const block = /export const CSP_HEADER = \[([\s\S]*?)\]\.join\('; '\)/.exec(server)
    expect(block, '服务端 CSP_HEADER 的写法改了，这条比较要跟着改').not.toBeNull()
    const directives = (block?.[1] ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('"'))
      .map((l) => l.replace(/^"/, '').replace(/",?$/, ''))
    expect(directives.join('; ')).toBe(DESKTOP_CSP)
  })
})
