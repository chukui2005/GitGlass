// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { A, B, mountWorkspace } from '../support/workspace-fixture.mjs'
import { tabLabels } from '../../src/workspace-model.js'

const open = () => screen.getByRole('button', { name: '打开仓库' })
const draft = () => screen.getByLabelText('提交说明')
const search = () => screen.getByRole('textbox', { name: '搜索提交历史' })

it('disambiguates long shared suffixes without changing path keys or display casing', () => {
  const roots = Array.from({ length: 64 }, (_, i) => 'D:\\dev\\org' + i + '\\apps\\src\\' + (i % 2 ? 'API' : 'api'))
  const labels = tabLabels([...roots, 'D:/dev/tools', '/', 'C:/'])
  for (const [i, root] of roots.entries()) {
    expect(labels.get(root)).toBe('org' + i + '/apps/src/' + (i % 2 ? 'API' : 'api'))
  }
  expect(labels.get('/')).toBe('/')
  expect(labels.get('D:/dev/tools')).toBe('tools')
  expect(labels.get('C:/')).toBe('C:')
})

it('restores the draft, selected file, ledger and applied history filters only to their owning root', async () => {
  const user = userEvent.setup()
  const { container, gitglass } = mountWorkspace()
  await user.click(await screen.findByRole('button', { name: '选择文件 other.js' }))
  fireEvent.change(draft(), { target: { value: 'A only' } })
  await user.click(screen.getByRole('button', { name: '历史审查' }))
  fireEvent.change(search(), { target: { value: 'A filter' } })
  await user.click(screen.getByRole('button', { name: '应用筛选' }))
  await waitFor(() => expect(gitglass.queryHistory).toHaveBeenCalledTimes(1))
  await user.click(screen.getByRole('button', { name: '命令账本' }))
  await user.click(open())
  await waitFor(() => expect(draft()).toHaveValue(''))
  expect(container.querySelector('.ledger-list')).toBeNull()
  expect(container.querySelector('.file-row.selected')).toHaveTextContent('common.js')
  expect(gitglass.queryHistory).toHaveBeenCalledTimes(1)
  fireEvent.change(draft(), { target: { value: 'B only' } })
  await user.click(open())
  await waitFor(() => expect(search()).toHaveValue('A filter'))
  expect(gitglass.queryHistory).toHaveBeenLastCalledWith(expect.objectContaining({ keyword: 'A filter' }))
  expect(gitglass.queryHistory).toHaveBeenCalledTimes(2)
  await waitFor(() => expect(container.querySelector('.ledger-list')).toBeTruthy())
  await user.click(screen.getByRole('button', { name: '工作区' }))
  expect(draft()).toHaveValue('A only')
  expect(container.querySelector('.file-row.selected')).toHaveTextContent('other.js')
  await user.click(open())
  await waitFor(() => expect(draft()).toHaveValue('B only'))
})

it('keeps late diff output and outdated activation requests out of the next workbench', async () => {
  let release
  const pending = new Promise(resolve => { release = resolve })
  const forRepository = vi.fn(generation => ({
    getDiff: async () => generation === 1 ? pending : { ok: true, stdout: '+new worktree' },
  }))
  const { container } = mountWorkspace({ forRepository })
  await screen.findByRole('button', { name: '选择文件 common.js' })
  fireEvent.click(open())
  await waitFor(() => expect(container.querySelector('.diff-content')).toHaveTextContent('new worktree'))
  await act(async () => release({ ok: true, stdout: '+stale worktree' }))
  expect(container.querySelector('.diff-content')).not.toHaveTextContent('stale worktree')
  expect(forRepository.mock.calls).toEqual([[1], [2]])
})

it('restores saved drafts with matching paths and sends no file, log or search data to the store', async () => {
  const { gitglass } = mountWorkspace({
    getWorkspace: async () => ({
      generation: 1, activePath: A, enabled: true,
      tabs: [{ path: B, commitMessage: 'other' }, { path: A, commitMessage: 'mine' }],
    }),
  })
  await waitFor(() => expect(draft()).toHaveValue('mine'))
  fireEvent.change(draft(), { target: { value: 'today' } })
  await waitFor(() => expect(gitglass.rememberWorkspaceView).toHaveBeenLastCalledWith({ commitMessage: 'today', historyMode: false }))
})

