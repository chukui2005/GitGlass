import { describe, expect, it } from 'vitest'
import {
  moveRebaseEntry,
  rebaseOrderKey,
  rebasePlanChanged,
  rebaseReasonText,
  toggleRebaseFixup,
} from '../../src/rebase-plan-model.js'
import { setActiveLanguage, t } from '../../src/i18n.js'

// 交互式变基计划面的纯逻辑：顺序调整只允许在已有条目之间移动，第一条不能设为
// fixup（它没有「上一条」可以合入），「没有变化」的计划必须能被识别出来。
const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const C = 'c'.repeat(40)
const order = () => [
  { commit: A, action: 'pick' },
  { commit: B, action: 'pick' },
  { commit: C, action: 'pick' },
]

describe('interactive rebase plan model', () => {
  it('moves one entry up or down without touching the others', () => {
    expect(moveRebaseEntry(order(), 2, -1)).toEqual([
      { commit: A, action: 'pick' },
      { commit: C, action: 'pick' },
      { commit: B, action: 'pick' },
    ])
    expect(moveRebaseEntry(order(), 0, 1)).toEqual([
      { commit: B, action: 'pick' },
      { commit: A, action: 'pick' },
      { commit: C, action: 'pick' },
    ])
    // 越界不产生新顺序：界面据此禁用按钮，主进程也不接受越界请求。
    expect(moveRebaseEntry(order(), 0, -1)).toBeNull()
    expect(moveRebaseEntry(order(), 2, 1)).toBeNull()
    expect(moveRebaseEntry(null, 0, 1)).toBeNull()
    expect(moveRebaseEntry(order(), 1.5, 1)).toBeNull()
  })

  it('toggles fixup only for entries that have a previous commit', () => {
    const toggled = toggleRebaseFixup(order(), 1)
    expect(toggled?.[1]).toEqual({ commit: B, action: 'fixup' })
    expect(toggleRebaseFixup(toggled, 1)?.[1]).toEqual({ commit: B, action: 'pick' })
    // 第一条没有「上一条」，不能 fixup。
    expect(toggleRebaseFixup(order(), 0)).toBeNull()
    expect(toggleRebaseFixup(order(), 9)).toBeNull()
  })

  it('recognises a plan that changes nothing', () => {
    const natural = order()
    expect(rebasePlanChanged(order(), natural)).toBe(false)
    expect(rebasePlanChanged(moveRebaseEntry(order(), 1, -1), natural)).toBe(true)
    expect(rebasePlanChanged(toggleRebaseFixup(order(), 2), natural)).toBe(true)
    expect(rebaseOrderKey(order())).toBe(`pick:${A}|pick:${B}|pick:${C}`)
  })

  it('shows the main-process reason in the active language', () => {
    try {
      setActiveLanguage('zh-CN')
      expect(rebaseReasonText({ reason: '所选提交就是当前 HEAD；它之后没有可改写的提交。' })).toBe(
        '所选提交就是当前 HEAD；它之后没有可改写的提交。',
      )
      setActiveLanguage('en-US')
      expect(rebaseReasonText({ reason: '所选提交就是当前 HEAD；它之后没有可改写的提交。' })).toBe(
        'The selected commit is the current HEAD; there is nothing after it to rewrite.',
      )
      // 数据类原因保留原始引用名与路径。
      expect(
        rebaseReasonText({
          reason: '待改写的提交已被远程引用包含：refs/remotes/origin/main。改写会让本地分支与已发布的远程历史分叉；首版不提供这个操作，请先确认远端历史。',
        }),
      ).toContain('refs/remotes/origin/main')
      expect(t('确认改写')).toBe('Rewrite commits')
    } finally {
      setActiveLanguage('zh-CN')
    }
  })
})
