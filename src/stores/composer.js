import { defineStore } from 'pinia'

// 会话草稿：每个会话的输入框内容独立保存，切换会话时互不影响。
// 读写都走同步的 localStorage（键按会话 id 隔离），崩溃/误关后仍能恢复；
// 内存中的 drafts 只是当次运行的缓存。
const DRAFT_PREFIX = 'miniagent.composerDraft:'

function storage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function readDraft(id) {
  if (!id) return ''
  try {
    const ls = storage()
    return (ls && ls.getItem(DRAFT_PREFIX + id)) || ''
  } catch {
    return ''
  }
}

function writeDraft(id, text) {
  if (!id) return
  try {
    const ls = storage()
    if (!ls) return
    if (text) ls.setItem(DRAFT_PREFIX + id, text)
    else ls.removeItem(DRAFT_PREFIX + id)
  } catch {
    // 存储不可用或已满时退化为内存草稿，不阻断输入
  }
}

export const useComposerStore = defineStore('composer', {
  state: () => ({
    text: '',
    focusRevision: 0,
    // 当前输入框归属的会话；null 表示尚未选中会话
    activeId: null,
    // 本次运行内的草稿缓存：切换会话时无需回读存储
    drafts: {}
  }),
  actions: {
    draftOf(id) {
      if (!id) return ''
      if (Object.prototype.hasOwnProperty.call(this.drafts, id)) return this.drafts[id]
      const saved = readDraft(id)
      this.drafts[id] = saved
      return saved
    },
    // 切换会话：先暂存旧会话的输入，再显示目标会话自己的草稿（没有则为空）。
    setActive(id) {
      const next = id || null
      if (next === this.activeId) return
      const prev = this.activeId
      if (prev) {
        this.drafts[prev] = this.text
        writeDraft(prev, this.text)
      }
      // 未归属会话时输入的文本，带到即将打开的会话，避免新建会话时丢字
      if (!prev && next && this.text && !this.draftOf(next)) {
        this.drafts[next] = this.text
        writeDraft(next, this.text)
      }
      this.activeId = next
      this.text = next ? this.draftOf(next) : ''
    },
    // 输入变化：同步更新当前会话的草稿并立即落盘
    setText(value) {
      this.text = String(value == null ? '' : value)
      if (!this.activeId) return
      this.drafts[this.activeId] = this.text
      writeDraft(this.activeId, this.text)
    },
    append(text) {
      const value = String(text || '').trim()
      if (!value) return
      const base = this.text.trimEnd()
      this.setText(base ? `${base}\n\n${value}` : value)
      this.focusRevision += 1
    },
    clear() {
      this.setText('')
    },
    // 发送失败回填：默认合并到当前输入框；指定了原会话而用户已切走时，
    // 写回原会话的草稿，不能串到别的会话里。
    restoreSent(content, id = this.activeId) {
      if (!id || id === this.activeId) {
        const draft = this.text.trim()
        this.setText(draft ? `${content}\n\n${draft}` : content)
        return
      }
      const existing = (this.draftOf(id) || '').trim()
      this.drafts[id] = existing ? `${content}\n\n${existing}` : content
      writeDraft(id, this.drafts[id])
    },
    // 会话删除后清理其草稿，避免残留内容在切回时出现
    dropDraft(id) {
      if (!id) return
      delete this.drafts[id]
      writeDraft(id, '')
      if (this.activeId === id) {
        this.activeId = null
        this.text = ''
      }
    }
  }
})
