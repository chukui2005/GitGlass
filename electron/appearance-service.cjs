const {
  isPreferencesStaleError,
  isPreferencesTooLargeError,
  isPreferencesUnreadableError,
  parseAppearanceUpdate,
} = require('./preferences-store.cjs')

/**
 * @typedef {'light' | 'dark' | 'system'} AppearanceTheme
 * @typedef {'blue' | 'teal' | 'violet'} AppearanceAccent
 * @typedef {{ theme: AppearanceTheme, accent: AppearanceAccent }} Appearance
 * @typedef {'light' | 'dark'} EffectiveTheme
 * @typedef {{ appearance: Appearance, effectiveTheme: EffectiveTheme, systemTheme: EffectiveTheme }} AppearanceSnapshot
 * @typedef {object} PreferencesStoreLike
 * @property {{ appearance: Appearance }} value
 * @property {boolean} [unreadable] 文件存在但暂时读不到时为 true
 * @property {() => { ok: boolean }} [reload] 重新读取磁盘配置
 * @property {(group: string) => void} [confirmGroup] 标记该组已读回真实值
 * @property {(group: string) => boolean} [isStale] 该组仍显示着代替未知值的默认值
 * @property {(appearance: Appearance) => Appearance} saveAppearance
 */

// Native theme resolution and the title-bar overlay live in the main process.
// The renderer only receives safe strings: the saved appearance, the effective
// theme and the current system theme. No Electron object, path or event crosses IPC.
const WINDOW_THEME_COLORS = Object.freeze({
  light: Object.freeze({ background: '#f7f8fa', overlay: '#FFFFFF', symbol: '#344054' }),
  dark: Object.freeze({ background: '#151a21', overlay: '#1B2129', symbol: '#F1F4F8' }),
})

/** @param {string} theme */
function windowThemeColors(theme) {
  return WINDOW_THEME_COLORS[theme === 'dark' ? 'dark' : 'light']
}

/** @param {string} theme */
function titleBarOverlay(theme) {
  const colors = windowThemeColors(theme)
  return { color: colors.overlay, symbolColor: colors.symbol, height: 48 }
}

/**
 * Keep the native window surface and the Windows Window Controls Overlay in
 * step with the effective theme. Safe to call before the window exists.
 *
 * @param {import('electron').BrowserWindow | null | undefined} window
 * @param {string} theme
 * @param {NodeJS.Platform} [platform]
 */
function applyWindowAppearance(window, theme, platform = process.platform) {
  if (!window || (typeof window.isDestroyed === 'function' && window.isDestroyed())) return
  const colors = windowThemeColors(theme)
  if (typeof window.setBackgroundColor === 'function') window.setBackgroundColor(colors.background)
  if (platform === 'win32' && typeof window.setTitleBarOverlay === 'function') {
    window.setTitleBarOverlay(titleBarOverlay(theme))
  }
}

class AppearanceService {
  /**
   * @param {object} options
   * @param {PreferencesStoreLike} options.store
   * @param {import('electron').NativeTheme} options.nativeTheme
   * @param {(snapshot: AppearanceSnapshot) => void} [options.onChange]
   */
  constructor({ store, nativeTheme, onChange = () => {} }) {
    this.store = store
    this.nativeTheme = nativeTheme
    this.onChange = onChange
    this.listening = false
    // The theme currently painted on the native window and title bar. The launch
    // path applies `effectiveTheme()` right after construction, so seeding it
    // here keeps `read()` from repainting when nothing changed.
    this.appliedTheme = this.effectiveTheme()
    this.handleNativeThemeUpdated = this.handleNativeThemeUpdated.bind(this)
  }

  /**
   * Publish a snapshot: repaint the native surface and tell the renderer. Used
   * by writes, by native theme updates and by a successful re-read, so a title
   * bar that was painted from the defaults is corrected as soon as the real
   * theme is known.
   *
   * @param {AppearanceSnapshot} snapshot
   */
  publish(snapshot) {
    this.appliedTheme = snapshot.effectiveTheme
    this.onChange(snapshot)
  }

  /** @returns {EffectiveTheme} */
  systemTheme() {
    return this.nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  }

