const { EventEmitter } = require('node:events')
const {
  AppearanceService,
  applyWindowAppearance,
  titleBarOverlay,
} = require('../../electron/appearance-service.cjs')

function fakeStore(theme = 'light', accent = 'blue') {
  return {
    value: { appearance: { theme, accent } },
    saveAppearance: vi.fn(function saveAppearance(next) {
      this.value = { appearance: { ...next } }
      return { ...next }
    }),
  }
}

function fakeNativeTheme(dark = false) {
  const nativeTheme = new EventEmitter()
  nativeTheme.shouldUseDarkColors = dark
  return nativeTheme
}

describe('appearance service and nativeTheme', () => {
  it('lets an explicit theme win and resolves system mode from nativeTheme', () => {
    const nativeTheme = fakeNativeTheme(true)
    const light = new AppearanceService({ store: fakeStore('light'), nativeTheme })
    const dark = new AppearanceService({ store: fakeStore('dark'), nativeTheme })
    const system = new AppearanceService({ store: fakeStore('system'), nativeTheme })

    expect(light.read()).toMatchObject({ effectiveTheme: 'light', systemTheme: 'dark' })
    expect(dark.read()).toMatchObject({ effectiveTheme: 'dark', systemTheme: 'dark' })
    expect(system.read()).toMatchObject({ effectiveTheme: 'dark', systemTheme: 'dark' })

    nativeTheme.shouldUseDarkColors = false
    expect(system.read()).toMatchObject({ effectiveTheme: 'light', systemTheme: 'light' })
    expect(light.read()).toMatchObject({ effectiveTheme: 'light', systemTheme: 'light' })
  })

  it('only broadcasts nativeTheme updates while following the system', () => {
    const nativeTheme = fakeNativeTheme(false)
    const systemStore = fakeStore('system')
    const lightStore = fakeStore('light')
    const systemChanged = vi.fn()
    const lightChanged = vi.fn()
    const system = new AppearanceService({ store: systemStore, nativeTheme, onChange: systemChanged })
    const light = new AppearanceService({ store: lightStore, nativeTheme, onChange: lightChanged })
    system.start()
    light.start()

    nativeTheme.shouldUseDarkColors = true
    nativeTheme.emit('updated')

    expect(systemChanged).toHaveBeenCalledWith({
      appearance: { theme: 'system', accent: 'blue' },
      effectiveTheme: 'dark',
      systemTheme: 'dark',
    })
    expect(lightChanged).not.toHaveBeenCalled()

    system.dispose()
    light.dispose()
    nativeTheme.emit('updated')
    expect(systemChanged).toHaveBeenCalledTimes(1)
  })

  it('rejects unknown fields and invalid values before touching disk', () => {
    const store = fakeStore()
    const onChange = vi.fn()
    const service = new AppearanceService({ store, nativeTheme: fakeNativeTheme(), onChange })

    expect(service.update({ theme: 'dark', accent: 'blue', extra: true })).toMatchObject({ ok: false })
    expect(service.update({ theme: 'sepia', accent: 'blue' })).toMatchObject({ ok: false })
    expect(store.saveAppearance).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('does not publish or retain a failed write', () => {
    const store = fakeStore('dark', 'violet')
    store.saveAppearance.mockImplementationOnce(() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    })
    const onChange = vi.fn()
    const service = new AppearanceService({ store, nativeTheme: fakeNativeTheme(), onChange })

    expect(service.update({ theme: 'light', accent: 'blue' })).toEqual({
      ok: false,
      reason: '无法保存外观设置，请检查用户数据目录的写入权限后重试。',
    })
    expect(store.value).toEqual({ appearance: { theme: 'dark', accent: 'violet' } })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('persists a valid complete group and publishes the new snapshot', () => {
    const store = fakeStore()
    const onChange = vi.fn()
    const service = new AppearanceService({ store, nativeTheme: fakeNativeTheme(), onChange })

    expect(service.update({ theme: 'dark', accent: 'teal' })).toMatchObject({
      ok: true,
      appearance: { theme: 'dark', accent: 'teal' },
      effectiveTheme: 'dark',
    })
    expect(store.saveAppearance).toHaveBeenCalledWith({ theme: 'dark', accent: 'teal' })
    expect(onChange).toHaveBeenCalledWith({
      appearance: { theme: 'dark', accent: 'teal' },
      effectiveTheme: 'dark',
      systemTheme: 'light',
    })
  })
})

describe('title bar overlay follows the effective theme', () => {
  it('updates the window background and the Windows overlay colors', () => {
    const window = { isDestroyed: () => false, setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn() }
    applyWindowAppearance(window, 'dark', 'win32')
    expect(window.setBackgroundColor).toHaveBeenCalledWith('#151a21')
    expect(window.setTitleBarOverlay).toHaveBeenCalledWith({ color: '#1B2129', symbolColor: '#F1F4F8', height: 48 })

    applyWindowAppearance(window, 'light', 'win32')
    expect(window.setTitleBarOverlay).toHaveBeenLastCalledWith({ color: '#FFFFFF', symbolColor: '#344054', height: 48 })
  })

  it('keeps the native background but leaves the overlay alone off Windows', () => {
    const window = { isDestroyed: () => false, setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn() }
    applyWindowAppearance(window, 'dark', 'darwin')
    expect(window.setBackgroundColor).toHaveBeenCalledWith('#151a21')
    expect(window.setTitleBarOverlay).not.toHaveBeenCalled()
  })

  it('does nothing for a destroyed or absent window', () => {
    const window = { isDestroyed: () => true, setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn() }
    applyWindowAppearance(window, 'dark', 'win32')
    applyWindowAppearance(null, 'dark', 'win32')
    expect(window.setBackgroundColor).not.toHaveBeenCalled()
    expect(window.setTitleBarOverlay).not.toHaveBeenCalled()
  })

  it('keeps a 48px overlay in both themes', () => {
    expect(titleBarOverlay('light')).toMatchObject({ height: 48 })
    expect(titleBarOverlay('dark')).toMatchObject({ height: 48 })
  })
})
