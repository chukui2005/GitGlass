// @vitest-environment jsdom
//
// v0.6.11 PR 1「Stash」的真渲染断言：条目列表（含空态与选中）、保存预览 → 确认、
// 应用预览 → 确认，以及冲突后列出真实冲突文件。真实 Git 往返在
// tests/integration/stash.integration.test.cjs，真窗口在 tests/ui/stash-window.test.cjs。
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderApp } from '../support/render-app.mjs'
import { repositoryState } from '../support/gitglass-fixtures.mjs'

const ENTRY_ID = 'a'.repeat(40)
const OTHER_ID = 'b'.repeat(40)

/** `git stash list` 的一条真实形状。 */
function entryFixture(overrides = {}) {
  return {
    id: ENTRY_ID,
    selector: 'stash@{0}',
    time: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    message: 'On main: 登录页草稿',
    parents: ['1'.repeat(40), '2'.repeat(40)],
    untracked: false,
    ...overrides,
  }
}

function stashStub(overrides = {}) {
  return {
    getState: vi.fn(async () => repositoryState()),
    getLedger: vi.fn(async () => []),
    getBranches: vi.fn(async () => ({ branches: [{ name: 'main', current: true, hash: '1111111' }] })),
    getCommits: vi.fn(async () => ({ commits: [] })),
    listStashes: vi.fn(async () => ({
      ok: true,
      entries: [entryFixture(), entryFixture({ id: OTHER_ID, selector: 'stash@{1}', message: 'On main: 报表调整', untracked: true })],
      truncated: false,
      reason: '',
    })),
    ...overrides,
  }
}

const SAVE_PLAN = {
  ok: true,
  blocked: false,
  reason: '',
  repo: 'C:/work/demo-repo',
  branch: 'main',
  message: '登录页草稿',
  includeUntracked: false,
  changes: {
    tracked: [{ path: 'src/main.jsx', area: 'unstaged', untracked: false }],
    untracked: [{ path: 'notes.md', area: 'untracked', untracked: true }],
    included: [{ path: 'src/main.jsx', area: 'unstaged', untracked: false }],
  },
  plan: {
    phase: 'planned',
    operationId: 'op-stash-save-1',
    intent: 'Save stash',
    argv: ['stash', 'push', '-m', '登录页草稿'],
    displayCommand: 'git stash push -m "登录页草稿"',
    cwd: 'C:/work/demo-repo',
  },
}

const APPLY_PLAN = {
  ok: true,
  blocked: false,
  reason: '',
  id: ENTRY_ID,
  selector: 'stash@{0}',
  message: 'On main: 登录页草稿',
  time: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
  restoreIndex: false,
  repo: 'C:/work/demo-repo',
  branch: 'main',
  entry: entryFixture(),
  plan: {
    phase: 'planned',
    operationId: 'op-stash-apply-1',
    intent: 'Apply stash',
    argv: ['stash', 'apply', ENTRY_ID],
    displayCommand: `git stash apply ${ENTRY_ID}`,
    cwd: 'C:/work/demo-repo',
  },
}

async function renderWorkbench(overrides = {}) {
  const view = renderApp(stashStub(overrides))
  const user = userEvent.setup()
  await user.click(await screen.findByText("搁置改动"))
  const panel = await screen.findByRole('region', { name: 'Stash' })
  return { ...view, user, panel, stub: view.gitglass }
}

