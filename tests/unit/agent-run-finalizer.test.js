import { describe, expect, it } from 'vitest'
import {
  applySeal,
  applyVerification,
  resolveRunStatus,
  terminalReason
} from '../../electron/main/agent/run-finalizer'

describe('resolveRunStatus', () => {
  it('turns an empty done run into an error', () => {
    const out = resolveRunStatus({ status: 'done', finalContent: '   ' })
    expect(out).toMatchObject({ status: 'error', emptyResult: true, hasDeliverable: false })
  })

  it('keeps a done run with content', () => {
    const out = resolveRunStatus({ status: 'done', finalContent: '交付' })
    expect(out).toMatchObject({ status: 'done', emptyResult: false, hasDeliverable: true })
  })

  it('lets transfer and stop win over the loop status', () => {
    expect(resolveRunStatus({ status: 'done', finalContent: 'x', transferred: true }).status).toBe(
      'transferred'
    )
    expect(resolveRunStatus({ status: 'max_steps', finalContent: 'x', stopped: true }).status).toBe(
      'stopped'
    )
  })
})

describe('applyVerification / applySeal', () => {
  it('marks a failed verification as an error with a reason', () => {
    const out = applyVerification({
      status: 'done',
      finalContent: '交付',
      verification: { status: 'failed', reason: '测试失败' }
    })
    expect(out.status).toBe('error')
    expect(out.failed).toBe(true)
    expect(out.finalContent).toContain('工作区验收失败：测试失败')
  })

  it('keeps a passed verification unchanged', () => {
    const out = applyVerification({
      status: 'done',
      finalContent: '交付',
      verification: { status: 'passed' }
    })
    expect(out).toEqual({ status: 'done', finalContent: '交付', failed: false })
  })

  it('marks a failed seal as an error with a reason', () => {
    const out = applySeal({
      status: 'done',
      finalContent: '交付',
      sealed: { status: 'failed', reason: '磁盘满' }
    })
    expect(out.status).toBe('error')
    expect(out.failed).toBe(true)
    expect(out.finalContent).toContain('成果封存失败：磁盘满')
  })

  it('does not touch a non-done run', () => {
    const out = applySeal({ status: 'stopped', finalContent: 'x', sealed: { status: 'failed' } })
    expect(out).toEqual({ status: 'stopped', finalContent: 'x', failed: false })
  })
})

describe('terminalReason', () => {
  it('prioritizes workspace failures over loop reasons', () => {
    expect(
      terminalReason({
        verificationFailed: true,
        artifactSealFailed: true,
        failureReason: 'runner_error',
        stopReason: 'user'
      })
    ).toBe('workspace_verification_failed')
    expect(terminalReason({ artifactSealFailed: true, failureReason: 'runner_error' })).toBe(
      'artifact_seal_failed'
    )
    expect(terminalReason({ failureReason: 'runner_error', stopReason: 'user' })).toBe(
      'runner_error'
    )
    expect(terminalReason({ stopReason: 'user' })).toBe('user')
    expect(terminalReason({})).toBeNull()
  })
})
