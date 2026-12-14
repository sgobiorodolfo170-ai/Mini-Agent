<script setup>
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import StatusBadge from '../StatusBadge.vue'
import UiIcon from '../UiIcon.vue'
import ProviderBrandMark from './ProviderBrandMark.vue'
import ToggleSwitch from './ToggleSwitch.vue'
import { PROVIDER_PROTOCOLS, presetForProvider, protocolLabel } from './providerPresets'
import { useSettingsStore } from '../../stores/settings'
import { useUiStore } from '../../stores/ui'

// 供应商详情页：基础信息 / 模型 / API Key / 高级设置集中在同一页，
// 保存边界只有底部「保存供应商」；Key 的增删与探测即时生效。
const props = defineProps({
  provider: { type: Object, required: true }
})
const emit = defineEmits(['close', 'saved'])

const store = useSettingsStore()
const ui = useUiStore()

const draft = ref({
  id: props.provider.id,
  name: props.provider.name || '',
  baseUrl: props.provider.baseUrl || '',
  protocol: props.provider.protocol === 'responses' ? 'responses' : 'chat_completions',
  rotationStrategy: props.provider.rotationStrategy || 'failover',
  probeIntervalMin: Number(props.provider.probeIntervalMin) || 30,
  probeModel: props.provider.probeModel || '',
  enabled: props.provider.enabled !== false,
  models: JSON.parse(
    JSON.stringify(Array.isArray(props.provider.models) ? props.provider.models : [])
  ).map((m) => ({ ...m, reasoning: m.reasoning !== false }))
})
const origin = JSON.stringify(draft.value)
const dirty = computed(() => JSON.stringify(draft.value) !== origin)

const nameError = computed(() => (draft.value.name.trim() ? '' : '请填写供应商名称'))
const urlError = computed(() => {
  const v = draft.value.baseUrl.trim()
  if (!v) return '请填写服务地址'
  if (!/^https?:\/\/\S+/i.test(v))
    return '地址需以 http(s):// 开头，例如 https://api.example.com/v1'
  return ''
})
const baseUrlChanged = computed(
  () => draft.value.baseUrl.trim() !== String(props.provider.baseUrl || '').trim()
)
const attempted = ref(false)
const touchedUrl = ref(false)
const showNameError = computed(() => attempted.value && !!nameError.value)
const showUrlError = computed(() => (attempted.value || touchedUrl.value) && !!urlError.value)

const preset = computed(() => presetForProvider({ baseUrl: draft.value.baseUrl }))
const providerKeys = computed(() => props.provider.keys || [])
const okKeys = computed(() => providerKeys.value.filter((k) => k.status === 'ok').length)
const connection = computed(() => {
  if (!draft.value.enabled) return { label: '已停用', cls: 'bg-subtle text-ink-secondary' }
  if (!providerKeys.value.length) return { label: '待配置 Key', cls: 'bg-warn text-warn-ink' }
  if (okKeys.value > 0) return { label: '已连接', cls: 'bg-ok text-ok-ink' }
  if (providerKeys.value.some((k) => k.status === 'invalid')) {
    return { label: 'Key 异常', cls: 'bg-bad text-bad-ink' }
  }
  return { label: '待验证', cls: 'bg-hint text-hint-ink' }
})

// ---------- API Keys ----------
const keysVisible = ref(true)
const keyTarget = ref(false)
const keyVisible = ref(false)
const keyBusy = ref(false)
const keyForm = ref({ label: '', secret: '' })
// 已保存 Key 的明文只在显式操作后短暂显示，避免长期停留在 DOM 中。
const REVEAL_MS = 20000
const revealedKeys = ref({})
const revealTimers = new Map()

function hideKey(id) {
  const timer = revealTimers.get(id)
  if (timer) clearTimeout(timer)
  revealTimers.delete(id)
  if (!revealedKeys.value[id]) return
  const next = { ...revealedKeys.value }
  delete next[id]
  revealedKeys.value = next
}

async function toggleKeyReveal(k) {
  if (revealedKeys.value[k.id]) {
    hideKey(k.id)
    return
  }
  const ok = await ui.confirm({
    title: '显示 API Key 明文',
    message: `在界面上显示 Key「${k.label || k.id.slice(0, 8)}」的明文？`,
    impact: '明文将在 20 秒后自动隐藏；请避免录屏或截图。',
    confirmText: '显示'
  })
  if (!ok) return
  try {
    const secret = await store.revealKey(k.id)
    revealedKeys.value = { ...revealedKeys.value, [k.id]: secret }
    revealTimers.set(
      k.id,
      setTimeout(() => hideKey(k.id), REVEAL_MS)
    )
  } catch (e) {
    ui.toast('读取 Key 失败：' + String((e && e.message) || e), 'error')
  }
}

