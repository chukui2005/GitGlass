// @vitest-environment jsdom
//
// v0.6.12 编辑器设置与打开入口的真渲染断言：独立设置组、系统默认、VS Code /
// IntelliJ IDEA / 手选程序、失效回退提示，以及 Diff 行的打开交互只回传「区域 /
// 路径 / 行 / 快照」。行打开不再给每行放按钮：整块 Diff 一个 Tab 停点，键盘方向键
// 选行后 Enter 打开，鼠标入口是新文件行号双击（单击代码行只用于选取与阅读）。
// 主进程 argv 与真实 Git 校验在 tests/unit/editor-service.test.cjs 与
// tests/integration/editor.integration.test.cjs。
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderApp } from '../support/render-app.mjs'
import { fileFixture, repositoryState, unifiedDiff } from '../support/gitglass-fixtures.mjs'

const SNAPSHOT = 'a'.repeat(64)

/** A one-hunk diff with `count` unchanged lines, so the keyboard test has real scale. */
function largeDiff(filePath, count) {
  const lines = [`diff --git a/${filePath} b/${filePath}`, 'index 1111111..2222222 100644', `--- a/${filePath}`, `+++ b/${filePath}`, `@@ -1,${count} +1,${count} @@`]
  for (let line = 1; line <= count; line += 1) lines.push(` line ${line}`)
  return lines.join('\n')
}

/**
 * Focusable elements inside *content* rows only. Hunk rows keep their own
 * staging button by design, so a blanket row scan would count it by mistake.
 *
 * @param {HTMLElement} diff
 */
function focusableInContentRows(diff) {
  return [...diff.querySelectorAll('.diff-line:not(.hunk):not(.file):not(.metadata):not(.binary)')]
    .flatMap((row) => [...row.querySelectorAll('button, [tabindex]')])
}

