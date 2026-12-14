<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import StatusBadge from '../components/StatusBadge.vue'
import TaskGraphEditor from '../components/agent/TaskGraphEditor.vue'
import UiIcon from '../components/UiIcon.vue'
import UiDialog from '../components/UiDialog.vue'
import { useAgentStore } from '../stores/agent'
import { useUiStore } from '../stores/ui'

const agent = useAgentStore()
const ui = useUiStore()
const expandedResult = ref({})
// 工具命令卡片倒序：最近执行的排在最上面
const orderedCalls = computed(() => [...agent.calls].reverse())
// 左列表折叠：折叠后详情卡铺满浏览器区左侧
const listCollapsed = ref(false)
// 左列表与详情之间的拖动调宽（使用独立的执行记录列表宽度，避免联动会话展示区）
let stopListResize = null
function startListResize(e) {
  if (e.button !== undefined && e.button !== 0) return
  e.preventDefault()
  if (stopListResize) stopListResize()
  const startX = e.clientX
  const startW = ui.runsListWidth
  const move = (ev) => {
    ui.setRunsListWidth(startW + ev.clientX - startX)
  }
  const up = () => {
    window.removeEventListener('mousemove', move)
    window.removeEventListener('mouseup', up)
    window.removeEventListener('blur', up)
    if (stopListResize === up) stopListResize = null
  }
  stopListResize = up
  window.addEventListener('mousemove', move)
  window.addEventListener('mouseup', up)
  window.addEventListener('blur', up)
}
function resizeListBy(delta) {
  ui.setRunsListWidth(ui.runsListWidth + delta)
}
onBeforeUnmount(() => {
  if (stopListResize) stopListResize()
})

// 仅运行中提供停止入口（F17：done/error/stopped 记录不再显示可用停止按钮）
const isRunning = computed(
  () => agent.activeRun && ['queued', 'running', 'waiting_child'].includes(agent.activeRun.status)
)
const runRecovery = computed(() =>
  agent.recovery && agent.recovery.runId === agent.activeRunId ? agent.recovery : null
)
const checkpointPhaseText = {
  before_model: '模型调用前',
  tool_done: '工具完成后',
  model_done: '模型输出后（核对工具台账）'
}

