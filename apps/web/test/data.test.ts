import { beforeEach, describe, expect, it, vi } from 'vitest'
import { initialStatus, taskTagId, trashTasks, uuidv7, type List, type SyncLogRow, type Task, type TaskTag } from '@tupor/core'
import { currentAdapter, dbNameFor, dropLocalDb, ensureAdapter, nextStamp, openDatabase } from '../src/lib/db.js'
import {
  addList, addTag, addTask, attachTag, bootstrap, byId, detachTag, input, patchList, patchTask,
  purgeTrash, reload, reloadCounter, removeList, removeTask, restoreTask, state, SYNC_LOG_KEEP,
  toggleTask, trimSyncLog,
} from '../src/stores/data.js'
import { engine, onStatus } from '../src/stores/sync.js'
import { session } from '../src/stores/session.js'
import { nowStamp } from '../src/lib/clock.js'
import { clockNow, jsonResponse, loginAndBootstrap, must, mustFind, stubFetch, tickClock } from './helpers/identity.js'

/** 每个用例：已登录（R33-7 的离线口径）、没挂引擎、从空库起步、时钟可注入（R33-8）。 */
beforeEach(() => loginAndBootstrap('u1'))

/** 待推送队列里的表名名单（去重排序）：脏标记是这套装配层唯一的「已落库」证据。 */
const dirtyTables = async (): Promise<string[]> => {
  const a = await ensureAdapter('u1')
  return [...new Set((await a.listDirty()).map((d) => d.table))].sort()
}

