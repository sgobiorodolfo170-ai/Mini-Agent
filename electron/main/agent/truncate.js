// 工具输出截断：默认保留头尾，避免命令/测试的尾部错误信息被一刀切掉。
// 字符近似而非 token 精确；真正 token 预算由 context.js 的 maxChars 控制。

const DEFAULT_TOOL_OUTPUT_CHARS = 20000

function normalizeLimit(maxChars) {
  const parsed = Number(maxChars)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : DEFAULT_TOOL_OUTPUT_CHARS
}

function truncateText(text, { maxChars = DEFAULT_TOOL_OUTPUT_CHARS, headRatio = 0.7 } = {}) {
  const raw = String(text == null ? '' : text)
  const limit = normalizeLimit(maxChars)
  if (raw.length <= limit) return raw
  const ratio = Number.isFinite(Number(headRatio))
    ? Math.min(0.9, Math.max(0.1, Number(headRatio)))
    : 0.7
  const headLength = Math.max(1, Math.floor(limit * ratio))
  const tailLength = Math.max(0, limit - headLength)
  const omitted = raw.length - headLength - tailLength
  const marker = `\n…（中间省略 ${omitted} 字符；可用 read_file offset/limit 或缩小检索范围获取）\n`
  return raw.slice(0, headLength) + marker + (tailLength ? raw.slice(raw.length - tailLength) : '')
}

module.exports = { DEFAULT_TOOL_OUTPUT_CHARS, truncateText }
