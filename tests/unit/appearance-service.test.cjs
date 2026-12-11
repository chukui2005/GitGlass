const { EventEmitter } = require('node:events')
const {
  AppearanceService,
  applyWindowAppearance,
  titleBarOverlay,
} = require('../../electron/appearance-service.cjs')
const { PREFERENCES_STALE, PREFERENCES_STALE_MESSAGE } = require('../../electron/preferences-store.cjs')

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

  it('does not push the system theme while the appearance group still needs a re-read', () => {
    // 复现：保存 system/teal，锁住文件启动。解锁后只重读 Diff，另一个组的 reload
    // 已经把真实的 system 放进内存，但渲染层仍显示默认值、外观组仍是 stale。
    // 此时 nativeTheme 推送若照常发布，界面会被解锁（重读入口消失），而 commit 仍拒绝保存。
    const nativeTheme = fakeNativeTheme(false)
    const store = fakeStore('system', 'teal')
    store.isStale = vi.fn(() => true)
    store.confirmGroup = vi.fn()
    store.unreadable = true
    const onChange = vi.fn()
    const service = new AppearanceService({ store, nativeTheme, onChange })
    service.start()

    nativeTheme.shouldUseDarkColors = true
    nativeTheme.emit('updated')
    // 外观组还没被 read() 确认：推送必须被拦住。
    expect(store.isStale).toHaveBeenCalledWith('appearance')
    expect(onChange).not.toHaveBeenCalled()

    // read() 读到真实外观并确认本组之后，推送恢复正常。
    store.unreadable = false
    store.isStale = vi.fn(() => false)
    expect(service.read()).toMatchObject({ ok: true, appearance: { theme: 'system', accent: 'teal' } })
    expect(store.confirmGroup).toHaveBeenCalledWith('appearance')
    onChange.mockClear()

    nativeTheme.shouldUseDarkColors = false
    nativeTheme.emit('updated')
    expect(onChange).toHaveBeenCalledWith({
      appearance: { theme: 'system', accent: 'teal' },
      effectiveTheme: 'light',
      systemTheme: 'light',
    })
    service.dispose()
  })

  it('still follows the system theme when the group is ready', () => {
    const nativeTheme = fakeNativeTheme(false)
    const store = fakeStore('system', 'teal')
    store.isStale = vi.fn(() => false)
    const onChange = vi.fn()
    const service = new AppearanceService({ store, nativeTheme, onChange })
    service.start()

    nativeTheme.shouldUseDarkColors = true
    nativeTheme.emit('updated')
    expect(store.isStale).toHaveBeenCalledWith('appearance')
    expect(onChange).toHaveBeenCalledWith({
      appearance: { theme: 'system', accent: 'teal' },
      effectiveTheme: 'dark',
      systemTheme: 'dark',
    })
    service.dispose()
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

describe('appearance service with an unreadable preferences file', () => {
  function unreadableStore(realGroup = { theme: 'dark', accent: 'teal' }) {
    return {
      value: { appearance: { theme: 'light', accent: 'blue' } },
      unreadable: true,
      confirmGroup: vi.fn(),
      reload: vi.fn(function reload() {
        this.value = { appearance: { ...realGroup } }
        this.unreadable = false
        return { ok: true, value: this.value }
      }),
      saveAppearance: vi.fn(function saveAppearance(next) {
        this.value = { appearance: { ...next } }
        return { ...next }
      }),
    }
  }

  it('reports a failed read instead of pretending the defaults are saved', () => {
    const store = unreadableStore()
    store.reload = vi.fn(function reload() {
      this.unreadable = true
      return { ok: false, value: this.value }
    })
    const service = new AppearanceService({ store, nativeTheme: fakeNativeTheme(false) })
    const read = service.read()
    expect(read.ok).toBe(false)
    expect(read.reason).toContain('暂时无法读取')
    // 仍然给出默认外观，界面照常显示。
    expect(read.appearance).toEqual({ theme: 'light', accent: 'blue' })
    expect(store.confirmGroup).not.toHaveBeenCalled()
  })

  it('confirms the group only after a successful re-read', () => {
    const store = unreadableStore()
    const service = new AppearanceService({ store, nativeTheme: fakeNativeTheme(false) })
    expect(service.read()).toMatchObject({ ok: true, appearance: { theme: 'dark', accent: 'teal' } })
    expect(store.confirmGroup).toHaveBeenCalledWith('appearance')
  })

  it('names the stale-default refusal so the dialog can ask for a re-read', () => {
    const store = unreadableStore()
    store.saveAppearance = vi.fn(() => {
      throw Object.assign(new Error(PREFERENCES_STALE_MESSAGE), { code: PREFERENCES_STALE })
    })
    const service = new AppearanceService({ store, nativeTheme: fakeNativeTheme(false) })
    expect(service.update({ theme: 'light', accent: 'violet' })).toEqual({
      ok: false,
      reason: '外观设置来自旧的默认值，未保存。请重新打开设置后再修改。',
    })
  })

  it('republishes the real theme after a successful re-read so the title bar follows', () => {
    // 启动时读不到配置：窗口按默认浅色绘制（launch 路径用的是 effectiveTheme）。
    const store = unreadableStore()
    const onChange = vi.fn()
    const service = new AppearanceService({ store, nativeTheme: fakeNativeTheme(false), onChange })
    expect(service.appliedTheme).toBe('light')

    // 解锁后 read() 读到深色：必须走 publish，让主进程重新应用原生外观。
    const read = service.read()
    expect(read).toMatchObject({ ok: true, appearance: { theme: 'dark', accent: 'teal' }, effectiveTheme: 'dark' })
    expect(onChange).toHaveBeenCalledWith({
      appearance: { theme: 'dark', accent: 'teal' },
      effectiveTheme: 'dark',
      systemTheme: 'light',
    })
    expect(service.appliedTheme).toBe('dark')
  })

  it('does not republish when the re-read theme is the one already painted', () => {
    const store = unreadableStore({ theme: 'light', accent: 'violet' })
    const onChange = vi.fn()
    const service = new AppearanceService({ store, nativeTheme: fakeNativeTheme(false), onChange })
    expect(service.read()).toMatchObject({ ok: true, appearance: { theme: 'light', accent: 'violet' } })
    // 主题没变（仍是浅色）：不需要重绘标题栏。
    expect(onChange).not.toHaveBeenCalled()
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
