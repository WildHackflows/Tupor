import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { describe, it, expect, vi } from 'vitest'
import { DEFAULT_PORT, loadConfig } from '../src/config.js'

const GOOD = {
  NODE_ENV: 'test', PORT: '4310', DATA_DIR: '/tmp/tupor-test',
  SSO_BASE_URL: 'http://localhost:4000/', SSO_CLIENT_ID: 'tupor-dev',
  SSO_CLIENT_SECRET: 'x'.repeat(64), JWT_SECRET: 'y'.repeat(40),
}

/** 路径断言前先把分隔符归一：开发机是 Windows（`\`），生产与 CI 是 Linux（`/`），期望值两侧都写成 `/`。 */
const slash = (p: string): string => p.split('\\').join('/')

/**
 * 把某个环境变量当成没设。不用 `const { KEY, ...rest }` 解构 —— 仓库的 lint 开着
 * `no-unused-vars` 且 `ignoreRestSiblings` 默认关，被丢弃的那个键名本身就是未用变量。
 */
function envWithout(key: string): Record<string, string> {
  return Object.fromEntries(Object.entries(GOOD).filter(([k]) => k !== key))
}

describe('loadConfig', () => {
  it('齐备时给出完整配置，baseUrl 去掉尾斜杠', () => {
    const c = loadConfig(GOOD)
    expect(c.port).toBe(4310)
    expect(slash(c.dbFile)).toBe('/tmp/tupor-test/tupor.sqlite')
    expect(c.sso).toEqual({ baseUrl: 'http://localhost:4000', publicBaseUrl: 'http://localhost:4000', clientId: 'tupor-dev', clientSecret: 'x'.repeat(64) })
    expect(c.refreshTtlDays).toBe(60)
    expect(c.accessTtl).toBe('15m')
  })
  it('缺 SSO_CLIENT_SECRET 启动失败并点名缺哪项', () => {
    expect(() => loadConfig(envWithout('SSO_CLIENT_SECRET'))).toThrow(/SSO_CLIENT_SECRET/)
  })
  it('缺 JWT_SECRET 启动失败', () => {
    expect(() => loadConfig(envWithout('JWT_SECRET'))).toThrow(/JWT_SECRET/)
  })
  it('production 下 cookieSecure 强制 true，且带限流数字；test 下限流为 null', () => {
    expect(loadConfig({ ...GOOD, NODE_ENV: 'production' })).toMatchObject({ cookieSecure: true, rateLimit: { sso: 6, general: 120 } })
    expect(loadConfig({ ...GOOD, NODE_ENV: 'test' }).cookieSecure).toBe(false)
    expect(loadConfig(GOOD).rateLimit).toBeNull()
  })
  it('PORT 非法值回落默认端口', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(loadConfig({ ...GOOD, PORT: 'abc' }).port).toBe(DEFAULT_PORT)
    expect(loadConfig({ ...GOOD, PORT: '0' }).port).toBe(DEFAULT_PORT)
    warn.mockRestore()
  })

  // README §9 第 4 条点名的那一格：13 个键里唯一一个"设了不生效也不说"。现在它必须说话。
  it('PORT 非法值会大声说一句，并点名原值与落点', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const bad of ['431O', '0', '70000', 'abc', '1.5']) {
      warn.mockClear()
      expect(loadConfig({ ...GOOD, PORT: bad }).port, bad).toBe(DEFAULT_PORT)
      const line = warn.mock.calls.map((c) => String(c[0])).join(' ')
      expect(line, bad).toContain(`PORT=${bad}`)
      expect(line, bad).toContain(String(DEFAULT_PORT))
      expect(line, bad).toContain('502')
    }
    warn.mockRestore()
  })

  it('PORT 的形状按十进制数字串收：0x10 不再静默变成 16 端口', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // 改之前 `Number('0x10')` = 16，进程真的去监听 16：运维写的是 0x10，两边都以为没配错。
    expect(loadConfig({ ...GOOD, PORT: '0x10' }).port).toBe(DEFAULT_PORT)
    expect(loadConfig({ ...GOOD, PORT: ' 8080 ' }).port, '带空格的串同样不算十进制').toBe(DEFAULT_PORT)
    expect(loadConfig({ ...GOOD, PORT: '+8080' }).port).toBe(DEFAULT_PORT)
    expect(warn).toHaveBeenCalledTimes(3)
    warn.mockRestore()
  })

  it('合法值与"当成没设"都不许吭声（警告只属于被改动的那一格）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(loadConfig({ ...GOOD, PORT: '8080' }).port).toBe(8080)
    expect(loadConfig({ ...GOOD, PORT: '' }).port, '空串视同没设（R23 的缺省键口径）').toBe(DEFAULT_PORT)
    expect(loadConfig(envWithout('PORT')).port).toBe(DEFAULT_PORT)
    expect(warn, '这三条路径一个字节都不该往 stderr 写').not.toHaveBeenCalled()
    warn.mockRestore()
  })

  // ---- R22：会话寿命与限流阈值必须在启动时校验，不许 NaN 混进 jsonwebtoken ----

  it('REFRESH_TTL_DAYS 非正整数即启动失败，并回显当前值', () => {
    // Number('abc') 得 NaN，jsonwebtoken 会把 NaN 当寿命用（签发即失效或永不过期），现场只看到"登录不上"。
    for (const bad of ['abc', '0', '-1', '1.5', '60s']) {
      const run = () => loadConfig({ ...GOOD, REFRESH_TTL_DAYS: bad })
      expect(run, `REFRESH_TTL_DAYS=${bad}`).toThrow(/^启动失败：环境变量 REFRESH_TTL_DAYS/)
      expect(run, `REFRESH_TTL_DAYS=${bad}`).toThrow(`必须是正整数（当前值：${bad}）`)
    }
  })
  it('ACCESS_TTL 必须是 <数字><s|m|h|d>，否则启动失败并回显当前值', () => {
    for (const bad of ['soon', '15', 'm', '15x', '1d12h']) {
      const run = () => loadConfig({ ...GOOD, ACCESS_TTL: bad })
      expect(run, `ACCESS_TTL=${bad}`).toThrow(/^启动失败：环境变量 ACCESS_TTL/)
      expect(run, `ACCESS_TTL=${bad}`).toThrow(`必须是 <数字><s|m|h|d> 形式的时长（当前值：${bad}）`)
    }
  })
  it('production 下 RL_SSO=0 启动失败；test/dev 不限流也就不校验 RL_*', () => {
    const badSso = () => loadConfig({ ...GOOD, NODE_ENV: 'production', RL_SSO: '0' })
    expect(badSso).toThrow(/^启动失败：环境变量 RL_SSO/)
    expect(badSso).toThrow('必须是正整数（当前值：0）')
    const badGeneral = () => loadConfig({ ...GOOD, NODE_ENV: 'production', RL_GENERAL: 'abc' })
    expect(badGeneral).toThrow(/^启动失败：环境变量 RL_GENERAL/)
    expect(badGeneral).toThrow('必须是正整数（当前值：abc）')
    // rateLimit 只在 production 构造，所以 test/dev 里写错的 RL_* 不该被凭空校验出来（也不该有非 null 的限流）。
    expect(loadConfig({ ...GOOD, RL_SSO: '0', RL_GENERAL: 'abc' }).rateLimit).toBeNull()
    expect(loadConfig({ ...GOOD, NODE_ENV: 'development', RL_SSO: '-3', RL_GENERAL: 'abc' }).rateLimit).toBeNull()
  })
  it('缺省值不受校验影响：15m / 60 / 6 / 120，空串视同没设', () => {
    expect(loadConfig(GOOD)).toMatchObject({ accessTtl: '15m', refreshTtlDays: 60, rateLimit: null })
    expect(loadConfig({ ...GOOD, NODE_ENV: 'production' })).toMatchObject({ accessTtl: '15m', refreshTtlDays: 60, rateLimit: { sso: 6, general: 120 } })
    // `.env` 里 `ACCESS_TTL=` 这种半填状态取缺省，而不是把启动卡死。
    expect(loadConfig({ ...GOOD, NODE_ENV: 'production', ACCESS_TTL: '', REFRESH_TTL_DAYS: '', RL_SSO: '', RL_GENERAL: '' })).toMatchObject({
      accessTtl: '15m', refreshTtlDays: 60, rateLimit: { sso: 6, general: 120 },
    })
    // 合法值原样透传，不做改写。
    expect(loadConfig({ ...GOOD, ACCESS_TTL: '12h', REFRESH_TTL_DAYS: '30' })).toMatchObject({ accessTtl: '12h', refreshTtlDays: 30 })
  })

  // ---- R23：只校验形态不校验量级 = 半个校验。上界与 R22 防的是同一件事："永不过期" ----

  it('ACCESS_TTL 不得超过 1d，超了就是换了个写法的"永不过期"', () => {
    for (const bad of ['3650d', '2d', '25h', '90000s', '1441m']) {
      const run = () => loadConfig({ ...GOOD, ACCESS_TTL: bad })
      expect(run, `ACCESS_TTL=${bad}`).toThrow(/^启动失败：环境变量 ACCESS_TTL/)
      expect(run, `ACCESS_TTL=${bad}`).toThrow(`不得超过 1d（当前值：${bad}）`)
    }
    // 上界本身与更小的值放行，跨单位比较（24h === 1d）不许误杀。
    for (const ok of ['15m', '24h', '1d', '86400s']) {
      expect(loadConfig({ ...GOOD, ACCESS_TTL: ok }).accessTtl, `ACCESS_TTL=${ok}`).toBe(ok)
    }
  })

  it('ACCESS_TTL 的下界也是 1 秒：`0s` 形态合法但签出来就过期（2026-12-16 补的一格）', () => {
    // 此前 `/^(\d+)([smhd])$/` 收 `0s`，于是 `accessTtlSeconds = 0`：JWT 的 `exp` 就是签发那一刻，
    // cookie 的 `Max-Age=0`。进程起得来、启动日志一片正常，而**每一次登录都当场失效** ——
    // 现场看起来像"密码不对"，运维去查认证中心会白跑一整天。
    // 判据必须落在"启动失败 + 中文点名"上，而不是"某个下游函数拿到 0 会怎样"。
    const run = () => loadConfig({ ...GOOD, ACCESS_TTL: '0s' })
    expect(run, 'ACCESS_TTL=0s 必须启动失败').toThrow(/^启动失败：环境变量 ACCESS_TTL/)
    expect(run).toThrow('必须大于 0（当前值：0s）')
    // 同样形状的 0 分钟 / 0 小时 / 0 天一并拒掉：只拦 `0s` 的话换个单位就绕过去了。
    for (const bad of ['0m', '0h', '0d']) {
      expect(() => loadConfig({ ...GOOD, ACCESS_TTL: bad }), `ACCESS_TTL=${bad}`).toThrow('必须大于 0')
    }
    // 阳性对照：最小的合法值 1s 必须放行 —— 否则这一格可以靠"一律拒绝短时长"蒙过去。
    expect(loadConfig({ ...GOOD, ACCESS_TTL: '1s' }).accessTtlSeconds).toBe(1)
  })
  it('REFRESH_TTL_DAYS 不得超过 365', () => {
    for (const bad of ['99999', '366', '1000000']) {
      const run = () => loadConfig({ ...GOOD, REFRESH_TTL_DAYS: bad })
      expect(run, `REFRESH_TTL_DAYS=${bad}`).toThrow(/^启动失败：环境变量 REFRESH_TTL_DAYS/)
      expect(run, `REFRESH_TTL_DAYS=${bad}`).toThrow(`不得超过 365（当前值：${bad}）`)
    }
    for (const ok of ['60', '365']) {
      expect(loadConfig({ ...GOOD, REFRESH_TTL_DAYS: ok }).refreshTtlDays, `REFRESH_TTL_DAYS=${ok}`).toBe(Number(ok))
    }
  })
  it('production 下 RL_SSO / RL_GENERAL 不得超过 100000', () => {
    for (const bad of ['999999', '100001']) {
      const general = () => loadConfig({ ...GOOD, NODE_ENV: 'production', RL_GENERAL: bad })
      expect(general, `RL_GENERAL=${bad}`).toThrow(/^启动失败：环境变量 RL_GENERAL/)
      expect(general, `RL_GENERAL=${bad}`).toThrow(`不得超过 100000（当前值：${bad}）`)
      const sso = () => loadConfig({ ...GOOD, NODE_ENV: 'production', RL_SSO: bad })
      expect(sso, `RL_SSO=${bad}`).toThrow(/^启动失败：环境变量 RL_SSO/)
      expect(sso, `RL_SSO=${bad}`).toThrow(`不得超过 100000（当前值：${bad}）`)
    }
    // 上界本身放行；不限流的环境照旧根本不读 RL_*。
    expect(loadConfig({ ...GOOD, NODE_ENV: 'production', RL_SSO: '100000', RL_GENERAL: '100000' })).toMatchObject({
      rateLimit: { sso: 100000, general: 100000 },
    })
    expect(loadConfig({ ...GOOD, RL_GENERAL: '999999' }).rateLimit).toBeNull()
  })

  // ---- R23：接纳侧也要收紧，否则"必须是正整数"这句话说过头 ----

  it('REFRESH_TTL_DAYS 只收十进制数字串：0x10 / 1e2 / 前后空格 / +7 一律拒绝', () => {
    // 旧写法先 `Number(v)` 再判整数，于是这些"能被 JS coerce 成正整数"的串全过了门槛 —— 运维写 `0x10`，进程用的是 16。
    for (const bad of ['0x10', '1e2', ' 7 ', '7 ', '+7', '7.0', '٣']) {
      const run = () => loadConfig({ ...GOOD, REFRESH_TTL_DAYS: bad })
      expect(run, `REFRESH_TTL_DAYS=${bad}`).toThrow(/^启动失败：环境变量 REFRESH_TTL_DAYS/)
      expect(run, `REFRESH_TTL_DAYS=${bad}`).toThrow(`必须是正整数（当前值：${bad}）`)
    }
    expect(loadConfig({ ...GOOD, REFRESH_TTL_DAYS: '7' }).refreshTtlDays).toBe(7)
  })

  /**
   * `TRUST_PROXY_HOPS` 与 `REFRESH_TTL_DAYS` 走的是同一条"只收十进制串"的纪律，但它**多一个合法值 0**：
   * 0 = 一个反代都不信，`req.ip` 退回 socket 地址。这一格要是照抄 `positiveIntOf`，
   * "关掉 XFF 信任"这个运维动作就写不出来（而它正是本机直连调试时唯一安全的选项）。
   */
  it('TRUST_PROXY_HOPS：缺省 1，0 合法，其余形态与上界一起拒绝并回显当前值', () => {
    expect(loadConfig(GOOD).trustProxyHops, '不设就是「nginx 恰好一跳」；这个数字一变，全站限流的分桶口径就跟着变').toBe(1)
    expect(loadConfig({ ...GOOD, TRUST_PROXY_HOPS: '' }).trustProxyHops, '空串 = 没设（R23 那套空值语义）').toBe(1)
    for (const ok of ['0', '1', '2', '16']) {
      expect(loadConfig({ ...GOOD, TRUST_PROXY_HOPS: ok }).trustProxyHops, `TRUST_PROXY_HOPS=${ok}`).toBe(Number(ok))
    }
    for (const bad of ['abc', '-1', '1.5', '0x2', '1e1', ' 2', '2 ', '+2', '7.0', '٣']) {
      const run = () => loadConfig({ ...GOOD, TRUST_PROXY_HOPS: bad })
      expect(run, `TRUST_PROXY_HOPS=${bad}`).toThrow(/^启动失败：环境变量 TRUST_PROXY_HOPS/)
      expect(run, `TRUST_PROXY_HOPS=${bad}`).toThrow('必须是非负整数（0 = 不信任任何反代，1 = nginx 恰好一跳；当前值：')
    }
    const tooMany = () => loadConfig({ ...GOOD, TRUST_PROXY_HOPS: '17' })
    expect(tooMany).toThrow(/^启动失败：环境变量 TRUST_PROXY_HOPS/)
    expect(tooMany).toThrow('不得超过 16（当前值：17）')
  })

  // ---- R23：同一个文件里不许有两套空值语义 ----

  it('有缺省的键空串即缺省，无缺省的键空串仍然启动失败', () => {
    // DATA_DIR / SSO_BASE_URL / WEB_DIST_DIR 都有缺省，`KEY=` 半填跟 positiveIntOf/ttlOf 一样取缺省。
    const emptyDefaults = loadConfig({ ...GOOD, DATA_DIR: '', SSO_BASE_URL: '', WEB_DIST_DIR: '' })
    expect(emptyDefaults.sso.baseUrl).toBe('http://localhost:4000')
    expect(slash(emptyDefaults.dbFile)).not.toBe('/tmp/tupor-test/tupor.sqlite')
    expect(slash(emptyDefaults.dbFile).endsWith('/apps/server/data/tupor.sqlite')).toBe(true)
    // 没有缺省的几个（secret / clientId）空串等同于没填，照旧致命。
    for (const key of ['SSO_CLIENT_SECRET', 'JWT_SECRET', 'SSO_CLIENT_ID']) {
      const run = () => loadConfig({ ...GOOD, [key]: '' })
      expect(run, key).toThrow(new RegExp(`^启动失败：环境变量 ${key} 未设置`))
    }
  })

  // ---- 死配置摘除：`WEB_ORIGIN` 曾经是「config 读了、全仓没人消费」的那一个（README §9.2 第 2 条）----
  // 留在 `.env.example` 里会让运维相信"改了这个就等于声明了回调 origin"，而回跳 origin 是浏览器
  // 当场从 `location.origin` 拼的（`apps/web/src/lib/sso.ts`）。摘掉之后这条用例钉两格：
  // 键不再进配置面，且老部署的 `.env` 里残留它不会改变任何行为（`loadConfig` 是按键名取值，多余键被忽略）。

  it('WEB_ORIGIN 不再是配置面的一员，残留的赋值也不许影响任何字段', () => {
    const withStray = loadConfig({ ...GOOD, WEB_ORIGIN: 'https://whatever.invalid' })
    expect('webOrigin' in withStray, 'config.ts 还在读那个键').toBe(false)
    expect(withStray, '一个没人消费的键不该改变任何行为').toEqual(loadConfig(GOOD))
  })

  // ---- 审查 M5：`WEB_DIST_DIR` 以前由 app.ts 直读 process.env，是全仓唯一一个绕过 loadConfig 的环境变量 ----
  // 不收口就没人校验它，也没人测它；Docker 里指错时现场只能看到一句"前端尚未构建"，查不到是谁指错的。

  it('SPA 产物目录走 config：缺省指向 apps/web/dist，显式给值就用它', () => {
    const dflt = loadConfig(GOOD)
    expect(slash(dflt.webDistDir).endsWith('/apps/web/dist'), `缺省算到了别处：${dflt.webDistDir}`).toBe(true)
    const over = loadConfig({ ...GOOD, WEB_DIST_DIR: '/srv/tupor/web' })
    expect(over.webDistDir).toBe('/srv/tupor/web')
    // 缺省值必须由 config 文件自己算：app.ts 与 config.ts 不在同一层，
    // 那句相对路径一旦被搬到另一层就会静默指错目录，所以这条断言不许改成"看起来像就行"。
    expect(slash(dflt.webDistDir)).not.toBe(slash(dflt.dataDir))
  })

  // ---- R23：NODE_ENV 决定 cookieSecure 与限流开关，拼错不许静默降级 ----

  it('NODE_ENV 拼错（Production / prod / 尾空格）启动失败，而不是换回一个不安全的运行时', () => {
    // 旧写法 `raw.NODE_ENV === 'production' || 'test' ? … : 'development'` 把任何别的值都当 development：
    // cookieSecure:false + rateLimit:null，而启动日志一片绿 —— 一个字母的运维失误就换来一个不安全运行时。
    for (const bad of ['Production', 'PRODUCTION', 'prod', 'production ', 'staging', 'Develop']) {
      const run = () => loadConfig({ ...GOOD, NODE_ENV: bad })
      expect(run, `NODE_ENV=${bad}`).toThrow(/^启动失败：环境变量 NODE_ENV/)
      expect(run, `NODE_ENV=${bad}`).toThrow(`只能是 development/test/production（当前值：${bad}）`)
    }
  })
  it('NODE_ENV 未设或空串才是 development，三个合法值原样给出', () => {
    expect(loadConfig({ ...GOOD, NODE_ENV: undefined }).env).toBe('development')
    expect(loadConfig({ ...GOOD, NODE_ENV: '' }).env).toBe('development')
    // development 依然是"不限流 + cookie 不 Secure"，这是本地开发的预期形态。
    expect(loadConfig({ ...GOOD, NODE_ENV: undefined })).toMatchObject({ cookieSecure: false, rateLimit: null })
    for (const ok of ['development', 'test', 'production']) {
      expect(loadConfig({ ...GOOD, NODE_ENV: ok }).env, `NODE_ENV=${ok}`).toBe(ok)
    }
  })
})

