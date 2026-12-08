<script setup>
import { computed } from 'vue'
import { useUpdaterStore } from '../stores/updater'
import { useAutoUpdateStore } from '../stores/auto-update'
import UiDialog from './UiDialog.vue'
import UiIcon from './UiIcon.vue'

// 更新详情：上半部分是安装包自动更新（electron-updater），
// 下半部分保留 GitHub 提交对比（源码运行/自编译场景）。
// 安装包更新只负责「检查 / 下载 / 重启安装」，不在这里做版本判定。
defineProps({
  open: { type: Boolean, default: false }
})
const emit = defineEmits(['close'])

const updater = useUpdaterStore()
const autoUpdate = useAutoUpdateStore()

const REPO_RELEASES_URL = 'https://github.com/sgobiorodolfo170-ai/Mini-Agent/releases'

const latest = computed(() => updater.latest || null)
const currentVersion = computed(
  () => autoUpdate.currentVersion || (updater.current && updater.current.version) || ''
)
const currentShort = computed(() => (updater.current && updater.current.shortCommit) || '')
const checkedText = computed(() => {
  const at = autoUpdate.checkedAt || updater.checkedAt
  if (!at) return '尚未检查'
  const d = new Date(at)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
})
const commitDate = computed(() => {
  if (!latest.value || !latest.value.date) return ''
  const d = new Date(latest.value.date)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`
})
const releaseDateText = computed(() => {
  if (!autoUpdate.releaseDate) return ''
  const d = new Date(autoUpdate.releaseDate)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`
})

const releaseTitle = computed(() => {
  if (!autoUpdate.available) return ''
  if (autoUpdate.downloaded) return `更新 v${autoUpdate.version} 已下载`
  if (autoUpdate.downloading) return `正在下载 v${autoUpdate.version}`
  return `发现新版本 v${autoUpdate.version}`
})
const releaseHint = computed(() => {
  if (autoUpdate.downloaded) return '安装包已校验，重启应用后自动完成安装。'
  if (autoUpdate.downloading) return '下载在后台进行，不影响当前使用；完成后可直接重启安装。'
  if (autoUpdate.autoDownload) return '安装包将在后台自动下载，完成后提示重启安装。'
  return '点击下载安装包，完成后重启安装。'
})
const progressText = computed(() => {
  const p = autoUpdate.progress
  if (!p) return ''
  const parts = []
  if (p.total) parts.push(`${formatBytes(p.transferred)} / ${formatBytes(p.total)}`)
  if (p.bytesPerSecond) parts.push(`${formatBytes(p.bytesPerSecond)}/s`)
  return parts.join(' · ')
})
const checking = computed(() => updater.checking || autoUpdate.busy)

function formatBytes(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let size = n
  let index = 0
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }
  const digits = index === 0 || size >= 10 ? 0 : 1
  return `${size.toFixed(digits)} ${units[index]}`
}

async function recheck() {
  await Promise.all([updater.check(true), autoUpdate.check(true)])
}

function openGithub() {
  const url =
    (autoUpdate.available && REPO_RELEASES_URL) ||
    (latest.value && latest.value.compareUrl) ||
    REPO_RELEASES_URL
  window.api.app.openExternal(url)
}
</script>