describe('stash list (rendered)', () => {
  it('lists entries by full identity and marks untracked content', async () => {
    const { panel, stub } = await renderWorkbench()
    // 身份可核对：完整提交 ID 在条目的 title 里，序号只用于展示。
    const first = await within(panel).findByRole('button', { name: /Stash 条目 stash@\{0\}：On main: 登录页草稿/ })
    expect(first).toHaveAttribute('title', expect.stringContaining(ENTRY_ID))
    expect(within(panel).getByText('stash@{0}')).toBeInTheDocument()
    expect(within(panel).getByText(ENTRY_ID.slice(0, 7))).toBeInTheDocument()
    expect(within(panel).getByText('含未跟踪')).toBeInTheDocument()
    expect(stub.listStashes).toHaveBeenCalled()
  })

  it('shows a clear empty state when there is no entry', async () => {
    const { panel } = await renderWorkbench({
      listStashes: vi.fn(async () => ({ ok: true, entries: [], truncated: false, reason: '' })),
    })
    expect(await within(panel).findByText('没有 Stash 条目。')).toBeInTheDocument()
    expect(within(panel).queryByText('含未跟踪')).toBeNull()
  })

  it('selects an entry and reflects the selection, and refreshes on demand', async () => {
    const { panel, user, stub } = await renderWorkbench()
    const entry = await within(panel).findByRole('button', { name: /Stash 条目 stash@\{0\}/ })
    expect(entry).toHaveAttribute('aria-pressed', 'false')
    await user.click(entry)
    expect(entry).toHaveAttribute('aria-pressed', 'true')

    const calls = stub.listStashes.mock.calls.length
    await user.click(within(panel).getByRole('button', { name: '刷新 Stash 列表' }))
    await waitFor(() => expect(stub.listStashes.mock.calls.length).toBe(calls + 1))
  })

  it('reports a truncated list instead of pretending it is complete', async () => {
    const { panel } = await renderWorkbench({
      listStashes: vi.fn(async () => ({
        ok: true,
        entries: [entryFixture()],
        truncated: true,
        reason: '仅显示部分 Stash 条目（读取被截断）。',
      })),
    })
    expect(await within(panel).findByText('仅显示部分 Stash 条目（读取被截断）。')).toBeInTheDocument()
  })
})

describe('stash save (rendered)', () => {
  it('previews the repository, the message and the included changes before running anything', async () => {
    const { user, stub } = await renderWorkbench({ prepareStashSave: vi.fn(async () => SAVE_PLAN) })
    await user.click(await screen.findByRole('button', { name: '保存 Stash…' }))

    const panel = await screen.findByRole('region', { name: '保存 Stash' })
    expect(within(panel).getByText('这一步不会执行任何命令。')).toBeInTheDocument()
    // 说明是必填的：先不让预览，避免生成一条没有意义的条目。
    expect(within(panel).getByRole('button', { name: '预览保存' })).toBeDisabled()

    await user.type(within(panel).getByLabelText('Stash 说明'), '登录页草稿')
    await user.click(within(panel).getByRole('button', { name: '预览保存' }))

    expect(stub.prepareStashSave).toHaveBeenCalledWith({ message: '登录页草稿', includeUntracked: false })
    expect(stub.executeStashSave).not.toHaveBeenCalled()
    expect(await within(panel).findByText('计划执行（尚未运行）')).toBeInTheDocument()
    expect(panel).toHaveTextContent('git stash push -m "登录页草稿"')
    // 预览写清仓库、分支与将纳入的改动。
    expect(panel).toHaveTextContent('C:/work/demo-repo')
    expect(panel).toHaveTextContent('src/main.jsx')
    expect(panel).toHaveTextContent('未跟踪文件不在本次保存范围内')
    expect(within(panel).getByText('notes.md')).toBeInTheDocument()
  })

  it('drops the reviewed plan as soon as the message or the option changes', async () => {
    const { user } = await renderWorkbench({ prepareStashSave: vi.fn(async () => SAVE_PLAN) })
    await user.click(await screen.findByRole('button', { name: '保存 Stash…' }))
    const panel = await screen.findByRole('region', { name: '保存 Stash' })
    await user.type(within(panel).getByLabelText('Stash 说明'), '登录页草稿')
    await user.click(within(panel).getByRole('button', { name: '预览保存' }))
    expect(await within(panel).findByRole('button', { name: '确认保存 Stash' })).toBeInTheDocument()

    // 说明一改，界面上的内容就不再是核对过的那份计划。
    await user.type(within(panel).getByLabelText('Stash 说明'), '（草稿）')
    await waitFor(() => expect(within(panel).queryByRole('button', { name: '确认保存 Stash' })).toBeNull())
    expect(within(panel).getByRole('button', { name: '预览保存' })).toBeInTheDocument()

    await user.click(within(panel).getByRole('button', { name: '预览保存' }))
    await within(panel).findByRole('button', { name: '确认保存 Stash' })
    await user.click(within(panel).getByLabelText('包含未跟踪文件'))
    await waitFor(() => expect(within(panel).queryByRole('button', { name: '确认保存 Stash' })).toBeNull())
  })

  it('sends the option and the reviewed operationId, then reports the real result', async () => {
    let state = repositoryState()
    const { user, stub } = await renderWorkbench({
      getState: vi.fn(async () => state),
      prepareStashSave: vi.fn(async () => SAVE_PLAN),
      executeStashSave: vi.fn(async () => {
        state = repositoryState({ files: [] })
        return {
          ok: true,
          blocked: false,
          reason: '',
          execution: { ok: true, operationId: 'op-stash-save-1', argv: ['git', 'stash', 'push', '-m', '登录页草稿'] },
          entries: [entryFixture()],
          message: '登录页草稿',
        }
      }),
    })
    await user.click(await screen.findByRole('button', { name: '保存 Stash…' }))
    const panel = await screen.findByRole('region', { name: '保存 Stash' })
    await user.type(within(panel).getByLabelText('Stash 说明'), '登录页草稿')
    await user.click(within(panel).getByLabelText('包含未跟踪文件'))
    await user.click(within(panel).getByRole('button', { name: '预览保存' }))
    await user.click(await within(panel).findByRole('button', { name: '确认保存 Stash' }))

    await waitFor(() =>
      expect(stub.executeStashSave).toHaveBeenCalledWith({ message: '登录页草稿', includeUntracked: true }, 'op-stash-save-1'),
    )
    expect(await screen.findByText('已保存 Stash：登录页草稿')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('region', { name: '保存 Stash' })).toBeNull())
    // 成功后列表跟着真实刷新重新读取。
    await waitFor(() => expect(stub.listStashes.mock.calls.length).toBeGreaterThan(1))
  })

  it('states why there is nothing to save instead of offering a plan', async () => {
    const { user } = await renderWorkbench({
      prepareStashSave: vi.fn(async () => ({
        ok: false,
        blocked: true,
        reason: '没有可保存的改动。',
        plan: null,
        changes: { tracked: [], untracked: [], included: [] },
      })),
    })
    await user.click(await screen.findByRole('button', { name: '保存 Stash…' }))
    const panel = await screen.findByRole('region', { name: '保存 Stash' })
    await user.type(within(panel).getByLabelText('Stash 说明'), '空改动')
    await user.click(within(panel).getByRole('button', { name: '预览保存' }))

    expect(await within(panel).findByRole('alert')).toHaveTextContent('没有可保存的改动。')
    expect(within(panel).queryByRole('button', { name: '确认保存 Stash' })).toBeNull()
    expect(within(panel).queryByText('计划执行（尚未运行）')).toBeNull()
  })
})

