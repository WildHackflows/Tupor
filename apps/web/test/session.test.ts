import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STATUS_TEXT, initialStatus, type PushResponse, type Task } from '@tupor/core'
import { SyncEngine } from '@tupor/core/sync/engine'
import { makeSyncApi, serverMessage } from '../src/lib/api.js'
import { currentAdapter, currentUserId, dbNameFor, dropLocalDb, ensureAdapter, openDatabase } from '../src/lib/db.js'
import { LAST_USER_KEY, offlineBoot, readRememberedUser } from '../src/lib/last-user.js'
import { isPublicShell } from '../src/router.js'
import { addList, addTask, bootstrap, byId, reload, reloadCounter, state } from '../src/stores/data.js'
import { attachEngine, engine as currentEngine, onStatus, sync } from '../src/stores/sync.js'
import {
  exchangeCode, isMeUser, probe, refresh, reportTimezone, requireUser, requireUserId, session, signOut,
} from '../src/stores/session.js'
import { AUTH_EXPIRED_BODY, jsonResponse, loginAndBootstrap, mePayload, must, stubFetch } from './helpers/identity.js'

beforeEach(() => loginAndBootstrap('u1'))

/** 一轮同步之后必须落回原样，别让 needsRelogin 与引擎实例串到下一个用例。 */
const resetSync = (): void => {
  attachEngine(null)
  Object.assign(sync, initialStatus())
}

describe('续期只有一个点，住在 API 层（R33-6）', () => {
  it('401 的一轮之后 needsRelogin 置起、脏队列原样不动、/api/auth/refresh 只被打一次', async () => {
    const list = await addList('清单')
    await addTask({ title: '等着推的任务', list_id: list.id })
    const adapter = await ensureAdapter('u1')
    const dirtyBefore = await adapter.listDirty()
    expect(dirtyBefore).toHaveLength(2)
    const snapshot = JSON.stringify(dirtyBefore)

    const stub = stubFetch(async () => jsonResponse(401, AUTH_EXPIRED_BODY))
    try {
      const engine = new SyncEngine({ adapter, api: makeSyncApi(refresh, { fetchImpl: stub.impl }), onStatus })
      attachEngine(engine)

      await engine.syncOnce()
      await reload()   // 观察者在 syncing:false 时发起了重读，排队之后再落一次，别让尾巴漏给下一个用例

      expect(sync.needsRelogin).toBe(true)
      expect(sync.message).toBe(STATUS_TEXT.relogin)
      expect(sync.syncing).toBe(false)
      expect(JSON.stringify(await adapter.listDirty()), '登录失效只许暂停同步，绝不清空本地数据')
        .toBe(snapshot)
      // 这条是本用例的判据（结构上的「不许设 onAuthExpired」由下面那条 attachEngine 用例守）：
      // 两处都设续期点时，这一格就是 2 —— 第二发会把手上那枚 AT 的第二次轮转作废。
      expect(stub.calls.filter((u) => u === '/api/auth/refresh'), '一次 401 换来两发 /api/auth/refresh：用户明明在线却被弹去登录')
        .toHaveLength(1)
      expect(stub.calls.filter((u) => u === '/api/sync/push'), '续期失败之后不许原地重发').toHaveLength(1)
      expect(engine.onAuthExpired, '装配层给引擎挂上第二个续期点就是上面那一格的元凶').toBeNull()
      expect(state.tasks.map((t) => t.title)).toEqual(['等着推的任务'])
    } finally {
      stub.restore()
      resetSync()
    }
  })

  it('续期成功时同一轮只重发一次，needsRelogin 不许亮', async () => {
    const list = await addList('清单')
    const task = await addTask({ title: 'x', list_id: list.id })
    const adapter = await ensureAdapter('u1')
    let pushAttempts = 0

    const stub = stubFetch(async (url) => {
      if (url === '/api/auth/refresh') return jsonResponse(200, { ok: true })
      if (url === '/api/me') return jsonResponse(200, mePayload('u1'))
      if (url === '/api/sync/push') {
        pushAttempts += 1
        if (pushAttempts === 1) return jsonResponse(401, AUTH_EXPIRED_BODY)
        const body: PushResponse = {
          accepted: [{ table: 'lists', id: list.id, rev: 1 }, { table: 'tasks', id: task.id, rev: 1 }],
          conflicts: [], rejected: [], server_now: 1, clock_skew: false,
        }
        return jsonResponse(200, body)
      }
      if (url.startsWith('/api/sync/pull')) return jsonResponse(200, { rows: [], next_rev: 1, has_more: false })
      return jsonResponse(500, { error: { code: 'SERVER', message: '不该打到这一条' } })
    })
    try {
      const engine = new SyncEngine({ adapter, api: makeSyncApi(refresh, { fetchImpl: stub.impl }), onStatus })
      attachEngine(engine)

      await engine.syncOnce()
      await reload()

      expect(pushAttempts, 'API 层成功续期后重发一次就收手').toBe(2)
      expect(stub.calls.filter((u) => u === '/api/auth/refresh')).toHaveLength(1)
      expect(sync.needsRelogin).toBe(false)
      expect(sync.online).toBe(true)
      expect(sync.pending).toBe(0)
      expect(await adapter.listDirty(), '推平的行由引擎清脏，装配层不许代劳').toEqual([])
    } finally {
      stub.restore()
      resetSync()
    }
  })

  it('attachEngine 只登记实例：既不设 onAuthExpired，也不许留着上一位的引擎', async () => {
    const adapter = await ensureAdapter('u1')
    const engine = new SyncEngine({ adapter, api: makeSyncApi(refresh), onStatus })
    attachEngine(engine)
    try {
      expect(currentEngine(), '数据写入路径要靠它通知引擎').toBe(engine)
      expect(engine.onAuthExpired).toBeNull()
    } finally {
      attachEngine(null)
    }
    expect(currentEngine()).toBeNull()
  })

  it('一轮结束（onStatus 收到 syncing:false）之后才重读本地表（R33-9 的另一半）', async () => {
    const adapter = await ensureAdapter('u1')
    const before = reloadCounter.calls
    const stub = stubFetch(async () => jsonResponse(401, AUTH_EXPIRED_BODY))
    try {
      const engine = new SyncEngine({ adapter, api: makeSyncApi(refresh, { fetchImpl: stub.impl }), onStatus })
      attachEngine(engine)

      await engine.syncOnce()
      await reload()

      expect(reloadCounter.calls, '引擎每轮收尾都要把本地表重读一次，否则远端拉下来的行界面看不见')
        .toBeGreaterThanOrEqual(before + 1)
    } finally {
      stub.restore()
      resetSync()
    }
  })
})

