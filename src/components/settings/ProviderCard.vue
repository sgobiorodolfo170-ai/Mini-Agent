<script setup>
import { computed, ref } from 'vue'
import ProviderBrandMark from './ProviderBrandMark.vue'
import ToggleSwitch from './ToggleSwitch.vue'
import UiIcon from '../UiIcon.vue'
import { presetForProvider } from './providerPresets'

const props = defineProps({
  provider: { type: Object, required: true }
})
const emit = defineEmits(['edit', 'remove', 'toggle'])

const preset = computed(() => presetForProvider(props.provider))
const keys = computed(() => props.provider.keys || [])
const models = computed(() => props.provider.models || [])
const okKeys = computed(() => keys.value.filter((k) => k.status === 'ok').length)

const connection = computed(() => {
  if (props.provider.enabled === false) {
    return { label: '已停用', cls: 'bg-subtle text-ink-secondary' }
  }
  if (!keys.value.length) return { label: '待配置 Key', cls: 'bg-warn text-warn-ink' }
  if (okKeys.value > 0) return { label: '已连接', cls: 'bg-ok text-ok-ink' }
  if (keys.value.some((k) => k.status === 'invalid')) {
    return { label: 'Key 异常', cls: 'bg-bad text-bad-ink' }
  }
  return { label: '待验证', cls: 'bg-hint text-hint-ink' }
})

const strategyText = computed(() =>
  props.provider.rotationStrategy === 'round_robin' ? '轮询调度' : '故障转移'
)

const copied = ref(false)
let copyTimer = null
async function copyBaseUrl() {
  const text = String(props.provider.baseUrl || '')
  if (!text) return
  try {
    if (window.api && window.api.sys && window.api.sys.clipboardWrite) {
      await window.api.sys.clipboardWrite(text)
    } else {
      await navigator.clipboard.writeText(text)
    }
    copied.value = true
    clearTimeout(copyTimer)
    copyTimer = setTimeout(() => (copied.value = false), 1600)
  } catch {
    /* 剪贴板不可用时保持静默，地址仍可直接选中复制 */
  }
}
</script>

<template>
  <article
    data-testid="provider-card"
    class="card group px-4 py-3.5 transition-colors hover:border-brand"
  >
    <div class="flex items-start gap-3">
      <ProviderBrandMark
        :name="provider.name"
        :base-url="provider.baseUrl"
        :tone="preset ? preset.tone : ''"
        :initial="preset ? preset.initial : ''"
      />

      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span class="truncate text-sm font-semibold text-ink-primary" data-testid="provider-name">
            {{ provider.name }}
          </span>
          <span class="badge" :class="connection.cls">{{ connection.label }}</span>
          <span class="badge bg-subtle text-ink-muted">OpenAI 兼容</span>
        </div>

        <div class="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-ink-muted">
          <span class="truncate font-code" :title="provider.baseUrl">{{ provider.baseUrl }}</span>
          <button
            class="icon-btn-sm !h-5 !w-5 shrink-0"
            :title="copied ? '已复制' : '复制服务地址'"
            :aria-label="copied ? '已复制服务地址' : '复制服务地址'"
            @click="copyBaseUrl"
          >
            <UiIcon :name="copied ? 'check' : 'copy'" :size="12" />
          </button>
        </div>

        <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
          <span class="inline-flex items-center gap-1">
            <UiIcon name="cluster" :size="13" />
            {{ models.length }} 个模型
          </span>
          <span class="inline-flex items-center gap-1">
            <UiIcon name="key" :size="13" />
            {{ keys.length ? `${keys.length} 把 Key` : '未配置 Key' }}
          </span>
          <span v-if="keys.length" class="inline-flex items-center gap-1">
            <span
              class="h-1.5 w-1.5 rounded-full"
              :class="okKeys ? 'bg-emerald-500' : 'bg-amber-500'"
            />
            {{ okKeys }}/{{ keys.length }} 可用
          </span>
          <span class="inline-flex items-center gap-1">
            <UiIcon name="swap" :size="13" />
            {{ strategyText }}
          </span>
        </div>
      </div>

      <div class="flex shrink-0 items-center gap-2 pt-0.5">
        <ToggleSwitch
          :model-value="provider.enabled !== false"
          :label="`${provider.enabled !== false ? '停用' : '启用'}供应商 ${provider.name}`"
          @update:model-value="emit('toggle', provider)"
        />
        <button class="btn-compact btn-secondary" @click="emit('edit', provider)">编辑</button>
        <button
          class="icon-btn-sm text-ink-muted hover:text-red-600"
          :aria-label="`删除供应商 ${provider.name}`"
          title="删除供应商"
          @click="emit('remove', provider)"
        >
          <UiIcon name="trash" :size="15" />
        </button>
      </div>
    </div>
  </article>
</template>
