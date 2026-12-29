// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { A, B, mountWorkspace } from '../support/workspace-fixture.mjs'

const HEAD = 'a'.repeat(40)
const target = 'C:/work/repair'
const inventory = () => ({
  ok: true,
  trees: [
    { path: A, main: true, current: true, available: true, branch: 'feature', head: HEAD },
    { path: target, available: true, branch: 'fix', head: HEAD },
    { path: 'C:/offline', available: false, branch: 'gone', head: HEAD, prunable: true, pruneReason: 'missing' },
  ],
  branches: [
    { name: 'feature', head: HEAD, occupied: [A] },
    { name: 'fix', head: HEAD, occupied: [target] },
    { name: 'free', head: HEAD, occupied: [] },
  ],
})
const success = { ok: true, inventory: inventory(), execution: { ok: true, operationId: 'first' } }
function mount(overrides = {}) {
  return mountWorkspace({
    listWorktrees: vi.fn(async () => inventory()),
    getBranches: vi.fn(async () => ({ branches: [{ name: 'feature', current: true }, { name: 'fix', occupied: true }] })),
    chooseWorktreeParent: vi.fn(async () => ({ canceled: false, path: 'C:/outside' })),
    openWorktree: vi.fn(async () => ({ ok: false, reason: '工作树目录不可用' })),
    prepareWorktree: vi.fn(async input => ({
      ok: true,
      plan: { branch: 'fix', head: HEAD, path: target, operationId: 'first', displayCommand: 'git worktree ' + input.kind, ...input },
    })),
    executeWorktree: vi.fn(async () => success),
    ...overrides,
  }, [A, B])
}

const dialog = () => within(screen.getByRole('dialog'))
const button = name => dialog().getByRole('button', { name })
const launch = async user => {
  await user.click(await screen.findByRole('button', { name: '工作树' }))
  await screen.findByText(target)
}

it('opens the manager from the keyboard palette and returns focus without running a command', async () => {
  const user = userEvent.setup()
  const { gitglass } = mount()
  const trigger = await screen.findByRole('button', { name: '命令面板' })
  await user.keyboard('{Control>}k{/Control}')
  await user.type(await screen.findByRole('textbox', { name: '搜索命令' }), 'worktree{Enter}')
  await screen.findByText(target)
  expect(screen.queryByRole('dialog', { name: '命令面板' })).toBeNull()
  expect(gitglass.prepareWorktree).not.toHaveBeenCalled()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
})

it('loads on demand, uses a branch shortcut, restores focus and leaves a failed open on the original workbench', async () => {
  const user = userEvent.setup()
  const { container, gitglass } = mount()
  fireEvent.change(await screen.findByLabelText('提交说明'), { target: { value: 'only A' } })
  expect(gitglass.listWorktrees).not.toHaveBeenCalled()
  const summary = container.querySelector('.branch-menu summary')
  await user.click(summary)
  await user.click(await screen.findByRole('button', { name: /fix.*在其他工作树/ }))
  await screen.findByText(target)
  expect(gitglass.listWorktrees).toHaveBeenCalledTimes(1)
  const open = button('打开工作树 fix')
  await waitFor(() => expect(open).toHaveFocus())
  expect(dialog().queryByRole('button', { name: /打开工作树 gone/ })).toBeNull()
  expect(dialog().getByText('工作树目录不可用')).toBeVisible()
  await user.click(open)
  expect(await dialog().findByRole('alert')).toHaveTextContent('工作树目录不可用')
  expect(gitglass.openWorktree).toHaveBeenCalledWith(target)
  await user.keyboard('{Escape}')
  expect(summary).toHaveFocus()
  expect(screen.getByLabelText('提交说明')).toHaveValue('only A')
  expect(gitglass.openRepository).not.toHaveBeenCalled()
  expect(gitglass.operate).not.toHaveBeenCalled()
})

