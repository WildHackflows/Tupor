import { composeWallInTz, formatDueLabel, normalizeRepeatRule, repeatRuleLabel, wallPartsInTz } from '@tupor/core'

/**
 * 快速添加的标题语法糖（specs/2026-10-03 §1；`QuickAdd.vue` 原话「标题语法糖属 P4」的那一笔欠项）。
 *
 * 认这些：`今天 明天 后天 大后天`｜`周X / 星期X / 礼拜X`｜`每天 每周 每月 每年 每N天…`｜
 * `每周一…周日`（= 每周 + 那一天）｜`!1..!4`｜`#标签`（多个）｜`@18:30`/`@明天 9`/`@+20m`（多个，各一发提醒）。
 *
 * 三条口径：
 * ① **只解析，不写入**：解析出来的是 `addTask` 的入参形状，落库仍然走装配层那一条
 *    「校验 → 写入 → 就地合并 → 通知引擎」，语法糖不许有第二条写路径。
 * ② 日期一律按**账号时区**算墙钟日界（core 的 `wallPartsInTz` / `composeWallInTz`），机器时区不参与 ——
 *    与「今日」那道日界同一个钟，否则今天写的「明天」在跨零点的设备上会落到后天。
 * ③ **间隔的上界写在正则里**（`[1-9]\d{0,2}` = 1..999），所以每一个匹配到的 token 都能拼出规范形；
 *    写成"先匹配再判规范形"就会有一类串被从标题里吃掉却没变成规则（用户看到的是字凭空少了一截）。
 * ④ **词内不认指令**：「今天要做的」「我每天喝水」里的日期与「每天」是句子的一部分，标题一个字都不许少。
 *    所以日期/周几要求**前后都隔开**（空格或标点），`每N单位` 只要求**前面隔开** ——
 *    后者放行的是中文里最自然的「每天喝水」，挡掉的是「我每天喝水」这种带主语的整句。
 *    这一条必须写在占位提示与帮助浮层里，不能让用户猜。
 * ⑤ **`@` 之后是提醒的专属语法空间**（本任务选的口径，写在这里因为它是这一档每一处形状的源头）：
 *    `@` 把后面那一段整体先吃掉，**段内**再解析「今天/明天/后天/大后天 + 时刻」或「+N 单位」，
 *    不与标题里的自然语言混解析。选这一条的理由是 `@明天 9` 里那个「明天」与 PATTERN 第一档的
 *    `明天` 候选分支**直接相撞** —— 两边都认，同一句话就有两种读法；而"提醒要响在哪一天"
 *    显然归提醒那一档。由此推出三条不可省的形状：
 *    a) `@` 在 kind 链里有**自己的一档**（`'reminder'`，由 PATTERN 第 8 组显式认领），
 *       绝不让它落进最后那档 `'tag'` 兜底 —— 落进去的症状正是 ③/④ 记过的那一类：段被分成 tag
 *       → 被 `wordKind` 那行的词边界守卫跳过 → **标题少一截、提醒没建、预告里看不见**，三格同时静默；
 *    b) **形状（宽，只决定"这一段吃到哪儿"）与语义（严，只决定"算不算得出一发时刻"）分两级**。
 *       认不得的 `@` 段整段留在标题里、一个字都不吃，段内的日期词也一律不再被标题那一族看见
 *       （`@明天 99`、`@24:00`、`@18:3`、`@明天` 都走这一格）；"不吃字"是这一档唯一的兜底方向，
 *       因为"静默少一截"比"多留几个字符"难发现得多；
 *    c) `@` **两边都要隔开**（与 `!`/`#` 不同）：`@` 会撞邮箱与用户名，`leo@163.com` 里的 `16`
 *       长得像时刻、`@163.com` 里的 `16` 更像，只靠形状挡不住，段首那一格必须也钉住。
 * ⑥ `@` 只建提醒，**不碰 `due_at`**；`@+20m` 是"从现在起 20 分钟"（core 的**绝对型**那一族），
 *    不是 core 的相对型「比截止日早 20 分钟」—— 后者没有截止日就落不了地，而「打电话 @+20m」这句话里
 *    没有截止日。墙上时间 → UTC 瞬间仍然一律走 core 的 `wallPartsInTz` / `composeWallInTz`
 *    （本文件不写 `new Date().setHours()`，也不在组件里算 —— 与口径②同一个钟）。
 * ⑦ 已过点的 `@18:30` **顺延到明天并在预告里念出来**（只有"今天"这一档顺延；显式点了
 *    明天/后天就不动，那是用户点名的那一天）。顺延是为了不在提交之后才撞上 core 那句
 *    「提醒的时刻已经过了」；上限 8 条是 core 的判据，语法糖这一层**一发都不静默丢**
 *    （丢了就是 ③ 那类"字凭空少一截而什么都没建"）。
 */