/**
 * R22 —— 真实库文件必须被 git 忽略。
 * `DATA_DIR` 缺省是 `apps/server/data/`（config.ts 的 `path.join(HERE, '..', 'data')`），Docker 里是 `data/`，
 * 而 `.gitignore` 里 `data/*.sqlite` 这类含斜杠的模式是根锚定的，盖不到 `apps/server/data/` —— 一次 `git add -A`
 * 就会把含全部用户行的 sqlite 提交进仓库。这里直接用 `git check-ignore` 问 git 本人，不接受"看着像忽略了"。
 *
 * R23 —— 仓库根 = **测试文件所在目录**（apps/server/test）再上三层：test → apps/server → apps → 仓库根。
 * 必须先 `path.dirname`：`path.resolve(fileURLToPath(import.meta.url), '..','..','..')` 里第一个 `..`
 * 抵掉的是文件名而不是目录，于是只落到 `<根>/apps`，git 被问的永远是 `apps/apps/server/data/*` 这种
 * 不存在的路径 —— 而 `check-ignore` 只按模式匹配、不看路径存在，四条正向断言照样全绿（假阳性）。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/**
 * `git rev-parse --is-inside-work-tree` 守卫：tarball / `npm pack` 出来的检出没有 `.git`，
 * 那时 `git check-ignore` 退的是 128（既不是 0 也不是 1），断言会变成"环境不对"的硬红 —— 该跳过就跳过。
 * 命中仓库根是否算对那条不依赖 git，所以它任何时候都执行。
 *
 * H18 —— 但"跳过"只能由 git 本人给出，不能由"这条命令没成功"给出。旧写法
 * `r.status !== 0 || r.stdout.trim() !== 'true'` 把**没装 git 的机器**（`spawnSync` 带 `r.error`、
 * `status === null`）一并判成"不在工作树"，于是下面两条 check-ignore 守卫被整体 `skipIf` 掉：
 * R22 那条"真实库文件必须被 .gitignore 忽略"的保护在无 git 的 CI 上变成空操作，而报告仍然全绿。
 * 现在拆成三种状态：git 不可执行 → 红并点名原因；git 可执行但这里不是工作树 → 才跳过；
 * 工作树 + git 可用 → 两条守卫必须真的执行（由 `NOT_A_GIT_WORK_TREE === !hasGitMetadata` 那条钉住）。
 */
