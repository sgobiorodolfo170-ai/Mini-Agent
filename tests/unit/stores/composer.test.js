// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useComposerStore } from '../../../src/stores/composer'

let composer

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
  composer = useComposerStore()
})

describe('composer draft store', () => {
  it('appends browser context without discarding the existing draft', () => {
    composer.text = '已有草稿'
    composer.append('网页元素上下文')

    expect(composer.text).toBe('已有草稿\n\n网页元素上下文')
    expect(composer.focusRevision).toBe(1)
  })

  it('ignores blank context and clears after a successful send', () => {
    composer.append('   ')
    expect(composer.text).toBe('')
    composer.text = '待发送'
    composer.clear()
    expect(composer.text).toBe('')
  })

  it('merges sent content with input added while the request was in flight', () => {
    composer.text = '发送期间新增'
    composer.restoreSent('发送前内容')
    expect(composer.text).toBe('发送前内容\n\n发送期间新增')

    composer.clear()
    composer.restoreSent('发送前内容')
    expect(composer.text).toBe('发送前内容')
  })

  it('keeps drafts isolated per conversation and restores them on switch', () => {
    composer.setActive('conv-a')
    composer.setText('A 的草稿')

    composer.setActive('conv-b')
    expect(composer.text).toBe('')
    composer.setText('B 的草稿')

    composer.setActive('conv-a')
    expect(composer.text).toBe('A 的草稿')

    composer.setActive('conv-b')
    expect(composer.text).toBe('B 的草稿')
  })

  it('drops a conversation draft after a successful send', () => {
    composer.setActive('conv-a')
    composer.setText('待发送')
    composer.clear()

    composer.setActive('conv-b')
    composer.setActive('conv-a')
    expect(composer.text).toBe('')
  })

  it('persists drafts and restores them after a reload', () => {
    composer.setActive('conv-a')
    composer.setText('持久化草稿')

    // 模拟应用重启：新的 pinia 实例，只能从存储里恢复
    setActivePinia(createPinia())
    const reopened = useComposerStore()
    reopened.setActive('conv-a')
    expect(reopened.text).toBe('持久化草稿')

    reopened.setActive('conv-b')
    expect(reopened.text).toBe('')
  })

  it('restores a failed send into its original conversation after switching away', () => {
    composer.setActive('conv-a')
    composer.setText('发送期间新增')
    composer.setActive('conv-b')
    composer.setText('B 的草稿')

    composer.restoreSent('发送前内容', 'conv-a')

    expect(composer.text).toBe('B 的草稿')
    composer.setActive('conv-a')
    expect(composer.text).toBe('发送前内容\n\n发送期间新增')
  })

  it('cleans a deleted conversation draft', () => {
    composer.setActive('conv-a')
    composer.setText('会被清理')
    composer.dropDraft('conv-a')

    expect(composer.text).toBe('')
    composer.setActive('conv-a')
    expect(composer.text).toBe('')
  })
})
