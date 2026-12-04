const { app, BrowserWindow } = require('electron')
const path = require('node:path')

const widths = [1024, 1280]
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
      // A hidden Windows window can apply resize after the next tick. Measure only
      // once the renderer really has the requested viewport, otherwise the second
      // entry silently repeats the first width.
      const deadline = Date.now() + 5_000
      for (;;) {
        const actual = await win.webContents.executeJavaScript('document.documentElement.clientWidth')
        if (actual === width) break
        if (Date.now() >= deadline) throw new Error(`设置视口 ${width}px 超时，实际 ${actual}px`)
        await delay(25)
      }
      await delay(50)
      results.push(await win.webContents.executeJavaScript(`(() => {
        const root = document.documentElement
        const shell = document.querySelector('.app-shell')
        const topbar = document.querySelector('.topbar')
        topbar.style.paddingRight = '154px' // Reserve Windows caption buttons.
        const labels = [...document.querySelectorAll('.top-action-label')]
        const viewLabels = [...document.querySelectorAll('.view-tab-label')]
        const groups = ['.topbar-left', '.view-switch', '.top-actions'].map(selector => {
          const { left, right } = document.querySelector(selector).getBoundingClientRect()
          return { left, right }
        })
        const right = document.querySelector('.context-panel').getBoundingClientRect()
        const left = document.querySelector('.status-panel').getBoundingClientRect()
        const main = document.querySelector('.main-panel').getBoundingClientRect()
        return {
          viewport: root.clientWidth,
          documentWidth: root.scrollWidth,
          shellWidth: shell.scrollWidth,
          shellClientWidth: shell.clientWidth,
          topbarWidth: topbar.scrollWidth,
          topbarClientWidth: topbar.clientWidth,
          topbarPaddingRight: Number.parseFloat(getComputedStyle(topbar).paddingRight),
          topActionLabelsVisible: labels.some(label => getComputedStyle(label).display !== 'none'),
          viewTabLabelsVisible: viewLabels.every(label => getComputedStyle(label).display !== 'none'),
          leftWidth: left.width,
          mainWidth: main.width,
          rightWidth: right.width,
          rightEdge: right.right,
          groups,
        }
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
