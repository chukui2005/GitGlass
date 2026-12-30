// @vitest-environment jsdom
import { createElement } from 'react'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { mountWorkspace } from '../support/workspace-fixture.mjs'
import { LedgerEntry } from '../../src/workbench-ui.jsx'
import { redactedLedgerSummary } from '../../src/workbench-ledger.js'
import { GitHubPreview, RunDetail } from '../../src/github-details.jsx'
import GitHubLauncher from '../../src/github-watch.jsx'

const remote = { remote: 'origin', slug: 'example/editor' }
const session = { ...remote, id: 'session', login: 'reviewer', mergeMethods: ['rebase'], defaultBranch: 'main' }
const base = { ok: true, branch: 'feature', remotes: [remote] }
const pr = {
  number: 42, head: 'feature', base: 'main', title: 'Pin the inspector', sha: 'f'.repeat(40),
  state: 'clean', commits: 2, files: 4, author: 'reviewer',
}
const previewTag = 'preview/desktop'
const run = { id: 10, attempt: 1, number: 4, name: 'Windows tests', sha: pr.sha, branch: 'feature', state: 'in_progress' }
const button = name => screen.getByRole('button', { name })
function mount(overrides = {}) {
  const user = userEvent.setup()
  const view = mountWorkspace({
    getGitHubStatus: vi.fn(async () => ({ ...base, session })),
    connectGitHub: vi.fn(async () => ({ ...base, session })),
    disconnectGitHub: vi.fn(async () => ({ ok: true })),
    readGitHub: vi.fn(async (_, query) => {
      switch (query.view) {
        case 'pull': return { ...base, pr, ready: true, checks: { rows: [] } }
        case 'runs': return { ...base, rows: [run] }
        case 'run': return { ...base, run }
        case 'releases': return { ...base, rows: [{ id: 3, tag: previewTag, count: 5, prerelease: true }] }
        default: return { ...base, rows: [pr] }
      }
    }),
    prepareGitHub: vi.fn(async (_, input) => ({
      ok: true, plan: { ...input, operationId: 'plan', sha: pr.sha, branch: 'feature', slug: remote.slug, baseSha: '1'.repeat(40) },
    })),
    cancelGitHub: vi.fn(async () => true),
    executeGitHub: vi.fn(async () => ({ ok: true, target: { view: 'pull', id: 42 } })),
    openGitHub: vi.fn(async () => ({ ok: true })),
    ...overrides,
  })
  return { user, ...view }
}
async function open(user) {
  const trigger = await screen.findByRole('button', { name: 'GitHub 协作' })
  await user.click(trigger)
  await screen.findByRole('dialog', { name: 'GitHub 协作' })
  return trigger
}

it('only connects on demand and clears the credential input on failure', async () => {
  const { user, gitglass } = mount({
    getGitHubStatus: vi.fn(async () => base),
    connectGitHub: vi.fn(async () => ({ ok: false, reason: 'auth' })),
  })
  const trigger = await open(user)
  const token = await screen.findByLabelText('个人访问令牌（可选）')
  expect(token.type).toBe('password')
  expect(gitglass.readGitHub).not.toHaveBeenCalled()
  await user.type(token, 'temporary')
  await user.click(button('连接 GitHub'))
  expect(gitglass.connectGitHub).toHaveBeenCalledWith({ ...remote, token: 'temporary' })
  expect(token).toHaveValue('')
  expect(await screen.findByRole('alert')).toHaveTextContent('令牌无效')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
})

it('takes a draft through preview, cancellation and one confirmed request', async () => {
  const { user, gitglass } = mount()
  await open(user)
  await user.click(await screen.findByRole('button', { name: '创建 PR' }))
  await user.type(screen.getByLabelText('PR 标题'), 'Pin the inspector')
  await user.click(screen.getByLabelText('创建为草稿'))
  await user.click(button('预览 PR'))
  expect(gitglass.prepareGitHub).toHaveBeenCalledWith(session.id, expect.objectContaining({ kind: 'create', base: 'main', draft: true }))
  expect(gitglass.executeGitHub).not.toHaveBeenCalled()
  await user.keyboard('{Escape}')
  expect(gitglass.cancelGitHub).toHaveBeenCalledWith('plan')
  expect(screen.getByLabelText('PR 标题')).toHaveValue('Pin the inspector')
  await user.click(button('预览 PR'))
  await user.click(button('确认创建 PR'))
  expect(gitglass.executeGitHub).toHaveBeenCalledExactlyOnceWith('session', 'plan')
  await screen.findByText('PR 已创建。')
  await user.click(button('预览合并'))
  expect(gitglass.prepareGitHub).toHaveBeenLastCalledWith('session', { kind: 'merge', method: 'rebase', id: 42 })
  await user.click(button('确认合并 PR'))
  expect(await screen.findByText('PR 已合并。')).toBeVisible()
})

