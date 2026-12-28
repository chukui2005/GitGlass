// @vitest-environment jsdom
import { createElement } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderApp } from '../support/render-app.mjs'
import { fileFixture, ledgerRecordFixture, repositoryState, OTHER_REPOSITORY_PATH, REPOSITORY_PATH } from '../support/gitglass-fixtures.mjs'
import { DiffContent, LedgerEntry } from '../../src/workbench-ui.jsx'
import * as i18n from '../../src/i18n.js'
import { redactedLedgerSummary } from '../../src/workbench-ledger.js'

const staged = fileFixture({ area: 'staged', path: 'one.js' })
const getState = async () => repositoryState({ files: [staged] })

it('keeps unsent drafts in the right repository during a round trip', async () => {
  let path = REPOSITORY_PATH
  const user = userEvent.setup()
  renderApp({
    getState: async () => repositoryState({ path, files: [staged] }),
    chooseRepository: async () => {
      path = path === REPOSITORY_PATH ? OTHER_REPOSITORY_PATH : REPOSITORY_PATH
      return { ok: true, path, state: repositoryState({ path, files: [staged] }) }
    },
  })
  const field = await screen.findByLabelText('提交说明')
  await user.type(field, 'draft A')
  const open = () => screen.getByRole('button', { name: '打开仓库' })
  await user.click(open())
  await waitFor(() => expect(screen.getByLabelText('提交说明')).toHaveValue(''))
  await user.type(screen.getByLabelText('提交说明'), 'draft B')
  // The active workbench remounts when the main process installs a new root.
  await user.click(open())
  await waitFor(() => expect(screen.getByLabelText('提交说明')).toHaveValue('draft A'))
})

it('keeps a failed draft and does not erase later edits while a commit is running', async () => {
  let finish
  const operate = vi.fn().mockResolvedValueOnce({ execution: { ok: false } })
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  renderApp({ getState, operate })
  const field = await screen.findByLabelText('提交说明')
  const commit = screen.getByRole('button', { name: '提交 1 个文件' })
  fireEvent.change(field, { target: { value: 'first' } })
  fireEvent.click(commit)
  await waitFor(() => expect(commit).toBeEnabled())
  expect(field).toHaveValue('first')
  fireEvent.click(commit)
  fireEvent.change(field, { target: { value: 'next' } })
  await act(async () => finish({ execution: { ok: true }, commit: '123abcd' }))
  expect(field).toHaveValue('next')
})

it('copies only fixed diagnostic fields while leaving raw copying available', async () => {
  const user = userEvent.setup()
  const record = ledgerRecordFixture({
    command: 'git push private', displayCommand: 'git push private',
    argv: ['push', 'private'], cwd: '/private', stdout: 'private', stderr: 'private',
    intent: 'private', exitCode: 1, ok: false,
  })
  render(createElement(LedgerEntry, { record }))
  await user.click(screen.getByRole('button', { name: '复制脱敏摘要' }))
  const text = await navigator.clipboard.readText()
  expect(text).toContain('git push')
  expect(text).toContain('退出码 1')
  expect(text).not.toContain('private')
  expect(redactedLedgerSummary({ ...record, argv: ['private'], exitCode: 'private' })).not.toContain('private')
  await user.click(screen.getByRole('button', { name: '复制完整命令' }))
  expect(await navigator.clipboard.readText()).toBe('git push private')
})

it('keeps keyboard navigation and line identity across long diff blocks', () => {
  const diff = ['diff --git a/demo b/demo', '--- a/demo', '+++ b/demo', '@@ -0,0 +1,600 @@',
    ...Array.from({ length: 600 }, (_, i) => '+line-' + i)].join('\n')
  const onOpenLine = vi.fn()
  const { container } = render(createElement(DiffContent, { diff, onOpenLine }))
  expect(container.querySelectorAll('.diff-block').length).toBeGreaterThan(1)
  expect(container.querySelectorAll('.diff-line.plus')).toHaveLength(600)
  const content = container.querySelector('.diff-content')
  fireEvent.keyDown(content, { key: 'End' })
  fireEvent.keyDown(content, { key: 'Enter' })
  expect(onOpenLine).toHaveBeenCalledWith(600)
  expect(container.querySelector('.diff-line.active')).toHaveTextContent('line-599')
})