function workspaceStub(overrides = {}) {
  return {
    getState: async () => repositoryState({ files: [fileFixture({ path: 'src/main.jsx' }), fileFixture({ path: 'docs/design.md' })] }),
    getBranches: async () => ({ branches: [{ name: 'main', current: true }] }),
    getCommits: async () => ({ commits: [] }),
    getDiff: async (file) => ({
      ok: true,
      area: file?.area || 'unstaged',
      path: file?.path || 'src/main.jsx',
      snapshot: SNAPSHOT,
      hunkSupport: { ok: true, hunks: [{ index: 0, newStart: 1, newLines: 2 }] },
      lineSupport: { ok: true, reason: '' },
      stdout: unifiedDiff(file?.path || 'src/main.jsx'),
    }),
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

async function renderWorkspace(overrides = {}, waitName = '选择文件 src/main.jsx') {
  const view = renderApp(workspaceStub(overrides))
  const user = userEvent.setup()
  await waitFor(() => {
    expect(screen.getByRole('button', { name: waitName })).toBeInTheDocument()
  })
  await waitFor(() => {
    expect(view.container.querySelector('.diff-content')).toBeInTheDocument()
  })
  return { ...view, user }
}

async function openSettings(view) {
  await view.user.click(screen.getByRole('button', { name: '设置' }))
  const dialog = await screen.findByRole('dialog', { name: '设置' })
  await waitFor(() => {
    expect(within(dialog).getByRole('radio', { name: '系统默认' })).toBeChecked()
  })
  return dialog
}

function editorState(editor = { kind: 'system', path: '' }, availability = null) {
  return {
    ok: true,
    editor,
    availability: availability || {
      system: { available: true, path: 'shell.openPath', reason: '', lineJump: false, label: '系统默认程序' },
      vscode: { available: true, path: 'C:/VSCode/Code.exe', reason: '', lineJump: true, label: 'VS Code' },
      idea: { available: true, path: 'C:/IDEA/bin/idea64.exe', reason: '', lineJump: true, label: 'IntelliJ IDEA' },
      custom: { available: false, path: '', reason: '尚未选择程序。', lineJump: false, label: '手选程序' },
    },
  }
}

describe('editor settings and open-in-editor (rendered)', () => {
  it('shows an independent editor group with the system default selected', async () => {
    const view = await renderWorkspace()
    const dialog = await openSettings(view)
    const group = within(dialog).getByRole('group', { name: '编辑器' })
    expect(within(group).getByRole('radio', { name: '系统默认' })).toBeChecked()
    expect(within(group).getByRole('radio', { name: 'VS Code' })).not.toBeChecked()
    expect(within(group).getByRole('radio', { name: 'IntelliJ IDEA' })).not.toBeChecked()
    expect(within(group).getByRole('radio', { name: '手选程序' })).not.toBeChecked()
    expect(within(group).getByRole('button', { name: '恢复编辑器默认' })).toBeDisabled()
    expect(view.gitglass.setEditor).not.toHaveBeenCalled()
  })

  it('keeps the editor hint short and drops the redundant save footnote', async () => {
    const view = await renderWorkspace()
    const dialog = await openSettings(view)
    const group = within(dialog).getByRole('group', { name: '编辑器' })
    // 只保留必要提示：哪些选择不会跳行。
    expect(within(group).getByText('系统默认与手选程序仅打开文件。')).toBeInTheDocument()
    expect(within(group).queryByText(/VS Code \/ IntelliJ IDEA 在 Diff 行/)).toBeNull()
    // 保存是即时的，对话框不再用一行常驻小字重复说明。
    expect(within(dialog).queryByText('设置会立即保存。')).toBeNull()
    expect(dialog.querySelector('.settings-footer')).toBeNull()
  })

  it('saves VS Code and IntelliJ IDEA as complete editor groups', async () => {
    const view = await renderWorkspace()
    const dialog = await openSettings(view)

    await view.user.click(within(dialog).getByRole('radio', { name: 'VS Code' }))
    await waitFor(() => {
      expect(view.gitglass.setEditor).toHaveBeenCalledWith({ kind: 'vscode', path: '' })
    })

    await view.user.click(within(dialog).getByRole('radio', { name: 'IntelliJ IDEA' }))
    await waitFor(() => {
      expect(view.gitglass.setEditor).toHaveBeenLastCalledWith({ kind: 'idea', path: '' })
    })
    expect(within(dialog).getByRole('radio', { name: 'IntelliJ IDEA' })).toBeChecked()
  })

  it('chooses a custom program through the native picker and stores its absolute path', async () => {
    const chosen = 'C:\\Tools 工具\\编辑器 程序.exe'
    const view = await renderWorkspace({
      chooseEditorProgram: vi.fn(async () => ({ canceled: false, path: chosen, ok: true, reason: '' })),
    })
    const dialog = await openSettings(view)

    await view.user.click(within(dialog).getByRole('radio', { name: '手选程序' }))

    await waitFor(() => {
      expect(view.gitglass.chooseEditorProgram).toHaveBeenCalledTimes(1)
      expect(view.gitglass.setEditor).toHaveBeenCalledWith({ kind: 'custom', path: chosen })
    })
    expect(within(dialog).getByRole('radio', { name: '手选程序' })).toBeChecked()
    expect(within(dialog).getByText(chosen)).toBeInTheDocument()
  })

  it('keeps the previous editor and reports a rejected custom program', async () => {
    const reason = '自定义编辑器只能选择 .exe 或 .com 程序；GitGlass 不会通过命令行解释器启动程序。'
    const view = await renderWorkspace({
      chooseEditorProgram: vi.fn(async () => ({ canceled: false, path: 'C:\\Tools\\editor.bat', ok: false, reason })),
    })
    const dialog = await openSettings(view)

    await view.user.click(within(dialog).getByRole('radio', { name: '手选程序' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(reason)
    expect(within(dialog).getByRole('radio', { name: '系统默认' })).toBeChecked()
    expect(view.gitglass.setEditor).not.toHaveBeenCalled()
  })

  it('rolls back a failed editor write and restores the editor group default', async () => {
    const first = await renderWorkspace({
      setEditor: vi.fn(async () => ({ ok: false, reason: '无法保存编辑器设置，请检查用户数据目录的写入权限后重试。' })),
    })
    const dialog = await openSettings(first)
    await first.user.click(within(dialog).getByRole('radio', { name: 'VS Code' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('无法保存编辑器设置')
    expect(within(dialog).getByRole('radio', { name: '系统默认' })).toBeChecked()
  })

  it('resets only the editor group back to the system default', async () => {
    const view = await renderWorkspace({
      getEditor: async () => editorState({ kind: 'custom', path: 'C:\\Tools\\编辑器.exe' }),
    })
    const dialog = await openSettingsFor(view, '手选程序')
    const reset = within(dialog).getByRole('button', { name: '恢复编辑器默认' })
    expect(reset).toBeEnabled()

    await view.user.click(reset)

    await waitFor(() => {
      expect(view.gitglass.setEditor).toHaveBeenCalledWith({ kind: 'system', path: '' })
      expect(within(dialog).getByRole('radio', { name: '系统默认' })).toBeChecked()
      expect(reset).toBeDisabled()
    })
  })

  it('opens the selected file from the toolbar without inventing a line', async () => {
    const view = await renderWorkspace()
    await view.user.click(screen.getByRole('button', { name: '在编辑器中打开当前文件' }))

    await waitFor(() => {
      expect(view.gitglass.openInEditor).toHaveBeenCalledWith({
        area: 'unstaged',
        path: 'src/main.jsx',
        line: null,
      })
    })
  })

  it('offers whole-file opening without a line jump for an untracked preview', async () => {
    const view = await renderWorkspace({
      getEditor: async () => editorState({ kind: 'vscode', path: '' }),
      getState: async () => repositoryState({ files: [fileFixture({ path: 'src/main.jsx', status: 'added' })] }),
      getDiff: async () => ({ ok: true, untracked: true, stdout: '@@ -0,0 +1,1 @@\n+untracked text\n' }),
    })
    expect(await screen.findByText('untracked text')).toBeInTheDocument()
    expect(screen.queryByTitle(/双击在编辑器中打开/)).toBeNull()
    await view.user.click(screen.getByRole('button', { name: '在编辑器中打开当前文件' }))
    expect(view.gitglass.openInEditor).toHaveBeenCalledWith({ area: 'unstaged', path: 'src/main.jsx', line: null })
  })

  it('opens a line only from its explicit line-number double click, never a single code click', async () => {
    const view = await renderWorkspace({
      getEditor: async () => editorState({ kind: 'vscode', path: '' }),
    })
    const row = await waitFor(() => {
      const node = view.container.querySelector('.diff-line.context')
      expect(node).toBeInTheDocument()
      return node
    })
    const lineNumber = within(row).getByLabelText('新文件第 2 行')
    expect(lineNumber).toHaveAttribute('title', '双击在编辑器中打开第 2 行')

    // 单击代码行只是选取 / 阅读，不启动编辑器。
    await view.user.click(row)
    await view.user.click(within(row).getByText('const shared = 1'))
    expect(view.gitglass.openInEditor).not.toHaveBeenCalled()

    await view.user.dblClick(lineNumber)

    await waitFor(() => {
      expect(view.gitglass.openInEditor).toHaveBeenCalledWith({
        area: 'unstaged',
        path: 'src/main.jsx',
        line: 2,
        snapshot: SNAPSHOT,
      })
    })
    expect(await screen.findByText('已在 VS Code 中打开第 2 行。')).toBeInTheDocument()
  })

  it('keeps content rows out of the Tab order and opens the selected line with the keyboard', async () => {
    const view = await renderWorkspace({
      getEditor: async () => editorState({ kind: 'vscode', path: '' }),
    })
    const diff = await waitFor(() => {
      const node = view.container.querySelector('.diff-content.keyboard-open')
      expect(node).toBeInTheDocument()
      return node
    })
    // 只检查内容行：块头行仍保留它自己的「暂存此块」按钮，不能因此被误判。
    expect(diff.querySelector('.diff-open-action')).toBeNull()
    expect(focusableInContentRows(diff)).toHaveLength(0)
    // 鼠标入口只有行号本身（双击），每行最多一个，且不是按钮。
    expect(diff.querySelectorAll('.diff-line.openable .diff-line-number.open-target')).toHaveLength(
      diff.querySelectorAll('.diff-line.openable').length,
    )
    expect(diff.querySelectorAll('.diff-line.hunk button').length).toBeGreaterThan(0)
    expect(diff).toHaveAttribute('tabindex', '0')
    expect(diff).toHaveAccessibleName('文件差异；用上下方向键选择行，按 Enter 在编辑器中打开')

    diff.focus()
    expect(diff).toHaveFocus()

    await view.user.keyboard('{ArrowDown}')
    await waitFor(() => {
      expect(diff.querySelector('.diff-line.active')).toHaveTextContent('const modern = true')
    })
    // 新增行是新文件第 1 行；再按一次到上下文行（新文件第 2 行）。
    await view.user.keyboard('{ArrowDown}')
    await waitFor(() => {
      expect(diff.querySelector('.diff-line.active')).toHaveTextContent('const shared = 1')
    })
    expect(within(diff).getByRole('status')).toHaveTextContent('已选择新文件第 2 行，按 Enter 在编辑器中打开。')

    await view.user.keyboard('{Enter}')

    await waitFor(() => {
      expect(view.gitglass.openInEditor).toHaveBeenCalledWith({
        area: 'unstaged',
        path: 'src/main.jsx',
        line: 2,
        snapshot: SNAPSHOT,
      })
    })
  })

  it('lets the focused hunk button keep its Enter instead of opening the editor', async () => {
    const view = await renderWorkspace({
      getEditor: async () => editorState({ kind: 'vscode', path: '' }),
    })
    const diff = await waitFor(() => {
      const node = view.container.querySelector('.diff-content.keyboard-open')
      expect(node).toBeInTheDocument()
      return node
    })
    // 先选中一行，让容器的 Enter 分支处于可触发状态。
    diff.focus()
    await view.user.keyboard('{ArrowDown}')
    await waitFor(() => {
      expect(diff.querySelector('.diff-line.active')).not.toBeNull()
    })

    const hunkButton = within(diff).getByRole('button', { name: /暂存此块/ })
    hunkButton.focus()
    expect(hunkButton).toHaveFocus()
    await view.user.keyboard('{Enter}')

    await waitFor(() => {
      expect(view.gitglass.applyDiffHunk).toHaveBeenCalledTimes(1)
    })
    expect(view.gitglass.applyDiffHunk.mock.calls[0][0]).toBe('stage')
    expect(view.gitglass.openInEditor).not.toHaveBeenCalled()
  })

  it('moves the keyboard selection over hundreds of rows with one Tab stop and no per-row buttons', async () => {
    const bigDiff = largeDiff('big.js', 600)
    const view = await renderWorkspace({
      getState: async () => repositoryState({ files: [fileFixture({ path: 'big.js' })] }),
      getDiff: async (file) => ({
        ok: true,
        area: file?.area || 'unstaged',
        path: file?.path || 'big.js',
        snapshot: SNAPSHOT,
        hunkSupport: { ok: true, hunks: [{ index: 0, newStart: 1, newLines: 600 }] },
        lineSupport: { ok: true, reason: '' },
        stdout: bigDiff,
      }),
      getEditor: async () => editorState({ kind: 'vscode', path: '' }),
    }, '选择文件 big.js')
    const diff = await waitFor(() => {
      const node = view.container.querySelector('.diff-content.keyboard-open')
      expect(node).toBeInTheDocument()
      return node
    })
    // 600 行上下文 + 1 行块头；内容行没有任何按钮或 tabindex。
    // 块头有两个入口：「暂存此块」与「按行选择」，两者都不属于内容行。
    expect(diff.querySelectorAll('.diff-line')).toHaveLength(601)
    expect(focusableInContentRows(diff)).toHaveLength(0)
    expect(diff.querySelectorAll('.diff-line.hunk button')).toHaveLength(2)

    diff.focus()
    await view.user.keyboard('{End}')
    await waitFor(() => {
      expect(diff.querySelector('.diff-line.active')).toHaveTextContent('line 600')
    })
    await view.user.keyboard('{Home}')
    await waitFor(() => {
      expect(diff.querySelector('.diff-line.active')).toHaveTextContent('line 1')
    })
    await view.user.keyboard('{ArrowUp}')
    await waitFor(() => {
      expect(diff.querySelector('.diff-line.active')).toHaveTextContent('line 1')
    })

    await view.user.keyboard('{PageDown}')
    await waitFor(() => {
      const active = diff.querySelector('.diff-line.active')
      expect(active).toHaveTextContent('line 11')
    })
    await view.user.keyboard('{Enter}')
    await waitFor(() => {
      expect(view.gitglass.openInEditor).toHaveBeenCalledWith({
        area: 'unstaged',
        path: 'big.js',
        line: 11,
        snapshot: SNAPSHOT,
      })
    })
  })

  it('surfaces a successful fallback to the system default', async () => {
    const view = await renderWorkspace({
      openInEditor: vi.fn(async () => ({
        ok: true,
        reason: '',
        path: 'src/main.jsx',
        editor: 'system',
        editorLabel: '系统默认程序',
        line: null,
        lineExact: false,
        lineReason: '当前编辑器不支持跳转到指定行。',
        fallback: true,
        fallbackReason: '未检测到 VS Code 的可执行文件。已改用系统默认程序打开文件。',
      })),
    })
    await view.user.click(screen.getByRole('button', { name: '在编辑器中打开当前文件' }))

    expect(await screen.findByText(/已改用系统默认程序打开文件/)).toBeInTheDocument()
  })
})

async function openSettingsFor(view, radioName) {
  await view.user.click(screen.getByRole('button', { name: '设置' }))
  const dialog = await screen.findByRole('dialog', { name: '设置' })
  await waitFor(() => {
    expect(within(dialog).getByRole('radio', { name: radioName })).toBeChecked()
  })
  return dialog
}
