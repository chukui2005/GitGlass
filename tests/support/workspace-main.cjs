const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const path = require('node:path')
const sandbox = process.env.GITGLASS_WORKSPACE_SANDBOX
const root = path.join(sandbox, 'one', 'api')
const other = path.join(sandbox, 'two', 'api')
app.setPath('userData', path.join(sandbox, 'profile'))
app.disableHardwareAcceleration()
delete process.env.VITE_DEV_SERVER_URL
process.env.GITGLASS_REPOSITORY = root
app.on('browser-window-created', (_event, win) => { win.hide() })
require('../../electron/main.cjs')

app.whenReady().then(async () => {
  for (let attempt = 0; attempt < 500; attempt++) {
    const win = BrowserWindow.getAllWindows()[0]
    if (win && !win.webContents.isLoading() && win.webContents.getURL().startsWith('file:')) {
      const facts = await win.webContents.executeJavaScript(`(async () => {
        const bridge = window.gitglass
        const original = await bridge.getWorkspace()
        const fromA = bridge.forRepository(original.generation)
        const unbound = typeof bridge.operate === 'function' || typeof bridge.installUpdate === 'function'
        const opened = await fromA.openRepository(${JSON.stringify(other)})
        const fromB = bridge.forRepository(opened.workspace.generation)
        let stale = ''
        try { await fromA.operate('stage', { path: 'notes.txt' }) }
        catch (error) { stale = error.message }
        let staleUpdate = ''
        try { await fromA.installUpdate({ commitMessage: 'A', historyMode: false }) }
        catch (error) { staleUpdate = error.message }
        const clean = await fromB.getState()
        const staged = await fromB.operate('stage', { path: 'notes.txt' })
        const back = await fromB.openRepository(original.activePath)
        const fresh = bridge.forRepository(back.workspace.generation)
        const records = await fresh.getLedger()
        return {
          stale, staleUpdate, unbound, original, clean, staged: staged.state, back: back.state,
          tabs: back.workspace.tabs.length,
          foreignWrites: records.some(r => r.source === 'user' && r.cwd === clean.path),
        }
      })()`)
      assert.equal(facts.original.activePath, root)
      assert.equal(facts.clean.path, other)
      assert.match(facts.stale, /仓库已切换/)
      assert.match(facts.staleUpdate, /仓库已切换/)
      assert.equal(facts.unbound, false)
      assert.equal(facts.clean.files[0].area, 'unstaged')
      assert.equal(facts.staged.files[0].area, 'staged')
      assert.equal(facts.back.path, root)
      assert.equal(facts.back.files[0].area, 'unstaged')
      assert.equal(facts.tabs, 2)
      assert.equal(facts.foreignWrites, false)
      console.log('[WORKSPACE-MAIN] OK')
      app.exit(0)
      return
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('Main window did not initialize')
}).catch(error => {
  console.error(error.stack)
  app.exit(1)
})
