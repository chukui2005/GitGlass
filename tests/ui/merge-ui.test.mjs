// @vitest-environment jsdom
//
// v0.6.11 PR 2「合并与冲突」的真渲染断言：顶栏合并入口、计划面、冲突视图、继续 / 中止与
// 合并工具。断言只看角色 / 可访问名称 / 可见文案，不读源码文本，也不用固定延时。
// 真实 Git 语义由 tests/integration/merge.integration.test.mjs 与真窗口探针覆盖。
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderApp } from '../support/render-app.mjs'
import { repositoryState } from '../support/gitglass-fixtures.mjs'

const REFS = {
  ok: true,
  head: { fullName: 'refs/heads/main', shortName: 'main', commit: 'a'.repeat(40), detached: false, unborn: false, status: '' },
  refs: [
    { fullName: 'refs/heads/main', shortName: 'main', kind: 'local', commit: 'a'.repeat(40) },
    { fullName: 'refs/heads/topic', shortName: 'topic', kind: 'local', commit: 'b'.repeat(40) },
    { fullName: 'refs/remotes/origin/topic', shortName: 'origin/topic', kind: 'remote', commit: 'b'.repeat(40) },
    { fullName: 'refs/tags/v0.6.11', shortName: 'v0.6.11', kind: 'tag', commit: 'c'.repeat(40) },
    { fullName: 'refs/remotes/origin/HEAD', shortName: 'origin/HEAD', kind: 'alias', commit: 'a'.repeat(40), targetRef: 'refs/heads/main' },
  ],
  truncated: false,
  reason: '',
}

const MERGE_PLAN = {
  ok: true,
  blocked: false,
  reason: '',
  plan: { operationId: 'op-merge', displayCommand: 'git merge --no-edit --no-overwrite-ignore -- refs/heads/topic' },
  preview: {
    ref: 'refs/heads/topic',
    branch: 'main',
    head: 'a'.repeat(40),
    headShort: 'aaaaaaa',
    target: 'b'.repeat(40),
    targetShort: 'bbbbbbb',
  },
}

const cleanConflicts = (overrides = {}) => ({
  ok: true,
  files: [],
  unmergedCount: 0,
  mergeInProgress: false,
  mergeHead: '',
  operation: null,
  truncated: false,
  availability: { continue: false, abort: false, mergetool: false },
  reason: '',
  ...overrides,
})

const CONFLICT_FILE = {
  path: 'shared.txt',
  code: 'UU',
  label: '双方都修改',
  stages: { 1: '1'.repeat(40), 2: '2'.repeat(40), 3: '3'.repeat(40) },
}

const mergeConflicts = (overrides = {}) =>
  cleanConflicts({
    files: [CONFLICT_FILE],
    unmergedCount: 1,
    mergeInProgress: true,
    mergeHead: 'b'.repeat(40),
    operation: 'merge',
    availability: { continue: false, abort: true, mergetool: true },
    ...overrides,
  })

const resolvedConflicts = (overrides = {}) =>
  cleanConflicts({
    mergeInProgress: true,
    mergeHead: 'b'.repeat(40),
    operation: 'merge',
    availability: { continue: true, abort: true, mergetool: false },
    ...overrides,
  })

const contextPanel = () => document.querySelector('.context-panel')
const conflictPanel = () => screen.getByRole('region', { name: '合并冲突' })

async function renderMerge(overrides = {}) {
  const view = renderApp({
    getState: async () => repositoryState({ files: [] }),
    getLedger: async () => [],
    getCommits: async () => ({ commits: [] }),
    getBranches: async () => ({ branches: [{ name: 'main', current: true, hash: 'aaaaaaa' }] }),
    getRefs: async () => REFS,
    prepareMerge: vi.fn(async () => MERGE_PLAN),
    executeMerge: vi.fn(async () => ({
      ok: true,
      blocked: false,
      outcome: 'merged',
      reason: '',
      execution: { ok: true, operationId: 'op-merge' },
      state: repositoryState({ files: [] }),
      conflicts: cleanConflicts(),
    })),
    ...overrides,
  })
  const user = userEvent.setup()
  await user.click(await screen.findByLabelText("管理分支与远程仓库"))
  await waitFor(() => {
    expect(screen.getByRole('button', { name: '合并分支' })).toBeInTheDocument()
  })
  return { ...view, user, stub: view.gitglass }
}

