// 工具输出截断：默认保留头尾，避免命令/测试的尾部错误信息被一刀切掉。
// 字符近似而非 token 精确；真正 token 预算由 context.js 的 maxChars 控制。

const DEFAULT_TOOL_OUTPUT_CHARS = 20000

function normalizeLimit(maxChars) {
  const parsed = Number(maxChars)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : DEFAULT_TOOL_OUTPUT_CHARS
}

function markerFor(omitted) {
  return `\n…（中间省略 ${omitted} 字符；可用 read_file offset/limit 或缩小检索范围获取）\n`
}

function truncateText(text, { maxChars = DEFAULT_TOOL_OUTPUT_CHARS, headRatio = 0.7 } = {}) {
  const raw = String(text == null ? '' : text)
  const limit = normalizeLimit(maxChars)
  if (raw.length <= limit) return raw
  const ratio = Number.isFinite(Number(headRatio))
    ? Math.min(0.9, Math.max(0.1, Number(headRatio)))
    : 0.7
  // 标记本身也占字符：先按上限减去标记长度，再分配头尾，保证输出不超过 maxChars。
  // 预算小到放不下标记时，优先保留头尾（宁可略微超出，也不丢上下文）。
  const markerLength = markerFor(raw.length).length
  if (limit <= markerLength + 2) {
    const headLength = Math.max(1, Math.floor(limit * ratio))
    const tailLength = Math.max(0, limit - headLength)
    const omitted = raw.length - headLength - tailLength
    return (
      raw.slice(0, headLength) + markerFor(omitted) + (tailLength ? raw.slice(-tailLength) : '')
    )
  }
  const budget = limit - markerLength
  const headLength = Math.max(1, Math.floor(budget * ratio))
  const tailLength = Math.max(0, budget - headLength)
  const omitted = raw.length - headLength - tailLength
  return raw.slice(0, headLength) + markerFor(omitted) + (tailLength ? raw.slice(-tailLength) : '')
}

module.exports = { DEFAULT_TOOL_OUTPUT_CHARS, truncateText }
