// @vitest-environment jsdom
import { createElement } from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderApp } from '../support/render-app.mjs'
import { ledgerRecordFixture, repositoryState } from '../support/gitglass-fixtures.mjs'
import { LedgerEntry } from '../../src/workbench-ui.jsx'
import { recoveryGuide, redactedLedgerSummary } from '../../src/workbench-ledger.js'

const local = ledgerRecordFixture({
  intent: 'Write conflict result', target: 'src/private-file.js', argv: [], operationId: 'private-id',
  displayCommand: '', command: '', stdout: '', displayNote: '写入工作区文件，未暂存', exitCode: null,
})
const stopped = ledgerRecordFixture({
  intent: 'Continue rebase', target: 'f'.repeat(40), argv: ['git', 'rebase', '--continue'], outputRetained: false,
  displayCommand: 'git rebase --continue', command: 'git rebase --continue', stdout: '', ok: false, exitCode: 1,
})
const button = name => screen.getByRole('button', { name })

it('reports a restored file as a local write without sharing its path', () => {
  const record = { ...local, intent: 'Restore file from history', displayNote: '已从历史恢复到工作区，未更改暂存区' }
  render(createElement(LedgerEntry, { record }))
  expect(screen.getByText('本地文件操作')).toBeVisible()
  expect(redactedLedgerSummary(record)).toContain('写入工作区文件')
  expect(redactedLedgerSummary(record)).not.toMatch(/private|git/i)
})

it('distinguishes a local write and rejection and keeps paths, body text and operation IDs out of shared summaries', async () => {
  const user = userEvent.setup()
  const { rerender } = render(createElement(LedgerEntry, { record: local }))
  expect(screen.getByText('本地文件操作')).toBeVisible()
  expect(screen.getByText(local.target)).toBeVisible()
  expect(screen.queryByText('实际执行命令')).toBeNull()
  expect(screen.queryByRole('button', { name: '复制完整命令' })).toBeNull()
  await user.click(screen.getByText('技术详情'))
  expect(screen.getByText(local.operationId)).toBeVisible()
  await user.click(button('复制脱敏摘要'))
  const summary = await navigator.clipboard.readText()
  expect(summary).toContain('写入工作区文件')
  expect(summary).not.toMatch(/private|git|src\//i)
  const rejected = { ...local, rejected: true, ok: false, stderr: 'private-reason', displayNote: undefined }
  rerender(createElement(LedgerEntry, { record: rejected }))
  expect(screen.getByText('本地校验')).toBeVisible()
  expect(screen.getAllByText('已拒绝').length).toBeGreaterThan(0)
  expect(redactedLedgerSummary(rejected)).toContain('已拒绝')
  expect(redactedLedgerSummary(rejected)).not.toMatch(/private|git/i)
  expect(redactedLedgerSummary({ ...stopped, stdout: 'private-result', stderr: 'private-message' })).toContain('git rebase')
  expect(redactedLedgerSummary({ ...stopped, stdout: 'private-result', stderr: 'private-message' })).not.toMatch(/private|--continue|ffff/)
})

it('isolates worktrees and offers only a status refresh for a completed operation', async () => {
  const user = userEvent.setup()
  const review = vi.fn()
  const recovery = { repo: local.cwd, active: false, conflicts: false, review }
  expect(recoveryGuide(local, { ...recovery, repo: local.cwd + '/other' })).toBeNull()
  expect(recoveryGuide({ ...stopped, source: 'background' }, recovery)).toBeNull()
  const { rerender } = render(createElement(LedgerEntry, { record: stopped, recovery }))
  expect(screen.getByText('目标提交')).toBeVisible()
  expect(screen.getByText('实际执行命令')).toBeVisible()
  expect(screen.getByText('为保护文件内容，仅保留命令和结果状态。')).toBeInTheDocument()
  await user.click(button('刷新工作区状态'))
  expect(review).toHaveBeenCalledExactlyOnceWith(false)
  rerender(createElement(LedgerEntry, { record: stopped, recovery: { ...recovery, repo: 'other', active: true } }))
  expect(screen.queryByRole('button', { name: /查看当前冲突|查看待处理操作|刷新工作区状态/ })).toBeNull()
})

it.each([true, false])('rechecks current state and navigates without replaying the command (conflicts = %s)', async conflicts => {
  const user = userEvent.setup()
  const getConflicts = vi.fn(async () => ({
    ok: true, files: conflicts ? [{ path: 'src/theme.ts', code: 'UU', label: '双方都修改' }] : [],
    unmergedCount: Number(conflicts), operation: 'rebase', recovery: {
      kind: 'rebase', step: 1, total: 1, commit: stopped.target,
      availability: { continue: !conflicts, abort: true, skip: true },
    },
  }))
  const { gitglass } = renderApp({
    getState: vi.fn(async () => repositoryState({ operation: 'rebase', files: [] })),
    getLedger: vi.fn(async () => [stopped]), getConflicts,
    prepareRecovery: vi.fn(), executeRecovery: vi.fn(), operate: vi.fn(),
  })
  await screen.findByRole('region', { name: '操作恢复' })
  await user.click(button('历史审查'))
  await user.click(button('命令账本'))
  const ledger = within(screen.getByRole('region', { name: '命令账本' }))
  const jump = await ledger.findByRole('button', { name: conflicts ? '查看当前冲突' : '查看待处理操作' })
  expect(jump).toBeEnabled()
  await user.click(button('命令面板'))
  expect(jump).toBeDisabled()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(jump).toBeEnabled())
  const calls = getConflicts.mock.calls.length
  await user.click(jump)
  await waitFor(() => expect(getConflicts.mock.calls.length).toBeGreaterThan(calls))
  await waitFor(() => expect(button(conflicts ? '选择冲突文件 src/theme.ts' : '继续变基')).toHaveFocus())
  expect(button('命令账本')).toHaveAttribute('aria-expanded', 'false')
  expect(gitglass.prepareRecovery).not.toHaveBeenCalled()
  expect(gitglass.executeRecovery).not.toHaveBeenCalled()
  expect(gitglass.operate).not.toHaveBeenCalled()
})
