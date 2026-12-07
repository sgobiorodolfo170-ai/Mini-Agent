<script setup>
import { computed, onMounted, ref } from 'vue'
import { useRemoteStore } from '../../stores/remote'
import { useSettingsStore } from '../../stores/settings'
import { useUiStore } from '../../stores/ui'

const remote = useRemoteStore()
const settings = useSettingsStore()
const ui = useUiStore()
const syncEnabled = ref(settings.settings.syncEnabled === true)
// 冲突详情：面板里的计数只说明"有几条"，用户还需要看到"是哪条、怎么处理"
const conflicts = ref([])
const conflictsLoading = ref(false)
const conflictBusy = ref('')
const selectedHost = ref('')
const selectedPort = ref(37651)

/** 拉取未解决的同步冲突（桌面本机解决，不需要远程服务在跑）。 */
async function loadConflicts() {
  const api = window.api && window.api.sync
  if (!api || !api.conflicts) return
  conflictsLoading.value = true
  try {
    const result = await api.conflicts()
    conflicts.value = (result && result.conflicts) || []
  } catch {
    conflicts.value = []
  } finally {
    conflictsLoading.value = false
  }
}

/** 冲突的实体与目标：给用户一眼看懂"这条冲突影响什么"。 */
/** 冲突原因：文案与"能否采用远端"都由主进程定义，避免两处维护漂移。 */
function conflictReasonEntry(item) {
  const reasons = (window.api && window.api.sync && window.api.sync.reasons) || {}
  return reasons[item && item.reason] || null
}

function conflictReason(item) {
  const entry = conflictReasonEntry(item)
  return (entry && entry.label) || (item && item.op) || '内容冲突'
}

/** 这类冲突能否"采用远端"覆盖本地（画布落后版本不能）。 */
function canAdoptRemote(item) {
  const entry = conflictReasonEntry(item)
  return entry ? entry.resolvable !== false : true
}

/** 不可采用远端时给出的说明。 */
function adoptBlockedHint(item) {
  const entry = conflictReasonEntry(item)
  return (entry && entry.hint) || '这类冲突不能采用远端内容'
}

// 只要有一条"不可采用远端"，批量采用远端就是危险操作
const hasUnadoptable = computed(() => conflicts.value.some((item) => !canAdoptRemote(item)))

function conflictTarget(item) {
  if (!item) return ''
  if (item.entity === 'canvas_docs') return '画布文档'
  if (item.entity === 'projects') return '项目元数据'
  if (item.entity === 'conversations') return '会话'
  if (item.entity === 'messages') return '消息'
  return item.entity
}

function conflictSummary(item) {
  if (!item) return ''
  const payload = item.remotePayload || {}
  if (item.entity === 'canvas_docs') {
    let revision = '?'
    try {
      revision = JSON.parse(payload.doc || '{}').revision
    } catch {
      revision = '?'
    }
    return `远端版本 revision ${revision}`
  }
  return Object.keys(payload)
    .filter((key) => !['id', 'created_at', 'updated_at'].includes(key))
    .slice(0, 3)
    .map((key) => `${key}=${String(payload[key]).slice(0, 24)}`)
    .join('，')
}

/**
 * 全部按同一策略解决。
 *
 * 逐条调服务、不做单事务：一条失败不该回滚其他条，失败的留在列表里。
 * 界面只报"成功几条、失败几条"，不逐条弹 toast——十几条时那是噪音。
 */
async function resolveAll(resolution) {
  if (!conflicts.value.length || conflictBusy.value) return
  const api = window.api && window.api.sync
  if (!api || !api.resolveMany) return
  const label = resolution === 'local' ? '保留本地' : '采用远端'
  const total = conflicts.value.length
  const ok = await ui.confirm({
    title: `全部${label}？`,
    message: `将对 ${total} 条冲突统一执行「${label}」。`,
    impact:
      resolution === 'local'
        ? '这些冲突的远端改动会被丢弃，本机内容保留。'
        : '这些冲突会用远端内容覆盖本机改动，操作不可撤销。',
    confirmText: `全部${label}`,
    danger: resolution === 'remote'
  })
  if (!ok) return
  conflictBusy.value = 'all'
  try {
    const result = await api.resolveMany({
      ids: conflicts.value.map((item) => item.id),
      resolution
    })
    if (!result) {
      ui.toast('批量解决失败', 'error')
      return
    }
    const done = Array.isArray(result.resolved) ? result.resolved.length : 0
    const failed = Array.isArray(result.failed) ? result.failed : []
    if (failed.length === 0) ui.toast(`已${label} ${done} 条`, 'success')
    else ui.toast(`已${label} ${done} 条，${failed.length} 条失败（保留在列表里）`, 'warn')
    await loadConflicts()
    await remote.refresh()
  } catch (error) {
    ui.toast(String((error && error.message) || error), 'error')
  } finally {
    conflictBusy.value = ''
  }
}

