// 真主进程探针：复现「跟随系统」的恢复顺序。
// 真实 PreferencesStore + 真实 AppearanceService + 真实 nativeTheme；
// 只把启动读取注入 EBUSY（独占锁在单测与人工验收里已覆盖）。
//
// 顺序：system/teal 保存 → 启动读取失败 → 另一个组 reload 让真实值进内存
//       → nativeTheme 推 updated → 断言外观组仍不可保存、read() 之后才恢复。
const { app, nativeTheme } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const root = path.join(__dirname, '..', '..')
const { PreferencesStore } = require(path.join(root, 'electron', 'preferences-store.cjs'))
const { AppearanceService } = require(path.join(root, 'electron', 'appearance-service.cjs'))

const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-system-')))
app.setPath('userData', temporaryRoot)
app.disableHardwareAcceleration()

function finish(exitCode) {
  try {
    fs.rmSync(temporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {}
  app.exit(exitCode)
}
const fail = (error) => {
  console.error('[SYSTEM-ERROR] ' + (error && error.stack ? error.stack : error))
  finish(1)
}
process.on('uncaughtException', fail)
process.on('unhandledRejection', fail)
setTimeout(() => fail(new Error('探针超时')), 60_000).unref?.()

app.whenReady().then(async () => {
  try {
    const file = path.join(temporaryRoot, 'preferences.json')
    fs.writeFileSync(file, JSON.stringify({
      appearance: { theme: 'system', accent: 'teal' },
      language: { locale: 'zh-CN' },
      editor: { kind: 'idea', path: '' },
      diffReading: { fontSize: 14, wrap: true, tabSize: 4 },
      future: { experimental: true },
    }))

    // 启动读取失败：模拟独占锁。
    const originalRead = fs.readFileSync
    fs.readFileSync = function patched(target, options) {
      if (typeof options === 'string' && String(target) === file) {
        throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })
      }
      return originalRead.call(fs, target, options)
    }
    const store = new PreferencesStore(file)
    fs.readFileSync = originalRead

    const published = []
    const service = new AppearanceService({
      store,
      nativeTheme,
      onChange: (snapshot) => published.push({ ...snapshot }),
    })
    service.start()

    const locked = {
      unreadable: store.unreadable,
      stale: store.isStale('appearance'),
      appearance: { ...store.value.appearance },
    }

    // 另一个组（Diff）重读：真实配置进内存，但外观组仍是 stale。
    store.reload()
    const afterOtherGroupReload = {
      unreadable: store.unreadable,
      stale: store.isStale('appearance'),
      appearance: { ...store.value.appearance },
    }

    // nativeTheme 推送：外观组 stale 时必须被挡住。
    nativeTheme.emit('updated')
    const afterNativePush = {
      publishedCount: published.length,
      stale: store.isStale('appearance'),
    }

    // 保存仍必须被拒。
    let saveError = null
    try {
      store.saveAppearance({ theme: 'system', accent: 'violet' })
    } catch (error) {
      saveError = { code: error.code || null, message: error.message }
    }
    const afterRefusedSave = {
      saveError,
      appearance: { ...store.value.appearance },
      stale: store.isStale('appearance'),
    }

    // 真正重读外观：确认本组、发布真实主题。
    const read = service.read()
    const afterRead = {
      ok: read.ok,
      appearance: read.appearance,
      stale: store.isStale('appearance'),
      publishedCount: published.length,
      lastPublished: published[published.length - 1] || null,
    }

    // 现在推送必须生效（跟随系统）。
    const beforePushCount = published.length
    nativeTheme.emit('updated')
    const afterReadyPush = {
      publishedCount: published.length,
      added: published.length - beforePushCount,
      lastPublished: published[published.length - 1] || null,
    }

    // 只改强调色：必须成功，且其余组原样。
    const saved = store.saveAppearance({ theme: 'system', accent: 'violet' })
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))

    console.log('[SYSTEM] ' + JSON.stringify({
      locked,
      afterOtherGroupReload,
      afterNativePush,
      afterRefusedSave,
      afterRead,
      afterReadyPush,
      saved,
      onDisk,
    }))
    finish(0)
  } catch (error) {
    fail(error)
  }
})
