import { describe, expect, it } from 'vitest'
import {
  clampWindowState,
  DEFAULT_HEIGHT,
  DEFAULT_WIDTH,
  MIN_HEIGHT,
  MIN_WIDTH,
  shouldHideOnClose,
  type Rect,
} from '../src/main/window-state.js'

/**
 * 窗口状态恢复（Task 11）。判据不是"数字合法"，而是**结果矩形与某个真实屏幕有交集**：
 * 上一台机器接着副屏用过 `x=4200`，拔掉之后窗口会开在屏幕外 —— 任务栏里有它、点不出来也拖不回来。
 */
const primary: Rect = { x: 0, y: 0, width: 1920, height: 1080 }
const second: Rect = { x: 1920, y: 0, width: 2560, height: 1440 }
const overlapsAny = (b: Rect, displays: Rect[]): boolean =>
  displays.some((d) => b.x < d.x + d.width && b.x + b.width > d.x && b.y < d.y + d.height && b.y + b.height > d.y)

describe('clampWindowState', () => {
  it('正常那份（还在主屏里）原样通过，连 maximized 一起', () => {
    const got = clampWindowState({ x: 120, y: 80, width: 1000, height: 700, maximized: true }, [primary])
    expect(got).toEqual({ x: 120, y: 80, width: 1000, height: 700, maximized: true })
  })

  it('第二块屏上的坐标，只要那块屏还在就不动它', () => {
    const got = clampWindowState({ x: 2400, y: 100, width: 1200, height: 800, maximized: false }, [primary, second])
    expect(got.x).toBe(2400)
    expect(overlapsAny(got, [primary, second])).toBe(true)
  })

  it('副屏拔掉之后存着的那个 x 必须被拉回来：结果与某个屏幕有交集（钳位那句删掉就红在这）', () => {
    const got = clampWindowState({ x: 99999, y: 0, width: 1000, height: 700, maximized: false }, [primary])
    expect(overlapsAny(got, [primary])).toBe(true)
    expect(got.width, '尺寸是用户选的，不该跟着位置一起被改').toBe(1000)
    expect(got.height).toBe(700)
  })

  it('小过最小可用尺寸的两格抬到下限（那不是"用户喜欢小窗"，是布局会挤坏）', () => {
    const got = clampWindowState({ x: 0, y: 0, width: 10, height: 10, maximized: false }, [primary])
    expect(got.width).toBe(MIN_WIDTH)
    expect(got.height).toBe(MIN_HEIGHT)
  })

  it('缺字段 / NaN / 字符串 / null 都不抛，缺什么给什么', () => {
    for (const raw of [{}, { x: Number.NaN, y: 0 }, { x: '120', y: null }, { width: Number.POSITIVE_INFINITY }, undefined]) {
      const got = clampWindowState((raw ?? {}) as Partial<Rect>, [primary])
      expect(Number.isFinite(got.x), JSON.stringify(raw)).toBe(true)
      expect(Number.isFinite(got.y)).toBe(true)
      expect(got.width).toBeGreaterThanOrEqual(MIN_WIDTH)
      expect(got.height).toBeGreaterThanOrEqual(MIN_HEIGHT)
      expect(got.maximized).toBe(false)
    }
    expect(clampWindowState({}, [primary])).toEqual({
      x: 0,
      y: 0,
      width: DEFAULT_WIDTH,
      height: DEFAULT_HEIGHT,
      maximized: false,
    })
  })

  it('一块屏都枚举不到时也不能抛（启动路径上这一格抛错就等于应用开不起来）', () => {
    const got = clampWindowState({ x: -5000, y: -5000, width: 900, height: 600, maximized: true }, [])
    expect(got.width).toBe(900)
    expect(got.maximized).toBe(true)
  })
})

describe('shouldHideOnClose（关窗口到底是藏起来还是退出）', () => {
  it('开着"关闭即最小化"且不是主动退出时才藏起来', () => {
    expect(shouldHideOnClose({ minimizeToTray: true, quitting: false })).toBe(true)
  })

  it('用户从托盘点退出时不许再藏（漏了 quitting 就是"点退出没反应"，再点还是没反应）', () => {
    expect(shouldHideOnClose({ minimizeToTray: true, quitting: true })).toBe(false)
    expect(shouldHideOnClose({ minimizeToTray: false, quitting: false })).toBe(false)
  })
})