it('distinguishes same-name roots and cycles with Ctrl+Tab while isolating the draft', async () => {
  const user = userEvent.setup()
  const { gitglass } = mountWorkspace({}, [A, B])
  const a = await screen.findByRole('tab', { name: 'customer/api' })
  expect(a).toHaveAttribute('aria-selected', 'true')
  fireEvent.change(await screen.findByLabelText('提交说明'), { target: { value: 'draft A' } })
  expect(a).toHaveAccessibleDescription(/有提交草稿/)
  fireEvent.keyDown(draft(), { key: 'Tab', ctrlKey: true, isComposing: true })
  expect(gitglass.openRepository).not.toHaveBeenCalled()
  await user.click(draft())
  await user.keyboard('{Control>}{Tab}{/Control}')
  await waitFor(() => expect(screen.getByRole('tab', { name: 'billing/api' })).toHaveFocus())
  expect(gitglass.openRepository).toHaveBeenCalledWith(B)
  expect(draft()).toHaveValue('')
  await user.keyboard('{Control>}{Shift>}{Tab}{/Shift}{/Control}')
  await waitFor(() => expect(draft()).toHaveValue('draft A'))
  expect(screen.getByRole('tab', { name: 'customer/api' })).toHaveFocus()
  await user.keyboard('{End}')
  expect(screen.getByRole('tab', { name: 'billing/api' })).toHaveFocus()
  expect(gitglass.openRepository).toHaveBeenCalledTimes(2)
  await user.keyboard('{Enter}')
  await waitFor(() => expect(draft()).toHaveValue(''))
})

it('supports path search, blocks background shortcuts and keeps the original tab on a failed switch', async () => {
  const user = userEvent.setup()
  const openRepository = vi.fn(async () => ({ ok: false, missing: true, message: '路径不存在，无法打开该仓库。' }))
  const { gitglass } = mountWorkspace({ openRepository }, [A, B])
  fireEvent.change(await screen.findByLabelText('提交说明'), { target: { value: 'preserve me' } })
  await user.click(screen.getByRole('button', { name: '查看所有标签' }))
  const dialog = await screen.findByRole('dialog', { name: '仓库标签' })
  const input = within(dialog).getByRole('searchbox')
  expect(input).toHaveFocus()
  fireEvent.keyDown(window, { ctrlKey: true, key: 'Tab' })
  expect(openRepository).not.toHaveBeenCalled()
  await user.type(input, 'billing')
  expect(within(dialog).queryByText(A)).toBeNull()
  await user.keyboard('{ArrowDown}{Enter}')
  expect(openRepository).toHaveBeenCalledWith(B)
  expect(await screen.findByText('路径不存在，无法打开该仓库。')).toBeInTheDocument()
  expect(gitglass.forgetRecentRepository).not.toHaveBeenCalled()
  expect(draft()).toHaveValue('preserve me')
  const recovery = within(screen.getByRole('dialog', { name: '暂时无法打开仓库' }))
  expect(recovery.getByText(B)).toBeVisible()
  expect(recovery.queryByRole('textbox')).toBeNull()
  await user.click(recovery.getByRole('button', { name: '关闭标签' }))
  await waitFor(() => expect(screen.queryByRole('tablist')).toBeNull())
  expect(draft()).toHaveValue('preserve me')
})

