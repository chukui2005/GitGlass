// @vitest-environment jsdom
//
// 按行取消暂存（首版）的真渲染断言：已暂存 Diff 的块头入口、行标记开关、
// 只回传「文件 + 快照 + 块 + 行号」的载荷、方向由区域决定、取消/刷新/切换文件后
// 旧选择失效、中英文文案与键盘操作。真实 Git 语义由
// tests/integration/line-unstage.integration.test.cjs 覆盖。
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderApp } from '../support/render-app.mjs'
import { fileFixture, ledgerRecordFixture, repositoryState } from '../support/gitglass-fixtures.mjs'
import { setActiveLanguage } from '../../src/i18n.js'

const TWO_HUNK_DIFF = [
  'diff --git a/docs/guide.md b/docs/guide.md',
  'index 1111111..2222222 100644',
  '--- a/docs/guide.md',
  '+++ b/docs/guide.md',
  '@@ -1,6 +1,6 @@',
  ' line 1',
  ' line 2',
  '-line 3',
  '+line 3 edited',
  ' line 4',
  ' line 5',
  ' line 6',
  '@@ -28,7 +28,7 @@',
  ' line 28',
  ' line 29',
  ' line 30',
  '-line 31',
  '+line 31 edited',
  ' line 32',
  ' line 33',
  ' line 34',
  '',
].join('\n')

const GUIDE_HUNKS = [
  { index: 0, range: '@@ -1,6 +1,6 @@', oldStart: 1, oldLines: 6, newStart: 1, newLines: 6, contentHash: 'a'.repeat(64) },
  { index: 1, range: '@@ -28,7 +28,7 @@', oldStart: 28, oldLines: 7, newStart: 28, newLines: 7, contentHash: 'b'.repeat(64) },
]

const UNSTAGED = fileFixture({ path: 'app.js' })
const STAGED = fileFixture({ path: 'docs/guide.md', area: 'staged' })

function stagedDiff(overrides = {}) {
  return {
    ok: true,
    stdout: TWO_HUNK_DIFF,
    area: 'staged',
    path: 'docs/guide.md',
    snapshot: 'c'.repeat(64),
    hunkSupport: { ok: true, reason: '', hunks: GUIDE_HUNKS },
    lineSupport: { ok: true, reason: '' },
    ...overrides,
  }
}

// 首屏停留在未暂存文件上；切到已暂存文件才会加载已暂存 Diff。
function getDiff(file) {
  return file.area === 'staged'
    ? stagedDiff()
    : {
        ok: true,
        stdout: TWO_HUNK_DIFF.replaceAll('docs/guide.md', 'app.js'),
        area: 'unstaged',
        path: 'app.js',
        snapshot: 'd'.repeat(64),
        hunkSupport: { ok: true, reason: '', hunks: GUIDE_HUNKS },
        lineSupport: { ok: true, reason: '' },
      }
}

async function renderWorkspace(overrides = {}) {
  const stub = {
    getState: async () => repositoryState({ files: [UNSTAGED, STAGED] }),
    getLedger: async () => [],
    getRecentRepositories: async () => [],
    getDiff,
    ...overrides,
  }
  const view = renderApp(stub)
  const user = userEvent.setup()
  await waitFor(() => expect(screen.getByRole('button', { name: '选择文件 docs/guide.md' })).toBeInTheDocument())
  await user.click(screen.getByRole('button', { name: '选择文件 docs/guide.md' }))
  await waitFor(() => {
    expect(screen.getAllByRole('button', { name: /^取消暂存此块：/ })).toHaveLength(2)
  })
  return { ...view, stub, user }
}

const lineEntry = (range) => screen.getByRole('button', { name: `按行选择此块：${range}` })