const GIT_BIN = process.env.TUPOR_TEST_GIT_BIN ?? 'git'

const gitProbe = (() => {
  const r = spawnSync(GIT_BIN, ['rev-parse', '--is-inside-work-tree'], { cwd: ROOT, encoding: 'utf-8' })
  return { error: r.error, status: r.status, stdout: (r.stdout ?? '').trim() }
})()

/** git 根本跑不起来 = 环境问题，必须红；这不是"该跳过"的理由。 */
const GIT_UNAVAILABLE = gitProbe.error !== undefined

/** 只有 git 真的回答"这里不是工作树"才跳过那两条守卫。 */
const NOT_A_GIT_WORK_TREE = !GIT_UNAVAILABLE && gitProbe.status !== 0

/** 仓库根有没有 `.git`（linked worktree 里它是个写着 `gitdir:` 的文件，同样算存在）。 */
const HAS_GIT_METADATA = fs.existsSync(path.join(ROOT, '.git'))

/** 相对仓库根的 git 路径（git 的模式永远用 `/`，与开发机分隔符无关）。 */
const DATA_FILES = [
  'apps/server/data/tupor.sqlite',
  'apps/server/data/tupor.sqlite-wal',
  'apps/server/data/tupor.sqlite-shm',
  'data/tupor.sqlite',
]