describe('响应形状一律运行时窄化（R33-3）', () => {
  it('isMeUser 只认真形状：缺字段、role 不在白名单、数组与 null 全拒', () => {
    expect(isMeUser({ id: 'u1', username: 'tester', role: 'user', timezone: 'UTC' })).toBe(true)
    expect(isMeUser({ id: 'u1', username: 'tester', role: 'owner', timezone: 'UTC' })).toBe(false)
    expect(isMeUser({ id: 'u1', username: 'tester' })).toBe(false)
    expect(isMeUser({ id: '', username: 'tester', role: 'user', timezone: 'UTC' })).toBe(false)
    expect(isMeUser([])).toBe(false)
    expect(isMeUser(null)).toBe(false)
    expect(isMeUser('u1')).toBe(false)
  })

  it('serverMessage 只取 error.message，其余形状给 null（中文永远不参与控制流）', () => {
    expect(serverMessage({ error: { code: 'AUTH_EXPIRED', message: '会话已失效，请重新登录' } }))
      .toBe('会话已失效，请重新登录')
    expect(serverMessage({ error: { code: 'AUTH_EXPIRED' } })).toBeNull()
    expect(serverMessage({ error: { message: '' } })).toBeNull()
    expect(serverMessage({ message: '顶层那格不算错误体' })).toBeNull()
    expect(serverMessage(null)).toBeNull()
    expect(serverMessage('会话已失效')).toBeNull()
  })

  it('probe 拿到畸形的 200 就当没登录，绝不把半截对象写进 session', async () => {
    const stub = stubFetch(async () => jsonResponse(200, { user: { id: 'u1' } }))
    try {
      expect(await probe()).toBe(false)
      expect(session.user).toBeNull()
      expect(session.state).toBe('anon')
    } finally {
      stub.restore()
    }
  })

  it('probe 拿到权威形状就立身份，usage 那些没在用的多余字段照收', async () => {
    const stub = stubFetch(async () => jsonResponse(200, mePayload('u9', 'Asia/Shanghai')))
    try {
      expect(await probe()).toBe(true)
      expect(requireUserId()).toBe('u9')
      expect(requireUser().timezone).toBe('Asia/Shanghai')
    } finally {
      stub.restore()
    }
  })

  it('exchangeCode 用服务器的中文说明失败，形状不对时落到中文兜底文案', async () => {
    const expired = stubFetch(async () => jsonResponse(400, AUTH_EXPIRED_BODY))
    try {
      await expect(exchangeCode('code-1')).rejects.toThrow(/会话已失效，请重新登录/)
    } finally {
      expired.restore()
    }

    const garbage = stubFetch(async () => jsonResponse(400, '不是错误体'))
    try {
      await expect(exchangeCode('code-2')).rejects.toThrow(/登录失败，请重试/)
    } finally {
      garbage.restore()
    }

    const ok = stubFetch(async (url) =>
      url === '/api/sso/exchange' ? jsonResponse(200, { user: mePayload('u1').user }) : jsonResponse(500, {}),
    )
    try {
      await exchangeCode('code-3')
      expect(requireUserId()).toBe('u1')
      expect(currentAdapter(), '登录后要把这条身份的连接打开').not.toBeNull()
    } finally {
      ok.restore()
    }
  })

  it('refresh 失败清空身份但绝不动本地数据（spec §6：登录失效只暂停同步）', async () => {
    const list = await addList('清单')
    const task = await addTask({ title: '别删我', list_id: list.id })
    const adapter = must(currentAdapter(), '当前适配器')
    const stub = stubFetch(async () => jsonResponse(401, AUTH_EXPIRED_BODY))
    try {
      expect(await refresh()).toBe(false)
    } finally {
      stub.restore()
    }

    // 身份保留、状态落 'expired'：清掉身份就是让 `requireUserId()` 抛「本地数据库尚未就绪」，
    // 用户眼前正在编辑的那一条会当场记不下去 —— 那是 §6「绝不清空本地数据」在读侧的另一半。
    expect(session.user?.id).toBe('u1')
    expect(session.state).toBe('expired')
    expect(must(await byId<Task>('tasks', task.id), '登录失效不许把本地任务抹掉').title).toBe('别删我')
    expect(await adapter.listDirty()).toHaveLength(2)
    expect(currentAdapter()).not.toBeNull()

    // 失效期间仍然可写：这条写入进队列，等下一次登录/续期成功后由引擎推上去。
    const later = await addTask({ title: '失效期间也要记得下', list_id: list.id })
    expect(state.tasks.some((t) => t.id === later.id), '登录失效不是将本地改成只读').toBe(true)
    expect(await adapter.listDirty(), '队列应当是三行').toHaveLength(3)
  })
})

