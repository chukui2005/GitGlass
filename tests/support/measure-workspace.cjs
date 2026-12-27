/* global document, window */
// The parent seeds a v1 session and two real Git repositories. Run the same
// production renderer and IPC bridge as the normal window, without a test API.
const { app, BrowserWindow } = require('electron')
const { setTimeout: pause } = require('node:timers/promises')
const assert = require('node:assert/strict')
const { CommandLedger } = require('../../electron/git-command-service.cjs')
const profile = process.env.GITGLASS_MEASURE_PROFILE
const rounds = Number(process.env.GITGLASS_ROUNDS ?? 5)
assert.ok(profile)
app.setPath('userData', profile)
app.disableHardwareAcceleration()
app.on('browser-window-created', (_event, win) => {
  win.webContents.setBackgroundThrottling(false)
  win.hide()
})

// A completed stash listing marks the end of a workspace refresh. Observe
// command completion in-process, without polling the ledger across IPC.
const append = CommandLedger.prototype.append
let refreshes = 0
let reads = 0
CommandLedger.prototype.append = function (owner, record) {
  if (record.intent === 'List stashes') refreshes++
  if (record.intent === 'Read working tree status') reads++
  return append.call(this, owner, record)
}
const started = performance.now()
require('../../electron/main.cjs')

async function wait(test, label) {
  const end = Date.now() + 25000
  while (Date.now() < end) {
    const value = await test()
    if (value) return value
    await pause(15)
  }
  throw new Error('Timed out: ' + label + ' (' + reads + ' status, ' + refreshes + ' refresh)')
}
async function benchmark() {
  const win = await wait(() => {
    const w = BrowserWindow.getAllWindows()[0]
    return w?.webContents.getURL().startsWith('file:') && !w.webContents.isLoading() && w
  }, 'main window')
  const run = (fn, ...args) => win.webContents.executeJavaScript('(' + fn.toString() + ')(...' + JSON.stringify(args) + ')')
  async function settle(previous, index) {
    await wait(() => refreshes > previous, 'workspace read')
    await wait(() => run(i => {
      const tab = document.querySelectorAll('.repository-tabs [role="tab"]')[i]
      return tab?.getAttribute('aria-selected') === 'true' && !tab.disabled &&
        document.querySelector('#commit-message')?.value.startsWith('task ' + i + '\n') &&
        document.querySelector('.file-row.selected') !== null
    }, index), 'selected worktree and draft')
    await run(() => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve(true)))))
  }
  const memory = () => {
    const pid = win.webContents.getOSProcessId()
    const metrics = app.getAppMetrics()
    const workingSet = id => Math.round(metrics.find(item => item.pid === id).memory.workingSetSize / 1024)
    return [workingSet(pid), workingSet(process.pid)]
  }
  await settle(0, 0)
  const startupMs = Math.round(performance.now() - started)
  const initialStatusCommands = reads
  const counts = await run(() => ({
    viewport: [window.innerWidth, window.innerHeight, window.devicePixelRatio],
    tabs: document.querySelectorAll('.repository-tabs [role="tab"]').length,
    largeRows: [...document.querySelectorAll('.file-section .section-label b')].reduce((n, el) => n + Number(el.innerText), 0),
    mountedRows: document.querySelectorAll('.file-row').length,
    elements: document.querySelectorAll('*').length,
  }))
  const samples = [memory()]
  const refreshMs = [], toSmallMs = [], toLargeMs = []
  async function sample(action, index, series) {
    const previous = refreshes
    const at = performance.now()
    await action()
    await settle(previous, index)
    series.push(Math.round(performance.now() - at))
    await pause(250)
  }
  const select = index => run(i => document.querySelectorAll('.repository-tabs [role="tab"]')[i].click(), index)
  for (let i = 0; i < rounds; i++) {
    await sample(() => win.webContents.send('repo:changed', { reason: 'refs' }), 0, refreshMs)
    await sample(() => select(63), 63, toSmallMs)
    await sample(() => select(0), 0, toLargeMs)
    samples.push(memory())
  }
  const view = await run(() => window.gitglass.getWorkspace())
  assert.equal(view.tabs.length, 64)
  assert.ok(view.tabs.every((tab, i) => tab.commitMessage.startsWith('task ' + i + '\n')))
  const median = series => [...series].sort((a, b) => a - b)[Math.floor(series.length / 2)]
  return {
    ...counts, startupMs, initialStatusCommands, totalStatusCommands: reads,
    rendererWorkingSetMiB: samples.map(([renderer]) => renderer),
    mainWorkingSetMiB: samples.map(([, main]) => main),
    refreshMs, toSmallMs, toLargeMs, medianMs: [refreshMs, toSmallMs, toLargeMs].map(median),
  }
}
app.whenReady().then(benchmark).then(report => {
  console.log('[WORKSPACE-MEASURE] ' + JSON.stringify(report))
  app.quit()
}).catch(error => {
  console.error(error.stack)
  app.exit(1)
})