/** 本仓的真实源码文件：任何忽略规则都不该命中它们，命中就说明规则写宽了（`data/` 写成了 `*` 之类）。 */
const SOURCE_FILES = ['apps/server/src/index.ts', 'apps/server/src/config.ts', 'apps/server/test/config.test.ts']

/**
 * 问 git 本人，两种模式各有理由（都是实测出来的）：
 * - 正向（数据目录）走**默认索引感知**模式：万一真有人把 sqlite `git add` 进去了，被跟踪的文件会让它退 1，
 *   这条断言就恰好在"该报警的时候"红 —— 那正是 R22 要防的事故本身。
 * - 反向（源码文件）必须加 **`--no-index`**：默认模式下"已跟踪"会盖过规则，哪怕 `.gitignore` 写成 `*`
 *   它也照样退 1，反向对照就成了没牙的摆设；只看规则时 `*` 让它退 0，这才真能拦住写宽的规则。
 */
const checkIgnore = (file: string, extra: readonly string[] = []): { status: number | null; detail: string } => {
  const r = spawnSync(GIT_BIN, ['check-ignore', ...extra, '-v', file], { cwd: ROOT, encoding: 'utf-8' })
  if (r.error) throw new Error(`git 无法执行：${r.error.message}`)
  return { status: r.status, detail: `${r.stdout.trim()} ${r.stderr.trim()}`.trim() }
}