async function resolveConflict(item, resolution) {
  if (!item || conflictBusy.value) return
  const api = window.api && window.api.sync
  if (!api || !api.resolve) return
  const label = resolution === 'local' ? '保留本地' : '采用远端'
  const ok = await ui.confirm({
    title: `${label}？`,
    message:
      resolution === 'local'
        ? '将丢弃远端这次改动，保留本机内容。'
        : '将用远端内容覆盖本机这次改动，操作不可撤销。',
    confirmText: label
  })
  if (!ok) return
  conflictBusy.value = item.id
  try {
    const result = await api.resolve({ id: item.id, resolution })
    if (!result || result.ok === false) {
      ui.toast((result && result.reason) || '解决失败', 'error')
      return
    }
    ui.toast(`已${label}`, 'success')
    await loadConflicts()
    await remote.refresh()
  } catch (error) {
    ui.toast(String((error && error.message) || error), 'error')
  } finally {
    conflictBusy.value = ''
  }
}

onMounted(async () => {
  await remote.refresh()
  await loadConflicts()
  if (remote.host) selectedHost.value = remote.host
  else if (remote.networkInterfaces.length) selectedHost.value = remote.networkInterfaces[0].address
  if (remote.port) selectedPort.value = remote.port
})

const hasPlain = computed(() => remote.transport === 'restricted_plain')
const profileText = computed(() => {
  const p = remote.networkProfile
  if (!p) return ''
  const key = String(p).toLowerCase()
  if (key === 'private') return '专用网络'
  if (key === 'public') return '公用网络'
  if (key === 'domainauthenticated') return '域网络'
  return String(p)
})

async function toggle() {
  try {
    if (remote.running) {
      await remote.stop()
      return
    }
    if (!selectedHost.value) {
      ui.toast('请选择局域网网卡', 'warn')
      return
    }
    await remote.start({
      host: selectedHost.value,
      port: Number(selectedPort.value) || 37651,
      transport: 'tls'
    })
    ui.toast('远程服务已启动，手机扫码配对', 'success')
  } catch (e) {
    ui.toast('启动失败：' + String(e.message || e), 'error')
  }
}

async function startPlain() {
  try {
    await remote.start({
      host: selectedHost.value,
      port: Number(selectedPort.value) || 37651,
      transport: 'restricted_plain',
      allowPlain: true
    })
    ui.toast('已启动受限明文模式（仅普通消息）', 'warn')
  } catch (e) {
    ui.toast('启动失败：' + String(e.message || e), 'error')
  }
}

async function toggleSync() {
  syncEnabled.value = !syncEnabled.value
  try {
    await settings.set('syncEnabled', syncEnabled.value)
    await remote.refresh()
    ui.toast(syncEnabled.value ? '设备数据同步已启用' : '设备数据同步已停用', 'success')
  } catch (error) {
    syncEnabled.value = !syncEnabled.value
    ui.toast('同步开关保存失败：' + String(error.message || error), 'error')
  }
}

async function revoke(d) {
  const ok = await ui.confirm({
    title: '撤销设备',
    message: `确定撤销「${d.name}」的远程访问权限？`,
    impact: '该设备将立即断开连接，需要重新配对。',
    confirmText: '撤销'
  })
  if (ok) await remote.revokeDevice(d.deviceId)
}

async function changeRole(d, role) {
  await remote.updateDevice(d.deviceId, { role })
}
</script>