describe('数据装配层：本地优先写入', () => {
  it('新建清单与任务后视图能立刻读到（本地优先，不等网络）', async () => {
    const list = await addList('工作')
    const task = await addTask({ title: '写周报', list_id: list.id })

    expect(state.tasks.map((t) => t.title)).toEqual(['写周报'])
    expect(input().lists.map((l) => l.name)).toEqual(['工作'])
    expect(task.title).toBe('写周报')
    expect(task.list_id).toBe(list.id)
    expect(task.client_updated_at).toBe(clockNow())
  })

  it('已登录但没挂引擎时写入照常落本地并进脏队列（R33-7 改写后的离线口径）', async () => {
    expect(engine(), '没挂引擎才会有这一格').toBeNull()
    const list = await addList('收集箱')
    await addTask({ title: '离线也能记', list_id: list.id })

    expect(state.tasks).toHaveLength(1)
    const stored = await byId<Task>('tasks', state.tasks[0]?.id ?? '')
    expect(must(stored, 'tasks 里那一行').title).toBe('离线也能记')
    expect(await dirtyTables()).toEqual(['lists', 'tasks'])
  })

  it('addTask 走 core 校验：空标题直接抛错，库里不留脏数据', async () => {
    const list = await addList('清单')
    await expect(addTask({ title: '   ', list_id: list.id })).rejects.toThrow(/标题/)

    expect(state.tasks).toHaveLength(0)
    expect(await dirtyTables()).toEqual(['lists'])
  })

  it('勾选完成写入 done_at，取消勾选清空', async () => {
    const list = await addList('清单')
    const task = await addTask({ title: 'x', list_id: list.id })

    tickClock()
    await toggleTask(task.id)
    expect(mustFind(state.tasks, task.id, 'tasks').done_at).toBe(clockNow())

    tickClock()
    await toggleTask(task.id)
    expect(mustFind(state.tasks, task.id, 'tasks').done_at).toBeNull()
  })

  it('patchTask 合并字段并刷新 client_updated_at（LWW 依赖它单调）', async () => {
    const list = await addList('清单')
    const task = await addTask({ title: 'a', list_id: list.id })
    tickClock()
    await patchTask(task.id, { title: 'b' })

    const after = must(await byId<Task>('tasks', task.id), 'patch 后的任务行')
    expect(after.title).toBe('b')
    expect(after.client_updated_at).toBeGreaterThan(task.client_updated_at)
    expect(after.id).toBe(task.id)
    expect(after.user_id).toBe('u1')
  })

  it('墓碑行不许被 patch：编辑要大声失败，而不是静默写在已删除的那一行上', async () => {
    // Task 27 复核点名的缺陷：编辑器开着时那一行被删掉（本机或别的设备），
    // 不设防的话用户那次编辑会 bump 墓碑的戳 —— 界面看不见、不报错，而"删除"反而在别的设备上更晚被覆盖。
    const list = await addList('清单')
    const task = await addTask({ title: '要被删的', list_id: list.id })
    await removeTask(task.id)
    const tomb = mustFind(state.tasks, task.id, 'tasks')
    expect(tomb.deleted_at, '前置：那一行现在是墓碑').not.toBeNull()

    await expect(patchTask(task.id, { title: '写在墓碑上' })).rejects.toThrow(/回收站/)
    expect(mustFind(state.tasks, task.id, 'tasks').title, '失败的那一次一个字节都不许写进去').toBe('要被删的')
    await expect(toggleTask(task.id)).rejects.toThrow(/回收站/)

    await expect(patchList(list.id, { name: '改不动' })).resolves.toBeUndefined()
    const deadList = await addList('要被删的清单')
    await removeList(deadList.id)
    await expect(patchList(deadList.id, { name: '写在墓碑上' })).rejects.toThrow(/回收站/)
  })

  it('patchList 改名保留颜色与顺序', async () => {
    const list = await addList('旧名')
    tickClock()
    await patchList(list.id, { name: '新名' })

    const after = must(await byId<List>('lists', list.id), 'patch 后的清单行')
    expect(after.name).toBe('新名')
    expect(after.color).toBe(list.color)
    expect(after.sort_order).toBe(list.sort_order)
  })

  it('所有写入都把行标成脏，供引擎拾取', async () => {
    const list = await addList('清单')
    const task = await addTask({ title: 'x', list_id: list.id })
    const tag = await addTag('重要', '#b42318')
    await attachTag(task.id, tag.id)

    expect(await dirtyTables()).toEqual(['lists', 'tags', 'task_tags', 'tasks'])
  })

  it('reload 之后视图排序稳定，重复调用不产生新行', async () => {
    const list = await addList('清单')
    await addTask({ title: 'x', list_id: list.id })
    await reload()
    await reload()

    expect(state.tasks).toHaveLength(1)
    expect(state.lists).toHaveLength(1)
    expect(await dirtyTables()).toEqual(['lists', 'tasks'])
  })

  it('写入路径一律就地合并，不许每次全表 reload（R33-9）', async () => {
    const before = reloadCounter.calls
    const list = await addList('清单')
    const task = await addTask({ title: 'x', list_id: list.id })
    await patchTask(task.id, { title: 'y' })
    await toggleTask(task.id)
    await toggleTask(task.id)
    const tag = await addTag('标签', '#00ff00')
    await attachTag(task.id, tag.id)
    await detachTag(task.id, tag.id)
    await removeTask(task.id)
    await restoreTask(task.id)
    await removeList(list.id)

    expect(reloadCounter.calls, `九次写入把全表重读算了 ${reloadCounter.calls - before} 次，界面会当场卡住`).toBe(before)
    expect(state.tasks.map((t) => t.title)).toEqual(['y'])
    expect(state.lists.map((l) => l.name)).toEqual(['清单'])
  })
})

