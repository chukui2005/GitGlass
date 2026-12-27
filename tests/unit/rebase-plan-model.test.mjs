import { describe, expect, it } from 'vitest'
import {
  moveRebaseEntry,
  rebaseOrderKey,
  rebasePlanChanged,
  rebaseReasonText,
  toggleRebaseFixup,
} from '../../src/rebase-plan-model.js'
import '../support/english-catalog.mjs'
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

  it('refuses a move that would put a fixup in the first position', () => {
    // [pick A, fixup B, pick C]：把 A 下移会让 fixup B 排到第一位，它就没有可合入的提交。
    const withFixup = [
      { commit: A, action: 'pick' },
      { commit: B, action: 'fixup' },
      { commit: C, action: 'pick' },
    ]
    expect(moveRebaseEntry(withFixup, 0, 1)).toBeNull()
    // 同一个数组的其他合法移动仍然可以。
    expect(moveRebaseEntry(withFixup, 2, -1)).toEqual([
      { commit: A, action: 'pick' },
      { commit: C, action: 'pick' },
      { commit: B, action: 'fixup' },
    ])
    // 没有 fixup 时，下移第一条仍然合法。
    expect(moveRebaseEntry(order(), 0, 1)?.[0]).toEqual({ commit: B, action: 'pick' })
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

  it('renders structured path protection reasons in English and keeps paths verbatim', () => {
    try {
      setActiveLanguage('en-US')
      const collision = rebaseReasonText({
        reasonCode: 'ignored-path-collision',
        reasonParams: { paths: ['old.txt', 'dest/new.txt'] },
      })
      expect(collision).toBe(
        'The rebase would overwrite or delete ignored local files or symbolic links: old.txt、dest/new.txt. GitGlass will not touch them; back them up or remove them first.',
      )
      // 路径逐字保留：中文路径、空格与点号都不翻译。
      expect(rebaseReasonText({ reasonCode: 'ignored-path-collision', reasonParams: { paths: ['文档/说明 文档.md'] } })).toContain(
        '文档/说明 文档.md',
      )
      // 读不到路径的权限问题走同一套「外层翻译、路径原样」约定。
      const unreadable = rebaseReasonText({
        reasonCode: 'ignored-path-unreadable',
        reasonParams: {
          issues: [
            { cause: 'symlink-parent', path: 'dir with space/file.txt', ancestor: 'dir with space' },
            { cause: 'not-directory', path: 'blocker/child.txt', ancestor: 'blocker' },
            { cause: 'unreadable', path: 'locked/file.txt', code: 'EACCES' },
          ],
        },
      })
      expect(unreadable).toContain('dir with space/file.txt')
      expect(unreadable).toContain('blocker/child.txt')
      expect(unreadable).toContain('locked/file.txt')
      expect(unreadable).toContain('EACCES')
      expect(unreadable).not.toMatch(/[\u3400-\u9fff]/)
    } finally {
      setActiveLanguage('zh-CN')
    }
  })
})