it('rechecks offline entries, restores focus and drops all old controls when the new listing fails', async () => {
  const user = userEvent.setup()
  const offline = inventory()
  offline.trees.push(
    { path: 'C:/removable', available: false, branch: 'usb', head: HEAD, locked: true, unavailableReason: 'offline' },
    { path: 'C:/replaced', available: false, branch: 'other', head: HEAD, unavailableReason: 'association' },
  )
  const restored = structuredClone(offline)
  restored.trees[3].available = true
  restored.trees[3].unavailableReason = ''
  const listWorktrees = vi.fn().mockResolvedValueOnce(offline).mockResolvedValueOnce(restored).mockRejectedValueOnce(new Error('lost'))
  const { gitglass } = mount({ listWorktrees })
  await launch(user)
  expect(dialog().getByText(/Git 标记此登记可清理/)).toBeVisible()
  expect(dialog().getByText('missing')).toBeVisible()
  expect(dialog().getByText(/请重新连接磁盘/)).toBeVisible()
  expect(dialog().getByText(/关联未通过验证/)).toBeVisible()
  for (const name of ['gone', 'usb', 'other']) {
    const entry = button('复查工作树 ' + name).closest('li')
    expect(within(entry).getAllByRole('button')).toHaveLength(1)
  }
  await user.click(button('复查工作树 usb'))
  await waitFor(() => expect(button('打开工作树 usb')).toHaveFocus())
  expect(dialog().queryByText(/请重新连接磁盘/)).toBeNull()
  await user.click(button('复查工作树 other'))
  await waitFor(() => expect(button('重新读取工作树')).toHaveFocus())
  expect(dialog().queryByRole('button', { name: /打开工作树/ })).toBeNull()
  expect(button('新建工作树')).toBeDisabled()
  expect(listWorktrees).toHaveBeenCalledTimes(3)
  expect(gitglass.openWorktree).not.toHaveBeenCalled()
  expect(gitglass.prepareWorktree).not.toHaveBeenCalled()
  expect(gitglass.executeWorktree).not.toHaveBeenCalled()
})

it('keeps the create draft separate from an existing branch and sends only the reviewed id to execute', async () => {
  const user = userEvent.setup()
  const { gitglass } = mount()
  await launch(user)
  await user.click(button('新建工作树'))
  const field = dialog().getByLabelText('新分支名称')
  await user.type(field, 'team/topic')
  expect(dialog().getByLabelText('新文件夹名称')).toHaveValue('topic')
  await user.click(button('选择目录'))
  expect(dialog().getByLabelText('父目录')).toHaveValue('C:/outside')
  await user.click(button('检出已有分支'))
  const choices = dialog().getByRole('combobox')
  expect(dialog().getByRole('option', { name: /fix.*已占用/ })).toBeDisabled()
  await user.selectOptions(choices, 'free')
  await user.click(button('预览命令'))
  expect(gitglass.prepareWorktree).toHaveBeenCalledWith({ kind: 'checkout', parent: 'C:/outside', branch: 'free', name: 'free' })
  expect(await dialog().findByText('git worktree checkout')).toBeVisible()
  await user.keyboard('{Escape}')
  await user.click(button('新建分支'))
  expect(dialog().getByLabelText('新分支名称')).toHaveValue('team/topic')
  await user.click(button('预览命令'))
  expect(gitglass.prepareWorktree).toHaveBeenLastCalledWith({
    kind: 'create', base: 'HEAD', branch: 'team/topic', parent: 'C:/outside', name: 'topic',
  })
  expect(gitglass.executeWorktree).not.toHaveBeenCalled()
  gitglass.getState.mockClear()
  await act(async () => gitglass.onRepositoryChanged.mock.lastCall[0]({ reason: 'refs' }))
  await user.click(button('确认新建工作树'))
  expect(await screen.findByText('已创建工作树和本地分支。')).toBeVisible()
  expect(gitglass.executeWorktree).toHaveBeenCalledWith({ operationId: 'first' })
  expect(gitglass.executeWorktree).toHaveBeenCalledTimes(1)
  await user.keyboard('{Escape}')
  // The successful write already reread this change; closing must not reread it.
  expect(gitglass.getState).toHaveBeenCalledTimes(1)
})

