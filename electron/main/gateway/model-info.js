// 模型能力元数据：统一读取 providers.models[] 的可选字段。
// 旧数据没有这些字段时保持原有行为：maxChars 缺省 12000、无 contextWindow、视为支持工具。

const DEFAULT_CONTEXT_CHARS = 12000
const MIN_CONTEXT_CHARS = 2000
// 字符→token 的保守近似：中文约 1–2 字符/token，按 2 字符/token 估算，
// 宁可少发一些上下文，也不把请求推到模型上限。
const CHARS_PER_TOKEN = 2

function positiveNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : null
}

function normalizeModelInfo(model) {
  const source = model && typeof model === 'object' ? model : {}
  return {
    id: String(source.id || ''),
    label: source.label ? String(source.label) : '',
    hint: source.hint ? String(source.hint) : '',
    maxTokens: positiveNumber(source.maxTokens),
    contextWindow: positiveNumber(source.contextWindow),
    // 可选的字符/token 比例：默认保守 2；接入方可用 usage 校准后按模型覆盖。
    charsPerToken: positiveNumber(source.charsPerToken) || CHARS_PER_TOKEN,
    vision: source.vision === true,
    tools: source.tools !== false,
    reasoning: source.reasoning === true
  }
}

// 历史消息预算不是模型固有参数：只接受调用方（Agent/项目/运行）传入的策略值。
// 模型只提供能力（上下文窗口），策略与执行分别由 Agent 和 Context Manager 负责。
function contextCharsForModel(model, explicitMaxChars = null) {
  const info = normalizeModelInfo(model)
  const maxChars = positiveNumber(explicitMaxChars)
  const windowChars = info.contextWindow
    ? Math.floor(info.contextWindow * info.charsPerToken)
    : null
  if (maxChars && windowChars) return Math.max(MIN_CONTEXT_CHARS, Math.min(maxChars, windowChars))
  if (maxChars) return Math.max(MIN_CONTEXT_CHARS, maxChars)
  if (windowChars) return Math.max(MIN_CONTEXT_CHARS, windowChars)
  return DEFAULT_CONTEXT_CHARS
}

function supportsVision(model) {
  return normalizeModelInfo(model).vision
}

function supportsTools(model) {
  return normalizeModelInfo(model).tools
}

module.exports = {
  DEFAULT_CONTEXT_CHARS,
  MIN_CONTEXT_CHARS,
  CHARS_PER_TOKEN,
  normalizeModelInfo,
  contextCharsForModel,
  supportsVision,
  supportsTools
}