export interface QuickAddDraft {
  title: string
  due_at: number | null
  all_day: boolean
  priority: 0 | 1 | 2 | 3 | 4
  repeat_rule: string | null
  tagNames: string[]
  /** `@` 那一档解析出的提醒（按写法顺序，同刻的重复只留一发）。 */
  reminders: QuickAddReminder[]
}

/**
 * `@` 那一档建出来的那一发提醒：`remind_at` 是 UTC 毫秒（整秒，由 core 的两颗 helper 合成），
 * `channel` 固定 `'local'` —— 语法糖这一层没有"用邮件提醒"这种意图可言，
 * 写路径仍然只有装配层那一条 `addReminder(taskId, { kind: 'at', remind_at }, channel)`（口径①）。
 */
export interface QuickAddReminder {
  remind_at: number
  channel: 'local'
}

const PRIORITY_TEXT: Record<0 | 1 | 2 | 3 | 4, string> = { 0: '', 1: '低', 2: '中', 3: '高', 4: '紧急' }
const CN_NUM = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 } as const
const UNIT = { 天: 'd', 周: 'w', 月: 'm', 年: 'y' } as const
/** 「日」与「天」都是周日； JS 的 getUTCDay 也是 0 基。 */
const WEEKDAY = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 } as const
const OFFSET = { 今天: 0, 明天: 1, 后天: 2, 大后天: 3 } as const

/**
 * `@+N单位` 换成的分钟数。字母单位只认这四个小写（`M` 与「月」这类歧义不引进来）；
 * 值域与中文单位一致，所以「@+20m」与「@+20分」是同一发提醒。
 */
const REL_UNIT: Record<string, number | undefined> = {
  m: 1, 分: 1, 分钟: 1, h: 60, 时: 60, 小时: 60, d: 1440, 天: 1440, w: 10080, 周: 10080,
}
const MINUTE_MS = 60_000

/**
 * `@` 段的**形状**（宽判据）：只回答「这一段是在尝试写提醒、该吃到哪儿」，不判语义。
 * 里面一个捕获组都不带（整段就是 PATTERN 的第 8 组），kind 链靠它认领 `'reminder'` 那一档（口径⑤a）。
 * 分支顺序要紧：带时刻的写法排在光杆日期词前面，否则 `@明天 9` 会被「@明天」那一档先吃掉半截。
 */
const AT_SHAPE_SRC =
  '@(?:'
  + '[+＋][ \\t]?[0-9]{1,4}[ \\t]?(?:m|h|d|w|分钟|分|小时|时|天|周)'
  + '|(?:大后天|后天|明天|今天)[ \\t]*[0-9]{1,2}(?:[ \\t]*[:：][ \\t]*[0-9]{1,2}|[ \\t]*[点时][ \\t]*(?:[0-9]{1,2}|半|整))?(?:[ \\t]*(?:分|分钟))?'
  + '|(?:大后天|后天|明天|今天)'
  + '|[0-9]{1,2}(?:[ \\t]*[:：][ \\t]*[0-9]{1,2}|[ \\t]*[点时][ \\t]*(?:[0-9]{1,2}|半|整))?(?:[ \\t]*(?:分|分钟))?'
  + ')'

/**
 * `@` 段的**语义**（严判据，口径⑤b）：认得就交回一发时刻，认不得就给 `null`（整段留在标题里）。
 * 分钟一律要写两位（`@18:3` 这种半截不认）—— 猜成 `18:03` 还是 `18:30` 都是给用户排一发他没写的时刻。
 */
const AT_REL = /^[+＋][ \t]*([0-9]{1,4})[ \t]*(m|h|d|w|分钟|分|小时|时|天|周)$/
const AT_ABS = /^(?:(大后天|后天|明天|今天)[ \t]*)?([0-9]{1,2})(?:[ \t]*[:：][ \t]*([0-9]{2})|[ \t]*[点时][ \t]*(?:([0-9]{2})|(半)|整))?(?:[ \t]*(?:分|分钟))?$/

