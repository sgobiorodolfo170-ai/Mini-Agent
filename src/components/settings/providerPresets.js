// 常用 OpenAI 兼容服务预设：只负责填入名称与服务地址，模型仍以「拉取模型」结果为准，
// 避免把可能变化的模型 ID 固化在客户端。
export const PROVIDER_PRESETS = [
  {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    hint: 'GPT 系列官方接口',
    initial: 'O',
    tone: 'emerald'
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    hint: '深度求索开放平台',
    initial: 'D',
    tone: 'blue'
  },
  {
    id: 'qwen',
    name: '通义千问',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    hint: '阿里云百炼兼容模式',
    initial: 'Q',
    tone: 'violet'
  },
  {
    id: 'kimi',
    name: 'Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    hint: '月之暗面开放平台',
    initial: 'K',
    tone: 'cyan'
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    hint: 'GLM 系列模型',
    initial: 'Z',
    tone: 'indigo'
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
    hint: '聚合开源模型',
    initial: 'S',
    tone: 'orange'
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    hint: '聚合多家模型',
    initial: 'R',
    tone: 'rose'
  },
  {
    id: 'ollama',
    name: 'Ollama',
    baseUrl: 'http://localhost:11434/v1',
    hint: '本机服务，Key 可任意填写',
    initial: 'O',
    tone: 'slate'
  }
]

// 供应商接口协议：自定义供应商可选 Chat Completions 或 OpenAI Responses。
export const PROVIDER_PROTOCOLS = [
  {
    value: 'chat_completions',
    label: 'Chat Completions',
    hint: '通用兼容模式，请求 /chat/completions'
  },
  {
    value: 'responses',
    label: 'Responses',
    hint: 'OpenAI Responses 协议，请求 /responses'
  }
]

export function protocolLabel(protocol) {
  return protocol === 'responses' ? 'Responses 协议' : 'Chat Completions'
}

export function baseUrlHost(url) {
  const text = String(url || '').trim()
  if (!text) return ''
  try {
    return new URL(text).host
  } catch {
    return text.replace(/^https?:\/\//i, '').split('/')[0]
  }
}

function normalizeBase(url) {
  return String(url || '')
    .trim()
    .replace(/\/+$/, '')
    .toLowerCase()
}

// 用服务地址识别预设：用户改过名称或地址后仍能命中品牌色。
export function presetForProvider(provider) {
  const base = normalizeBase(provider && provider.baseUrl)
  if (!base) return null
  const list = [...PROVIDER_PRESETS].sort((a, b) => b.baseUrl.length - a.baseUrl.length)
  return (
    list.find((p) => {
      const presetBase = normalizeBase(p.baseUrl)
      return base === presetBase || base.startsWith(presetBase + '/')
    }) || null
  )
}
