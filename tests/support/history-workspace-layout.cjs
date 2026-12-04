const { app, BrowserWindow } = require('electron')
const path = require('node:path')

const widths = [1024]
const fixture = path.join(__dirname, 'history-workspace-layout-fixture.html')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  const results = []
  const win = new BrowserWindow({ show: false, width: widths[0], height: 820, useContentSize: true, paintWhenInitiallyHidden: true })
  try {
    await win.loadFile(fixture)
    for (const width of widths) {
      win.setContentSize(width, 820)
      await delay(120)
      results.push(await win.webContents.executeJavaScript(`(() => {
        const root = document.documentElement
        const shell = document.querySelector('.app-shell')
        const topbar = document.querySelector('.topbar')
        topbar.style.paddingRight = '154px' // Reserve Windows caption buttons.
        document.querySelectorAll('.top-action-label, .view-tab-label').forEach(label => { label.style.display = 'inline' })
        const groups = ['.topbar-left', '.view-switch', '.top-actions'].map(selector => {
          const { left, right } = document.querySelector(selector).getBoundingClientRect()
          return { left, right }
        })
        const right = document.querySelector('.context-panel').getBoundingClientRect()
        const left = document.querySelector('.status-panel').getBoundingClientRect()
        const main = document.querySelector('.main-panel').getBoundingClientRect()
        return { viewport: root.clientWidth, documentWidth: root.scrollWidth, shellWidth: shell.scrollWidth, shellClientWidth: shell.clientWidth, topbarWidth: topbar.scrollWidth, topbarClientWidth: topbar.clientWidth, leftWidth: left.width, mainWidth: main.width, rightWidth: right.width, rightEdge: right.right, groups }
      })()`))
    }
    console.log('[LAYOUT] ' + JSON.stringify(results))
  } catch (error) {
    console.log('[LAYOUT-ERROR] ' + (error && error.message))
  } finally {
    win.destroy()
  }
  app.exit(0)
})