const PATTERN =
  '(大后天|后天|明天|今天)'
  + '|(?:星期|礼拜|周)([一二三四五六日天])'
  + '|每(?:星期|礼拜|周)([一二三四五六日天])'
  + '|每([1-9]\\d{0,2}|[一二三四五六七八九十两]|)([天周月年])'
  + '|!([1-4])'
  + '|#([^\\s!#]{1,30})'
  // 第 8 档：`@` 那一整段。它必须排在 `#` 之后、也必须有自己的 kind 档（口径⑤a）。
  + '|(' + AT_SHAPE_SRC + ')'

/** 汉字/字母/数字算「词内」—— 语法糖必须与句子里的字隔开才算数。 */
const IN_WORD = /[\p{L}\p{N}]/u

const charAt = (s: string, i: number): string | undefined => (i < 0 || i >= s.length ? undefined : s[i])
/** 前一格是词内字符（「我每天喝水」里的「我」）→ 这一处不是指令，是句子。 */
const leftOpen = (raw: string, start: number): boolean => {
  const before = charAt(raw, start - 1)
  return before === undefined || !IN_WORD.test(before)
}
/** 后一格同理；`每N单位` 不收这一条，因为「每天喝水」是中文里最自然的写法。 */
const rightOpen = (raw: string, end: number): boolean => {
  const after = charAt(raw, end)
  return after === undefined || !IN_WORD.test(after)
}

const intervalOf = (raw: string): number => {
  if (raw === '') return 1
  const cn = CN_NUM[raw as keyof typeof CN_NUM]
  return cn !== undefined ? cn : Number(raw)
}

/**
 * 从"当地的今天"数第 `offset` 天的 `hh:mi`（墙钟 → UTC 瞬间一律走 core 的两颗 helper，口径②⑥）。
 * 跨月跨年闰年都交给 `Date.UTC` 自己处理 —— 与 `dayStartOffset` 共用这一份实现，不许有第二套算法。
 */
function dayWall(instant: number, offset: number, hh: number, mi: number, tz: string): number {
  const w = wallPartsInTz(instant, tz)
  const target = new Date(Date.UTC(w.y, w.mo - 1, w.d + offset))
  return composeWallInTz({ y: target.getUTCFullYear(), mo: target.getUTCMonth() + 1, d: target.getUTCDate(), hh, mi, ss: 0 }, tz)
}

/** 从"当地的今天"数第 `offset` 天的 00:00（日界按账号时区，全天任务）。 */
function dayStartOffset(instant: number, offset: number, tz: string): number {
  return dayWall(instant, offset, 0, 0, tz)
}

/** 下一个（含今天）落在 `want`（0=周日）那一天的 00:00。 */
function nextWeekday(want: number, instant: number, tz: string): number {
  const w = wallPartsInTz(instant, tz)
  const today = new Date(Date.UTC(w.y, w.mo - 1, w.d)).getUTCDay()
  return dayStartOffset(instant, (want - today + 7) % 7, tz)
}

/**
 * 把一整段 `@…` 换成一发 UTC 瞬间；认不得就给 `null`（口径⑤b：`null` 的那一段一个字都不吃）。
 *
 * 两档时刻：
 * - `@+N单位`：从现在起 N 分钟（core 的**绝对型**，不是「比截止日早 N 分钟」那一种 —— 口径⑥）；
 * - `@[日期词] 时刻`：那一天那一刻的墙钟合成。只有"今天"这一档（没写日期词也算今天）过点就顺延到明天，
 *   因为不顺延就是 core 那句「提醒的时刻已经过了」，而那句话要等**提交之后**才看得见（口径⑦）。
 */
function atReminderInstant(seg: string, now: number, tz: string): number | null {
  const body = seg.slice(1)
  const rel = AT_REL.exec(body)
  if (rel !== null) {
    const raw = rel[1]
    const unit = rel[2] === undefined ? undefined : REL_UNIT[rel[2]]
    if (raw === undefined || unit === undefined) return null
    const n = Number(raw)
    if (!Number.isInteger(n) || n < 1) return null
    // 整秒对齐：与 `wallPartsInTz` 同一个口径（亚秒在"这是哪天几点"里没有语义），
    // 而 core 的行 id 与去重键都派生自这一发 —— 留亚秒就是两端各算一次的风险。
    const at = Math.floor(now / 1000) * 1000 + n * unit * MINUTE_MS
    return Number.isFinite(at) ? at : null
  }
  const abs = AT_ABS.exec(body)
  if (abs === null) return null
  const [, day, hour, colonMin, dotMin, half] = abs
  if (hour === undefined) return null
  const hh = Number(hour)
  // 「9点半」= 09:30：`半` 是分钟那一档，不是可选的尾巴（写成尾巴就会落回 09:00，
  // 用户看到的预告是"9 点"、响的也是 9 点整 —— 那一发 30 分钟静默没了）。
  const mi = Number(colonMin ?? dotMin ?? (half !== undefined ? 30 : 0))
  if (!Number.isInteger(hh) || hh < 0 || hh > 23 || !Number.isInteger(mi) || mi > 59) return null
  const offset = day === undefined ? 0 : OFFSET[day as keyof typeof OFFSET]
  const at = dayWall(now, offset, hh, mi, tz)
  if (!(offset === 0 && at <= now)) return at
  return dayWall(now, 1, hh, mi, tz)
}