describe('删除与恢复的时间戳口径（R33-4，对齐 core 契约 R6）', () => {
  it('nextStamp = max(clock(), prev + 1)：纯函数，不碰存储', () => {
    expect(nextStamp({ client_updated_at: 500 }, () => 1000)).toBe(1000)
    // 墓碑那一格的比较值已经在墙上时钟之前：必须继续往上抬一位，而不是把时钟读回来的 1000 盖上去。
    expect(nextStamp({ client_updated_at: 1500 }, () => 1000)).toBe(1501)
    expect(nextStamp({ client_updated_at: 0 }, () => 1000)).toBe(1000)
    expect(nextStamp({}, () => 1000)).toBe(1000)
  })

  it('删除由存储实现盖墓碑戳，恢复的戳必须压过墓碑（删完立刻恢复不许被 LWW 吞掉）', async () => {
    const list = await addList('清单')
    const task = await addTask({ title: '删了又恢复', list_id: list.id })

    await removeTask(task.id)
    const tomb = mustFind(state.tasks, task.id, 'tasks')
    const a = must(currentAdapter(), '当前适配器')
    const stored = must(await byId<Task>('tasks', task.id), '墓碑行')
    expect(stored.deleted_at).not.toBeNull()
    expect(tomb.deleted_at).toBe(stored.deleted_at)
    expect(tomb.client_updated_at).toBe(stored.client_updated_at)
    expect(stored.client_updated_at, '墓碑的比较值必须由实现盖，而不是比墓碑更早的墙上时钟').toBe(stored.deleted_at)
    expect(trashTasks(input()).map((t) => t.id)).toEqual([task.id])
    expect(input().tasks.filter((t) => t.deleted_at === null)).toHaveLength(0)
    expect((await a.listDirty()).map((d) => d.table).sort()).toEqual(['lists', 'tasks'])

    await restoreTask(task.id)
    const back = mustFind(state.tasks, task.id, 'tasks')
    expect(back.deleted_at).toBeNull()
    expect(back.client_updated_at, '恢复的比较值必须比墓碑那一格的戳更大，否则会被 LWW 吞回回收站')
      .toBeGreaterThan(must(stored.client_updated_at, '墓碑那一格的比较值'))
    expect((await a.listDirty()).map((d) => d.table).sort()).toEqual(['lists', 'tasks'])
  })

  it('同一毫秒连改两次也得到严格递增的两个戳（时钟不动也不许平手）', async () => {
    const list = await addList('清单')
    const task = await addTask({ title: 'a', list_id: list.id })
    const stamp0 = task.client_updated_at

    await patchTask(task.id, { title: 'b' })
    const stamp1 = mustFind(state.tasks, task.id, 'tasks').client_updated_at
    await patchTask(task.id, { title: 'c' })
    const stamp2 = mustFind(state.tasks, task.id, 'tasks').client_updated_at

    expect(clockNow(), '时钟一次都没推进').toBe(stamp0)
    expect(stamp1).toBeGreaterThan(stamp0)
    expect(stamp2).toBeGreaterThan(stamp1)
  })

  it('打标签产生关联行，取消关联写墓碑而不是物理删（同步要能传播取消动作）', async () => {
    const list = await addList('清单')
    const task = await addTask({ title: 'x', list_id: list.id })
    const tag = await addTag('重要', '#b42318')
    const linkId = taskTagId(task.id, tag.id)

    await attachTag(task.id, tag.id)
    expect(state.taskTags.filter((x) => x.deleted_at === null)).toHaveLength(1)

    await detachTag(task.id, tag.id)
    expect(state.taskTags.filter((x) => x.deleted_at === null)).toHaveLength(0)
    expect(state.taskTags).toHaveLength(1)
    expect(mustFind(state.taskTags, linkId, 'task_tags').deleted_at).not.toBeNull()
    expect(must(await byId<TaskTag>('task_tags', linkId), '墓碑行不许被物理删掉，同步要能传播取消动作').deleted_at).not.toBeNull()
  })

  it('取消关联后重新打同一个标签，新戳必须压过墓碑（复合键是确定性的，撞得上）', async () => {
    const list = await addList('清单')
    const task = await addTask({ title: 'x', list_id: list.id })
    const tag = await addTag('重要', '#b42318')
    const linkId = taskTagId(task.id, tag.id)

    await attachTag(task.id, tag.id)
    await detachTag(task.id, tag.id)
    const tombStamp = mustFind(state.taskTags, linkId, 'task_tags').client_updated_at

    tickClock()
    await attachTag(task.id, tag.id)
    const again = mustFind(state.taskTags, linkId, 'task_tags')
    expect(again.deleted_at).toBeNull()
    expect(again.client_updated_at).toBeGreaterThan(tombStamp)
  })

  it('删清单连同活任务一起进回收站，恢复任务时不许把清单带回来', async () => {
    const list = await addList('清单')
    const task = await addTask({ title: 'x', list_id: list.id })

    await removeList(list.id)
    expect(mustFind(state.lists, list.id, 'lists').deleted_at).not.toBeNull()
    expect(mustFind(state.tasks, task.id, 'tasks').deleted_at).not.toBeNull()

    await restoreTask(task.id)
    expect(mustFind(state.tasks, task.id, 'tasks').deleted_at).toBeNull()
    expect(mustFind(state.lists, list.id, 'lists').deleted_at).not.toBeNull()
  })

  it('删父任务连子任务一起进回收站，恢复时整枝回来且每枝的戳都压过自己的墓碑', async () => {
    const list = await addList('清单')
    const parent = await addTask({ title: '父', list_id: list.id })
    const child = await addTask({ title: '子', list_id: list.id, parent_id: parent.id })

    await removeTask(parent.id)
    expect(mustFind(state.tasks, parent.id, 'tasks').deleted_at).not.toBeNull()
    expect(mustFind(state.tasks, child.id, 'tasks').deleted_at, '子任务一起进回收站（spec §5）').not.toBeNull()
    const parentTomb = mustFind(state.tasks, parent.id, 'tasks').client_updated_at
    const childTomb = mustFind(state.tasks, child.id, 'tasks').client_updated_at

    await restoreTask(parent.id)
    expect(mustFind(state.tasks, parent.id, 'tasks').deleted_at).toBeNull()
    expect(mustFind(state.tasks, child.id, 'tasks').deleted_at).toBeNull()
    expect(mustFind(state.tasks, parent.id, 'tasks').client_updated_at).toBeGreaterThan(parentTomb)
    expect(mustFind(state.tasks, child.id, 'tasks').client_updated_at).toBeGreaterThan(childTomb)
  })
})

