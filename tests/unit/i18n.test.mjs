import {
  createTranslator,
  getActiveLanguage,
  hasChinese,
  interpolate,
  setActiveLanguage,
  t,
  translate,
} from '../../src/i18n.js'

describe('renderer translation catalog', () => {
  beforeEach(() => setActiveLanguage('zh-CN'))

  it('defaults to Chinese and returns the source string unchanged', () => {
    expect(getActiveLanguage()).toBe('zh-CN')
    expect(t('设置')).toBe('设置')
    expect(translate('zh-CN', '已暂存 {count} 个文件', { count: 2 })).toBe('已暂存 2 个文件')
  })

  it('translates UI labels and interpolates values', () => {
    setActiveLanguage('en-US')
    expect(t('设置')).toBe('Settings')
    expect(t('已暂存 {count} 个文件', { count: 2 })).toBe('2 files staged')
    expect(t('选择文件 {path}', { path: 'src/main.jsx' })).toBe('Select file src/main.jsx')
    expect(createTranslator('en-US')('语言')).toBe('Language')
  })

  it('never translates Git output, paths, repository names or drafts', () => {
    const raw = '+const 旧内容 = "保留";'
    const path = 'D:/仓库/src/设置.ts'
    const subject = '修复暂存勾选与 Diff 选中互相污染'
    expect(translate('en-US', raw)).toBe(raw)
    expect(translate('en-US', path)).toBe(path)
    expect(translate('en-US', subject)).toBe(subject)
    expect(translate('en-US', '普通提交说明')).toBe('普通提交说明')
  })

  it('translates dynamic notices without losing their real data', () => {
    expect(translate('en-US', '已打开仓库：D:/仓库/demo')).toBe('Opened repository: D:/仓库/demo')
    expect(translate('en-US', '已创建提交 abc1234。')).toBe('Created commit abc1234.')
    expect(translate('en-US', '共 3 个提交')).toBe('3 commits')
    expect(translate('en-US', '5 个改动')).toBe('5 changes')
  })

  it('translates blame labels and keeps paths, hashes and authors untouched', () => {
    expect(translate('en-US', '逐行历史')).toBe('Blame')
    expect(translate('en-US', '逐行历史内容')).toBe('Blame content')
    expect(
      translate('en-US', '查看 {path} 在提交 {hash} 中的逐行历史', {
        path: 'src/配置 note.txt',
        hash: 'abc1234',
      }),
    ).toBe('View blame for src/配置 note.txt in commit abc1234')
    expect(translate('en-US', '文件超过 2000 行，逐行历史首版不读取这么大的文件。')).toBe(
      'The file exceeds 2000 lines; the first-version blame view does not read files this large.',
    )
    expect(translate('en-US', '逐行历史归属提交 7777777 不在当前列表，已按完整 ID 读取并选中。')).toBe(
      'Blame commit 7777777 was not in the current list; it was read and selected by full ID.',
    )
    expect(translate('en-US', '已从逐行历史定位到当前列表中的提交 7777777。')).toBe(
      'Located the blame commit 7777777 in the current list.',
    )
  })

  it('exposes small pure helpers for tests and call sites', () => {
    expect(hasChinese('设置')).toBe(true)
    expect(hasChinese('Settings')).toBe(false)
    expect(interpolate('第 {n} 块', { n: 3 })).toBe('第 3 块')
    expect(interpolate('{missing}', {})).toBe('{missing}')
  })
})