const riskText = {
  readonly: '只读',
  read_only: '只读',
  routine: '常规变更',
  side_effect: '副作用',
  destructive: '破坏性'
}
// 控制模式说明这条 Run 如何从父 Run 派生；验收状态与执行状态分开，避免把
// 「执行完成」误当成「人工验收通过」。
const controlModeText = { delegated: '父任务派发', transferred: '移交接手' }
const acceptanceStatusText = {
  pending: '待人工验收',
  accepted: '验收通过',
  rejected: '验收未通过',
  escalated: '验收需升级'
}
const acceptanceStatusClass = {
  pending: 'bg-warn text-warn-ink',
  accepted: 'bg-ok text-ok-ink',
  rejected: 'bg-bad text-bad-ink',
  escalated: 'bg-warn text-warn-ink'
}
function controlModeLabel(run) {
  return (run && controlModeText[run.control_mode]) || ''
}
function acceptanceStatus(run) {
  const status = run && run.acceptance_status
  return acceptanceStatusText[status] ? status : ''
}
function acceptanceResult(run) {
  try {
    return JSON.parse((run && run.acceptance_result) || '{}') || {}
  } catch {
    return {}
  }
}
function canDecideAcceptance(run) {
  return ['pending', 'escalated', 'rejected'].includes(run && run.acceptance_status)
}
async function decideAcceptance(decision) {
  if (!agent.activeRun) return
  try {
    await agent.decideAcceptance(agent.activeRun.id, decision)
    ui.toast(decision === 'accepted' ? '已标记验收通过' : '已标记验收未通过', 'success')
  } catch (e) {
    ui.toast(String((e && e.message) || e), 'error')
  }
}
async function continueInterrupted() {
  if (!agent.activeRun || !runRecovery.value?.canResume) return
  const ok = await ui.confirm({
    title: '继续中断任务',
    message: '将从最后的安全检查点继续，已完成的工具不会重放。',
    impact: '继续后任务会重新进入队列；如果外部状态已变化，请停止并选择关联新任务重试。',
    confirmText: '继续执行'
  })
  if (!ok) return
  try {
    await agent.continueInterrupted(agent.activeRun.id)
    ui.toast('任务已从安全检查点继续', 'success')
  } catch (e) {
    ui.toast(String((e && e.message) || e), 'error')
  }
}
async function retryInterrupted() {
  if (!agent.activeRun) return
  const ok = await ui.confirm({
    title: '关联新任务重试',
    message: '原中断记录会保留，并创建一个关联的新任务。',
    impact: '新任务会先检查执行台账；未知副作用不会自动重放。请确认已完成外部操作后再继续。',
    confirmText: '创建重试任务'
  })
  if (!ok) return
  try {
    await agent.retryInterrupted(agent.activeRun.id)
    ui.toast('已创建关联重试任务', 'success')
  } catch (e) {
    ui.toast(String((e && e.message) || e), 'error')
  }
}
function graphDepKeys(runId) {
  if (!agent.graph) return []
  const keyById = new Map((agent.graph.nodes || []).map((n) => [n.runId, n.nodeKey]))
  return (agent.graph.dependencies || [])
    .filter((d) => d.runId === runId)
    .map((d) => keyById.get(d.dependsOnRunId))
    .filter(Boolean)
}
const showGraphEditor = ref(false)
const editingNodeId = ref(null)
const editingGoal = ref('')
const editingDeps = ref([])
const graphBusy = ref(false)
const graphCanvasOpen = ref(true)
const planBusy = ref(false)
const draftPlans = computed(() => agent.plans.filter((plan) => plan.status === 'draft'))
const childRuns = computed(() =>
  agent.runs.filter((run) => (run.parent_run_id || run.parentRunId) === agent.activeRunId)
)
async function decidePlan(plan, confirm) {
  if (planBusy.value) return
  planBusy.value = true
  try {
    if (confirm) {
      await agent.confirmPlan(plan.planId, plan.etag)
      ui.toast('计划已确认，子任务开始排队', 'success')
    } else {
      await agent.rejectPlan(plan.planId, plan.etag)
      ui.toast('计划已拒绝，未启动子任务', 'success')
    }
  } catch (e) {
    ui.toast(String((e && e.message) || e), 'error')
  } finally {
    planBusy.value = false
  }
}
function openGraphEditor(node) {
  if (!node.editable || !agent.graph || agent.graph.status !== 'running') return
  editingNodeId.value = node.runId
  editingGoal.value = node.goal
  editingDeps.value = (agent.graph.dependencies || [])
    .filter((edge) => edge.runId === node.runId)
    .map((edge) => edge.dependsOnRunId)
  showGraphEditor.value = true
}
async function saveGraphNode() {
  if (!agent.graph || !editingNodeId.value || graphBusy.value) return
  graphBusy.value = true
  try {
    await agent.loadGraph(agent.activeRunId)
    await agent.mutateGraph({
      graphId: agent.graph.graphId,
      etag: agent.graph.etag,
      ops: [
        {
          action: 'update',
          runId: editingNodeId.value,
          goal: editingGoal.value,
          deps: editingDeps.value
        }
      ]
    })
    showGraphEditor.value = false
    ui.toast('排队节点已更新', 'success')
  } catch (e) {
    ui.toast(String((e && e.message) || e), 'error')
    await agent.loadGraph(agent.activeRunId)
  } finally {
    graphBusy.value = false
  }
}
async function deleteGraphNode(node) {
  if (!node.editable || !agent.graph || graphBusy.value) return
  const ok = await ui.confirm({
    title: '删除排队节点',
    message: `删除节点「${node.nodeKey}」？`,
    impact: '节点会停止并从任务图移除，其他节点对它的依赖会同时清除。',
    confirmText: '删除节点'
  })
  if (!ok) return
  graphBusy.value = true
  try {
    await agent.loadGraph(agent.activeRunId)
    await agent.mutateGraph({
      graphId: agent.graph.graphId,
      etag: agent.graph.etag,
      ops: [{ action: 'delete', runId: node.runId }]
    })
    ui.toast('排队节点已删除', 'success')
  } catch (e) {
    ui.toast(String((e && e.message) || e), 'error')
    await agent.loadGraph(agent.activeRunId)
  } finally {
    graphBusy.value = false
  }
}
function workspaceInfo(run) {
  try {
    return JSON.parse((run && run.workspace_json) || '{}') || {}
  } catch {
    return {}
  }
}
const mergeStatusText = {
  merged: '已自动合并',
  conflict: '合并冲突，已保留分支',
  skipped: '未自动合并',
  failed: '合并失败'
}
function mergeStatus(run) {
  const merge = workspaceInfo(run).merge
  return (merge && mergeStatusText[merge.status]) || ''
}

