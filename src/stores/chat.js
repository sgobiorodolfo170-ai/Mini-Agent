import { defineStore } from 'pinia'
import { plain } from '../common/plain'

export const useChatStore = defineStore('chat', {
  state: () => ({
    conversations: [],
    activeId: null,
    messages: [],
    selectedKbIds: [],
    permission: 'autonomous',
    // Agent 集群：允许一次派发多个子 Agent 并行处理
    agentCluster: false,
    // 搜索筛选与完整会话数据分开存放：activeConv 始终从完整列表取值（F03）
    filterQuery: '',
    filterIds: [],
    messageSearch: {
      query: '',
      results: [],
      nextCursor: null,
      loading: false,
      error: ''
    }
  }),
  getters: {
    agentMode() {
      return true
    },
    activeConv(state) {
      return state.conversations.find((c) => c.id === state.activeId) || null
    },
    hasStreaming(state) {
      return state.messages.some((m) => ['streaming', 'pending'].includes(m.status))
    },
    filtering(state) {
      return !!state.filterQuery
    },
    visibleConversations(state) {
      if (!state.filterQuery) return state.conversations
      const ids = state.filterIds
      return state.conversations.filter((c) => ids.includes(c.id))
    }
  },
  actions: {
    async loadConversations() {
      this.conversations = await window.api.conversations.list()
      // 列表异步刷新时保留筛选条件并重跑匹配（F03：事件刷新不重置筛选）
      if (this.filterQuery) await this.applyFilter(this.filterQuery)
    },
    // 后端 searchConversations 返回会话对象数组（不是 id 数组），这里按对象契约处理
    async setFilter(q) {
      const query = (q || '').trim()
      this.filterQuery = query
      if (!query) {
        this.filterIds = []
        return
      }
      await this.applyFilter(query)
    },
    async applyFilter(query) {
      const rows = await window.api.conversations.search(query)
      this.filterIds = rows.map((r) => r.id)
    },
    async searchMessages(query, cursor = 0, append = false) {
      const text = String(query || '').trim()
      this.messageSearch.query = text
      this.messageSearch.loading = true
      this.messageSearch.error = ''
      try {
        const result = await window.api.chat.searchMessages({ query: text, cursor, limit: 50 })
        this.messageSearch.results = append
          ? [...this.messageSearch.results, ...result.results]
          : result.results
        this.messageSearch.nextCursor = result.nextCursor
        return result
      } catch (error) {
        this.messageSearch.error = String(error?.message || error)
        throw error
      } finally {
        this.messageSearch.loading = false
      }
    },
    clearMessageSearch() {
      this.messageSearch.query = ''
      this.messageSearch.results = []
      this.messageSearch.nextCursor = null
      this.messageSearch.loading = false
      this.messageSearch.error = ''
    },
    async select(id) {
      this.activeId = id
      this.messages = await window.api.conversations.messages(id)
      // 会话级权限记忆：切回会话恢复上次的权限级别；未识别取值按 confirm 处理（不放大）
      const conv = this.conversations.find((c) => c.id === id)
      const p = conv && conv.permission
      this.permission = ['plan', 'confirm', 'autonomous', 'full'].includes(p) ? p : 'confirm'
      if (this.permission === 'plan' || this.permission === 'confirm') this.agentCluster = false
    },
    async create(opts = {}) {
      // 无活动会话时把当前选中的权限带给新会话，首次发送不丢模式（落地方案 §5.7）；
      // 已有活动会话时不传，新会话取后端默认值（autonomous），不隐式继承上一个会话的权限
      const payload =
        this.activeId || opts.permission !== undefined
          ? opts
          : { ...opts, permission: this.permission }
      const c = await window.api.conversations.create(plain(payload))
      await this.loadConversations()
      await this.select(c.id)
      return c
    },
    async updateConv(id, patch) {
      const c = await window.api.conversations.update({ id, patch: plain(patch) })
      const i = this.conversations.findIndex((x) => x.id === id)
      if (i >= 0 && c) this.conversations[i] = c
    },
    // 切换权限级别并按会话持久化（乐观更新；持久化失败静默，切回会话自然回滚）
    async setPermission(id) {
      if (!['plan', 'confirm', 'autonomous', 'full'].includes(id)) return
      this.permission = id
      if (!this.activeId) return
      try {
        await this.updateConv(this.activeId, { permission: id })
      } catch {
        // 持久化失败不阻断 UI
      }
    },
    async removeConv(id) {
      await window.api.conversations.remove(id)
      this.conversations = this.conversations.filter((c) => c.id !== id)
      if (this.activeId === id) {
        this.activeId = null
        this.messages = []
      }
    },
    async send(content, attachments = []) {
      if (!this.activeId) await this.create()
      // Agent 运行不支持附件，截图与选中文字仍通过普通对话路径传递。
      if (attachments.length) {
        return window.api.chat.send({
          conversationId: this.activeId,
          content,
          kbIds: [...this.selectedKbIds],
          attachments: plain(attachments)
        })
      }
      return window.api.agent.run({
        conversationId: this.activeId,
        goal: content,
        permission: this.permission,
        cluster: this.agentCluster,
        kbIds: [...this.selectedKbIds]
      })
    },
    stop(msgId) {
      return window.api.chat.stop(msgId)
    },
    regenerate() {
      if (!this.activeId) return
      // 后端会软删最后一条 assistant；本地同步移除，避免旧回复残留
      for (let i = this.messages.length - 1; i >= 0; i--) {
        if (this.messages[i].role === 'assistant') {
          this.messages.splice(i, 1)
          break
        }
      }
      return window.api.chat.regenerate(this.activeId)
    },
    editResend(msgId, content) {
      const idx = this.messages.findIndex((x) => x.id === msgId)
      if (idx >= 0) this.messages = this.messages.slice(0, idx + 1)
      return window.api.chat.editResend({ msgId, content })
    },
    async deleteMessage(msgId) {
      await window.api.chat.deleteMessage(msgId)
      // 本地同步移除（对齐 regenerate 的即时反馈），后端广播会兜底其他窗口
      this.messages = this.messages.filter((m) => m.id !== msgId)
      return true
    },
    upsert(m) {
      if (!m) return
      const i = this.messages.findIndex((x) => x.id === m.id)
      if (i >= 0) this.messages[i] = m
      else this.messages.push(m)
    },
    handleEvent(ev) {
      // 事件按会话分流：broadcast 会推给所有窗口，非当前会话的高频事件
      // （尤其逐 token 的 delta）必须在入口丢弃，否则每个 token 都要拉一次会话列表。
      const evConv = ev.conversationId || null
      if (ev.type === 'snapshot') {
        if (evConv === this.activeId) {
          for (const m of ev.messages || []) this.upsert(m)
        }
        this.loadConversations()
        return
      }
      if (ev.type === 'messageDeleted') {
        if (!evConv || evConv === this.activeId) {
          this.messages = this.messages.filter((m) => m.id !== ev.msgId)
        }
        return
      }
      // 自动命名完成：标题来自主进程异步生成，这里刷新列表让新标题立即可见
      if (ev.type === 'conversationRenamed') {
        this.loadConversations()
        return
      }
      if (evConv && evConv !== this.activeId) return
      const m = this.messages.find((x) => x.id === ev.msgId)
      if (!m) {
        // 只对终态事件兜底刷新；delta 丢一条不值得触发整表查询
        if (ev.type !== 'delta') this.loadConversations()
        return
      }
      if (ev.type === 'delta') {
        m.content += ev.delta
        m.status = 'streaming'
      } else if (ev.type === 'done') {
        m.content = ev.content
        m.status = ev.status || 'done'
        if (ev.meta) m.meta = ev.meta
      } else if (ev.type === 'stopped') {
        m.status = ev.status || 'stopped'
        if (typeof ev.content === 'string') m.content = ev.content
      } else if (ev.type === 'error') {
        m.status = 'error'
      }
    }
  }
})
