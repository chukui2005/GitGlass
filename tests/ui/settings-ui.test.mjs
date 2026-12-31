// @vitest-environment jsdom
//
// v0.6.12 外观设置底座的真渲染断言：顶栏/命令面板入口、即时预览、失败回滚、
// 恢复默认、Esc/关闭焦点与背景快捷键阻断。主进程 store/nativeTheme 的真实边界
// 在 tests/unit/preferences-store.test.cjs 与 tests/unit/appearance-service.test.cjs。
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { importEnglishMessages } from '../support/language-fixture.mjs'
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
  // 语言可能是 zh-CN 或 en-US（某些用例预置了 en-US），所以按路径而不是按标签等待。
  await waitFor(() => {
    expect(view.container.querySelector('.status-panel .file-select[title="src/main.jsx"]')).toBeInTheDocument()
  })
  await waitFor(() => {
    expect(view.container.querySelector('.diff-content')).toBeInTheDocument()
  })
  return { ...view, user }
}

async function openSettings(view) {
  // 界面语言可能已是 en-US（某些用例预置了英文），按两种标签之一打开。
  const gear = screen.queryByRole('button', { name: '设置' }) || screen.getByRole('button', { name: 'Settings' })
  await view.user.click(gear)
  return screen.findByRole('dialog', { name: /设置|Settings/ })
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
    expect(within(dialog).getByRole('button', { name: '恢复主题默认' })).toBeDisabled()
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
    const reset = within(dialog).getByRole('button', { name: '恢复主题默认' })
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

// 复现：preferences.json 保存深色/青色，启动时被独占锁挡住读取，外观界面显示浅色/蓝色。
// 解锁后只改强调色，修复前会存成浅色/紫色（默认快照覆盖真实主题）。
describe('appearance after a temporarily unreadable preferences file', () => {
  // 推送监听器由 workspaceOverrides 装到假桥上；每个用例渲染前会重置。
  let pushListener = null
  beforeEach(() => { pushListener = null })

  const savedAppearance = { theme: 'dark', accent: 'teal' }
  const savedDiffReading = { fontSize: 14, wrap: true, tabSize: 4 }

  /**
   * 假桥：读取在解锁前失败、解锁后返回真实值；写入模拟主进程的合并语义
   * （只替换 appearance 组，其余组来自磁盘）。
   *
   * `pushAppearance` 模拟主进程的 `appearance:changed` 广播（nativeTheme 变化时
   * 会推一次）。`saved` 可以换成 `system/teal` 来复现「跟随系统」的恢复顺序。
   */
  function lockedBridge({ saved = savedAppearance } = {}) {
    const state = { readable: false, saved: { ...saved } }
    const onDisk = {
      appearance: { ...state.saved },
      language: { locale: 'en-US' },
      editor: { kind: 'idea', path: '' },
      diffReading: { ...savedDiffReading },
      future: { experimental: true, note: '扩展组' },
    }
    const snapshotOf = (appearance, systemTheme) => ({
      appearance: { ...appearance },
      effectiveTheme: appearance.theme === 'system' ? systemTheme : appearance.theme,
      systemTheme,
    })
    const getAppearance = vi.fn(async () => (
      state.readable
        ? { ok: true, ...snapshotOf(onDisk.appearance, 'light') }
        : {
          ok: false,
          reason: '偏好配置暂时无法读取，外观设置将使用默认外观。',
          ...snapshotOf({ theme: 'light', accent: 'blue' }, 'light'),
        }
    ))
    const setAppearance = vi.fn(async (next) => {
      if (!state.readable) {
        return { ok: false, reason: '偏好配置暂时无法读取，外观设置未保存。请稍后重试。' }
      }
      onDisk.appearance = { ...next }
      return { ok: true, ...snapshotOf(onDisk.appearance, 'light') }
    })
    const getDiffReading = vi.fn(async () => (
      state.readable
        ? { ok: true, diffReading: { ...onDisk.diffReading } }
        : { ok: false, reason: '偏好配置暂时无法读取，Diff 阅读设置将使用默认值。', diffReading: { fontSize: 12, wrap: false, tabSize: 8 } }
    ))
    const setDiffReading = vi.fn(async (next) => {
      if (!state.readable) {
        return { ok: false, reason: '偏好配置暂时无法读取，Diff 阅读设置未保存。请稍后重试。' }
      }
      onDisk.diffReading = { ...next }
      return { ok: true, diffReading: { ...onDisk.diffReading } }
    })
    const getLanguage = vi.fn(async () => (
      state.readable
        ? { ok: true, language: { ...onDisk.language }, effectiveLanguage: onDisk.language.locale, systemLanguage: 'zh-CN' }
        : {
          ok: false,
          reason: '偏好配置暂时无法读取，界面语言将使用默认值。',
          language: { locale: 'zh-CN' },
          effectiveLanguage: 'zh-CN',
          systemLanguage: 'zh-CN',
        }
    ))
    const setLanguage = vi.fn(async (next) => {
      if (!state.readable) {
        return { ok: false, reason: '偏好配置暂时无法读取，语言设置未保存。请稍后重试。' }
      }
      onDisk.language = { ...next }
      return { ok: true, language: { ...onDisk.language }, effectiveLanguage: next.locale, systemLanguage: 'zh-CN' }
    })
    const editorAvailability = {
      system: { available: true, path: 'shell.openPath', reason: '', lineJump: false, label: '系统默认程序' },
      vscode: { available: true, path: 'C:/VSCode/Code.exe', reason: '', lineJump: true, label: 'VS Code' },
      idea: { available: true, path: 'C:/IDEA/bin/idea64.exe', reason: '', lineJump: true, label: 'IntelliJ IDEA' },
      custom: { available: false, path: '', reason: '尚未选择程序。', lineJump: false, label: '手选程序' },
    }
    const getEditor = vi.fn(async () => (
      state.readable
        ? { ok: true, editor: { ...onDisk.editor }, availability: editorAvailability }
        : {
          ok: false,
          reason: '偏好配置暂时无法读取，编辑器设置将使用系统默认程序。',
          editor: { kind: 'system', path: '' },
          availability: editorAvailability,
        }
    ))
    const setEditor = vi.fn(async (next) => {
      if (!state.readable) {
        return { ok: false, reason: '偏好配置暂时无法读取，编辑器设置未保存。请稍后重试。' }
      }
      onDisk.editor = { ...next }
      return { ok: true, editor: { ...onDisk.editor }, availability: editorAvailability }
    })
    return {
      state,
      onDisk,
      snapshotOf,
      // 模拟主进程的 appearance:changed 广播：`system` 模式在 nativeTheme 变化时会推一次。
      pushAppearance(systemTheme = 'dark') {
        const snapshot = snapshotOf(onDisk.appearance, systemTheme)
        pushListener?.(snapshot)
        return snapshot
      },
      getAppearance,
      setAppearance,
      getDiffReading,
      setDiffReading,
      getLanguage,
      setLanguage,
      getEditor,
      setEditor,
    }
  }

  function workspaceOverrides(bridge) {
    return {
      getAppearance: bridge.getAppearance,
      setAppearance: bridge.setAppearance,
      onAppearanceChanged: (listener) => {
        pushListener = listener
        return () => { pushListener = null }
      },
      getDiffReading: bridge.getDiffReading,
      setDiffReading: bridge.setDiffReading,
      getLanguage: bridge.getLanguage,
      setLanguage: bridge.setLanguage,
      getEditor: bridge.getEditor,
      setEditor: bridge.setEditor,
    }
  }

  it('unlocks straight into the real theme before the accent change is saved', async () => {
    const bridge = lockedBridge()
    const view = await renderWorkspace(workspaceOverrides(bridge))
    // 锁定期间：外观按默认值显示，控件锁定，不会发出写入。
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(document.documentElement.dataset.accent).toBe('blue')
    const dialog = await openSettings(view)
    expect(within(dialog).getByRole('radio', { name: '浅色' })).toBeDisabled()
    expect(within(dialog).getByRole('radio', { name: '蓝色' })).toBeDisabled()
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('偏好配置暂时无法读取')
    expect(bridge.setAppearance).not.toHaveBeenCalled()

    // 解锁后直接点「重新读取偏好」，再改强调色为紫色。
    bridge.state.readable = true
    await view.user.click(within(dialog).getByRole('button', { name: '重新读取外观设置' }))
    await waitFor(() => {
      expect(within(dialog).getByRole('radio', { name: '深色' })).toBeChecked()
      expect(within(dialog).getByRole('radio', { name: '青色' })).toBeChecked()
      expect(within(dialog).getByRole('radio', { name: '紫色' })).toBeEnabled()
    })
    await view.user.click(within(dialog).getByRole('radio', { name: '紫色' }))

    await waitFor(() => expect(bridge.setAppearance).toHaveBeenCalledTimes(1))
    expect(bridge.setAppearance).toHaveBeenCalledWith({ theme: 'dark', accent: 'violet' })
    // 磁盘：深色/紫色，其余组与扩展组原样保留。
    expect(bridge.onDisk).toEqual({
      appearance: { theme: 'dark', accent: 'violet' },
      language: { locale: 'en-US' },
      editor: { kind: 'idea', path: '' },
      diffReading: savedDiffReading,
      future: { experimental: true, note: '扩展组' },
    })
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.dataset.accent).toBe('violet')
  })

  it('re-reads through the diff group first, then saves only the accent', async () => {
    const bridge = lockedBridge()
    const view = await renderWorkspace(workspaceOverrides(bridge))
    const dialog = await openSettings(view)
    const diffGroup = within(dialog).getByRole('group', { name: 'Diff 阅读' })
    expect(within(diffGroup).getByLabelText('字号')).toBeDisabled()

    // 先从 Diff 组点「重新读取偏好」：Diff 拿回真实值。
    bridge.state.readable = true
    await view.user.click(within(diffGroup).getByRole('button', { name: '重新读取偏好' }))
    await waitFor(() => {
      expect(within(diffGroup).getByLabelText('字号')).toHaveValue('14')
      expect(within(diffGroup).getByRole('radio', { name: '自动换行' })).toBeChecked()
    })

    // 外观组仍然持有启动时的默认快照：控件保持锁定，改强调色不会发出任何写入。
    expect(within(dialog).getByRole('radio', { name: '紫色' })).toBeDisabled()
    await view.user.click(within(dialog).getByRole('radio', { name: '紫色' }))
    expect(bridge.onDisk.appearance).toEqual({ theme: 'dark', accent: 'teal' })
    expect(bridge.setAppearance).not.toHaveBeenCalled()
    // 锁定提示仍在：Diff 组重读不会顺带刷新外观组。
    expect(within(dialog).getByRole('alert')).toHaveTextContent('偏好配置暂时无法读取')

    // 打开外观组自己的「重新读取偏好」后，才允许基于真实主题修改。
    await view.user.click(within(dialog).getByRole('button', { name: '重新读取外观设置' }))
    await waitFor(() => {
      expect(within(dialog).getByRole('radio', { name: '深色' })).toBeChecked()
      expect(within(dialog).getByRole('radio', { name: '紫色' })).toBeEnabled()
    })
    await view.user.click(within(dialog).getByRole('radio', { name: '紫色' }))
    await waitFor(() => expect(bridge.setAppearance).toHaveBeenCalledTimes(1))
    expect(bridge.setAppearance).toHaveBeenCalledWith({ theme: 'dark', accent: 'violet' })
    expect(bridge.onDisk).toEqual({
      appearance: { theme: 'dark', accent: 'violet' },
      language: { locale: 'en-US' },
      editor: { kind: 'idea', path: '' },
      diffReading: savedDiffReading,
      future: { experimental: true, note: '扩展组' },
    })
  })

  it('recovers the language group in the same process after the lock is released', async () => {
    const bridge = lockedBridge()
    const view = await renderWorkspace(workspaceOverrides(bridge))
    // 锁定期间：界面按简体中文显示，语言单选与恢复按钮都禁用。
    expect(document.documentElement.lang).toBe('zh-CN')
    const dialog = await openSettings(view)
    const languageFieldset = within(dialog).getByText('语言').closest('fieldset')
    expect(within(languageFieldset).getByRole('radio', { name: '简体中文' })).toBeDisabled()
    expect(within(languageFieldset).getByRole('radio', { name: 'English' })).toBeDisabled()
    expect(within(languageFieldset).getByRole('button', { name: '恢复语言默认' })).toBeDisabled()
    expect(within(languageFieldset).getByText(/偏好配置暂时无法读取/)).toBeInTheDocument()
    expect(bridge.setLanguage).not.toHaveBeenCalled()

    // 解锁后在同一个进程里重读：拿回真实语言（en-US），再切回简体中文。
    bridge.state.readable = true
    await view.user.click(within(languageFieldset).getByRole('button', { name: '重新读取语言设置' }))
    await importEnglishMessages()
    await waitFor(() => {
      expect(document.documentElement.lang).toBe('en-US')
      expect(within(languageFieldset).getByRole('radio', { name: 'English' })).toBeChecked()
      expect(within(languageFieldset).getByRole('radio', { name: '简体中文' })).toBeEnabled()
    })
    await view.user.click(within(languageFieldset).getByRole('radio', { name: '简体中文' }))
    await waitFor(() => expect(bridge.setLanguage).toHaveBeenCalledWith({ locale: 'zh-CN' }))
    // 只替换语言组：其余组与扩展组原样保留。
    expect(bridge.onDisk).toEqual({
      appearance: savedAppearance,
      language: { locale: 'zh-CN' },
      editor: { kind: 'idea', path: '' },
      diffReading: savedDiffReading,
      future: { experimental: true, note: '扩展组' },
    })
  })

  it('recovers the editor group in the same process after the lock is released', async () => {
    const bridge = lockedBridge()
    const view = await renderWorkspace(workspaceOverrides(bridge))
    const dialog = await openSettings(view)
    const editorFieldset = within(dialog).getByText('编辑器').closest('fieldset')
    // 锁定期间：按系统默认程序显示，四个选项与恢复按钮都禁用。
    expect(within(editorFieldset).getByRole('radio', { name: '系统默认' })).toBeDisabled()
    expect(within(editorFieldset).getByRole('radio', { name: 'VS Code' })).toBeDisabled()
    expect(within(editorFieldset).getByRole('button', { name: '恢复编辑器默认' })).toBeDisabled()
    expect(within(editorFieldset).getByText(/偏好配置暂时无法读取/)).toBeInTheDocument()
    expect(bridge.setEditor).not.toHaveBeenCalled()

    // 解锁后重读：拿回真实编辑器（IntelliJ IDEA），再切到 VS Code。
    bridge.state.readable = true
    await view.user.click(within(editorFieldset).getByRole('button', { name: '重新读取编辑器设置' }))
    await waitFor(() => {
      expect(within(editorFieldset).getByRole('radio', { name: 'IntelliJ IDEA' })).toBeChecked()
      expect(within(editorFieldset).getByRole('radio', { name: 'VS Code' })).toBeEnabled()
    })
    await view.user.click(within(editorFieldset).getByRole('radio', { name: 'VS Code' }))
    await waitFor(() => expect(bridge.setEditor).toHaveBeenCalledWith({ kind: 'vscode', path: '' }))
    expect(bridge.onDisk).toEqual({
      appearance: savedAppearance,
      language: { locale: 'en-US' },
      editor: { kind: 'vscode', path: '' },
      diffReading: savedDiffReading,
      future: { experimental: true, note: '扩展组' },
    })
  })

  it('keeps the retry entry when a system-theme push arrives before the appearance group is re-read', async () => {
    // 复现顺序：保存 system/teal，锁住启动；解锁后只重读 Diff；再触发 nativeTheme 推送。
    // 修复前这次推送会把外观控件解锁、重读入口消失，而主进程仍拒绝保存强调色。
    const bridge = lockedBridge({ saved: { theme: 'system', accent: 'teal' } })
    const view = await renderWorkspace(workspaceOverrides(bridge))
    const dialog = await openSettings(view)
    const diffGroup = within(dialog).getByRole('group', { name: 'Diff 阅读' })
    const appearanceFieldset = within(dialog).getByText('外观').closest('fieldset')
    expect(within(appearanceFieldset).getByRole('radio', { name: '跟随系统' })).toBeDisabled()

    // 只重读 Diff：外观组仍是启动时的默认快照。
    bridge.state.readable = true
    await view.user.click(within(diffGroup).getByRole('button', { name: '重新读取偏好' }))
    await waitFor(() => expect(within(diffGroup).getByLabelText('字号')).toHaveValue('14'))

    // 主进程推一次 system 主题（nativeTheme 变化）。外观组未重读，推送必须被挡住。
    bridge.pushAppearance('dark')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(within(appearanceFieldset).getByRole('radio', { name: '跟随系统' })).toBeDisabled()
    expect(within(appearanceFieldset).getByRole('radio', { name: '青色' })).toBeDisabled()
    expect(within(appearanceFieldset).getByRole('button', { name: '重新读取外观设置' })).toBeInTheDocument()
    expect(bridge.setAppearance).not.toHaveBeenCalled()

    // 点外观重读：拿回真实的 system/teal，再只改强调色为紫色。
    await view.user.click(within(dialog).getByRole('button', { name: '重新读取外观设置' }))
    await waitFor(() => {
      expect(within(appearanceFieldset).getByRole('radio', { name: '跟随系统' })).toBeChecked()
      expect(within(appearanceFieldset).getByRole('radio', { name: '青色' })).toBeChecked()
      expect(within(appearanceFieldset).getByRole('radio', { name: '紫色' })).toBeEnabled()
    })
    await view.user.click(within(appearanceFieldset).getByRole('radio', { name: '紫色' }))
    await waitFor(() => expect(bridge.setAppearance).toHaveBeenCalledTimes(1))
    expect(bridge.setAppearance).toHaveBeenCalledWith({ theme: 'system', accent: 'violet' })
    // 只替换外观组：其余组与扩展组原样保留。
    expect(bridge.onDisk).toEqual({
      appearance: { theme: 'system', accent: 'violet' },
      language: { locale: 'en-US' },
      editor: { kind: 'idea', path: '' },
      diffReading: savedDiffReading,
      future: { experimental: true, note: '扩展组' },
    })
  })

  it('follows the system theme once the appearance group is ready', async () => {
    // 正常就绪后，system 推送必须照常生效（不能因为上面的保护而失效）。
    const bridge = lockedBridge({ saved: { theme: 'system', accent: 'teal' } })
    bridge.state.readable = true
    const view = await renderWorkspace(workspaceOverrides(bridge))
    const dialog = await openSettings(view)
    const appearanceFieldset = within(dialog).getByText(/外观|Appearance/).closest('fieldset')
    await waitFor(() => {
      expect(within(appearanceFieldset).getByRole('radio', { name: /跟随系统|Follow system/ })).toBeChecked()
      expect(within(appearanceFieldset).getByRole('radio', { name: /青色|Teal/ })).toBeChecked()
    })

    bridge.pushAppearance('dark')
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('dark'))
    bridge.pushAppearance('light')
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('light'))
    // 推送只改显示，不写入磁盘。
    expect(bridge.setAppearance).not.toHaveBeenCalled()
    expect(bridge.onDisk.appearance).toEqual({ theme: 'system', accent: 'teal' })
  })
})
