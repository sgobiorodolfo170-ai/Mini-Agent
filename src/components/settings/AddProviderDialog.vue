<script setup>
import { computed, ref } from 'vue'
import UiDialog from '../UiDialog.vue'
import UiIcon from '../UiIcon.vue'
import ProviderBrandMark from './ProviderBrandMark.vue'
import { PROVIDER_PRESETS, PROVIDER_PROTOCOLS, baseUrlHost } from './providerPresets'
import { useSettingsStore } from '../../stores/settings'
import { useUiStore } from '../../stores/ui'

defineProps({ open: { type: Boolean, default: false } })
const emit = defineEmits(['close', 'created'])

const store = useSettingsStore()
const ui = useUiStore()

const form = ref({ name: '', baseUrl: '', protocol: 'chat_completions' })
const submitting = ref(false)
const attempted = ref(false)
const touched = ref({ name: false, url: false })

const normalize = (v) =>
  String(v || '')
    .trim()
    .replace(/\/+$/, '')
    .toLowerCase()
const selectedId = computed(() => {
  const hit = PROVIDER_PRESETS.find((p) => normalize(p.baseUrl) === normalize(form.value.baseUrl))
  return hit ? hit.id : 'custom'
})

const nameError = computed(() => (form.value.name.trim() ? '' : '请填写供应商名称'))
const urlError = computed(() => {
  const v = form.value.baseUrl.trim()
  if (!v) return '请填写服务地址'
  if (!/^https?:\/\/\S+/i.test(v))
    return '地址需以 http(s):// 开头，例如 https://api.example.com/v1'
  return ''
})
const showNameError = computed(() => (touched.value.name || attempted.value) && !!nameError.value)
const showUrlError = computed(() => (touched.value.url || attempted.value) && !!urlError.value)

function applyPreset(preset) {
  form.value = { name: preset.name, baseUrl: preset.baseUrl, protocol: 'chat_completions' }
}

function chooseCustom() {
  if (selectedId.value !== 'custom') {
    form.value = { ...form.value, name: '', baseUrl: '' }
  }
}

