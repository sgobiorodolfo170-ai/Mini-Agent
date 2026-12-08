import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { closeApp, launchApp, unexpectedErrors } from './helpers'

// 与 e2e/updater.spec.js 相同的离线思路：MINIAGENT_AUTO_UPDATE_FEED
// 用本地 JSON 驱动 electron-updater 的事件序列，判定/UI 走真实代码。
function writeFeed(payload) {
  const file = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'miniagent-auto-feed-')),
    'feed.json'
  )
  fs.writeFileSync(file, JSON.stringify(payload), 'utf8')
  return file
}

function updateFeed() {
  return writeFeed({
    available: true,
    autoDownload: false,
    info: {
      version: '0.1.3',
      releaseName: 'Mini Agent v0.1.3',
      releaseNotes: '· 接入安装包自动更新\n· 验证下载与重启安装',
      releaseDate: '2026-12-07T00:00:00.000Z'
    }
  })
}

let ctx = null

afterEach(async () => {
  if (ctx) await closeApp(ctx.electronApp, ctx.mock)
  ctx = null
})

describe('安装包自动更新', () => {
  it('发现新版本后可下载，并出现重启安装入口', async () => {
    ctx = await launchApp({ env: { MINIAGENT_AUTO_UPDATE_FEED: updateFeed() } })
    const win = ctx.win
    await win.getByTestId('nav-chat').waitFor({ timeout: 15000 })

    const updateBtn = win.getByTestId('nav-update')
    await updateBtn.waitFor({ timeout: 15000 })
    await expect(updateBtn.getAttribute('title')).resolves.toContain('发现新版本 v0.1.3')

    await updateBtn.click()
    const dialog = win.getByRole('dialog', { name: '检查更新' })
    await dialog.getByText('发现新版本 v0.1.3').waitFor({ timeout: 10000 })
    await dialog.getByText(/接入安装包自动更新/).waitFor()
    await dialog.getByText('v0.1.3').first().waitFor()

    const downloadBtn = dialog.getByTestId('update-download')
    await downloadBtn.waitFor()
    await downloadBtn.click()

    await dialog.getByText('更新 v0.1.3 已下载').waitFor({ timeout: 10000 })
    await dialog.getByTestId('update-install').waitFor()
    await dialog.getByText(/重启应用后自动完成安装/).waitFor()
    expect(unexpectedErrors(ctx.consoleErrors)).toEqual([])
  })

  it('无安装包更新时不显示更新入口', async () => {
    const feed = writeFeed({
      available: false,
      autoDownload: false,
      info: { version: '0.1.2' }
    })
    ctx = await launchApp({ env: { MINIAGENT_AUTO_UPDATE_FEED: feed } })
    const win = ctx.win
    await win.getByTestId('nav-chat').waitFor({ timeout: 15000 })
    // 启动 3s 后才首查，留足窗口确认不是「尚未检查」
    await win.waitForTimeout(4500)
    expect(await win.getByTestId('nav-update').count()).toBe(0)
    expect(unexpectedErrors(ctx.consoleErrors)).toEqual([])
  })
})