describe('离线身份恢复（R45-2：「暂时确认不了身份」不等于「没有身份」）', () => {
  /** 这一格的主角：一次真兑换换来的身份（`u7`，与文件级夹具的 `u1` 分开，免得串库）。 */
  const ME = mePayload('u7', 'Asia/Shanghai').user

  beforeEach(() => {
    // `localStorage` 与 `offlineBoot` 都是跨用例的机器状态：不复位就是"上一格记下的身份替这一格答话"。
    localStorage.clear()
    offlineBoot.on = false
  })

  afterEach(async () => {
    offlineBoot.on = false
    localStorage.clear()
    await dropLocalDb('u7')
  })

  /** 记录点只认兑换那一次（R45-2①），所以前置也走真 `exchangeCode`，不直接手写 `localStorage`。 */
  const exchangeOnce = async (code: string): Promise<void> => {
    const stub = stubFetch(async (url) =>
      url === '/api/sso/exchange' ? jsonResponse(200, { user: ME }) : jsonResponse(401, AUTH_EXPIRED_BODY))
    try {
      await exchangeCode(code)
    } finally {
      stub.restore()
    }
  }

  const offline = (): ReturnType<typeof stubFetch> => stubFetch(async () => { throw new TypeError('Failed to fetch') })

  it('兑换成功那一次把身份记进 localStorage：键名单一，值里没有凭据形状', async () => {
    await exchangeOnce('code-1')
    expect(readRememberedUser()?.id).toBe('u7')
    expect(Object.keys(localStorage), `键名不再是单一来源：${Object.keys(localStorage).join(', ')}`).toEqual([LAST_USER_KEY])
    // 记的是身份元数据，不是凭据：整条 JSON 里不许出现 token 的影子（凭据只在 httpOnly cookie 里）。
    expect(localStorage.getItem(LAST_USER_KEY)).not.toMatch(/tupor_at|tupor_rt|token/i)
  })

  it('`fetch` reject + 存有上次身份 ⇒ 状态落 expired、那条库被装配、不是公开壳（R45-2②）', async () => {
    await exchangeOnce('code-1')
    expect(session.state).toBe('authed')
    // 冷启动那一格的真实形状是"手里一条连接都没有"。兑换那一次已经把 u7 那条库**开着**了，
    // 不先把它关掉，下面那句 `currentUserId()` 会被上一次登录剩下来的连接顶绿 ——
    // 这一格是等价变异（摘掉 `probe()` 里的 `ensureAdapter` 却照样全绿）实测出来的。
    // 数据在不在由 e2e ⑦ 那一格在真浏览器里管（那里才有真的冷启动 + 真的库内容）。
    await dropLocalDb('u7')
    expect(currentUserId(), '复位没生效：手里还留着上一条连接').toBeNull()

    const down = offline()
    try {
      expect(await probe(), '没问过服务器就不许回报"续上了"（`refresh()` 的那一位靠它决定是否重发本轮）').toBe(false)
    } finally {
      down.restore()
    }

    expect(session.state, '这一格借的是 R35-2 已有的语义，不新增第五种状态').toBe('expired')
    expect(requireUserId(), '清掉身份 = 本地数据当场用不了，正是被抓到的那一格').toBe('u7')
    expect(currentUserId(), '库没装配起来就还是那句「本地数据库尚未就绪」').toBe('u7')
    expect(currentAdapter(), '适配器没立起来').not.toBeNull()
    expect(offlineBoot.on).toBe(true)
    expect(isPublicShell(), '把"确认不了"当"没有"就是把用户送去 /login').toBe(false)
  })

  it('服务器答了 401 的那一支不许被当成本地可用的 expired（照旧 anon + 公开壳）', async () => {
    await exchangeOnce('code-1')
    // 先走一次"离线恢复"（`offlineBoot.on` 立起来、状态借的是 expired），再让服务器**答话**：
    // 网络活了而会话真死了 —— 这一轮之后那一位必须落回去，否则顶栏永远读不出「登录已失效」，
    // 而 `isPublicShell()` 那一侧也永远等不到"这台浏览器没有身份"这句话。
    // （这一格是等价变异实测出来的：只断"401 之后是 false"而不当真做过一次离线恢复，摘掉那句
    // `offlineBoot.on = false` 也照样全绿。）
    await dropLocalDb('u7')
    const down = offline()
    try {
      expect(await probe()).toBe(false)
    } finally {
      down.restore()
    }
    expect(offlineBoot.on, '前置没立起来，下面那句断言就是空的').toBe(true)
    expect(session.state).toBe('expired')

    const answered = stubFetch(async () => jsonResponse(401, AUTH_EXPIRED_BODY))
    try {
      expect(await probe()).toBe(false)
    } finally {
      answered.restore()
    }
    expect(session.state, '服务器说了"没有身份"就是没有身份，离线恢复不能替它说话').toBe('anon')
    expect(session.user).toBeNull()
    expect(offlineBoot.on, '已经问过服务器了就不该还挂着"离线恢复"那一位').toBe(false)
    expect(isPublicShell()).toBe(true)
  })

  it('连不上且本机从没记过身份 ⇒ 照旧抛出、状态留在 unknown（R45-3 的诚实边界）', async () => {
    session.user = null
    session.state = 'unknown'
    const down = offline()
    try {
      await expect(probe()).rejects.toThrow(/Failed to fetch/)
    } finally {
      down.restore()
    }
    expect(session.state).toBe('unknown')
    expect(offlineBoot.on).toBe(false)
    expect(isPublicShell(), '第一次用就没联网过：这一格仍然只能看登录屏').toBe(true)
  })

  it('localStorage 抛（隐私模式）⇒ 登录照常，读那一侧也自己吞掉（R45-2①）', async () => {
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('SecurityError') })
    const reads = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('SecurityError') })
    try {
      // 写不进去：兑换必须照样成功 —— 这一格丢的只是"下次离线也能进去"的便利。
      await exchangeOnce('code-privacy')
      expect(session.state).toBe('authed')
      expect(requireUserId()).toBe('u7')
      // 读也抛：`readRememberedUser()` 必须给 null，而不是把 `probe()` 弄成新的一种白屏 ——
      // 冷启动那一支照旧把异常交回调用方那两处 `.catch`，状态留在 `unknown`（与上一条同一口径）。
      session.user = null
      session.state = 'unknown'
      const down = offline()
      try {
        await expect(probe()).rejects.toThrow(/Failed to fetch/)
      } finally {
        down.restore()
      }
      expect(session.state).toBe('unknown')
      expect(offlineBoot.on).toBe(false)
    } finally {
      reads.mockRestore()
      writes.mockRestore()
    }
  })

  it('登出与注销收尾把那条身份忘掉（A 登出、B 登录之后 B 离线不许进 A 的库）', async () => {
    await exchangeOnce('code-1')
    expect(readRememberedUser(), '兑换那一次没记下东西').not.toBeNull()

    const out = stubFetch(async () => jsonResponse(200, { ok: true }))
    try {
      await signOut()
    } finally {
      out.restore()
    }
    expect(readRememberedUser(), '库都删了还留着钥匙 = 下一位离线打开进的是上一位的库').toBeNull()
    expect(offlineBoot.on).toBe(false)
  })
})

