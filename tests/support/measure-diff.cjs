/* global document, window, KeyboardEvent, HTMLTextAreaElement */
const { app, BrowserWindow } = require('electron')
const { setTimeout: pause } = require('node:timers/promises')
const assert = require('node:assert/strict')

const profile = process.env.GITGLASS_MEASURE_PROFILE
const lines = Number(process.env.GITGLASS_LINES)
const rounds = Number(process.env.GITGLASS_ROUNDS)
assert.ok(profile && lines > 1 && rounds > 0)
app.setPath('userData', profile)
app.disableHardwareAcceleration()
app.on('browser-window-created', (_event, win) => {
  win.webContents.setBackgroundThrottling(false)
  win.hide()
})
require('../../electron/main.cjs')

// Measure inside the renderer so scheduling and benchmark IPC do not overlap.
// Start each action on a frame boundary. Check the UI after the following frame callback.
async function measure(count, size) {
  const diff = document.querySelector('.diff-content.keyboard-open')
  const input = document.querySelector('#commit-message')
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
  const frame = () => new Promise(resolve => window.requestAnimationFrame(resolve))
  const samples = { End: [], Home: [], ArrowDown: [], draft: [] }
  let draft = ''
  for (let i = -2; i < count; i++) {
    diff.focus()
    for (const [name, expected] of [['End', size], ['Home', 1], ['ArrowDown', 2], ['draft', 2]]) {
      if (name === 'draft') input.focus()
      await frame()
      const at = performance.now()
      if (name === 'draft') {
        draft += 'x'
        setValue.call(input, draft)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      } else {
        diff.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
      }
      await frame()
      const elapsed = performance.now() - at
      if (diff.querySelector('.diff-line.active code')?.textContent !== 'row-' + expected || input.value !== draft) {
        throw new Error('Wrong line or draft after ' + name)
      }
      if (i >= 0) samples[name].push(Math.round(elapsed * 10) / 10)
    }
  }
  const workspace = await window.gitglass.getWorkspace()
  if (workspace.tabs[0]?.commitMessage !== draft || diff.querySelectorAll('.diff-line.plus').length !== size || !diff.isConnected) {
    throw new Error('Draft or diff lost during measurement')
  }
  return { samples, viewport: [window.innerWidth, window.innerHeight, window.devicePixelRatio] }
}

async function main() {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    const web = BrowserWindow.getAllWindows()[0]?.webContents
    if (web?.getURL().startsWith('file:') && !web.isLoading() &&
        await web.executeJavaScript('document.querySelectorAll(".diff-content.keyboard-open .diff-line.plus").length') === lines) {
      const result = await web.executeJavaScript('(' + measure.toString() + ')(' + rounds + ',' + lines + ')')
      console.log('[DIFF-MEASURE] ' + JSON.stringify(result))
      app.quit()
      return
    }
    await pause(40)
  }
  throw new Error('Timed out waiting for large diff')
}
app.whenReady().then(main).catch(error => {
  console.error(error.stack)
  app.exit(1)
})