describe('line unstaging in the workbench (rendered)', () => {
  beforeEach(() => setActiveLanguage('zh-CN'))

  it('sends only the file, snapshot, hunk and line indexes through the unstage channel', async () => {
    const unstageDiffHunkLines = vi.fn(async () => ({
      ok: true,
      direction: 'unstage',
      execution: { ok: true, operationId: 'op-unstage-lines' },
      selectedLines: 2,
      state: { files: [] },
      reason: '',
    }))
    const applyDiffHunkLines = vi.fn()
    const { user } = await renderWorkspace({ unstageDiffHunkLines, applyDiffHunkLines })

    // 已暂存区域同时有整块与按行入口；上下文行没有开关。
    expect(screen.getAllByRole('button', { name: /^按行选择此块：/ })).toHaveLength(2)
    expect(screen.queryByRole('button', { name: /^选择新增行/ })).toBeNull()

    await user.click(lineEntry('@@ -28,7 +28,7 @@'))
    expect(screen.getAllByRole('button', { name: /^选择新增行/ })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: /^选择删除行/ })).toHaveLength(1)
    const add = screen.getByRole('button', { name: '选择新增行：新文件第 31 行' })
    const remove = screen.getByRole('button', { name: '选择删除行：原文件第 31 行' })

    await user.click(add)
    expect(add).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('已选 1 行')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取消暂存所选 1 行' })).toBeEnabled()

    await user.click(remove)
    expect(screen.getByText('已选 2 行')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '取消暂存所选 2 行' }))

    await waitFor(() => expect(unstageDiffHunkLines).toHaveBeenCalledTimes(1))
    // 反向通道不能被调用：方向由区域决定，界面不能自选。
    expect(applyDiffHunkLines).not.toHaveBeenCalled()
    const payload = unstageDiffHunkLines.mock.calls[0][0]
    expect(payload).toEqual({
      path: 'docs/guide.md',
      snapshot: 'c'.repeat(64),
      hunk: GUIDE_HUNKS[1],
      lines: [3, 4],
    })
    // 载荷里没有命令、补丁、块头文本或仓库路径。
    const serialized = JSON.stringify(payload)
    for (const forbidden of ['apply', 'patch', 'argv', 'line 31 edited', 'D:/', 'C:/']) {
      expect(serialized).not.toContain(forbidden)
    }
    await waitFor(() => expect(screen.getByText('已取消暂存所选 2 行。')).toBeInTheDocument())
  })

  it('supports keyboard selection and Escape to cancel without touching the index', async () => {
    const unstageDiffHunkLines = vi.fn()
    const { user } = await renderWorkspace({ unstageDiffHunkLines })
    await user.click(lineEntry('@@ -1,6 +1,6 @@'))

    const toggle = screen.getByRole('button', { name: '选择新增行：新文件第 3 行' })
    await waitFor(() => expect(toggle).toBeEnabled())
    toggle.focus()
    await user.keyboard('{Enter}')
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('已选 1 行')).toBeInTheDocument()

    // Esc 取消整个按行选择：入口恢复，行开关消失，没有发出任何写请求。
    await user.keyboard('{Escape}')
    expect(screen.queryByText('已选 1 行')).toBeNull()
    expect(screen.queryByRole('button', { name: /^选择新增行/ })).toBeNull()
    expect(lineEntry('@@ -1,6 +1,6 @@')).toBeInTheDocument()
    expect(unstageDiffHunkLines).not.toHaveBeenCalled()
  })

  it('keeps the staged file and the commit draft after unstaging the selected lines', async () => {
    const unstageDiffHunkLines = vi.fn(async () => ({
      ok: true,
      direction: 'unstage',
      execution: { ok: true, operationId: 'op-unstage-lines' },
      selectedLines: 1,
      state: { files: [] },
      reason: '',
    }))
    const { user } = await renderWorkspace({ unstageDiffHunkLines })
    await user.type(screen.getByLabelText('提交说明'), 'feat: keep this draft')
    await user.click(lineEntry('@@ -1,6 +1,6 @@'))
    await user.click(screen.getByRole('button', { name: '选择新增行：新文件第 3 行' }))
    await user.click(screen.getByRole('button', { name: '取消暂存所选 1 行' }))
    await waitFor(() => expect(screen.getByText('已取消暂存所选 1 行。')).toBeInTheDocument())

    expect(screen.getByLabelText('提交说明')).toHaveValue('feat: keep this draft')
    expect(screen.getByRole('button', { name: '选择文件 docs/guide.md' })).toBeInTheDocument()
  })

  it('clears an active line selection when the staged diff is refreshed to a new snapshot', async () => {
    let onChange = null
    let version = 1
    const { user } = await renderWorkspace({
      getState: async () => repositoryState({ files: [STAGED] }),
      getDiff: async () =>
        stagedDiff({
          snapshot: version === 1 ? '1'.repeat(64) : '2'.repeat(64),
          stdout: TWO_HUNK_DIFF.replace('+line 3 edited', `+line 3 v${version}`),
        }),
      onRepositoryChanged: (callback) => { onChange = callback; return () => {} },
    })
    await user.click(lineEntry('@@ -28,7 +28,7 @@'))
    await user.click(screen.getByRole('button', { name: '选择新增行：新文件第 31 行' }))
    expect(screen.getByText('已选 1 行')).toBeInTheDocument()

    version = 2
    await act(async () => { onChange({ reason: 'refs' }) })
    await waitFor(() => expect(screen.getByText(/line 3 v2/)).toBeInTheDocument())
    // 新快照下旧行号不再有效：入口恢复，不能把旧选择直接应用到新 Diff。
    expect(screen.queryByText('已选 1 行')).toBeNull()
    expect(screen.getAllByRole('button', { name: /^按行选择此块：/ })).toHaveLength(2)
  })

  it('drops a line selection when another file is selected', async () => {
    const { user } = await renderWorkspace()
    await user.click(lineEntry('@@ -28,7 +28,7 @@'))
    await user.click(screen.getByRole('button', { name: '选择新增行：新文件第 31 行' }))
    expect(screen.getByText('已选 1 行')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '选择文件 app.js' }))
    await waitFor(() => expect(screen.queryByText('已选 1 行')).toBeNull())
    // 未暂存区域仍然只表达「暂存所选行」，没有混入取消暂存文案。
    expect(screen.getAllByRole('button', { name: /^按行选择此块：/ })).toHaveLength(2)
    expect(screen.queryByRole('button', { name: /^取消暂存所选/ })).toBeNull()
  })

  it('keeps whole-hunk unstaging for a staged symlink but hides the line entry', async () => {
    const { user } = await renderWorkspace({
      getDiff: async () =>
        stagedDiff({
          lineSupport: { ok: false, reason: '符号链接不支持按行操作。请使用整块或整文件操作。' },
        }),
    })
    await user.click(screen.getByRole('button', { name: '选择文件 docs/guide.md' }))
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^取消暂存此块：/ })).toHaveLength(2))
    expect(screen.queryByRole('button', { name: /^按行选择此块：/ })).toBeNull()
    expect(screen.queryByText('按行选择')).toBeNull()
  })

  it('shows the real index-transaction failure instead of pretending the lines were unstaged', async () => {
    const failure = vi.fn(async () => ({
      ok: false,
      direction: 'unstage',
      execution: { ok: false, exitCode: 1, stderr: 'error: patch does not apply' },
      record: { rejected: false },
      reason: '所选行无法从索引中撤回。请刷新后重试；Git 的原始输出已保留在命令账本。',
      state: null,
    }))
    const { user } = await renderWorkspace({ unstageDiffHunkLines: failure })
    await user.click(lineEntry('@@ -1,6 +1,6 @@'))
    await user.click(screen.getByRole('button', { name: '选择新增行：新文件第 3 行' }))
    await user.click(screen.getByRole('button', { name: '取消暂存所选 1 行' }))
    await waitFor(() => {
      expect(screen.getByText('所选行无法从索引中撤回。请刷新后重试；Git 的原始输出已保留在命令账本。')).toBeInTheDocument()
    })
  })

  it('shows the local rejection with the ledger prefix when the index lock is held', async () => {
    const rejected = vi.fn(async () => ({
      ok: false,
      direction: 'unstage',
      execution: null,
      record: { rejected: true, operationId: 'op-rejected' },
      reason: '索引正被另一个 Git 进程使用（index.lock 已存在），请稍后重试。',
      state: null,
    }))
    const { user } = await renderWorkspace({ unstageDiffHunkLines: rejected })
    await user.click(lineEntry('@@ -1,6 +1,6 @@'))
    await user.click(screen.getByRole('button', { name: '选择新增行：新文件第 3 行' }))
    await user.click(screen.getByRole('button', { name: '取消暂存所选 1 行' }))
    await waitFor(() => {
      expect(screen.getByText(/本地校验拒绝，未执行 Git 命令。索引正被另一个 Git 进程使用/)).toBeInTheDocument()
    })
  })

  it('uses English accessible names and notices for line unstaging', async () => {
    const unstageDiffHunkLines = vi.fn(async () => ({
      ok: true,
      direction: 'unstage',
      execution: { ok: true, operationId: 'op-one' },
      selectedLines: 1,
      state: { files: [] },
      reason: '',
    }))
    const view = renderApp({
      getState: async () => repositoryState({ files: [UNSTAGED, STAGED] }),
      getLedger: async () => [],
      getRecentRepositories: async () => [],
      getDiff,
      unstageDiffHunkLines,
      getLanguage: async () => ({
        ok: true,
        language: { locale: 'en-US' },
        effectiveLanguage: 'en-US',
        systemLanguage: 'en-US',
      }),
    })
    const user = userEvent.setup()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Select file docs/guide.md' })).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Select file docs/guide.md' }))
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /^Unstage this hunk:/ })).toHaveLength(2)
    })
    await user.click(screen.getByRole('button', { name: 'Select lines in this hunk: @@ -28,7 +28,7 @@' }))
    await user.click(screen.getByRole('button', { name: 'Select added line: new line 31' }))
    expect(screen.getByText('1 line selected')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Unstage 1 selected line' })).toBeEnabled()
    expect(screen.getByText('Unstage selected lines')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Unstage 1 selected line' }))
    await waitFor(() => expect(screen.getByText('Unstaged the selected line.')).toBeInTheDocument())
    view.unmount()
  })
})

