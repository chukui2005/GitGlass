const { randomUUID } = require('node:crypto')

function waitForRenderer(window, ipcMain) {
  const contents = window.webContents
  if (contents.isDestroyed() || contents.isCrashed()) return Promise.resolve()
  const id = randomUUID()
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      ipcMain.off('workspace:drained', onReply)
      resolve(undefined)
    }
    const onReply = (event, token) => {
      if (event.sender === contents && token === id) finish()
    }
    // A crashed or still-loading page must not trap the window. A timeout
    // still flushes all views that have reached the main process.
    const timer = setTimeout(finish, 1500)
    ipcMain.on('workspace:drained', onReply)
    try { contents.send('workspace:drain', id) } catch { finish() }
  })
}

function guardWorkspaceExit({ window, app, dialog, ipcMain, workspace, english }) {
  let permitted = false
  let saving = false
  let quitting = false
  const requestQuit = () => { quitting = true }
  app.on('before-quit', requestQuit)
  window.once('closed', () => app.off('before-quit', requestQuit))

  window.on('close', async event => {
    if (permitted || (!workspace.enabled && !workspace.needsFlush)) return
    event.preventDefault()
    if (saving) return
    saving = true
    try {
      await waitForRenderer(window, ipcMain)
      const saved = await workspace.finish()
      if (window.isDestroyed()) return
      if (!saved) {
        const en = english()
        const choice = await dialog.showMessageBox(window, {
          type: 'warning', title: 'GitGlass',
          message: en ? 'The latest workspace changes could not be saved.' : '无法保存最近的标签或草稿修改。',
          detail: en ? 'Return to copy your drafts or retry saving. The last saved file is unchanged.'
            : '请返回工作区复制草稿或重试保存。上次保存的文件未改变。',
          buttons: en ? ['Return to workspace', 'Quit without saving'] : ['返回工作区', '放弃本次保存并退出'],
          defaultId: 0, cancelId: 0, noLink: true,
        })
        if (choice.response !== 1) { quitting = false; return }
      }
      permitted = true
      if (quitting) app.quit()
      else window.close()
    } finally { saving = false }
  })

  // A renderer's window.close() can destroy the BrowserWindow without its
  // cancellable close event. At window-all-closed the main process still owns
  // the last received edit, but there is no window to drain or return to.
  return async function quitAfterLastWindow() {
    if (!permitted && workspace.needsFlush) {
      const deferQuit = event => event.preventDefault()
      app.on('before-quit', deferQuit)
      try {
        while (!await workspace.finish()) {
          const en = english()
          const choice = await dialog.showMessageBox({
            type: 'warning', title: 'GitGlass',
            message: en ? 'The window closed before the latest workspace changes could be saved.'
              : '窗口已关闭，最近的标签或草稿修改尚未保存。',
            detail: en ? 'Retry saving or quit and keep only the last saved copy.'
              : '可以重试保存。若放弃本次保存，将只保留上一次保存的副本。',
            buttons: en ? ['Retry saving', 'Quit without saving'] : ['重试保存', '放弃本次保存并退出'],
            defaultId: 0, cancelId: 0, noLink: true,
          })
          if (choice.response === 1) break
        }
      } finally { app.off('before-quit', deferQuit) }
    }
    app.quit()
  }
}

module.exports = { guardWorkspaceExit }
