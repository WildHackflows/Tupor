import { describe, it, expect } from 'vitest'
import { P1_PLAN_MARKER } from '../src/index.js'

describe('脚手架', () => {
  it('core 包可被解析并导出常量', () => {
    expect(P1_PLAN_MARKER).toBe('tupor-p1')
  })
})
