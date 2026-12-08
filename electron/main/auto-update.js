// 安装包自动更新：electron-updater 的状态机封装。
// 与 updater.js（GitHub 提交对比提醒）分离：这里只负责 Release 安装包，
// 判定、下载与安装都交给 electron-updater，主进程只做状态归一化与广播。
//
// 设计要点：
// - updater 通过参数注入，单测可用 EventEmitter 替身，不依赖 Electron；
// - 生产环境 autoDownload=true，发现新版本后后台下载，下载完成由用户确认重启；
// - 开发/测试环境不启动，避免 electron-updater 找不到 app-update.yml 直接报错。

const CHECK_TTL_MS = 6 * 60 * 60 * 1000
const START_DELAY_MS = 3000
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

function emptyState(currentVersion = '') {
  return {
    enabled: false,
    autoDownload: false,
    phase: 'idle',
    currentVersion: currentVersion || '',
    version: '',
    releaseName: '',
    releaseNotes: '',
    releaseDate: null,
    progress: null,
    checkedAt: 0,
    error: null
  }
}

// electron-updater 的 releaseNotes 可能是字符串、数组（每项带 version/note）或空。
function normalizeReleaseNotes(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === 'string') return item
        if (item && typeof item.note === 'string') return item.note
        return ''
      })
      .filter(Boolean)
      .join('\n\n')
  }
  return ''
}

function normalizeProgress(input) {
  const raw = input || {}
  const percent = Number(raw.percent)
  return {
    percent: Number.isFinite(percent)
      ? Math.max(0, Math.min(100, Math.round(percent * 10) / 10))
      : 0,
    transferred: Number(raw.transferred) || 0,
    total: Number(raw.total) || 0,
    bytesPerSecond: Number(raw.bytesPerSecond) || 0
  }
}

function errorText(error) {
  if (!error) return '未知错误'
  return String((error && error.message) || error) || '未知错误'
}

