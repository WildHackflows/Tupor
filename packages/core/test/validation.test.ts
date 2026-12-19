import { describe, it, expect } from 'vitest'
import { clean, validateCalendarEvent, validateTask, validateList, validateTag, validateTaskTag, validateReminder, LIMITS } from '../src/validation.js'

// core 校验要求 id/list_id 是 36 位 UUID 形态，夹具必须用真 UUID
const LST = '018f0000-0000-7000-8000-000000000001'
const TSK = '018f0000-0000-7000-8000-000000000003'
const TAG = '018f0000-0000-7000-8000-000000000002'
const REMIND_AT = 1_700_000_000_000
const base = { id: '018f0000-0000-7000-8000-0000000000aa', user_id: 'u1', client_updated_at: 1_700_000_000_000 }

describe('clean', () => {
  it('去尖括号、trim、截断，非字符串安全', () => {
    // 规则是"去尖括号 <>",不是"去 HTML 标签"：`</b>` 里的斜杠必须留下，
    // 否则 note/title 里的 URL、"A/B 测试" 这类正文会被吃掉字符。
    expect(clean('  <b>x</b>  ')).toBe('bx/b')
    expect(clean('a'.repeat(300), 10)).toHaveLength(10)
    expect(clean(null)).toBe('')
    expect(clean({})).toBe('')
  })
})

