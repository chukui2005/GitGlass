// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { A, mountWorkspace } from '../support/workspace-fixture.mjs'

const head = '1'.repeat(40)
const oid = '2'.repeat(40)
const ref = 'refs/heads/review'
const session = {
  revision: 'step1', path: 'D:/isolated/tree', checkout: oid,
  range: { current: { oid, subject: 'Candidate' }, history: [], initial: 3, remaining: 3 },
}

function mount(overrides = {}, roots) {
  return mountWorkspace({
    predictionBranches: vi.fn(async () => ({ ok: true, head, branches: [{ ref, oid }] })),
    predictMerge: vi.fn(async () => ({ ok: false, reason: '请刷新分支' })),
    inspectLfs: vi.fn(async () => ({ ok: false, reason: 'Git LFS 不可用' })),
    inspectSubmodules: vi.fn(async () => ({ ok: true, files: [{ path: 'lib', state: 'different', expected: head, actual: oid, dirty: true }] })),
    bisectionStatus: vi.fn(async () => session),
    prepareBisection: vi.fn(async input => ({ ok: true, plan: { ...input, operationId: 'one', path: session.path, confirmation: 'tree' } })),
    executeBisection: vi.fn(async () => ({ ok: true, session: null })),
    ...overrides,
  }, roots)
}

const button = name => within(screen.getByRole('dialog')).getByRole('button', { name })

async function openBisection(user) {
  const trigger = await screen.findByRole('button', { name: '仓库诊断' })
  await waitFor(() => expect(trigger).toBeEnabled())
  await user.click(trigger)
  await user.click(await screen.findByRole('tab', { name: '二分排查' }))
}

it('opens from keyboard, keeps failed predictions distinct, and reads local file types independently', async () => {
  const user = userEvent.setup()
  const { gitglass } = mount()
  const trigger = await screen.findByRole('button', { name: '命令面板' })
  await waitFor(() => expect(screen.getByRole('button', { name: '仓库诊断' })).toBeEnabled())
  await user.keyboard('{Control>}k{/Control}')
  await user.type(await screen.findByRole('textbox', { name: '搜索命令' }), 'bisect{Enter}')
  const dialog = await screen.findByRole('dialog', { name: '仓库诊断' })
  await user.click(await within(dialog).findByRole('button', { name: '预测合并' }))
  expect(await screen.findByText('请刷新分支')).toBeVisible()
  expect(gitglass.predictMerge).toHaveBeenCalledWith({ head, oid, ref })
  expect(screen.queryByText('未检测到冲突')).toBeNull()
  expect(gitglass.inspectLfs).not.toHaveBeenCalled()
  await user.click(screen.getByRole('tab', { name: '合并预测' }))
  await user.keyboard('{ArrowRight}')
  expect(await screen.findByText('Git LFS 不可用')).toBeVisible()
  expect(await screen.findByText('lib')).toBeVisible()
  expect(screen.getByText(/提交不一致/)).toHaveTextContent('有本地改动')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
})

it('shows the conflicting submodule versions alongside the current checkout', async () => {
  const user = userEvent.setup()
  const stages = [{ stage: 2, oid: head }, { stage: 3, oid }]
  const actual = '3'.repeat(40)
  mount({ inspectSubmodules: async () => ({ ok: true, files: [{ path: 'lib', state: 'unmerged', stages, actual }] }) })
  await user.click(await screen.findByRole('button', { name: '仓库诊断' }))
  await user.click(await screen.findByRole('tab', { name: '大文件与子模块' }))
  const row = (await screen.findByText('lib')).closest('li')
  expect(row).toHaveTextContent('索引未合并')
  for (const [label, hash] of [['当前版本', head], ['传入版本', oid], ['检出版本', actual]]) {
    expect(row).toHaveTextContent(label + ' ' + hash.slice(0, 10))
    expect(within(row).getByTitle(hash)).toBeVisible()
  }
})

it('offers the closed test worktree draft for copying before removal', async () => {
  const user = userEvent.setup()
  const { gitglass } = mount({}, [session.path, A])
  fireEvent.change(await screen.findByLabelText('提交说明'), { target: { value: 'candidate findings' } })
  fireEvent.keyDown(window, { key: 'w', ctrlKey: true })
  await user.click(await screen.findByRole('button', { name: '关闭标签' }))
  await waitFor(() => expect(screen.getByLabelText('提交说明')).toHaveValue(''))
  await openBisection(user)
  await user.click(await screen.findByRole('button', { name: '移除目录并结束' }))
  const draft = await screen.findByRole('textbox', { name: /移除后会清除/ })
  expect(draft).toHaveValue('candidate findings')
  expect(draft).toHaveAttribute('readonly')
  await user.keyboard('{Escape}')
  expect(await screen.findByText('Candidate')).toBeVisible()
  expect(gitglass.executeBisection).not.toHaveBeenCalled()
})

it('returns from preview with Escape and requires an exact folder name to remove the test tree', async () => {
  const user = userEvent.setup()
  const { gitglass } = mount()
  await openBisection(user)
  await screen.findByText('Candidate')
  await user.click(button('移除目录并结束'))
  await screen.findByRole('textbox', { name: /请输入目录名/ })
  await user.keyboard('{Escape}')
  expect(await screen.findByText('Candidate')).toBeVisible()
  await waitFor(() => expect(screen.getByRole('heading', { name: '当前待测提交' })).toHaveFocus())
  expect(gitglass.executeBisection).not.toHaveBeenCalled()
  await user.click(button('移除目录并结束'))
  const name = await screen.findByRole('textbox', { name: /请输入目录名/ })
  await user.type(name, 'tre')
  expect(button('确认移除')).toBeDisabled()
  await user.type(name, 'e')
  await user.click(button('确认移除'))
  expect(await screen.findByText('排查已结束。')).toHaveFocus()
  expect(gitglass.executeBisection).toHaveBeenCalledWith({ operationId: 'one', confirmation: 'tree' })
  expect(gitglass.executeBisection).toHaveBeenCalledTimes(1)
})

it('offers known commits and keeps typed endpoints on a failed start', async () => {
  const user = userEvent.setup()
  const { gitglass } = mount({
    bisectionStatus: vi.fn(async () => null),
    prepareBisection: vi.fn(async () => ({ ok: false, reason: '请选择工作树目录' })),
  })
  await openBisection(user)
  const good = await screen.findByLabelText('已知正常')
  await user.type(good, 'abcdef0')
  await user.click(button('预览排查范围'))
  expect(await screen.findByText('请选择工作树目录')).toHaveFocus()
  expect(good).toHaveValue('abcdef0')
  expect(gitglass.prepareBisection).toHaveBeenCalledWith(expect.objectContaining({ kind: 'start', good: 'abcdef0', bad: 'HEAD' }))
})

it('announces a completed search without asking for more verdicts', async () => {
  const user = userEvent.setup()
  const range = { initial: 3, remaining: 1, history: [], firstBad: { oid: head, subject: 'Regression' } }
  mount({ bisectionStatus: vi.fn(async () => ({ ...session, range })) })
  await openBisection(user)
  expect(await screen.findByRole('heading', { name: '首个异常提交' })).toBeVisible()
  expect(screen.getByText('检出版本')).toHaveTextContent('检出版本 ' + oid.slice(0, 12))
  expect(screen.queryByText(/剩余.*个候选/)).toBeNull()
  expect(screen.queryByRole('button', { name: '异常' })).toBeNull()
})
