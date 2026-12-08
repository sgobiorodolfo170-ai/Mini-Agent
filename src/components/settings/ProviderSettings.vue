<script setup>
import { computed, ref } from 'vue'
import AddProviderDialog from './AddProviderDialog.vue'
import ProviderCard from './ProviderCard.vue'
import ProviderEditor from './ProviderEditor.vue'
import SettingsSectionHeader from './SettingsSectionHeader.vue'
import UiIcon from '../UiIcon.vue'
import { useSettingsStore } from '../../stores/settings'
import { useUiStore } from '../../stores/ui'

// 模型服务分组：列表与供应商详情二选一展示，详情页内完成全部配置。
// 新建后回到列表，由用户点「编辑」继续添加 Key 与模型（保持现有操作路径）。
const store = useSettingsStore()
const ui = useUiStore()

const editingId = ref(null)
const creating = ref(false)
const editingProvider = computed(
  () => store.providers.find((p) => p.id === editingId.value) || null
)

const totalModels = computed(() => store.providers.reduce((n, p) => n + (p.models || []).length, 0))
const totalKeys = computed(() => store.providers.reduce((n, p) => n + (p.keys || []).length, 0))
const okKeys = computed(() =>
  store.providers.reduce((n, p) => n + (p.keys || []).filter((k) => k.status === 'ok').length, 0)
)

function openEdit(p) {
  editingId.value = p.id
}

function closeEditor() {
  editingId.value = null
}

function onCreated() {
  creating.value = false
}

async function toggleProvider(p) {
  const next = p.enabled === false
  try {
    await store.saveProvider({ ...p, enabled: next })
    ui.toast(next ? `已启用「${p.name}」` : `已停用「${p.name}」`, 'success')
  } catch (e) {
    ui.toast('切换失败：' + String((e && e.message) || e), 'error')
  }
}

async function removeProvider(p) {
  const ok = await ui.confirm({
    title: '删除供应商',
    message: `删除供应商「${p.name}」？`,
    impact: `将同时移除其 ${(p.keys || []).length} 把 Key 与 ${(p.models || []).length} 个模型配置；正在使用它的会话将回退到默认服务。`,
    confirmText: '删除'
  })
  if (!ok) return
  try {
    await store.removeProvider(p.id)
    if (editingId.value === p.id) editingId.value = null
    ui.toast('供应商已删除', 'success')
  } catch (e) {
    ui.toast('删除失败：' + String((e && e.message) || e), 'error')
  }
}
</script>

<template>
  <div class="space-y-4">
    <SettingsSectionHeader
      title="模型服务"
      description="接入 OpenAI 兼容服务，集中管理 API Key、模型能力与调度策略。Key 使用 Windows DPAPI 加密存储，仅保存在本机。"
    >
      <template v-if="!editingProvider && store.providers.length" #actions>
        <button class="btn-primary !h-9" data-testid="provider-add" @click="creating = true">
          <UiIcon name="plus" :size="15" />
          添加供应商
        </button>
      </template>
    </SettingsSectionHeader>

    <ProviderEditor
      v-if="editingProvider"
      :key="editingProvider.id"
      :provider="editingProvider"
      @close="closeEditor"
      @saved="closeEditor"
    />

    <template v-else>
      <div
        v-if="store.providers.length"
        class="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg bg-subtle px-3 py-2 text-xs text-ink-secondary"
      >
        <span
          ><b class="text-ink-primary">{{ store.providers.length }}</b> 个供应商</span
        >
        <span
          ><b class="text-ink-primary">{{ totalModels }}</b> 个模型</span
        >
        <span
          ><b class="text-ink-primary">{{ totalKeys }}</b> 把 Key</span
        >
        <span v-if="totalKeys"
          ><b class="text-ink-primary">{{ okKeys }}</b> 把已验证可用</span
        >
        <span class="ml-auto inline-flex items-center gap-1 text-ink-muted">
          <UiIcon name="shield" :size="13" />
          请求从本机直连供应商
        </span>
      </div>

      <div v-if="!store.providers.length" class="card px-6 py-10 text-center">
        <div
          class="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-soft text-brand-ink"
        >
          <UiIcon name="provider" :size="24" />
        </div>
        <h3 class="mt-3 text-sm font-semibold text-ink-primary">还没有配置模型服务</h3>
        <p class="mx-auto mt-1 max-w-[420px] text-xs leading-5 text-ink-muted">
          添加任意兼容 OpenAI Chat Completions 的供应商后，即可拉取模型、管理多把
          Key，并在会话中选择使用。
        </p>
        <button class="btn-primary mt-4" data-testid="provider-add" @click="creating = true">
          <UiIcon name="plus" :size="15" />
          添加第一个供应商
        </button>
      </div>

      <div v-else class="space-y-2.5">
        <ProviderCard
          v-for="p in store.providers"
          :key="p.id"
          :provider="p"
          @edit="openEdit"
          @remove="removeProvider"
          @toggle="toggleProvider"
        />
      </div>

      <div
        v-if="store.providers.length"
        class="flex items-start gap-2 rounded-lg px-1 text-[11px] leading-5 text-ink-muted"
      >
        <UiIcon name="shield" :size="13" class="mt-0.5 shrink-0" />
        <span>
          API Key 添加后立即生效并参与调度；删除供应商会同时软删除其 Key 与模型配置。服务地址与 Key
          只在本机保存，不经过任何中转。
        </span>
      </div>
    </template>

    <AddProviderDialog
      v-if="creating"
      :open="creating"
      @close="creating = false"
      @created="onCreated"
    />
  </div>
</template>