describe('validateTask', () => {
  it('最小合法任务', () => {
    const r = validateTask({ ...base, list_id: LST, title: '买牛奶', note: '', due_at: null, all_day: true, priority: 0, done_at: null, sort_order: 1024, parent_id: null, repeat_rule: null, repeat_from: null, rev: 0, updated_at: 1, deleted_at: null })
    expect(r.ok && r.value.title).toBe('买牛奶')
  })
  it('空标题被拒（trim 后）', () => {
    const r = validateTask({ ...base, list_id: LST, title: '   ' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.join('')).toContain('标题')
  })
  it('超长标题截断而非报错', () => {
    const r = validateTask({ ...base, list_id: LST, title: '相'.repeat(LIMITS.title + 500) })
    expect(r.ok && r.value.title).toHaveLength(LIMITS.title)
  })
  it('优先级只允许 0..4', () => {
    expect(validateTask({ ...base, list_id: LST, title: 'x', priority: 9 }).ok).toBe(false)
    // 断言唯一失败原因是优先级本身，否则"别的错误凑巧把它带红"也算过
    const r = validateTask({ ...base, list_id: LST, title: 'x', priority: '3' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toEqual(['优先级只能是 none/1/2/3/4'])
  })
  it('due_at 必须是正整数毫秒或 null', () => {
    expect(validateTask({ ...base, list_id: LST, title: 'x', due_at: -1 }).ok).toBe(false)
    const r = validateTask({ ...base, list_id: LST, title: 'x', due_at: 1.5 })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toEqual(['due_at 必须是非负整数毫秒或 null'])
    expect(validateTask({ ...base, list_id: LST, title: 'x', due_at: null }).ok).toBe(true)
  })
  it('client_updated_at 缺失被拒（LWW 依赖它）', () => {
    const { client_updated_at, ...rest } = { ...base }
    const r = validateTask({ ...rest, list_id: LST, title: 'x' })
    expect(r.ok).toBe(false)
    // 缺失既不是整数也不是正整数毫秒，timeOf 的两条文案都要出现
    if (!r.ok) expect(r.errors).toEqual(['client_updated_at 必须是整数', 'client_updated_at 必须是正整数毫秒'])
    void client_updated_at
  })
  it('client_updated_at 为 0 或负数被拒（非正的 LWW 比较值会让该行永远判负）', () => {
    for (const bad of [0, -1]) {
      const r = validateTask({ ...base, list_id: LST, title: 'x', client_updated_at: bad })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.errors).toEqual(['client_updated_at 必须是正整数毫秒'])
    }
  })
  it('显式给出的 updated_at / rev 脏值必须报错，不给 `?? 兜底` 留静默口子', () => {
    // 变异体 `input.updated_at ?? Date.now()` 会把 1.5 原样写进 patch 且 ok=true
    const float = validateTask({ ...base, list_id: LST, title: 'x', updated_at: 1.5 })
    expect(float.ok).toBe(false)
    if (!float.ok) expect(float.errors).toEqual(['updated_at 必须是整数', 'updated_at 必须是正整数毫秒'])
    const neg = validateTask({ ...base, list_id: LST, title: 'x', updated_at: -1 })
    expect(neg.ok).toBe(false)
    if (!neg.ok) expect(neg.errors).toEqual(['updated_at 必须是正整数毫秒'])
    const rev = validateTask({ ...base, list_id: LST, title: 'x', rev: -5 })
    expect(rev.ok).toBe(false)
    if (!rev.ok) expect(rev.errors).toEqual(['rev 必须是整数'])
  })
  it('省略 updated_at 时跟随 client_updated_at（覆写是服务器写入时的事），不是 Date.now()', () => {
    const r = validateTask({ ...base, list_id: LST, title: 'x' })
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value.updated_at).toBe(base.client_updated_at)
  })
  it('复合代理 id "<uuid>|<uuid>" 必须大声拒绝，不能被截断成 task_id', () => {
    const composite = `${TSK}|${TAG}`
    // task_tags 的代理键长 73：clean 的上限一旦是 36，它会被截成合法 UUID（task_id），
    // 于是同一任务的第二个标签静默覆盖第一个；80 让截断不可能发生，正则只能把它拒到位。
    expect(composite).toHaveLength(73)
    const r = validateTask({ ...base, id: composite, list_id: LST, title: 'x' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toEqual(['id 必须是 UUID'])
    // Task 9 裁决后的另一半规则：复合形态只对 task_tags 开口，别的表一律不许把 '|' 夹带进来。
    // 换 validateList 再钉一次，证明守门的是 common 的默认严格正则、而不是 tasks 的单点特判。
    const l = validateList({ ...base, id: composite, name: '工作', color: '#3366ff' })
    expect(l.ok).toBe(false)
    if (!l.ok) expect(l.errors).toEqual(['id 必须是 UUID'])
  })
})

describe('validateList', () => {
  it('名称必填、color 必须 #rrggbb', () => {
    const emptyName = validateList({ ...base, name: '', color: '#fff', icon: 'box' })
    expect(emptyName.ok).toBe(false)
    if (!emptyName.ok) expect(emptyName.errors).toContain('清单名称不能为空')
    const badColor = validateList({ ...base, name: '工作', color: 'red', icon: 'box' })
    expect(badColor.ok).toBe(false)
    if (!badColor.ok) expect(badColor.errors).toEqual(['颜色必须是 #rrggbb'])
    expect(validateList({ ...base, name: '工作', color: '#3366ff', icon: 'box' }).ok).toBe(true)
  })
  it('archived_at 可空', () => {
    expect(validateList({ ...base, name: '工作', color: '#3366ff', icon: 'box', archived_at: null }).ok).toBe(true)
  })
})

describe('validateTag', () => {
  it('同名去空格后判重由上层负责，这里只清洗', () => {
    const r = validateTag({ ...base, name: '  重要 ', color: '#3366ff' })
    expect(r.ok && r.value.name).toBe('重要')
  })
  it('color 非法被拒', () => {
    const r = validateTag({ ...base, name: 'a', color: '#zzz' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toEqual(['颜色必须是 #rrggbb'])
  })
})

describe('validateTaskTag', () => {
  // Task 9 裁决：task_tags 的主键是复合代理键 `"<uuid>|<uuid>"`，不是裸 UUID。
  // 下面三条与 protocol.test.ts 逐字一致，防回归。
  const composite = `${TSK}|${TAG}`
  it('id = "task|tag" 是合法的', () => {
    const r = validateTaskTag({ ...base, id: composite, task_id: TSK, tag_id: TAG })
    expect(r.ok).toBe(true)
  })
  it('裸 UUID 的 id 仍然被拒（防手滑）', () => {
    const r = validateTaskTag({ ...base, task_id: TSK, tag_id: TAG })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toEqual(['id 必须由 task_id 与 tag_id 拼成'])
  })
  it('task_id 与 tag_id 拼出的 id 不一致时拒绝（防串）', () => {
    const r = validateTaskTag({ ...base, id: `${TSK}|${TSK}`, task_id: TSK, tag_id: TAG })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toEqual(['id 必须由 task_id 与 tag_id 拼成'])
  })
  it('需要 task_id 与 tag_id', () => {
    const r = validateTaskTag({ ...base, task_id: TSK })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toEqual(['tag_id 非法'])
    expect(validateTaskTag({ ...base, id: composite, task_id: TSK, tag_id: TAG }).ok).toBe(true)
  })
})

describe('validateReminder', () => {
  it('channel 枚举 + remind_at 必填', () => {
    // 'email' 在枚举内：唯一的失败原因只能是 channel 'sms'
    const badChannel = validateReminder({ ...base, task_id: TSK, remind_at: REMIND_AT, channel: 'sms' })
    expect(badChannel.ok).toBe(false)
    if (!badChannel.ok) expect(badChannel.errors).toEqual(['channel 只能是 local/email/push'])
    // remind_at 缺失：唯一的失败原因只能是 remind_at
    const noRemind = validateReminder({ ...base, task_id: TSK, channel: 'email' })
    expect(noRemind.ok).toBe(false)
    if (!noRemind.ok) expect(noRemind.errors).toContain('remind_at 必填且为正整数毫秒')
    expect(validateReminder({ ...base, task_id: TSK, remind_at: REMIND_AT, channel: 'local' }).ok).toBe(true)
  })
})

// P4：`repeat_rule` 从「任意 ≤50 字符」收紧成读得懂的规范形，外加三条跨字段判据（specs/2026-10-03 §5）。
describe('validateTask 的重复规则', () => {
  const DUE = 1_767_225_600_000 // 2026-01-01T00:00Z
  const legal = { ...base, list_id: LST, title: '喝水', due_at: DUE, repeat_rule: 'every:1:d', repeat_from: DUE }
  it('合法：规范形 + 有截止日 + 有锚点 + 根任务', () => {
    const r = validateTask(legal)
    expect(r.ok).toBe(true)
    // 交回的是序列化后的那一格，不是原串（防止别处再存一种写法）
    if (r.ok) expect(r.value.repeat_rule).toBe('every:1:d')
  })
  it('非规范形与读不懂的串一律判红（前导零那格必须红，否则同一规则会有两种存法）', () => {
    for (const bad of ['daily', 'every:01:d', 'every:1:h', 'every:0:d', 'repeat']) {
      const r = validateTask({ ...legal, repeat_rule: bad })
      expect(r.ok, bad).toBe(false)
      if (!r.ok) expect(r.errors, bad).toEqual(['重复规则只能是 every:<间隔>:<d|w|m|y>'])
    }
  })
  it('带规则却没截止日 → 只有那一句错', () => {
    const r = validateTask({ ...legal, due_at: null })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toEqual(['重复任务必须有截止日'])
  })
  it('带规则却没锚点 → 只有那一句错（每月 31 日那条序列没有锚就无从钳位）', () => {
    const r = validateTask({ ...legal, repeat_from: null })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toEqual(['重复任务必须记录系列锚点'])
  })
  it('子任务不设重复：下一次该挂在哪棵父树下没有答案', () => {
    const r = validateTask({ ...legal, parent_id: TSK })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toEqual(['子任务不设重复规则'])
  })
  it('不带规则时三条判据一条都不许生效（P1 的存量行全是这一格）', () => {
    expect(validateTask({ ...base, list_id: LST, title: 'x', due_at: null, repeat_rule: null, repeat_from: null }).ok).toBe(true)
    expect(validateTask({ ...base, list_id: LST, title: 'x', due_at: null, parent_id: TSK, repeat_rule: null, repeat_from: null }).ok).toBe(true)
    // 非规范的 repeat_from（脏值）在没有规则时仍走原来那条整数判据，不许被跨字段检查顺手放过
    const dirty = validateTask({ ...legal, repeat_rule: null, repeat_from: 1.5 })
    expect(dirty.ok).toBe(false)
    if (!dirty.ok) expect(dirty.errors).toEqual(['repeat_from 必须是非负整数毫秒或 null'])
  })
})

describe('validateCalendarEvent（2026-12-16，CalDAV / Nextcloud）', () => {
  const evBase = {
    ...base, uid: 'evt-1@tupor', title: '周会', note: '', location: '会议室',
    start_at: 1_700_000_000_000, end_at: 1_700_000_360_000, all_day: false,
    source: 'local', calendar_name: '个人', remind_minutes: null,
  }

  it('最小合法日程', () => {
    const r = validateCalendarEvent(evBase)
    expect(r.ok && r.value.title).toBe('周会')
    if (r.ok) expect(r.value.uid).toBe('evt-1@tupor')
  })

  it('uid 为空被拒：空串会让两条不同日程在 Nextcloud 那边撞成同一个 VEVENT', () => {
    const r = validateCalendarEvent({ ...evBase, uid: '   ' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toEqual(['日程 UID 不能为空'])
  })

  it('uid 带控制字符被拒：它会被拼进同步标识，一个换行就让 URI 拼接错位', () => {
    const r = validateCalendarEvent({ ...evBase, uid: 'a\nb' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.join('')).toContain('控制字符')
  })

  it('start_at 缺失或非正数被拒（缺省 -1 会让那条掉进一个翻不到的月份）', () => {
    expect(validateCalendarEvent({ ...evBase, start_at: undefined }).ok).toBe(false)
    expect(validateCalendarEvent({ ...evBase, start_at: 0 }).ok).toBe(false)
    expect(validateCalendarEvent({ ...evBase, start_at: -5 }).ok).toBe(false)
  })

  it('end_at 必须严格晚于 start_at；null 合法（零时长）', () => {
    expect(validateCalendarEvent({ ...evBase, end_at: null }).ok, '零时长用 null 表示').toBe(true)
    const bad = validateCalendarEvent({ ...evBase, end_at: evBase.start_at })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.errors).toEqual(['结束时间必须晚于开始时间'])
    expect(validateCalendarEvent({ ...evBase, end_at: evBase.start_at - 1 }).ok).toBe(false)
  })

  it('start_at 已报错时不再叠一条"结束早于开始"的噪音', () => {
    const r = validateCalendarEvent({ ...evBase, start_at: -1, end_at: 5 })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors, '只报 start_at 那一条').toEqual(['start_at 必填且为正整数毫秒'])
  })

  it('source 只认 local / caldav；缺省是 local', () => {
    expect(validateCalendarEvent({ ...evBase, source: 'google' }).ok).toBe(false)
    const r = validateCalendarEvent({ ...evBase, source: undefined })
    expect(r.ok && r.value.source).toBe('local')
  })

  it('remind_minutes 是 0..40320 的整数或 null', () => {
    expect(validateCalendarEvent({ ...evBase, remind_minutes: 0 }).ok, '0 = 开始时提醒').toBe(true)
    expect(validateCalendarEvent({ ...evBase, remind_minutes: 40320 }).ok).toBe(true)
    expect(validateCalendarEvent({ ...evBase, remind_minutes: 40321 }).ok).toBe(false)
    expect(validateCalendarEvent({ ...evBase, remind_minutes: -1 }).ok).toBe(false)
    expect(validateCalendarEvent({ ...evBase, remind_minutes: null }).ok).toBe(true)
  })

  it('标题超长截断而非报错（与任务同一份 LIMITS）', () => {
    const r = validateCalendarEvent({ ...evBase, title: '会'.repeat(LIMITS.title + 500) })
    expect(r.ok && r.value.title).toHaveLength(LIMITS.title)
  })
})
