const { DEFAULT_LANGUAGE, isPreferencesTooLargeError, isPreferencesUnreadableError, parseLanguageUpdate } = require('./preferences-store.cjs')

/**
 * @typedef {'zh-CN' | 'en-US' | 'system'} LanguageLocale
 * @typedef {{ locale: LanguageLocale }} Language
 * @typedef {'zh-CN' | 'en-US'} EffectiveLanguage
 * @typedef {{ language: Language, effectiveLanguage: EffectiveLanguage, systemLanguage: EffectiveLanguage }} LanguageSnapshot
 * @typedef {object} PreferencesStoreLike
 * @property {{ language: Language }} value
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

  /** @returns {{ ok: true } & LanguageSnapshot} */
  read() {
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