describe('清空回收站只打服务器（R33-5；名单以服务器为准 —— Task 23 复核补的那一格）', () => {
  it('用服务器返回的 removed 计数，且之后 listDirty() 必须是空数组', async () => {
    const list = await addList('清单')
    const task = await addTask({ title: '进回收站', list_id: list.id })
    await removeTask(task.id)
    const a = await ensureAdapter('u1')
    // 模拟一轮已经把这批墓碑推平、服务器 markClean 之后的状态：本地留着墓碑行，队列是空的。
    await a.markClean('lists', [list.id])
    await a.markClean('tasks', [task.id])
    expect(await a.listDirty(), '起步就得是干净队列').toEqual([])

    const stub = stubFetch(async (url) =>
      url === '/api/trash' ? jsonResponse(200, { rows: [{ table: 'tasks', row: { id: task.id } }] })
        : url === '/api/trash/purge' ? jsonResponse(200, { ok: true, removed: 3 })
          : jsonResponse(500, { error: { code: 'SERVER', message: '不该打到这一条' } }),
    )
    const reloads = reloadCounter.calls
    try {
      const removed = await purgeTrash()

      expect(removed, '正文那句 doomed.length 兜底会把服务器计数吞掉').toBe(3)
      expect(stub.calls, '名单必须先问服务器 —— 本地看着是墓碑的那一行，服务器未必有').toEqual(['/api/trash', '/api/trash/purge'])
      expect(await a.listDirty(), '清空回收站绝不许把本地墓碑重新标脏').toEqual([])
      expect(await byId<Task>('tasks', task.id), '本地墓碑留在库里').toBeDefined()
      expect(mustFind(state.tasks, task.id, 'tasks').deleted_at).not.toBeNull()
      expect(reloadCounter.calls, 'purgeTrash 也不许全表重读').toBe(reloads)
    } finally {
      stub.restore()
    }
  })

  it('本地删了但还没推上去的那一行：清空回收站不许把这次删除一起吞掉', async () => {
    // 服务器回收站里躺着的是**别的设备**删的那一条。按本地名单清脏的实现会把眼前这条也抹平 ——
    // 于是本端再也不推它，而服务器与别的端上那一行还是活的，`/api/me` 的用量也照数。
    const list = await addList('清单')
    const task = await addTask({ title: '离线删掉的', list_id: list.id })
    await removeTask(task.id)
    const a = await ensureAdapter('u1')
    // 清单是新建的活行、也还挂在队列里；这一格要盯的是任务那条**删除**，先把清单那行清干净免得干扰判读。
    await a.markClean('lists', [list.id])
    expect(await a.listDirty(), '前置：只有这次的删除还在队列里').toEqual([{ table: 'tasks', row: expect.objectContaining({ id: task.id }) }])
    const elsewhere = uuidv7()

    const stub = stubFetch(async (url) =>
      url === '/api/trash' ? jsonResponse(200, { rows: [{ table: 'tasks', row: { id: elsewhere } }] })
        : url === '/api/trash/purge' ? jsonResponse(200, { ok: true, removed: 1 })
          : jsonResponse(500, { error: { code: 'SERVER', message: '不该打到这一条' } }),
    )
    try {
      expect(await purgeTrash()).toBe(1)
      const dirty = await a.listDirty()
      expect(dirty.map((d) => d.table).sort(), '不在服务器名单里的本地墓碑必须继续排队').toEqual(['tasks'])
      expect(JSON.stringify(dirty), '排队的还得是这一条本身').toContain(task.id)
      expect(JSON.stringify(dirty)).not.toContain(elsewhere)
    } finally {
      stub.restore()
    }
  })

  it('reminders 的墓碑只存在于服务器名单里：清脏照样落到它头上', async () => {
    // P3 批1 起 `state` 确实装 `reminders` 了，但这条判据没变：躺在回收站的是**服务器**说的那一行，
    // 本地那一枚墓碑可能还在待推送队列里没出去，按本地名单清脏就会把这次删除永久吞掉。
    // 本用例故意不 `reload()`：它要的是"服务器名单说了算"这一条，与本地装不装那张表无关。
    const a = await ensureAdapter('u1')
    const id = uuidv7()
    await a.put('reminders', {
      id, user_id: 'u1', task_id: uuidv7(), remind_at: clockNow(), delivered_at: null, channel: 'local',
      rev: 0, client_updated_at: clockNow(), updated_at: clockNow(), deleted_at: clockNow(),
    })
    expect(await dirtyTables(), '前置：这条提醒墓碑在队列里').toEqual(['reminders'])

    const stub = stubFetch(async (url) =>
      url === '/api/trash' ? jsonResponse(200, { rows: [{ table: 'reminders', row: { id } }] })
        : url === '/api/trash/purge' ? jsonResponse(200, { ok: true, removed: 1 })
          : jsonResponse(500, { error: { code: 'SERVER', message: '不该打到这一条' } }),
    )
    try {
      expect(await purgeTrash()).toBe(1)
      expect(await a.listDirty(), '服务器说它躺在回收站，就该由服务器说了算').toEqual([])
    } finally {
      stub.restore()
    }
  })

  it('服务器拒绝时用服务器的中文说明失败，不假装清空了', async () => {
    await addList('清单')
    const stub = stubFetch(async () => jsonResponse(401, { error: { code: 'AUTH_EXPIRED', message: '会话已失效，请重新登录' } }))
    try {
      await expect(purgeTrash()).rejects.toThrow(/会话已失效/)
      expect(await dirtyTables()).toEqual(['lists'])
    } finally {
      stub.restore()
    }
  })

  it('回收站名单形状不认识就当失败：绝不拿半截名单去清脏', async () => {
    const list = await addList('清单')
    await removeList(list.id)
    const stub = stubFetch(async (url) =>
      url === '/api/trash' ? jsonResponse(200, { rows: [{ table: 'secrets', row: { id: 'x' } }] })
        : url === '/api/trash/purge' ? jsonResponse(200, { ok: true, removed: 1 })
          : jsonResponse(500, { error: { code: 'SERVER', message: '不该打到这一条' } }),
    )
    try {
      await expect(purgeTrash()).rejects.toThrow(/回收站/)
      const a = await ensureAdapter('u1')
      expect(await a.listDirty(), '名单不可信时一行都不许清脏').not.toEqual([])
    } finally {
      stub.restore()
    }
  })
})

