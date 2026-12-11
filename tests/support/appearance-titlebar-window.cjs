// 真窗口探针：外观重读后，Windows 原生窗口背景与标题栏 overlay 必须立刻跟着变。
// 以 Electron 主进程方式运行，自己建窗口，用真实的 AppearanceService + PreferencesStore，
// 只把「读取失败」用 mock 注入（独占锁在单测里已覆盖）。
const { app, BrowserWindow, nativeTheme } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const root = path.join(__dirname, '..', '..')
const { PreferencesStore } = require(path.join(root, 'electron', 'preferences-store.cjs'))
const {
  AppearanceService,
  applyWindowAppearance,
  titleBarOverlay,
  windowThemeColors,
} = require(path.join(root, 'electron', 'appearance-service.cjs'))

const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-titlebar-')))
app.setPath('userData', temporaryRoot)
app.disableHardwareAcceleration()

function finish(exitCode) {
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  try {
    fs.rmSync(temporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {}
  app.exit(exitCode)
}

const fail = (error) => {
  console.error('[TITLEBAR-ERROR] ' + (error && error.stack ? error.stack : error))
  finish(1)
}
process.on('uncaughtException', fail)
process.on('unhandledRejection', fail)
setTimeout(() => fail(new Error('标题栏探针超时')), 60_000).unref?.()

app.whenReady().then(async () => {
  try {
    const file = path.join(temporaryRoot, 'preferences.json')
    fs.writeFileSync(file, JSON.stringify({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'en-US' },
      editor: { kind: 'idea', path: '' },
      diffReading: { fontSize: 14, wrap: true, tabSize: 4 },
      future: { experimental: true },
    }))

    // 启动读取失败：模拟独占锁，store 进入 unreadable，内存里只有默认值。
    const readFileSync = fs.readFileSync
    fs.readFileSync = function patched(target, options) {
      if (typeof options === 'string' && String(target) === file) {
        throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })
      }
      return readFileSync.call(fs, target, options)
    }
    const store = new PreferencesStore(file)
    fs.readFileSync = readFileSync

    const applied = []
    const service = new AppearanceService({
      store,
      nativeTheme,
      onChange: (snapshot) => {
        applied.push(snapshot.effectiveTheme)
        applyWindowAppearance(mainWindow, snapshot.effectiveTheme)
      },
    })
    service.start()

    const launchTheme = service.effectiveTheme()
    const mainWindow = new BrowserWindow({
      width: 800,
      height: 600,
      show: false,
      backgroundColor: windowThemeColors(launchTheme).background,
      ...(process.platform === 'win32' ? { titleBarStyle: 'hidden', titleBarOverlay: titleBarOverlay(launchTheme) } : {}),
    })
    applyWindowAppearance(mainWindow, launchTheme)

    const before = {
      unreadable: store.unreadable,
      effectiveTheme: launchTheme,
      background: mainWindow.getBackgroundColor(),
    }

    // 锁释放：read() 应读到深色，并通过 onChange 重新应用原生外观。
    const read = service.read()
    const after = {
      ok: read.ok,
      effectiveTheme: read.effectiveTheme,
      appearance: read.appearance,
      background: mainWindow.getBackgroundColor(),
      applied,
      appliedTheme: service.appliedTheme,
      overlay: process.platform === 'win32' ? titleBarOverlay(read.effectiveTheme) : null,
    }

    console.log('[TITLEBAR] ' + JSON.stringify({
      platform: process.platform,
      before,
      after,
      expectedDarkBackground: windowThemeColors('dark').background,
      expectedDarkOverlay: titleBarOverlay('dark'),
    }))
    finish(0)
  } catch (error) {
    fail(error)
  }
})