describe('stash apply (rendered)', () => {
  it('previews an explicit entry by full commit id and applies it with the reviewed operationId', async () => {
    let entries = [{ id: ENTRY_ID, selector: 'stash@{0}', time: APPLY_PLAN.time, message: 'On main: 登录页草稿', untracked: false }]
    const { user, stub, panel } = await renderWorkbench({
      listStashes: vi.fn(async () => ({ ok: true, entries, truncated: false, reason: '' })),
      prepareStashApply: vi.fn(async () => APPLY_PLAN),
      executeStashApply: vi.fn(async () => {
        entries = []
        return {
          ok: true,
          blocked: false,
          conflicted: false,
          conflictedPaths: [],
          reason: '',
          execution: { ok: true, operationId: 'op-stash-apply-1', argv: ['git', 'stash', 'apply', ENTRY_ID] },
          entries,
          id: ENTRY_ID,
          restoreIndex: false,
        }
      }),
    })
    await user.click(await within(panel).findByRole('button', { name: '应用 stash@{0}' }))

    expect(stub.prepareStashApply).toHaveBeenCalledWith({ id: ENTRY_ID, restoreIndex: false })
    const context = await screen.findByRole('region', { name: '应用 Stash' })
    // 预览把完整提交 ID 与真实命令都摊开，序号只作展示。
    expect(context).toHaveTextContent(ENTRY_ID)
    expect(context).toHaveTextContent(`git stash apply ${ENTRY_ID}`)

    await user.click(within(context).getByRole('button', { name: '确认应用 Stash' }))
    await waitFor(() =>
      expect(stub.executeStashApply).toHaveBeenCalledWith({ id: ENTRY_ID, restoreIndex: false }, 'op-stash-apply-1'),
    )
    expect(await screen.findByText('已应用 Stash，条目仍然保留。')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('region', { name: '应用 Stash' })).toBeNull())
  })

  it('re-previews when the index option changes', async () => {
    const prepareStashApply = vi.fn(async (request) => ({
      ...APPLY_PLAN,
      restoreIndex: request.restoreIndex,
      plan: { ...APPLY_PLAN.plan, operationId: `op-${request.restoreIndex ? 'index' : 'plain'}`, argv: ['stash', 'apply', ...(request.restoreIndex ? ['--index'] : []), ENTRY_ID], displayCommand: `git stash apply ${request.restoreIndex ? '--index ' : ''}${ENTRY_ID}` },
    }))
    const { user, panel } = await renderWorkbench({ prepareStashApply })
    await user.click(await within(panel).findByRole('button', { name: '应用 stash@{0}' }))
    const context = await screen.findByRole('region', { name: '应用 Stash' })

    await user.click(within(context).getByLabelText('恢复暂存状态'))
    await waitFor(() => expect(prepareStashApply).toHaveBeenLastCalledWith({ id: ENTRY_ID, restoreIndex: true }))
    expect(await within(context).findByText(`git stash apply --index ${ENTRY_ID}`)).toBeInTheDocument()
  })

  it('lists the real conflicted files after a conflict and keeps the entry usable', async () => {
    const { user, panel, container } = await renderWorkbench({
      prepareStashApply: vi.fn(async () => APPLY_PLAN),
      executeStashApply: vi.fn(async () => ({
        ok: false,
        blocked: false,
        conflicted: true,
        conflictedPaths: ['src/app.js', 'docs/guide.md'],
        reason: '应用时发生冲突：请先处理列出的文件。',
        execution: { ok: false, operationId: 'op-stash-apply-1', argv: ['git', 'stash', 'apply', ENTRY_ID], exitCode: 1 },
        entries: [entryFixture()],
        id: ENTRY_ID,
        restoreIndex: false,
        state: repositoryState(),
      })),
    })
    await user.click(await within(panel).findByRole('button', { name: '应用 stash@{0}' }))
    const context = await screen.findByRole('region', { name: '应用 Stash' })
    await user.click(within(context).getByRole('button', { name: '确认应用 Stash' }))

    // 冲突文件来自真实索引读取，界面只列路径，不编造「已解决」。
    expect(await within(context).findByText('src/app.js')).toBeInTheDocument()
    expect(within(context).getByText('docs/guide.md')).toBeInTheDocument()
    expect(within(context).getByText('条目仍然保留，可再次应用。')).toBeInTheDocument()
    expect(within(context).getByText('应用时发生冲突：请先处理列出的文件。')).toBeInTheDocument()
    // 通知横幅同时播报这次结果，方便读屏用户。
    expect(container.querySelector('.app-notice')).toHaveTextContent('应用时发生冲突：请先处理列出的文件。')
    // 预览已用掉：再次应用必须先重新预览。
    expect(within(context).queryByRole('button', { name: '确认应用 Stash' })).toBeNull()
  })

  it('closes the review panel with Escape without running anything', async () => {
    const { user, stub, panel } = await renderWorkbench({ prepareStashApply: vi.fn(async () => APPLY_PLAN) })
    await user.click(await within(panel).findByRole('button', { name: '应用 stash@{0}' }))
    await screen.findByRole('region', { name: '应用 Stash' })
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('region', { name: '应用 Stash' })).toBeNull())
    expect(stub.executeStashApply).not.toHaveBeenCalled()
  })

  it('offers the save entry from the command palette as well', async () => {
    const { user, container } = await renderWorkbench()
    const topbar = within(container.querySelector('header.topbar'))
    await user.click(topbar.getByRole('button', { name: '命令面板' }))
    const palette = await screen.findByRole('dialog', { name: '命令面板' })
    await user.type(within(palette).getByRole('textbox', { name: '搜索命令' }), 'stash')
    await user.click(within(palette).getByRole('option', { name: /保存 Stash…/ }))
    expect(await screen.findByRole('region', { name: '保存 Stash' })).toBeInTheDocument()
  })
})