describe('merge entry and plan (rendered)', () => {
  it('previews the reviewed command before running the merge', async () => {
    const { user, stub } = await renderMerge()
    await user.click(screen.getByRole('button', { name: '合并分支' }))

    const panel = within(contextPanel())
    expect(panel.getByRole('heading', { name: '合并到 main' })).toBeInTheDocument()
    // 目标引用以完整 ref 为值，界面只显示「分支 topic」这样的短名。
    const select = panel.getByLabelText('待合并的引用')
    expect(within(select).getByRole('option', { name: '分支 topic' })).toHaveValue('refs/heads/topic')
    expect(within(select).getByRole('option', { name: '远程跟踪 origin/topic' })).toHaveValue('refs/remotes/origin/topic')
    expect(within(select).getByRole('option', { name: '标签 v0.6.11' })).toHaveValue('refs/tags/v0.6.11')
    // 当前分支不出现在可合并目标里，符号引用别名也不出现。
    expect(within(select).queryByRole('option', { name: '分支 main' })).toBeNull()
    expect(within(select).queryByRole('option', { name: /origin\/HEAD/ })).toBeNull()

    await user.selectOptions(select, 'refs/heads/topic')
    expect(stub.prepareMerge).not.toHaveBeenCalled()
    await user.click(panel.getByRole('button', { name: '预览合并' }))
    await waitFor(() => expect(stub.prepareMerge).toHaveBeenCalledWith({ ref: 'refs/heads/topic' }))
    expect(stub.executeMerge).not.toHaveBeenCalled()

    expect(panel.getByText('计划执行（尚未运行）')).toBeInTheDocument()
    expect(contextPanel().querySelector('.planned-command')).toHaveTextContent('git merge --no-edit --no-overwrite-ignore -- refs/heads/topic')
    // 预览同时记录双方提交 ID。
    expect(panel.getByTitle('a'.repeat(40))).toHaveTextContent('aaaaaaa')
    expect(panel.getByTitle('b'.repeat(40))).toHaveTextContent('bbbbbbb')

    await user.click(panel.getByRole('button', { name: '确认合并' }))
    await waitFor(() => expect(stub.executeMerge).toHaveBeenCalledWith({ ref: 'refs/heads/topic' }, 'op-merge'))
    expect(await screen.findByText('已创建合并提交。')).toBeInTheDocument()
    // 成功后计划面退出，回到常规检查器。
    await waitFor(() => expect(screen.queryByRole('heading', { name: '合并到 main' })).toBeNull())
  })

  it('drops the reviewed plan when the target changes', async () => {
    const { user } = await renderMerge()
    await user.click(screen.getByRole('button', { name: '合并分支' }))
    const panel = within(contextPanel())
    await user.selectOptions(panel.getByLabelText('待合并的引用'), 'refs/heads/topic')
    await user.click(panel.getByRole('button', { name: '预览合并' }))
    await waitFor(() => expect(panel.getByRole('button', { name: '确认合并' })).toBeInTheDocument())

    await user.selectOptions(panel.getByLabelText('待合并的引用'), 'refs/tags/v0.6.11')
    expect(panel.queryByRole('button', { name: '确认合并' })).toBeNull()
    expect(panel.getByRole('button', { name: '预览合并' })).toBeInTheDocument()
  })

  it('shows the main-process reason instead of a plan when the merge is blocked', async () => {
    const { user } = await renderMerge({
      getState: async () => repositoryState({ files: [] }),
      prepareMerge: vi.fn(async () => ({ ok: false, blocked: true, reason: '工作区存在未提交的变更。请先提交或暂存后再合并。', plan: null, preview: null })),
    })
    await user.click(screen.getByRole('button', { name: '合并分支' }))
    const panel = within(contextPanel())
    await user.selectOptions(panel.getByLabelText('待合并的引用'), 'refs/heads/topic')
    await user.click(panel.getByRole('button', { name: '预览合并' }))
    expect(await panel.findByRole('alert')).toHaveTextContent('工作区存在未提交的变更')
    expect(panel.queryByRole('button', { name: '确认合并' })).toBeNull()
  })

  it('tells the user when there is nothing to merge and keeps the command disabled without a repository', async () => {
    const empty = await renderMerge({ getRefs: async () => ({ ok: true, refs: [], truncated: false, reason: '', head: null }) })
    await empty.user.click(screen.getByRole('button', { name: '合并分支' }))
    expect(within(contextPanel()).getByText('当前仓库没有可合并的分支或标签。')).toBeInTheDocument()
    expect(within(contextPanel()).getByRole('button', { name: '预览合并' })).toBeDisabled()
    empty.unmount()

    // 没有打开仓库时左栏是引导块，合并入口不渲染；命令面板里的条目带原因禁用。
    renderApp({ getState: async () => ({ ok: false, path: '', branch: '', files: [] }) })
    await waitFor(() => expect(screen.getAllByRole('button', { name: '打开仓库' }).length).toBeGreaterThan(0))
    expect(screen.queryByRole('button', { name: '合并分支' })).toBeNull()
    await userEvent.setup().keyboard('{Control>}k{/Control}')
    const palette = within(await screen.findByRole('dialog', { name: '命令面板' }))
    expect(palette.getByRole('option', { name: /合并分支…/ })).toBeDisabled()
    expect(palette.getByRole('option', { name: /合并分支…/ })).toHaveTextContent('请先打开仓库。')
  })

  it('closes the plan with Escape without running anything', async () => {
    const { user, stub } = await renderMerge()
    await user.click(screen.getByRole('button', { name: '合并分支' }))
    expect(within(contextPanel()).getByRole('heading', { name: '合并到 main' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('heading', { name: '合并到 main' })).toBeNull())
    expect(stub.prepareMerge).not.toHaveBeenCalled()
    expect(stub.executeMerge).not.toHaveBeenCalled()
  })
})

describe('conflict view (rendered)', () => {
  it('lists unmerged files and offers continue/abort only while a merge is in progress', async () => {
    await renderMerge({ getConflicts: async () => mergeConflicts() })
    const panel = within(await waitFor(() => conflictPanel()))
    expect(panel.getByRole('button', { name: '选择冲突文件 shared.txt' })).toBeInTheDocument()
    expect(panel.getByText('UU')).toBeInTheDocument()
    // 还有冲突：继续合并不可用，中止可用，并说明原因。
    expect(panel.getByRole('button', { name: '继续合并（创建合并提交）' })).toBeDisabled()
    expect(panel.getByRole('button', { name: '中止合并' })).toBeEnabled()
    expect(panel.getByText('解决并暂存全部冲突后才能继续合并。')).toBeInTheDocument()
  })

  it('enables continue once every conflict is resolved and staged', async () => {
    await renderMerge({ getConflicts: async () => resolvedConflicts() })
    const panel = within(await waitFor(() => conflictPanel()))
    expect(panel.getByText('冲突已全部解决。')).toBeInTheDocument()
    expect(panel.getByRole('button', { name: '继续合并（创建合并提交）' })).toBeEnabled()
  })

  // Stash apply 制造的索引冲突没有 MERGE_HEAD：冲突要能看、能解决，但没有「继续 / 中止」。
  it('keeps the conflict view but drops continue and abort for conflicts without MERGE_HEAD', async () => {
    await renderMerge({
      getConflicts: async () => mergeConflicts({
        mergeInProgress: false,
        mergeHead: '',
        operation: null,
        availability: { continue: false, abort: false, mergetool: true },
      }),
    })
    const panel = within(await waitFor(() => conflictPanel()))
    expect(panel.getByRole('button', { name: '选择冲突文件 shared.txt' })).toBeInTheDocument()
    expect(panel.queryByRole('button', { name: '继续合并（创建合并提交）' })).toBeNull()
    expect(panel.queryByRole('button', { name: '中止合并' })).toBeNull()
    expect(panel.getByText('这些冲突来自其他操作；解决并暂存后按原有流程提交。')).toBeInTheDocument()
  })

  it('points a rebase conflict at the rebase commands instead of the generic hint', async () => {
    await renderMerge({
      getConflicts: async () => mergeConflicts({
        mergeInProgress: false,
        mergeHead: '',
        operation: 'rebase',
        availability: { continue: false, abort: false, mergetool: true },
      }),
    })
    const panel = within(await waitFor(() => conflictPanel()))
    // 变基没有 MERGE_HEAD：继续 / 中止合并按钮绝不出现，提示只给真实命令。
    expect(panel.queryByRole('button', { name: '继续合并（创建合并提交）' })).toBeNull()
    expect(panel.queryByRole('button', { name: '中止合并' })).toBeNull()
    const hint = panel.getByText(/交互式变基产生了冲突/)
    expect(hint).toHaveTextContent('git rebase --continue')
    expect(hint).toHaveTextContent('git rebase --abort')
    expect(panel.queryByText('这些冲突来自其他操作；解决并暂存后按原有流程提交。')).toBeNull()
  })

  it('names git am commands for an am conflict instead of the rebase ones', async () => {
    await renderMerge({
      getConflicts: async () => mergeConflicts({
        mergeInProgress: false,
        mergeHead: '',
        operation: 'am',
        availability: { continue: false, abort: false, mergetool: true },
      }),
    })
    const panel = within(await waitFor(() => conflictPanel()))
    // git am 与 git rebase --apply 共用 rebase-apply，但恢复命令必须分开。
    expect(panel.queryByRole('button', { name: '继续合并（创建合并提交）' })).toBeNull()
    expect(panel.queryByRole('button', { name: '中止合并' })).toBeNull()
    const hint = panel.getByText(/补丁应用（git am）产生了冲突/)
    expect(hint).toHaveTextContent('git am --continue')
    expect(hint).toHaveTextContent('git am --abort')
    expect(hint).not.toHaveTextContent('git rebase --continue')
  })

  it('locates the selected conflict file in the diff pane', async () => {
    const getDiff = vi.fn(async () => ({ ok: true, stdout: '', area: 'unstaged', path: 'shared.txt' }))
    const { user } = await renderMerge({ getConflicts: async () => mergeConflicts(), getDiff })
    const panel = within(await waitFor(() => conflictPanel()))
    await user.click(panel.getByRole('button', { name: '选择冲突文件 shared.txt' }))
    await waitFor(() => expect(getDiff).toHaveBeenCalledWith({ path: 'shared.txt', area: 'unstaged' }))
    // 中间栏换成这个冲突文件的 Diff，标题栏显示真实路径。
    expect(document.querySelector('.main-toolbar')).toHaveTextContent('shared.txt')
  })

  it('marks a conflict handled through the existing staging action', async () => {
    const operate = vi.fn(async () => ({ execution: { ok: true, operationId: 'op-stage' }, state: repositoryState({ files: [] }) }))
    const { user } = await renderMerge({ getConflicts: async () => mergeConflicts(), operate })
    const panel = within(await waitFor(() => conflictPanel()))
    await user.click(panel.getByRole('button', { name: '标记 shared.txt 已处理' }))
    await waitFor(() => expect(operate).toHaveBeenCalledWith('stage', { path: 'shared.txt' }))
    // 合并进行中时顶栏横幅是状态提示，冲突反馈落在冲突视图里。
    expect(await within(conflictPanel()).findByText('已标记为已处理。')).toBeInTheDocument()
  })

  it('starts the merge tool only after previewing the selected conflict file', async () => {
    const prepareMergetool = vi.fn(async () => ({
      ok: true,
      blocked: false,
      reason: '',
      path: 'shared.txt',
      plan: { operationId: 'op-tool', displayCommand: 'git mergetool --no-prompt -- shared.txt' },
    }))
    const executeMergetool = vi.fn(async () => ({
      ok: true,
      blocked: false,
      reason: '',
      path: 'shared.txt',
      stillConflicted: false,
      execution: { ok: true, operationId: 'op-tool' },
      conflicts: resolvedConflicts(),
    }))
    const { user } = await renderMerge({ getConflicts: async () => mergeConflicts(), prepareMergetool, executeMergetool })
    const panel = within(await waitFor(() => conflictPanel()))
    await user.click(panel.getByRole('button', { name: '用合并工具解决 shared.txt' }))

    const inspector = within(contextPanel())
    expect(await inspector.findByRole('heading', { name: '用合并工具处理这个文件' })).toBeInTheDocument()
    await waitFor(() => expect(prepareMergetool).toHaveBeenCalledWith({ path: 'shared.txt' }))
    expect(executeMergetool).not.toHaveBeenCalled()
    expect(contextPanel().querySelector('.planned-command')).toHaveTextContent('git mergetool --no-prompt -- shared.txt')

    await user.click(inspector.getByRole('button', { name: '启动合并工具' }))
    await waitFor(() => expect(executeMergetool).toHaveBeenCalledWith({ path: 'shared.txt' }, 'op-tool'))
    expect(await within(conflictPanel()).findByText('合并工具已处理这个文件。')).toBeInTheDocument()
  })

  it('previews the abort impact and confirms the abort', async () => {
    const prepareMergeAbort = vi.fn(async () => ({
      ok: true,
      blocked: false,
      reason: '',
      plan: { operationId: 'op-abort', displayCommand: 'git merge --abort' },
      preview: { branch: 'main', head: 'a'.repeat(40), headShort: 'aaaaaaa', mergeHead: 'b'.repeat(40), mergeHeadShort: 'bbbbbbb', unmergedCount: 1 },
    }))
    const executeMergeAbort = vi.fn(async () => ({
      ok: true,
      blocked: false,
      reason: '',
      execution: { ok: true, operationId: 'op-abort' },
      conflicts: cleanConflicts(),
    }))
    const { user } = await renderMerge({ getConflicts: async () => mergeConflicts(), prepareMergeAbort, executeMergeAbort })
    const panel = within(await waitFor(() => conflictPanel()))
    await user.click(panel.getByRole('button', { name: '中止合并' }))

    const inspector = within(contextPanel())
    expect(await inspector.findByRole('heading', { name: '确认中止这次合并' })).toBeInTheDocument()
    expect(contextPanel().querySelector('.planned-command')).toHaveTextContent('git merge --abort')
    expect(inspector.getByText('合并前提交')).toBeInTheDocument()
    expect(executeMergeAbort).not.toHaveBeenCalled()

    await user.click(inspector.getByRole('button', { name: '确认中止合并' }))
    await waitFor(() => expect(executeMergeAbort).toHaveBeenCalledWith('op-abort'))
    expect(await within(conflictPanel()).findByText('已中止合并，工作区回到合并前。')).toBeInTheDocument()
  })

  it('shows the conflict view as soon as the merge reports a conflict', async () => {
    let conflicts = cleanConflicts()
    const view = await renderMerge({
      getConflicts: async () => conflicts,
      executeMerge: async () => {
        conflicts = mergeConflicts()
        return {
          ok: false,
          blocked: false,
          outcome: 'conflict',
          reason: '合并产生了冲突；请在冲突面板逐个解决后继续。',
          execution: { ok: false, operationId: 'op-merge' },
          state: repositoryState({ files: [] }),
          conflicts,
        }
      },
    })
    expect(screen.queryByRole('region', { name: '合并冲突' })).toBeNull()
    await view.user.click(screen.getByRole('button', { name: '合并分支' }))
    const panel = within(contextPanel())
    await view.user.selectOptions(panel.getByLabelText('待合并的引用'), 'refs/heads/topic')
    await view.user.click(panel.getByRole('button', { name: '预览合并' }))
    await waitFor(() => expect(panel.getByRole('button', { name: '确认合并' })).toBeInTheDocument())
    await view.user.click(panel.getByRole('button', { name: '确认合并' }))

    // 冲突结局的提示写在冲突视图里（合并进行中时顶栏横幅显示的是状态）。
    expect(await within(await waitFor(() => conflictPanel())).findByText('合并产生了冲突；请在冲突面板解决后继续。')).toBeInTheDocument()
    expect(within(conflictPanel()).getByRole('button', { name: '选择冲突文件 shared.txt' })).toBeInTheDocument()
    // 冲突后计划面退出，交给冲突视图与继续 / 中止。
    await waitFor(() => expect(screen.queryByRole('heading', { name: '合并到 main' })).toBeNull())
  })

  it('jumps to the conflict list from the top bar and the command palette', async () => {
    const { user } = await renderMerge({ getConflicts: async () => mergeConflicts() })
    const entry = await screen.findByRole('button', { name: '处理冲突文件' })
    expect(entry).toBeEnabled()
    await user.click(screen.getByRole('button', { name: '历史审查' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: '历史审查' })).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: '处理冲突文件' }))
    await waitFor(() => expect(within(conflictPanel()).getByRole('button', { name: '选择冲突文件 shared.txt' })).toBeInTheDocument())
  })

  it('offers the merge and conflict commands in the palette', async () => {
    const { user } = await renderMerge({ getConflicts: async () => mergeConflicts() })
    await waitFor(() => expect(screen.getByRole('button', { name: '处理冲突文件' })).toBeInTheDocument())
    await user.keyboard('{Control>}k{/Control}')
    const palette = within(await screen.findByRole('dialog', { name: '命令面板' }))
    expect(palette.getByRole('option', { name: /合并分支…/ })).toBeEnabled()
    expect(palette.getByRole('option', { name: /处理冲突文件/ })).toBeEnabled()
    await user.click(palette.getByRole('option', { name: /合并分支…/ }))
    expect(await screen.findByRole('heading', { name: '合并到 main' })).toBeInTheDocument()
  })
})