describe('dropLocalDb 的隐私线（R33-1）', () => {
  it('先 await adapter.close() 再 deleteDatabase：连接没关就删库等于假装删干净', async () => {
    await addList('工作')
    const a = must(currentAdapter(), '当前适配器')
    const order: string[] = []
    const originalClose = must(a.close, 'IDB 适配器的 close()')
    a.close = async (): Promise<void> => {
      order.push('close')
      await originalClose.call(a)
    }
    const originalDelete = indexedDB.deleteDatabase
    let deletedName = ''
    indexedDB.deleteDatabase = (name: string): IDBOpenDBRequest => {
      order.push('delete')
      deletedName = name
      return originalDelete.call(indexedDB, name)
    }
    try {
      await dropLocalDb('u1')
      expect(order, 'close 与 deleteDatabase 的顺序就是隐私线').toEqual(['close', 'delete'])
      expect(deletedName).toBe('tupor-u1')
      expect(deletedName).toBe(dbNameFor('u1'))
      expect(currentAdapter()).toBeNull()
    } finally {
      indexedDB.deleteDatabase = originalDelete
      a.close = originalClose
    }
  })

  it('删库真的把行抹掉：重开同一身份是空库，不是上一位用户的数据', async () => {
    await addList('A 的清单')
    await dropLocalDb('u1')
    // 关键：这里不能再走 `loginAndBootstrap`（它自己先 drop 一次，那条断言就成了恒真），
    // 直接把库重开一遍 —— 上一次没真删掉的话，A 的清单会原样回来。
    await bootstrap('u1')

    expect(state.lists).toEqual([])
    expect(state.tasks).toEqual([])
    expect(await dirtyTables()).toEqual([])
  })

  it('另一个连接还开着时走 onblocked：大声失败（中文），不许 resolve 化妆成删完了', async () => {
    await addList('工作')
    await dropLocalDb('u1')
    const intruder = await openDatabase(dbNameFor('u1'))
    try {
      await expect(dropLocalDb('u1'), 'onblocked 一旦 resolve，登出就把没删成的库当成已清空').rejects.toThrow(/占用|未能删除/)
      expect(currentAdapter()).toBeNull()
    } finally {
      intruder.close()
    }
  })

  it('onerror 同样按中文失败', async () => {
    const originalDelete = indexedDB.deleteDatabase
    indexedDB.deleteDatabase = (): IDBOpenDBRequest => {
      const request = {} as IDBOpenDBRequest
      setTimeout(() => { request.onerror?.call(request, new Event('error')) }, 0)
      return request
    }
    try {
      await expect(dropLocalDb('u1')).rejects.toThrow(/清空本地数据库失败/)
    } finally {
      indexedDB.deleteDatabase = originalDelete
    }
  })

  it('未登录时没有本地库可删，但手里那条连接照样要关（R33-1 的 ownedBy 无关性）', async () => {
    await addList('工作')
    const a = must(currentAdapter(), '当前适配器')
    const order: string[] = []
    const originalClose = must(a.close, 'IDB 适配器的 close()')
    a.close = async (): Promise<void> => {
      order.push('close')
      await originalClose.call(a)
    }
    const originalDelete = indexedDB.deleteDatabase
    indexedDB.deleteDatabase = (name: string): IDBOpenDBRequest => {
      order.push('delete')
      return originalDelete.call(indexedDB, name)
    }
    try {
      await dropLocalDb('')
      expect(order).toEqual(['close'])
    } finally {
      indexedDB.deleteDatabase = originalDelete
      a.close = originalClose
    }
  })

  it('切身份时旧那条连接先关掉：一个标签页同时只许握住一个库（契约「串行化的边界」④）', async () => {
    const first = await ensureAdapter('u1')
    const second = await ensureAdapter('u2')
    expect(second).not.toBe(first)
    expect(await ensureAdapter('u2'), '同一身份的第二次调用必须复用同一个实例').toBe(second)

    await expect(first.put('lists', {
      id: 'x', user_id: 'u1', name: '迟到的写', color: '#2563eb', icon: 'list',
      sort_order: 1, archived_at: null, rev: 0, client_updated_at: clockNow(), updated_at: clockNow(), deleted_at: null,
    })).rejects.toThrow(/已关闭/)
  })
})