it('keeps only the offline draft selectable, restores keyboard focus and confirms before closing', async () => {
  const user = userEvent.setup()
  const openRepository = vi.fn(async () => ({ ok: false, changedRoot: true, message: '无法确认这是原来的工作树。请核对目录，原草稿未转交。' }))
  const { gitglass } = mountWorkspace({ openRepository }, [A, B])
  fireEvent.change(await screen.findByLabelText('提交说明'), { target: { value: 'A draft' } })
  await user.click(open())
  await waitFor(() => expect(draft()).toHaveValue(''))
  fireEvent.change(draft(), { target: { value: 'B draft' } })
  const target = screen.getByRole('tab', { name: 'customer/api' })
  await user.click(target)
  const dialog = within(await screen.findByRole('dialog', { name: '暂时无法打开仓库' }))
  const field = dialog.getByRole('textbox', { name: '提交草稿（只读）' })
  expect(field).toHaveValue('A draft')
  expect(field.readOnly).toBe(true)
  expect(dialog.getByRole('button', { name: '重试打开' })).toHaveFocus()
  await user.click(dialog.getByText('选中草稿'))
  expect(field).toHaveFocus()
  expect([field.selectionStart, field.selectionEnd]).toEqual([0, 7])
  await user.click(dialog.getByText('重试打开'))
  expect(openRepository).toHaveBeenCalledTimes(2)
  await waitFor(() => expect(dialog.getByText('重试打开')).toHaveFocus())
  expect(draft()).toHaveValue('B draft')
  await user.keyboard('{Escape}')
  expect(target).toHaveFocus()
  await user.click(target)
  await user.click(await screen.findByText('关闭标签'))
  expect(screen.getByRole('dialog', { name: '关闭有草稿的标签？' })).toBeVisible()
  expect(gitglass.closeRepository).not.toHaveBeenCalled()
  await user.click(screen.getByText('关闭标签'))
  expect(gitglass.closeRepository).toHaveBeenCalledWith(A)
  expect(gitglass.operate).not.toHaveBeenCalled()
  expect(draft()).toHaveValue('B draft')
})

it('confirms a draft before closing, can reopen the last tab and never issues a Git write', async () => {
  const user = userEvent.setup()
  const { gitglass } = mountWorkspace()
  fireEvent.change(await screen.findByLabelText('提交说明'), { target: { value: 'still mine' } })
  await user.click(screen.getByRole('button', { name: '切换仓库标签' }))
  await user.click(screen.getByRole('button', { name: '关闭标签 api' }))
  expect(screen.getByRole('dialog', { name: '关闭有草稿的标签？' })).toBeInTheDocument()
  await user.keyboard('{Escape}')
  expect(gitglass.closeRepository).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: '切换仓库标签' })).toHaveFocus()
  fireEvent.keyDown(window, { key: 'w', ctrlKey: true })
  await user.click(screen.getByRole('button', { name: '关闭标签' }))
  await waitFor(() => expect(screen.queryByLabelText('提交说明')).toBeNull())
  expect(gitglass.closeRepository).toHaveBeenCalledWith(A)
  await user.keyboard('{Control>}{Shift>}t{/Shift}{/Control}')
  await waitFor(() => expect(draft()).toHaveValue('still mine'))
  expect(gitglass.operate).not.toHaveBeenCalled()
})

it('does not duplicate a tab when opening a previously visited root', async () => {
  const user = userEvent.setup()
  mountWorkspace({}, [A, B])
  await user.click(await screen.findByRole('button', { name: '在新标签中打开仓库' }))
  await waitFor(() => expect(screen.getByRole('tab', { name: 'billing/api' })).toHaveAttribute('aria-selected', 'true'))
  expect(screen.getAllByRole('tab')).toHaveLength(2)
})

