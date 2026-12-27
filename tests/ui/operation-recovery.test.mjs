// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderApp } from '../support/render-app.mjs'
import { repositoryState } from '../support/gitglass-fixtures.mjs'

const name = 'src/theme[1].ts'
const branch = 'refs/heads/main'
const commit = 'a'.repeat(40)
const start = 'b'.repeat(40)
const conflictFile = { path: name, code: 'UU', label: '双方都修改' }
const panel = () => within(screen.getByRole('dialog'))
const button = name => screen.getByRole('button', { name })

async function mount({ kind = 'cherry-pick', staged = false, english = false, unsupported = false, overrides = {} } = {}) {
  let operation = kind
  const user = userEvent.setup()
  const info = () => ({
    kind, branch, commit: unsupported ? null : commit, step: 2, total: 3, remaining: 1,
    reason: unsupported ? '此序列包含额外命令、自动贮藏或需要交互的步骤。请在终端核对并处理。'
      : staged ? '' : '请先解决并暂存所有冲突文件。',
    availability: { continue: staged && !unsupported, skip: !unsupported, abort: !unsupported },
  })
  const { gitglass } = renderApp({
    getState: vi.fn(async () => repositoryState({ files: [], operation })),
    getConflicts: vi.fn(async () => ({
      ok: true, files: staged || !operation ? [] : [conflictFile], unmergedCount: staged || !operation ? 0 : 1,
      operation, recovery: operation ? info() : null, mergeInProgress: false, availability: { mergetool: true },
    })),
    operate: vi.fn(async () => { staged = true; return { execution: { ok: true, operationId: 'stage' } } }),
    prepareRecovery: vi.fn(async ({ action }) => ({
      ok: true, plan: {
        operationId: 'once', operation: info(), action, start, displayCommand: 'git ' + kind + ' --' + action,
        cwd: 'D:/project', changes: [{ path: name, staged, conflict: !staged }], upcoming: ['more.ts'],
      },
    })),
    cancelRecovery: vi.fn(async () => true),
    executeRecovery: vi.fn(async () => {
      operation = null
      return { ok: true, execution: { ok: true, operationId: 'once' }, reason: '操作已完成，已重新核对工作区和索引。' }
    }),
    ...(english ? { getLanguage: async () => ({
      ok: true, language: { locale: 'en-US' }, effectiveLanguage: 'en-US', systemLanguage: 'en-US',
    }) } : {}),
    ...overrides,
  })
  await screen.findByRole('region', { name: english ? 'Operation recovery' : '操作恢复' })
  return { user, gitglass }
}

it('keeps recovery visible after the last path is staged and confirms exactly one prepared action', async () => {
  const { user, gitglass } = await mount()
  expect(button('继续遴选')).toBeDisabled()
  expect(button('中止遴选')).toBeEnabled()
  expect(screen.getByText('请先解决并暂存所有冲突文件。')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '标记 ' + name + ' 已处理' }))
  await waitFor(() => expect(button('继续遴选')).toBeEnabled())
  expect(button('查看待处理操作')).toBeVisible()
  await user.click(button('继续遴选'))
  await screen.findByRole('dialog', { name: '继续遴选' })
  expect(panel().getByText('git cherry-pick --continue')).toBeVisible()
  expect(panel().getByText(name)).toBeVisible()
  expect(panel().getByText('已暂存')).toBeVisible()
  expect(panel().getByText('more.ts')).toBeVisible()
  expect(panel().getByText('第 2 步，共 3 步')).toBeVisible()
  expect(gitglass.executeRecovery).not.toHaveBeenCalled()
  await user.click(button('确认继续'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(gitglass.executeRecovery).toHaveBeenCalledExactlyOnceWith('once')
  expect(screen.queryByRole('region', { name: '操作恢复' })).toBeNull()
  expect(screen.getByText('操作已完成，已重新核对工作区和索引。')).toBeVisible()
})

it('shows the destructive scope and original branch in English and returns focus after Escape', async () => {
  const { user, gitglass } = await mount({ kind: 'rebase', english: true })
  const abort = button('Abort rebase')
  await user.click(abort)
  await screen.findByRole('dialog', { name: 'Abort rebase' })
  expect(panel().getByText(/entire operation/)).toBeVisible()
  expect(panel().getByText('git rebase --abort')).toBeVisible()
  expect(panel().getByText(branch)).toBeVisible()
  expect(panel().getByText(start.slice(0, 12))).toBeVisible()
  expect(button('Cancel')).toHaveFocus()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(abort).toHaveFocus())
  expect(gitglass.cancelRecovery).toHaveBeenCalledExactlyOnceWith('once')
  expect(gitglass.executeRecovery).not.toHaveBeenCalled()
  await user.click(button('Skip current rebase commit'))
  await screen.findByRole('dialog', { name: 'Skip current rebase commit' })
  expect(panel().getByText(/skips the current commit/)).toBeVisible()
  expect(panel().getByText('git rebase --skip')).toBeVisible()
  expect(screen.getByRole('dialog').textContent).not.toMatch(/[\u3400-\u9fff]/)
})

it('handles stale confirmations in the current operation and never silently retries them', async () => {
  const executeRecovery = vi.fn(async () => ({ ok: false, blocked: true, reason: '操作或工作区已变化。请刷新后重新预览。' }))
  const { user, gitglass } = await mount({ staged: true, overrides: { executeRecovery } })
  await user.click(button('跳过这次遴选'))
  await user.click(await screen.findByRole('button', { name: '确认跳过' }))
  expect(await screen.findByText('操作或工作区已变化。请刷新后重新预览。')).toBeVisible()
  expect(gitglass.getConflicts.mock.calls.length).toBeGreaterThan(1)
  expect(executeRecovery).toHaveBeenCalledTimes(1)
  expect(button('跳过这次遴选')).toBeEnabled()
})

it('releases a late preview after closing without executing it', async () => {
  let resolve
  const { user, gitglass } = await mount({ overrides: {
    prepareRecovery: vi.fn(() => new Promise(done => { resolve = done })),
  } })
  await user.click(button('中止遴选'))
  await screen.findByText('正在核对提交、索引和工作区…')
  await user.keyboard('{Escape}')
  await act(async () => { resolve({ ok: true, plan: { operationId: 'late' } }) })
  expect(gitglass.cancelRecovery).toHaveBeenCalledWith('late')
  expect(gitglass.executeRecovery).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('shows external guidance without action buttons for an unsupported sequence', async () => {
  await mount({ kind: 'rebase', unsupported: true, staged: true })
  expect(screen.getByText(/此序列包含额外命令/)).toBeVisible()
  expect(screen.queryByRole('button', { name: /继续变基|中止变基|跳过当前变基提交/ })).toBeNull()
})