describe('登出与清库（R33-1 的调用方一侧）', () => {
  /**
   * 不经过 `loginAndBootstrap` 的那次 drop，直接把库重开一遍。
   * 少了这一步，「本地库已清空」就只是调用方自己给自己看的标志位 —— 上一次没真删掉时断言照样绿。
   */
  const reopen = async (): Promise<void> => {
    session.user = { id: 'u1', username: 'tester', role: 'user', timezone: 'UTC' }
    session.state = 'authed'
    await bootstrap('u1')
  }

  it('signOut 三件都做成：服务器吊销、本地库删干净、身份落到 anon', async () => {
    await addList('A 的清单')
    const stub = stubFetch(async () => jsonResponse(200, { ok: true }))
    try {
      await signOut()
      expect(stub.calls).toEqual(['/api/auth/logout'])
    } finally {
      stub.restore()
    }

    expect(session.user).toBeNull()
    expect(session.state).toBe('anon')
    expect(currentAdapter()).toBeNull()
    await reopen()
    expect(state.lists, '库还在就是「假装删干净」：B 登录会看见 A 的任务').toEqual([])
    expect(await (await ensureAdapter('u1')).listDirty()).toEqual([])
  })

  it('本地没清干净时 signOut 必须把那句话冒到调用方，但身份与状态照样落到 anon', async () => {
    await addList('A 的清单')
    const intruder = await openDatabase(dbNameFor('u1'))
    const stub = stubFetch(async () => jsonResponse(200, { ok: true }))
    try {
      await expect(signOut()).rejects.toThrow(/占用|未能删除/)
      expect(session.user).toBeNull()
      expect(session.state).toBe('anon')
      expect(currentAdapter()).toBeNull()
    } finally {
      stub.restore()
      intruder.close()
    }
    // 这里不再断「库还在不在」：那条挂起的 deleteDatabase 请求在 intruder 关掉的瞬间就会跑完，
    // 断它等不等得到是挂钟运气。「删不成必须报错」由上面那句 rejects 守着（`data.test.ts` 里
    // `删库真的把行抹掉` 那条走的是没有 blocked 的正常通路）。
  })

  it('身份已经丢了（续期失败后再登出）也要把手里那条连接对应的库删掉', async () => {
    await addList('A 的清单')
    session.user = null
    session.state = 'anon'
    const stub = stubFetch(async () => jsonResponse(200, { ok: true }))
    try {
      await signOut()
    } finally {
      stub.restore()
    }

    expect(currentAdapter()).toBeNull()
    await reopen()
    expect(state.lists, 'A 登出、B 登录看见 A 的任务就是这一格漏掉的现场').toEqual([])
  })

  it('服务器登出失败不阻断本地清理，但失败原因要冒出来', async () => {
    await addList('A 的清单')
    const stub = stubFetch(async () => jsonResponse(500, { error: { code: 'SERVER', message: '服务器繁忙' } }))
    try {
      await expect(signOut()).rejects.toThrow(/服务器繁忙/)
    } finally {
      stub.restore()
    }
    expect(session.state).toBe('anon')
    await reopen()
    expect(state.lists).toEqual([])
  })
})