function duration(r) {
  if (!r || !r.started_at) return ''
  const end = r.ended_at ? r.ended_at : Date.now()
  const ms = Math.max(0, end - r.started_at)
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`
}
function prettyArgs(raw) {
  try {
    return JSON.stringify(JSON.parse(raw || '{}'), null, 2)
  } catch {
    return raw || ''
  }
}
async function copyResult(c) {
  try {
    await navigator.clipboard.writeText(c.result || '')
    ui.toast('已复制结果', 'success')
  } catch {
    ui.toast('复制失败', 'error')
  }
}
</script>

<template>
  <div class="h-full flex min-w-0 bg-panel">
    <!-- 左栏：执行记录（会话标题卡片靠左纵向排列） -->
    <aside
      v-if="!listCollapsed"
      class="shrink-0 flex flex-col bg-panel"
      :style="{ width: ui.runsListWidth + 'px' }"
      aria-label="执行记录"
    >
      <div
        class="px-3 py-3 flex items-center gap-2 text-base font-semibold text-ink-primary border-b border-line-subtle bg-panel"
      >
        <span class="shrink-0">执行记录</span>
        <span v-if="agent.queue" class="min-w-0 truncate text-[11px] font-normal text-ink-muted">
          执行槽 {{ agent.queue.activeSlots }}/{{ agent.queue.slotLimit }} · 排队
          {{ agent.queue.queued }}
        </span>
        <span
          v-if="agent.runs.length"
          class="ml-auto shrink-0 text-[11px] font-normal text-ink-muted"
        >
          {{ agent.runs.length }} 条
        </span>
      </div>
      <div class="scroll-region flex-1 p-2 space-y-1 bg-panel">
        <div
          v-for="r in agent.runs"
          :key="r.id"
          tabindex="0"
          role="button"
          class="px-2.5 py-2 rounded-lg cursor-pointer text-xs"
          data-testid="agent-run"
          :class="r.id === agent.activeRunId ? 'bg-brand-soft text-brand-ink' : 'hover:bg-surface'"
          :aria-current="r.id === agent.activeRunId ? 'true' : undefined"
          @click="agent.select(r.id)"
          @keydown.enter.prevent="agent.select(r.id)"
        >
          <div class="truncate text-sm" :title="r.goal">{{ r.goal }}</div>
          <div
            v-if="r.projectName"
            class="mt-0.5 mb-1 flex items-center gap-1 truncate text-[11px] text-ink-muted"
            data-testid="run-project"
            :title="r.projectName"
          >
            <UiIcon name="folder" :size="11" class="shrink-0" />
            <span class="truncate">{{ r.projectName }}</span>
          </div>
          <div class="flex items-center gap-2" :class="r.projectName ? '' : 'mt-1'">
            <StatusBadge :status="r.status" />
            <span v-if="r.control_mode" class="text-[11px] text-ink-muted">
              · {{ r.control_mode === 'transferred' ? '接手' : '派发' }}
            </span>
            <span v-if="r.node_key" class="text-[11px] text-ink-muted"> · {{ r.node_key }} </span>
            <span class="text-ink-muted ml-auto">{{
              new Date(r.started_at).toLocaleString('zh-CN')
            }}</span>
          </div>
        </div>
        <div v-if="!agent.runs.length" class="p-4 text-center text-xs text-ink-muted">
          暂无执行记录
        </div>
      </div>
    </aside>

    <!-- 列表与详情之间的拖动热区：不改变 12px 视觉间隔，悬停高亮提示可拖 -->
    <div
      v-if="!listCollapsed"
      class="w-3 shrink-0 cursor-col-resize transition-colors hover:bg-brand/15 active:bg-brand/25"
      role="separator"
      tabindex="0"
      aria-orientation="vertical"
      aria-label="调整执行记录列表与详情宽度"
      aria-valuemin="220"
      aria-valuemax="320"
      :aria-valuenow="ui.runsListWidth"
      data-testid="runs-list-divider"
      title="左右拖动调整列表与详情宽度"
      @mousedown="startListResize"
      @keydown.left.prevent="resizeListBy(-16)"
      @keydown.right.prevent="resizeListBy(16)"
      @keydown.home.prevent="ui.setRunsListWidth(220)"
      @keydown.end.prevent="ui.setRunsListWidth(320)"
    />

    <section
      class="relative flex-1 min-w-0 min-h-0 flex flex-col chat-surface overflow-hidden rounded-tr-none"
      :class="listCollapsed ? 'ml-0 rounded-tl-none' : ''"
    >
      <!-- 左上角折叠/展开按钮：无选中记录时也常驻，避免折叠后无入口 -->
      <button
        class="icon-btn absolute left-2 top-2 z-10"
        :title="listCollapsed ? '展开执行记录列表' : '折叠执行记录列表'"
        :aria-label="listCollapsed ? '展开执行记录列表' : '折叠执行记录列表'"
        :aria-expanded="!listCollapsed"
        data-testid="agent-runs-list-toggle"
        @click="listCollapsed = !listCollapsed"
      >
        <UiIcon :name="listCollapsed ? 'chevronRight' : 'chevronLeft'" :size="16" />
      </button>
      <template v-if="agent.activeRunId && agent.activeRun">
        <!-- 顶部：目标全文 / 状态 / 耗时（F17） -->
        <header class="shrink-0 pl-12 pr-5 py-3.5 bg-surface flex items-start gap-3">
          <div class="min-w-0 flex-1">
            <h2 class="text-sm font-medium break-words" :title="agent.activeRun.goal">
              {{ agent.activeRun.goal }}
              <span
                v-if="agent.activeRun.projectName"
                class="ml-1.5 inline-flex items-center gap-1 rounded bg-subtle px-1.5 py-0.5 align-middle text-[11px] font-normal text-ink-secondary"
                data-testid="run-detail-project"
              >
                <UiIcon name="folder" :size="11" />
                {{ agent.activeRun.projectName }}
              </span>
            </h2>
            <div class="text-xs text-ink-muted mt-1 flex items-center gap-2 flex-wrap">
              <StatusBadge :status="agent.activeRun.status" />
              <span
                v-if="controlModeLabel(agent.activeRun)"
                class="badge bg-subtle text-ink-secondary"
                data-testid="run-control-mode"
              >
                {{ controlModeLabel(agent.activeRun) }}
              </span>
              <span v-if="agent.activeRun.phase" class="badge bg-hint text-hint-ink">
                {{ agent.activeRun.phase }} · {{ agent.activeRun.step || 0 }} 步
              </span>
              <span
                v-if="agent.activeRun.graph_id"
                class="badge bg-subtle text-ink-secondary"
                data-testid="run-graph"
              >
                任务图
              </span>
              <span
                v-if="agent.activeRun.resume_count"
                class="badge bg-hint text-hint-ink"
                data-testid="run-resumed"
              >
                已恢复 ×{{ agent.activeRun.resume_count }}
              </span>
              <span
                v-if="workspaceInfo(agent.activeRun).mode === 'worktree'"
                class="badge bg-subtle text-ink-secondary"
                data-testid="run-workspace"
              >
                独立工作区
              </span>
              <span
                v-if="acceptanceStatus(agent.activeRun)"
                class="badge"
                :class="acceptanceStatusClass[acceptanceStatus(agent.activeRun)]"
                data-testid="run-acceptance"
              >
                {{ acceptanceStatusText[acceptanceStatus(agent.activeRun)] }}
              </span>
              <button
                v-if="agent.activeRun.transfer_to_run_id"
                class="link"
                @click="agent.select(agent.activeRun.transfer_to_run_id)"
              >
                查看接手任务
              </button>
              <span class="inline-flex items-center gap-1">
                <UiIcon name="clock" :size="13" />
                耗时 {{ duration(agent.activeRun) }}
              </span>
              <span v-if="agent.activeRun.conversationTitle" class="inline-flex items-center gap-1">
                <UiIcon name="chat" :size="13" />
                {{ agent.activeRun.conversationTitle }}
              </span>
            </div>
          </div>
          <button
            v-if="isRunning"
            class="btn h-9 px-3.5 rounded-lg text-sm bg-red-700 hover:bg-red-800 text-white shrink-0"
            @click="agent.stopRun(agent.activeRunId)"
          >
            <UiIcon name="stop" :size="16" />
            停止执行
          </button>
        </header>

        <div
          v-if="childRuns.length"
          class="shrink-0 px-5 py-3 bg-surface border-b border-line-subtle"
          data-testid="run-children"
        >
          <div class="text-xs font-medium text-ink-secondary mb-2">
            直属子任务（{{ childRuns.length }}）
          </div>
          <div class="flex gap-2 overflow-x-auto pb-1">
            <button
              v-for="child in childRuns"
              :key="child.id"
              class="shrink-0 rounded-lg border border-line-subtle px-3 py-2 text-left hover:bg-brand-soft"
              @click="agent.select(child.id)"
            >
              <div class="text-xs font-medium max-w-48 truncate">{{ child.goal }}</div>
              <div class="mt-1"><StatusBadge :status="child.status" /></div>
            </button>
          </div>
        </div>

        <div
          v-for="plan in draftPlans"
          :key="plan.planId"
          class="shrink-0 px-5 py-3 bg-warn-soft border-b border-line-subtle"
          data-testid="cluster-plan-preview"
        >
          <div class="flex items-center gap-2 mb-2">
            <span class="text-sm font-medium text-ink-primary">Agent 集群计划待确认</span>
            <span class="text-xs text-ink-muted"
              >{{ plan.tasks.length }} 个节点 · 确认前不会执行</span
            >
          </div>
          <ol class="space-y-1.5 max-h-48 overflow-auto">
            <li
              v-for="task in plan.tasks"
              :key="task.key"
              class="rounded-lg bg-panel px-3 py-2 text-xs"
            >
              <div class="font-medium text-ink-primary">{{ task.key }}</div>
              <div class="text-ink-secondary break-words">{{ task.goal }}</div>
              <div v-if="task.deps?.length" class="text-ink-muted mt-1">
                依赖：{{ task.deps.join('、') }}
              </div>
            </li>
          </ol>
          <div class="flex items-center gap-2 mt-3">
            <button
              class="btn h-8 px-3 rounded-lg text-xs bg-brand text-white"
              :disabled="planBusy"
              data-testid="cluster-plan-confirm"
              @click="decidePlan(plan, true)"
            >
              确认并执行
            </button>
            <button
              class="btn-secondary h-8 px-3 rounded-lg text-xs"
              :disabled="planBusy"
              data-testid="cluster-plan-reject"
              @click="decidePlan(plan, false)"
            >
              拒绝
            </button>
            <span class="text-xs text-ink-muted"
              >子任务继承当前任务权限；审批策略与当前权限一致。</span
            >
          </div>
        </div>

        <div
          v-if="agent.activeRun.status === 'interrupted'"
          class="shrink-0 px-5 pb-3 bg-surface"
          data-testid="run-recovery-panel"
        >
          <div class="rounded-lg border border-warn bg-panel px-3 py-2 text-xs space-y-2">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="font-medium text-warn-ink">任务因应用中断而停止</span>
              <span v-if="runRecovery?.checkpoint" class="text-ink-muted">
                检查点：{{
                  checkpointPhaseText[runRecovery.checkpoint.phase] || runRecovery.checkpoint.phase
                }}
              </span>
              <span v-if="runRecovery?.unfinishedTools?.length" class="text-bad-ink">
                待核对工具 {{ runRecovery.unfinishedTools.length }} 项
              </span>
            </div>
            <p class="text-ink-muted">
              请先核对下方执行台账和工作区。只有安全边界允许原任务继续，其余情况请创建关联新任务。
            </p>
            <div v-if="runRecovery?.workspace?.path" class="text-ink-muted break-all">
              工作区：{{ runRecovery.workspace.path }}
            </div>
            <div class="flex gap-2">
              <button
                class="btn-secondary !h-7 !px-2.5 text-xs"
                data-testid="run-recovery-continue"
                :disabled="!runRecovery?.canResume"
                @click="continueInterrupted"
              >
                核对后续跑
              </button>
              <button
                class="btn-secondary !h-7 !px-2.5 text-xs"
                data-testid="run-recovery-retry"
                @click="retryInterrupted"
              >
                关联新任务重试
              </button>
            </div>
          </div>
        </div>

        <div
          v-if="acceptanceStatus(agent.activeRun)"
          class="shrink-0 px-5 pb-3 bg-surface"
          data-testid="run-acceptance-panel"
        >
          <div class="rounded-lg border border-line-subtle bg-panel px-3 py-2 text-xs space-y-1.5">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-ink-secondary">验收</span>
              <span class="badge" :class="acceptanceStatusClass[acceptanceStatus(agent.activeRun)]">
                {{ acceptanceStatusText[acceptanceStatus(agent.activeRun)] }}
              </span>
              <span
                v-if="acceptanceResult(agent.activeRun).reason"
                class="text-ink-muted"
                data-testid="run-acceptance-reason"
              >
                {{ acceptanceResult(agent.activeRun).reason }}
              </span>
            </div>
            <ul
              v-if="acceptanceResult(agent.activeRun).unmet?.length"
              class="list-disc pl-4 text-ink-muted space-y-0.5"
            >
              <li v-for="(item, i) in acceptanceResult(agent.activeRun).unmet" :key="i">
                {{ item }}
              </li>
            </ul>
            <div v-if="canDecideAcceptance(agent.activeRun)" class="flex gap-2 pt-0.5">
              <button
                class="btn-secondary !h-7 !px-2.5 text-xs"
                data-testid="run-accept-yes"
                @click="decideAcceptance('accepted')"
              >
                接受
              </button>
              <button
                class="btn-secondary !h-7 !px-2.5 text-xs text-bad-ink"
                data-testid="run-accept-no"
                @click="decideAcceptance('rejected')"
              >
                拒绝
              </button>
            </div>
          </div>
        </div>

        <div
          v-if="agent.graph && agent.graph.nodes?.length"
          class="shrink-0 px-5 pb-3 bg-surface"
          data-testid="run-graph-panel"
        >
          <div class="rounded-lg border border-line-subtle bg-panel px-3 py-2 text-xs space-y-2">
            <div class="flex items-center gap-2">
              <span class="text-ink-secondary">任务图</span>
              <span class="text-ink-muted">{{ agent.graph.status }}</span>
              <span class="text-ink-muted">仅排队节点可编辑目标和依赖</span>
              <div class="ml-auto flex gap-1">
                <button
                  class="btn-compact !h-6 !px-2 text-[11px]"
                  data-testid="graph-view-canvas"
                  :aria-pressed="graphCanvasOpen"
                  @click="graphCanvasOpen = true"
                >
                  画布
                </button>
                <button
                  class="btn-compact !h-6 !px-2 text-[11px]"
                  data-testid="graph-view-list"
                  :aria-pressed="!graphCanvasOpen"
                  @click="graphCanvasOpen = false"
                >
                  列表
                </button>
              </div>
            </div>
            <TaskGraphEditor
              v-if="graphCanvasOpen"
              :graph="agent.graph"
              :busy="graphBusy"
              @edit-node="openGraphEditor"
              @error="(message) => ui.toast(message, 'error')"
            />
            <div v-else class="max-h-64 overflow-auto space-y-2">
              <template v-for="(layer, layerIndex) in agent.graph.layers" :key="layerIndex">
                <div class="flex flex-wrap items-start justify-center gap-2">
                  <div
                    v-for="node in layer"
                    :key="node.runId"
                    class="min-w-44 max-w-64 rounded-lg border border-line-subtle bg-surface p-2 space-y-1"
                    :data-testid="`graph-node-${node.nodeKey}`"
                  >
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="font-medium text-ink-primary">{{ node.nodeKey }}</span>
                      <StatusBadge :status="node.status" />
                    </div>
                    <div class="text-ink-muted line-clamp-2">{{ node.goal }}</div>
                    <div v-if="graphDepKeys(node.runId).length" class="text-ink-muted">
                      依赖 {{ graphDepKeys(node.runId).join(', ') }}
                    </div>
                    <div
                      v-if="node.editable && agent.graph.status === 'running'"
                      class="flex gap-2 pt-1"
                    >
                      <button
                        class="text-xs text-link hover:underline"
                        data-testid="graph-node-edit"
                        @click="openGraphEditor(node)"
                      >
                        编辑
                      </button>
                      <button
                        class="text-xs text-bad-ink hover:underline"
                        data-testid="graph-node-delete"
                        @click="deleteGraphNode(node)"
                      >
                        删除
                      </button>
                    </div>
                  </div>
                </div>
                <div
                  v-if="layerIndex < agent.graph.layers.length - 1"
                  class="text-center text-ink-muted"
                >
                  ↓
                </div>
              </template>
            </div>
          </div>
        </div>

        <div
          v-if="workspaceInfo(agent.activeRun).mode === 'worktree'"
          class="shrink-0 px-5 pb-3 bg-surface"
          data-testid="run-workspace-panel"
        >
          <div class="rounded-lg border border-line-subtle bg-panel px-3 py-2 text-xs space-y-1">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-ink-secondary">工作区</span>
              <span class="badge bg-subtle text-ink-secondary">
                {{ workspaceInfo(agent.activeRun).branch }}
              </span>
              <span v-if="mergeStatus(agent.activeRun)" class="text-ink-muted">
                {{ mergeStatus(agent.activeRun) }}
              </span>
              <span v-if="workspaceInfo(agent.activeRun).merge?.reason" class="text-ink-muted">
                {{ workspaceInfo(agent.activeRun).merge.reason }}
              </span>
            </div>
            <div class="text-ink-muted break-all">{{ workspaceInfo(agent.activeRun).path }}</div>
          </div>
        </div>

        <div class="scroll-region flex-1 px-5 py-4 space-y-3 bg-surface">
          <div
            v-if="agent.activeRun.error"
            class="rounded-lg bg-bad text-bad-ink px-3 py-2 text-sm"
          >
            {{ agent.activeRun.error }}
          </div>
          <div v-if="!agent.calls.length" class="text-ink-muted text-sm py-4">
            该任务没有工具调用
          </div>

          <!-- 步骤卡：倒序展示（最近执行的在最上面），可折叠，参数与结果在展开区（F17） -->
          <div v-for="c in orderedCalls" :key="c.id" class="card p-3 space-y-2 text-sm">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="font-medium text-brand-ink">#{{ c.step }} {{ c.tool }}</span>
              <span class="text-xs text-ink-muted">{{
                riskText[c.risk_level] || c.risk_level
              }}</span>
              <span v-if="c.confirmed_by" class="text-xs text-ink-muted"
                >确认方式：{{ c.confirmed_by }}</span
              >
              <span v-if="c.sandbox" class="text-xs text-ok-ink">沙箱内</span>
              <span class="text-xs text-ink-muted ml-auto">{{ c.duration_ms }} ms</span>
            </div>
            <details :open="!!c.error">
              <summary class="cursor-pointer select-none text-xs text-ink-secondary">参数</summary>
              <pre
                class="mt-1.5 p-2 rounded-lg bg-subtle overflow-x-auto max-h-40 font-code text-xs"
                >{{ prettyArgs(c.args) }}</pre>
            </details>
            <div v-if="c.result" class="space-y-1">
              <div
                class="text-ink-secondary whitespace-pre-wrap text-xs"
                :class="expandedResult[c.id] ? '' : 'line-clamp-6'"
              >
                {{ c.result }}
              </div>
              <div class="flex gap-3">
                <button
                  class="text-xs text-link hover:underline"
                  @click="expandedResult[c.id] = !expandedResult[c.id]"
                >
                  {{ expandedResult[c.id] ? '收起' : '展开全部' }}
                </button>
                <button class="text-xs text-link hover:underline" @click="copyResult(c)">
                  复制
                </button>
              </div>
            </div>
            <div v-if="c.error" class="text-bad-ink text-xs flex items-start gap-1">
              <UiIcon name="warn" :size="14" class="mt-0.5 shrink-0" />
              <span class="whitespace-pre-wrap">{{ c.error }}</span>
            </div>
          </div>
        </div>
      </template>

      <!-- 空态 -->
      <div
        v-else
        class="h-full flex items-center justify-center text-ink-muted text-center bg-surface"
      >
        <div>
          <div class="text-base text-ink-secondary mb-2">在会话中开启「任务模式」发起智能任务</div>
          <div class="text-xs">只读工具自动执行；写文件 / 执行命令需逐次确认</div>
        </div>
      </div>
    </section>

    <UiDialog :open="showGraphEditor" title="编辑排队节点" @close="showGraphEditor = false">
      <div class="space-y-3">
        <label class="block">
          <span class="field-label">任务目标</span>
          <textarea
            v-model="editingGoal"
            data-testid="graph-node-goal"
            class="field-input min-h-24"
            :maxlength="16000"
          />
        </label>
        <fieldset class="space-y-2">
          <legend class="field-label">前置依赖</legend>
          <label
            v-for="node in agent.graph?.nodes || []"
            :key="node.runId"
            class="flex items-center gap-2 text-sm"
          >
            <input
              v-model="editingDeps"
              type="checkbox"
              :data-testid="`graph-dep-${node.nodeKey}`"
              :value="node.runId"
              :disabled="node.runId === editingNodeId"
              class="accent-brand-ink"
            />
            <span>{{ node.nodeKey }}</span>
            <StatusBadge :status="node.status" />
          </label>
        </fieldset>
      </div>
      <template #footer>
        <button class="btn-secondary text-sm" @click="showGraphEditor = false">取消</button>
        <button
          class="btn-primary text-sm"
          data-testid="graph-node-save"
          :disabled="!editingGoal.trim() || graphBusy"
          @click="saveGraphNode"
        >
          {{ graphBusy ? '保存中…' : '保存' }}
        </button>
      </template>
    </UiDialog>
  </div>
</template>
