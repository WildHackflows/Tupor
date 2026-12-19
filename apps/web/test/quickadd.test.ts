import { describe, expect, it } from 'vitest'
import { parseQuickAdd, describeQuickAdd } from '../src/lib/quickadd.js'

/**
 * 快速添加的语法糖（specs/2026-10-03 §1）。
 *
 * `now` 一律由用例给（`Date.UTC(...)`），本文件不读挂钟 —— 跨零点那一格只有在固定时钟下才测得出来（R33-8）。
 * 日期判据全部写成「该时区那一天的 00:00」的 UTC 毫秒，用 `dayStart` 现算，不抄实现跑出来的数字。
 */

const TZ = 'Asia/Shanghai'
/** 2026-10-03 当地中午（上海 = UTC 04:00）。 */
const NOW = Date.UTC(2026, 9, 3, 4, 0)

/** 该时区里 `y-mo-d` 那一天的 00:00（用例侧的独立算法：只用于拼期望值）。 */
const dayStart = (y: number, mo: number, d: number, tz = TZ): number => {
  const naive = Date.UTC(y, mo - 1, d)
  const off = (ms: number): number => {
    const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms))
    const g = (t: string): number => Number(p.find((x) => x.type === t)?.value ?? 0)
    return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second')) - Math.floor(ms / 1000) * 1000
  }
  return naive - off(naive - off(naive))
}

const plain = (raw: string): void => {
  const d = parseQuickAdd(raw, NOW, TZ)
  expect(d.title).toBe(raw)
  expect(d.due_at).toBeNull()
  expect(d.repeat_rule).toBeNull()
  expect(d.priority).toBe(0)
  expect(d.tagNames).toEqual([])
  // 1e 补的一格（只加不减）：语法糖新增的 `reminders` 那一档也不许咬字 ——
  // 没有 `@` 的句子必须一个都不建，否则「a@b.com」这类写法会平白多出一发提醒。
  expect(d.reminders).toEqual([])
}

describe('纯文本原样过去（语法糖不许咬字）', () => {
  it('普通标题', () => plain('买牛奶'))
  it('带日期字样但没隔开 → 整句都是标题', () => {
    plain('今天要做的')
    plain('明天再说吧')
    plain('周五例会安排')
  })
  it('带「每天」但有主语 → 整句都是标题', () => plain('我每天喝水'))
  it('标点就是分隔符', () => {
    expect(parseQuickAdd('今天，买牛奶', NOW, TZ).title).toBe('买牛奶')
    expect(parseQuickAdd('买牛奶（每天）', NOW, TZ).title).toBe('买牛奶')
  })
  it('间隔超过三位数的写法根本不被当指令（1000 天没人用，但也不许把字吃掉）', () => {
    plain('每1000天提醒一次')
    expect(parseQuickAdd('每1000天提醒一次', NOW, TZ).repeat_rule).toBeNull()
  })
})