describe('时区上报（PATCH /api/me 的形状也要窄化）', () => {
  const machineTz = Intl.DateTimeFormat().resolvedOptions().timeZone

  it('一致或没身份时一个请求都不发', async () => {
    const stub = stubFetch(async () => jsonResponse(500, {}))
    try {
      if (session.user) session.user.timezone = machineTz
      await reportTimezone()
      expect(session.user?.timezone).toBe(machineTz)

      session.user = null
      await reportTimezone()
      expect(stub.calls, '未登录没有身份可上报').toEqual([])
    } finally {
      stub.restore()
    }
  })

  it('不一致时按服务器回声的那一份更新；服务器没接受就不许自己改本地', async () => {
    const patched = stubFetch(async (url, init) => {
      expect(url).toBe('/api/me')
      expect(init?.method).toBe('PATCH')
      return jsonResponse(200, { ok: true, timezone: machineTz })
    })
    try {
      session.user = { id: 'u1', username: 'tester', role: 'user', timezone: 'UTC' }
      await reportTimezone()
      expect(patched.calls).toEqual(['/api/me'])
      expect(session.user?.timezone).toBe(machineTz)
    } finally {
      patched.restore()
    }

    const rejected = stubFetch(async () => jsonResponse(400, { error: { code: 'INVALID_ROW', message: '时区不是合法的 IANA 名称（形如 Asia/Shanghai），请重新选择' } }))
    try {
      session.user = { id: 'u1', username: 'tester', role: 'user', timezone: 'UTC' }
      await expect(reportTimezone()).rejects.toThrow(/时区不是合法的 IANA 名称/)
      expect(session.user?.timezone).toBe('UTC')
    } finally {
      rejected.restore()
    }

    const malformed = stubFetch(async () => jsonResponse(200, { ok: true }))
    try {
      session.user = { id: 'u1', username: 'tester', role: 'user', timezone: 'UTC' }
      await expect(reportTimezone()).rejects.toThrow(/时区上报失败/)
      expect(session.user?.timezone).toBe('UTC')
    } finally {
      malformed.restore()
    }
  })
})

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const listTs = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    return entry.isDirectory() ? listTs(full) : [full]
  }).filter((f) => f.endsWith('.ts'))

/** 注释里出现 `session.user` 是给人看的说明，不是读取处：先把注释剥掉再扫。 */
const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

describe('身份读取口径的结构守卫（R33-7）', () => {
  const sources = listTs(path.join(WEB_ROOT, 'src'))

  it('stores/session.ts 之外不许直接读 session.user', () => {
    const offenders = sources
      .filter((f) => path.basename(f) !== 'session.ts')
      .filter((f) => stripComments(readFileSync(f, 'utf8')).includes('session.user'))
    expect(offenders, '身份读取一律走 requireUser() / requireUserId() / userTimezone()，别处不许摸 session.user').toEqual([])
  })

  it('装配层里一个 `!` 非空断言都不许留', () => {
    const offenders = sources.filter((f) => /[\w)\]]!(?:\.|\[)/.test(stripComments(readFileSync(f, 'utf8'))))
    expect(offenders, '非空断言把「取不到身份」压成运行时的 TypeError，界面只会白屏').toEqual([])
  })
})
