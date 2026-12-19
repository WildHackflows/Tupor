import { describe, it, expect } from 'vitest'
import { startOfDayInTz, endOfDayInTz, dayKeyInTz, isOverdue, formatDueLabel, tzOffsetMs } from '../src/time.js'

// 2026-09-30 12:00 UTC
const NOON_UTC = Date.UTC(2026, 8, 30, 12)
const HOUR = 3600_000

describe('tzOffsetMs', () => {
  it('上海 +8h，UTC 为 0', () => {
    expect(tzOffsetMs(NOON_UTC, 'Asia/Shanghai')).toBe(8 * HOUR)
    expect(tzOffsetMs(NOON_UTC, 'UTC')).toBe(0)
  })
  it('同一时区随夏令时改变，半小时/负偏移时区各算各的（写死偏移的实现过不了）', () => {
    expect(tzOffsetMs(Date.UTC(2026, 0, 15, 12), 'Europe/Berlin')).toBe(1 * HOUR)
    expect(tzOffsetMs(NOON_UTC, 'Europe/Berlin')).toBe(2 * HOUR)
    expect(tzOffsetMs(NOON_UTC, 'Asia/Kolkata')).toBe(5.5 * HOUR)
    expect(tzOffsetMs(NOON_UTC, 'America/St_Johns')).toBe(-2.5 * HOUR)
  })
  it('偏移逐时区给值，且与本机时区（Asia/Shanghai）无关', () => {
    const zones = ['UTC', 'Asia/Shanghai', 'Europe/Berlin', 'America/New_York', 'Asia/Kolkata']
    expect(zones.map((z) => tzOffsetMs(NOON_UTC, z))).toEqual([0, 8 * HOUR, 2 * HOUR, -4 * HOUR, 5.5 * HOUR])
  })
})

describe('startOfDayInTz', () => {
  it('上海的今日 00:00 = 前一日 16:00 UTC', () => {
    expect(startOfDayInTz(NOON_UTC, 'Asia/Shanghai')).toBe(Date.UTC(2026, 8, 29, 16))
  })
  it('柏林夏令时 +2h', () => {
    expect(startOfDayInTz(NOON_UTC, 'Europe/Berlin')).toBe(Date.UTC(2026, 8, 29, 22))
  })
  it('半小时时区：加尔各答今日 00:00 = 前一日 18:30 UTC', () => {
    expect(startOfDayInTz(NOON_UTC, 'Asia/Kolkata')).toBe(Date.UTC(2026, 8, 29, 18, 30))
  })
  it('柏林夏令时切冬令时那一周（2026-10-25 03:00 UTC 回转）不抛异常且保持单调', () => {
    const week = [22, 23, 24, 25, 26, 27, 28].map((d) => startOfDayInTz(Date.UTC(2026, 9, d), 'Europe/Berlin'))
    // 每个日界都落回自己那一天的 00:00，且严格递增
    expect(week.map((ms) => dayKeyInTz(ms, 'Europe/Berlin'))).toEqual(['2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25', '2026-10-26', '2026-10-27', '2026-10-28'])
    // 回转当天（柏林 10-25）多出 1 小时，相邻日界差必须是 25h；固定偏移的实现只会给 24h
    const gaps = week.slice(1).map((ms, i) => (ms - (week[i] ?? NaN)) / HOUR)
    expect(gaps).toEqual([24, 24, 24, 25, 24, 24])
  })
  it('非法时区回退 UTC 而不是崩溃', () => {
    expect(startOfDayInTz(NOON_UTC, 'Not/AZone')).toBe(Date.UTC(2026, 8, 30))
  })
})

describe('dayKeyInTz / endOfDayInTz', () => {
  it('日界与 key 一致', () => {
    const s = startOfDayInTz(NOON_UTC, 'Asia/Shanghai')
    expect(dayKeyInTz(s, 'Asia/Shanghai')).toBe('2026-09-30')
    expect(dayKeyInTz(NOON_UTC, 'America/New_York')).toBe('2026-09-30')
    expect(endOfDayInTz(NOON_UTC, 'Asia/Shanghai') - s).toBe(24 * HOUR)
  })
  it('endOfDayInTz 是次日 00:00（开区间），跨夏令时回转那天是 25 小时', () => {
    expect(endOfDayInTz(NOON_UTC, 'Asia/Shanghai')).toBe(Date.UTC(2026, 8, 30, 16))
    const berlinDay = Date.UTC(2026, 9, 25, 12)
    expect(endOfDayInTz(berlinDay, 'Europe/Berlin') - startOfDayInTz(berlinDay, 'Europe/Berlin')).toBe(25 * HOUR)
  })
})