<template>
  <div class="flex flex-col gap-4 p-5 overflow-y-auto h-full bg-panel">
    <div class="flex items-center justify-between">
      <h2 class="text-base font-semibold text-ink-primary m-0">远程控制</h2>
      <span
        class="text-xs px-2 py-0.5 rounded-full"
        :class="remote.running ? 'bg-ok/15 text-ok' : 'bg-subtle text-ink-muted'"
      >
        {{ remote.running ? '运行中' : remote.status === 'draining' ? '关闭中' : '已停止' }}
      </span>
    </div>

    <!-- 服务配置 -->
    <section class="rounded-xl border border-line-subtle bg-surface p-4 flex flex-col gap-3">
      <div class="grid grid-cols-2 gap-3">
        <label class="flex flex-col gap-1 text-xs text-ink-secondary">
          网卡地址
          <select v-model="selectedHost" class="input" :disabled="remote.running">
            <option v-for="n in remote.networkInterfaces" :key="n.address" :value="n.address">
              {{ n.address }}（{{ n.name }}）
            </option>
          </select>
        </label>
        <label class="flex flex-col gap-1 text-xs text-ink-secondary">
          端口
          <input
            v-model.number="selectedPort"
            type="number"
            min="1024"
            max="65535"
            class="input"
            :disabled="remote.running"
          />
        </label>
      </div>
      <div class="flex items-center gap-2">
        <button
          class="btn-primary text-sm px-4 py-2 rounded-lg"
          :disabled="remote.loading"
          @click="toggle"
        >
          {{ remote.running ? '停止服务' : '启动 HTTPS 服务' }}
        </button>
        <button
          v-if="!remote.running"
          class="btn-ghost text-sm px-3 py-2 rounded-lg"
          :disabled="remote.loading"
          @click="startPlain"
        >
          受限明文模式
        </button>
      </div>
      <p v-if="hasPlain" class="text-xs text-warn m-0">
        当前为明文兼容模式，仅支持普通消息，高危操作已禁用。
      </p>
      <p v-if="remote.error" class="text-xs text-bad m-0">{{ remote.error }}</p>
      <p v-if="remote.running && profileText" class="text-xs text-ink-muted m-0">
        当前网络：{{ profileText }}（公共网络已允许远程控制）
      </p>
      <p v-if="remote.running && remote.firewallHint" class="text-xs text-warn m-0">
        {{ remote.firewallHint }}
      </p>
    </section>

    <!-- 数据同步 -->
    <section class="rounded-xl border border-line-subtle bg-surface p-4 flex flex-col gap-3">
      <div class="flex items-center justify-between gap-3">
        <div>
          <h3 class="text-sm font-medium text-ink-primary m-0">设备数据同步</h3>
          <p class="text-[11px] text-ink-muted m-0">
            会话、消息和项目；单写租约、幂等与冲突副本。API Key 和任务运行不同步。
          </p>
        </div>
        <button
          class="btn-compact text-xs shrink-0"
          data-testid="remote-sync-toggle"
          :aria-pressed="syncEnabled"
          @click="toggleSync"
        >
          {{ syncEnabled ? '已启用' : '已停用' }}
        </button>
      </div>
      <div class="text-[11px] text-ink-muted flex flex-wrap gap-x-4 gap-y-1">
        <span>待推送 {{ remote.sync?.pending ?? 0 }}</span>
        <span>未解决冲突 {{ conflicts.length }}</span>
        <span>游标 {{ remote.sync?.lastSeq ?? 0 }}</span>
        <span>设备 {{ remote.sync?.deviceId?.slice(0, 8) || '—' }}…</span>
      </div>

      <!-- 冲突详情：计数之外还要能看能处理，否则用户只知道"有冲突"却无从下手 -->
      <div v-if="conflicts.length" class="flex flex-col gap-2" data-testid="sync-conflicts">
        <div class="flex items-center gap-2">
          <span class="text-[11px] text-ink-muted flex-1">
            共 {{ conflicts.length }} 条，可逐条处理，也可全部按同一策略解决
          </span>
          <button
            class="btn-compact text-xs"
            :disabled="!!conflictBusy"
            data-testid="sync-conflicts-all-local"
            @click="resolveAll('local')"
          >
            全部保留本地
          </button>
          <button
            class="btn-compact text-xs"
            :disabled="!!conflictBusy || hasUnadoptable"
            :title="hasUnadoptable ? '存在不能采用远端的冲突（如落后的画布版本）' : ''"
            data-testid="sync-conflicts-all-remote"
            @click="resolveAll('remote')"
          >
            全部采用远端
          </button>
        </div>
        <div
          v-for="item in conflicts"
          :key="item.id"
          class="rounded-lg border border-line-subtle bg-subtle px-3 py-2 flex flex-col gap-1"
          :data-testid="`sync-conflict-${item.id}`"
        >
          <div class="flex items-center gap-2">
            <span class="text-xs text-ink-primary">{{ conflictTarget(item) }}</span>
            <span class="text-[10px] text-ink-muted font-mono">{{ item.entity }}</span>
            <span class="flex-1" />
            <span class="text-[10px] text-ink-muted">{{ conflictReason(item) }}</span>
          </div>
          <div class="text-[11px] text-ink-secondary break-all">{{ conflictSummary(item) }}</div>
          <div class="flex items-center gap-2">
            <button
              class="btn-compact text-xs"
              :disabled="!!conflictBusy"
              :data-testid="`sync-conflict-local-${item.id}`"
              @click="resolveConflict(item, 'local')"
            >
              保留本地
            </button>
            <button
              v-if="canAdoptRemote(item)"
              class="btn-compact text-xs"
              :disabled="!!conflictBusy"
              :data-testid="`sync-conflict-remote-${item.id}`"
              @click="resolveConflict(item, 'remote')"
            >
              采用远端
            </button>
            <span v-else class="text-[10px] text-ink-muted">{{ adoptBlockedHint(item) }}</span>
          </div>
        </div>
      </div>
      <button
        v-else
        class="btn-ghost text-xs self-start px-2 py-1 rounded"
        :disabled="conflictsLoading"
        data-testid="sync-conflicts-refresh"
        @click="loadConflicts"
      >
        {{ conflictsLoading ? '检查中…' : '检查冲突' }}
      </button>
    </section>

    <!-- 二维码 -->
    <section
      v-if="remote.running && remote.qrDataUrl"
      class="rounded-xl border border-line-subtle bg-surface p-4 flex flex-col items-center gap-3"
    >
      <img :src="remote.qrDataUrl" alt="配对二维码" class="w-48 h-48 rounded-lg" />
      <p class="text-xs text-ink-secondary m-0">
        手机扫码即完成连接，全部会话自动授权；二维码仅可使用一次，180 秒内有效。
      </p>
      <button class="btn-ghost text-xs px-3 py-1.5 rounded" @click="remote.refreshQr">
        刷新二维码
      </button>
      <p
        v-if="remote.fingerprint"
        class="text-[11px] text-ink-muted font-mono break-all text-center m-0"
      >
        CA 指纹：{{ remote.fingerprint }}
      </p>
    </section>

    <!-- 已配对设备 -->
    <section class="rounded-xl border border-line-subtle bg-surface p-4 flex flex-col gap-3">
      <h3 class="text-sm font-medium text-ink-primary m-0">
        已配对设备（{{ remote.activeDevices.length }}）
      </h3>
      <p v-if="!remote.activeDevices.length" class="text-xs text-ink-muted m-0">暂无设备</p>
      <div
        v-for="d in remote.activeDevices"
        :key="d.deviceId"
        class="flex items-center justify-between gap-2 rounded-lg border border-line-subtle p-3"
      >
        <div class="flex flex-col gap-0.5 min-w-0">
          <span class="text-sm text-ink-primary truncate">{{ d.name }}</span>
          <span class="text-[11px] text-ink-muted"
            >{{ d.deviceId.slice(0, 8) }}… · {{ d.role }}</span
          >
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <select
            :value="d.role"
            class="input text-xs"
            @change="changeRole(d, $event.target.value)"
          >
            <option value="viewer">查看</option>
            <option value="operator">操作</option>
            <option value="approver">审批</option>
          </select>
          <button class="text-xs text-bad hover:underline" @click="revoke(d)">撤销</button>
        </div>
      </div>
    </section>

    <p class="text-[11px] text-ink-muted text-center m-0">
      连接数 {{ remote.connectionCount }} · 事件流
      {{ remote.eventEpoch ? remote.eventEpoch.slice(0, 8) : '—' }}
    </p>
  </div>
</template>

<style scoped>
.input {
  padding: 6px 10px;
  border: 1px solid var(--line-strong, #cbd5e1);
  border-radius: 8px;
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 13px;
}
</style>
