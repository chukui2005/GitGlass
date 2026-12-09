// @vitest-environment jsdom
//
// 按行暂存（首版）的真渲染断言：块头入口、行标记开关的可访问名称与
// aria-pressed、只回传「文件 + 快照 + 块 + 行号」的载荷、取消/刷新/切换文件后
// 旧选择失效、中英文文案与键盘操作。真实 Git 语义由
// tests/integration/line-stage.integration.test.cjs 覆盖。
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderApp } from '../support/render-app.mjs'
import { fileFixture, ledgerRecordFixture, repositoryState } from '../support/gitglass-fixtures.mjs'
import { setActiveLanguage } from '../../src/i18n.js'

const TWO_HUNK_DIFF = [
  'diff --git a/app.js b/app.js',
  'index 1111111..2222222 100644',
  '--- a/app.js',
  '+++ b/app.js',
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

const APP_HUNKS = [
  { index: 0, range: '@@ -1,6 +1,6 @@', oldStart: 1, oldLines: 6, newStart: 1, newLines: 6, contentHash: 'a'.repeat(64) },
  { index: 1, range: '@@ -28,7 +28,7 @@', oldStart: 28, oldLines: 7, newStart: 28, newLines: 7, contentHash: 'b'.repeat(64) },
]

const UNSTAGED = fileFixture({ path: 'app.js' })
const STAGED = fileFixture({ path: 'docs/guide.md', area: 'staged' })

function diffResult(overrides = {}) {
  return {
    ok: true,
    stdout: TWO_HUNK_DIFF,
    area: 'unstaged',
    path: 'app.js',
    snapshot: 'c'.repeat(64),
    hunkSupport: { ok: true, reason: '', hunks: APP_HUNKS },
    lineSupport: { ok: true, reason: '' },
    ...overrides,
  }
}

async function renderWorkspace(overrides = {}) {
  const stub = {
    getState: async () => repositoryState({ files: [UNSTAGED, STAGED] }),
    getLedger: async () => [],
    getRecentRepositories: async () => [],
    getDiff: async () => diffResult(),
    ...overrides,
  }
  const view = renderApp(stub)
  const user = userEvent.setup()
  await waitFor(() => {
    expect(screen.getAllByRole('button', { name: /^按行选择此块：/ })).toHaveLength(2)
  })
  return { ...view, stub, user }
}

const lineEntry = (range) => screen.getByRole('button', { name: `按行选择此块：${range}` })
const lineToggle = (name) => screen.getByRole('button', { name })

describe('line staging in the workbench (rendered)', () => {
  beforeEach(() => setActiveLanguage('zh-CN'))

  it('offers per-hunk line selection and sends only the file, snapshot, hunk and line indexes', async () => {
    const applyDiffHunkLines = vi.fn(async () => ({
      ok: true,
      execution: { ok: true, operationId: 'op-lines' },
      selectedLines: 2,
      state: { files: [] },
      reason: '',
    }))
    const { user } = await renderWorkspace({ applyDiffHunkLines })

    // 按行入口与按块入口并存，名称里带块位置；上下文行没有开关。
    expect(screen.getAllByRole('button', { name: /^暂存此块：/ })).toHaveLength(2)
    expect(screen.queryByRole('button', { name: /^选择新增行/ })).toBeNull()

    await user.click(lineEntry('@@ -28,7 +28,7 @@'))
    // 只有正在选择的块把改动行标记变成开关；第一块保持只读。
    expect(screen.getAllByRole('button', { name: /^选择新增行/ })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: /^选择删除行/ })).toHaveLength(1)
    expect(screen.getByRole('button', { name: '选择删除行：原文件第 31 行' })).toBeInTheDocument()
    const add = screen.getByRole('button', { name: '选择新增行：新文件第 31 行' })
    const remove = screen.getByRole('button', { name: '选择删除行：原文件第 31 行' })

    await user.click(add)
    expect(add).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('已选 1 行')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '暂存所选 1 行' })).toBeEnabled()

    await user.click(remove)
    expect(remove).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('已选 2 行')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '暂存所选 2 行' }))

    await waitFor(() => expect(applyDiffHunkLines).toHaveBeenCalledTimes(1))
    const payload = applyDiffHunkLines.mock.calls[0][0]
    expect(payload).toEqual({
      path: 'app.js',
      snapshot: 'c'.repeat(64),
      hunk: APP_HUNKS[1],
      lines: [3, 4],
    })
    // 载荷里没有命令、补丁、块头文本或第二个仓库路径。
    const serialized = JSON.stringify(payload)
    for (const forbidden of ['apply', 'patch', 'argv', 'line 31 edited', 'D:/', 'C:/']) {
      expect(serialized).not.toContain(forbidden)
    }
    await waitFor(() => expect(screen.getByText('已暂存所选 2 行。')).toBeInTheDocument())
  })

  it('supports keyboard selection and Escape to cancel without staging anything', async () => {
    const applyDiffHunkLines = vi.fn()
    const { user } = await renderWorkspace({ applyDiffHunkLines })
    await user.click(lineEntry('@@ -1,6 +1,6 @@'))

    const toggle = lineToggle('选择新增行：新文件第 3 行')
    await waitFor(() => expect(toggle).toBeEnabled())
    toggle.focus()
    await user.keyboard('{Enter}')
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('已选 1 行')).toBeInTheDocument()
    // Enter 不能冒泡成「在编辑器中打开第 3 行」的导航动作。
    expect(applyDiffHunkLines).not.toHaveBeenCalled()

    // Esc 取消整个按行选择：入口恢复，行开关消失，没有发出任何写请求。
    await user.keyboard('{Escape}')
    expect(screen.queryByText('已选 1 行')).toBeNull()
    expect(screen.queryByRole('button', { name: /^选择新增行/ })).toBeNull()
    expect(lineEntry('@@ -1,6 +1,6 @@')).toBeInTheDocument()
    expect(applyDiffHunkLines).not.toHaveBeenCalled()
  })

  it('clears the selection with the explicit cancel button and keeps the hunk entry usable', async () => {
    const { user } = await renderWorkspace()
    await user.click(lineEntry('@@ -28,7 +28,7 @@'))
    await user.click(lineToggle('选择新增行：新文件第 31 行'))
    expect(screen.getByText('已选 1 行')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '取消按行选择' }))
    expect(screen.queryByText('已选 1 行')).toBeNull()
    expect(lineEntry('@@ -28,7 +28,7 @@')).toBeEnabled()
    // 取消后仍可使用现有的整块暂存入口。
    expect(screen.getByRole('button', { name: '暂存此块：@@ -28,7 +28,7 @@' })).toBeEnabled()
  })

  it('keeps the selected file and the commit draft after staging the selected lines', async () => {
    const applyDiffHunkLines = vi.fn(async () => ({
      ok: true,
      execution: { ok: true, operationId: 'op-lines' },
      selectedLines: 1,
      state: { files: [] },
      reason: '',
    }))
    const { user } = await renderWorkspace({ applyDiffHunkLines })
    await user.type(screen.getByLabelText('提交说明'), 'feat: keep this draft')
    await user.click(lineEntry('@@ -1,6 +1,6 @@'))
    await user.click(lineToggle('选择新增行：新文件第 3 行'))
    await user.click(screen.getByRole('button', { name: '暂存所选 1 行' }))
    await waitFor(() => expect(screen.getByText('已暂存所选 1 行。')).toBeInTheDocument())

    // 刷新后仍停在同一文件（同一区域消失时才回落到同路径的另一区域），草稿不丢。
    expect(screen.getByLabelText('提交说明')).toHaveValue('feat: keep this draft')
    expect(screen.getByText(/line 3 edited/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '选择文件 app.js' })).toBeInTheDocument()
  })

  it('offers line selection alongside whole-hunk unstaging for staged diffs', async () => {
    const { user } = await renderWorkspace({
      getDiff: async (file) =>
        file.area === 'staged'
          ? diffResult({ area: 'staged', path: 'docs/guide.md', stdout: TWO_HUNK_DIFF.replaceAll('app.js', 'docs/guide.md') })
          : diffResult(),
    })
    await user.click(screen.getByRole('button', { name: '选择文件 docs/guide.md' }))
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /^取消暂存此块：/ })).toHaveLength(2)
    })
    // 已暂存区域同时保留整块入口与按行入口；按行方向由区域决定（取消暂存）。
    expect(screen.getAllByRole('button', { name: /^按行选择此块：/ })).toHaveLength(2)
    await user.click(lineEntry('@@ -1,6 +1,6 @@'))
    expect(screen.getByText('取消暂存所选行')).toBeInTheDocument()
  })

  it('does not offer line staging when the main process refused the diff', async () => {
    renderApp({
      getState: async () => repositoryState({ files: [UNSTAGED] }),
      getLedger: async () => [],
      getRecentRepositories: async () => [],
      getDiff: async () => diffResult({ hunkSupport: { ok: false, reason: '这是二进制或无法按文本显示的差异，暂不支持按块操作。请使用整文件操作。', hunks: [] } }),
    })
    await waitFor(() => {
      expect(screen.getByText(/line 3 edited/)).toBeInTheDocument()
    })
    expect(screen.queryByRole('button', { name: /^按行选择此块：/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /^暂存此块：/ })).toBeNull()
  })

  it('drops a line selection when another file is selected', async () => {
    const diffFor = (path, marker) =>
      diffResult({
        path,
        snapshot: path === 'app.js' ? 'a'.repeat(64) : 'b'.repeat(64),
        stdout: TWO_HUNK_DIFF.replaceAll('app.js', path).replace('+line 3 edited', `+line 3 ${marker}`),
      })
    const { user } = await renderWorkspace({
      getState: async () => repositoryState({ files: [fileFixture({ path: 'app.js' }), fileFixture({ path: 'notes.md' })] }),
      getDiff: async (file) => diffFor(file.path, file.path === 'app.js' ? 'from app' : 'from notes'),
    })
    await waitFor(() => expect(screen.getByText(/line 3 from app/)).toBeInTheDocument())

    await user.click(lineEntry('@@ -28,7 +28,7 @@'))
    await user.click(lineToggle('选择新增行：新文件第 31 行'))
    expect(screen.getByText('已选 1 行')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '选择文件 notes.md' }))
    await waitFor(() => expect(screen.getByText(/line 3 from notes/)).toBeInTheDocument())
    expect(screen.queryByText('已选 1 行')).toBeNull()
    expect(screen.getAllByRole('button', { name: /^按行选择此块：/ })).toHaveLength(2)

    // 切回旧文件也不能恢复旧选择：它属于旧的 Diff 快照。
    await user.click(screen.getByRole('button', { name: '选择文件 app.js' }))
    await waitFor(() => expect(screen.getByText(/line 3 from app/)).toBeInTheDocument())
    expect(screen.queryByText('已选 1 行')).toBeNull()
    expect(screen.queryByRole('button', { name: /^选择新增行/ })).toBeNull()
  })

  it('clears an active line selection when the diff is refreshed to a new snapshot', async () => {
    let onChange = null
    let version = 1
    const getState = async () => repositoryState({ files: [UNSTAGED] })
    const getDiff = async () =>
      diffResult({
        snapshot: version === 1 ? '1'.repeat(64) : '2'.repeat(64),
        stdout: TWO_HUNK_DIFF.replace('+line 3 edited', `+line 3 v${version}`),
      })
    const { user } = await renderWorkspace({
      getState,
      getDiff,
      onRepositoryChanged: (callback) => { onChange = callback; return () => {} },
    })
    await user.click(lineEntry('@@ -28,7 +28,7 @@'))
    await user.click(lineToggle('选择新增行：新文件第 31 行'))
    expect(screen.getByText('已选 1 行')).toBeInTheDocument()

    version = 2
    await act(async () => { onChange({ reason: 'refs' }) })
    await waitFor(() => expect(screen.getByText(/line 3 v2/)).toBeInTheDocument())
    // 新快照下旧行号不再有效：入口恢复，不能把旧选择直接应用到新 Diff。
    expect(screen.queryByText('已选 1 行')).toBeNull()
    expect(screen.getAllByRole('button', { name: /^按行选择此块：/ })).toHaveLength(2)
  })

  it('shows the real Git failure instead of pretending the lines were staged', async () => {
    const failure = vi.fn(async () => ({
      ok: false,
      execution: { ok: false, exitCode: 128, stderr: 'error: patch failed' },
      record: { rejected: false },
      reason: '所选行无法应用到索引。请刷新后重试；Git 的原始输出已保留在命令账本。',
      state: null,
    }))
    const { user } = await renderWorkspace({ applyDiffHunkLines: failure })
    await user.click(lineEntry('@@ -1,6 +1,6 @@'))
    await user.click(lineToggle('选择新增行：新文件第 3 行'))
    await user.click(screen.getByRole('button', { name: '暂存所选 1 行' }))
    await waitFor(() => {
      expect(screen.getByText('所选行无法应用到索引。请刷新后重试；Git 的原始输出已保留在命令账本。')).toBeInTheDocument()
    })
  })

  it('shows the local rejection with the ledger semantics when the snapshot is stale', async () => {
    const rejected = vi.fn(async () => ({
      ok: false,
      execution: null,
      record: { rejected: true, operationId: 'op-rejected' },
      reason: 'Diff 已过期：读取之后工作区或仓库发生了变化，请刷新后重试。',
      state: null,
    }))
    const { user } = await renderWorkspace({ applyDiffHunkLines: rejected })
    await user.click(lineEntry('@@ -1,6 +1,6 @@'))
    await user.click(lineToggle('选择新增行：新文件第 3 行'))
    await user.click(screen.getByRole('button', { name: '暂存所选 1 行' }))
    await waitFor(() => {
      expect(screen.getByText(/本地校验拒绝，未执行 Git 命令。Diff 已过期/)).toBeInTheDocument()
    })
  })

  it('shows the complete English notice for a single staged line', async () => {
    const applyDiffHunkLines = vi.fn(async () => ({
      ok: true,
      execution: { ok: true, operationId: 'op-one' },
      selectedLines: 1,
      state: { files: [] },
      reason: '',
    }))
    renderApp({
      getState: async () => repositoryState({ files: [UNSTAGED, STAGED] }),
      getLedger: async () => [],
      getRecentRepositories: async () => [],
      getDiff: async () => diffResult(),
      applyDiffHunkLines,
      getLanguage: async () => ({
        ok: true,
        language: { locale: 'en-US' },
        effectiveLanguage: 'en-US',
        systemLanguage: 'en-US',
      }),
    })
    const user = userEvent.setup()
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /^Select lines in this hunk:/ })).toHaveLength(2)
    })
    await user.click(screen.getByRole('button', { name: 'Select lines in this hunk: @@ -28,7 +28,7 @@' }))
    await user.click(screen.getByRole('button', { name: 'Select added line: new line 31' }))
    await user.click(screen.getByRole('button', { name: 'Stage 1 selected line' }))
    await waitFor(() => expect(screen.getByText('Staged the selected line.')).toBeInTheDocument())
  })

  it('shows the complete English notice for two or more staged lines', async () => {
    const applyDiffHunkLines = vi.fn(async () => ({
      ok: true,
      execution: { ok: true, operationId: 'op-two' },
      selectedLines: 2,
      state: { files: [] },
      reason: '',
    }))
    renderApp({
      getState: async () => repositoryState({ files: [UNSTAGED, STAGED] }),
      getLedger: async () => [],
      getRecentRepositories: async () => [],
      getDiff: async () => diffResult(),
      applyDiffHunkLines,
      getLanguage: async () => ({
        ok: true,
        language: { locale: 'en-US' },
        effectiveLanguage: 'en-US',
        systemLanguage: 'en-US',
      }),
    })
    const user = userEvent.setup()
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /^Select lines in this hunk:/ })).toHaveLength(2)
    })
    await user.click(screen.getByRole('button', { name: 'Select lines in this hunk: @@ -28,7 +28,7 @@' }))
    await user.click(screen.getByRole('button', { name: 'Select added line: new line 31' }))
    await user.click(screen.getByRole('button', { name: 'Select deleted line: original line 31' }))
    await user.click(screen.getByRole('button', { name: 'Stage 2 selected lines' }))
    await waitFor(() => expect(screen.getByText('Staged the 2 selected lines.')).toBeInTheDocument())
  })

  it('re-renders a multi-line success notice in the new language after switching language', async () => {
    const applyDiffHunkLines = vi.fn(async () => ({
      ok: true,
      execution: { ok: true, operationId: 'op-switch' },
      selectedLines: 2,
      state: { files: [] },
      reason: '',
    }))
    const { user } = await renderWorkspace({ applyDiffHunkLines })
    await user.click(lineEntry('@@ -28,7 +28,7 @@'))
    await user.click(lineToggle('选择新增行：新文件第 31 行'))
    await user.click(lineToggle('选择删除行：原文件第 31 行'))
    await user.click(screen.getByRole('button', { name: '暂存所选 2 行' }))
    await waitFor(() => expect(screen.getByText('已暂存所选 2 行。')).toBeInTheDocument())
    // 钉住提示，避免切换语言期间自动收起影响断言。
    await user.click(screen.getByRole('button', { name: '钉住' }))

    await user.click(screen.getByRole('button', { name: '设置' }))
    const dialog = await screen.findByRole('dialog', { name: '设置' })
    await user.click(within(dialog).getByRole('radio', { name: 'English' }))
    await waitFor(() => expect(screen.getByText('Staged the 2 selected lines.')).toBeInTheDocument())
    expect(screen.queryByText('已暂存所选 2 行。')).toBeNull()
  })

  it('uses English accessible names and a singular count when the interface is English', async () => {
    const view = renderApp({
      getState: async () => repositoryState({ files: [UNSTAGED, STAGED] }),
      getLedger: async () => [],
      getRecentRepositories: async () => [],
      getDiff: async () => diffResult(),
      getLanguage: async () => ({
        ok: true,
        language: { locale: 'en-US' },
        effectiveLanguage: 'en-US',
        systemLanguage: 'en-US',
      }),
    })
    const user = userEvent.setup()
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /^Select lines in this hunk:/ })).toHaveLength(2)
    })
    await user.click(screen.getByRole('button', { name: 'Select lines in this hunk: @@ -28,7 +28,7 @@' }))
    expect(screen.getByRole('button', { name: 'Select added line: new line 31' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Select deleted line: original line 31' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Select added line: new line 31' }))
    expect(screen.getByText('1 line selected')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stage 1 selected line' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Clear the line selection' })).toBeInTheDocument()
    expect(screen.getByText('Stage selected lines')).toBeInTheDocument()
    view.unmount()
  })
})