describe('时钟注入（R33-8）', () => {
  it('state.now 与写入的戳同源：不注入就是挂钟运气', async () => {
    const list = await addList('清单')
    const task = await addTask({ title: 'x', list_id: list.id })
    expect(state.tasks).toHaveLength(1)
    expect(state.lists).toHaveLength(1)
    expect(state.now).toBe(clockNow())
    expect(task.client_updated_at).toBe(state.now)
    expect(list.client_updated_at).toBe(state.now)

    tickClock(1)
    await reload()
    expect(state.now).toBe(clockNow())

    expect(state.tz).toBe('UTC')
    expect(input()).toEqual({
      tasks: state.tasks, lists: state.lists, tags: state.tags, taskTags: state.taskTags,
      now: state.now, tz: state.tz,
    })
  })

  it('测试时钟换的是**全部**时间源：走针读的 `nowStamp()` 不许还留在墙上时钟', () => {
    // 装配层有两个读者：`stores/data.ts` 的 `setClock` 与 `lib/clock.ts` 的 `setNowSource`。
    // 只注第一个的话，任何挂 `App.vue` 的用例都会被外壳的分钟级走针用真时钟再写一遍 `state.now` ——
    // 用例红不红取决于测试跑多快，正是 R33-8 要消灭的那种运气（Task 26 的子代理点名交回来的那一格）。
    tickClock(60_000)
    expect(nowStamp(), 'nowStamp 必须跟着测试时钟走，而不是 Date.now()').toBe(clockNow())
    expect(nowStamp(), '两次读数之间不推时钟就该相等（没有第二套时钟在偷偷跑）').toBe(nowStamp())
  })
})

