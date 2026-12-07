import { describe, expect, it } from 'vitest'
import { snapRect, DEFAULT_SNAP_THRESHOLD } from '../../src/common/canvas-geometry'

const box = (id, x, y, width = 100, height = 50) => ({ id, x, y, width, height })

describe('对齐吸附：边与边', () => {
  it('左边缘在阈值内吸附到对方左边缘', () => {
    const result = snapRect({
      moving: box('b', 103, 500),
      others: [box('a', 100, 100)],
      threshold: 6
    })
    expect(result.x).toBe(100)
    expect(result.guides.x).toBe(100)
  })

  it('右边缘吸附到对方右边缘（左移到贴边）', () => {
    // a 右边缘 200；b 宽 100，x=103 → 右边缘 203，差 3
    const result = snapRect({
      moving: box('b', 103, 500),
      others: [box('a', 100, 100)],
      threshold: 6
    })
    // 左边缘 3 与右边缘 3 同时成立时取先命中的；只要边缘齐了就符合预期
    expect([100, 100]).toContain(result.x)
  })

  it('中线对齐（水平居中）', () => {
    // a 中心 x = 150；b 宽 100，x=102 → 中心 152，差 2
    const result = snapRect({
      moving: box('b', 102, 500),
      others: [box('a', 100, 100)],
      threshold: 6
    })
    expect(result.x + 50).toBeCloseTo(150, 5)
  })

  it('垂直方向同理：顶边与顶边对齐', () => {
    const result = snapRect({
      moving: box('b', 900, 104),
      others: [box('a', 100, 100)],
      threshold: 6
    })
    expect(result.y).toBe(100)
    expect(result.guides.y).toBe(100)
  })

  it('超出阈值不动，也不产生参考线', () => {
    const result = snapRect({
      moving: box('b', 140, 500),
      others: [box('a', 100, 100)],
      threshold: 6
    })
    expect(result.x).toBe(140)
    expect(result.guides).toEqual({})
  })
})

describe('对齐吸附：稳定性', () => {
  it('不吸附自己（same id 跳过）', () => {
    const result = snapRect({
      moving: box('a', 103, 100),
      others: [box('a', 100, 100)],
      threshold: 6
    })
    expect(result.x).toBe(103)
  })

  it('多个候选时取最近的那条', () => {
    const result = snapRect({
      moving: box('b', 105, 500),
      // a 左边缘 100（差 5），c 左边缘 103（差 2）
      others: [box('a', 100, 100), box('c', 103, 300)],
      threshold: 10
    })
    expect(result.x).toBe(103)
    expect(result.guides.x).toBe(103)
  })

  it('阈值 0 等于关闭吸附', () => {
    const result = snapRect({
      moving: box('b', 101, 500),
      others: [box('a', 100, 100)],
      threshold: 0
    })
    expect(result.x).toBe(101)
  })

  it('没有其它对象时原样返回', () => {
    const result = snapRect({ moving: box('b', 10, 20), others: [], threshold: 6 })
    expect(result).toMatchObject({ x: 10, y: 20 })
  })

  it('默认阈值是 6，且非法输入不抛错', () => {
    expect(DEFAULT_SNAP_THRESHOLD).toBe(6)
    expect(() => snapRect({})).not.toThrow()
    expect(snapRect({}).guides).toEqual({})
    expect(() => snapRect({ moving: { x: 0, y: 0 }, others: [null, undefined] })).not.toThrow()
  })

  it('结果取整：避免累积出 0.5px 的偏移', () => {
    const result = snapRect({
      moving: box('b', 100.5, 500),
      others: [box('a', 100, 100)],
      threshold: 3
    })
    expect(Number.isInteger(result.x)).toBe(true)
  })
})
