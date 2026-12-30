// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { mountWorkspace, A } from '../support/workspace-fixture.mjs'
import { fileFixture, repositoryState } from '../support/gitglass-fixtures.mjs'

const button = name => screen.getByRole('button', { name })
const field = name => screen.findByRole('textbox', { name })

function mount(files) {
  return mountWorkspace({ getState: vi.fn(async () => repositoryState({ path: A, files })) })
}

it('finds the last changed path beyond two paging boundaries and preserves existing selection and message', async () => {
  const user = userEvent.setup()
  const files = Array.from({ length: 230 }, (_, i) => fileFixture({ path: 'project/' + i + '/work.md' }))
  const { gitglass } = mount(files)
  const draft = await field('提交说明')
  await user.type(draft, 'preserve')
  const check = await screen.findByRole('checkbox', { name: '选择暂存 project/0/work.md' })
  await user.click(check)
  await user.click(button('查找改动文件'))
  const input = await field('搜索改动路径')
  expect(input).toHaveFocus()
  const options = () => within(screen.getByRole('dialog')).getAllByRole('option')
  expect(options().length).toBe(60)
  await user.keyboard('{PageDown}')
  expect(options()[0]).toHaveTextContent('project/60/work.md')
  expect(options()[0]).toHaveAttribute('aria-posinset', '61')
  expect(options()[0]).toHaveAttribute('aria-setsize', '230')
  // Tab moves through the real page controls without a stop per file.
  await user.tab()
  expect(button('上一页')).toHaveFocus()
  await user.tab()
  expect(button('下一页')).toHaveFocus()
  await user.tab()
  expect(button('关闭文件查找')).toHaveFocus()
  await user.tab()
  expect(input).toHaveFocus()
  await user.type(input, 'work 229')
  expect(options()).toHaveLength(1)
  expect(input).toHaveAttribute('aria-activedescendant', options()[0].id)
  await user.keyboard('{Enter}')
  await waitFor(() => expect(button('选择文件 project/229/work.md')).toHaveFocus())
  expect(gitglass.getDiff).toHaveBeenLastCalledWith(files.at(-1))
  expect(draft).toHaveValue('preserve')
  expect(button(/暂存所选/)).toBeEnabled()
  expect(gitglass.operate).not.toHaveBeenCalled()
}, 30000)

it('selects the staged copy from history and ignores composition keys while searching', async () => {
  const user = userEvent.setup()
  const unstaged = fileFixture({ path: 'src/view.ts' })
  const staged = { ...unstaged, area: 'staged' }
  const { gitglass } = mount([unstaged, staged])
  await user.click(await screen.findByRole('button', { name: '历史审查' }))
  await user.keyboard('{Control>}p{/Control}')
  const input = await field('搜索改动路径')
  await user.type(input, 'view')
  const palette = within(screen.getByRole('dialog'))
  expect(palette.getAllByRole('option')).toHaveLength(2)
  for (const key of ['ArrowDown', 'Enter', 'Escape']) fireEvent.keyDown(input, { key, isComposing: true })
  expect(input).toHaveFocus()
  expect(palette.getByRole('option', { selected: true })).toHaveTextContent('未暂存')
  await user.keyboard('{ArrowDown}{Enter}')
  await waitFor(() => expect(gitglass.getDiff).toHaveBeenLastCalledWith(staged))
  expect(button('工作区')).toHaveAttribute('aria-pressed', 'true')
  expect(gitglass.operate).not.toHaveBeenCalled()
})

it('opens from multi-word command search and closes an empty search without leaking the query', async () => {
  const user = userEvent.setup()
  const { gitglass } = mountWorkspace()
  const trigger = await screen.findByRole('button', { name: '命令面板' })
  await user.click(trigger)
  const query = await field('搜索命令')
  await user.type(query, 'path change{Enter}')
  const input = await field('搜索改动路径')
  await user.type(input, 'unmatched{Enter}')
  expect(screen.getByText(/没有匹配的改动/)).toBeVisible()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
  await user.keyboard('{Control>}p{/Control}')
  expect(await field('搜索改动路径')).toHaveValue('')
  expect(gitglass.operate).not.toHaveBeenCalled()
})

it('returns keyboard focus to the branch menu when opening the finder closed it', async () => {
  const user = userEvent.setup()
  mountWorkspace()
  const menu = await screen.findByLabelText('管理分支与远程仓库')
  await user.click(menu)
  const action = menu.closest('details').querySelector('button:enabled')
  action.focus()
  expect(action).toHaveFocus()
  await user.keyboard('{Control>}p{/Control}')
  await field('搜索改动路径')
  expect(menu.closest('details').open).toBe(false)
  await user.keyboard('{Escape}')
  await waitFor(() => expect(menu).toHaveFocus())
})

it('moves focus to the requested conflict after leaving history', async () => {
  const user = userEvent.setup()
  const files = ['first.txt', 'target.txt'].map(path => fileFixture({ path, status: 'conflicted' }))
  const { gitglass } = mountWorkspace({
    getState: async () => repositoryState({ path: A, files }),
    getConflicts: async () => ({
      ok: true, operation: 'merge', mergeInProgress: true, unmergedCount: files.length,
      files: files.map(({ path }) => ({ path, code: 'UU', label: '双方都修改' })),
      availability: { continue: false, abort: true, mergetool: false },
    }),
  })
  await screen.findByRole('button', { name: '选择冲突文件 first.txt' })
  await user.click(button('历史审查'))
  await user.keyboard('{Control>}p{/Control}')
  await user.type(await field('搜索改动路径'), 'target{Enter}')
  await waitFor(() => expect(button('选择冲突文件 target.txt')).toHaveFocus())
  expect(gitglass.operate).not.toHaveBeenCalled()
})
