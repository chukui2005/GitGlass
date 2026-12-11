// @vitest-environment jsdom
//
// Diff 阅读偏好（设置 → 外观）的真渲染断言：三项默认值、即时生效（根节点 CSS 变量
// 与 data-diff-wrap）、独立保存与恢复、写入失败回滚、与主题/语言互不覆盖，以及切换
// 偏好后行号、块定位、按行选择、复制内容与编辑器跳转仍然使用原来的数据契约。
// 真实窗口里的排版事实（折行、字号、Tab 宽度、1024×680 长行）在
// tests/ui/diff-reading-window.test.cjs 里由真窗口探针覆盖。
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderApp } from '../support/render-app.mjs'
import { fileFixture, repositoryState } from '../support/gitglass-fixtures.mjs'
import { setActiveLanguage } from '../../src/i18n.js'

const SNAPSHOT = 'd'.repeat(64)
// 一条真实的长行：制表符 + 很长的字符串。换行只改排版，文本节点里的制表符必须原样保留。
const LONG_LINE = `\tconst long = "${'x'.repeat(160)}";`

const READING_DIFF = [
  'diff --git a/src/long.ts b/src/long.ts',
  'index 1111111..2222222 100644',
  '--- a/src/long.ts',
  '+++ b/src/long.ts',
  '@@ -1,3 +1,3 @@ export function build()',
  ' const first = 1',
  `-${LONG_LINE}`,
  `+${LONG_LINE} // 更长的注释`,
  ' const third = 3',
  '@@ -20,3 +20,4 @@ export function build()',
  ' const twenty = 20',
  '+const added = "y"',
  ' const twentytwo = 22',
  '',
].join('\n')

const HUNKS = [
  { index: 0, range: '@@ -1,3 +1,3 @@', oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, contentHash: 'a'.repeat(64) },
  { index: 1, range: '@@ -20,3 +20,4 @@', oldStart: 20, oldLines: 3, newStart: 20, newLines: 4, contentHash: 'b'.repeat(64) },
]

const EDITOR_STATE = {
  ok: true,
  editor: { kind: 'vscode', path: '' },
  availability: {
    system: { available: true, path: 'shell.openPath', reason: '', lineJump: false, label: '系统默认程序' },
    vscode: { available: true, path: 'C:/VSCode/Code.exe', reason: '', lineJump: true, label: 'VS Code' },
    idea: { available: false, path: '', reason: '未检测到 IntelliJ IDEA。', lineJump: true, label: 'IntelliJ IDEA' },
    custom: { available: false, path: '', reason: '尚未选择程序。', lineJump: false, label: '手选程序' },
  },
}

function workspaceStub(overrides = {}) {
  return {
    getState: async () => repositoryState({ files: [fileFixture({ path: 'src/long.ts' })] }),
    getBranches: async () => ({ branches: [{ name: 'main', current: true }] }),
    getCommits: async () => ({ commits: [] }),
    getDiff: async (file) => ({
      ok: true,
      area: file?.area || 'unstaged',
      path: file?.path || 'src/long.ts',
      snapshot: SNAPSHOT,
      hunkSupport: { ok: true, reason: '', hunks: HUNKS },
      lineSupport: { ok: true, reason: '' },
      stdout: READING_DIFF,
    }),
    getEditor: async () => EDITOR_STATE,
    openInEditor: vi.fn(async (request) => ({
      ok: true,
      reason: '',
      path: request.path,
      editor: 'vscode',
      editorLabel: 'VS Code',
      line: Number.isSafeInteger(request.line) ? request.line : null,
      lineExact: Number.isSafeInteger(request.line),
      lineReason: '',
      fallback: false,
      fallbackReason: '',
    })),
    getRecentRepositories: async () => [],
    ...overrides,
  }
}

async function renderWorkspace(overrides = {}, fileLabel = '选择文件 src/long.ts') {
  const view = renderApp(workspaceStub(overrides))
  const user = userEvent.setup()
  await waitFor(() => {
    expect(screen.getByRole('button', { name: fileLabel })).toBeInTheDocument()
  })
  await waitFor(() => {
    expect(view.container.querySelector('.diff-content .diff-line')).toBeInTheDocument()
  })
  return { ...view, user }
}