onBeforeUnmount(() => {
  for (const timer of revealTimers.values()) clearTimeout(timer)
  revealTimers.clear()
})
// 输入了密钥但还没点「保存」时，离开或保存供应商都不能静默丢弃。
const keyDraft = computed(() => !!keyForm.value.secret.trim())
const hasUnsaved = computed(() => dirty.value || keyDraft.value)

async function persistKey({ silent = false } = {}) {
  if (!keyForm.value.secret.trim()) {
    if (!silent) ui.toast('请填写 Key', 'warn')
    return false
  }
  if (keyBusy.value) return false
  keyBusy.value = true
  try {
    await store.addKey({
      providerId: props.provider.id,
      label: keyForm.value.label.trim(),
      secret: keyForm.value.secret.trim()
    })
    keyForm.value = { label: '', secret: '' }
    keyVisible.value = false
    keyTarget.value = false
    if (!silent) ui.toast('Key 已加密保存', 'success')
    return true
  } catch (e) {
    ui.toast('Key 保存失败：' + String((e && e.message) || e), 'error')
    return false
  } finally {
    keyBusy.value = false
  }
}

function addKey() {
  return persistKey()
}

async function removeKey(k) {
  const ok = await ui.confirm({
    title: '删除 API Key',
    message: `删除 Key「${k.label || k.id.slice(0, 8)}」？`,
    impact: '删除后调度将跳过这把 Key，不影响其他 Key 与模型配置。',
    confirmText: '删除'
  })
  if (!ok) return
  try {
    await store.removeKey(k.id)
    ui.toast('Key 已删除', 'success')
  } catch (e) {
    ui.toast('删除失败：' + String((e && e.message) || e), 'error')
  }
}

async function probeKey(k) {
  try {
    const r = await store.probeKey(k.id)
    ui.toast(
      r && r.ok ? 'Key 可用' : 'Key 不可用，请检查密钥或额度',
      r && r.ok ? 'success' : 'warn'
    )
  } catch (e) {
    ui.toast('探测失败：' + String((e && e.message) || e), 'error')
  }
}

const probing = ref(false)
const probeResult = ref('')
async function probeAll() {
  if (probing.value) return
  // 输入框里还有未保存的 Key 时，先落库再探测，避免测试的是旧 Key。
  if (keyForm.value.secret.trim()) {
    if (!(await persistKey({ silent: true }))) return
    await nextTick()
  }
  if (!providerKeys.value.length) {
    ui.toast('请先添加 API Key', 'warn')
    return
  }
  probing.value = true
  probeResult.value = ''
  try {
    const list = await store.probeAll(props.provider.id)
    const okN = list.filter((x) => x.ok).length
    probeResult.value = `${okN}/${list.length} 把 Key 可用`
    ui.toast(`探测完成：${probeResult.value}`, okN ? 'success' : 'warn')
  } catch (e) {
    ui.toast('探测失败：' + String((e && e.message) || e), 'error')
  } finally {
    probing.value = false
  }
}

// ---------- 模型 ----------
const pulled = ref([])
const pulling = ref(false)
const newModel = ref('')
const modelFilter = ref('')
const paramTarget = ref('')
const advancedOpen = ref(false)

const visibleModels = computed(() => {
  const q = modelFilter.value.trim().toLowerCase()
  if (!q) return draft.value.models
  return draft.value.models.filter((m) => String(m.id).toLowerCase().includes(q))
})
const addedPulled = computed(
  () => pulled.value.filter((m) => draft.value.models.some((x) => x.id === m.id)).length
)
const availablePulled = computed(() => pulled.value.filter((m) => !isAdded(m.id)).length)
const allChecked = computed(
  () =>
    availablePulled.value > 0 && pulled.value.filter((m) => !isAdded(m.id)).every((m) => m.checked)
)

function isAdded(id) {
  return draft.value.models.some((m) => m.id === id)
}

async function pullModels() {
  if (urlError.value) {
    ui.toast(urlError.value, 'warn')
    return
  }
  if (pulling.value) return
  pulling.value = true
  try {
    const list = await store.fetchModels(draft.value.id, draft.value.baseUrl.trim())
    const rows = Array.isArray(list) ? list : []
    pulled.value = rows.map((m) => {
      const id = typeof m === 'string' ? m : m.id
      return {
        id,
        vision: !!(m && m.vision),
        checked: false,
        added: draft.value.models.some((x) => x.id === id)
      }
    })
    if (!pulled.value.length) {
      ui.toast('服务端没有返回模型，可手动输入模型 ID', 'warn')
    }
    // 拉取结果面板本身就是反馈，不再额外弹提示，避免连续操作时通知堆叠。
  } catch (e) {
    ui.toast(String((e && e.message) || e), 'error')
  } finally {
    pulling.value = false
  }
}