it('requires the exact branch, blocks shortcuts and consumes a failed removal once before reload', async () => {
  const user = userEvent.setup()
  let release
  const executeWorktree = vi.fn(() => new Promise(resolve => { release = resolve }))
  const { gitglass } = mount({ executeWorktree })
  await launch(user)
  await user.click(button('移除工作树 fix'))
  const confirm = button('确认移除工作树')
  expect(confirm).toBeDisabled()
  const input = dialog().getByRole('textbox')
  await user.type(input, 'fix ')
  expect(confirm).toBeDisabled()
  await user.keyboard('{Backspace}')
  expect(confirm).toBeEnabled()
  await user.click(confirm)
  fireEvent.click(confirm)
  fireEvent.keyDown(window, { key: 'Tab', ctrlKey: true })
  await user.keyboard('{Escape}')
  expect(gitglass.openRepository).not.toHaveBeenCalled()
  expect(screen.getByRole('dialog')).toBeInTheDocument()
  expect(executeWorktree).toHaveBeenCalledTimes(1)
  expect(executeWorktree).toHaveBeenCalledWith({ operationId: 'first', confirmation: 'fix' })
  await act(async () => release({ ok: false, execution: { rejected: true }, reason: '工作树已锁定，请先解锁。' }))
  expect(gitglass.forgetRecentRepository).not.toHaveBeenCalled()
  expect(await screen.findByRole('alert')).toHaveTextContent('工作树已锁定')
  expect(screen.queryByText('确认移除工作树')).toBeNull()
  await user.click(button('重新读取工作树'))
  await screen.findByText(target)
  expect(gitglass.listWorktrees).toHaveBeenCalledTimes(2)
  expect(executeWorktree).toHaveBeenCalledTimes(1)
})