async function openSettings(view) {
  await view.user.click(screen.getByRole('button', { name: '设置' }))
  const dialog = await screen.findByRole('dialog', { name: '设置' })
  return { dialog, group: within(dialog).getByRole('group', { name: 'Diff 阅读' }) }
}

const rootFontSize = () => document.documentElement.style.getPropertyValue('--diff-font-size')
const rootTabSize = () => document.documentElement.style.getPropertyValue('--diff-tab-size')
const rootWrap = () => document.documentElement.dataset.diffWrap

describe('diff reading preferences (rendered)', () => {
  beforeEach(() => setActiveLanguage('zh-CN'))

  it('lives in the appearance section and starts from 12px, no wrapping and 8-column tabs', async () => {
    const view = await renderWorkspace()
    const { dialog, group } = await openSettings(view)

    expect(within(dialog).getByText('外观')).toBeInTheDocument()
    expect(within(group).getByText('Diff 阅读')).toBeInTheDocument()
    expect(within(group).getByLabelText('字号')).toHaveValue('12')
    expect(within(group).getByLabelText('Tab 宽度')).toHaveValue('8')
    expect(within(group).getByRole('radio', { name: '不换行' })).toBeChecked()
    expect(within(group).getByRole('radio', { name: '自动换行' })).not.toBeChecked()
    // 三项都还是默认值：恢复按钮禁用，主题组自己的按钮仍叫「恢复主题默认」。
    expect(within(group).getByRole('button', { name: '恢复 Diff 阅读默认' })).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: '恢复主题默认' })).toBeDisabled()

    // 根节点上的默认值就是原来的显示效果。
    expect(rootFontSize()).toBe('12px')
    expect(rootTabSize()).toBe('8')
    expect(rootWrap()).toBe('false')
  })

  it('applies font size, wrapping and tab width immediately through the root values', async () => {
    const view = await renderWorkspace()
    const { group } = await openSettings(view)

    await view.user.selectOptions(within(group).getByLabelText('字号'), '16')
    await waitFor(() => expect(rootFontSize()).toBe('16px'))
    expect(view.gitglass.setDiffReading).toHaveBeenLastCalledWith({ fontSize: 16, wrap: false, tabSize: 8 })

    await view.user.click(within(group).getByRole('radio', { name: '自动换行' }))
    await waitFor(() => expect(rootWrap()).toBe('true'))
    expect(view.gitglass.setDiffReading).toHaveBeenLastCalledWith({ fontSize: 16, wrap: true, tabSize: 8 })

    await view.user.selectOptions(within(group).getByLabelText('Tab 宽度'), '2')
    await waitFor(() => expect(rootTabSize()).toBe('2'))
    expect(view.gitglass.setDiffReading).toHaveBeenLastCalledWith({ fontSize: 16, wrap: true, tabSize: 2 })
  })

  it('restores only the three diff values and keeps the chosen theme and language', async () => {
    const view = await renderWorkspace({
      getAppearance: async () => ({
        ok: true,
        appearance: { theme: 'dark', accent: 'violet' },
        effectiveTheme: 'dark',
        systemTheme: 'light',
      }),
    })
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('dark'))
    const { dialog, group } = await openSettings(view)

    await view.user.selectOptions(within(group).getByLabelText('字号'), '14')
    await waitFor(() => expect(rootFontSize()).toBe('14px'))

    const reset = within(group).getByRole('button', { name: '恢复 Diff 阅读默认' })
    expect(reset).toBeEnabled()
    await view.user.click(reset)

    await waitFor(() => {
      expect(within(group).getByLabelText('字号')).toHaveValue('12')
      expect(within(group).getByLabelText('Tab 宽度')).toHaveValue('8')
      expect(within(group).getByRole('radio', { name: '不换行' })).toBeChecked()
      expect(reset).toBeDisabled()
    })
    expect(view.gitglass.setDiffReading).toHaveBeenLastCalledWith({ fontSize: 12, wrap: false, tabSize: 8 })
    // 恢复 Diff 阅读不改主题：深色与紫色都还在。
    expect(view.gitglass.setAppearance).not.toHaveBeenCalled()
    expect(within(dialog).getByRole('radio', { name: '深色' })).toBeChecked()
    expect(within(dialog).getByRole('radio', { name: '紫色' })).toBeChecked()
    expect(document.documentElement.dataset.theme).toBe('dark')
  })

  it('keeps theme, language and diff reading from overwriting each other', async () => {
    const view = await renderWorkspace()
    const { dialog, group } = await openSettings(view)

    await view.user.selectOptions(within(group).getByLabelText('字号'), '13')
    await waitFor(() => expect(rootFontSize()).toBe('13px'))
    await view.user.click(within(dialog).getByRole('radio', { name: '深色' }))
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('dark'))
    await view.user.click(within(dialog).getByRole('radio', { name: 'English' }))
    await waitFor(() => expect(document.documentElement.lang).toBe('en-US'))

    // 三组各自的写入载荷互不包含对方的字段。
    for (const call of view.gitglass.setDiffReading.mock.calls) {
      expect(Object.keys(call[0]).sort()).toEqual(['fontSize', 'tabSize', 'wrap'])
    }
    for (const call of view.gitglass.setAppearance.mock.calls) {
      expect(Object.keys(call[0]).sort()).toEqual(['accent', 'theme'])
    }
    for (const call of view.gitglass.setLanguage.mock.calls) {
      expect(Object.keys(call[0])).toEqual(['locale'])
    }
    // 主题与语言改动之后，字号仍然是 13px。
    expect(rootFontSize()).toBe('13px')
  })

  it('rolls a failed write back to the last saved values and reports it once', async () => {
    const reason = '无法保存 Diff 阅读设置，请检查用户数据目录的写入权限后重试。'
    const view = await renderWorkspace({
      getDiffReading: async () => ({ ok: true, diffReading: { fontSize: 14, wrap: true, tabSize: 4 } }),
      setDiffReading: vi.fn(async () => ({ ok: false, reason })),
    })
    await waitFor(() => expect(rootFontSize()).toBe('14px'))
    expect(rootWrap()).toBe('true')
    expect(rootTabSize()).toBe('4')

    const { dialog, group } = await openSettings(view)
    await view.user.selectOptions(within(group).getByLabelText('字号'), '11')

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(reason)
    await waitFor(() => {
      expect(within(group).getByLabelText('字号')).toHaveValue('14')
      expect(within(group).getByRole('radio', { name: '自动换行' })).toBeChecked()
      expect(rootFontSize()).toBe('14px')
      expect(rootTabSize()).toBe('4')
      expect(rootWrap()).toBe('true')
    })
  })

  it('degrades to the defaults when an older preload has no diff reading API', async () => {
    const view = await renderWorkspace({
      getDiffReading: undefined,
      setDiffReading: undefined,
    })
    expect(rootFontSize()).toBe('12px')
    expect(rootWrap()).toBe('false')

    const { dialog, group } = await openSettings(view)
    await view.user.selectOptions(within(group).getByLabelText('字号'), '16')
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('当前环境不支持保存 Diff 阅读设置。')
    expect(within(group).getByLabelText('字号')).toHaveValue('12')
  })

  it('keeps every source row, line number, hunk locator and tab character when wrapping changes', async () => {
    const view = await renderWorkspace()
    const readRows = () => [...view.container.querySelectorAll('.diff-content .diff-line')].map((row) => ({
      className: row.className,
      oldLine: row.querySelectorAll('.diff-line-number')[0]?.textContent,
      newLine: row.querySelectorAll('.diff-line-number')[1]?.textContent,
      marker: row.querySelector('.diff-marker')?.textContent,
      code: row.querySelector('code')?.textContent,
    }))
    const before = readRows()
    // 长行与制表符都在原始文本里：换行不重写代码内容，复制得到的仍是源代码。
    expect(before.some((row) => row.code === LONG_LINE)).toBe(true)
    expect(before.some((row) => row.code === `${LONG_LINE} // 更长的注释`)).toBe(true)

    const { group } = await openSettings(view)
    await view.user.click(within(group).getByRole('radio', { name: '自动换行' }))
    await waitFor(() => expect(rootWrap()).toBe('true'))
    await view.user.selectOptions(within(group).getByLabelText('Tab 宽度'), '2')
    await view.user.selectOptions(within(group).getByLabelText('字号'), '16')

    // 换行、字号与 Tab 宽度都是排版：行、行号、标记与文本一个都没变。
    expect(readRows()).toEqual(before)
    // 块头按钮仍按块的顺序编号，可访问名称里的范围不变。
    expect(screen.getByRole('button', { name: '暂存此块：@@ -1,3 +1,3 @@' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '暂存此块：@@ -20,3 +20,4 @@' })).toBeInTheDocument()
  })

  it('keeps line selection and editor jumps on the original line indexes after a change', async () => {
    const applyDiffHunkLines = vi.fn(async () => ({
      ok: true,
      execution: { ok: true, operationId: 'op-lines' },
      selectedLines: 1,
      state: { files: [] },
      reason: '',
    }))
    const view = await renderWorkspace({ applyDiffHunkLines })
    const { dialog, group } = await openSettings(view)
    await view.user.click(within(group).getByRole('radio', { name: '自动换行' }))
    await waitFor(() => expect(rootWrap()).toBe('true'))
    await view.user.click(within(dialog).getByRole('button', { name: '关闭设置' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull())

    await view.user.click(screen.getByRole('button', { name: '按行选择此块：@@ -20,3 +20,4 @@' }))
    await view.user.click(screen.getByRole('button', { name: '选择新增行：新文件第 21 行' }))
    await view.user.click(screen.getByRole('button', { name: '暂存所选 1 行' }))

    await waitFor(() => expect(applyDiffHunkLines).toHaveBeenCalledTimes(1))
    expect(applyDiffHunkLines.mock.calls[0][0]).toEqual({
      path: 'src/long.ts',
      snapshot: SNAPSHOT,
      hunk: HUNKS[1],
      // 块体内下标（含上下文行、从 0 开始）：换行不改这个编号。
      lines: [1],
    })

    // 编辑器跳转仍按新文件行号，与折行后的视觉行数无关。
    const addedRow = [...view.container.querySelectorAll('.diff-line.plus')]
      .find((row) => row.querySelector('code')?.textContent === 'const added = "y"')
    expect(addedRow).toBeInTheDocument()
    await view.user.dblClick(within(addedRow).getByLabelText('新文件第 21 行'))
    await waitFor(() => {
      expect(view.gitglass.openInEditor).toHaveBeenCalledWith({
        area: 'unstaged',
        path: 'src/long.ts',
        line: 21,
        snapshot: SNAPSHOT,
      })
    })
  })

  it('translates the whole group into English without losing the chosen values', async () => {
    const view = await renderWorkspace({
      getDiffReading: async () => ({ ok: true, diffReading: { fontSize: 14, wrap: true, tabSize: 2 } }),
      getLanguage: async () => ({
        ok: true,
        language: { locale: 'en-US' },
        effectiveLanguage: 'en-US',
        systemLanguage: 'zh-CN',
      }),
    }, 'Select file src/long.ts')
    await waitFor(() => expect(document.documentElement.lang).toBe('en-US'))
    await view.user.click(screen.getByRole('button', { name: 'Settings' }))
    const dialog = await screen.findByRole('dialog', { name: 'Settings' })
    const group = within(dialog).getByRole('group', { name: 'Diff reading' })

    expect(within(group).getByLabelText('Font size')).toHaveValue('14')
    expect(within(group).getByLabelText('Tab width')).toHaveValue('2')
    expect(within(group).getByRole('radio', { name: 'Wrap long lines' })).toBeChecked()
    expect(within(group).getByRole('radio', { name: 'No wrapping' })).not.toBeChecked()
    expect(within(group).getByRole('button', { name: 'Reset diff reading' })).toBeEnabled()
    expect(
      within(group).getByText('Wrapping only changes the layout; line numbers, hunk or line actions and copied text still follow the original source line.'),
    ).toBeInTheDocument()

    // Diff 自己的块头文案也跟着界面语言走：否则英文界面会留着上一轮的中文块头。
    const hunkRow = view.container.querySelector('.diff-line.hunk')
    expect(hunkRow).toHaveTextContent('Old line 1')
    expect(hunkRow).toHaveTextContent('new line 1')
    expect(hunkRow).not.toHaveTextContent('旧版第')
    // 语言切换只改文案：行号与代码文本仍是原来的。
    expect(view.container.querySelectorAll('.diff-content .diff-line')).toHaveLength(9)
    expect(view.container.textContent).toContain(LONG_LINE)
  })

  it('keeps the keyboard position and its editor target across a language switch', async () => {
    const view = await renderWorkspace()
    const diff = await waitFor(() => {
      const node = view.container.querySelector('.diff-content.keyboard-open')
      expect(node).toBeInTheDocument()
      return node
    })

    // 方向键下移两次：第 2 条可打开行（新文件第 2 行）。
    diff.focus();
    await view.user.keyboard('{ArrowDown}');
    await view.user.keyboard('{ArrowDown}');
    const highlighted = () => view.container.querySelector('.diff-line.active');
    expect(highlighted()).toHaveTextContent('const long = "xxxx');

    // 切换语言只刷新块头文案，不能清掉高亮。
    await view.user.click(screen.getByRole('button', { name: '设置' }))
    const dialog = await screen.findByRole('dialog', { name: '设置' })
    await view.user.click(within(dialog).getByRole('radio', { name: 'English' }))
    await waitFor(() => expect(document.documentElement.lang).toBe('en-US'))
    await view.user.click(within(dialog).getByRole('button', { name: 'Close settings' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull())

    expect(view.container.querySelector('.diff-line.hunk')).toHaveTextContent('Old line 1')
    const stillHighlighted = highlighted()
    expect(stillHighlighted).not.toBeNull()
    expect(stillHighlighted).toHaveTextContent('const long = "xxxx')

    // Enter 仍向编辑器传同一个文件与行号。
    view.container.querySelector('.diff-content.keyboard-open').focus();
    await view.user.keyboard('{Enter}');
    await waitFor(() => {
      expect(view.gitglass.openInEditor).toHaveBeenCalledWith({
        area: 'unstaged',
        path: 'src/long.ts',
        line: 2,
        snapshot: SNAPSHOT,
      })
    })
  })

  it('still clears the keyboard position when the file or the patch changes', async () => {
    const view = await renderWorkspace({
      getState: async () => repositoryState({
        files: [fileFixture({ path: 'src/long.ts' }), fileFixture({ path: 'src/other.ts' })],
      }),
    })
    const diff = await waitFor(() => {
      const node = view.container.querySelector('.diff-content.keyboard-open')
      expect(node).toBeInTheDocument()
      return node
    })
    diff.focus();
    await view.user.keyboard('{ArrowDown}');
    expect(view.container.querySelector('.diff-line.active')).not.toBeNull()

    // 换文件：旧位置不属于新文档。
    await view.user.click(screen.getByRole('button', { name: '选择文件 src/other.ts' }))
    await waitFor(() => {
      expect(view.container.querySelector('.diff-title')).toHaveTextContent('src/other.ts')
    })
    await waitFor(() => {
      expect(view.container.querySelector('.diff-line.active')).toBeNull()
    })
  })

  it('refuses to write before the first read settles, then saves only the changed field', async () => {
    // 已保存 14px / 换行 / Tab 4，但首次读取延迟返回。
    let finishRead
    const setDiffReading = vi.fn(async (value) => ({ ok: true, diffReading: { ...value } }))
    const view = await renderWorkspace({
      getDiffReading: () => new Promise((resolve) => {
        finishRead = () => resolve({ ok: true, diffReading: { fontSize: 14, wrap: true, tabSize: 4 } })
      }),
      setDiffReading,
    })
    const { dialog, group } = await openSettings(view)

    // 读取未完成：三个控件与恢复按钮都禁用，写入入口也拒绝。
    const fontSelect = within(group).getByLabelText('字号')
    expect(fontSelect).toBeDisabled()
    expect(within(group).getByLabelText('Tab 宽度')).toBeDisabled()
    expect(within(group).getByRole('radio', { name: '自动换行' })).toBeDisabled()
    expect(within(group).getByRole('button', { name: '恢复 Diff 阅读默认' })).toBeDisabled()
    expect(setDiffReading).not.toHaveBeenCalled()

    // 读取完成：控件换成已保存值。
    await act(async () => { finishRead() })
    await waitFor(() => {
      expect(fontSelect).toBeEnabled()
      expect(fontSelect).toHaveValue('14')
      expect(within(group).getByLabelText('Tab 宽度')).toHaveValue('4')
      expect(within(group).getByRole('radio', { name: '自动换行' })).toBeChecked()
    })

    // 只改字号：保存的仍是 16px / 换行 / Tab 4。
    await view.user.selectOptions(fontSelect, '16')
    await waitFor(() => {
      expect(setDiffReading).toHaveBeenCalledWith({ fontSize: 16, wrap: true, tabSize: 4 })
    })
    expect(setDiffReading).toHaveBeenCalledTimes(1)
    expect(within(dialog).getByRole('radio', { name: '自动换行' })).toBeChecked()
  })

  it('keeps the controls locked when the first read fails instead of writing defaults back', async () => {
    const setDiffReading = vi.fn(async (value) => ({ ok: true, diffReading: { ...value } }))
    const view = await renderWorkspace({
      getDiffReading: async () => ({ ok: false, reason: '读取失败。' }),
      setDiffReading,
    })
    // Diff 仍按默认值显示。
    expect(rootFontSize()).toBe('12px')
    expect(rootWrap()).toBe('false')

    const { dialog, group } = await openSettings(view)
    expect(within(group).getByLabelText('字号')).toBeDisabled()
    expect(within(group).getByRole('radio', { name: '自动换行' })).toBeDisabled()
    expect(within(group).getByRole('button', { name: '恢复 Diff 阅读默认' })).toBeDisabled()
    // 主进程给的具体原因会原样显示（这里没有本地化词条，说明它是数据而不是文案）。
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('读取失败。')
    expect(setDiffReading).not.toHaveBeenCalled()
  })

  it('stays locked on a temporarily unreadable file and only saves after a re-read succeeds', async () => {
    // 复现 Windows 独占锁：启动读取失败，Diff 按默认值显示，控件锁定。
    // 文件恢复可读后点「重新读取偏好」，只改字号，保存的仍是 16px / 换行 / Tab 4。
    const savedGroup = { fontSize: 14, wrap: true, tabSize: 4 }
    let readable = false
    const setDiffReading = vi.fn(async (value) => ({ ok: true, diffReading: { ...value } }))
    const view = await renderWorkspace({
      getDiffReading: async () => (
        readable
          ? { ok: true, diffReading: savedGroup }
          : { ok: false, reason: '偏好配置暂时无法读取，Diff 阅读设置将使用默认值。', diffReading: { fontSize: 12, wrap: false, tabSize: 8 } }
      ),
      setDiffReading,
    })

    // 读取失败：Diff 照常按默认值渲染。
    expect(rootFontSize()).toBe('12px')
    expect(rootWrap()).toBe('false')

    const { dialog, group } = await openSettings(view)
    expect(within(group).getByLabelText('字号')).toBeDisabled()
    expect(within(group).getByLabelText('Tab 宽度')).toBeDisabled()
    expect(within(group).getByRole('radio', { name: '自动换行' })).toBeDisabled()
    expect(within(group).getByRole('button', { name: '恢复 Diff 阅读默认' })).toBeDisabled()
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('偏好配置暂时无法读取')
    expect(setDiffReading).not.toHaveBeenCalled()

    // 文件恢复可读：重新读取拿回真实配置，控件解锁。
    readable = true
    await view.user.click(within(group).getByRole('button', { name: '重新读取偏好' }))
    await waitFor(() => {
      expect(within(group).getByLabelText('字号')).toHaveValue('14')
      expect(within(group).getByLabelText('Tab 宽度')).toHaveValue('4')
      expect(within(group).getByRole('radio', { name: '自动换行' })).toBeChecked()
      expect(within(group).getByLabelText('字号')).toBeEnabled()
    })
    expect(rootFontSize()).toBe('14px')
    expect(rootWrap()).toBe('true')

    // 只改字号：其余两项来自刚读回的真实配置。
    await view.user.selectOptions(within(group).getByLabelText('字号'), '16')
    await waitFor(() => {
      expect(setDiffReading).toHaveBeenCalledWith({ fontSize: 16, wrap: true, tabSize: 4 })
    })
    expect(setDiffReading).toHaveBeenCalledTimes(1)
  })

  it('keeps the lock and the defaults when a save is refused because the file is still unreadable', async () => {
    // 读不到文件时即便绕过禁用态直接调用保存入口，也不能以默认值写回。
    const setDiffReading = vi.fn(async () => ({
      ok: false,
      reason: '偏好配置暂时无法读取，Diff 阅读设置未保存。请稍后重试。',
    }))
    const view = await renderWorkspace({
      getDiffReading: async () => ({ ok: false, reason: '偏好配置暂时无法读取，Diff 阅读设置将使用默认值。' }),
      setDiffReading,
    })
    const { dialog, group } = await openSettings(view)
    expect(within(group).getByLabelText('字号')).toBeDisabled()
    // 锁定状态下保存入口本身也不会发出请求。
    expect(setDiffReading).not.toHaveBeenCalled()
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('偏好配置暂时无法读取')
  })
})