function toggleAllPulled() {
  const next = !allChecked.value
  pulled.value.forEach((m) => {
    if (!isAdded(m.id)) m.checked = next
  })
}

function addSelected() {
  const chosen = pulled.value.filter((m) => m.checked && !isAdded(m.id)).map((m) => m.id)
  const manual = newModel.value.trim()
  if (!chosen.length && manual) chosen.push(manual)
  if (!chosen.length) {
    ui.toast('先勾选候选模型，或输入模型 ID', 'warn')
    return
  }
  for (const id of chosen) {
    if (!draft.value.models.some((m) => m.id === id)) {
      draft.value.models.push({ id, vision: false, reasoning: true })
    }
  }
  pulled.value.forEach((m) => (m.checked = false))
  newModel.value = ''
  // 模型行已即时出现，不再额外弹提示，避免连续操作时通知堆叠遮挡内容。
}

function removeModel(m) {
  draft.value.models = draft.value.models.filter((x) => x.id !== m.id)
  if (paramTarget.value === m.id) paramTarget.value = ''
}

function openParamEditor(id) {
  paramTarget.value = paramTarget.value === id ? '' : id
}

// 模型参数的常用档位：选择框优先给出常见配置，已有非标准值会作为「当前值」保留。
const MAX_TOKENS_OPTIONS = [
  { value: '', label: '不设置（服务端默认）' },
  { value: 1024, label: '1K（1,024）' },
  { value: 2048, label: '2K（2,048）' },
  { value: 4096, label: '4K（4,096）' },
  { value: 8192, label: '8K（8,192）' },
  { value: 16384, label: '16K（16,384）' },
  { value: 32768, label: '32K（32,768）' },
  { value: 65536, label: '64K（65,536）' },
  { value: 131072, label: '128K（131,072）' }
]

const CONTEXT_WINDOW_OPTIONS = [
  { value: '', label: '不设置' },
  { value: 8192, label: '8K（8,192）' },
  { value: 16384, label: '16K（16,384）' },
  { value: 32768, label: '32K（32,768）' },
  { value: 65536, label: '64K（65,536）' },
  { value: 131072, label: '128K（131,072）' },
  { value: 200000, label: '200K（200,000）' },
  { value: 262144, label: '256K（262,144）' },
  { value: 1048576, label: '1M（1,048,576）' }
]

function modelParam(m, field) {
  const v = m && m[field]
  return v === undefined || v === null ? '' : v
}

// 当前值不在常用档位时追加一项，保证旧配置可见且保存时不被覆盖。
function paramOptions(base, m, field) {
  const current = modelParam(m, field)
  if (current === '' || base.some((o) => String(o.value) === String(current))) return base
  const n = Number(current)
  const text = Number.isFinite(n) ? n.toLocaleString('zh-CN') : String(current)
  return [...base, { value: current, label: `当前值 ${text}` }]
}

function setModelParam(m, field, value) {
  if (!m) return
  const n = value === '' || value === null ? null : Number(value)
  m[field] = Number.isFinite(n) && n > 0 ? n : null
}

function setModelFlag(m, field, value) {
  if (!m) return
  m[field] = !!value
}

function resetModelParams(m) {
  m.maxTokens = null
  m.contextWindow = null
  m.tools = undefined
  m.reasoning = true
}

function contextText(m) {
  const n = Number(m && m.contextWindow)
  if (!Number.isFinite(n) || n <= 0) return ''
  return n >= 1000 ? `${Math.round(n / 1000)}K 上下文` : `${n} 上下文`
}

// 与 gateway/model-info.contextCharsForModel 同口径：模型只提供窗口能力，
// 实际历史预算由 Agent/项目策略决定。
function windowBudgetText(m) {
  const windowTokens = Number(m && m.contextWindow)
  const ratio = Number(m && m.charsPerToken) > 0 ? Number(m.charsPerToken) : 2
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) {
    return '未设置上下文窗口：预算由 Agent/项目策略或默认 12,000 字符决定'
  }
  const chars = Math.floor(windowTokens * ratio)
  return `窗口最多容纳约 ${chars.toLocaleString('zh-CN')} 字符（≈${windowTokens.toLocaleString('zh-CN')} tokens）；实际预算由 Agent/项目策略决定`
}

const probeOptions = computed(() => {
  const ids = draft.value.models.map((m) => m.id)
  const current = draft.value.probeModel
  return current && !ids.includes(current) ? [current, ...ids] : ids
})