  /**
   * @param {Appearance} [appearance]
   * @returns {EffectiveTheme}
   */
  effectiveTheme(appearance = this.store.value.appearance) {
    return appearance.theme === 'system' ? this.systemTheme() : appearance.theme
  }

  /** @returns {AppearanceSnapshot} */
  snapshot() {
    const appearance = { ...this.store.value.appearance }
    return {
      appearance,
      effectiveTheme: this.effectiveTheme(appearance),
      systemTheme: this.systemTheme(),
    }
  }

  /**
   * Read the saved appearance. When the preferences file exists but could not be
   * read at startup, one more read is attempted: if it now succeeds the real
   * values come back, the group is confirmed writable and the renderer can
   * refresh its preview; if it still fails the reply is `ok: false` so the
   * renderer keeps showing the defaults without treating them as saved values.
   *
   * @returns {{ ok: true } & AppearanceSnapshot | { ok: false, reason: string } & AppearanceSnapshot}
   */
  read() {
    if (this.store.unreadable && typeof this.store.reload === 'function') {
      this.store.reload()
    }
    if (this.store.unreadable) {
      return { ok: false, reason: '偏好配置暂时无法读取，外观设置将使用默认外观。', ...this.snapshot() }
    }
    // The real group is in memory now: this group may be written again.
    if (typeof this.store.confirmGroup === 'function') this.store.confirmGroup('appearance')
    const snapshot = this.snapshot()
    // A window launched while the file was unreadable was painted with the
    // default theme. Now that the real theme is known, repaint the native
    // surface and the Windows title bar through the same path a write uses.
    if (snapshot.effectiveTheme !== this.appliedTheme) this.publish(snapshot)
    return { ok: true, ...snapshot }
  }

  start() {
    if (this.listening) return
    this.listening = true
    this.nativeTheme.on('updated', this.handleNativeThemeUpdated)
  }

  dispose() {
    if (!this.listening) return
    this.listening = false
    this.nativeTheme.removeListener('updated', this.handleNativeThemeUpdated)
  }

  handleNativeThemeUpdated() {
    // An explicit theme wins over the system preference: only `system` mode
    // needs to notify the renderer and repaint the window overlay.
    if (this.store.value.appearance.theme !== 'system') return
    // A push must never hand the renderer a group it is not allowed to save. If
    // the file was unreadable at startup, a reload triggered by another group
    // can already have put the real `system` value in memory while the renderer
    // still shows the defaults; publishing now would unlock the controls (and
    // drop the retry entry) while `commit` keeps refusing the group. The group
    // becomes pushable again only after `read()` confirmed it.
    if (typeof this.store.isStale === 'function' && this.store.isStale('appearance')) return
    this.publish(this.snapshot())
  }

  /**
   * Persist a complete appearance group. Unknown keys and invalid values are
   * rejected before touching disk; a failed write leaves the previous snapshot
   * in place and is reported as a failure instead of being published as saved.
   * A save that would push the preferences file past the read limit gets its own
   * reason, because the file would otherwise be unreadable after a restart.
   *
   * @param {unknown} input
   * @returns {{ ok: true } & AppearanceSnapshot | { ok: false, reason: string }}
   */
  update(input) {
    const parsed = parseAppearanceUpdate(input)
    if (parsed.ok === false) return { ok: false, reason: parsed.reason }
    try {
      this.store.saveAppearance(parsed.appearance)
    } catch (error) {
      if (isPreferencesTooLargeError(error)) {
        return { ok: false, reason: '外观设置保存后会让偏好配置超过 64 KiB 上限，未保存。' }
      }
      if (isPreferencesUnreadableError(error)) {
        return { ok: false, reason: '偏好配置暂时无法读取，外观设置未保存。请稍后重试。' }
      }
      if (isPreferencesStaleError(error)) {
        return { ok: false, reason: '外观设置来自旧的默认值，未保存。请重新打开设置后再修改。' }
      }
      return { ok: false, reason: '无法保存外观设置，请检查用户数据目录的写入权限后重试。' }
    }
    const snapshot = this.snapshot()
    this.publish(snapshot)
    return { ok: true, ...snapshot }
  }
}

module.exports = {
  WINDOW_THEME_COLORS,
  AppearanceService,
  applyWindowAppearance,
  titleBarOverlay,
  windowThemeColors,
}
