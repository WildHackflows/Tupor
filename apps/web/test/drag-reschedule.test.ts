import { beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { uuidv7, dayKeyInTz, wallPartsInTz, type Task } from '@tupor/core'
import CalendarView from '../src/views/CalendarView.vue'
import TaskRow from '../src/components/TaskRow.vue'
import { dueForDrop } from '../src/lib/reschedule.js'
import { addList, addTask, state } from '../src/stores/data.js'
import { ensureAdapter } from '../src/lib/db.js'
import { clockNow, loginAndBootstrap, must } from './helpers/identity.js'

/**
 * 日历上的拖拽改期（specs/2026-10-03 §13.2）。
 *
 * 三条贯穿本文件的纪律：
 * ① 拖拽**不新增写路径**：落点算完之后走的还是 `patchTask`（校验、标脏、就地合并都在里面），
 *   所以这里断"只多一条脏行"是有意义的 —— 少这一格，一次拖拽能悄悄生出两条待推送的行。
 * ② 时刻的守恒在 core（`sameWallTimeOnDay`），本文件不重复审那套 DST 算术，只审接线：
 *   组件把手指下的那一格交给了谁、算出的 `due_at` 是不是那一天之内。
 * ③ jsdom 里没有 `DataTransfer`：裸触发 `dragstart` 时 `e.dataTransfer` 是 undefined，处理器的可选链
 *   就把它跳过 —— 落点那一格因此能全绿。但反过来说，真浏览器那条"transfer 空就取消拖拽"的策略
 *   jsdom 与 Playwright 都复现不了（证据见文件末那一格），所以 `setData` 这一格由**记账的假 transfer** 钉住。
 */

const DAY = 86_400_000
const HOUR = 3_600_000
const TODAY = clockNow()  // EPOCH = 2030-01-01T00:00Z，state.tz 被夹具钉成 UTC，日界与 UTC 对齐
const L1 = uuidv7()

const taskAt = (id: string, over: Partial<Task> = {}): Task => ({
  id, user_id: 'u1', rev: 0, client_updated_at: TODAY, updated_at: TODAY, deleted_at: null,
  list_id: L1, parent_id: null, title: `任务${id}`, note: '', due_at: null, all_day: false,
  priority: 0, done_at: null, sort_order: 1024, repeat_rule: null, repeat_from: null, ...over,
})

beforeEach(async () => {
  await loginAndBootstrap('u1')
  state.tz = 'UTC'
  state.now = TODAY
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => { setTimeout(resolve, 0) })
  }
}

/** 面板里那一行的 draggable 属性 + 格子上的落点，两处都靠 data-* 认（它们本身就是这一格的判据）。 */
const cell = (w: ReturnType<typeof mount>, key: string) => w.find(`[data-date="${key}"]`)

describe('dueForDrop：拖到那一格，due_at 该写成什么', () => {
  it('带时刻的行保时刻：21:30 拖到 1/05 还是那天的 21:30', () => {
    const to = dueForDrop(taskAt('a', { due_at: TODAY + 21 * HOUR + 1_800_000 }), TODAY + 4 * DAY, 'UTC')
    expect(dayKeyInTz(to, 'UTC')).toBe('2030-01-05')
    const w = wallPartsInTz(to, 'UTC')
    expect(`${String(w.hh)}:${String(w.mi)}`).toBe('21:30')
  })

  it('全天那一格（due 落在日界起点）拖过去仍落在日界起点，不会变成某个奇怪的时刻', () => {
    const to = dueForDrop(taskAt('b', { due_at: TODAY, all_day: true }), TODAY + 2 * DAY, 'UTC')
    expect(to).toBe(TODAY + 2 * DAY)
  })

  it('没有截止日的行不会出现在面板里，但函数仍要给一个确定答案：目标日的日界起点', () => {
    expect(dueForDrop(taskAt('c', { due_at: null }), TODAY + 3 * DAY, 'UTC')).toBe(TODAY + 3 * DAY)
  })
})