const FAILURE_NOTE = '索引事务未完成，真实索引未改动'

describe('line unstaging ledger labels (rendered)', () => {
  beforeEach(() => setActiveLanguage('zh-CN'))

  it('names the unstaging intent and its failure in the user ledger', async () => {
    const record = ledgerRecordFixture({
      id: 'tx-unstage-failure',
      operationId: 'tx-unstage-failure',
      source: 'user',
      intent: 'Unstage diff lines',
      displayNote: FAILURE_NOTE,
      displayCommand: '',
      command: '',
      argv: [],
      target: 'docs/guide.md',
      hunk: '@@ -1,6 +1,6 @@',
      ok: false,
      exitCode: null,
      failed: true,
      stdout: '',
      stderr: '',
    })
    const view = renderApp({
      getState: async () => repositoryState({ files: [STAGED] }),
      getLedger: async () => [record],
      getRecentRepositories: async () => [],
      getDiff: async () => stagedDiff(),
    })
    const user = userEvent.setup()
    await waitFor(() => expect(view.container.querySelector('.app-shell')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: '命令账本' }))
    // 账本标签与失败状态都按「取消暂存所选行」说话，不再退回泛化的「用户执行」。
    await waitFor(() => expect(screen.getAllByText('取消暂存所选行').length).toBeGreaterThan(0))
    expect(screen.getAllByText(FAILURE_NOTE).length).toBeGreaterThan(0)
    expect(screen.getAllByText('失败').length).toBeGreaterThan(0)
  })
})
