// @vitest-environment jsdom
//
// 撤销单个提交（revert）的真渲染断言：在历史审查里选中一个提交后，右栏出现
// 「撤销此提交」→ 计划面（源提交 / 当前分支 / 固定命令 / 风险）→「确认撤销」才执行，
// 执行后按 Git 的真实结局（成功 / 冲突 / 空结果）收尾。
// 断言只看角色 / 可访问名称 / 可见文案，不读源码文本，也不用固定延时。
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createElement } from 'react'
import { renderApp } from '../support/render-app.mjs'
import '../support/english-catalog.mjs'
import { I18nProvider, hasChinese, setActiveLanguage } from '../../src/i18n.js'
import { RevertContext } from '../../src/revert-panel.jsx'
import {
  commitDetailFixture,
  commitFixture,
  minutesAgo,
  repositoryState,
} from '../support/gitglass-fixtures.mjs'

const HEAD_COMMIT = commitFixture({
  hash: '1'.repeat(40),
  shortHash: '1111111',
  subject: '补上账本的耗时列',
  refs: ['HEAD -> main'],
  authoredAt: minutesAgo(3),
})
const SOURCE_COMMIT = commitFixture({
  hash: 'c'.repeat(40),
  shortHash: 'ccccccc',
  subject: '把撤销入口接进历史审查',
  parents: [HEAD_COMMIT.hash],
  authoredAt: minutesAgo(25),
})
const MERGE_COMMIT = commitFixture({
  hash: 'd'.repeat(40),
  shortHash: 'ddddddd',
  subject: '合并 topic 分支',
  parents: ['2'.repeat(40), '3'.repeat(40)],
  authoredAt: minutesAgo(60),
})

const REVERT_COMMAND = `git revert --no-edit -- ${SOURCE_COMMIT.hash}`
const EMPTY_REASON =
  '这次撤销没有产生变更，Git 没有创建提交，也没有停在回滚状态。请刷新后检查当前分支、HEAD 与工作区；无需运行 git revert --skip。'
const CONFLICT_REASON =
  '撤销产生了冲突；解决并暂存全部冲突文件后，在终端运行 git revert --continue 继续，或运行 git revert --abort 放弃。'
const UNCONFIRMED_REASON =
  '撤销已执行，但无法读取新提交的父关系，结果无法确认。请刷新后检查当前分支、HEAD、工作区与冲突状态。'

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

const revertConflicts = (overrides = {}) =>
  cleanConflicts({
    files: [CONFLICT_FILE],
    unmergedCount: 1,
    operation: 'revert',
    availability: { continue: false, abort: false, mergetool: true },
    ...overrides,
  })

const REVERT_PLAN = {
  ok: true,
  blocked: false,
  reason: '',
  plan: { operationId: 'op-revert', displayCommand: REVERT_COMMAND },
  preview: {
    commit: SOURCE_COMMIT.hash,
    commitShort: SOURCE_COMMIT.shortHash,
    subject: SOURCE_COMMIT.subject,
    author: 'GitGlass Dev',
    authoredAt: SOURCE_COMMIT.authoredAt,
    parents: SOURCE_COMMIT.parents,
    branch: 'main',
    head: 'a'.repeat(40),
    headShort: 'aaaaaaa',
    filesChanged: 1,
    expectedEmpty: false,
  },
  state: repositoryState({ files: [] }),
}

const revertedResult = () => ({
  ok: true,
  blocked: false,
  outcome: 'reverted',
  reason: '',
  execution: { ok: true, operationId: 'op-revert' },
  state: repositoryState({ files: [] }),
  conflicts: cleanConflicts(),
  head: 'b'.repeat(40),
  headShort: 'bbbbbbb',
})

const unconfirmedResult = (reason) => ({
  ok: false,
  blocked: false,
  outcome: 'unconfirmed',
  reason,
  execution: { ok: true, operationId: 'op-revert' },
  state: repositoryState({ files: [] }),
  conflicts: cleanConflicts(),
  head: 'b'.repeat(40),
  headShort: 'bbbbbbb',
})