describe('真接线：dragstart → drop 这一趟走的是唯一写路径', () => {
  // `addList` 自己生成 id（不给外部指定），所以这一段的清单 id 是跑出来的，不是写死的。
  let listId = ''

  /**
   * 起点必须是**干净队列**：`addList`/`addTask` 那两笔写入本身就带着两条脏行，
   * 不清掉的话"拖一次多几条脏行"这道判据只能数到 2 = 2，看着通过其实什么都没测
   * —— 同一格里"拖回原位不写"的那一条尤其需要这一手。
   */
  const cleanQueue = async (): Promise<void> => {
    const a = await ensureAdapter('u1')
    await a.markClean('tasks', state.tasks.map((t) => t.id))
    await a.markClean('lists', state.lists.map((l) => l.id))
  }

  beforeEach(async () => {
    listId = (await addList('工作')).id
    await addTask({ title: '周四的牙医', list_id: listId, due_at: TODAY + 9 * HOUR })
    await cleanQueue()
  })

  /** 按标题找那一行：面板里的行序由 `sortTasks` 决定，不靠下标。 */
  const rowOf = (w: ReturnType<typeof mount>, title: string) => {
    const hit = w.findAll('.task').find((r) => r.text().includes(title))
    return must(hit, `标题为「${title}」的那一行`)
  }

  it('拖到另一格：那条的 due_at 变成目标日的同一时刻，且只多一条脏行', async () => {
    const w = mount(CalendarView)
    await settle()
    await cell(w, '2030-01-01').trigger('click')          // 点今天那格，面板列出这条
    await settle()
    const row = rowOf(w, '周四的牙医')
    expect(row.attributes('draggable'), '面板里的行必须真的可拖').toBe('true')

    const a = await ensureAdapter('u1')
    const before = must(state.tasks.find((t) => t.title === '周四的牙医'), '那条任务').client_updated_at

    await row.trigger('dragstart')
    await cell(w, '2030-01-06').trigger('drop')
    await settle()

    const moved = must(state.tasks.find((t) => t.title === '周四的牙医'), '那条任务')
    expect(moved.due_at, '拖完没改期').not.toBeNull()
    expect(dayKeyInTz(must(moved.due_at, 'due_at'), 'UTC')).toBe('2030-01-06')
    expect(wallPartsInTz(must(moved.due_at, 'due_at'), 'UTC').hh).toBe(9)
    expect(moved.client_updated_at, '一次拖拽只该有一笔新时间戳').toBeGreaterThan(before)
    const dirty = await a.listDirty()
    expect(dirty.map((d) => `${d.table}:${String((d.row as { title?: string }).title ?? '')}`), '一次拖拽只该多一条待推送的行')
      .toEqual(['tasks:周四的牙医'])
    expect(cell(w, '2030-01-06').attributes('aria-pressed'), '拖完把选中格挪到目标那天（反馈）').toBe('true')
  })

  it('拖回它本来那一天：不写、不标脏（同一天来回拖不该生出待推送的行）', async () => {
    const a = await ensureAdapter('u1')
    expect(await a.listDirty(), '前置：起点是干净队列').toEqual([])
    const w = mount(CalendarView)
    await settle()
    await cell(w, '2030-01-01').trigger('click')
    await settle()
    const stamp = must(state.tasks.find((t) => t.title === '周四的牙医'), '那条任务').client_updated_at

    await rowOf(w, '周四的牙医').trigger('dragstart')
    await cell(w, '2030-01-01').trigger('drop')
    await settle()

    const same = must(state.tasks.find((t) => t.title === '周四的牙医'), '那条任务')
    expect(same.client_updated_at).toBe(stamp)
    expect(await a.listDirty(), '手滑拖回原位也算一次写入，等于凭空多一条待推送的行').toEqual([])
  })

  it('带重复规则的：这一次搬走，锚点 repeat_from 不动（下一次仍按序列排）', async () => {
    await addTask({ title: '每周一的周会', list_id: listId, due_at: TODAY + 8 * HOUR, repeat_rule: 'every:1:w' })
    await cleanQueue()
    const anchor = must(state.tasks.find((x) => x.title === '每周一的周会'), '那条重复任务').repeat_from
    const w = mount(CalendarView)
    await settle()
    await cell(w, '2030-01-01').trigger('click')
    await settle()
    expect(w.findAll('.task')).toHaveLength(2)

    await rowOf(w, '每周一的周会').trigger('dragstart')
    await cell(w, '2030-01-20').trigger('drop')
    await settle()

    const t = must(state.tasks.find((x) => x.title === '每周一的周会'), '那条重复任务')
    expect(dayKeyInTz(must(t.due_at, 'due_at'), 'UTC')).toBe('2030-01-20')
    expect(t.repeat_from, '拖拽搬的是这一次发生，序列锚点不许跟着走').toBe(anchor)
    expect(t.repeat_rule).toBe('every:1:w')
    expect(wallPartsInTz(must(t.due_at, 'due_at'), 'UTC').hh, '时刻要守恒').toBe(8)
  })

  it('拖到上个月补位的那一格也算改期（落点判据是日历日，不是"本月之内"）', async () => {
    const w = mount(CalendarView)
    await settle()
    await cell(w, '2030-01-01').trigger('click')
    await settle()
    await rowOf(w, '周四的牙医').trigger('dragstart')
    await cell(w, '2029-12-31').trigger('drop')
    await settle()

    const t = must(state.tasks.find((x) => x.title === '周四的牙医'), '那条任务')
    expect(dayKeyInTz(must(t.due_at, 'due_at'), 'UTC')).toBe('2029-12-31')
  })
})