const SUCCESS_NOTE = '索引事务完成：临时索引校验通过，真实索引已原子替换'
const FAILURE_NOTE = '索引事务未完成，真实索引未改动'
const TEMP_COMMAND = 'git apply --cached --whitespace=nowarn --no-ignore-whitespace -'
const SUCCESS_NOTE_EN = 'Index transaction complete: the temporary index passed verification and the real index was atomically replaced'
const FAILURE_NOTE_EN = 'The index transaction did not finish; the real index is unchanged'

function ledgerRecords() {
  return [
    ledgerRecordFixture({
      id: 'tx-success',
      operationId: 'tx-success',
      source: 'user',
      intent: 'Stage diff lines',
      displayNote: SUCCESS_NOTE,
      displayCommand: '',
      command: '',
      argv: [],
      target: 'app.js',
      hunk: '@@ -28,7 +28,7 @@',
      ok: true,
      exitCode: null,
      stdout: '',
      stderr: '',
    }),
    ledgerRecordFixture({
      id: 'tx-failure',
      operationId: 'tx-failure',
      source: 'user',
      intent: 'Stage diff lines',
      displayNote: FAILURE_NOTE,
      displayCommand: '',
      command: '',
      argv: [],
      target: 'app.js',
      hunk: '@@ -1,6 +1,6 @@',
      ok: false,
      exitCode: null,
      failed: true,
      stdout: '',
      stderr: '',
    }),
    ledgerRecordFixture({
      id: 'temp-apply',
      operationId: 'temp-apply',
      source: 'background',
      intent: 'Apply line patch to temporary index',
      displayCommand: TEMP_COMMAND,
      command: TEMP_COMMAND,
      argv: ['git', 'apply', '--cached', '--whitespace=nowarn', '--no-ignore-whitespace', '-'],
      target: 'app.js',
      hunk: '@@ -28,7 +28,7 @@',
      ok: true,
      exitCode: 0,
      stdout: '',
      stderr: '',
    }),
  ]
}