const rotationOptions = [
  { value: 'failover', label: '故障转移', help: '当前 Key 失败时切到下一把，优先保证可用' },
  { value: 'round_robin', label: '轮询调度', help: '请求轮流分配到各把 Key，均衡额度消耗' }
]

// ---------- 保存与离开 ----------
const saving = ref(false)
async function save() {
  attempted.value = true
  if (nameError.value || urlError.value) {
    ui.toast(nameError.value || urlError.value, 'warn')
    return
  }
  if (saving.value) return
  saving.value = true
  try {
    // 若 Key 输入框里还有未保存的密钥，先落库，避免「保存供应商」时丢失。
    if (keyForm.value.secret.trim() && !(await persistKey({ silent: true }))) return
    await store.saveProvider({
      id: props.provider.id,
      name: draft.value.name.trim(),
      baseUrl: draft.value.baseUrl.trim(),
      protocol: draft.value.protocol,
      rotationStrategy: draft.value.rotationStrategy,
      probeIntervalMin: Math.max(1, Number(draft.value.probeIntervalMin) || 30),
      probeModel: draft.value.probeModel.trim() || null,
      enabled: draft.value.enabled,
      // 历史消息预算是运行策略，不是模型固有参数：保存时清除旧数据。
      models: draft.value.models.map((m) => {
        const copy = { ...m }
        delete copy.maxChars
        return copy
      })
    })
    // 保存后回到供应商列表，列表本身即为结果反馈，不再叠加 toast。
    emit('saved')
  } catch (e) {
    ui.toast('保存失败：' + String((e && e.message) || e), 'error')
  } finally {
    saving.value = false
  }
}

async function requestClose() {
  if (hasUnsaved.value) {
    const ok = await ui.confirm({
      title: '放弃未保存的更改',
      message: '当前供应商的修改尚未保存。',
      impact: '离开将丢失这些更改；可先「保存供应商」再返回。',
      confirmText: '放弃更改'
    })
    if (!ok) return
  }
  emit('close')
}
</script>

