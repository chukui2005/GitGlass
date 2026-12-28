// @vitest-environment jsdom
//
// v0.6.12 界面语言：设置组、即时切换、持久化回显、失败回滚、系统回退，以及切换语言
// 时仓库、选中 Diff、提交草稿与原始 Git 内容必须保持原样。配置文件的严格校验在
// tests/unit/preferences-store.test.cjs 与 tests/unit/language-service.test.cjs。
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderApp } from '../support/render-app.mjs'
import {
  REPOSITORY_PATH,
  commitDetailFixture,
  commitFixture,
  fileFixture,
  minutesAgo,
  repositoryState,
} from '../support/gitglass-fixtures.mjs'

function workspaceStub(overrides = {}) {
  return {
    getState: async () => repositoryState({ files: [fileFixture({ path: 'src/main.jsx' })] }),
    getBranches: async () => ({ branches: [{ name: 'main', current: true }] }),
    getCommits: async () => ({ commits: [] }),
    getDiff: async (file) => ({
      ok: true,
      stdout: [
        `diff --git a/${file?.path || 'src/main.jsx'} b/${file?.path || 'src/main.jsx'}`,
        `--- a/${file?.path || 'src/main.jsx'}`,
        `+++ b/${file?.path || 'src/main.jsx'}`,
        '@@ -1,2 +1,2 @@',
        '-const 旧内容 = "保留";',
        '+const 新内容 = "保留";',
        ' const shared = 1',
      ].join('\n'),
    }),
    getRecentRepositories: async () => [],
    ...overrides,
  }
}

async function renderWorkspace(overrides = {}) {
  const view = renderApp(workspaceStub(overrides))
  const user = userEvent.setup()
  await waitFor(() => {
    expect(view.container.querySelector('.app-shell')).toBeInTheDocument()
    expect(view.container.querySelector('.diff-content')).toBeInTheDocument()
  })
  return { ...view, user }
}

async function openSettings(user) {
  await user.click(screen.getByRole('button', { name: '设置' }))
  return screen.findByRole('dialog', { name: '设置' })
}

// 语言组和外观组都有「跟随系统 / Follow system」；查询必须限制在语言 fieldset 内，
// 否则会命中两个同名单选项（外观的主题也有同名选项）。
function languageFieldset(dialog, legend) {
  return within(dialog).getByText(legend).closest('fieldset')
}