/**
 * `sync_log` 的保留上限。三条口径：
 * ① 裁剪住在**装配层**，用的是契约里已有的 `tx.all` + `delete`（`adapter.ts` 写着不许为它加第七种
 *    数据入口，`packages/core/**` 自 M3 起冻结）。表被钉在 O(`SYNC_LOG_KEEP`) 之后，
 *    `readSyncLog` 那句全表读才不再是隐患 —— 它自己的注释就写「这张表会涨到几万行」。
 * ② 裁的是 `at` 最旧那批，**不是**数组里排在前面那批；`at` 相同按 id 定先后（uuidv7 本身按时间有序）。
 * ③ 挂的是 `stores/data.ts` 里那个**既有**的 round-end observer，不新登记订阅。
 */
const syncLogRow = (at: number): SyncLogRow => ({
  id: uuidv7(at), table_name: 'tasks', row_id: uuidv7(at), kind: 'error',
  message: `模拟 ${String(at)} 时刻的一次记账`, server_row: null, at,
})

/** 一批灌进同一笔事务：一千条逐条排队 `put` 会把用例拖成队列演练，而不是在测裁剪。 */
const putSyncLogs = async (...rows: SyncLogRow[]): Promise<void> => {
  const a = must(await ensureAdapter('u1'), '当前适配器')
  await a.tx((t) => Promise.all(rows.map((r) => t.put('sync_log', r))).then(() => undefined))
}

const readSyncLogs = async (): Promise<SyncLogRow[]> => {
  const a = must(await ensureAdapter('u1'), '当前适配器')
  return (await a.tx((t) => t.all<SyncLogRow>('sync_log'))).sort((x, y) => x.at - y.at || (x.id < y.id ? -1 : 1))
}

/** 一轮同步结束 = `syncing` 由真变假那一次**跳变**（`stores/sync.ts` 判的是跳变不是那一位）。 */
const endRound = (): void => {
  onStatus({ ...initialStatus(), syncing: true })
  onStatus({ ...initialStatus(), syncing: false })
}

