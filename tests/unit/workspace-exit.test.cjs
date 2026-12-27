const { EventEmitter } = require('node:events')
const { guardWorkspaceExit } = require('../../electron/workspace-exit.cjs')

function fixture({ enabled = true, crashed = false, english = false } = {}) {
  const ipcMain = new EventEmitter()
  const app = Object.assign(new EventEmitter(), { quit: vi.fn() })
  const dialog = { showMessageBox: vi.fn(async () => ({ response: 0 })) }
  const workspace = { enabled, needsFlush: false, finish: vi.fn(async () => true) }
  const contents = {
    isDestroyed: () => false, isCrashed: () => crashed, send: vi.fn(),
  }
  const window = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false, close: vi.fn() })
  guardWorkspaceExit({ window, app, dialog, ipcMain, workspace, english: () => english })
  const close = () => {
    const preventDefault = vi.fn()
    const done = window.listeners('close')[0]({ preventDefault })
    return { preventDefault, done }
  }
  const reply = (sender = contents) => {
    ipcMain.emit('workspace:drained', { sender }, contents.send.mock.calls.at(-1)[1])
  }
  return { ipcMain, app, dialog, workspace, contents, window, close, reply }
}

it('does not delay closing a window with restore off and no save in flight', async () => {
  const { close, workspace } = fixture({ enabled: false })
  const result = close()
  await result.done
  expect(result.preventDefault).not.toHaveBeenCalled()
  expect(workspace.finish).not.toHaveBeenCalled()
})

it('waits for the correct renderer and the last save, even if quit is requested twice', async () => {
  const { app, window, workspace, ipcMain, close, reply } = fixture()
  const writing = Promise.withResolvers()
  workspace.finish.mockReturnValue(writing.promise)
  app.emit('before-quit')
  const result = close()
  expect(result.preventDefault).toHaveBeenCalled()
  reply({})
  await Promise.resolve()
  expect(workspace.finish).not.toHaveBeenCalled()
  reply()
  await Promise.resolve()
  expect(workspace.finish).toHaveBeenCalledOnce()
  expect(close().preventDefault).toHaveBeenCalled()
  expect(app.quit).not.toHaveBeenCalled()
  writing.resolve(true)
  await result.done
  expect(app.quit).toHaveBeenCalledOnce()
  expect(close().preventDefault).not.toHaveBeenCalled()
  expect(ipcMain.listenerCount('workspace:drained')).toBe(0)
  window.emit('closed')
  expect(app.listenerCount('before-quit')).toBe(0)
})

it('keeps the window and its draft available after save failure unless the user explicitly leaves', async () => {
  const { window, dialog, workspace, close } = fixture({ crashed: true, english: true })
  workspace.finish.mockResolvedValue(false)
  await close().done
  expect(dialog.showMessageBox).toHaveBeenCalledWith(window, expect.objectContaining({
    defaultId: 0, cancelId: 0, buttons: ['Return to workspace', 'Quit without saving'],
  }))
  expect(window.close).not.toHaveBeenCalled()
  dialog.showMessageBox.mockResolvedValue({ response: 1 })
  await close().done
  expect(window.close).toHaveBeenCalledOnce()
})

it('flushes received edits on timeout if the renderer is unresponsive', async () => {
  vi.useFakeTimers()
  try {
    const { window, workspace, ipcMain, close } = fixture({ enabled: false })
    workspace.needsFlush = true
    const result = close()
    await vi.advanceTimersByTimeAsync(1600)
    await result.done
    expect(workspace.finish).toHaveBeenCalledOnce()
    expect(window.close).toHaveBeenCalledOnce()
    expect(ipcMain.listenerCount('workspace:drained')).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