describe('interface language (rendered)', () => {
  it('starts in Simplified Chinese and exposes the language group next to appearance', async () => {
    const view = await renderWorkspace()
    expect(document.documentElement.lang).toBe('zh-CN')
    const dialog = await openSettings(view.user)

    const chinese = within(dialog).getByRole('radio', { name: '简体中文' })
    expect(chinese).toBeChecked()
    expect(within(dialog).getByRole('radio', { name: 'English' })).not.toBeChecked()
    expect(within(languageFieldset(dialog, '语言')).getByRole('radio', { name: '跟随系统' })).toBeInTheDocument()
    expect(within(dialog).getByText('语言')).toBeInTheDocument()
    expect(within(dialog).getByText('外观')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '恢复语言默认' })).toBeDisabled()
  })

  it('switches the whole visible shell immediately, persists the group and updates the settings copy', async () => {
    const view = await renderWorkspace()
    const dialog = await openSettings(view.user)

    await view.user.click(within(dialog).getByRole('radio', { name: 'English' }))

    // The English catalog (including the review dialogs) loads before the preference is saved.
    await waitFor(() => {
      expect(view.gitglass.setLanguage).toHaveBeenCalledWith({ locale: 'en-US' })
      expect(document.documentElement.lang).toBe('en-US')
      expect(screen.getByRole('button', { name: 'Workspace' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'History' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Open repository' })).toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Close settings' })).toBeInTheDocument()
      expect(within(dialog).getByText('Language')).toBeInTheDocument()
      expect(within(dialog).getByText('Appearance')).toBeInTheDocument()
      expect(screen.getByText('Unstaged changes')).toBeInTheDocument()
      expect(screen.getByText('Staged changes')).toBeInTheDocument()
      expect(screen.getByText('Create commit')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Command ledger' })).toBeInTheDocument()
    })
    expect(within(dialog).getByRole('radio', { name: 'English' })).toBeChecked()
    expect(within(languageFieldset(dialog, 'Language')).getByRole('radio', { name: 'Follow system' })).toBeInTheDocument()
  })

  it('keeps the repository, selected diff, raw Git content and commit draft across a language switch', async () => {
    const view = await renderWorkspace()
    await view.user.click(await screen.findByRole('button', { name: '选择文件 src/main.jsx' }))
    await waitFor(() => {
      expect(view.container.querySelector('.diff-content')).toHaveTextContent('const 旧内容 = "保留";')
    })
    await view.user.type(screen.getByLabelText('提交说明'), '切换语言也要保留的草稿')
    const dialog = await openSettings(view.user)

    await view.user.click(within(dialog).getByRole('radio', { name: 'English' }))

    await waitFor(() => {
      expect(screen.getByLabelText('Commit message')).toHaveValue('切换语言也要保留的草稿')
    })
    expect(view.container.querySelector('.diff-title-path')).toHaveTextContent('src/main.jsx')
    expect(view.container.querySelector('.diff-content')).toHaveTextContent('const 旧内容 = "保留";')
    expect(view.container.querySelector('.diff-content')).toHaveTextContent('const 新内容 = "保留";')
    expect(view.container.querySelector('.top-state code')).toHaveTextContent('main')
    expect(view.container.querySelector('.brand strong')).toHaveTextContent(REPOSITORY_PATH.split('/').at(-1))
  })

  it('restores the last saved locale and shows one localized error when the write fails', async () => {
    const setLanguage = vi.fn(async () => ({
      ok: false,
      reason: '无法保存语言设置，请检查用户数据目录的写入权限后重试。',
    }))
    const view = await renderWorkspace({ setLanguage })
    const dialog = await openSettings(view.user)

    await view.user.click(within(dialog).getByRole('radio', { name: 'English' }))

    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('无法保存语言设置，请检查用户数据目录的写入权限后重试。')
    expect(within(dialog).getByRole('radio', { name: '简体中文' })).toBeChecked()
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(setLanguage).toHaveBeenCalledWith({ locale: 'en-US' })
  })

  it('follows the system locale: en-US resolves to English, zh-Hans resolves to Chinese', async () => {
    const english = await renderWorkspace({
      getLanguage: async () => ({
        ok: true,
        language: { locale: 'system' },
        effectiveLanguage: 'en-US',
        systemLanguage: 'en-US',
      }),
    })
    await waitFor(() => {
      expect(document.documentElement.lang).toBe('en-US')
      expect(screen.getByRole('button', { name: 'Workspace' })).toBeInTheDocument()
    })
    await english.user.click(screen.getByRole('button', { name: 'Settings' }))
    const dialog = await screen.findByRole('dialog', { name: 'Settings' })
    expect(within(languageFieldset(dialog, 'Language')).getByRole('radio', { name: 'Follow system' })).toBeChecked()
    english.unmount()

    const chinese = await renderWorkspace({
      getLanguage: async () => ({
        ok: true,
        language: { locale: 'system' },
        effectiveLanguage: 'zh-CN',
        systemLanguage: 'zh-CN',
      }),
    })
    await waitFor(() => {
      expect(document.documentElement.lang).toBe('zh-CN')
      expect(screen.getAllByRole('button', { name: '工作区' }).length).toBeGreaterThan(0)
    })
    expect(chinese.gitglass.setLanguage).not.toHaveBeenCalled()
  })

  it('keeps a commit subject and a file path that collide with UI strings verbatim in English', async () => {
    // 回归：副标题曾经把拼好的整串再送进 t()，于是提交标题/路径恰好叫「设置」时
    // 会被当成词条翻成 Settings。这里用真实渲染钉住：只翻译模板，数据原样保留。
    const collidingCommit = commitFixture({
      hash: '4444444444444444444444444444444444444444',
      shortHash: '4444444',
      subject: '设置',
      authoredAt: minutesAgo(5),
    })
    const view = await renderWorkspace({
      getLanguage: async () => ({
        ok: true,
        language: { locale: 'en-US' },
        effectiveLanguage: 'en-US',
        systemLanguage: 'en-US',
      }),
      getCommits: async () => ({ commits: [collidingCommit] }),
      queryHistory: async () => ({ commits: [collidingCommit] }),
      getCommitDetail: async (hash) => commitDetailFixture({
        hash,
        subject: '设置',
        changedFiles: [{ status: 'M', path: '设置' }],
      }),
      getFileHistory: async (filePath) => ({ ok: true, path: filePath, entries: [] }),
    })

    await waitFor(() => {
      expect(document.documentElement.lang).toBe('en-US')
    })
    await view.user.click(screen.getByRole('button', { name: 'History' }))
    const row = await screen.findByRole('button', { name: 'View commit 设置' })
    await view.user.click(row)

    const subtitle = () => view.container.querySelector('.main-toolbar span')
    await waitFor(() => {
      expect(subtitle()).toHaveTextContent('设置')
    })
    expect(subtitle()).not.toHaveTextContent('Settings')

    // 文件历史副标题直接是仓库相对路径：同名的「设置」目录不能被词条化。
    const fileHistoryButton = await screen.findByRole('button', { name: 'View the file history for 设置' })
    await view.user.click(fileHistoryButton)
    await waitFor(() => {
      expect(view.container.querySelector('.main-toolbar h2')).toHaveTextContent('File history')
    })
    expect(subtitle()).toHaveTextContent('设置')
    expect(subtitle()).not.toHaveTextContent('Settings')
  })

  it('translates only the comparison template, never the short SHAs', async () => {
    const older = commitFixture({
      hash: '5555555555555555555555555555555555555555',
      shortHash: '5555555',
      subject: '设置',
      authoredAt: minutesAgo(90),
    })
    const newer = commitFixture({
      hash: '6666666666666666666666666666666666666666',
      shortHash: '6666666',
      subject: '补上账本的耗时列',
      authoredAt: minutesAgo(3),
    })
    const view = await renderWorkspace({
      getLanguage: async () => ({
        ok: true,
        language: { locale: 'en-US' },
        effectiveLanguage: 'en-US',
        systemLanguage: 'en-US',
      }),
      getCommits: async () => ({ commits: [newer, older] }),
      queryHistory: async () => ({ commits: [newer, older] }),
      compareCommits: async () => ({ ok: true, diff: '' }),
    })

    await waitFor(() => {
      expect(document.documentElement.lang).toBe('en-US')
    })
    await view.user.click(screen.getByRole('button', { name: 'History' }))
    await view.user.click(await screen.findByRole('button', { name: `Add commit ${newer.shortHash} to the comparison` }))
    await view.user.click(await screen.findByRole('button', { name: `Add commit ${older.shortHash} to the comparison` }))
    await view.user.click(await screen.findByRole('button', { name: 'Read comparison' }))

    const subtitle = await waitFor(() => {
      const element = view.container.querySelector('.main-toolbar span')
      expect(element).toHaveTextContent(`Base ${older.shortHash} → Compare ${newer.shortHash}`)
      return element
    })
    expect(subtitle).toHaveTextContent(older.shortHash)
    expect(subtitle).toHaveTextContent(newer.shortHash)
  })

  it('degrades to Simplified Chinese when an older preload has no language API', async () => {
    const view = await renderWorkspace({
      getLanguage: undefined,
      onLanguageChanged: undefined,
      setLanguage: undefined,
    })
    expect(document.documentElement.lang).toBe('zh-CN')

    await view.user.click(screen.getByRole('button', { name: '设置' }))
    const dialog = await screen.findByRole('dialog', { name: '设置' })
    await view.user.click(within(dialog).getByRole('radio', { name: 'English' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('当前环境不支持保存语言设置。')
    expect(within(dialog).getByRole('radio', { name: '简体中文' })).toBeChecked()
  })
})
