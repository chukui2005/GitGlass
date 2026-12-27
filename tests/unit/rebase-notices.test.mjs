import { describe, expect, it } from 'vitest'
import {
  GENERIC_GIT_FAILURE,
  operationInProgressNotice,
  rebaseNotice,
} from '../../src/user-notices.js'
import '../support/english-catalog.mjs'
import { setActiveLanguage, translate } from '../../src/i18n.js'
import rebaseService from '../../electron/interactive-rebase-service.cjs'

// 变基的反馈与「仓库正在进行变基」的常驻横幅：两者都只在终端恢复，因此必须说清
// 真实命令；Git 的原始 stderr 不能透传到通知里。
describe('rebase notices', () => {
  it('reports a verified rewrite with the kept commit count', () => {
    expect(rebaseNotice({ outcome: 'rebased', verification: { ok: true, expected: ['a', 'b'] } })).toEqual({
      type: 'success',
      text: '已按计划改写 {count} 个提交。',
      params: { count: 2 },
    })
    expect(rebaseNotice({ outcome: 'rebased', verification: { ok: true, expected: ['a'] } })).toEqual({
      type: 'success',
      text: '已按计划改写 1 个提交。',
    })
    expect(rebaseNotice({ outcome: 'rebased', verification: null })).toEqual({
      type: 'success',
      text: '已按计划改写提交。',
    })
  })

  it('names the real terminal commands for a conflict or a stopped rebase', () => {
    const conflict = rebaseNotice({ outcome: 'conflict' })
    expect(conflict.type).toBe('error')
    expect(conflict.text).toContain('git rebase --continue')
    expect(conflict.text).toContain('git rebase --abort')

    const stopped = rebaseNotice({ outcome: 'stopped' })
    expect(stopped.text).toContain('git rebase --continue')
    expect(stopped.text).toContain('git rebase --skip')
    expect(stopped.text).toContain('git rebase --abort')

    // 仓库状态横幅同样给出三种真实恢复方式。
    const banner = operationInProgressNotice('rebase')
    expect(banner.type).toBe('error')
    expect(banner.text).toContain('git rebase --continue')
    expect(banner.text).toContain('git rebase --skip')
    expect(banner.text).toContain('git rebase --abort')
  })

  it('separates a git am conflict from a rebase in the status banner', () => {
    // `git am` 与 `git rebase --apply` 共用 rebase-apply，但恢复命令不同。
    const am = operationInProgressNotice('am')
    expect(am.type).toBe('error')
    expect(am.text).toContain('git am --continue')
    expect(am.text).toContain('git am --skip')
    expect(am.text).toContain('git am --abort')
    expect(am.text).not.toContain('git rebase')
    // 普通变基仍然只说 rebase 命令。
    expect(operationInProgressNotice('rebase').text).not.toContain('git am')
  })

  it('keeps a local rejection and an unconfirmed result distinguishable', () => {
    const rejected = rebaseNotice({ execution: { rejected: true, userMessage: '这份预览已过期，请重新预览后再执行。' } })
    expect(rejected.text).toContain('本地校验拒绝，未执行 Git 命令。')
    expect(rejected.text).toContain('这份预览已过期，请重新预览后再执行。')

    const unconfirmed = rebaseNotice({ outcome: 'unconfirmed', reason: '变基已执行，但无法完整读取当前状态。' })
    expect(unconfirmed).toMatchObject({ type: 'error', unconfirmed: true, text: '变基已执行，但无法完整读取当前状态。' })
  })

  it('never falls back to raw Git output', () => {
    expect(rebaseNotice({ outcome: 'failed' })).toEqual({ type: 'error', text: GENERIC_GIT_FAILURE })
    expect(rebaseNotice({ outcome: 'unchanged' }).text).toBe('顺序与操作和原历史一致，Git 没有改写任何提交。')
  })

  it('translates the notices into English', () => {
    try {
      expect(translate('en-US', '已按计划改写 {count} 个提交。', { count: 3 })).toBe('Rewrote 3 commits as planned.')
      expect(translate('en-US', '已按计划改写 1 个提交。')).toBe('Rewrote 1 commit as planned.')
      expect(translate('en-US', operationInProgressNotice('rebase').text)).toContain('git rebase --continue')
      expect(translate('en-US', rebaseNotice({ outcome: 'conflict' }).text)).toContain('git rebase --abort')
      const refusal = (reason) => translate('en-US', rebaseNotice({ outcome: 'refused', reason }).text)
      expect(refusal(rebaseService.REFUSED_CHECK_REASON)).toContain('could not check the local files')
      expect(refusal(rebaseService.REFUSED_FILES_REASON)).toContain('ignored files or symbolic links')
    } finally {
      setActiveLanguage('zh-CN')
    }
  })
})
