// @vitest-environment jsdom
//
// 命令面板键盘导航（P0）：方向键跳过不可用命令并在可用项之间首尾循环，
// 当前可执行项始终高亮、滚入视口，Enter 只执行高亮的可用命令。
// 全部不可用或没有匹配项时，Enter 保持安全空操作。
import { createElement } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CommandPalette } from '../../src/workbench-ui.jsx'
import { renderApp } from '../support/render-app.mjs'

const UNAVAILABLE = new Set([2, 4, 6, 8, 9, 10, 11])
const COMMANDS = Array.from({ length: 12 }, (_, index) => ({
  id: `command-${index}`,
  label: `操作 ${index + 1}`,
  available: !UNAVAILABLE.has(index),
  reason: UNAVAILABLE.has(index) ? '当前不可用。' : '',
  shortcut: `Ctrl+${index + 1}`,
  run: () => {},
}))

function selectedOption(options) {
  return options.find((option) => option.getAttribute('aria-selected') === 'true')
}

describe('CommandPalette keyboard navigation (rendered)', () => {
  const originalScrollIntoView = Element.prototype.scrollIntoView

  afterEach(() => {
    Element.prototype.scrollIntoView = originalScrollIntoView
  })

  it('skips unavailable commands, wraps between available commands and scrolls the active one into view', () => {
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView
    const onExecute = vi.fn()
    render(createElement(CommandPalette, {
      commands: COMMANDS,
      platform: 'win32',
      onClose: () => {},
      onExecute,
    }))
    const dialog = screen.getByRole('dialog', { name: '命令面板' })
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(12)

    // 初始选中第一个可用项，而不是索引 0 的硬编码假设。
    expect(options[0]).toHaveAttribute('aria-selected', 'true')
    expect(options[0]).toHaveClass('active')
    for (const index of UNAVAILABLE) {
      expect(options[index]).toBeDisabled()
      expect(options[index]).toHaveTextContent('当前不可用。')
      expect(options[index]).toHaveAttribute('aria-selected', 'false')
      expect(options[index]).not.toHaveClass('active')
    }

    const order = [1, 3, 5, 7, 0]
    for (const index of order) {
      fireEvent.keyDown(dialog, { key: 'ArrowDown' })
      expect(options[index]).toHaveAttribute('aria-selected', 'true')
      expect(options[index]).toHaveClass('active')
      expect(scrollIntoView.mock.instances.at(-1)).toBe(options[index])
      expect(scrollIntoView.mock.calls.at(-1)[0]).toMatchObject({ block: 'nearest' })
    }

    // 上移从首项循环到最后一个可用项（跳过末尾的不可用项）。
    fireEvent.keyDown(dialog, { key: 'ArrowUp' })
    expect(options[7]).toHaveAttribute('aria-selected', 'true')
    expect(options[7]).toHaveClass('active')
    expect(scrollIntoView.mock.instances.at(-1)).toBe(options[7])

    fireEvent.keyDown(dialog, { key: 'Enter' })
    expect(onExecute).toHaveBeenCalledTimes(1)
    expect(onExecute.mock.calls[0][0].id).toBe('command-7')
  })

  it('leaves Enter as a safe no-op when every command is unavailable', () => {
    const onExecute = vi.fn()
    const unavailable = COMMANDS.map((command) => ({ ...command, available: false, reason: '不可用。' }))
    render(createElement(CommandPalette, {
      commands: unavailable,
      platform: 'win32',
      onClose: () => {},
      onExecute,
    }))
    const dialog = screen.getByRole('dialog', { name: '命令面板' })
    const options = screen.getAllByRole('option')
    expect(selectedOption(options)).toBeUndefined()
    expect(options.every((option) => !option.classList.contains('active'))).toBe(true)

    fireEvent.keyDown(dialog, { key: 'ArrowDown' })
    fireEvent.keyDown(dialog, { key: 'ArrowUp' })
    fireEvent.keyDown(dialog, { key: 'Enter' })
    expect(selectedOption(options)).toBeUndefined()
    expect(onExecute).not.toHaveBeenCalled()
  })
})