describe('isOverdue', () => {
  it('未完成任务过点即逾期', () => {
    expect(isOverdue({ due_at: NOON_UTC - 1, done_at: null }, NOON_UTC)).toBe(true)
    expect(isOverdue({ due_at: NOON_UTC + 1, done_at: null }, NOON_UTC)).toBe(false)
    expect(isOverdue({ due_at: NOON_UTC - 1, done_at: NOON_UTC }, NOON_UTC)).toBe(false)
    expect(isOverdue({ due_at: null, done_at: null }, NOON_UTC)).toBe(false)
  })
})

describe('formatDueLabel', () => {
  const tz = 'Asia/Shanghai'
  it('今天：只显示时间不写日期', () => {
    const due = Date.UTC(2026, 8, 30, 18) // 18:00 UTC = 上海次日 02:00 → 归为明天
    expect(formatDueLabel(due, false, NOON_UTC, tz).text).toContain('明天')
  })
  it('逾期标 red tone 且带天数', () => {
    const r = formatDueLabel(Date.UTC(2026, 8, 27, 18), false, NOON_UTC, tz)
    expect(r.tone).toBe('overdue')
    expect(r.text).toMatch(/(\d+) 天前|昨天|前天/)
  })
  it('无截止日', () => {
    expect(formatDueLabel(null, false, NOON_UTC, tz)).toEqual({ text: '', tone: 'none' })
  })
  it('每条 tone 分支各给一次确切文案（today 与 future 不能互相顶替）', () => {
    expect(formatDueLabel(Date.UTC(2026, 8, 30, 6), false, NOON_UTC, tz)).toEqual({ text: '今天 14:00', tone: 'today' })
    expect(formatDueLabel(Date.UTC(2026, 8, 30, 6), true, NOON_UTC, tz)).toEqual({ text: '今天', tone: 'today' })
    expect(formatDueLabel(Date.UTC(2026, 8, 30, 18), true, NOON_UTC, tz)).toEqual({ text: '明天', tone: 'future' })
    expect(formatDueLabel(Date.UTC(2026, 9, 1, 16), true, NOON_UTC, tz)).toEqual({ text: '后天', tone: 'future' })
    expect(formatDueLabel(Date.UTC(2026, 9, 5, 12), true, NOON_UTC, tz)).toEqual({ text: '10/05 周一', tone: 'future' })
    expect(formatDueLabel(Date.UTC(2026, 9, 5, 12), false, NOON_UTC, tz)).toEqual({ text: '10/05 20:00', tone: 'future' })
    expect(formatDueLabel(Date.UTC(2026, 8, 28, 20), false, NOON_UTC, tz)).toEqual({ text: '昨天', tone: 'overdue' })
    expect(formatDueLabel(Date.UTC(2026, 8, 25, 12), false, NOON_UTC, tz)).toEqual({ text: '5 天前', tone: 'overdue' })
  })
  it('本地午夜显示 00:00，绝不给用户看 24:00（hour12:false 在 zh-CN 会解析成 h24）', () => {
    // 上海本地 2026-09-30 00:00 = 前一日 16:00 UTC
    const r = formatDueLabel(Date.UTC(2026, 8, 29, 16), false, NOON_UTC, tz)
    expect(r).toEqual({ text: '今天 00:00', tone: 'today' })
    expect(r.text).toContain('00:00')
    expect(r.text).not.toContain('24:00')
    // 同一时刻在别的时区也不能出现 24:xx（纽约本地午夜）
    expect(formatDueLabel(Date.UTC(2026, 8, 30, 4), false, NOON_UTC, 'America/New_York').text).toBe('今天 00:00')
  })
})
