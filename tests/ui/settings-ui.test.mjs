// @vitest-environment jsdom
//
// v0.6.12 外观设置底座的真渲染断言：顶栏/命令面板入口、即时预览、失败回滚、
// 恢复默认、Esc/关闭焦点与背景快捷键阻断。主进程 store/nativeTheme 的真实边界
// 在 tests/unit/preferences-store.test.cjs 与 tests/unit/appearance-service.test.cjs。
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderApp } from '../support/render-app.mjs'
import {
  fileFixture,
  repositoryState,
  unifiedDiff,
} from '../support/gitglass-fixtures.mjs'

function workspaceStub(overrides = {}) {
  return {
    getState: async () => repositoryState({ files: [fileFixture({ path: 'src/main.jsx' }), fileFixture({ path: 'docs/design.md' })] }),
    getBranches: async () => ({ branches: [{ name: 'main', current: true }] }),
    getCommits: async () => ({ commits: [] }),
    getDiff: async (file) => ({ ok: true, stdout: unifiedDiff(file?.path || 'src/main.jsx') }),
    getRecentRepositories: async () => [],
    ...overrides,
  }
}

async function renderWorkspace(overrides = {}) {
  const view = renderApp(workspaceStub(overrides))
  const user = userEvent.setup()
  await waitFor(() => {
    expect(screen.getByRole('button', { name: '选择文件 src/main.jsx' })).toBeInTheDocument()
  })
  await waitFor(() => {
    expect(view.container.querySelector('.diff-content')).toBeInTheDocument()
  })
  return { ...view, user }
}

async function openSettings(view) {
  await view.user.click(screen.getByRole('button', { name: '设置' }))
  return screen.findByRole('dialog', { name: '设置' })
}