async function submitCreate() {
  if (submitting.value) return
  attempted.value = true
  if (nameError.value) {
    ui.toast(nameError.value, 'warn')
    return
  }
  if (urlError.value) {
    ui.toast(urlError.value, 'warn')
    return
  }
  submitting.value = true
  try {
    const id = await store.saveProvider({
      name: form.value.name.trim(),
      baseUrl: form.value.baseUrl.trim(),
      protocol: form.value.protocol,
      models: []
    })
    ui.toast('供应商已创建，可继续添加 Key 并拉取模型', 'success')
    emit('created', id)
  } catch (e) {
    ui.toast('创建失败：' + String((e && e.message) || e), 'error')
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <UiDialog :open="open" title="添加供应商" width="640px" @close="emit('close')">
    <div class="space-y-5">
      <p class="text-xs leading-5 text-ink-muted">
        选择常用服务可一键填入地址；也可以接入任意兼容 OpenAI Chat Completions 或 Responses
        的中转服务。
      </p>

      <div>
        <span class="field-label">快速选择</span>
        <div class="grid grid-cols-3 gap-2">
          <button
            type="button"
            class="flex items-center gap-2 rounded-xl border px-2.5 py-2 text-left transition-colors"
            :class="
              selectedId === 'custom'
                ? 'border-brand bg-brand-soft'
                : 'border-line-subtle hover:border-line-control hover:bg-subtle'
            "
            :aria-pressed="selectedId === 'custom' ? 'true' : 'false'"
            @click="chooseCustom"
          >
            <span
              class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-subtle text-ink-secondary"
            >
              <UiIcon name="plus" :size="14" />
            </span>
            <span class="min-w-0">
              <span class="block truncate text-xs font-medium text-ink-primary">自定义</span>
              <span class="block truncate text-[11px] text-ink-muted">手动填写</span>
            </span>
          </button>

          <button
            v-for="p in PROVIDER_PRESETS"
            :key="p.id"
            type="button"
            class="flex items-center gap-2 rounded-xl border px-2.5 py-2 text-left transition-colors"
            :class="
              selectedId === p.id
                ? 'border-brand bg-brand-soft'
                : 'border-line-subtle hover:border-line-control hover:bg-subtle'
            "
            :aria-pressed="selectedId === p.id ? 'true' : 'false'"
            :title="p.baseUrl"
            @click="applyPreset(p)"
          >
            <ProviderBrandMark
              :name="p.name"
              :base-url="p.baseUrl"
              :tone="p.tone"
              :initial="p.initial"
              size="sm"
            />
            <span class="min-w-0">
              <span class="block truncate text-xs font-medium text-ink-primary">{{ p.name }}</span>
              <span class="block truncate text-[11px] text-ink-muted">{{ p.hint }}</span>
            </span>
          </button>
        </div>
        <p class="mt-1.5 text-[11px] text-ink-muted">
          地址为常用默认值，如服务商调整请以官方文档为准，可随时修改。
        </p>
      </div>

      <div class="grid grid-cols-2 gap-3">
        <label class="block">
          <span class="field-label">名称</span>
          <input
            v-model="form.name"
            data-testid="p-name"
            data-autofocus
            class="field-input"
            placeholder="例如 DeepSeek"
            :aria-invalid="showNameError"
            @blur="touched.name = true"
          />
          <span v-if="showNameError" class="field-error">
            <UiIcon name="warn" :size="12" />
            {{ nameError }}
          </span>
        </label>
        <label class="block">
          <span class="field-label">服务地址</span>
          <input
            v-model="form.baseUrl"
            data-testid="p-url"
            class="field-input"
            placeholder="https://api.example.com/v1"
            :aria-invalid="showUrlError"
            @blur="touched.url = true"
            @keydown.enter="submitCreate"
          />
          <span v-if="showUrlError" class="field-error">
            <UiIcon name="warn" :size="12" />
            {{ urlError }}
          </span>
        </label>
      </div>

      <div v-if="selectedId === 'custom'">
        <span class="field-label">接口协议</span>
        <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label
            v-for="opt in PROVIDER_PROTOCOLS"
            :key="opt.value"
            class="cursor-pointer rounded-lg border px-3 py-2 transition-colors"
            :class="
              form.protocol === opt.value
                ? 'border-brand bg-brand-soft'
                : 'border-line-subtle hover:border-line-control'
            "
          >
            <input
              v-model="form.protocol"
              type="radio"
              class="sr-only"
              :value="opt.value"
              :data-testid="`p-protocol-${opt.value}`"
            />
            <span class="text-xs font-medium text-ink-primary">{{ opt.label }}</span>
            <span class="mt-0.5 block text-[11px] leading-4 text-ink-muted">{{ opt.hint }}</span>
          </label>
        </div>
        <p class="mt-1.5 text-[11px] text-ink-muted">
          Responses 需要服务端支持 OpenAI Responses 接口；不确定时保持 Chat Completions。
        </p>
      </div>

      <div
        class="flex items-start gap-2 rounded-lg bg-subtle px-3 py-2 text-[11px] leading-5 text-ink-muted"
      >
        <UiIcon name="shield" :size="14" class="mt-0.5 shrink-0" />
        <span>
          API Key 在添加时使用 Windows DPAPI 加密存储，仅保存在本机；模型请求从本机直连上述地址。
          <template v-if="form.baseUrl.trim()">
            当前域名：<span class="font-code text-ink-secondary">{{
              baseUrlHost(form.baseUrl)
            }}</span>
          </template>
        </span>
      </div>
    </div>

    <template #footer>
      <button class="btn-secondary" @click="emit('close')">取消</button>
      <button
        class="btn-primary"
        data-testid="p-create"
        :disabled="submitting"
        @click="submitCreate"
      >
        {{ submitting ? '创建中…' : '创建' }}
      </button>
    </template>
  </UiDialog>
</template>