async function renderHistory(overrides = {}, locale = 'zh-CN') {
  const english = locale === 'en-US'
  const view = renderApp({
    getLanguage: async () => ({
      ok: true,
      language: { locale },
      effectiveLanguage: locale,
      systemLanguage: locale,
    }),
    getState: async () => repositoryState({ files: [] }),
    getLedger: async () => [],
    getBranches: async () => ({ branches: [{ name: 'main', current: true }] }),
    getCommits: vi.fn(async () => ({ commits: [HEAD_COMMIT, SOURCE_COMMIT, MERGE_COMMIT] })),
    queryHistory: vi.fn(async () => ({ commits: [HEAD_COMMIT, SOURCE_COMMIT, MERGE_COMMIT] })),
    getCommitDetail: vi.fn(async (hash) => commitDetailFixture({ hash })),
    getConflicts: async () => cleanConflicts(),
    prepareRevert: vi.fn(async () => REVERT_PLAN),
    executeRevert: vi.fn(async () => revertedResult()),
    ...overrides,
  })
  const user = userEvent.setup()
  await waitFor(() => {
    expect(screen.getByRole('button', { name: english ? 'History' : '历史审查' })).toBeInTheDocument()
  })
  await user.click(screen.getByRole('button', { name: english ? 'History' : '历史审查' }))
  await waitFor(() => {
    expect(screen.getByRole('textbox', { name: english ? 'Search commit history' : '搜索提交历史' })).toBeInTheDocument()
  })
  return { ...view, user, stub: view.gitglass }
}

async function openRevert(user, commit = SOURCE_COMMIT, locale = 'zh-CN') {
  const english = locale === 'en-US'
  await user.click(await screen.findByRole('button', {
    name: english ? `View commit ${commit.subject}` : `查看提交 ${commit.subject}`,
  }))
  await user.click(await screen.findByText(english ? 'More actions' : '更多操作'))
  const entry = await screen.findByRole('button', { name: english ? 'Revert this commit' : '撤销此提交' })
  await waitFor(() => expect(entry).toBeEnabled())
  await user.click(entry)
}

async function findPlanPanel(name = '在 main 上撤销此提交') {
  return within(await screen.findByRole('region', { name }))
}

afterEach(() => {
  vi.useRealTimers()
  setActiveLanguage('zh-CN')
})