describe('appearance settings (rendered)', () => {
  it('opens from a normal labelled gear in the top bar and exposes the appearance group', async () => {
    const view = await renderWorkspace()
    const gear = within(view.container.querySelector('header.topbar')).getByRole('button', { name: '设置' })
    expect(gear).toHaveAttribute('title', '设置')
    expect(gear).toHaveAttribute('aria-haspopup', 'dialog')

    await view.user.click(gear)
    const dialog = await screen.findByRole('dialog', { name: '设置' })
    expect(within(dialog).getByRole('radio', { name: '浅色' })).toBeChecked()
    expect(within(dialog).getByRole('radio', { name: '蓝色' })).toBeChecked()
    expect(within(dialog).getByRole('button', { name: '恢复本组默认' })).toBeDisabled()
    // 右上 X + Esc 已是完整关闭路径，底栏不再重复一个「关闭」。
    expect(within(dialog).getByRole('button', { name: '关闭设置' })).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '关闭' })).toBeNull()
    expect(within(dialog).getByText('外观')).toBeInTheDocument()
    expect(dialog.contains(document.activeElement)).toBe(true)
  })

  it('is searchable from the command palette and restores focus after the settings close commits', async () => {
    const view = await renderWorkspace()
    const commandButton = screen.getByRole('button', { name: '命令面板' })
    await view.user.click(commandButton)
    const palette = await screen.findByRole('dialog', { name: '命令面板' })
    await view.user.type(within(palette).getByRole('textbox', { name: '搜索命令' }), '设置')
    await view.user.click(within(palette).getByRole('option', { name: /设置/ }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '命令面板' })).toBeNull()
    })
    const dialog = await screen.findByRole('dialog', { name: '设置' })
    expect(dialog.contains(document.activeElement)).toBe(true)

    await view.user.click(within(dialog).getByRole('button', { name: '关闭设置' }))
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull()
    })
    // This is the same real path as the Electron probe: palette closes first,
    // settings restores focus only after its own close has committed.
    await waitFor(() => {
      expect(commandButton).toHaveFocus()
    })
  })

  it('previews a theme immediately and only settles after the write succeeds', async () => {
    let finishWrite
    const setAppearance = vi.fn(() => new Promise((resolve) => { finishWrite = resolve }))
    const view = await renderWorkspace({
      getAppearance: async () => ({
        ok: true,
        appearance: { theme: 'dark', accent: 'teal' },
        effectiveTheme: 'dark',
        systemTheme: 'light',
      }),
      setAppearance,
    })
    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('dark')
    })
    const dialog = await openSettings(view)
    const light = within(dialog).getByRole('radio', { name: '浅色' })
    const dark = within(dialog).getByRole('radio', { name: '深色' })
    expect(dark).toBeChecked()

    await view.user.click(light)

    // The local preview is immediate, and the control cannot start a second
    // write while the first is unresolved.
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(setAppearance).toHaveBeenCalledWith({ theme: 'light', accent: 'teal' })
    expect(dark).toBeDisabled()

    await act(async () => {
      finishWrite({
        ok: true,
        appearance: { theme: 'light', accent: 'teal' },
        effectiveTheme: 'light',
        systemTheme: 'light',
      })
    })
    await waitFor(() => {
      expect(light).toBeChecked()
      expect(dark).toBeEnabled()
    })
  })

  it('previews an accent change immediately and updates the root token', async () => {
    const view = await renderWorkspace()
    const dialog = await openSettings(view)
    await view.user.click(within(dialog).getByRole('radio', { name: '紫色' }))

    await waitFor(() => {
      expect(document.documentElement.dataset.accent).toBe('violet')
    })
    expect(view.gitglass.setAppearance).toHaveBeenCalledWith({ theme: 'light', accent: 'violet' })
  })

  it('rolls back to the last saved appearance and reports a failed write', async () => {
    const reason = '无法保存外观设置，请检查用户数据目录的写入权限后重试。'
    const view = await renderWorkspace({
      setAppearance: vi.fn(async () => ({ ok: false, reason })),
    })
    const dialog = await openSettings(view)
    const dark = within(dialog).getByRole('radio', { name: '深色' })

    await view.user.click(dark)

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(reason)
    expect(dark).not.toBeChecked()
    expect(within(dialog).getByRole('radio', { name: '浅色' })).toBeChecked()
    expect(document.documentElement.dataset.theme).toBe('light')
  })

  it('restores the whole group to light/blue', async () => {
    const view = await renderWorkspace({
      getAppearance: async () => ({
        ok: true,
        appearance: { theme: 'dark', accent: 'violet' },
        effectiveTheme: 'dark',
        systemTheme: 'light',
      }),
    })
    await waitFor(() => {
      expect(document.documentElement.dataset.accent).toBe('violet')
    })
    const dialog = await openSettings(view)
    const reset = within(dialog).getByRole('button', { name: '恢复本组默认' })
    expect(reset).toBeEnabled()

    await view.user.click(reset)

    await waitFor(() => {
      expect(within(dialog).getByRole('radio', { name: '浅色' })).toBeChecked()
      expect(within(dialog).getByRole('radio', { name: '蓝色' })).toBeChecked()
      expect(reset).toBeDisabled()
    })
    expect(view.gitglass.setAppearance).toHaveBeenLastCalledWith({ theme: 'light', accent: 'blue' })
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(document.documentElement.dataset.accent).toBe('blue')
  })

  it('closes with native cancel, restores focus and keeps every background shortcut blocked while open', async () => {
    const view = await renderWorkspace()
    const gear = screen.getByRole('button', { name: '设置' })
    await view.user.click(gear)
    const dialog = await screen.findByRole('dialog', { name: '设置' })

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'j', ctrlKey: true })
    expect(screen.queryByRole('dialog', { name: '命令面板' })).toBeNull()
    expect(view.container.querySelector('.ledger-list')).toBeNull()

    // Electron may suspend animation frames while the window is occluded.
    const frames = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1)
    try {
      fireEvent(dialog, new Event('cancel', { bubbles: true, cancelable: true }))
      await waitFor(() => {
        expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull()
        expect(document.activeElement).toBe(gear)
      })
    } finally {
      frames.mockRestore()
    }
  })

  it('keeps the repository, selected diff and commit draft across close and reopen', async () => {
    const view = await renderWorkspace()
    await view.user.click(await screen.findByRole('button', { name: '选择文件 docs/design.md' }))
    await waitFor(() => {
      expect(view.container.querySelector('.diff-title')).toHaveTextContent('docs/design.md')
    })
    await view.user.type(screen.getByLabelText('提交说明'), '保留的提交草稿')

    for (let round = 0; round < 2; round += 1) {
      const dialog = await openSettings(view)
      await view.user.click(within(dialog).getByRole('button', { name: '关闭设置' }))
      await waitFor(() => {
        expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull()
      })
    }

    expect(view.container.querySelector('.diff-title')).toHaveTextContent('docs/design.md')
    expect(screen.getByLabelText('提交说明')).toHaveValue('保留的提交草稿')
    expect(view.container.querySelector('.top-state code')).toHaveTextContent('main')
  })

  it('degrades to the default appearance when an older preload has no appearance API', async () => {
    const view = await renderWorkspace({
      getAppearance: undefined,
      onAppearanceChanged: undefined,
      setAppearance: undefined,
    })
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(document.documentElement.dataset.accent).toBe('blue')

    const dialog = await openSettings(view)
    await view.user.click(within(dialog).getByRole('radio', { name: '深色' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('当前环境不支持保存外观设置。')
    expect(within(dialog).getByRole('radio', { name: '浅色' })).toBeChecked()
  })
})
