// @vitest-environment jsdom
import { createElement as h, StrictMode } from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import HistoryRestore from '../../src/history-restore.jsx'
import { I18nProvider } from '../../src/i18n.js'
import '../support/english-catalog.mjs'

const request = { sha: 'b'.repeat(40), path: 'client[1].ts' }
const plan = {
  operationId: 'one-shot', ...request, exists: true, staged: true,
  blocks: [
    { index: 0, header: '@@ -1 +1 @@', before: 'old\n', after: 'new\n' },
    { index: 1, header: '@@ -3 +3 @@', before: 'local', after: '' },
  ],
}
function mount({ preview = vi.fn().mockResolvedValue({ ok: true, plan }), english = false } = {}) {
  const user = userEvent.setup()
  const api = {
    previewHistoryRestore: preview, cancelHistoryRestore: vi.fn(async () => true),
    executeHistoryRestore: vi.fn(async () => ({ ok: true, path: request.path })),
  }
  const onRestored = vi.fn()
  const view = render(h(StrictMode, null, h(I18nProvider, { language: english ? 'en-US' : 'zh-CN' },
    h(HistoryRestore, { api, request, onRestored, onClose: vi.fn() }))))
  return { ...view, api, user, onRestored }
}
const button = name => screen.getByRole('button', { name })

it('requires explicit confirmation and only sends indexes, preserves the selection when returning', async () => {
  const { user, api, onRestored } = mount()
  await screen.findByText(/文件有已暂存改动/)
  expect(api.previewHistoryRestore).toHaveBeenCalledExactlyOnceWith(request.sha, request.path)
  await user.click(button('清空选择'))
  expect(button('恢复所选块')).toBeDisabled()
  await user.click(screen.getByRole('checkbox', { name: '恢复第 2 块' }))
  await user.click(button('恢复所选块'))
  expect(button('返回预览')).toHaveFocus()
  expect(api.executeHistoryRestore).not.toHaveBeenCalled()
  await user.click(button('返回预览'))
  expect(screen.getByRole('checkbox', { name: '恢复第 1 块' })).not.toBeChecked()
  await user.click(button('恢复所选块'))
  await user.click(button('确认恢复'))
  expect(api.executeHistoryRestore).toHaveBeenCalledExactlyOnceWith(plan.operationId, [1])
  expect(onRestored).toHaveBeenCalledOnce()
})

it('does not reuse a refused plan and can request a new preview for a missing file', async () => {
  const preview = vi.fn().mockResolvedValueOnce({ ok: true, plan }).mockResolvedValue({
    ok: true, plan: { ...plan, operationId: 'retry', exists: false, blocks: [plan.blocks[0]] },
  })
  const { user, api } = mount({ preview, english: true })
  api.executeHistoryRestore.mockResolvedValueOnce({ ok: false, reason: '恢复预览已失效。请重新核对文件和暂存区后再恢复。' })
  await user.click(await screen.findByRole('button', { name: 'Restore entire file' }))
  await user.click(button('Confirm restore'))
  expect(await screen.findByRole('alert')).toHaveTextContent(/stale/)
  expect(screen.queryByText('Confirm restore')).toBeNull()
  await user.click(button('Preview again'))
  expect(await screen.findByRole('checkbox')).toBeDisabled()
  await user.click(button('Restore entire file'))
  expect(screen.getByRole('status')).toHaveTextContent('Create this file?')
  await user.click(button('Confirm restore'))
  expect(api.executeHistoryRestore).toHaveBeenLastCalledWith('retry', 'all')
})

it('cancels only the corresponding plan if a preview finishes after closing', async () => {
  let complete
  const pending = new Promise(resolve => { complete = resolve })
  const { api, unmount } = mount({ preview: vi.fn(() => pending) })
  await waitFor(() => expect(api.previewHistoryRestore).toHaveBeenCalledOnce())
  unmount()
  await act(async () => complete({ ok: true, plan }))
  expect(api.cancelHistoryRestore).toHaveBeenCalledExactlyOnceWith(plan.operationId)
  expect(api.executeHistoryRestore).not.toHaveBeenCalled()
})

it('keeps a recovery path and prevents blind retries when the write cannot be confirmed', async () => {
  const { user, api } = mount()
  api.executeHistoryRestore.mockResolvedValueOnce({
    ok: false, uncertain: true, reason: '请检查工作区。', backup: 'app/.gitglass-123/original',
  })
  await user.click(await screen.findByRole('button', { name: '恢复整份文件' }))
  await user.click(button('确认恢复'))
  expect(await screen.findByRole('alert')).toHaveTextContent('app/.gitglass-123/original')
  expect(screen.queryByText('重新预览')).toBeNull()
})