/** 钩子那条链是 `void` 的：等到条件成立为止，而不是赌几个宏任务够不够。 */
const untilTrue = async (pred: () => boolean, what: string, ms = 5000): Promise<void> => {
  const started = Date.now()
  for (;;) {
    if (pred()) return
    if (Date.now() - started > ms) throw new Error(`等待超时：${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const untilRowCount = async (want: number): Promise<SyncLogRow[]> => {
  const started = Date.now()
  for (;;) {
    const rows = await readSyncLogs()
    if (rows.length === want) return rows
    if (Date.now() - started > 5000) throw new Error(`等裁剪超时：想要 ${String(want)} 行，实际 ${String(rows.length)} 行`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('sync_log 保留上限：裁剪住装配层，core 契约一字不动', () => {
  it('超过上限的那批被物理删掉，留下的恰是 `at` 最晚的 keep 条', async () => {
    const base = clockNow()
    await putSyncLogs(...[0, 1, 2, 3, 4].map((i) => syncLogRow(base + i)))

    expect(await trimSyncLog(3), '返回的是删掉的行数').toBe(2)
    expect((await readSyncLogs()).map((r) => r.at)).toEqual([base + 2, base + 3, base + 4])
  })

  it('恰好等于上限时一行都不动，返回 0（没得裁也要报得清）', async () => {
    const base = clockNow()
    const before = [0, 1, 2].map((i) => syncLogRow(base + i))
    await putSyncLogs(...before)

    expect(await trimSyncLog(3)).toBe(0)
    expect((await readSyncLogs()).map((r) => r.id)).toEqual(before.map((r) => r.id))
  })

  it('按 `at` 排完再切：不排序直接 `slice` 会裁掉**最新**那批（变异 M3 在这条上具名红）', async () => {
    // IDB 的 `tx.all()` 按 key（=id）序返回，而引擎写的行是 `id = uuidv7(at)`，所以库里读出来
    // 就是「最旧的在前」。`slice(keep)` 切的是尾巴 —— 少了那句 sort，切掉的会是最新的日志，
    // 把最该留的那批删干净。这条夹具用的就是引擎的真实形状，不是编出来的逆序。
    const base = clockNow()
    await putSyncLogs(...[0, 1, 2, 3, 4].map((i) => syncLogRow(base + i)))

    expect(await trimSyncLog(3)).toBe(2)
    expect((await readSyncLogs()).map((r) => r.at)).toEqual([base + 2, base + 3, base + 4])
  })

  it('`at` 相同的那批留下 id 大的那条（变异 M4 在这条上具名红）', async () => {
    // IDB 的 `tx.all()` 按 key（=id）升序返回（`idb.ts:451` 那句 sort），而 `slice(keep)` 切的是尾巴：
    // 少了 id tie-break，稳定排序会把那个升序原样留下，于是被切掉的正是 id 最大（同毫秒里最晚生成）那条。
    // 平手的两行在 SQLite 侧按 rowid/索引序返回，两端不一致 —— 这句 tie-break 要的就是两端同一个结果。
    const at = clockNow()
    const one = syncLogRow(at)
    tickClock(1)
    const two = syncLogRow(at)
    await putSyncLogs(one, two)

    expect(await trimSyncLog(1)).toBe(1)
    expect((await readSyncLogs()).map((r) => r.id)).toEqual([one.id > two.id ? one.id : two.id])
  })
})

describe('一轮同步结束顺手裁剪（挂的是既有那个 observer）', () => {
  it('syncing 由真变假之后，表被钉回 SYNC_LOG_KEEP 条，删掉的是最旧那两条', async () => {
    const base = clockNow()
    const rows = Array.from({ length: SYNC_LOG_KEEP + 2 }, (_, i) => syncLogRow(base + i))
    await putSyncLogs(...rows)
    expect(await readSyncLogs()).toHaveLength(SYNC_LOG_KEEP + 2)

    endRound()
    const rest = await untilRowCount(SYNC_LOG_KEEP)

    expect(rest.map((r) => r.at)).toEqual(rows.slice(2).map((r) => r.at).sort((x, y) => x - y))
  })

  it('钩子里的裁剪失败只留痕，不许升级成未处理拒绝；下一轮恢复后照样钉回上限', async () => {
    const base = clockNow()
    const rows = Array.from({ length: SYNC_LOG_KEEP + 3 }, (_, i) => syncLogRow(base + i))
    await putSyncLogs(...rows)
    const a = must(currentAdapter(), '当前适配器')
    const originalDelete = a.delete
    let bombArmed = true
    a.delete = async (): Promise<void> => {
      if (!bombArmed) return
      bombArmed = false
      throw new Error('模拟锁超时')
    }
    const unhandled: unknown[] = []
    const seenRejection = (reason: unknown): void => { unhandled.push(reason) }
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const logged = (want: string): boolean =>
      err.mock.calls.some((c) => `${String(c[0])} ${c[1] instanceof Error ? c[1].message : ''}`.includes(want))
    process.on('unhandledRejection', seenRejection)
    try {
      endRound()
      await untilTrue(() => logged('同步日志'), '裁剪失败的留痕')

      expect(unhandled, '装配层留痕之后不许再有未处理拒绝').toEqual([])
      expect(await readSyncLogs(), '第一笔 delete 就抛错，这一轮应当一行都没删').toHaveLength(SYNC_LOG_KEEP + 3)

      a.delete = originalDelete
      endRound()
      expect(await untilRowCount(SYNC_LOG_KEEP), '下一轮把没裁成的补上（幂等）').toHaveLength(SYNC_LOG_KEEP)
    } finally {
      process.off('unhandledRejection', seenRejection)
      a.delete = originalDelete
      err.mockRestore()
    }
  })

  it('没身份时钩子不许把库开回来：只留痕，连接仍是空（spec §5 未登录没有本地库）', async () => {
    await dropLocalDb('u1')
    session.user = null
    session.state = 'anon'
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const logged = (want: string): boolean =>
      err.mock.calls.some((c) => `${String(c[0])} ${c[1] instanceof Error ? c[1].message : ''}`.includes(want))
    try {
      endRound()
      await untilTrue(() => logged('本地数据库尚未就绪'), '没身份时的留痕')

      expect(currentAdapter(), '钩子不许在没身份时重开一条连接').toBeNull()
    } finally {
      err.mockRestore()
      await loginAndBootstrap('u1')
    }
  })
})