describe('revert from history review (rendered)', () => {
  it('previews the fixed command for the selected commit and runs nothing yet', async () => {
    const { stub, user } = await renderHistory()
    await openRevert(user)

    expect(stub.prepareRevert).toHaveBeenCalledWith({ commit: SOURCE_COMMIT.hash })
    expect(stub.executeRevert).not.toHaveBeenCalled()

    const panel = await findPlanPanel()
    expect(panel.getByText('撤销提交')).toBeInTheDocument()
    expect(panel.getByText('这一步不会执行任何命令。')).toBeInTheDocument()
    expect(panel.getByText('源提交')).toBeInTheDocument()
    expect(panel.getByTitle(SOURCE_COMMIT.hash)).toHaveTextContent(SOURCE_COMMIT.shortHash)
    expect(panel.getByText('当前分支')).toBeInTheDocument()
    expect(panel.getByText('当前提交')).toBeInTheDocument()
    expect(panel.getByTitle('a'.repeat(40))).toHaveTextContent('aaaaaaa')
    expect(panel.getByText('计划执行（尚未运行）')).toBeInTheDocument()
    expect(panel.getByText(REVERT_COMMAND)).toBeInTheDocument()
    // 风险如实说明：新撤销提交、原提交不改写、冲突会停在回滚状态。
    expect(
      panel.getByText('将在当前分支创建一个新的撤销提交，原提交和已有历史保持不变。'),
    ).toBeInTheDocument()
    expect(
      panel.getByText(
        '如果反向变更与当前分支冲突，Git 会停在回滚状态并保留真实冲突文件；首版需要在终端继续或放弃。',
      ),
    ).toBeInTheDocument()
    expect(panel.getByRole('button', { name: '确认撤销' })).toBeEnabled()
    expect(panel.getByRole('button', { name: '确认撤销' })).toHaveFocus()
    expect(panel.getByRole('button', { name: '返回' })).toBeInTheDocument()
  })

  it('warns when the preview computes an empty result', async () => {
    const { user } = await renderHistory({
      prepareRevert: vi.fn(async () => ({
        ...REVERT_PLAN,
        preview: { ...REVERT_PLAN.preview, expectedEmpty: true },
      })),
    })
    await openRevert(user)
    const panel = await findPlanPanel()
    expect(panel.getByText('这次撤销不会产生变更；Git 可能不会创建提交，也不会停在回滚状态。')).toBeInTheDocument()
    expect(panel.getByRole('button', { name: '确认撤销' })).toBeEnabled()
  })

  it('shows the main-process reason instead of a plan when the prepare is blocked', async () => {
    const reason = '工作区存在未提交的变更。GitGlass 不会自动 stash、清理或覆盖它们；请先提交或移除这些改动后再撤销提交。'
    const { stub, user } = await renderHistory({
      prepareRevert: vi.fn(async () => ({
        ok: false,
        blocked: true,
        reason,
        plan: null,
        preview: null,
        state: repositoryState(),
      })),
    })
    await openRevert(user)

    const panel = await findPlanPanel('撤销此提交')
    expect(await panel.findByRole('alert')).toHaveTextContent(reason)
    expect(panel.queryByRole('button', { name: '确认撤销' })).toBeNull()
    expect(panel.getByRole('button', { name: '重新预览' })).toBeEnabled()
    expect(panel.getByRole('button', { name: '重新预览' })).toHaveFocus()
    expect(stub.executeRevert).not.toHaveBeenCalled()
  })

  it('runs the reviewed revert with the prepared operationId and closes on success', async () => {
    const { stub, user } = await renderHistory()
    await openRevert(user)

    await user.click((await findPlanPanel()).getByRole('button', { name: '确认撤销' }))

    await waitFor(() => {
      expect(stub.executeRevert).toHaveBeenCalledWith(
        { commit: SOURCE_COMMIT.hash },
        'op-revert',
      )
    })
    expect(await screen.findByText('已创建撤销提交 bbbbbbb。')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: '在 main 上撤销此提交' })).toBeNull()
    })
    expect(screen.getByRole('textbox', { name: '搜索提交历史' })).toBeInTheDocument()
  })

  it('supports keyboard activation of the history entry and Escape to cancel', async () => {
    const { stub, user } = await renderHistory()
    await user.click(await screen.findByRole('button', { name: `查看提交 ${SOURCE_COMMIT.subject}` }))
    await user.click(await screen.findByText('更多操作'))
    const entry = await screen.findByRole('button', { name: '撤销此提交' })
    await waitFor(() => expect(entry).toBeEnabled())
    entry.focus()
    await user.keyboard('{Enter}')
    expect(stub.prepareRevert).toHaveBeenCalledWith({ commit: SOURCE_COMMIT.hash })
    await findPlanPanel()
    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: '在 main 上撤销此提交' })).toBeNull()
    })
    expect(stub.executeRevert).not.toHaveBeenCalled()
  })

  it('closes the panel with 返回 without executing anything', async () => {
    const { stub, user } = await renderHistory()
    await openRevert(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '返回' }))
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: '在 main 上撤销此提交' })).toBeNull()
    })
    expect(stub.executeRevert).not.toHaveBeenCalled()
    expect(stub.prepareRevert).toHaveBeenCalledTimes(1)
  })

  it('lets a merge commit be reviewed and shows why it cannot be reverted', async () => {
    const reason = '不能撤销合并提交；首版只支持普通、非合并提交。'
    const { stub, user } = await renderHistory({
      prepareRevert: vi.fn(async () => ({
        ok: false,
        blocked: true,
        reason,
        plan: null,
        preview: null,
        state: repositoryState({ files: [] }),
      })),
    })
    await openRevert(user, MERGE_COMMIT)
    expect(stub.prepareRevert).toHaveBeenCalledWith({ commit: MERGE_COMMIT.hash })
    const panel = await findPlanPanel('撤销此提交')
    expect(await panel.findByRole('alert')).toHaveTextContent(reason)
    expect(panel.queryByRole('button', { name: '确认撤销' })).toBeNull()
  })

  it('closes the panel and hands a conflict over to the conflict view with recovery hints', async () => {
    const conflicts = revertConflicts()
    const operation = { current: null }
    const executeRevert = vi.fn(async () => {
      operation.current = 'revert'
      return {
        ok: false,
        blocked: false,
        outcome: 'conflict',
        reason: CONFLICT_REASON,
        execution: { ok: false, operationId: 'op-revert' },
        state: repositoryState({ files: [] }),
        conflicts,
        head: 'a'.repeat(40),
        headShort: 'aaaaaaa',
      }
    })
    const { stub, user } = await renderHistory({
      getState: async () => repositoryState({ files: [], operation: operation.current }),
      getConflicts: async () => conflicts,
      executeRevert,
    })
    await openRevert(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认撤销' }))
    await waitFor(() => expect(stub.executeRevert).toHaveBeenCalledTimes(1))

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '工作区' })).toBeInTheDocument()
    })
    const panel = within(await waitFor(() => screen.getByRole('region', { name: '合并冲突' })))
    expect(panel.getByRole('button', { name: '选择冲突文件 shared.txt' })).toBeInTheDocument()
    expect(
      panel.getByText(/^回滚提交产生了冲突。解决并暂存全部文件后，在终端运行 git revert --continue 继续，或运行 git revert --abort 放弃；应用重启后仍会识别这个状态。$/),
    ).toBeInTheDocument()
    const banner = document.querySelector('.app-notice')
    expect(banner?.textContent).toContain('git revert --continue')
    expect(banner?.textContent).toContain('git revert --abort')
    expect(panel.queryByRole('button', { name: '继续合并（创建合并提交）' })).toBeNull()
    expect(panel.queryByRole('button', { name: '中止合并' })).toBeNull()
  })

  it('keeps the revert recovery guidance after every conflicted file is marked handled', async () => {
    let resolved = false
    const conflicts = revertConflicts()
    const { stub, user } = await renderHistory({
      getState: async () => repositoryState({ files: [], operation: 'revert' }),
      getConflicts: async () => (resolved ? cleanConflicts({ operation: 'revert' }) : conflicts),
      executeRevert: vi.fn(async () => ({
        ok: false,
        blocked: false,
        outcome: 'conflict',
        reason: CONFLICT_REASON,
        execution: { ok: false, operationId: 'op-revert' },
        state: repositoryState({ files: [] }),
        conflicts,
        head: 'a'.repeat(40),
        headShort: 'aaaaaaa',
      })),
      operate: vi.fn(async () => {
        resolved = true
        return { execution: { ok: true, operationId: 'op-stage' }, state: repositoryState({ files: [] }) }
      }),
    })
    await openRevert(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认撤销' }))
    const panel = within(await waitFor(() => screen.getByRole('region', { name: '合并冲突' })))
    await user.click(panel.getByRole('button', { name: '标记 shared.txt 已处理' }))
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: '合并冲突' })).toBeNull()
    })
    const banner = document.querySelector('.app-notice')
    expect(banner?.textContent).toContain('git revert --continue')
    expect(banner?.textContent).toContain('git revert --abort')
    expect(stub.executeRevert).toHaveBeenCalledTimes(1)
  })

  it('restores the full recovery guidance after an app restart with REVERT_HEAD still present', async () => {
    await renderHistory({
      getState: async () => repositoryState({ files: [], operation: 'revert' }),
      getConflicts: async () => cleanConflicts({ operation: 'revert' }),
    })
    const banner = await waitFor(() => {
      const node = document.querySelector('.app-notice')
      expect(node?.textContent).toContain('git revert --continue')
      return node
    })
    expect(banner.textContent).toContain('git revert --abort')
    expect(banner.textContent).toContain('git revert --skip')
  })

  it('reports an empty revert without claiming success', async () => {
    const executeRevert = vi.fn(async () => ({
      ok: false,
      blocked: false,
      outcome: 'empty',
      reason: EMPTY_REASON,
      execution: { ok: false, operationId: 'op-revert' },
      state: repositoryState({ files: [] }),
      conflicts: cleanConflicts(),
      head: 'a'.repeat(40),
      headShort: 'aaaaaaa',
    }))
    const { user } = await renderHistory({ executeRevert })
    await openRevert(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认撤销' }))
    expect(await screen.findByText(EMPTY_REASON)).toBeInTheDocument()
    expect(screen.queryByText(/已创建撤销提交/)).toBeNull()
  })

  it('reports a failed Git execution with the ledger reason instead of empty', async () => {
    const reason = '撤销没有完成，请查看命令账本中的实际退出码与诊断信息。'
    const executeRevert = vi.fn(async () => ({
      ok: false,
      blocked: false,
      outcome: 'failed',
      reason,
      execution: { ok: false, exitCode: 128, stderr: "fatal: Unable to create '.git/index.lock': File exists." },
      state: repositoryState({ files: [] }),
      conflicts: cleanConflicts(),
      head: 'a'.repeat(40),
      headShort: 'aaaaaaa',
    }))
    const { user } = await renderHistory({ executeRevert })
    await openRevert(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认撤销' }))
    expect(await screen.findByText(reason)).toBeInTheDocument()
    expect(screen.queryByText(/无需运行 git revert --skip/)).toBeNull()
    expect(screen.queryByText(/已创建撤销提交/)).toBeNull()
  })

  it('reports an executed-but-unconfirmed result as an error instead of success', async () => {
    const executeRevert = vi.fn(async () => unconfirmedResult(UNCONFIRMED_REASON))
    const { user } = await renderHistory({
      getState: async () => repositoryState({ files: [], operation: 'revert' }),
      executeRevert,
    })
    await openRevert(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认撤销' }))
    expect(await screen.findByText(UNCONFIRMED_REASON)).toBeInTheDocument()
    expect(screen.queryByText(/已创建撤销提交/)).toBeNull()
  })

  it('keeps an unconfirmed revert notice after the operation ends', async () => {
    let changed = null
    let operation = 'revert'
    const { user } = await renderHistory({
      getState: async () => repositoryState({ files: [], operation }),
      executeRevert: vi.fn(async () => unconfirmedResult(UNCONFIRMED_REASON)),
      onRepositoryChanged: (callback) => {
        changed = callback
        return () => {}
      },
    })
    await openRevert(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认撤销' }))
    await waitFor(() => expect(document.querySelector('.app-notice')).toHaveTextContent(UNCONFIRMED_REASON))
    expect(screen.getByRole('button', { name: '已钉住' })).toBeInTheDocument()

    // 取消钉住后，界面明确承诺恢复自动收起；按钮状态与计时都由同一份
    // pinned/unconfirmed 状态驱动。
    await user.click(screen.getByRole('button', { name: '已钉住' }))
    expect(screen.getByRole('button', { name: '钉住' })).toBeInTheDocument()

    // 用户在终端完成 / 中止后 operation 变空；未确认提醒必须保留。
    operation = null
    await act(async () => { changed({ reason: 'head' }) })
    await waitFor(() => expect(document.querySelector('.app-notice')).toHaveTextContent(UNCONFIRMED_REASON))
    expect(document.querySelector('.app-notice')).not.toHaveTextContent('仓库已回到正常状态。')
    expect(screen.getByRole('button', { name: '钉住' })).toBeInTheDocument()
  })

  it('keeps an unpinned unconfirmed notice paused while the mouse stays over it', async () => {
    const { user } = await renderHistory({
      getState: async () => repositoryState({ files: [], operation: 'revert' }),
      executeRevert: vi.fn(async () => unconfirmedResult(UNCONFIRMED_REASON)),
    })
    await openRevert(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认撤销' }))
    const banner = await waitFor(() => {
      const node = document.querySelector('.app-notice')
      expect(node).toHaveTextContent(UNCONFIRMED_REASON)
      return node
    })
    const pin = screen.getByRole('button', { name: '已钉住' })

    vi.useFakeTimers()
    try {
      fireEvent.mouseEnter(banner)
      fireEvent.click(pin)
      expect(screen.getByRole('button', { name: '钉住' })).toBeInTheDocument()

      // 光标仍在横幅内：取消钉住后不能开始倒计时。
      await act(async () => { vi.advanceTimersByTime(6000) })
      expect(document.querySelector('.app-notice')).toHaveTextContent(UNCONFIRMED_REASON)

      fireEvent.mouseLeave(banner)
      await act(async () => { vi.advanceTimersByTime(6000) })
      expect(document.querySelector('.app-notice')).not.toHaveTextContent(UNCONFIRMED_REASON)
      // 通知收起后，操作横幅仍按原规则常驻。
      expect(document.querySelector('.app-notice')).toHaveTextContent('仓库正在进行回滚提交操作')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps an unpinned unconfirmed notice paused while keyboard focus stays inside it', async () => {
    const { user } = await renderHistory({
      getState: async () => repositoryState({ files: [], operation: 'revert' }),
      executeRevert: vi.fn(async () => unconfirmedResult(UNCONFIRMED_REASON)),
    })
    await openRevert(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认撤销' }))
    await waitFor(() => expect(document.querySelector('.app-notice')).toHaveTextContent(UNCONFIRMED_REASON))
    const pin = screen.getByRole('button', { name: '已钉住' })

    vi.useFakeTimers()
    try {
      act(() => pin.focus())
      expect(pin).toHaveFocus()
      fireEvent.click(pin)
      expect(screen.getByRole('button', { name: '钉住' })).toBeInTheDocument()

      await act(async () => { vi.advanceTimersByTime(6000) })
      expect(document.querySelector('.app-notice')).toHaveTextContent(UNCONFIRMED_REASON)

      act(() => pin.blur())
      await act(async () => { vi.advanceTimersByTime(6000) })
      expect(document.querySelector('.app-notice')).not.toHaveTextContent(UNCONFIRMED_REASON)
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears the pause on manual close and on replacement by a new notice', async () => {
    let fail = false
    let operation = 'revert'
    let changed = null
    const { user } = await renderHistory({
      getState: async () => (fail
        ? { ok: false, path: 'C:/work/demo-repo', error: '无法读取工作区状态。' }
        : repositoryState({ files: [], operation })),
      onRepositoryChanged: (callback) => {
        changed = callback
        return () => {}
      },
      executeRevert: vi.fn(async () => unconfirmedResult(UNCONFIRMED_REASON)),
    })
    await openRevert(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认撤销' }))
    const banner = await waitFor(() => {
      const node = document.querySelector('.app-notice')
      expect(node).toHaveTextContent(UNCONFIRMED_REASON)
      return node
    })

    vi.useFakeTimers()
    try {
      fireEvent.mouseEnter(banner)
      fireEvent.click(screen.getByRole('button', { name: '关闭提示' }))
      expect(document.querySelector('.app-notice')).not.toHaveTextContent(UNCONFIRMED_REASON)
      expect(document.querySelector('.app-notice')).toHaveTextContent('仓库正在进行回滚提交操作')

      // 手动关闭后出现的新通知不能继承旧的悬停暂停。先让 Git 操作真实结束，
      // 避免“仓库已回到正常状态”按既有规则覆盖下一步的读取失败通知。
      operation = null
      await act(async () => { changed({ reason: 'head' }) })
      fail = true
      await act(async () => { changed({ reason: 'head' }) })
      const replacement = document.querySelector('.app-notice')
      expect(replacement).toHaveTextContent('无法读取工作区状态。')
      await act(async () => { vi.advanceTimersByTime(6000) })
      expect(document.querySelector('.app-notice')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears the pause when a new notice replaces the unpinned banner while hovered', async () => {
    let fail = false
    let operation = 'revert'
    let changed = null
    const { user } = await renderHistory({
      getState: async () => (fail
        ? { ok: false, path: 'C:/work/demo-repo', error: '无法读取工作区状态。' }
        : repositoryState({ files: [], operation })),
      onRepositoryChanged: (callback) => {
        changed = callback
        return () => {}
      },
      executeRevert: vi.fn(async () => unconfirmedResult(UNCONFIRMED_REASON)),
    })
    await openRevert(user)
    await user.click((await findPlanPanel()).getByRole('button', { name: '确认撤销' }))
    const banner = await waitFor(() => {
      const node = document.querySelector('.app-notice')
      expect(node).toHaveTextContent(UNCONFIRMED_REASON)
      return node
    })
    const pin = screen.getByRole('button', { name: '已钉住' })

    vi.useFakeTimers()
    try {
      fireEvent.mouseEnter(banner)
      act(() => pin.focus())
      fireEvent.click(pin)

      // 先让回滚操作结束（未确认提醒保留），再让一次新的读取失败替换它。
      operation = null
      await act(async () => { changed({ reason: 'head' }) })
      fail = true
      await act(async () => { changed({ reason: 'head' }) })
      const replacement = document.querySelector('.app-notice')
      expect(replacement).toHaveTextContent('无法读取工作区状态。')
      await act(async () => { vi.advanceTimersByTime(6000) })
      expect(document.querySelector('.app-notice')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows a structured recheck reason in the English notice and panel without a write', async () => {
    const executeRevert = vi.fn(async () => ({
      ok: false,
      blocked: true,
      outcome: 'failed',
      reason: '中文兜底原因',
      reasonCode: 'target-path-unreadable',
      reasonParams: { issues: [{ cause: 'unreadable', path: 'locked dir/file.txt', code: 'EACCES' }] },
      execution: null,
      state: repositoryState({ files: [] }),
      conflicts: cleanConflicts(),
      head: '',
      headShort: '',
    }))
    const { stub, user } = await renderHistory({ executeRevert }, 'en-US')
    await openRevert(user, SOURCE_COMMIT, 'en-US')
    await user.click((await findPlanPanel('Revert this commit on main')).getByRole('button', { name: 'Confirm revert' }))
    await waitFor(() => expect(stub.executeRevert).toHaveBeenCalledTimes(1))
    const banner = document.querySelector('.app-notice')
    await waitFor(() => expect(banner?.textContent).toContain('Unable to reliably read the state of target paths'))
    expect(banner).toHaveTextContent('Unable to read locked dir/file.txt (error code EACCES)')
    expect(banner.textContent).not.toContain('中文兜底原因')
    expect(hasChinese(banner.textContent)).toBe(false)
    const panel = within(await screen.findByRole('region', { name: 'Revert this commit' }))
    expect(panel.getByRole('alert')).toHaveTextContent('Unable to read locked dir/file.txt (error code EACCES)')
    expect(panel.queryByRole('button', { name: 'Confirm revert' })).toBeNull()
    expect(panel.getByRole('button', { name: 'Preview again' })).toBeEnabled()
  })

  it('renders application-generated path causes fully in English and keeps paths verbatim', () => {
    setActiveLanguage('en-US')
    const view = render(
      createElement(
        I18nProvider,
        { language: 'en-US' },
        createElement(RevertContext, {
          task: {
            commit: 'c'.repeat(40),
            shortHash: 'ccccccc',
            subject: 'path error fixture',
            plan: null,
            blocked: true,
            reason: '中文兜底原因',
            reasonCode: 'ignored-path-unreadable',
            reasonParams: {
              issues: [
                { cause: 'symlink-parent', path: 'dir with space/file.txt', ancestor: 'dir with space' },
                { cause: 'not-directory', path: 'blocker/child.txt', ancestor: 'blocker' },
                { cause: 'unreadable', path: 'locked/file.txt', code: 'EACCES' },
              ],
            },
            preview: null,
          },
          loading: false,
          onPrepare: vi.fn(),
          onConfirm: vi.fn(),
          onCancel: vi.fn(),
        }),
      ),
    )
    const alert = view.getByRole('alert')
    expect(alert).toHaveTextContent('is a symbolic link')
    expect(alert).toHaveTextContent('is not a directory')
    expect(alert).toHaveTextContent('error code EACCES')
    expect(alert).toHaveTextContent('dir with space/file.txt')
    expect(alert).toHaveTextContent('blocker/child.txt')
    expect(alert).toHaveTextContent('locked/file.txt')
    expect(alert.textContent).not.toMatch(/[上级路径是符号链接不是目录无法读取]/)
    setActiveLanguage('zh-CN')
  })
})