it('lets users recover from a failed initial list and a rejected plan without losing the dialog', async () => {
  const user = userEvent.setup()
  const listWorktrees = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(inventory())
  const { gitglass } = mount({ listWorktrees, prepareWorktree: vi.fn(async () => ({ ok: false, reason: '请先解锁工作树' })) })
  await user.click(await screen.findByRole('button', { name: '工作树' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('无法读取工作树')
  expect(button('新建工作树')).toBeDisabled()
  await user.click(button('重新读取工作树'))
  await screen.findByText(target)
  await user.click(button('移除工作树 fix'))
  expect(await screen.findByRole('alert')).toHaveTextContent('请先解锁工作树')
  await user.click(button('查看命令账本'))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(gitglass.executeWorktree).not.toHaveBeenCalled()
})

it('reports a command with unknown outcome in English and offers no blind retry', async () => {
  const user = userEvent.setup()
  const { gitglass } = mount({
    getLanguage: async () => ({ ok: true, language: { locale: 'en-US' }, effectiveLanguage: 'en-US', systemLanguage: 'en-US' }),
    executeWorktree: vi.fn().mockRejectedValue(new Error('lost connection')),
  })
  await user.click(await screen.findByRole('button', { name: 'Worktrees' }))
  await screen.findByText(target)
  await user.click(button('Lock worktree fix'))
  await user.type(dialog().getByRole('textbox'), 'On a removable drive')
  await user.click(button('Preview command'))
  expect(gitglass.prepareWorktree).toHaveBeenCalledWith({ kind: 'lock', path: target, reason: 'On a removable drive' })
  await user.click(button('Confirm lock'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t verify the result')
  expect(screen.queryByText('Confirm lock')).toBeNull()
  expect(button('Reload worktrees')).toBeEnabled()
  expect(gitglass.executeWorktree).toHaveBeenCalledTimes(1)
})

it('reflects a burst of HEAD/refs changes once after closing, never while reviewing worktrees', async () => {
  const user = userEvent.setup()
  const { gitglass } = mount()
  await launch(user)
  const emit = gitglass.onRepositoryChanged.mock.lastCall[0]
  gitglass.getState.mockClear()
  gitglass.getBranches.mockClear()
  gitglass.getState.mockResolvedValue({ ok: true, path: A, branch: 'external-update', files: [] })
  await act(async () => {
    for (const reason of ['refs', 'head', 'index', 'refs']) emit({ reason })
  })
  expect(gitglass.getState).not.toHaveBeenCalled()
  expect(gitglass.getBranches).not.toHaveBeenCalled()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(gitglass.getState).toHaveBeenCalledTimes(1))
  await screen.findAllByText('external-update')
  expect(gitglass.getBranches).toHaveBeenCalledTimes(1)
  await act(async () => emit({ reason: 'index' }))
  expect(gitglass.getState).toHaveBeenCalledTimes(1)
})

it.each(['none', 'index'])('keeps a read-only dismissal ledger-only without HEAD/refs (%s)', async reason => {
  const user = userEvent.setup()
  const { gitglass } = mount()
  await launch(user)
  gitglass.getState.mockClear()
  gitglass.getLedger.mockClear()
  if (reason !== 'none') await act(async () => gitglass.onRepositoryChanged.mock.lastCall[0]({ reason }))
  await user.keyboard('{Escape}')
  expect(gitglass.getLedger).toHaveBeenCalled()
  expect(gitglass.getState).not.toHaveBeenCalled()
})

it('discards pending changes if opening a different worktree replaces the current workbench', async () => {
  const user = userEvent.setup()
  const { gitglass } = mount({ openWorktree: path => gitglass.openRepository(path) })
  await launch(user)
  const oldListener = gitglass.onRepositoryChanged.mock.lastCall[0]
  await act(async () => oldListener({ reason: 'refs' }))
  gitglass.getState.mockClear()
  await user.click(button('打开工作树 fix'))
  await waitFor(() => expect(screen.getByRole('tab', { name: 'repair' })).toHaveAttribute('aria-selected', 'true'))
  await launch(user)
  await user.keyboard('{Escape}')
  expect(gitglass.getState).not.toHaveBeenCalled()
})

it('finishes an already-running refresh before replaying a change held across the dialog', async () => {
  const user = userEvent.setup()
  const { gitglass } = mount()
  await screen.findByRole('button', { name: '选择文件 common.js' })
  const emit = gitglass.onRepositoryChanged.mock.lastCall[0]
  let release
  gitglass.getState.mockClear().mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  await act(async () => emit({ reason: 'refs' }))
  expect(gitglass.getState).toHaveBeenCalledTimes(1)
  await launch(user)
  await act(async () => emit({ reason: 'head' }))
  await user.keyboard('{Escape}')
  expect(gitglass.getState).toHaveBeenCalledTimes(1)
  await act(async () => release({ ok: true, path: A, branch: 'intermediate', files: [] }))
  expect(gitglass.getState).toHaveBeenCalledTimes(2)
})

async function previewLockWithChange(user, gitglass) {
  await launch(user)
  await user.click(button('锁定工作树 fix'))
  await user.click(button('预览命令'))
  const emit = gitglass.onRepositoryChanged.mock.lastCall[0]
  await act(async () => emit({ reason: 'refs' }))
  return emit
}

it('replays a newer refs event arriving during the post-write state read', async () => {
  const user = userEvent.setup()
  const { gitglass } = mount()
  const emit = await previewLockWithChange(user, gitglass)
  let finish
  gitglass.getState.mockClear().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await user.click(button('确认锁定'))
  await waitFor(() => expect(gitglass.getState).toHaveBeenCalledTimes(1))
  // Same reason, different change: the earlier read cannot consume this event.
  await act(async () => emit({ reason: 'refs' }))
  await act(async () => finish({ ok: true, path: A, branch: 'intermediate', files: [] }))
  await screen.findByText('已锁定工作树。')
  expect(gitglass.getState).toHaveBeenCalledTimes(1)
  await user.keyboard('{Escape}')
  expect(gitglass.getState).toHaveBeenCalledTimes(2)
})

it.each([
  ['getState', { ok: false, path: A, files: [] }],
  ['getBranches', { branches: [], record: { ok: false } }],
  ['getRemoteBranches', { branches: [], record: { ok: false } }],
])('keeps the queued read if %s fails after locking', async (method, failure) => {
  const user = userEvent.setup()
  const { gitglass } = mount()
  const read = gitglass[method]
  await previewLockWithChange(user, gitglass)
  read.mockClear().mockResolvedValueOnce(failure)
  await user.click(button('确认锁定'))
  expect(await dialog().findByRole('alert')).toHaveTextContent('工作树操作已完成，但工作台刷新失败')
  expect(read).toHaveBeenCalledTimes(1)
  await user.keyboard('{Escape}')
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  expect(gitglass.executeWorktree).toHaveBeenCalledTimes(1)
})

it('still refreshes the ledger on close when the trailing state read fails', async () => {
  const user = userEvent.setup()
  const { gitglass } = mount()
  await launch(user)
  gitglass.getState.mockClear().mockRejectedValueOnce(new Error('offline'))
  gitglass.getLedger.mockClear()
  await act(async () => gitglass.onRepositoryChanged.mock.lastCall[0]({ reason: 'refs' }))
  await user.keyboard('{Escape}')
  expect(gitglass.getState).toHaveBeenCalledTimes(1)
  expect(gitglass.getLedger).toHaveBeenCalled()
})