/**
 * 解析一句快速添加。`now` 由调用方给（装配层的时钟源），不在这里读 `Date.now()` ——
 * 用例要能钉住跨零点那一格。
 */
export function parseQuickAdd(raw: string, now: number, tz: string): QuickAddDraft {
  const draft: QuickAddDraft = { title: raw, due_at: null, all_day: true, priority: 0, repeat_rule: null, tagNames: [], reminders: [] }
  let offsetDays: number | null = null
  let weekday: number | null = null
  let weeklyOnWeekday = false

  type Kind = 'relative' | 'day' | 'weekly-day' | 'every' | 'priority' | 'tag' | 'reminder'
  interface Hit { kind: Kind; groups: string[]; start: number; end: number; /** 只有 `'reminder'` 那一档带值得。 */ at: number | null }
  const re = new RegExp(PATTERN, 'g')
  const hits: Hit[] = []
  for (let m = re.exec(raw); m !== null; m = re.exec(raw)) {
    const text = m[0]
    const start = m.index
    const end = start + text.length
    // kind 是**位置式**的链条：每加一条候选分支就要在这里加一档，别让它掉进最后那档 `'tag'` 兜底
    // （口径⑤a —— 掉进去就是"标题少一截、提醒没建、预告看不见"那一类静默缺陷）。
    const kind: Kind = m[1] !== undefined ? 'relative'
      : m[2] !== undefined ? 'day'
        : m[3] !== undefined ? 'weekly-day'
          : m[4] !== undefined && m[5] !== undefined ? 'every'
            : m[6] !== undefined ? 'priority'
              : m[7] !== undefined ? 'tag' : 'reminder'
    if (kind === 'reminder') {
      // 两边都要隔开（口径⑤c：`leo@163.com` 里那个 `16` 长得像时刻）；
      // 形状吃下了但语义不认（`@明天 99`、`@24:00`、`@明天`）→ `continue`：整段留在标题里，
      // 而段内的日期词已经被这一次 `exec` 吃过去，不会再被标题那一族当成截止日（口径⑤b）。
      if (!leftOpen(raw, start) || !rightOpen(raw, end)) continue
      const at = atReminderInstant(text, now, tz)
      if (at === null) continue
      hits.push({ kind, groups: m, start, end, at })
      continue
    }
    // `!` 与 `#` 这两个 sigil 自己就是分隔符（「买东西#家」要打标签，「修水管!3」要设优先级）；
    // 汉字那四类必须与句子里的字隔开 —— 「今天要做的」「我每天喝水」里的日期/重复是句子的一部分。
    const wordKind = kind !== 'priority' && kind !== 'tag'
    if (wordKind && !leftOpen(raw, start)) continue
    // 「买牛奶（每天）」这类括号里的关键词照收；但日期后面紧跟汉字（「今天要做的」）不收，
    // 因为那是修饰句子的词而不是指令（口径④，隔开的规则写在 placeholder 与帮助浮层里）。
    if ((kind === 'relative' || kind === 'day' || kind === 'weekly-day') && !rightOpen(raw, end)) continue
    hits.push({ kind, groups: m, start, end, at: null })
  }

  for (const hit of hits) {
    const [, relative, day, weeklyDay, every, unit, priority, tag] = hit.groups
    if (hit.kind === 'relative' && relative !== undefined) offsetDays = OFFSET[relative as keyof typeof OFFSET]
    if (hit.kind === 'day' && day !== undefined) weekday = WEEKDAY[day as keyof typeof WEEKDAY]
    if (hit.kind === 'weekly-day' && weeklyDay !== undefined) {
      weekday = WEEKDAY[weeklyDay as keyof typeof WEEKDAY]
      weeklyOnWeekday = true
    }
    if (hit.kind === 'every' && every !== undefined && unit !== undefined) {
      const u = UNIT[unit as keyof typeof UNIT]
      // 正则已经保证 1..999 与四种单位，这里仍过一道 core 的规范形判据：语法糖与校验器不许有两种说法。
      const rule = normalizeRepeatRule(`every:${intervalOf(every)}:${u}`)
      if (rule !== null) draft.repeat_rule = rule
    }
    if (hit.kind === 'priority' && priority !== undefined) draft.priority = Number(priority) as QuickAddDraft['priority']
    if (hit.kind === 'tag' && tag !== undefined && tag.trim() !== '') draft.tagNames.push(tag.trim())
    // 同一句里写了多个 `!3` / 多个日期时，后出现的那个胜出（用户最后改的主意）。
    // `@` 那一档不一样：写几发就是要响几发，所以按顺序收，只把**同一时刻**的重复并成一发
    // （core 的行 id 由 `(任务, 时刻)` 派生，两发同刻本来就是一行）。8 条上限由 core 判，这里不静默丢。
    if (hit.kind === 'reminder' && hit.at !== null && !draft.reminders.some((r) => r.remind_at === hit.at)) {
      draft.reminders.push({ remind_at: hit.at, channel: 'local' })
    }
  }

  // 周几优先于「第 N 天」：两个都写了（「明天 周五」）时按周几 —— 周几是一个具体的日历日，
  // 「明天」只是相对位移，写在一起时用户想说的通常是那一天。
  if (weekday !== null) draft.due_at = nextWeekday(weekday, now, tz)
  else if (offsetDays !== null) draft.due_at = dayStartOffset(now, offsetDays, tz)
  // 重复必须有截止日（core 判红），所以只写了「每周」没写日期时按"今天"落 —— 用户说「每周」的那一刻
  // 想的就是"现在这件事就要开始循环"。
  if (draft.due_at === null && draft.repeat_rule !== null) draft.due_at = dayStartOffset(now, 0, tz)
  if (weeklyOnWeekday && draft.repeat_rule === null) draft.repeat_rule = normalizeRepeatRule('every:1:w')

  // 标题只挖掉**被采纳**的那几处（`hits` 已经过滤过），而不是再跑一遍全局替换：
  // 后者会把「今天要做的」这种没被当指令的写法也啃掉一个字，用户看到的标题就少了半截。
  // 标题只挖掉**被采纳**的那几处（`hits` 已经过滤过），而不是再跑一遍全局替换：
  // 后者会把「今天要做的」这种没被当指令的写法也啃掉一个字，用户看到的标题就少了半截。
  // 挖完留在切口两侧的标点是"语法糖的残渣"（「今天，买牛奶」剩个头、「买牛奶（每天）」剩对空括号），
  // 所以只在**切口**上清标点，整句其余部分一个字符都不动。
  const cutTail = /[\s，。、；：,;:（）()【】「」]+$/u
  const cutHead = /^[\s，。、；：,;:（）()【】「」]+/u
  let cut = ''
  let cursor = 0
  for (const hit of hits) {
    cut = (cut + raw.slice(cursor, hit.start)).replace(cutTail, '')
    cursor = hit.end
  }
  const rest = hits.length === 0 ? raw.slice(cursor) : raw.slice(cursor).replace(cutHead, '')
  draft.title = (cut + rest).replace(/\s+/g, ' ').trim()
  return draft
}

/**
 * 把解析结果回显成一句中文（「今天 · 提醒 今天 18:30 · 每周 · #家 · 高」）。
 * 界面上必须让用户看见"我这句话被理解成了什么"，否则语法糖就变成了一台没有反馈的解析器。
 * 提醒那一格必须念出**几点**并且念出**哪一天**：`@18:30` 过点顺延到明天那一发（口径⑦），
 * 只说"提醒"不说日期的话，用户看到的就是"我写的是今天，响的是明天"。
 */
export function describeQuickAdd(draft: QuickAddDraft, now: number, tz: string): string {
  const bits: string[] = []
  if (draft.due_at !== null) bits.push(formatDueLabel(draft.due_at, draft.all_day, now, tz).text || '日期')
  for (const r of draft.reminders) bits.push(`提醒 ${formatDueLabel(r.remind_at, false, now, tz).text || '时刻'}`)
  if (draft.repeat_rule !== null) bits.push(repeatRuleLabel(draft.repeat_rule))
  for (const name of draft.tagNames) bits.push(`#${name}`)
  if (draft.priority !== 0) bits.push(PRIORITY_TEXT[draft.priority])
  return bits.join(' · ')
}
