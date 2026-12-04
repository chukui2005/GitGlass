import { describe, expect, it } from 'vitest'
import { cherryPickNotice, operationFinishedNotice, operationInProgressNotice } from '../../src/user-notices.js'

describe('in-progress operation copy', () => {
  it('points a merge at the in-app conflict panel instead of the terminal', () => {
    // v0.6.11：合并可以在 GitGlass 里继续或中止，所以文案不再让用户去终端。
    expect(operationInProgressNotice('merge')).toEqual({
      type: 'error',
      text: '仓库正在进行合并；请在冲突面板解决冲突后继续或中止。',
    })
    expect(operationInProgressNotice('merge').text).not.toContain('git merge --abort')
  })

  it('names the operations that still have to be finished in the terminal', () => {
    expect(operationInProgressNotice('rebase').text).toContain('变基')
    expect(operationInProgressNotice('rebase').text).toContain('git rebase --abort')
    expect(operationInProgressNotice('cherry-pick').text).toContain('遴选提交')
    expect(operationInProgressNotice('cherry-pick').text).toContain('git cherry-pick --abort')
    expect(operationInProgressNotice('revert').text).toContain('回滚提交')
    expect(operationInProgressNotice('revert').text).toContain('git revert --abort')
  })

  it('has no notice when the repository is normal', () => {
    expect(operationInProgressNotice(null)).toBeNull()
    expect(operationInProgressNotice(undefined)).toBeNull()
  })

  it('confirms when the repository is back to normal', () => {
    expect(operationFinishedNotice()).toEqual({ type: 'success', text: '仓库已回到正常状态。' })
  })

  it('keeps a structured cherry-pick reason and the unconfirmed marker', () => {
    const reasonParams = { issues: [{ cause: 'unreadable', path: 'locked/file.txt', code: 'EACCES' }] }
    expect(cherryPickNotice({
      outcome: 'failed',
      reason: '中文兜底原因',
      reasonCode: 'target-path-unreadable',
      reasonParams,
    })).toMatchObject({
      type: 'error',
      text: '中文兜底原因',
      reasonCode: 'target-path-unreadable',
      reasonParams,
    })
    expect(cherryPickNotice({ outcome: 'unconfirmed', reason: '遴选已执行，但结果无法确认。' })).toMatchObject({
      type: 'error',
      unconfirmed: true,
    })
  })
})