describe('仓库根与 .gitignore 的数据目录规则', () => {
  it('仓库根就是测试文件所在目录的上三层 —— 那里才有 .gitignore 与 package.json', () => {
    // 仓库根算错时，下面两组 check-ignore 断言会一起变成"问 git 一组无关路径"，所以这条不依赖 git、先跑。
    expect(fs.existsSync(path.join(ROOT, '.gitignore')), `仓库根算错了：${ROOT}`).toBe(true)
    expect(fs.existsSync(path.join(ROOT, 'package.json')), `仓库根算错了：${ROOT}`).toBe(true)
  })
  it('git 不可执行必须红，只有"确实不在工作树"才允许跳过那两条守卫（H18）', () => {
    // 这条自己**从不 skipIf**：它存在的意义就是把"静默跳过"这件事变成一条具名的红。
    if (gitProbe.error !== undefined) {
      throw new Error(
        `测试环境没有可用的 git（命令「${GIT_BIN}」：${gitProbe.error.message}）。` +
          '「真实库文件必须被 .gitignore 忽略」这条 R22 保护不能因为 git 跑不起来就静默跳过 —— ' +
          '请安装 git，或用环境变量 TUPOR_TEST_GIT_BIN 指向一个可用的 git 可执行文件',
      )
    }
    // 跳过与否必须只由"仓库根到底有没有 .git"这个事实决定；两者不一致就说明 skipIf 在替环境问题开脱。
    expect(NOT_A_GIT_WORK_TREE, `git 在仓库根 ${ROOT}（.git 是否存在：${HAS_GIT_METADATA}）的判定与事实不符`)
      .toBe(!HAS_GIT_METADATA)
  })
  it.skipIf(NOT_A_GIT_WORK_TREE)('git check-ignore 认定各层级的 sqlite/wal/shm 都被忽略', () => {
    for (const file of DATA_FILES) {
      const { status, detail } = checkIgnore(file)
      expect(status, `${file} 未被忽略（git 输出：${detail}）`).toBe(0)
    }
  })
  it.skipIf(NOT_A_GIT_WORK_TREE)('反向对照：源码文件必须不被忽略，否则"什么都忽略"的规则也能让上面四条全绿', () => {
    for (const file of SOURCE_FILES) {
      const { status, detail } = checkIgnore(file, ['--no-index'])
      expect(status, `${file} 竟被规则判为忽略（命中：${detail}）`).toBe(1)
    }
  })
})

