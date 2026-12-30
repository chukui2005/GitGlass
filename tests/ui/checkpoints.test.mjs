// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { mountWorkspace } from '../support/workspace-fixture.mjs'

const point = {
  id: 'point', title: 'search', created: 1721000000000, completed: 0,
  branch: 'main', head: 'a'.repeat(40), previous: 1, limited: 0,
}
const review = {
  ok: true, point, reviewId: 'current', staged: false,
  files: [
    { path: 'src/find.ts', status: 'modified', eligible: true },
    { path: 'tests/find.test.ts', status: 'added', eligible: true },
    { path: 'docs/query.md', status: 'modified', eligible: true },
    { path: 'notes.txt', status: 'modified', eligible: false, previous: true },
  ],
}
function mount(overrides = {}) {
  return mountWorkspace({
    getCheckpoint: vi.fn(async () => ({ ok: true, point })),
    startCheckpoint: vi.fn(async () => ({ ok: true, point })),
    endCheckpoint: vi.fn(async () => ({ ok: true })),
    inspectCheckpoint: vi.fn(async () => review),
    releaseCheckpointReview: vi.fn(async () => {}),
    checkpointDetail: vi.fn(async (_, file) => ({
      ok: true, blocks: [{ index: 0, header: '@@ -1 +1 @@', before: 'then', after: 'now ' + file }],
    })),
    prepareCheckpoint: vi.fn(async (_, paths) => ({
      ok: true, plan: { paths, operationId: 'stage', displayCommand: 'git add -- ' + paths.join(' ') },
    })),
    cancelCheckpoint: vi.fn(async () => {}),
    stageCheckpoint: vi.fn(async () => ({ ok: true, canContinue: true })),
    ...overrides,
  })
}

const button = name => within(screen.getByRole('dialog')).getByRole('button', { name })
const check = name => screen.getByRole('checkbox', { name })
const open = async user => {
  await user.click(await screen.findByRole('button', { name: '任务检查点' }))
  await screen.findByRole('checkbox', { name: '选择这一组 find' })
}

it('creates from the palette, returns focus and ends only after explicit confirmation', async () => {
  const user = userEvent.setup()
  const { gitglass } = mount({ getCheckpoint: vi.fn(async () => ({ ok: true, point: null })) })
  const trigger = await screen.findByRole('button', { name: '命令面板' })
  await user.keyboard('{Control>}k{/Control}')
  await user.type(await screen.findByRole('textbox', { name: '搜索命令' }), 'checkpoint{Enter}')
  const title = await screen.findByLabelText('任务名（可选）')
  expect(title).toHaveFocus()
  await user.type(title, 'search{Enter}')
  expect(await screen.findByText('检查点已创建')).toBeVisible()
  expect(gitglass.startCheckpoint).toHaveBeenCalledWith('search')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
  gitglass.getCheckpoint.mockResolvedValue({ ok: true, point })
  await user.click(screen.getByRole('button', { name: '审阅任务改动' }))
  await user.click(await screen.findByRole('button', { name: '结束检查点' }))
  await user.keyboard('{Escape}')
  expect(gitglass.endCheckpoint).not.toHaveBeenCalled()
  await user.click(button('结束检查点'))
  await user.click(button('确认结束'))
  expect(gitglass.endCheckpoint).toHaveBeenCalledExactlyOnceWith(point.id)
  expect(await screen.findByRole('button', { name: '任务检查点' })).toBeVisible()
})

it('allows mixed selection, protects prior work and transfers focus to the unchanged commit draft', async () => {
  const user = userEvent.setup()
  const { gitglass } = mount()
  const message = await screen.findByRole('textbox', { name: '提交说明' })
  await user.type(message, 'keep this text')
  await open(user)
  expect(check('选择改动 notes.txt')).toBeDisabled()
  await user.click(button(/notes.txt/))
  expect(await screen.findByText(/这个文件在任务前/)).toBeVisible()
  await user.click(check('选择这一组 find'))
  await user.click(check('选择改动 tests/find.test.ts'))
  expect(check('选择这一组 find')).toBePartiallyChecked()
  await user.click(check('选择改动 docs/query.md'))
  await user.click(button('预览暂存'))
  expect(await screen.findByText('git add -- src/find.ts docs/query.md')).toBeVisible()
  await user.keyboard('{Escape}')
  expect(gitglass.stageCheckpoint).not.toHaveBeenCalled()
  await waitFor(() => expect(gitglass.cancelCheckpoint).toHaveBeenCalledWith('stage'))
  await user.click(button('预览暂存'))
  await user.click(await screen.findByRole('button', { name: '确认暂存' }))
  await waitFor(() => expect(gitglass.releaseCheckpointReview).toHaveBeenCalledWith('current'))
  expect(gitglass.stageCheckpoint).toHaveBeenCalledExactlyOnceWith('stage')
  await waitFor(() => expect(message).toHaveFocus())
  expect(message).toHaveValue('keep this text')
  expect(gitglass.operate).not.toHaveBeenCalled()
})

it('rejects stale previews, clears the selection on refresh and ignores late file reads', async () => {
  const user = userEvent.setup()
  const { gitglass } = mount()
  let resolve
  gitglass.checkpointDetail.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  gitglass.prepareCheckpoint.mockResolvedValue({ ok: false, reason: 'changed' })
  await open(user)
  await user.click(button(/docs\/query\.md/))
  await act(async () => resolve({ ok: true, blocks: [{ index: 2, header: 'wrong', before: '', after: 'wrong' }] }))
  expect(screen.queryByText('wrong')).toBeNull()
  await user.click(check('选择改动 docs/query.md'))
  await user.click(button('预览暂存'))
  expect(await screen.findByRole('alert')).toHaveTextContent('文件或选择已变化')
  expect(button('预览暂存')).toBeDisabled()
  await user.click(button('重新读取'))
  expect(await screen.findByText('已选 0 个文件')).toBeVisible()
  expect(gitglass.stageCheckpoint).not.toHaveBeenCalled()
})

it('keeps the review readable if staging contains other files', async () => {
  const user = userEvent.setup()
  mount({ inspectCheckpoint: vi.fn(async () => ({ ...review, staged: true })) })
  await open(user)
  expect(check('选择这一组 find')).toBeDisabled()
  expect(button('预览暂存')).toBeDisabled()
  expect(screen.getByText(/暂存区已有内容/)).toBeVisible()
  await user.click(button(/notes.txt/))
  expect(await screen.findByText('now notes.txt', { exact: false })).toBeVisible()
})