describe('CommandPalette keyboard navigation in the real workbench (rendered)', () => {
  async function openWithShortcut() {
    const user = userEvent.setup()
    renderApp()
    const trigger = await screen.findByRole('button', { name: '命令面板' })
    await waitFor(() => expect(trigger).toBeEnabled())
    await user.keyboard('{Control>}k{/Control}')
    const palette = await screen.findByRole('dialog', { name: '命令面板' })
    return { user, palette }
  }

  const activeOption = (palette) => {
    const options = within(palette).getAllByRole('option')
    return { options, active: selectedOption(options) }
  }

  it('finds Stash by the workspace label', async () => {
    const { user, palette } = await openWithShortcut()
    await user.type(within(palette).getByRole('textbox', { name: '搜索命令' }), '搁置改动')
    expect(within(palette).getByRole('option', { name: /保存 Stash/ })).toBeDisabled()
  })

  it('opens with Ctrl+K, skips unavailable commands and wraps while keeping the active command highlighted', async () => {
    const { user, palette } = await openWithShortcut()
    const { options } = activeOption(palette)
    expect(options).toHaveLength(12)

    const historySearch = within(palette).getByRole('option', { name: /聚焦历史搜索/ })
    expect(historySearch).toBeDisabled()
    expect(historySearch).toHaveTextContent('仅在历史审查中可用。')
    const stash = within(palette).getByRole('option', { name: /保存 Stash…/ })
    expect(stash).toBeDisabled()
    expect(stash).toHaveTextContent('请先打开仓库。')

    const expectActive = (name) => {
      const { options: current, active } = activeOption(palette)
      expect(active).toBeDefined()
      expect(active).toBeEnabled()
      expect(active).toHaveClass('active')
      expect(active).toHaveAccessibleName(new RegExp(name))
      for (const option of current) {
        if (option !== active) {
          expect(option).toHaveAttribute('aria-selected', 'false')
          expect(option).not.toHaveClass('active')
        }
      }
    }

    expectActive('打开仓库')
    await user.keyboard('{ArrowDown}')
    expectActive('克隆仓库')
    await user.keyboard('{ArrowDown}')
    expectActive('前往工作区') // 跳过「保存 Stash…」
    await user.keyboard('{ArrowDown}')
    expectActive('展开命令账本') // 跳过「前往历史审查」
    await user.keyboard('{ArrowDown}')
    expectActive('设置') // 跳过「聚焦历史搜索」
    await user.keyboard('{ArrowDown}')
    expectActive('打开仓库') // 跳过末尾 4 个不可用项后回到首项
    await user.keyboard('{ArrowUp}')
    expectActive('设置') // 向上循环并跳过不可用项
  })

  it('selects the first available match after filtering and executes it with Enter', async () => {
    const { user, palette } = await openWithShortcut()
    await user.keyboard('{ArrowDown}')
    await user.keyboard('{ArrowDown}')

    const search = within(palette).getByRole('textbox', { name: '搜索命令' })
    await user.type(search, '设置')
    await waitFor(() => {
      const { options, active } = activeOption(palette)
      expect(options).toHaveLength(1)
      expect(active).toBe(options[0])
    })
    const { active } = activeOption(palette)
    expect(active).toHaveAccessibleName(/设置/)
    expect(active).toBeEnabled()
    expect(active).toHaveClass('active')

    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '命令面板' })).toBeNull())
    expect(await screen.findByRole('dialog', { name: '设置' })).toBeInTheDocument()
  })

  it('closes on Enter when the close button has focus', async () => {
    const { user, palette } = await openWithShortcut()
    await user.type(within(palette).getByRole('textbox', { name: '搜索命令' }), '设置')
    expect(activeOption(palette).active).toHaveAccessibleName(/设置/)

    const close = within(palette).getByRole('button', { name: '关闭命令面板' })
    act(() => close.focus())
    expect(close).toHaveFocus()
    await user.keyboard('{Enter}')

    expect(screen.queryByRole('dialog', { name: '命令面板' })).toBeNull()
    expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull()
  })

  it('highlights and runs the focused result', async () => {
    const { user, palette } = await openWithShortcut()
    const open = within(palette).getByRole('option', { name: /^打开仓库/ })
    const clone = within(palette).getByRole('option', { name: '克隆仓库' })
    act(() => clone.focus())
    expect(clone).toHaveFocus()
    expect(activeOption(palette).active).toBe(clone)

    await user.keyboard('{ArrowUp}')
    expect(within(palette).getByRole('textbox', { name: '搜索命令' })).toHaveFocus()
    expect(activeOption(palette).active).toBe(open)
    act(() => clone.focus())
    await user.keyboard('{Enter}')

    expect(screen.queryByRole('dialog', { name: '命令面板' })).toBeNull()
    expect(await screen.findByRole('dialog', { name: '克隆仓库' })).toBeInTheDocument()
  })

  it('keeps Enter safe when all filtered matches are unavailable or there are no matches', async () => {
    const { user, palette } = await openWithShortcut()
    const search = within(palette).getByRole('textbox', { name: '搜索命令' })

    await user.type(search, '历史')
    await waitFor(() => {
      const { options } = activeOption(palette)
      expect(options.length).toBeGreaterThan(0)
      expect(options.every((option) => option.disabled)).toBe(true)
    })
    expect(activeOption(palette).active).toBeUndefined()
    expect(palette.querySelectorAll('.palette-command.active')).toHaveLength(0)

    await user.keyboard('{ArrowDown}{ArrowUp}{Enter}')
    expect(screen.getByRole('dialog', { name: '命令面板' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull()

    await user.clear(search)
    await user.type(search, 'zzzz-no-match')
    expect(within(palette).getByText('没有匹配的操作。')).toBeInTheDocument()
    expect(within(palette).queryAllByRole('option')).toHaveLength(0)
    await user.keyboard('{ArrowDown}{ArrowUp}{Enter}')
    expect(screen.getByRole('dialog', { name: '命令面板' })).toBeInTheDocument()
  })
})