async function renderLedgerWorkspace() {
  const records = ledgerRecords()
  const view = renderApp({
    getState: async () => repositoryState({ files: [UNSTAGED] }),
    // 保持同一批记录对象，避免刷新把账本筛选重置回「用户操作」。
    getLedger: async () => records,
    getRecentRepositories: async () => [],
    getDiff: async () => diffResult(),
  })
  const user = userEvent.setup()
  await waitFor(() => expect(view.container.querySelector('.app-shell')).toBeInTheDocument())
  await user.click(screen.getByRole('button', { name: '命令账本' }))
  await waitFor(() => expect(screen.getAllByText(SUCCESS_NOTE).length).toBeGreaterThan(0))
  return { ...view, user }
}

describe('line staging ledger transaction notes (rendered)', () => {
  beforeEach(() => setActiveLanguage('zh-CN'))

  it('translates transaction notes but keeps real Git commands verbatim', async () => {
    const { user } = await renderLedgerWorkspace()
    // 用户筛选：事务说明是应用文案，不是伪造的 Git 命令。
    expect(screen.getAllByText(SUCCESS_NOTE).length).toBeGreaterThan(0)
    expect(screen.getAllByText(FAILURE_NOTE).length).toBeGreaterThan(0)
    expect(screen.getAllByText('索引事务说明').length).toBeGreaterThan(0)
    expect(screen.queryByText(TEMP_COMMAND)).toBeNull()

    // 系统读取筛选：真实临时索引 apply 命令原样显示（先展开该次刷新分组）。
    await user.click(screen.getByRole('button', { name: /^系统读取/ }))
    await user.click(screen.getByRole('button', { name: /刷新工作区/ }))
    await waitFor(() => expect(screen.getByText(TEMP_COMMAND)).toBeInTheDocument())

    // 切回全部，切换到英文后事务说明翻译，真实命令保持原样。
    await user.click(screen.getByRole('button', { name: /^全部/ }))
    await user.click(screen.getByRole('button', { name: '设置' }))
    const dialog = await screen.findByRole('dialog', { name: '设置' })
    await user.click(within(dialog).getByRole('radio', { name: 'English' }))
    await waitFor(() => expect(screen.getAllByText(SUCCESS_NOTE_EN).length).toBeGreaterThan(0))
    expect(screen.getAllByText(FAILURE_NOTE_EN).length).toBeGreaterThan(0)
    expect(screen.getByText(TEMP_COMMAND)).toBeInTheDocument()
    expect(screen.queryByText(SUCCESS_NOTE)).toBeNull()
    expect(screen.getAllByText('Index transaction').length).toBeGreaterThan(0)
  })
})

