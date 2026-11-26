import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeApp, launchApp, unexpectedErrors } from './helpers'

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQ4sAAAAASUVORK5CYII=',
  'base64'
)
let ctx
let attachmentDir
let attachmentPath

beforeEach(async () => {
  ctx = await launchApp()
  attachmentDir = path.join(os.tmpdir(), 'MiniAgent', 'chat-attachments')
  fs.mkdirSync(attachmentDir, { recursive: true })
  attachmentPath = path.join(attachmentDir, `e2e-${Date.now()}.png`)
  fs.writeFileSync(attachmentPath, png)
})

afterEach(async () => {
  if (ctx) await closeApp(ctx.electronApp, ctx.mock)
  fs.rmSync(attachmentPath, { force: true })
  ctx = null
})

describe('输入框截图拖出', () => {
  it('缩略图按下鼠标时将截图文件交给系统拖拽', async () => {
    const { electronApp, win, consoleErrors } = ctx
    await win.getByTestId('nav-chat').waitFor()
    const payload = {
      dataUrl: `data:image/png;base64,${png.toString('base64')}`,
      path: attachmentPath,
      name: path.basename(attachmentPath)
    }
    await electronApp.evaluate(({ BrowserWindow }, attachment) => {
      const main = BrowserWindow.getAllWindows().find((item) =>
        item.webContents.getURL().includes('entries/main-window')
      )
      main.__dragCalls = []
      main.webContents.startDrag = (item) => {
        main.__dragCalls.push({ file: item.file, files: item.files })
      }
      main.webContents.send('chat:attachment', attachment)
    }, payload)

    await win.getByTestId('nav-chat').click()
    const image = win.getByTestId('composer-attachment-image')
    await image.waitFor()
    expect(await image.getAttribute('draggable')).toBe('false')
    expect(await image.getAttribute('title')).toContain('拖拽截图可保存')
    await image.dispatchEvent('mousedown', { button: 0 })

    await expect
      .poll(() =>
        electronApp.evaluate(({ BrowserWindow }) => {
          const main = BrowserWindow.getAllWindows().find((item) =>
            item.webContents.getURL().includes('entries/main-window')
          )
          return main.__dragCalls
        })
      )
      .toEqual([{ file: attachmentPath, files: [attachmentPath] }])
    expect(unexpectedErrors(consoleErrors)).toEqual([])
  })
})
