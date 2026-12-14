// Agent 轮次的「继续对话」入口：重新生成 / 编辑重发。
//
// 普通会话的继续操作只做一次流式补全；Agent 轮次不同：它带着项目工作目录、
// 项目指令、工具与权限。若用普通聊天路径重发，模型会像独立会话一样回答，
// 例如在项目会话里说「项目分析」却回复“没有可分析的项目”。
// 因此这里先识别该轮是否由 Agent 发起，是则回到 Agent 链路，否则保持原网关行为。

function parseMeta(raw) {
  if (!raw) return {}
  if (typeof raw === 'object') return raw
  try {
    return JSON.parse(raw) || {}
  } catch {
    return {}
  }
}

// 新消息在 meta.agent 上留标记；旧数据没有标记时，用 Run 的用户消息外键兜底。
function isAgentTurn(db, userMsg) {
  if (!userMsg || userMsg.role !== 'user') return false
  if (parseMeta(userMsg.meta).agent) return true
  return !!db.prepare('SELECT 1 FROM agent_runs WHERE user_message_id=? LIMIT 1').get(userMsg.id)
}

function createContinueTurn({ dbm, repos, agent, gateway }) {
  // 先确认有可用模型再删历史：registerRuns 失败时不能让这一轮消息凭空消失。
  function assertModelReady(db, conversationId) {
    if (typeof gateway.resolveModel !== 'function') return
    const { provider, model } = gateway.resolveModel(db, conversationId)
    if (!provider || !model) throw new Error('未配置模型服务或模型')
  }

  function agentOptions(conv, userMsg, goal) {
    const meta = parseMeta(userMsg.meta)
    return {
      conversationId: conv.id,
      goal,
      permission: conv.permission || 'confirm',
      cluster: false,
      kbIds: Array.isArray(meta.kbIds) ? meta.kbIds : []
    }
  }

  // 重新生成：Agent 轮次从最后一条用户消息起整轮重跑，重建工具调用与回复；
  // 普通轮次仍由网关删除末条回答后重答。
  async function regenerate(conversationId) {
    const db = dbm.get()
    const conv = repos.getConversation(db, conversationId)
    if (!conv) throw new Error('会话不存在')
    const rows = repos.listMessages(db, conversationId)
    const lastAssistant = [...rows].reverse().find((m) => m.role === 'assistant')
    if (!lastAssistant) throw new Error('没有可重新生成的回复')
    const lastUser = [...rows]
      .reverse()
      .find((m) => m.role === 'user' && m.seq <= lastAssistant.seq)
    if (lastUser && isAgentTurn(db, lastUser)) {
      repos.assertNoActiveRun(db, conversationId)
      assertModelReady(db, conversationId)
      // 先中止该会话在途的普通聊天流，避免旧流继续写入已软删的消息。
      if (typeof gateway.abortStreamsOf === 'function')
        gateway.abortStreamsOf(conversationId, 'agent-regenerate')
      repos.softDeleteMessagesFrom(db, conversationId, lastUser.seq)
      return agent.startAgentRun(agentOptions(conv, lastUser, lastUser.content))
    }
    return gateway.regenerate(conversationId)
  }

  // 编辑重发：Agent 轮次同样整轮重跑（新内容作为新的用户消息）。
  async function editResend({ msgId, content }) {
    const db = dbm.get()
    const msg = repos.getMessage(db, msgId)
    if (!msg) throw new Error('消息不存在')
    const conv = repos.getConversation(db, msg.conversationId)
    if (!conv) throw new Error('会话不存在')
    if (isAgentTurn(db, msg)) {
      const text = String(content == null ? '' : content)
      if (!text.trim()) throw new Error('消息内容不能为空')
      repos.assertNoActiveRun(db, msg.conversationId)
      assertModelReady(db, msg.conversationId)
      if (typeof gateway.abortStreamsOf === 'function')
        gateway.abortStreamsOf(msg.conversationId, 'agent-edit-resend')
      repos.softDeleteMessagesFrom(db, msg.conversationId, msg.seq)
      return agent.startAgentRun(agentOptions(conv, msg, text))
    }
    return gateway.editResend({ msgId, content })
  }

  return { regenerate, editResend }
}

module.exports = { createContinueTurn, isAgentTurn }
