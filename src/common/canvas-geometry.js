// 画布几何：对齐吸附等纯计算。
//
// 放在 src/common 是因为渲染层拖拽时要**同步**算出吸附位置——走一次 IPC 会掉帧。
// 无 Vue、无 DOM、无 Node API；ESM，供渲染层与 vitest 直接引用。

export const DEFAULT_SNAP_THRESHOLD = 6

/**
 * 计算拖拽时的吸附结果。
 *
 * 只吸附"边与边、中线与中线"：左/右/上/下/中心这五条参考线。与网格吸附不同，
 * 这里对齐的是**别的对象**，是排版时真正想要的"贴着走"。
 *
 * 阈值以画布单位计，调用方应传 `屏幕像素 / zoom`，这样缩小视图时"看起来近"也算近。
 *
 * @param {object} options
 * @param {{id?:string,x:number,y:number,width:number,height:number}} options.moving 被拖对象（未吸附位置）
 * @param {Array<{id:string,x:number,y:number,width:number,height:number}>} options.others 同页其它对象
 * @param {number} [options.threshold] 吸附阈值（画布单位）
 * @returns {{x:number, y:number, guides:{x?:number, y?:number}}} 吸附后的位置与参考线
 */
export function snapRect({ moving, others, threshold = DEFAULT_SNAP_THRESHOLD } = {}) {
  const box = moving || {}
  const width = Math.max(1, Number(box.width) || 0)
  const height = Math.max(1, Number(box.height) || 0)
  const x = Number(box.x) || 0
  const y = Number(box.y) || 0
  const limit = Math.max(0, Number(threshold) || 0)

  // 被拖对象的三条竖线（左/中/右）与三条横线（上/中/下）
  const movingX = [x, x + width / 2, x + width]
  const movingY = [y, y + height / 2, y + height]

  let bestX = null
  let bestY = null
  for (const other of others || []) {
    if (!other || other.id === box.id) continue
    const ow = Math.max(1, Number(other.width) || 0)
    const oh = Math.max(1, Number(other.height) || 0)
    const ox = Number(other.x) || 0
    const oy = Number(other.y) || 0
    const targetX = [ox, ox + ow / 2, ox + ow]
    const targetY = [oy, oy + oh / 2, oy + oh]

    for (const line of targetX) {
      for (let i = 0; i < movingX.length; i += 1) {
        const delta = line - movingX[i]
        if (Math.abs(delta) > limit) continue
        if (!bestX || Math.abs(delta) < Math.abs(bestX.delta)) bestX = { delta, line }
      }
    }
    for (const line of targetY) {
      for (let i = 0; i < movingY.length; i += 1) {
        const delta = line - movingY[i]
        if (Math.abs(delta) > limit) continue
        if (!bestY || Math.abs(delta) < Math.abs(bestY.delta)) bestY = { delta, line }
      }
    }
  }

  const guides = {}
  let nextX = x
  let nextY = y
  if (bestX) {
    nextX = Math.round(x + bestX.delta)
    guides.x = Math.round(bestX.line)
  }
  if (bestY) {
    nextY = Math.round(y + bestY.delta)
    guides.y = Math.round(bestY.line)
  }
  return { x: nextX, y: nextY, guides }
}