it('shows which failed run and attempt a rerun will use', () => {
  const plan = { ...run, kind: 'rerun', slug: remote.slug, title: run.name, attempt: 2 }
  render(createElement(GitHubPreview, { plan }))
  expect(screen.getByText(/#4/)).toHaveTextContent('第 2 次运行')
})

it('shows the failed step for a timeout without offering a rerun', () => {
  const data = { run: { ...run, state: 'completed', conclusion: 'timed_out' }, jobs: [{ id: 4, name: 'Build', steps: ['Lint'] }] }
  render(createElement(RunDetail, { data, session }))
  expect(screen.getByText('Lint')).toBeVisible()
  expect(screen.queryByRole('button', { name: '预览重跑' })).toBeNull()
})

async function trackAndClose(user) {
  await user.click(await screen.findByRole('button', { name: '工作流' }))
  await user.click(await screen.findByText(/Windows tests/))
  await user.click(button('后台跟踪'))
  await user.click(button('关闭（Esc）'))
}

it('navigates from the palette to releases and uses the typed browser target', async () => {
  const { user, gitglass } = mount()
  await screen.findByRole('button', { name: 'GitHub 协作' })
  await user.keyboard('{Control>}k{/Control}')
  await user.type(await screen.findByRole('textbox', { name: '搜索命令' }), 'github{Enter}')
  await user.click(await screen.findByRole('button', { name: '发布记录' }))
  await user.click(await screen.findByText('预发布'))
  expect(gitglass.openGitHub).toHaveBeenCalledWith('session', { view: 'release', tag: previewTag })
  await trackAndClose(user)
  expect(button('GitHub 协作')).toHaveAttribute('title', '正在跟踪 Windows tests')
  await open(user)
  await user.click(await screen.findByRole('button', { name: '停止跟踪' }))
  expect(button('GitHub 协作')).toHaveAttribute('title', 'GitHub 协作')
})

it('does not reuse a watched run when the remote session changes', async () => {
  const { user, gitglass } = mount()
  const trigger = await open(user)
  await trackAndClose(user)
  expect(trigger).toHaveAttribute('title', '正在跟踪 Windows tests')

  gitglass.getGitHubStatus.mockResolvedValueOnce({ ...base, session: { ...session, id: 'replacement' } })
  gitglass.readGitHub.mockClear()
  await open(user)
  await waitFor(() => expect(gitglass.readGitHub).toHaveBeenCalledExactlyOnceWith('replacement', { view: 'pulls' }))
  expect(trigger).toHaveAttribute('title', 'GitHub 协作')
})

it('explains an unsupported remote without issuing an HTTP request', async () => {
  const { user, gitglass } = mount({ getGitHubStatus: async () => ({ ...base, remotes: [] }) })
  await open(user)
  const dialog = within(screen.getByRole('dialog'))
  expect(await dialog.findByText(/未找到 GitHub.com/)).toBeVisible()
  expect(gitglass.connectGitHub).not.toHaveBeenCalled()
  expect(gitglass.readGitHub).not.toHaveBeenCalled()
})

it('shows the GitHub link instead of merge controls for a fork', async () => {
  const { user, gitglass } = mount()
  await open(user)
  const title = await screen.findByText(pr.title)
  gitglass.readGitHub.mockResolvedValueOnce({ ...base, pr: { ...pr, sameRepository: false }, checks: { rows: [] }, ready: false })
  await user.click(title)
  expect(await screen.findByText(/仅支持合并同一仓库/)).toBeVisible()
  expect(screen.queryByRole('button', { name: '预览合并' })).toBeNull()
  expect(button('在 GitHub 查看')).toBeEnabled()
})

async function reopenTrackedRun() {
  const { user, gitglass } = mount()
  const trigger = await open(user)
  await trackAndClose(user)
  await open(user)
  await screen.findByRole('button', { name: '停止跟踪' })
  return { user, gitglass, trigger }
}

it.each([['limit', '已达到 GitHub 请求限制'], ['network', '无法连接 GitHub']])('stops tracking on a foreground %s error', async (reason, message) => {
  const { user, gitglass, trigger } = await reopenTrackedRun()
  gitglass.readGitHub.mockResolvedValueOnce({ ok: false, reason })
  await user.click(button('刷新 GitHub'))
  expect(await screen.findByRole('alert')).toHaveTextContent(message)
  expect(trigger).toHaveAttribute('title', 'GitHub 协作')
})

it('reports a rate limit even if the dialog closed while refreshing', async () => {
  const { user, gitglass } = await reopenTrackedRun()
  let finish
  gitglass.readGitHub.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await user.click(button('刷新 GitHub'))
  await user.click(button('关闭（Esc）'))
  await act(async () => finish({ ok: false, reason: 'limit' }))
  expect(await screen.findByText(/已达到 GitHub 请求限制/)).toBeVisible()
})

it('distinguishes GitHub requests from index operations and locally rejected confirmations', () => {
  const record = {
    provider: 'github', intent: 'Merge pull request', source: 'user', displayNote: 'GitHub API', target: '#8', argv: [], ok: true,
  }
  const view = render(createElement(LedgerEntry, { record }))
  expect(screen.getByText('GitHub 请求')).toBeVisible()
  expect(screen.getByText('GitHub 目标')).toBeVisible()
  expect(screen.queryByText('索引事务说明')).toBeNull()
  expect(redactedLedgerSummary(record)).toContain('GitHub')
  const unknown = { ...record, ok: false, uncertain: true, target: 'example/workbench#8' }
  view.rerender(createElement(LedgerEntry, { record: unknown }))
  expect(screen.getAllByText('结果待核实')[0]).toBeVisible()
  expect(screen.getByText(/请先在 GitHub 核对/)).toBeVisible()
  expect(redactedLedgerSummary(unknown)).not.toContain('example/workbench')
  view.rerender(createElement(LedgerEntry, { record: { ...record, ok: false, rejected: true, displayNote: '未发送 GitHub 写入请求' } }))
  expect(screen.getAllByText('未发送 GitHub 写入请求')[0]).toBeVisible()
})

it.each([
  ['success', '运行成功'], ['failure', '失败'], ['cancelled', '已取消'], ['timed_out', '已超时'], ['limit', '已达到 GitHub 请求限制'],
])('stops watching on %s and announces once', async (outcome, expected) => {
  vi.useFakeTimers()
  try {
    const onWatch = vi.fn()
    const api = { readGitHub: vi.fn(async () => outcome === 'limit'
      ? { ok: false, reason: 'limit' }
      : { ok: true, run: { ...run, state: 'completed', conclusion: outcome } }) }
    const watch = { ...run, interval: 60_000, session: session.id }
    const element = value => createElement(GitHubLauncher, { watch: value, api, onWatch, onOpen: vi.fn() })
    const view = render(element(watch))
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    const result = onWatch.mock.calls[0][0]
    expect(result.finished).toBe(true)
    view.rerender(element(result))
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Windows tests')
    expect(status).toHaveTextContent(expected)
    await act(() => vi.advanceTimersByTimeAsync(120_000))
    expect(api.readGitHub).toHaveBeenCalledExactlyOnceWith('session', { view: 'run', id: 10, summary: true })
    view.unmount()
  } finally { vi.useRealTimers() }
})

it('ignores a late completion when changing workspaces', async () => {
  vi.useFakeTimers()
  try {
    let resolve
    const onWatch = vi.fn()
    const api = { readGitHub: () => new Promise(done => { resolve = done }) }
    const view = render(createElement(GitHubLauncher, { watch: { ...run, interval: 60_000, session: 'session' }, api, onWatch }))
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    view.unmount()
    await act(async () => resolve({ ok: true, run: { state: 'completed', conclusion: 'success' } }))
    expect(onWatch).not.toHaveBeenCalled()
  } finally { vi.useRealTimers() }
})
