// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderApp } from '../support/render-app.mjs'
import { repositoryState } from '../support/gitglass-fixtures.mjs'

const base = 'refs/heads/main'
const target = 'refs/heads/topic'
const remote = 'refs/remotes/origin/topic'
const refs = [base, target, remote, 'refs/tags/topic', 'refs/remotes/origin/HEAD'].map((fullName, i) => ({
  fullName, shortName: fullName.split('/').at(-1), head: i === 0,
  kind: ['local', 'local', 'remote', 'tag', 'alias'][i], commit: 'abcde'[i].repeat(40),
}))
const files = [{ status: 'R100', oldPath: 'before.ts', path: 'after.ts' }, { status: 'M', path: 'image.bin' }]
const result = (from = base, to = target) => ({
  ok: true, id: from + ':' + to, files,
  base: { ref: from, commit: refs.find(ref => ref.fullName === from).commit, unique: 2 },
  target: { ref: to, commit: refs.find(ref => ref.fullName === to).commit, unique: 1 },
})
const patch = text => ({ ok: true, diff: '@@ -1 +1 @@\n-before\n+' + text + '\n' })
const panel = () => within(screen.getByRole('dialog'))

async function mount(overrides = {}, english = false) {
  const user = userEvent.setup()
  const { gitglass } = renderApp({
    getState: vi.fn(async () => repositoryState({ files: [] })),
    getRefs: vi.fn(async () => ({ ok: true, refs })),
    compareBranches: vi.fn(async (from, to) => result(from, to)),
    getBranchDiff: vi.fn(async (_, index) => index ? { ok: true, binary: true } : patch('changed line')),
    ...(english ? { getLanguage: async () => ({
      ok: true, language: { locale: 'en-US' }, effectiveLanguage: 'en-US', systemLanguage: 'en-US',
    }) } : {}),
    ...overrides,
  })
  await user.click(await screen.findByRole('button', { name: english ? 'History' : '历史审查' }))
  const opener = await screen.findByRole('button', { name: english ? 'Compare branches' : '比较分支' })
  await waitFor(() => expect(opener).toBeEnabled())
  await user.click(opener)
  await screen.findByRole('dialog', { name: english ? 'Compare branches' : '比较分支' })
  return { user, gitglass, opener }
}

it('reviews the selected tips, switches files with the keyboard and returns focus to History', async () => {
  const { user, gitglass, opener } = await mount()
  await panel().findByText('changed line')
  expect(panel().getByText('独有提交 2')).toBeVisible()
  expect(panel().getByText('before.ts')).toBeVisible()
  expect(panel().getAllByRole('option')).toHaveLength(6)
  const left = panel().getByRole('combobox', { name: '基准分支' })
  expect(left).toHaveValue(base)
  expect(gitglass.compareBranches).toHaveBeenCalledWith(base, target)
  const file = panel().getByRole('button', { name: /after\.ts/ })
  file.focus()
  await user.keyboard('{ArrowDown}')
  expect(await panel().findByText('二进制文件差异')).toBeVisible()
  expect(gitglass.getBranchDiff).toHaveBeenLastCalledWith(result().id, 1)
  const swap = panel().getByRole('button', { name: '交换比较方向' })
  await user.click(swap)
  expect(swap).toHaveFocus()
  expect(left).toHaveValue(target)
  expect(gitglass.compareBranches).toHaveBeenLastCalledWith(target, base)
  await user.selectOptions(left, remote)
  expect(gitglass.compareBranches).toHaveBeenLastCalledWith(remote, base)
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(opener).toHaveFocus()
})

it('ignores late comparisons and late patches when switching the direction or file', async () => {
  let sendView, sendDiff
  const compareBranches = vi.fn(async (a, b) => result(a, b))
    .mockImplementationOnce(() => new Promise(resolve => { sendView = resolve }))
  const getBranchDiff = vi.fn(async () => patch('new selection'))
    .mockImplementationOnce(() => new Promise(resolve => { sendDiff = resolve }))
  const { user } = await mount({ compareBranches, getBranchDiff })
  await panel().findByText('正在比较分支…')
  await user.click(panel().getByRole('button', { name: '交换比较方向' }))
  await waitFor(() => expect(getBranchDiff).toHaveBeenCalledWith(result(target, base).id, 0))
  await act(async () => { sendView({ ok: false, reason: 'obsolete' }) })
  await user.click(panel().getByRole('button', { name: /image\.bin/ }))
  await panel().findByText('new selection')
  await act(async () => { sendDiff(patch('obsolete')) })
  expect(panel().queryByText('obsolete')).toBeNull()
  expect(panel().getByText('new selection')).toBeVisible()
})

it('refreshes moved branches without fetching and differentiates an identical tip in English', async () => {
  const compareBranches = vi.fn().mockResolvedValueOnce({ ok: false, reason: '分支已移动或不可用，请刷新分支后重新比较。' })
    .mockResolvedValue({ ...result(), target: result().base, files: [] })
  const { user, gitglass } = await mount({ compareBranches }, true)
  expect(await panel().findByRole('alert')).toHaveTextContent(/A branch moved/)
  const before = gitglass.getRefs.mock.calls.length
  await user.click(panel().getByRole('button', { name: 'Compare again' }))
  expect(await panel().findByText(/Both branches point to the same commit/)).toBeVisible()
  expect(gitglass.getRefs).toHaveBeenCalledTimes(before + 1)
  expect(gitglass.getBranchDiff).not.toHaveBeenCalled()
})

it('requires a new choice if refresh removes an endpoint and another branch exists', async () => {
  let available = refs
  const { user, gitglass } = await mount({ getRefs: async () => ({ ok: true, refs: available }) })
  await panel().findByText('changed line')
  available = [refs[0], refs[2]]
  await user.click(panel().getByRole('button', { name: '重新比较' }))
  expect(await panel().findByRole('alert')).toHaveTextContent(/重新选择分支/)
  expect(gitglass.compareBranches).not.toHaveBeenCalledWith(base, remote)
  await user.selectOptions(panel().getByRole('combobox', { name: '对比分支' }), remote)
  expect(gitglass.compareBranches).toHaveBeenLastCalledWith(base, remote)
})

it('does not compare a branch to itself or a tag when there is only one candidate', async () => {
  const { gitglass } = await mount({ getRefs: async () => ({ ok: true, refs: [refs[0], ...refs.slice(3)] }) })
  expect(await panel().findByText(/至少需要两个/)).toBeVisible()
  expect(gitglass.compareBranches).not.toHaveBeenCalled()
})
