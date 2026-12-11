const {
  DEFAULT_LANGUAGE,
  isPreferencesStaleError,
  isPreferencesTooLargeError,
  isPreferencesUnreadableError,
  parseLanguageUpdate,
} = require('./preferences-store.cjs')

/**
 * @typedef {'zh-CN' | 'en-US' | 'system'} LanguageLocale
 * @typedef {{ locale: LanguageLocale }} Language
 * @typedef {'zh-CN' | 'en-US'} EffectiveLanguage
 * @typedef {{ language: Language, effectiveLanguage: EffectiveLanguage, systemLanguage: EffectiveLanguage }} LanguageSnapshot
 * @typedef {object} PreferencesStoreLike
 * @property {{ language: Language }} value
 * @property {boolean} [unreadable] 文件存在但暂时读不到时为 true
 * @property {() => { ok: boolean }} [reload] 重新读取磁盘配置
 * @property {(group: string) => void} [confirmGroup] 标记该组已读回真实值
 * @property {(language: Language) => Language} saveLanguage
 */

// The UI ships exactly two translations. Any system locale whose language is
// Chinese resolves to Simplified Chinese; every other locale resolves to
// English. This is deliberately a pure function so the main process, tests and
// the renderer's preview all agree on the fallback.
const SUPPORTED_LANGUAGES = Object.freeze(['zh-CN', 'en-US'])
const LANGUAGE_MODES = Object.freeze(['zh-CN', 'en-US', 'system'])

/**
 * @param {unknown} locale
 * @returns {EffectiveLanguage}
 */
function resolveSystemLanguage(locale) {
  const value = Array.isArray(locale) ? locale.find((entry) => typeof entry === 'string') : locale
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return text.startsWith('zh') ? 'zh-CN' : 'en-US'
}

class LanguageService {
  /**
   * @param {object} options
   * @param {PreferencesStoreLike} options.store
   * @param {() => string | string[]} [options.getSystemLocale]
   * @param {(snapshot: LanguageSnapshot) => void} [options.onChange]
   */
  constructor({ store, getSystemLocale = () => 'zh-CN', onChange = () => {} }) {
    this.store = store
    this.getSystemLocale = getSystemLocale
    this.onChange = onChange
  }

  /** @returns {EffectiveLanguage} */
  systemLanguage() {
    try {
      return resolveSystemLanguage(this.getSystemLocale())
    } catch {
      // A missing locale must never block the settings surface or launch.
      return 'zh-CN'
    }
  }

  /**
   * @param {Language} [language]
   * @returns {EffectiveLanguage}
   */
  effectiveLanguage(language = this.store.value.language) {
    if (language?.locale === 'zh-CN' || language?.locale === 'en-US') return language.locale
    return this.systemLanguage()
  }

  /** @returns {LanguageSnapshot} */
  snapshot() {
    const language = { ...(this.store.value.language || DEFAULT_LANGUAGE) }
    return {
      language,
      effectiveLanguage: this.effectiveLanguage(language),
      systemLanguage: this.systemLanguage(),
    }
  }

  /**
   * Read the saved language. A temporarily unreadable preferences file reports
   * `ok: false` with the default snapshot, so the renderer keeps showing the
   * default locale without treating it as the saved choice.
   *
   * @returns {{ ok: true } & LanguageSnapshot | { ok: false, reason: string } & LanguageSnapshot}
   */
  read() {
    if (this.store.unreadable && typeof this.store.reload === 'function') {
      this.store.reload()
    }
    if (this.store.unreadable) {
      return { ok: false, reason: '偏好配置暂时无法读取，界面语言将使用默认值。', ...this.snapshot() }
    }
    if (typeof this.store.confirmGroup === 'function') this.store.confirmGroup('language')
    return { ok: true, ...this.snapshot() }
  }

  /**
   * Persist a complete language group. Invalid input is rejected before disk;
   * a failed write keeps the previous snapshot and is reported as failure.
   *
   * @param {unknown} input
   * @returns {{ ok: true } & LanguageSnapshot | { ok: false, reason: string }}
   */
  update(input) {
    const parsed = parseLanguageUpdate(input)
    if (parsed.ok === false) return { ok: false, reason: parsed.reason }
    try {
      this.store.saveLanguage(parsed.language)
    } catch (error) {
      if (isPreferencesTooLargeError(error)) {
        return { ok: false, reason: '语言设置保存后会让偏好配置超过 64 KiB 上限，未保存。' }
      }
      if (isPreferencesUnreadableError(error)) {
        return { ok: false, reason: '偏好配置暂时无法读取，语言设置未保存。请稍后重试。' }
      }
      if (isPreferencesStaleError(error)) {
        return { ok: false, reason: '语言设置来自旧的默认值，未保存。请重新打开设置后再修改。' }
      }
      return { ok: false, reason: '无法保存语言设置，请检查用户数据目录的写入权限后重试。' }
    }
    const snapshot = this.snapshot()
    this.onChange(snapshot)
    return { ok: true, ...snapshot }
  }

  /**
   * Re-resolve the operating-system locale. Only `system` mode needs to notify
   * the renderer; an explicit zh-CN/en-US choice always wins.
   *
   * @returns {boolean} whether subscribers were notified
   */
  refreshSystemLanguage() {
    if (this.store.value.language?.locale !== 'system') return false
    this.onChange(this.snapshot())
    return true
  }
}

module.exports = {
  DEFAULT_LANGUAGE,
  LANGUAGE_MODES,
  LANGUAGE_LOCALES: LANGUAGE_MODES,
  SUPPORTED_LANGUAGES,
  LanguageService,
  resolveSystemLanguage,
  // Alias for callers that name the input after what it is (a system locale).
  resolveSystemLocale: resolveSystemLanguage,
}
