import '../support/english-catalog.mjs'
import { hasChinese, setActiveLanguage } from "../../src/i18n.js";
import { cherryPickReasonText, pathIssueText } from "../../src/cherry-pick-reason.js";

// 主进程返回结构化路径问题；渲染层用当前语言生成完整原因，
// 实际路径、文件名与错误码保持原样。
describe('cherry-pick dynamic reason translation', () => {
  const issues = [
    { cause: 'symlink-parent', path: 'dir with space/file.txt', ancestor: 'dir with space' },
    { cause: 'not-directory', path: 'blocker/child.txt', ancestor: 'blocker' },
    { cause: 'unreadable', path: 'locked/file.txt', code: 'EACCES' },
    { cause: 'invalid-path', path: '../outside.txt' },
  ];

  beforeEach(() => setActiveLanguage('zh-CN'))
  afterEach(() => setActiveLanguage('zh-CN'))

  it('keeps the Chinese cause and the original paths', () => {
    const text = cherryPickReasonText({ reasonCode: 'ignored-path-unreadable', reasonParams: { issues } })
    expect(text).toContain('的上级')
    expect(text).toContain('是符号链接')
    expect(text).toContain('不是目录')
    expect(text).toContain('EACCES')
    expect(text).toContain('dir with space/file.txt')
    expect(text).toContain('blocker/child.txt')
    expect(text).toContain('locked/file.txt')
    expect(text).toContain('../outside.txt')
  })

  it('translates every generated cause in English while preserving paths and codes', () => {
    setActiveLanguage('en-US')
    const text = cherryPickReasonText({ reasonCode: 'ignored-path-unreadable', reasonParams: { issues } })
    expect(text).toContain('Unable to reliably read the state of ignored files or symbolic links')
    expect(text).toContain('is a symbolic link')
    expect(text).toContain('is not a directory')
    expect(text).toContain('error code EACCES')
    expect(text).toContain('is not a repository-relative path')
    expect(text).toContain('dir with space/file.txt')
    expect(text).toContain('dir with space')
    expect(text).toContain('blocker/child.txt')
    expect(text).toContain('locked/file.txt')
    expect(text).toContain('../outside.txt')
    // 英文界面不能残留应用生成的中文原因；路径本身也必须是 ASCII 才能这样断言。
    expect(hasChinese(text)).toBe(false)
  })

  it('translates the target-path wrapper and falls back to the fixed reason', () => {
    setActiveLanguage('en-US')
    expect(cherryPickReasonText({
      reasonCode: 'target-path-unreadable',
      reasonParams: { issues: [{ cause: 'unreadable', path: 'target.txt', code: 'EPERM' }] },
    })).toContain('Unable to reliably read the state of target paths')
    expect(cherryPickReasonText({ reason: '工作区存在未提交的变更。GitGlass 不会自动 stash、清理或覆盖它们；请先提交或移除这些改动后再遴选。' })).toContain('working tree')
    expect(pathIssueText({ cause: 'unreadable', path: 'target.txt', code: 'EPERM' })).toContain('target.txt')
  })
})