/**
 * P8（spec §5 R-P3-3、§7.5）—— 四枚新环境变量：`ALLOWED_ORIGINS` + 三枚 VAPID。
 *
 * 每条断言各守一条不变量，受害者点名在注释里：
 * - `allowedOrigins` 缺省空数组：这是"同源部署一个 CORS 头都不发"的唯一来源。若缺省变成
 *   `['*']` 或 `['https://localhost']`，apk 之外任何网页带 Bearer 打 API 都能过（`cors.test.ts` 的第 2 格）。
 * - 逗号分隔 / 去空白 / 去重：运维在 `.env` 里一定会写成 `a, b` 带空格；不 trim 的话白名单里
 *   存的是 `' b'`，而 `Origin` 头是 `'b'`，精确匹配永远不命中 —— 表现是"我明明配了白名单，apk 还是跨源失败"。
 * - `*` 一律丢：通配等于把 §12「精确匹配，不做通配」那句话作废，而且它会**看起来**像配置生效了。
 * - VAPID 三枚要么齐全要么整套为 null：只设公钥就"启用"，dispatcher 会在每一轮里拿一枚不存在的私钥
 *   去签 VAPID（spec §7.5 的"不许假装能推"）。
 * - 私钥形态可缺、不可"半个"：部分设置必须大声回落，因为现场读不到那行日志的人会以为推送开了。
 */