it('reuses untouched diff blocks with fresh editor and hunk handlers', () => {
  const diff = ['@@ -0,0 +1,512 @@', ...Array.from({ length: 512 }, (_, i) => '+line-' + i)].join('\n')
  const oldOpen = vi.fn()
  const nextOpen = vi.fn()
  const locator = { range: '@@ -0,0 +1,512 @@' }
  const apply = vi.fn()
  const view = (onOpenLine, onApply) => createElement(DiffContent, {
    diff, onOpenLine, hunkActions: { enabled: true, hunks: [locator], direction: 'stage', onApply },
  })
  const { container, rerender } = render(view(oldOpen, vi.fn()))
  const rows = container.querySelectorAll('.diff-line.plus')
  const content = container.querySelector('.diff-content')
  // 行号翻译随实际行渲染才会触发，不对计时器或机器速度作假设。
  const translate = vi.spyOn(i18n, 't')
  try {
    rerender(view(nextOpen, apply))
    const renderedLines = () => translate.mock.calls.filter(([key]) => key === '新文件第 {line} 行').length
    expect(renderedLines()).toBe(0)
    fireEvent.click(container.querySelector('.diff-hunk-action'))
    expect(apply).toHaveBeenCalledWith('stage', locator)
    fireEvent.doubleClick(rows[63].querySelector('.open-target'))
    expect(oldOpen).not.toHaveBeenCalled()
    expect(nextOpen).toHaveBeenCalledWith(64)
    expect(rows[63]).toHaveAttribute('aria-current', 'true')
    translate.mockClear()
    rows[64].scrollIntoView = vi.fn()
    fireEvent.keyDown(content, { key: 'ArrowDown' })
    expect(rows[63]).not.toHaveAttribute('aria-current')
    expect(rows[64]).toHaveAttribute('aria-current', 'true')
    expect(rows[64].scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    expect(renderedLines()).toBeGreaterThan(0)
    expect(renderedLines()).toBeLessThanOrEqual(128)
  } finally {
    translate.mockRestore()
  }
})

it('keeps hunk and line offsets across grouped and ungrouped rows', () => {
  const diff = ['@@ -0,0 +1,430 @@', ...Array(430).fill('+first'),
    '@@ -10,0 +440,72 @@', ...Array(64).fill('+second'), '+' + 'x'.repeat(161), ...Array(7).fill('+tail')].join('\n')
  const firstToggle = vi.fn()
  const latestToggle = vi.fn()
  const view = (onToggle, lines) => createElement(DiffContent, { diff, lineActions: {
    hunks: [{ range: 'one' }, { range: 'two' }], direction: 'stage', enabled: true, onToggle,
    selection: { hunkIndex: 1, lines: new Set(lines) },
  } })
  const { container, rerender } = render(view(firstToggle, []))
  const buttons = container.querySelectorAll('.diff-marker-toggle')
  expect(buttons).toHaveLength(72)
  expect(buttons[64].closest('.diff-block')).toBeNull()
  fireEvent.click(buttons[64])
  expect(firstToggle).toHaveBeenCalledWith(1, 64)
  rerender(view(latestToggle, [64]))
  expect(buttons[64]).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(buttons[65])
  expect(latestToggle).toHaveBeenCalledWith(1, 65)
})

it('keeps an update draft with its original repo even when startup fell back to another repo', async () => {
  let path = REPOSITORY_PATH
  const user = userEvent.setup()
  const consumeUpdateResume = vi.fn(async () => ({ ok: true }))
  renderApp({
    getUpdateResume: async () => ({ repoPath: OTHER_REPOSITORY_PATH, commitMessage: 'original draft', receipt: 'original' }),
    consumeUpdateResume,
    getState: async () => repositoryState({ path, files: [staged] }),
    chooseRepository: async () => {
      path = OTHER_REPOSITORY_PATH
      return { ok: true, path, state: repositoryState({ path, files: [staged] }) }
    },
  })
  expect(await screen.findByLabelText('提交说明')).toHaveValue('')
  expect(consumeUpdateResume).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '打开仓库' }))
  await waitFor(() => expect(screen.getByLabelText('提交说明')).toHaveValue('original draft'))
  await waitFor(() => expect(consumeUpdateResume).toHaveBeenCalledExactlyOnceWith('original'))
})

it('never acknowledges a late update draft that the user did not receive', async () => {
  let resolve
  const delayed = new Promise(done => { resolve = done })
  const consumeUpdateResume = vi.fn(async () => ({ ok: true }))
  const { gitglass } = renderApp({
    getWorkspace: async () => ({
      activePath: REPOSITORY_PATH, generation: 2, tabs: [{ path: REPOSITORY_PATH, commitMessage: '' }],
    }),
    getUpdateResume: async () => delayed,
    consumeUpdateResume,
    getState: vi.fn(getState),
  })
  const field = await screen.findByLabelText('提交说明')
  fireEvent.change(field, { target: { value: 'editing while waiting' } })
  await act(async () => resolve({ repoPath: REPOSITORY_PATH, commitMessage: 'late draft', receipt: 'stale' }))
  await waitFor(() => expect(gitglass.getState).toHaveBeenCalled())
  expect(field).toHaveValue('editing while waiting')
  expect(consumeUpdateResume).not.toHaveBeenCalled()
})

it('unlocks the submit button after an IPC error without discarding text', async () => {
  const operate = vi.fn().mockRejectedValue(new Error('offline'))
  renderApp({ getState, operate })
  const field = await screen.findByLabelText('提交说明')
  const submit = screen.getByRole('button', { name: '提交 1 个文件' })
  fireEvent.change(field, { target: { value: 'keep this' } })
  fireEvent.click(submit)
  await waitFor(() => expect(operate).toHaveBeenCalled())
  await waitFor(() => expect(submit).toBeEnabled())
  expect(field).toHaveValue('keep this')
})

it('distinguishes successful commits from a later refresh failure', async () => {
  let committed = false
  renderApp({
    getState: async () => {
      if (committed) throw new Error('refresh failed')
      return getState()
    },
    operate: async () => {
      committed = true
      return { execution: { ok: true }, commit: '123abcd' }
    },
  })
  const field = await screen.findByLabelText('提交说明')
  fireEvent.change(field, { target: { value: 'done' } })
  fireEvent.click(screen.getByRole('button', { name: '提交 1 个文件' }))
  expect(await screen.findByText(/操作已完成，但刷新失败/)).toBeInTheDocument()
  expect(field).toHaveValue('')
})