<template>
  <UiDialog :open="open" title="检查更新" width="560px" @close="emit('close')">
    <div class="space-y-4 text-sm">
      <!-- 安装包自动更新 -->
      <div
        v-if="autoUpdate.enabled && autoUpdate.available"
        class="rounded-xl border border-brand/40 bg-brand-soft px-3.5 py-3 text-brand-ink"
      >
        <div class="flex items-center gap-2 font-medium">
          <UiIcon :name="autoUpdate.downloaded ? 'checkCircle' : 'download'" :size="16" />
          {{ releaseTitle }}
        </div>
        <p class="mt-1 text-xs opacity-90">{{ releaseHint }}</p>

        <div v-if="autoUpdate.downloading" class="mt-2.5">
          <div class="h-1.5 w-full overflow-hidden rounded-full bg-brand/15">
            <div
              class="h-full rounded-full bg-brand transition-[width] duration-300"
              :style="{ width: autoUpdate.percent + '%' }"
            />
          </div>
          <div class="mt-1 flex items-center justify-between gap-3 text-[11px] opacity-80">
            <span>{{ autoUpdate.percent }}%</span>
            <span class="truncate">{{ progressText }}</span>
          </div>
        </div>

        <div v-if="autoUpdate.downloaded" class="mt-2.5">
          <button
            class="btn-primary !h-8 text-xs"
            data-testid="update-install"
            :disabled="autoUpdate.busy"
            @click="autoUpdate.install()"
          >
            <UiIcon name="refresh" :size="14" />
            重启并安装
          </button>
        </div>
        <div v-else-if="!autoUpdate.autoDownload && !autoUpdate.downloading" class="mt-2.5">
          <button
            class="btn-primary !h-8 text-xs"
            data-testid="update-download"
            :disabled="autoUpdate.busy"
            @click="autoUpdate.download()"
          >
            <UiIcon name="download" :size="14" />
            下载更新
          </button>
        </div>
      </div>

      <p
        v-else-if="autoUpdate.enabled && autoUpdate.phase === 'checking'"
        class="flex items-center gap-2 text-xs text-ink-muted"
      >
        <UiIcon name="refresh" :size="14" />
        正在检查安装包更新…
      </p>
      <p
        v-else-if="autoUpdate.enabled && autoUpdate.phase === 'up-to-date'"
        class="flex items-center gap-2 text-xs text-ink-muted"
      >
        <UiIcon name="checkCircle" :size="14" />
        安装包已是最新版本。
      </p>
      <p v-else-if="!autoUpdate.enabled" class="text-xs text-ink-muted">
        当前为开发环境，安装包自动更新未启用。
      </p>

      <div v-if="autoUpdate.error" class="space-y-2">
        <p class="field-error">
          <UiIcon name="warn" :size="14" />
          更新失败：{{ autoUpdate.error }}
        </p>
        <button
          v-if="autoUpdate.version"
          class="btn-secondary !h-8 text-xs"
          data-testid="update-retry-download"
          :disabled="autoUpdate.busy"
          @click="autoUpdate.download()"
        >
          <UiIcon name="refresh" :size="14" />
          重试下载
        </button>
      </div>

      <!-- 源码提交提醒（保留原有能力） -->
      <div
        v-if="updater.available && latest"
        class="rounded-xl border border-brand/40 bg-brand-soft px-3.5 py-3 text-brand-ink"
      >
        <div class="flex items-center gap-2 font-medium">
          <UiIcon name="download" :size="16" />
          GitHub 上有新提交
        </div>
        <p class="mt-1 text-xs opacity-90">
          本地落后
          {{
            updater.behind > 0 ? updater.behind + ' 个提交' : '若干提交'
          }}，拉取后重新构建即可用上。
        </p>
      </div>

      <dl class="grid grid-cols-[86px_1fr] items-baseline gap-y-2">
        <dt class="text-ink-muted">当前版本</dt>
        <dd class="text-ink-primary">
          v{{ currentVersion || '—' }}
          <span v-if="currentShort" class="ml-1 text-xs text-ink-muted">{{ currentShort }}</span>
        </dd>

        <template v-if="autoUpdate.version">
          <dt class="text-ink-muted">最新版本</dt>
          <dd class="text-ink-primary">
            v{{ autoUpdate.version }}
            <span v-if="releaseDateText" class="ml-1 text-xs text-ink-muted">
              {{ releaseDateText }}
            </span>
          </dd>
        </template>

        <dt class="text-ink-muted">检查时间</dt>
        <dd class="text-ink-primary">{{ checkedText }}</dd>
      </dl>

      <div
        v-if="autoUpdate.available && autoUpdate.releaseNotes"
        class="rounded-lg bg-subtle px-3 py-2.5"
      >
        <div class="text-xs text-ink-muted">更新内容</div>
        <div
          class="mt-1 max-h-44 overflow-auto whitespace-pre-wrap break-words text-[13px] leading-5 text-ink-primary"
        >
          {{ autoUpdate.releaseNotes }}
        </div>
      </div>

      <div v-if="latest && latest.message" class="rounded-lg bg-subtle px-3 py-2.5">
        <div class="text-xs text-ink-muted">GitHub 最新提交 {{ commitDate }}</div>
        <div class="mt-1 break-words text-[13px] leading-5 text-ink-primary">
          {{ latest.message }}
        </div>
        <div class="mt-1 text-xs text-ink-muted">
          {{ latest.shortCommit }}
          <span v-if="latest.version"> · v{{ latest.version }}</span>
        </div>
      </div>
    </div>

    <template #footer>
      <button class="btn-ghost" data-testid="update-check" :disabled="checking" @click="recheck">
        <UiIcon name="refresh" :size="15" />
        {{ checking ? '检查中…' : '重新检查' }}
      </button>
      <button class="btn-secondary" @click="emit('close')">关闭</button>
      <button class="btn-primary" @click="openGithub">
        <UiIcon name="external" :size="15" />
        在 GitHub 查看
      </button>
    </template>
  </UiDialog>
</template>