const LOCAL_REJECTIONS = [
  {
    label: 'split index',
    reason: '仓库启用了 split index，按行暂存无法可靠保留该索引格式；请使用整文件操作。',
    english: 'This repository uses a split index. Line staging cannot reliably preserve that index format; use whole-file staging.',
  },
  {
    label: 'sparse index',
    reason: '仓库启用了 sparse index，按行暂存无法可靠保留该索引格式；请使用整文件操作。',
    english: 'This repository uses a sparse index. Line staging cannot reliably preserve that index format; use whole-file staging.',
  },
  {
    label: 'stale snapshot',
    reason: 'Diff 已过期：读取之后工作区或仓库发生了变化，请刷新后重试。',
    english: 'The diff is stale: the working tree or repository changed after it was read. Refresh and try again.',
  },
]

async function renderRejectionWorkspace(language, reason) {
  const english = language === 'en-US'
  const applyDiffHunkLines = vi.fn(async () => ({
    ok: false,
    execution: null,
    record: { rejected: true, operationId: 'op-rejected' },
    reason,
    state: null,
  }))
  const view = renderApp({
    getState: async () => repositoryState({ files: [UNSTAGED] }),
    getLedger: async () => [],
    getRecentRepositories: async () => [],
    getDiff: async () => diffResult(),
    applyDiffHunkLines,
    ...(english
      ? {
          getLanguage: async () => ({
            ok: true,
            language: { locale: 'en-US' },
            effectiveLanguage: 'en-US',
            systemLanguage: 'en-US',
          }),
        }
      : {}),
  })
  const user = userEvent.setup()
  await waitFor(() => {
    expect(screen.getAllByRole('button', { name: english ? /^Select lines in this hunk:/ : /^按行选择此块：/ })).toHaveLength(2)
  })
  await user.click(screen.getByRole('button', { name: english ? 'Select lines in this hunk: @@ -1,6 +1,6 @@' : '按行选择此块：@@ -1,6 +1,6 @@' }))
  await user.click(screen.getByRole('button', { name: english ? 'Select added line: new line 3' : '选择新增行：新文件第 3 行' }))
  await user.click(screen.getByRole('button', { name: english ? 'Stage 1 selected line' : '暂存所选 1 行' }))
  return { ...view, user, english }
}

describe('line staging local rejection notices (rendered)', () => {
  beforeEach(() => setActiveLanguage('zh-CN'))

  for (const item of LOCAL_REJECTIONS) {
    it(`renders the complete Chinese prefix and reason for ${item.label}`, async () => {
      await renderRejectionWorkspace('zh-CN', item.reason)
      await waitFor(() => {
        expect(screen.getByText(`本地校验拒绝，未执行 Git 命令。${item.reason}`)).toBeInTheDocument()
      })
    })

    it(`renders the complete English prefix and reason for ${item.label}`, async () => {
      await renderRejectionWorkspace('en-US', item.reason)
      await waitFor(() => {
        expect(screen.getByText(`Local validation rejected the request; no Git command ran. ${item.english}`)).toBeInTheDocument()
      })
    })
  }
})
