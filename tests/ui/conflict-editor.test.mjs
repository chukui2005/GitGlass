// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderApp } from '../support/render-app.mjs'
import { repositoryState } from '../support/gitglass-fixtures.mjs'

const path = 'src/theme[1].ts'
const view = {
  ok: true, path, snapshot: 'first', operation: 'merge',
  ours: 'a'.repeat(40), theirs: 'b'.repeat(40),
  blocks: [
    { line: 2, eol: '\r\n', before: 'prefix\n', ours: 'current\r\n', theirs: 'incoming\r\n', ancestor: 'ancestor\n' },
    { line: 15, eol: '\n', before: 'context\n', ours: '', theirs: 'end\n', ancestor: null },
  ],
}
const dialog = () => within(screen.getByRole('dialog'))
const button = name => dialog().getByRole('button', { name })
const preview = () => button('预览合并结果')
const input = () => dialog().getByRole('textbox', { name: '编辑此块的合并结果' })

async function mount(overrides = {}, english = false) {
  const user = userEvent.setup()
  const { gitglass } = renderApp({
    getState: async () => repositoryState({ files: [], operation: 'merge' }),
    getConflicts: async () => ({
      ok: true, files: [{ path, code: 'UU', label: '双方都修改' }], unmergedCount: 1,
      operation: 'merge', mergeInProgress: true, availability: { abort: true, mergetool: true },
    }),
    readConflict: vi.fn(async () => view),
    prepareConflict: vi.fn(async () => ({ ok: true, plan: { operationId: 'plan', bytes: 18, text: 'prefix\ncurrent\nmy edit' } })),
    writeConflict: vi.fn(async () => ({ ok: true, path, record: { operationId: 'plan', ok: true } })),
    cancelConflict: vi.fn(async () => true),
    operate: vi.fn(async () => ({ execution: { ok: true, operationId: 'stage' } })),
    ...(english ? { getLanguage: async () => ({
      ok: true, language: { locale: 'en-US' }, effectiveLanguage: 'en-US', systemLanguage: 'en-US',
    }) } : {}),
    ...overrides,
  })
  const trigger = await screen.findByRole('button', { name: english ? /Resolve .*three-pane editor/ : /在三栏编辑器中解决/ })
  await user.click(trigger)
  // The read can start before React has replaced the loading state.
  await waitFor(() => {
    const panel = dialog()
    expect(panel.queryByRole('combobox') ?? panel.queryByRole('alert')).toBeVisible()
  })
  expect(gitglass.readConflict).toHaveBeenCalledWith({ path })
  return { user, gitglass, trigger }
}

it('preserves manual choices between blocks, previews the whole file and stages only on another click', async () => {
  const { gitglass, user } = await mount()
  expect(preview()).toBeDisabled()
  await waitFor(() => expect(dialog().getByRole('combobox')).toHaveFocus())
  await user.click(button('保留两侧'))
  expect(input()).toHaveValue('current\nincoming\n')
  await user.click(button('保留当前'))
  await user.click(button('下一处待处理'))
  expect(input()).toHaveValue('')
  expect(preview()).toBeDisabled()
  fireEvent.change(input(), { target: { value: '<<<<<<< marker' } })
  expect(preview()).toBeDisabled()
  expect(button('第 2 块仍有冲突标记')).toBeVisible()
  fireEvent.change(input(), { target: { value: 'my edit' } })
  await user.click(button('上一冲突块'))
  expect(input()).toHaveValue('current\n')
  await user.click(button('下一冲突块'))
  expect(input()).toHaveValue('my edit')
  expect(dialog().getByText('已处理 2 / 2')).toBeVisible()
  await user.click(preview())
  expect(gitglass.prepareConflict).toHaveBeenCalledWith({
    path, snapshot: 'first', choices: [{ kind: 'ours' }, { kind: 'manual', text: 'my edit' }],
  })
  expect(dialog().getByLabelText('完整合并结果').textContent).toBe('prefix\ncurrent\nmy edit')
  expect(gitglass.writeConflict).not.toHaveBeenCalled()
  await user.keyboard('{Escape}')
  expect(gitglass.cancelConflict).toHaveBeenCalledWith('plan')
  expect(input()).toHaveValue('my edit')
  await user.click(preview())
  await user.click(button('写入工作区'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(gitglass.writeConflict).toHaveBeenCalledExactlyOnceWith('plan')
  expect(gitglass.operate).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '标记 ' + path + ' 已处理' }))
  expect(gitglass.operate).toHaveBeenCalledWith('stage', { path })
})

it('keeps the rejected result available to copy and requires explicit confirmation to discard it', async () => {
  const { user, gitglass } = await mount({ writeConflict: vi.fn(async () => ({ ok: false, reason: '外部已修改' })) })
  await user.click(button('保留传入'))
  await user.click(button('下一冲突块'))
  await user.click(button('留空'))
  expect(preview()).toBeEnabled()
  await user.click(button('撤回选择'))
  expect(preview()).toBeDisabled()
  await user.click(button('留空'))
  await user.click(preview())
  await user.click(button('写入工作区'))
  expect(dialog().getByRole('alert')).toHaveTextContent('外部已修改')
  expect(button('写入工作区')).toBeDisabled()
  await user.click(button('复制结果'))
  expect(await navigator.clipboard.readText()).toContain('my edit')
  await user.click(button('重新读取冲突'))
  await user.click(button('继续编辑'))
  expect(gitglass.readConflict).toHaveBeenCalledTimes(1)
  await user.click(button('重新读取冲突'))
  await user.click(button('放弃并重新读取'))
  await dialog().findByRole('combobox')
  expect(gitglass.readConflict).toHaveBeenCalledTimes(2)
  expect(preview()).toBeDisabled()
  await user.click(button('保留当前'))
  await user.keyboard('{Escape}')
  expect(button('放弃编辑')).toBeVisible()
  await user.click(button('放弃编辑'))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(gitglass.writeConflict).toHaveBeenCalledTimes(1)
})

it('offers a safe way out for unsupported files and does not attempt to write', async () => {
  const { user, gitglass } = await mount({ readConflict: vi.fn(async () => ({ ok: false, reason: '不支持此文件' })) })
  expect(dialog().getByRole('alert')).toHaveTextContent('外部编辑器')
  expect(dialog().queryByRole('textbox')).toBeNull()
  await user.click(button('关闭'))
  expect(gitglass.prepareConflict).not.toHaveBeenCalled()
  expect(gitglass.writeConflict).not.toHaveBeenCalled()
})

it('names the two rebase sides in English', async () => {
  await mount({ readConflict: vi.fn(async () => ({ ...view, operation: 'rebase' })) }, true)
  expect(dialog().getByText('Current · rebased')).toBeVisible()
  expect(dialog().getByText('Incoming · replaying')).toBeVisible()
  expect(button('Preview result')).toBeDisabled()
  expect(screen.getByRole('dialog').textContent).not.toMatch(/[\u3400-\u9fff]/)
})
