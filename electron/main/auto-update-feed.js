// E2E 专用：用本地 JSON 模拟 electron-updater 的事件序列，避免测试触网。
// 生产路径不会加载本文件；只有 MINIAGENT_AUTO_UPDATE_FEED 指向文件时才会使用。
const { EventEmitter } = require('events')

function createFeedUpdater(feed = {}) {
  const emitter = new EventEmitter()
  const info = { ...(feed.info || {}) }

  emitter.checkForUpdates = async () => {
    emitter.emit('checking-for-update')
    if (feed.available) {
      emitter.emit('update-available', info)
      return { isUpdateAvailable: true, updateInfo: info }
    }
    emitter.emit('update-not-available', info)
    return { isUpdateAvailable: false, updateInfo: info }
  }

  emitter.downloadUpdate = async () => {
    emitter.emit('download-progress', {
      percent: 40,
      transferred: 40,
      total: 100,
      bytesPerSecond: 1024
    })
    setTimeout(() => {
      emitter.emit('download-progress', {
        percent: 100,
        transferred: 100,
        total: 100,
        bytesPerSecond: 0
      })
      emitter.emit('update-downloaded', info)
    }, 30)
    return null
  }

  // E2E 不真正拉起安装器；点击「重启并安装」只验证 IPC/按钮链路。
  emitter.quitAndInstall = () => {}

  return emitter
}

module.exports = { createFeedUpdater }