<template>
  <div class="space-y-4">
    <!-- 面包屑 -->
    <div class="flex min-w-0 items-center gap-1.5 text-xs text-ink-muted">
      <button
        class="inline-flex items-center gap-0.5 rounded px-1 py-0.5 hover:text-ink-primary hover:underline"
        @click="requestClose"
      >
        <UiIcon name="chevronLeft" :size="14" />
        模型服务
      </button>
      <span>/</span>
      <span class="truncate text-ink-secondary">{{ draft.name || '未命名供应商' }}</span>
    </div>

    <!-- 概览：品牌、状态、启停、连接测试 -->
    <div class="card p-4">
      <div class="flex flex-wrap items-start gap-3">
        <ProviderBrandMark
          :name="draft.name"
          :base-url="draft.baseUrl"
          :tone="preset ? preset.tone : ''"
          :initial="preset ? preset.initial : ''"
          size="lg"
        />
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="truncate text-lg font-semibold text-ink-primary">
              {{ draft.name || '未命名供应商' }}
            </h2>
            <span class="badge" :class="connection.cls">{{ connection.label }}</span>
            <span class="badge bg-subtle text-ink-muted">{{ protocolLabel(draft.protocol) }}</span>
          </div>
          <p class="mt-1 truncate font-code text-xs text-ink-muted" :title="draft.baseUrl">
            {{ draft.baseUrl || '尚未填写服务地址' }}
          </p>
          <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
            <span class="inline-flex items-center gap-1">
              <UiIcon name="cluster" :size="13" />
              {{ draft.models.length }} 个模型
            </span>
            <span class="inline-flex items-center gap-1">
              <UiIcon name="key" :size="13" />
              {{ providerKeys.length }} 把 Key
            </span>
            <span class="inline-flex items-center gap-1">
              <UiIcon name="swap" :size="13" />
              {{ draft.rotationStrategy === 'round_robin' ? '轮询调度' : '故障转移' }}
            </span>
          </div>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <ToggleSwitch
            v-model="draft.enabled"
            :label="draft.enabled ? '停用供应商' : '启用供应商'"
          />
          <button
            class="btn-secondary !h-9"
            data-testid="provider-test"
            :disabled="probing || (!providerKeys.length && !keyForm.secret.trim())"
            :title="
              providerKeys.length || keyForm.secret.trim()
                ? '验证全部 Key 的可用性'
                : '请先添加 API Key'
            "
            @click="probeAll"
          >
            <UiIcon name="refresh" :size="14" :class="probing ? 'animate-spin' : ''" />
            {{ probing ? '测试中…' : '测试连接' }}
          </button>
        </div>
      </div>
      <p v-if="baseUrlChanged" class="mt-2 text-[11px] text-warn-ink">
        服务地址已修改但尚未保存：「测试连接」仍使用已保存地址，「拉取模型」会使用新地址。
      </p>
      <p v-if="probeResult" class="mt-2 text-xs text-ink-secondary">
        最近一次测试：{{ probeResult }}
      </p>
    </div>

    <!-- 基础信息 -->
    <section class="card space-y-3 p-4">
      <div>
        <h3 class="text-sm font-semibold text-ink-primary">基础信息</h3>
        <p class="mt-0.5 text-xs text-ink-muted">
          服务地址需指向兼容 OpenAI 的接口根路径（通常以 /v1 结尾）；协议决定请求路径。
        </p>
      </div>
      <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
        <label class="block">
          <span class="field-label">供应商名称</span>
          <input
            v-model="draft.name"
            data-testid="p-name"
            class="field-input"
            placeholder="例如 DeepSeek"
            :aria-invalid="showNameError"
          />
          <span v-if="showNameError" class="field-error">
            <UiIcon name="warn" :size="12" />
            {{ nameError }}
          </span>
        </label>
        <label class="block">
          <span class="field-label">服务地址</span>
          <input
            v-model="draft.baseUrl"
            data-testid="p-url"
            class="field-input font-code text-xs"
            placeholder="https://api.example.com/v1"
            :aria-invalid="showUrlError"
            @blur="touchedUrl = true"
          />
          <span v-if="showUrlError" class="field-error">
            <UiIcon name="warn" :size="12" />
            {{ urlError }}
          </span>
          <span v-else class="field-help"
            >修改后可点「拉取模型」验证地址与 Key（需先添加 Key）。</span
          >
        </label>
      </div>
      <div>
        <span class="field-label">接口协议</span>
        <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label
            v-for="opt in PROVIDER_PROTOCOLS"
            :key="opt.value"
            class="cursor-pointer rounded-lg border px-3 py-2 transition-colors"
            :class="
              draft.protocol === opt.value
                ? 'border-brand bg-brand-soft'
                : 'border-line-subtle hover:border-line-control'
            "
          >
            <input
              v-model="draft.protocol"
              type="radio"
              class="sr-only"
              :value="opt.value"
              :data-testid="`p-protocol-${opt.value}`"
            />
            <span class="text-xs font-medium text-ink-primary">{{ opt.label }}</span>
            <span class="mt-0.5 block text-[11px] leading-4 text-ink-muted">{{ opt.hint }}</span>
          </label>
        </div>
        <span class="field-help">
          切换后保存生效；「测试连接」始终使用已保存的协议。不确定服务端能力时保持 Chat
          Completions。
        </span>
      </div>
    </section>

    <!-- 模型 -->
    <section class="card space-y-3 p-4">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 class="flex items-center gap-2 text-sm font-semibold text-ink-primary">
            模型
            <span class="badge bg-subtle text-ink-muted">{{ draft.models.length }}</span>
          </h3>
          <p class="mt-0.5 text-xs text-ink-muted">
            勾选视觉能力，展开齿轮可配置上下文与工具调用；模型参数随「保存供应商」一并落库。
          </p>
        </div>
        <div class="flex items-center gap-2">
          <input
            v-if="draft.models.length > 6"
            v-model="modelFilter"
            class="field-input !h-8 !w-36 text-xs"
            placeholder="搜索模型"
            aria-label="搜索模型"
          />
          <button
            class="btn-secondary !h-8 text-xs"
            data-testid="model-pull"
            :disabled="pulling"
            @click="pullModels"
          >
            <UiIcon name="refresh" :size="13" :class="pulling ? 'animate-spin' : ''" />
            {{ pulling ? '拉取中…' : '拉取模型' }}
          </button>
        </div>
      </div>

      <div
        v-if="!draft.models.length"
        class="rounded-lg border border-dashed border-line-control px-3 py-4 text-center text-xs text-ink-muted"
      >
        还没有模型。点「拉取模型」从服务端同步，或在下方手动输入模型 ID。
      </div>
      <div v-else class="space-y-1.5">
        <div
          v-for="m in visibleModels"
          :key="m.id"
          data-testid="model-chip"
          class="overflow-hidden rounded-lg border border-line-subtle"
        >
          <div class="flex items-center gap-2 px-2.5 py-2">
            <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-brand" />
            <span class="min-w-0 flex-1 truncate font-code text-xs text-ink-primary" :title="m.id">
              {{ m.id }}
            </span>
            <span v-if="m.reasoning" class="badge bg-hint text-hint-ink">推理</span>
            <span
              v-if="m.tools === false"
              class="badge bg-warn text-warn-ink"
              title="已关闭工具调用"
            >
              无工具
            </span>
            <span
              v-if="contextText(m)"
              class="badge hidden bg-subtle text-ink-muted sm:inline-flex"
            >
              {{ contextText(m) }}
            </span>
            <label
              class="inline-flex cursor-pointer select-none items-center gap-1 text-[11px] text-ink-secondary"
            >
              <input v-model="m.vision" type="checkbox" class="accent-brand" title="支持视觉" />
              视觉
            </label>
            <button
              class="icon-btn-sm !h-7 !w-7"
              :aria-label="'配置模型参数 ' + m.id"
              :aria-expanded="paramTarget === m.id ? 'true' : 'false'"
              :title="'模型参数：' + m.id"
              @click="openParamEditor(m.id)"
            >
              <UiIcon name="settings" :size="13" />
            </button>
            <button
              class="icon-btn-sm !h-7 !w-7 hover:text-red-600"
              :aria-label="'移除模型 ' + m.id"
              @click="removeModel(m)"
            >
              <UiIcon name="close" :size="13" />
            </button>
          </div>

          <div
            v-if="paramTarget === m.id"
            class="space-y-3 border-t border-line-subtle bg-subtle p-3"
            data-testid="model-params"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="truncate text-xs font-medium text-ink-secondary"
                >模型参数 · {{ m.id }}</span
              >
              <button
                class="text-[11px] text-ink-muted hover:text-ink-primary"
                @click="resetModelParams(m)"
              >
                恢复默认
              </button>
            </div>
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label>
                <span class="field-label !text-xs">最大输出长度（tokens）</span>
                <select
                  :value="modelParam(m, 'maxTokens')"
                  data-testid="model-max-tokens"
                  class="field-input !h-8 text-xs"
                  @change="setModelParam(m, 'maxTokens', $event.target.value)"
                >
                  <option
                    v-for="opt in paramOptions(MAX_TOKENS_OPTIONS, m, 'maxTokens')"
                    :key="String(opt.value)"
                    :value="opt.value"
                  >
                    {{ opt.label }}
                  </option>
                </select>
                <span class="field-help !mt-0.5">max_tokens</span>
              </label>
              <label>
                <span class="field-label !text-xs">上下文窗口（tokens）</span>
                <select
                  :value="modelParam(m, 'contextWindow')"
                  data-testid="model-context-window"
                  class="field-input !h-8 text-xs"
                  @change="setModelParam(m, 'contextWindow', $event.target.value)"
                >
                  <option
                    v-for="opt in paramOptions(CONTEXT_WINDOW_OPTIONS, m, 'contextWindow')"
                    :key="String(opt.value)"
                    :value="opt.value"
                  >
                    {{ opt.label }}
                  </option>
                </select>
                <span class="field-help !mt-0.5">模型总窗口（tokens），能力上限</span>
              </label>
            </div>
            <p class="text-[11px] leading-relaxed text-ink-muted">
              模型只声明能力（上下文窗口）；历史消息预算由 Agent 按任务与项目制定策略，Context
              Manager 执行（70% 预压缩、90% 硬裁剪）。同一模型在不同 Agent 中可使用不同预算。
            </p>
            <p class="text-[11px] text-ink-muted" data-testid="model-window-budget">
              {{ windowBudgetText(m) }}
            </p>
            <div class="flex flex-wrap items-center gap-4 text-xs text-ink-secondary">
              <label class="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  class="accent-brand"
                  :checked="m.tools !== false"
                  data-testid="model-tools"
                  @change="setModelFlag(m, 'tools', $event.target.checked)"
                />
                支持工具调用
              </label>
              <label class="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  class="accent-brand"
                  :checked="m.reasoning !== false"
                  data-testid="model-reasoning"
                  @change="setModelFlag(m, 'reasoning', $event.target.checked)"
                />
                推理模型
              </label>
              <span class="ml-auto text-[11px] text-ink-muted">留空表示使用服务端或全局默认</span>
            </div>
          </div>
        </div>
      </div>

      <div class="flex gap-2">
        <input
          v-model="newModel"
          data-testid="model-input"
          class="field-input flex-1 font-code text-xs"
          placeholder="手动输入模型 ID，例如 gpt-4.1"
          @keydown.enter="addSelected"
        />
        <button class="btn-secondary shrink-0" data-testid="model-add" @click="addSelected">
          添加
        </button>
      </div>

      <div v-if="pulled.length" class="overflow-hidden rounded-lg border border-line-subtle">
        <div class="flex items-center gap-2 bg-subtle px-2.5 py-1.5 text-xs text-ink-secondary">
          <span class="flex-1">
            拉取结果 · 可添加 {{ availablePulled }} 个<template v-if="addedPulled">
              （已添加 {{ addedPulled }} 个）</template
            >
          </span>
          <button v-if="availablePulled" class="text-link hover:underline" @click="toggleAllPulled">
            {{ allChecked ? '取消全选' : '全选' }}
          </button>
          <button class="text-ink-muted hover:text-ink-primary" @click="pulled = []">清空</button>
        </div>
        <div class="max-h-48 divide-y divide-line-subtle overflow-y-auto">
          <label
            v-for="m in pulled"
            :key="m.id"
            data-testid="pulled-item"
            class="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-xs hover:bg-subtle"
            :class="isAdded(m.id) ? 'cursor-default opacity-50' : ''"
          >
            <input v-model="m.checked" type="checkbox" :disabled="isAdded(m.id)" />
            <span class="min-w-0 flex-1 truncate font-code" :title="m.id">{{ m.id }}</span>
            <span v-if="isAdded(m.id)" class="badge bg-subtle text-ink-muted">已添加</span>
            <span v-else-if="m.vision" class="badge bg-hint text-hint-ink">视觉</span>
          </label>
        </div>
      </div>
    </section>

    <!-- API Keys -->
    <section class="card space-y-3 p-4">
      <div class="flex flex-wrap items-center gap-2">
        <div class="min-w-0 flex-1">
          <h3 class="flex items-center gap-2 text-sm font-semibold text-ink-primary">
            API Keys
            <span class="badge bg-subtle text-ink-muted">{{ providerKeys.length }}</span>
          </h3>
          <p class="mt-0.5 text-xs text-ink-muted">
            DPAPI 加密存储；调度时自动故障转移或轮询，已保存的 Key 默认不回显明文。
          </p>
        </div>
        <button
          class="btn-compact btn-secondary"
          data-testid="k-toggle-visible"
          :title="keysVisible ? '隐藏 Key 列表' : '显示 Key 列表'"
          :aria-label="keysVisible ? '隐藏 Key 列表' : '显示 Key 列表'"
          :aria-pressed="keysVisible ? 'true' : 'false'"
          @click="keysVisible = !keysVisible"
        >
          <UiIcon :name="keysVisible ? 'eye' : 'eyeOff'" :size="14" />
        </button>
        <button
          class="btn-compact btn-secondary"
          data-testid="k-probe-all"
          :disabled="probing || (!providerKeys.length && !keyForm.secret.trim())"
          @click="probeAll"
        >
          <UiIcon name="refresh" :size="14" :class="probing ? 'animate-spin' : ''" />
          一键探测
        </button>
        <button
          class="btn-compact btn-secondary"
          data-testid="k-add-toggle"
          @click="keyTarget = !keyTarget"
        >
          {{ keyTarget ? '收起' : '添加 Key' }}
        </button>
      </div>

      <div v-if="keyTarget" class="rounded-lg border border-line-subtle bg-subtle p-2.5">
        <div class="flex flex-wrap items-start gap-2">
          <input
            v-model="keyForm.label"
            data-testid="k-label"
            class="field-input !h-9 !w-36"
            placeholder="备注（可选）"
            aria-label="Key 备注"
          />
          <div class="relative min-w-[180px] flex-1">
            <input
              v-model="keyForm.secret"
              data-testid="k-secret"
              class="field-input !h-9 pr-9 font-code text-xs"
              placeholder="sk-..."
              :type="keyVisible ? 'text' : 'password'"
              aria-label="Key 密钥"
              @keydown.enter="addKey"
            />
            <button
              class="absolute right-1 top-1 inline-flex h-7 w-7 items-center justify-center rounded text-ink-muted hover:text-ink-primary"
              :aria-label="keyVisible ? '隐藏密钥' : '显示密钥'"
              @click="keyVisible = !keyVisible"
            >
              <UiIcon :name="keyVisible ? 'eyeOff' : 'eye'" :size="13" />
            </button>
          </div>
          <button
            class="btn-primary !h-9 shrink-0"
            data-testid="k-save"
            :disabled="keyBusy"
            @click="addKey"
          >
            {{ keyBusy ? '保存中…' : '保存' }}
          </button>
        </div>
        <p class="mt-1.5 text-[11px] text-ink-muted">
          Key 只在保存时写入本机，可在保存后用「一键探测」验证是否可用。
        </p>
      </div>

      <div
        v-if="!providerKeys.length"
        class="rounded-lg border border-dashed border-line-control px-3 py-4 text-center text-xs text-ink-muted"
      >
        还没有 Key。添加后才能拉取模型、发起对话。
      </div>
      <template v-else-if="keysVisible">
        <div
          v-for="(k, i) in providerKeys"
          :key="k.id"
          data-testid="key-row"
          class="flex flex-wrap items-center gap-2 rounded-lg border border-line-subtle px-2.5 py-2"
        >
          <StatusBadge :status="k.status" data-testid="key-status" />
          <span class="min-w-0 flex-1 truncate text-xs text-ink-primary">
            {{ k.label || `Key ${i + 1}` }}
          </span>
          <span
            v-if="revealedKeys[k.id]"
            data-testid="key-plaintext"
            class="w-full break-all rounded bg-subtle px-1.5 py-1 font-code text-[11px] text-ink-secondary"
          >
            {{ revealedKeys[k.id] }}
          </span>
          <span
            v-if="k.lastError"
            class="max-w-[240px] truncate text-[11px] text-ink-muted"
            :title="k.lastError"
          >
            {{ k.lastError }}
          </span>
          <button
            class="icon-btn-sm !h-7 !w-7"
            data-testid="k-reveal"
            :aria-label="revealedKeys[k.id] ? '隐藏明文' : '查看明文'"
            :title="revealedKeys[k.id] ? '隐藏明文' : '查看明文'"
            @click="toggleKeyReveal(k)"
          >
            <UiIcon :name="revealedKeys[k.id] ? 'eyeOff' : 'eye'" :size="13" />
          </button>
          <button class="text-xs text-link hover:underline" @click="probeKey(k)">探测</button>
          <button class="text-xs text-red-600 hover:underline" @click="removeKey(k)">删除</button>
        </div>
      </template>
      <div v-else class="px-1 py-1.5 text-xs text-ink-muted">
        API Keys 已隐藏（{{ providerKeys.length }} 把）
      </div>
    </section>

    <!-- 高级设置 -->
    <details class="card p-4" @toggle="advancedOpen = $event.target.open">
      <summary class="flex cursor-pointer select-none items-center gap-2">
        <div class="min-w-0 flex-1">
          <h3 class="text-sm font-semibold text-ink-primary">高级设置</h3>
          <p class="mt-0.5 text-xs text-ink-muted">
            Key 调度策略与后台探测频率，默认值适用于大多数场景。
          </p>
        </div>
        <UiIcon
          name="chevronDown"
          :size="16"
          class="text-ink-muted transition-transform"
          :class="advancedOpen ? 'rotate-180' : ''"
        />
      </summary>
      <div class="mt-3 space-y-3">
        <div>
          <span class="field-label">调度策略</span>
          <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label
              v-for="opt in rotationOptions"
              :key="opt.value"
              class="cursor-pointer rounded-lg border px-3 py-2 transition-colors"
              :class="
                draft.rotationStrategy === opt.value
                  ? 'border-brand bg-brand-soft'
                  : 'border-line-subtle hover:border-line-control'
              "
            >
              <input
                v-model="draft.rotationStrategy"
                type="radio"
                class="sr-only"
                :value="opt.value"
              />
              <span class="text-xs font-medium text-ink-primary">{{ opt.label }}</span>
              <span class="mt-0.5 block text-[11px] leading-4 text-ink-muted">{{ opt.help }}</span>
            </label>
          </div>
        </div>
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label>
            <span class="field-label">探测间隔</span>
            <div class="relative">
              <input
                v-model.number="draft.probeIntervalMin"
                type="number"
                min="1"
                max="1440"
                class="field-input pr-14"
              />
              <span
                class="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-ink-muted"
              >
                分钟
              </span>
            </div>
            <span class="field-help">后台定期验证 Key 可用性，避免请求时才发现失效。</span>
          </label>
          <label>
            <span class="field-label">探测用模型</span>
            <select v-model="draft.probeModel" class="field-input">
              <option value="">默认用第一个模型</option>
              <option v-for="id in probeOptions" :key="id" :value="id">{{ id }}</option>
            </select>
            <span class="field-help">建议选择额度消耗低的模型。</span>
          </label>
        </div>
      </div>
    </details>

    <!-- 保存栏 -->
    <div
      class="sticky bottom-0 z-10 -mx-6 -mb-5 flex flex-wrap items-center gap-3 border-t border-line-subtle bg-surface px-6 py-3"
    >
      <span class="flex items-center gap-1.5 text-xs text-ink-muted">
        <span class="h-1.5 w-1.5 rounded-full" :class="dirty ? 'bg-amber-500' : 'bg-emerald-500'" />
        {{ hasUnsaved ? '有未保存的更改' : '所有更改已保存' }}
      </span>
      <div class="ml-auto flex items-center gap-2">
        <button class="btn-secondary" data-testid="p-cancel" @click="requestClose">取消</button>
        <button class="btn-primary !h-9" data-testid="p-save" :disabled="saving" @click="save">
          {{ saving ? '保存中…' : '保存供应商' }}
        </button>
      </div>
    </div>
  </div>
</template>
