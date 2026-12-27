import {
  createTranslator,
  getActiveLanguage,
  hasChinese,
  interpolate,
  setActiveLanguage,
  t,
  translate,
} from '../../src/i18n.js'
import '../support/english-catalog.mjs'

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

  it('translates every diff reading label, notice and rejection', () => {
    // 设置 → 外观的 Diff 阅读组：标签、提示、读写失败与主进程的拒绝原因都必须在
    // 英文模式下有对应文案，否则会回落到中文。
    const keys = [
      'Diff 阅读',
      '字号',
      '自动换行',
      '不换行',
      'Tab 宽度',
      '恢复 Diff 阅读默认',
      '恢复主题默认',
      '换行只改变排版；行号、按块或按行操作与复制内容仍按原始代码行处理。',
      '无法读取 Diff 阅读设置，将使用默认值。',
      '当前环境不支持保存 Diff 阅读设置。',
      '无法保存 Diff 阅读设置，请稍后重试。',
      '无法保存 Diff 阅读设置，请检查用户数据目录的写入权限后重试。',
      'Diff 阅读设置必须是包含字号、自动换行和 Tab 宽度的对象。',
      'Diff 阅读设置包含未知字段，未保存。',
      'Diff 阅读设置必须同时包含字号、自动换行和 Tab 宽度。',
      'Diff 字号只能是 11、12、13、14 或 16 像素。',
      '自动换行只能是开启或关闭。',
      'Tab 宽度只能是 2、4 或 8。',
      '偏好配置超过 64 KiB 上限，未保存。',
      'Diff 阅读设置保存后会让偏好配置超过 64 KiB 上限，未保存。',
      '外观设置保存后会让偏好配置超过 64 KiB 上限，未保存。',
      '语言设置保存后会让偏好配置超过 64 KiB 上限，未保存。',
      '编辑器设置保存后会让偏好配置超过 64 KiB 上限，未保存。',
      '偏好配置暂时无法读取，未保存。',
      '偏好配置暂时无法读取，Diff 阅读设置将使用默认值。',
      '偏好配置暂时无法读取，Diff 阅读设置未保存。请稍后重试。',
      '偏好配置暂时无法读取，外观设置未保存。请稍后重试。',
      '偏好配置暂时无法读取，语言设置未保存。请稍后重试。',
      '偏好配置暂时无法读取，编辑器设置未保存。请稍后重试。',
      '偏好配置暂时无法读取，Diff 阅读设置已锁定；恢复可读后重新读取再修改。',
      '重新读取偏好',
      '重新读取外观设置',
      '重新读取语言设置',
      '重新读取编辑器设置',
      '偏好配置暂时无法读取，语言设置已锁定；恢复可读后重新读取再修改。',
      '偏好配置暂时无法读取，编辑器设置已锁定；恢复可读后重新读取再修改。',
      '偏好配置暂时无法读取，外观设置将使用默认外观。',
      '偏好配置暂时无法读取，界面语言将使用默认值。',
      '偏好配置暂时无法读取，编辑器设置将使用系统默认程序。',
      '偏好配置暂时无法读取，外观设置已锁定；恢复可读后重新读取再修改。',
      '外观设置来自旧的默认值，未保存。请重新打开设置后再修改。',
      '语言设置来自旧的默认值，未保存。请重新打开设置后再修改。',
      '编辑器设置来自旧的默认值，未保存。请重新打开设置后再修改。',
      'Diff 阅读设置来自旧的默认值，未保存。请重新读取偏好后再修改。',
      '偏好配置已重新读取，请基于最新值再修改。',
    ]
    for (const key of keys) {
      const english = translate('en-US', key)
      expect(english, key).not.toBe(key)
      expect(hasChinese(english), key).toBe(false)
    }
    // 字号选项是纯数字加单位，中文界面里也原样显示，不参与翻译。
    expect(translate('en-US', '12 px')).toBe('12 px')
  })

  it('exposes small pure helpers for tests and call sites', () => {
    expect(hasChinese('设置')).toBe(true)
    expect(hasChinese('Settings')).toBe(false)
    expect(interpolate('第 {n} 块', { n: 3 })).toBe('第 3 块')
    expect(interpolate('{missing}', {})).toBe('{missing}')
  })

  it('translates every line-unstaging label, notice and rejection', () => {
    // 这些文案只在「已暂存区域按行取消暂存」的路径出现；缺一条英文就会让界面
    // 在英文模式下回落到中文。按界面语言逐条核对，不依赖某一条用例的覆盖。
    const keys = [
      '按行选择新增或删除行，再取消暂存所选内容',
      '取消暂存所选行',
      '取消暂存所选 {count} 行',
      '取消暂存所选 1 行',
      '取消暂存所选的 {count} 行',
      '取消暂存所选的 1 行',
      '已取消暂存所选 {count} 行。',
      '已取消暂存所选 1 行。',
      '已取消暂存所选行。',
      '当前环境不支持按行操作。',
      '所选文件已不在已暂存区，请刷新后重试。',
      '当前分支还没有可撤回的提交，无法按行取消暂存。请使用整文件操作。',
      '请先选择要取消暂存的新增行或删除行。',
      '只能选择新增行或删除行；上下文行不能单独取消暂存。',
      '所选行依赖同一块中未选中的换行改动，无法只取消暂存这一部分。请把这一行前后的改动一起选中，或整块取消暂存。',
      '单次最多按行取消暂存 2000 行；请减少选择后重试。',
      '缺少按行取消暂存的选择，请刷新工作区后重试。',
      '按行取消暂存请求包含不支持的内容，请刷新工作区后重试。',
      '索引在操作期间发生了变化，已取消这次按行取消暂存；外部改动保持不变。请刷新后重试。',
      '所选行未命中预期位置，已取消这次按行取消暂存；真实索引未改动。请刷新后重试。',
      'HEAD 在操作期间发生了变化，已取消这次按行取消暂存；真实索引未改动。请刷新后重试。',
      '所选行无法从索引中撤回。请刷新后重试；Git 的原始输出已保留在命令账本。',
      '按行取消暂存只应改动所选文件；已取消这次写入，真实索引未改动。请刷新后重试。',
      '无法准备按行取消暂存的索引校验，请重试。',
      '文件内容超出按行取消暂存校验上限，请使用整文件操作。',
      'Git 索引条目超出可验证上限，无法安全按行取消暂存。',
      '仓库启用了 split index，按行取消暂存无法可靠保留该索引格式；请使用整文件操作。',
      '仓库启用了 sparse index，按行取消暂存无法可靠保留该索引格式；请使用整文件操作。',
      '这个 Git 索引版本暂不支持按行取消暂存，请使用整文件操作。',
      'Git 索引包含无法识别的扩展，按行取消暂存无法可靠保留；请使用整文件操作。',
      '符号链接不支持按行操作。请使用整块或整文件操作。',
      '只有普通文件支持按行操作。请使用整块或整文件操作。',
      '无法确认这个文件是否是普通文件，请刷新后重试。',
      '仓库在操作期间发生了切换，已取消这次按行暂存；两个仓库都未改动。请刷新后重试。',
      '仓库在操作期间发生了切换，已取消这次按行取消暂存；两个仓库都未改动。请刷新后重试。',
      '无法锁定 HEAD 引用，真实索引未改动。请刷新后重试。',
      '等待 HEAD 引用锁超时，真实索引未改动。请稍后重试。',
      '无法确认当前 HEAD，真实索引未改动。请刷新后重试。',
      '无法读取 Git 索引条目标志，请刷新后重试。',
      'Git 索引条目标志超出可读取上限。',
      '无法恢复临时索引中的文件标志，真实索引未改动。请刷新后重试。',
      '临时索引没有保留所选文件的索引标志（assume-unchanged / skip-worktree），真实索引未改动。请刷新后重试。',
    ]
    for (const key of keys) {
      const english = translate('en-US', key)
      expect(english, key).not.toBe(key)
      expect(hasChinese(english), key).toBe(false)
    }
  })
})
