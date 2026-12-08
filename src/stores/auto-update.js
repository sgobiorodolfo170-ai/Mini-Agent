import { defineStore } from 'pinia'

// 安装包自动更新状态：主进程 electron-updater 单向推送（auto-update:changed），
// 渲染层只做展示与触发，判定/下载/安装都在主进程完成。
export const useAutoUpdateStore = defineStore('autoUpdate', {
  state: () => ({
    enabled: false,
    autoDownload: false,
    phase: 'idle',
    currentVersion: '',
    version: '',
    releaseName: '',
    releaseNotes: '',
    releaseDate: null,
    progress: null,
    checkedAt: 0,
    error: null,
    busy: false
  }),
  getters: {
    available: (s) => ['available', 'downloading', 'downloaded'].includes(s.phase),
    downloading: (s) => s.phase === 'downloading',
    downloaded: (s) => s.phase === 'downloaded',
    percent: (s) => {
      const value = s.progress && Number(s.progress.percent)
      return Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : 0
    },
    // 下载失败但已经知道目标版本时也保留入口，便于重试。
    shouldShow: (s) =>
      !!s.version && ['available', 'downloading', 'downloaded', 'error'].includes(s.phase),
    statusText: (s) => {
      if (s.phase === 'checking') return '正在检查更新'
      if (s.phase === 'available') return s.autoDownload ? '准备下载' : '有新版本'
      if (s.phase === 'downloading') {
        const value = s.progress && Number(s.progress.percent)
        const percent = Number.isFinite(value) ? Math.round(value) : 0
        return `下载中 ${percent}%`
      }
      if (s.phase === 'downloaded') return '更新已就绪'
      if (s.phase === 'up-to-date') return '已是最新版本'
      if (s.phase === 'error') return '更新失败'
      if (s.phase === 'disabled') return '未启用'
      return ''
    }
  },
  actions: {
    apply(next) {
      if (!next || typeof next !== 'object') return
      this.enabled = !!next.enabled
      this.autoDownload = !!next.autoDownload
      this.phase = next.phase || 'idle'
      this.currentVersion = next.currentVersion || this.currentVersion
      this.version = next.version || ''
      this.releaseName = next.releaseName || ''
      this.releaseNotes = next.releaseNotes || ''
      this.releaseDate = next.releaseDate || null
      this.progress = next.progress || null
      this.checkedAt = next.checkedAt || 0
      this.error = next.error || null
    },
    async init() {
      if (!window.api || !window.api.autoUpdate) return
      this.apply(await window.api.autoUpdate.state())
    },
    async check(force = true) {
      if (!window.api || !window.api.autoUpdate) return
      this.busy = true
      try {
        this.apply(await window.api.autoUpdate.check({ force }))
      } finally {
        this.busy = false
      }
    },
    async download() {
      if (!window.api || !window.api.autoUpdate) return
      this.busy = true
      try {
        this.apply(await window.api.autoUpdate.download())
      } finally {
        this.busy = false
      }
    },
    async install() {
      if (!window.api || !window.api.autoUpdate) return false
      return window.api.autoUpdate.install()
    }
  }
})