function createAutoUpdateService(options = {}) {
  const {
    updater = null,
    currentVersion = '',
    onState = null,
    now = Date.now,
    ttlMs = CHECK_TTL_MS,
    startDelayMs = START_DELAY_MS,
    intervalMs = CHECK_INTERVAL_MS,
    progressThrottleMs = 1000,
    autoDownload = false,
    enabled = true
  } = options

  let state = {
    ...emptyState(currentVersion),
    enabled: !!enabled,
    autoDownload: !!autoDownload,
    phase: enabled ? 'idle' : 'disabled'
  }
  let pending = null
  let kick = null
  let timer = null
  let stopped = false
  let wired = false
  let lastProgressAt = 0
  const listeners = []

  function publish(patch) {
    state = { ...state, ...patch }
    if (typeof onState === 'function') {
      try {
        onState(state)
      } catch {
        /* 广播失败不影响更新流程 */
      }
    }
    return state
  }

  function publishError(error) {
    return publish({
      phase: 'error',
      error: errorText(error),
      checkedAt: now(),
      progress: null
    })
  }

  function wire() {
    if (wired || !updater || typeof updater.on !== 'function') return
    wired = true
    const bind = (event, handler) => {
      updater.on(event, handler)
      listeners.push([event, handler])
    }

    bind('checking-for-update', () => {
      publish({ phase: 'checking', error: null })
    })

    bind('update-available', (info) => {
      const next = info || {}
      lastProgressAt = 0
      publish({
        phase: 'available',
        version: next.version || '',
        releaseName: next.releaseName || '',
        releaseNotes: normalizeReleaseNotes(next.releaseNotes),
        releaseDate: next.releaseDate || null,
        checkedAt: now(),
        error: null,
        progress: null
      })
    })

    bind('update-not-available', (info) => {
      publish({
        phase: 'up-to-date',
        version: (info && info.version) || state.version || '',
        checkedAt: now(),
        error: null,
        progress: null
      })
    })

    bind('download-progress', (progress) => {
      const at = now()
      const next = normalizeProgress(progress)
      // 进度事件很密集，按 1s 节流（事件中枢会落日志）；100% 必须发出去，避免停在 99%。
      if (
        progressThrottleMs > 0 &&
        next.percent < 100 &&
        lastProgressAt &&
        at - lastProgressAt < progressThrottleMs
      ) {
        return
      }
      lastProgressAt = at
      publish({ phase: 'downloading', progress: next, error: null })
    })

    bind('update-downloaded', (info) => {
      const next = info || {}
      const previous = state.progress || {}
      publish({
        phase: 'downloaded',
        version: next.version || state.version,
        releaseName: next.releaseName || state.releaseName,
        releaseNotes: normalizeReleaseNotes(next.releaseNotes) || state.releaseNotes,
        releaseDate: next.releaseDate || state.releaseDate,
        progress: {
          ...previous,
          percent: 100,
          transferred: previous.total || previous.transferred || 0,
          bytesPerSecond: 0
        },
        checkedAt: now(),
        error: null
      })
    })

    bind('error', (error) => publishError(error))
  }

  function check({ force = false } = {}) {
    if (!state.enabled || !updater) return Promise.resolve(state)
    // 下载中/已下载时检查没有意义，还会把「可安装」状态冲掉。
    if (state.phase === 'downloading' || state.phase === 'downloaded') return Promise.resolve(state)
    if (pending) return pending
    if (!force && state.phase !== 'error' && state.checkedAt && now() - state.checkedAt < ttlMs) {
      return Promise.resolve(state)
    }

    publish({ phase: 'checking', error: null })
    pending = Promise.resolve()
      .then(() => updater.checkForUpdates())
      .then((result) => {
        // 真实 electron-updater 会先发事件；这里兜底只处理「没有事件」的替身。
        if (state.phase === 'checking') {
          if (result && result.isUpdateAvailable && result.updateInfo) {
            const info = result.updateInfo
            publish({
              phase: 'available',
              version: info.version || '',
              releaseName: info.releaseName || '',
              releaseNotes: normalizeReleaseNotes(info.releaseNotes),
              releaseDate: info.releaseDate || null,
              checkedAt: now(),
              error: null,
              progress: null
            })
          } else {
            publish({
              phase: 'up-to-date',
              version:
                (result && result.updateInfo && result.updateInfo.version) || state.version || '',
              checkedAt: now(),
              error: null,
              progress: null
            })
          }
        }
        return state
      })
      .catch((error) => publishError(error))
      .finally(() => {
        pending = null
      })
    return pending
  }

  // 手动下载：立即返回当前状态，实际进度通过 download-progress 事件推送。
  // autoDownload=true 时 electron-updater 会自动下载，界面不应再调用这里。
  function download() {
    if (!state.enabled || !updater || !state.version) return Promise.resolve(state)
    if (state.phase === 'downloading' || state.phase === 'downloaded') return Promise.resolve(state)
    if (state.phase !== 'available' && state.phase !== 'error') return Promise.resolve(state)

    lastProgressAt = 0
    publish({
      phase: 'downloading',
      error: null,
      progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 }
    })
    Promise.resolve()
      .then(() => updater.downloadUpdate())
      .catch((error) => publishError(error))
    return Promise.resolve(state)
  }

  function install() {
    if (!state.enabled || !updater || typeof updater.quitAndInstall !== 'function') return false
    if (state.phase !== 'downloaded') return false
    try {
      // 静默安装并重启；安装器由 electron-updater 先拉起，再触发 app.quit()。
      updater.quitAndInstall(true, true)
      return true
    } catch (error) {
      publishError(error)
      return false
    }
  }

  function start({ delayMs = startDelayMs, interval = intervalMs } = {}) {
    if (!state.enabled || !updater || timer || stopped) return
    kick = setTimeout(() => {
      kick = null
      if (!stopped) void check()
    }, delayMs)
    if (kick.unref) kick.unref()
    timer = setInterval(() => {
      if (!stopped) void check({ force: true })
    }, interval)
    if (timer.unref) timer.unref()
  }

  function stop() {
    stopped = true
    if (kick) clearTimeout(kick)
    if (timer) clearInterval(timer)
    kick = null
    timer = null
  }

  function dispose() {
    stop()
    for (const [event, handler] of listeners) {
      if (updater && typeof updater.removeListener === 'function') {
        updater.removeListener(event, handler)
      }
    }
    listeners.length = 0
    wired = false
  }

  if (enabled) wire()

  return {
    check,
    download,
    install,
    start,
    stop,
    dispose,
    getState: () => state
  }
}

let instance = null

function initAutoUpdate(opts = {}) {
  if (instance) instance.dispose()
  instance = createAutoUpdateService(opts)
  return instance
}

function getAutoUpdate() {
  return instance
}

function stopAutoUpdate() {
  if (instance) instance.stop()
}

module.exports = {
  CHECK_TTL_MS,
  START_DELAY_MS,
  CHECK_INTERVAL_MS,
  emptyState,
  normalizeReleaseNotes,
  normalizeProgress,
  errorText,
  createAutoUpdateService,
  initAutoUpdate,
  getAutoUpdate,
  stopAutoUpdate
}
