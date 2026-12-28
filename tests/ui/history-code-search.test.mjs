// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderApp } from '../support/render-app.mjs'
import { commitDetailFixture, commitFixture, repositoryState } from '../support/gitglass-fixtures.mjs'

const hash = 'a'.repeat(40)
const subject = 'Update colors'
const hit = { hash, subject, path: 'colors[1].ts', line: 27, text: 'color: accent', change: '+' }
const empty = { ok: true, hits: [], scanned: 5, truncated: false }
const results = { ...empty, hits: [{ ...hit, text: 'color: primary', change: '-' }, hit] }

async function open(searchHistoryCode, english = false) {
  const user = userEvent.setup()
  const { gitglass } = renderApp({
    searchHistoryCode,
    getState: async () => repositoryState({ files: [] }),
    getCommit: vi.fn(async () => ({ ok: true, commit: commitFixture({ hash, subject, shortHash: hash.slice(0, 7) }) })),
    getCommitDetail: vi.fn(async () => commitDetailFixture({ hash, subject, message: 'A new palette' })),
    ...(english && { getLanguage: async () => ({
      ok: true, language: { locale: 'en-US' }, effectiveLanguage: 'en-US', systemLanguage: 'en-US',
    }) }),
  })
  await user.click(await screen.findByRole('button', { name: english ? 'History' : '历史审查' }))
  const title = english ? 'Search code changes' : '搜索代码变更'
  const trigger = await screen.findByRole('button', { name: title })
  await waitFor(() => expect(trigger).toBeEnabled())
  await user.click(trigger)
  const panel = within(await screen.findByRole('dialog', { name: title }))
  return { user, gitglass, trigger, panel }
}

it('searches independently from commit metadata and opens a grouped hit outside the history list', async () => {
  const { user, gitglass, panel } = await open(vi.fn().mockResolvedValue(results))
  const query = panel.getByRole('textbox', { name: '代码片段' })
  expect(query).toHaveFocus()
  expect(panel.getByRole('button', { name: '搜索增删行' })).toBeDisabled()
  await user.type(query, 'color')
  await user.type(panel.getByRole('textbox', { name: /文件或目录/ }), 'colors[[1].ts{Enter}')
  expect(gitglass.searchHistoryCode).toHaveBeenCalledWith({ query: 'color', path: hit.path })
  expect(await panel.findByText(hit.path)).toBeVisible()
  expect(panel.getByLabelText('新增第 27 行')).toBeVisible()
  expect(panel.getByLabelText('删除第 27 行')).toBeVisible()
  expect(panel.getAllByText('color', { selector: 'mark' })).toHaveLength(2)
  await user.click(panel.getByRole('button', { name: /Update colors/ }))
  await waitFor(() => expect(gitglass.getCommitDetail).toHaveBeenCalledWith(hash))
  expect(gitglass.getCommit).toHaveBeenCalledWith(hash)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  await user.click(screen.getByText('提交详情', { selector: 'summary' }))
  expect(await screen.findByText('A new palette')).toBeVisible()
})

it('keeps a partial scan distinct from an empty one and translates failed reads in English', async () => {
  const search = vi.fn().mockResolvedValueOnce({ ...empty, truncated: true }).mockResolvedValueOnce(empty)
    .mockRejectedValueOnce(new Error('do not echo this error'))
  const { user, panel } = await open(search, true)
  await user.type(panel.getByRole('textbox', { name: 'Code snippet' }), 'color{Enter}')
  expect(await panel.findByText(/Partial results/)).toBeVisible()
  expect(panel.queryByText(/No matching code/)).not.toBeInTheDocument()
  await user.click(panel.getByRole('button', { name: 'Search changes' }))
  expect(await panel.findByText(/No matching code/)).toBeVisible()
  await user.keyboard('{Enter}')
  expect(await panel.findByRole('alert')).toHaveTextContent(/Could not read code changes/)
  expect(panel.queryByText(/do not echo/)).not.toBeInTheDocument()
})

it('lets the user close a pending search and ignores a late response after reopening', async () => {
  let resolve
  const pending = new Promise(done => { resolve = done })
  const { user, panel, trigger } = await open(vi.fn(() => pending))
  await user.type(panel.getByRole('textbox', { name: '代码片段' }), 'color{Enter}')
  expect(await panel.findByText(/正在搜索代码变更/)).toBeVisible()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
  await user.click(trigger)
  await screen.findByRole('dialog', { name: '搜索代码变更' })
  await act(async () => resolve(results))
  expect(screen.queryByText(hit.path)).not.toBeInTheDocument()
})