/**
 * `dragstart` 与浏览器的那一条契约（specs/2026-10-03 §13.4）。
 *
 * 为什么这一格钉在组件层而不是 e2e：Playwright 的合成拖拽**不复现** Chromium 那条
 * "transfer 里没东西就判空拖、当场取消" 的策略 —— 实测把 `setData` 那三行删掉、重建 `dist`、
 * 再跑 `app.spec.ts` 的「日历上真拖一次」，它照旧绿。真浏览器里那一格会红，但我们的 e2e 看不见，
 * 所以只能交给一个记账的假 `DataTransfer`：写没写由这里的 `calls` 说话。
 * 这条证据链记在 §13.4 与 README §5，别再把「e2e 全绿」当成这一格的凭据。
 */
describe('dragstart 往 dataTransfer 里放东西（Chromium 的硬要求）', () => {
  const fakeTransfer = (): {
    calls: Array<[string, string]>
    transfer: { setData: (t: string, v: string) => void; effectAllowed: string }
  } => {
    const calls: Array<[string, string]> = []
    return { calls, transfer: { setData: (t: string, v: string) => { calls.push([t, v]) }, effectAllowed: 'none' } }
  }

  it('可拖的那一行：把 id 写进 transfer，并声明这一趟是 move', async () => {
    const { calls, transfer } = fakeTransfer()
    const t = taskAt(uuidv7(), { title: '可拖的那条', due_at: TODAY + 9 * HOUR })
    const w = mount(TaskRow, { props: { task: t, draggable: true } })
    await w.find('.task').trigger('dragstart', { dataTransfer: transfer })

    expect(calls, '不往 transfer 里放东西，Chromium 直接取消这次拖拽，落点永远收不到 drop')
      .toEqual([['text/plain', t.id]])
    expect(transfer.effectAllowed, '留着手型默认（copy）会让用户以为拖过去是复制一份').toBe('move')
    expect(w.emitted('drag'), '行本身也要交出去，落点那一格才知道拖的是哪条').toEqual([[t]])
  })

  it('没开 draggable 的那些屏：行不带 draggable 属性，dragstart 也不写、不交行', async () => {
    const { calls, transfer } = fakeTransfer()
    const t = taskAt(uuidv7(), { title: '列表里的那条', due_at: TODAY + 9 * HOUR })
    const w = mount(TaskRow, { props: { task: t } })
    expect(w.find('.task').attributes('draggable'), '列表页给每一行一个拖不动的把手，等于骗用户').toBeUndefined()

    await w.find('.task').trigger('dragstart', { dataTransfer: transfer })
    expect(calls).toEqual([])
    expect(w.emitted('drag')).toBeUndefined()
  })
})