describe('日期与重复', () => {
  it('今天 / 明天 / 后天 / 大后天（前后都隔开才算）', () => {
    for (const [word, day] of [['今天', 3], ['明天', 4], ['后天', 5], ['大后天', 6]] as const) {
      const d = parseQuickAdd(`${word} 交材料`, NOW, TZ)
      expect(d.title, word).toBe('交材料')
      expect(d.due_at, word).toBe(dayStart(2026, 10, day))
      expect(d.all_day, word).toBe(true)
    }
  })
  it('写在句子后面也一样认', () => {
    expect(parseQuickAdd('交材料 明天', NOW, TZ).due_at).toBe(dayStart(2026, 10, 4))
  })
  it('周X：取下一个那一天（含当天）的 00:00', () => {
    // NOW = 2026-10-03 是周六
    expect(parseQuickAdd('周五 交报告', NOW, TZ).due_at).toBe(dayStart(2026, 10, 9))
    expect(parseQuickAdd('周六 晨跑', NOW, TZ).due_at, '今天就是周六 → 就是今天').toBe(dayStart(2026, 10, 3))
    expect(parseQuickAdd('星期天 大扫除', NOW, TZ).due_at).toBe(dayStart(2026, 10, 4))
    expect(parseQuickAdd('礼拜一 晨会', NOW, TZ).due_at).toBe(dayStart(2026, 10, 5))
  })
  it('「每天」这类没写日期的重复：按今天落（core 判红那一句不该让用户撞第二次）', () => {
    const d = parseQuickAdd('每天喝水', NOW, TZ)
    expect(d.title).toBe('喝水')
    expect(d.repeat_rule).toBe('every:1:d')
    expect(d.due_at).toBe(dayStart(2026, 10, 3))
  })
  it('每周三 = 每周一次 + 锚在下一个周三（规则的格子里没有"星期几"，日期替它记着）', () => {
    const d = parseQuickAdd('每周三 例会', NOW, TZ)
    expect(d.title).toBe('例会')
    expect(d.repeat_rule).toBe('every:1:w')
    expect(d.due_at).toBe(dayStart(2026, 10, 7))
  })
  it('中文数字与阿拉伯数字都认；间隔 1 省略', () => {
    expect(parseQuickAdd('每两月 交房租', NOW, TZ).repeat_rule).toBe('every:2:m')
    expect(parseQuickAdd('每2月 交房租', NOW, TZ).repeat_rule).toBe('every:2:m')
    expect(parseQuickAdd('每3年 体检', NOW, TZ).repeat_rule).toBe('every:3:y')
    expect(parseQuickAdd('每999天 数日子', NOW, TZ).repeat_rule).toBe('every:999:d')
  })
  it('日期与重复同时写：日期胜出（「每月 周五」= 下一次落在周五，之后每 4 周走一次）', () => {
    const d = parseQuickAdd('每周五 交周报', NOW, TZ)
    expect(d.repeat_rule).toBe('every:1:w')
    expect(d.due_at).toBe(dayStart(2026, 10, 9))
  })
  it('跨年：12/31 写「明天」落在次年 1/1', () => {
    const nye = Date.UTC(2026, 11, 31, 4)
    expect(parseQuickAdd('明天 倒数', nye, TZ).due_at).toBe(dayStart(2027, 1, 1))
  })
  it('按账号时区而不是机器时区：同一瞬间在两个时区里是"不同的今天"', () => {
    // 2026-10-03T20:00Z：上海已是 10-04，纽约还是 10-03
    const instant = Date.UTC(2026, 9, 3, 20)
    expect(parseQuickAdd('今天 打卡', instant, 'Asia/Shanghai').due_at).toBe(dayStart(2026, 10, 4, 'Asia/Shanghai'))
    expect(parseQuickAdd('今天 打卡', instant, 'America/New_York').due_at).toBe(dayStart(2026, 10, 3, 'America/New_York'))
  })
})

describe('优先级与标签', () => {
  it('!1..!4 认，!0 与 !5 不认（留在标题里）', () => {
    for (const p of [1, 2, 3, 4] as const) {
      const d = parseQuickAdd(`修水管 !${p}`, NOW, TZ)
      expect(d.priority).toBe(p)
      expect(d.title).toBe('修水管')
    }
    expect(parseQuickAdd('修水管 !5', NOW, TZ).priority).toBe(0)
    expect(parseQuickAdd('修水管 !5', NOW, TZ).title).toBe('修水管 !5')
  })
  it('#标签 从标题里挖走，多个都收，且不与 !优先级 串味', () => {
    const d = parseQuickAdd('打电话 #重要 #家 !3', NOW, TZ)
    expect(d.title).toBe('打电话')
    expect(d.tagNames).toEqual(['重要', '家'])
    expect(d.priority).toBe(3)
  })
  it('#紧跟文字也算（sigil 自己就是分隔符）', () => {
    expect(parseQuickAdd('#家 买东西', NOW, TZ).tagNames).toEqual(['家'])
    expect(parseQuickAdd('买东西#家', NOW, TZ).tagNames).toEqual(['家'])
  })
  it('标签名超过 30 字时只取 30 字（core 的 LIMITS.tagName 那一格）', () => {
    const d = parseQuickAdd(`买东西 #${'长'.repeat(40)}`, NOW, TZ)
    expect(d.tagNames[0]?.length).toBe(30)
  })
})

describe('describeQuickAdd 的回显', () => {
  it('把被理解成的东西逐条说给人看', () => {
    const hint = describeQuickAdd(parseQuickAdd('明天 交周报 #工作 !3 每周', NOW, TZ), NOW, TZ)
    expect(hint).toContain('明天')
    expect(hint).toContain('每周')
    expect(hint).toContain('#工作')
    expect(hint).toContain('高')
  })
  it('纯文本没有回显（不给一屏噪声）', () => {
    expect(describeQuickAdd(parseQuickAdd('买牛奶', NOW, TZ), NOW, TZ)).toBe('')
  })
})
