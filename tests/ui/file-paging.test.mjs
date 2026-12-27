// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { fileFixture, repositoryState } from '../support/gitglass-fixtures.mjs'
import { A, B, mountWorkspace } from '../support/workspace-fixture.mjs'

function files(count, area = 'unstaged') {
  return Array.from({ length: count }, (_, i) => fileFixture({
    area, path: i === 0 ? 'first/lib.js' : i === 200 ? 'last/lib.js' : 'src/item-' + i + '.js',
  }))
}
const status = (list, path = A) => repositoryState({ files: list, path })
const search = () => screen.getByLabelText('按路径筛选未暂存改动')
const enter = (field, value) => fireEvent.change(field, { target: { value } })
const jump = (field, key = 'PageDown') => fireEvent.keyDown(field, { key })
const click = label => fireEvent.click(screen.getByLabelText(label))
const tick = path => click('选择暂存 ' + path)
const openFile = path => click('选择文件 ' + path)

it('previews the literal file command for a name containing brackets', async () => {
  const { container } = mountWorkspace({ getState: async () => status([fileFixture({ path: 'note[1].js' })]) })
  await waitFor(() => expect(container.querySelector('.command-preview')).toHaveTextContent('git --literal-pathspecs add -- note[1].js'))
})

it('bounds both sections, matches whole paths and stages exact checked paths from different pages in Git order', async () => {
  const list = [...files(201), ...files(105, 'staged')]
  const operate = vi.fn(async () => ({ execution: { ok: true }, state: status(list) }))
  const { container } = mountWorkspace({ getState: async () => status(list), operate })
  await screen.findByLabelText('按路径筛选未暂存改动')
  const [pending, staged] = container.querySelectorAll('.file-section')
  expect(pending.querySelectorAll('.file-row')).toHaveLength(100)
  expect(staged.querySelectorAll('.file-row')).toHaveLength(100)
  expect(pending.querySelector('.file-dir')).toHaveTextContent('first/')
  expect(pending).toHaveTextContent('1–100 / 201')
  tick('first/lib.js')
  click('未暂存改动下一页')
  tick('src/item-103.js')
  jump(search())
  expect(pending).toHaveTextContent('201–201 / 201')
  expect(pending.querySelector('.file-dir')).toHaveTextContent('last/')
  enter(search(), 'LAST\\lib')
  expect(pending).toHaveTextContent('1–1 / 1')
  expect(staged).toHaveTextContent('1–100 / 105')
  fireEvent.click(within(pending).getByText('选中本页'))
  enter(search(), 'absent')
  expect(pending).toHaveTextContent('没有匹配的文件。')
  expect(within(pending).getByText('选中本页')).toBeDisabled()
  expect(pending).toHaveTextContent('已选择 3 个')
  click('清除路径筛选')
  expect(search()).toHaveFocus()
  expect(screen.getByLabelText('选择暂存 first/lib.js')).toBeChecked()
  fireEvent.click(within(pending).getByText('暂存所选 3 个'))
  await waitFor(() => expect(operate).toHaveBeenCalledWith('stageSelected', {
    paths: ['first/lib.js', 'src/item-103.js', 'last/lib.js'],
  }))
})

it('keeps the reviewed file on refresh, clamps the last page and forgets expired checks', async () => {
  let list = files(204)
  const refreshes = [list.slice(0, 203), list.slice(0, 130), list.slice(0, 80)]
  const operate = vi.fn(async () => {
    list = refreshes.shift()
    return { execution: { ok: true }, state: status(list) }
  })
  const { container } = mountWorkspace({ getState: async () => status(list), operate })
  await screen.findByLabelText('按路径筛选未暂存改动')
  jump(search())
  tick('src/item-120.js')
  jump(search())
  tick('last/lib.js')
  openFile('last/lib.js')
  click('暂存 src/item-203.js')
  await screen.findByText('201–203 / 203')
  expect(container.querySelector('.file-row.selected')).toHaveTextContent('lib.js')
  expect(screen.getByLabelText('选择暂存 last/lib.js')).toBeChecked()
  await waitFor(() => expect(screen.getByLabelText('暂存 src/item-202.js')).toBeEnabled())
  click('暂存 src/item-202.js')
  await screen.findByText('1–100 / 130')
  expect(screen.getByText('已选择 1 个')).toBeVisible()
  jump(search())
  expect(screen.getByLabelText('选择暂存 src/item-120.js')).toBeChecked()
  await waitFor(() => expect(screen.getByLabelText('暂存 src/item-129.js')).toBeEnabled())
  click('暂存 src/item-129.js')
  await waitFor(() => expect(screen.queryByLabelText('按路径筛选未暂存改动')).toBeNull())
  expect(container.querySelectorAll('.file-row')).toHaveLength(80)
  expect(screen.queryByText('已选择 1 个')).toBeNull()
})

it('restores the reviewed page from a fresh list without filters or batch selections from either workbench', async () => {
  let generation = 1
  const list = files(301)
  const openRepository = vi.fn(async path => ({
    ok: true, path, state: status(path === A ? list.slice(5) : files(150), path),
    workspace: { generation: ++generation, activePath: path, tabs: [{ path: A }, { path: B }] },
  }))
  const { container, gitglass } = mountWorkspace({ getState: async () => status(list), openRepository }, [A, B])
  await screen.findByLabelText('按路径筛选未暂存改动')
  enter(search(), 'last/')
  tick('last/lib.js')
  openFile('last/lib.js')
  click('billing/api')
  await screen.findByText('1–100 / 150')
  expect(search()).toHaveValue('')
  enter(search(), 'src/item-5')
  click('customer/api')
  await screen.findByText('101–200 / 296')
  expect(search()).toHaveValue('')
  expect(screen.getByLabelText('选择暂存 last/lib.js')).not.toBeChecked()
  expect(container.querySelector('.file-row.selected .file-select')).toHaveAttribute('title', 'last/lib.js')
  expect(gitglass.getDiff).toHaveBeenLastCalledWith(expect.objectContaining({ area: 'unstaged', path: 'last/lib.js' }))
})

it('explains the existing Git batch limit without truncating selections or sending a partial operation', async () => {
  const operate = vi.fn()
  mountWorkspace({ getState: async () => status(files(201)), operate })
  await screen.findByLabelText('按路径筛选未暂存改动')
  const page = () => fireEvent.click(screen.getByText('选中本页'))
  page()
  jump(search())
  page()
  expect(screen.getByText('暂存所选 200 个')).toBeEnabled()
  jump(search())
  page()
  expect(screen.getByText('暂存所选 201 个')).toBeDisabled()
  expect(screen.getByText(/单次最多暂存 200/)).toBeVisible()
  jump(search(), 'PageUp')
  tick('src/item-100.js')
  expect(screen.getByText('暂存所选 200 个')).toBeEnabled()
  expect(operate).not.toHaveBeenCalled()
})