it('opts in to tabs first and retries only the requested draft setting without dropping edits', async () => {
  const user = userEvent.setup()
  const error = 'Windows 无法保护提交草稿。原有文件已保留，可重试或改为只保存标签。'
  let fail = true
  const setWorkspaceRestore = vi.fn(async mode => {
    if (mode === 'protected' && fail) {
      fail = false
      return { ok: false, workspace: { enabled: true, mode: 'tabs', error } }
    }
    return { ok: true, workspace: { enabled: Boolean(mode), mode: mode || 'off', error: '' } }
  })
  mountWorkspace({ setWorkspaceRestore })
  fireEvent.change(await screen.findByLabelText('提交说明'), { target: { value: 'still editing' } })
  await user.click(screen.getByRole('button', { name: '设置' }))
  const dialog = within(await screen.findByRole('dialog', { name: '设置' }))
  const tabs = dialog.getByRole('checkbox', { name: /启动时恢复/ })
  const drafts = dialog.getByRole('checkbox', { name: /同时恢复/ })
  expect(drafts).toBeDisabled()
  await user.click(tabs)
  await waitFor(() => expect(drafts).toBeEnabled())
  expect(drafts).not.toBeChecked()
  await user.click(drafts)
  expect(await dialog.findByText(error)).toBeVisible()
  expect(drafts).not.toBeChecked()
  expect(tabs).toBeChecked()
  await user.click(dialog.getByText('重试保存'))
  await waitFor(() => expect(drafts).toBeChecked())
  await user.click(drafts)
  await user.click(tabs)
  expect(drafts).toBeDisabled()
  expect(setWorkspaceRestore.mock.calls.map(([mode]) => mode)).toEqual(['tabs', 'protected', 'protected', 'tabs', false])
  expect(draft()).toHaveValue('still editing')
})

it('requires confirmation before clearing unreadable data and keeps the open draft in memory', async () => {
  const user = userEvent.setup()
  const error = '无法读取上次的标签和草稿。原文件已保留，可在设置中清除。'
  const getWorkspace = async () => ({
    activePath: A, generation: 1, tabs: [{ path: A, commitMessage: 'unsaved' }], unreadable: true, error,
  })
  const setWorkspaceRestore = vi.fn(async () => ({
    ok: true, workspace: { enabled: false, unreadable: false, error: '' },
  }))
  mountWorkspace({ getWorkspace, setWorkspaceRestore })
  await user.click(await screen.findByRole('button', { name: '设置' }))
  const dialog = within(await screen.findByRole('dialog', { name: '设置' }))
  expect(dialog.getByText(error)).toBeInTheDocument()
  const checkbox = dialog.getByRole('checkbox', { name: /启动时恢复/ })
  expect(checkbox).toBeDisabled()
  await user.click(dialog.getByText('清除无法读取的会话…'))
  expect(setWorkspaceRestore).not.toHaveBeenCalled()
  await user.click(dialog.getByText('确认清除保存的草稿和标签'))
  expect(setWorkspaceRestore).toHaveBeenCalledWith(false)
  await waitFor(() => expect(checkbox).toBeEnabled())
  expect(checkbox).not.toBeChecked()
  expect(draft()).toHaveValue('unsaved')
})

it('surfaces background save failures, retries and reports a failed settings request', async () => {
  const user = userEvent.setup()
  let report
  const setWorkspaceRestore = vi.fn().mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ ok: true, workspace: { enabled: true, unreadable: false, error: '' } })
  mountWorkspace({ setWorkspaceRestore, onWorkspaceError: callback => { report = callback } })
  await user.click(await screen.findByRole('button', { name: '设置' }))
  const dialog = within(await screen.findByRole('dialog', { name: '设置' }))
  const checkbox = dialog.getByRole('checkbox', { name: /启动时恢复/ })
  await user.click(checkbox)
  expect(await dialog.findByText('无法更改会话设置，请稍后重试。')).toBeInTheDocument()
  await user.click(checkbox)
  await waitFor(() => expect(checkbox).toBeChecked())
  const message = '无法保存标签和草稿，本次修改仅在当前窗口有效。'
  act(() => report(message))
  expect(dialog.getByText(message)).toBeInTheDocument()
  await user.click(dialog.getByText('重试保存'))
  await waitFor(() => expect(dialog.queryByText(message)).not.toBeInTheDocument())
  expect(setWorkspaceRestore).toHaveBeenCalledTimes(3)
})

it('retries a failed initial load without rendering a writable workbench first', async () => {
  const getWorkspace = vi.fn().mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ generation: 1, activePath: A, tabs: [{ path: A, commitMessage: 'safe' }] })
  const { gitglass } = mountWorkspace({ getWorkspace })
  fireEvent.click(await screen.findByRole('button', { name: '重试' }))
  expect(gitglass.operate).not.toHaveBeenCalled()
  await waitFor(() => expect(draft()).toHaveValue('safe'))
})