describe('loadConfig：P3 推送与跨源的四枚键', () => {
  /**
   * 一对真 P-256 密钥（Node 原生生成，不经 `web-push`），用来喂"齐全"那一格。
   * **私钥这里给的是 PKCS#8 DER 的 base64url** —— 运维从 openssl 那条路拿到的就是这一种，
   * 而 `web-push` 要的是 32 字节裸 d，所以这一格盯的正是 `normalizePrivateKey()` 那一次折算
   * （裸 d 那一支由下面「DER 与裸 d 折成同一个」和最后一条用例覆盖）。
   */
  const keypair = (): { publicKey: string; privateKey: string } => {
    const kp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const jwk = kp.publicKey.export({ format: 'jwk' })
    const raw = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x as string, 'base64'), Buffer.from(jwk.y as string, 'base64')])
    return { publicKey: raw.toString('base64url'), privateKey: kp.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url') }
  }

  /** 同一对密钥的两种写法：DER 与裸 d 必须折出同一个值（否则 `.env` 里换写法就换了一把钥匙）。 */
  it('VAPID 私钥：PKCS#8 DER 与 32 字节裸 d 折成同一个值，公钥与 subject 原样不动', () => {
    const k = keypair()
    const der = loadConfig({ ...GOOD, VAPID_PUBLIC_KEY: k.publicKey, VAPID_PRIVATE_KEY: k.privateKey, VAPID_SUBJECT: 'mailto:a@b.c' }).vapid
    expect(der, '前置条件：DER 必须被收下').not.toBeNull()
    const rawOfSame = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const jwkPub = rawOfSame.publicKey.export({ format: 'jwk' })
    const same = {
      publicKey: Buffer.concat([Buffer.from([0x04]), Buffer.from(jwkPub.x as string, 'base64'), Buffer.from(jwkPub.y as string, 'base64')]).toString('base64url'),
      der: rawOfSame.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
      d: rawOfSame.privateKey.export({ format: 'jwk' }).d as string,
    }
    const fromDer = loadConfig({ ...GOOD, VAPID_PUBLIC_KEY: same.publicKey, VAPID_PRIVATE_KEY: same.der, VAPID_SUBJECT: 'mailto:a@b.c' }).vapid!
    const fromRaw = loadConfig({ ...GOOD, VAPID_PUBLIC_KEY: same.publicKey, VAPID_PRIVATE_KEY: same.d, VAPID_SUBJECT: 'mailto:a@b.c' }).vapid!
    expect(fromDer.privateKey, '两种写法必须落到同一个私钥上').toBe(fromRaw.privateKey)
    expect(fromRaw.privateKey, '裸 d 原样保留').toBe(same.d)
    expect(Buffer.from(same.d, 'base64url').length).toBe(32)
    expect(fromDer.publicKey).toBe(same.publicKey)
    expect(der!.publicKey, '公钥不参与折算').toBe(k.publicKey)
  })

  it('ALLOWED_ORIGINS 缺省 = 空数组（空 = 一个 CORS 头都不发）', () => {
    expect(loadConfig(GOOD).allowedOrigins).toEqual([])
    expect(loadConfig({ ...GOOD, ALLOWED_ORIGINS: '' }).allowedOrigins, '空串与没设同值（R23）').toEqual([])
    expect(loadConfig({ ...GOOD, ALLOWED_ORIGINS: ' , , ' }).allowedOrigins, '只有逗号和空白的串同样算没配').toEqual([])
  })

  it('ALLOWED_ORIGINS：逗号分隔 + 每项去空白 + 去重，顺序按写下的次序', () => {
    expect(loadConfig({ ...GOOD, ALLOWED_ORIGINS: ' https://a.test,https://b.test , ' }).allowedOrigins)
      .toEqual(['https://a.test', 'https://b.test'])
    expect(loadConfig({ ...GOOD, ALLOWED_ORIGINS: 'https://a.test,https://a.test' }).allowedOrigins,
      '去重不是洁癖：重复项会让白名单的长度与实际条目数不一致').toEqual(['https://a.test'])
  })

  it('ALLOWED_ORIGINS 里的通配一律丢进白名单之外并大声说一句（spec §12 不做通配）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const c = loadConfig({ ...GOOD, ALLOWED_ORIGINS: '*,https://a.test' })
    expect(c.allowedOrigins, '通配是 CORS 的门口：白名单里不许出现 *').not.toContain('*')
    expect(c.allowedOrigins).toEqual(['https://a.test'])
    const line = warn.mock.calls.map((x) => String(x[0])).join(' ')
    expect(line, '丢掉的那一项必须点名，否则运维会以为 * 生效了').toContain('*')
    expect(line).toContain('ALLOWED_ORIGINS')
    warn.mockRestore()
  })

  it('ALLOWED_ORIGINS：带路径的条目丢掉并点名，纯尾斜杠规范化后保留（Origin 头永远没有路径）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const c = loadConfig({ ...GOOD, ALLOWED_ORIGINS: 'https://a.test/app,https://b.test/,https://c.test' })
    expect(c.allowedOrigins, 'https://a.test/app 永远匹配不上任何 Origin 头，不该留在白名单里').toEqual(['https://b.test', 'https://c.test'])
    const line = warn.mock.calls.map((x) => String(x[0])).join(' ')
    expect(line, '丢掉的那一项必须点名').toContain('https://a.test/app')
    expect(line, '只剥尾斜杠的这一格不算被丢掉，不该出现在点名里').not.toContain('https://b.test')
    warn.mockRestore()
  })

  it('VAPID 三枚齐全时交出去：公钥与 subject 原样，私钥折成 32 字节裸 d；缺任何一枚就整套为 null 并点名缺哪一枚', () => {
    const k = keypair()
    const full = { ...GOOD, VAPID_PUBLIC_KEY: k.publicKey, VAPID_PRIVATE_KEY: k.privateKey, VAPID_SUBJECT: 'mailto:admin@wildcreator.top' }
    const got = loadConfig(full).vapid
    expect(got, '三枚齐全就该是启用态').not.toBeNull()
    expect(got!.publicKey).toBe(k.publicKey)
    expect(got!.subject).toBe('mailto:admin@wildcreator.top')
    // 上面那句 `toEqual({privateKey: k.privateKey})`（接手前那一版）**测的是错的契约**：
    // `k.privateKey` 是 PKCS#8 DER，而 `web-push` 的签名函数只认 `decoded.length === 32`，
    // 原样交出去会让"配置齐全"与"能签出 JWT"变成两回事。断言因此改成钉住折算结果。
    expect(Buffer.from(got!.privateKey, 'base64url').length, '交出去的私钥必须是裸 d（32 字节）').toBe(32)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const missing of ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT'] as const) {
      warn.mockClear()
      const over: Record<string, string> = { ...full }
      delete over[missing]
      expect(loadConfig(over).vapid, `${missing} 缺席时不许假装能推`).toBeNull()
      const line = warn.mock.calls.map((x) => String(x[0])).join(' ')
      expect(line, '必须点名是哪一个键没设').toContain(missing)
      expect(line).toContain('Web Push')
    }
    warn.mockRestore()
  })

  it('三枚 VAPID 一个都没设 = 静默关闭（本机与开发环境的常态），不当成配置错误', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(loadConfig(GOOD).vapid).toBeNull()
    expect(warn.mock.calls.map((x) => String(x[0])).join(' '), '什么都没配时不该喊叫')
      .not.toContain('VAPID')
    warn.mockRestore()
  })

  it('VAPID_SUBJECT 必须是 mailto:/https: 形态（Web Push 规范只认这两种），非法就整套关闭', () => {
    const k = keypair()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const bad of ['admin@wildcreator.top', 'ftp://a.test', '', '  ']) {
      warn.mockClear()
      expect(loadConfig({ ...GOOD, VAPID_PUBLIC_KEY: k.publicKey, VAPID_PRIVATE_KEY: k.privateKey, VAPID_SUBJECT: bad }).vapid, bad).toBeNull()
      expect(warn.mock.calls.map((x) => String(x[0])).join(' ')).toContain('VAPID_SUBJECT')
    }
    for (const good of ['mailto:admin@wildcreator.top', 'https://wildcreator.top/contact']) {
      expect(loadConfig({ ...GOOD, VAPID_PUBLIC_KEY: k.publicKey, VAPID_PRIVATE_KEY: k.privateKey, VAPID_SUBJECT: good }).vapid, good).not.toBeNull()
    }
    warn.mockRestore()
  })

  it('VAPID 公钥必须是 base64url 的 65 字节未压缩点（0x04 开头），私钥必须能当真密钥读出来', () => {
    const k = keypair()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // 公钥：十六进制串、压缩点（33 字节）、随机 base64url 都不算。
    for (const bad of [Buffer.from('04'.repeat(65), 'hex').toString('base64url').slice(0, 80), 'AAAA', k.publicKey.replace(/^./, 'A')]) {
      expect(loadConfig({ ...GOOD, VAPID_PUBLIC_KEY: bad, VAPID_PRIVATE_KEY: k.privateKey, VAPID_SUBJECT: 'mailto:a@b.c' }).vapid, bad).toBeNull()
    }
    // 压缩点那一格单独验一次：它是 33 字节的合法 EC 点，长度不对就必须拒。
    const jwk = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' })
    const compressed = Buffer.concat([Buffer.from([0x02]), Buffer.from(jwk.x as string, 'base64')]).toString('base64url')
    expect(compressed.length).toBe(44)
    expect(loadConfig({ ...GOOD, VAPID_PUBLIC_KEY: compressed, VAPID_PRIVATE_KEY: k.privateKey, VAPID_SUBJECT: 'mailto:a@b.c' }).vapid, '压缩点不是 Web Push 的 keyid 形状').toBeNull()
    // 私钥：32 字节裸 d（web-push 自己 generateVAPIDKeys 的形状）与 PKCS#8 DER 两种都收，胡写的串拒。
    expect(loadConfig({ ...GOOD, VAPID_PUBLIC_KEY: k.publicKey, VAPID_PRIVATE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', VAPID_SUBJECT: 'mailto:a@b.c' }).vapid, '裸 32 字节私钥是 web-push 的原生产物，不能拒').not.toBeNull()
    expect(loadConfig({ ...GOOD, VAPID_PUBLIC_KEY: k.publicKey, VAPID_PRIVATE_KEY: '这不是base64url!!', VAPID_SUBJECT: 'mailto:a@b.c' }).vapid).toBeNull()
    expect(warn.mock.calls.length, '每一格非法都必须喊一句，不许静默降级成"没配"').toBeGreaterThan(0)
    warn.mockRestore()
  })
})
