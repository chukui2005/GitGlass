const fs = require('node:fs')
const path = require('node:path')

// Persistent application preferences live in their own `userData/preferences.json`.
// The file is deliberately separate from the repository, window bounds and update
// state: a preference write can fail on its own without affecting the workspace.
//
// Schema (0.6.12):
//   { "appearance": { "theme": "light" | "dark" | "system",
//                     "accent": "blue" | "teal" | "violet" },
//     "language":   { "locale": "zh-CN" | "en-US" | "system" } }
//
// Loading is fault tolerant per group and per field: a missing or damaged file,
// an unknown value, or a damaged sibling group falls back to that group's
// default while keeping every other valid group. Writing is all-or-nothing and
// atomic, and replaces only the group being saved.
const MAX_FILE_BYTES = 64 * 1024

/**
 * @typedef {'light' | 'dark' | 'system'} AppearanceTheme
 * @typedef {'blue' | 'teal' | 'violet'} AppearanceAccent
 * @typedef {{ theme: AppearanceTheme, accent: AppearanceAccent }} Appearance
 * @typedef {'zh-CN' | 'en-US' | 'system'} LanguageLocale
 * @typedef {{ locale: LanguageLocale }} Language
 * @typedef {Record<string, unknown> & { appearance: Appearance, language: Language }} PreferencesValue
 */

/** @type {Appearance} */
const DEFAULT_APPEARANCE = Object.freeze({ theme: 'light', accent: 'blue' })
/** @type {Language} */
const DEFAULT_LANGUAGE = Object.freeze({ locale: 'zh-CN' })
/** @type {readonly AppearanceTheme[]} */
const APPEARANCE_THEMES = Object.freeze(['light', 'dark', 'system'])
/** @type {readonly AppearanceAccent[]} */
const APPEARANCE_ACCENTS = Object.freeze(['blue', 'teal', 'violet'])
/** @type {readonly LanguageLocale[]} */
const LANGUAGE_LOCALES = Object.freeze(['zh-CN', 'en-US', 'system'])

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @returns {value is AppearanceTheme}
 */
function isTheme(value) {
  return typeof value === 'string' && APPEARANCE_THEMES.some((theme) => theme === value)
}

/**
 * @param {unknown} value
 * @returns {value is AppearanceAccent}
 */
function isAccent(value) {
  return typeof value === 'string' && APPEARANCE_ACCENTS.some((accent) => accent === value)
}

/**
 * @param {unknown} value
 * @returns {value is LanguageLocale}
 */
function isLanguageLocale(value) {
  return typeof value === 'string' && LANGUAGE_LOCALES.some((locale) => locale === value)
}

/**
 * Read an appearance object from disk, falling back one field at a time.
 * Unknown keys are ignored; only the two fields this version owns are kept.
 *
 * @param {unknown} value
 * @returns {Appearance}
 */
function normalizeStoredAppearance(value) {
  const appearance = isPlainObject(value) ? value : /** @type {Record<string, unknown>} */ ({})
  return {
    theme: isTheme(appearance.theme) ? appearance.theme : DEFAULT_APPEARANCE.theme,
    accent: isAccent(appearance.accent) ? appearance.accent : DEFAULT_APPEARANCE.accent,
  }
}

/**
 * Validate a complete appearance update from the renderer. Unknown keys,
 * missing fields, non-strings and unsupported values are rejected instead of
 * being silently coerced. A controlled delta API is deliberately not exposed
 * until a feature actually needs it.
 *
 * @param {unknown} value
 * @returns {{ ok: true, appearance: Appearance } | { ok: false, reason: string }}
 */
function parseAppearanceUpdate(value) {
  if (!isPlainObject(value)) {
    return { ok: false, reason: '外观设置必须是包含主题和强调色的对象。' }
  }
  const keys = Object.keys(value)
  if (keys.some((key) => key !== 'theme' && key !== 'accent')) {
    return { ok: false, reason: '外观设置包含未知字段，未保存。' }
  }
  if (!Object.prototype.hasOwnProperty.call(value, 'theme') || !Object.prototype.hasOwnProperty.call(value, 'accent')) {
    return { ok: false, reason: '外观设置必须同时包含主题和强调色。' }
  }
  const theme = value.theme
  const accent = value.accent
  if (!isTheme(theme)) {
    return { ok: false, reason: '主题只能是浅色、深色或跟随系统。' }
  }
  if (!isAccent(accent)) {
    return { ok: false, reason: '强调色只能是蓝色、青色或紫色。' }
  }
  return { ok: true, appearance: { theme, accent } }
}

/**
 * Read a language group from disk. The group owns exactly one field; an
 * unknown key or value falls back to the default locale without touching the
 * appearance group.
 *
 * @param {unknown} value
 * @returns {Language}
 */
function normalizeStoredLanguage(value) {
  const language = isPlainObject(value) ? value : /** @type {Record<string, unknown>} */ ({})
  return {
    locale: isLanguageLocale(language.locale) ? language.locale : DEFAULT_LANGUAGE.locale,
  }
}

/**
 * Validate a complete language update from the renderer. The language group is
 * deliberately strict: a string shortcut, a nested locale, unknown keys,
 * missing fields and unsupported values are all rejected instead of coerced.
 *
 * @param {unknown} value
 * @returns {{ ok: true, language: Language } | { ok: false, reason: string }}
 */
function parseLanguageUpdate(value) {
  if (!isPlainObject(value)) {
    return { ok: false, reason: '语言设置必须是包含 locale 的对象。' }
  }
  const keys = Object.keys(value)
  if (keys.some((key) => key !== 'locale')) {
    return { ok: false, reason: '语言设置包含未知字段，未保存。' }
  }
  if (!Object.prototype.hasOwnProperty.call(value, 'locale')) {
    return { ok: false, reason: '语言设置必须包含 locale。' }
  }
  if (!isLanguageLocale(value.locale)) {
    return { ok: false, reason: '界面语言只能是简体中文、English 或跟随系统。' }
  }
  return { ok: true, language: { locale: value.locale } }
}

class PreferencesStore {
  /** @param {string} file absolute path under Electron's userData directory */
  constructor(file) {
    this.file = file
    this.value = this.load()
  }

  /** @returns {PreferencesValue} */
  load() {
    try {
      if (fs.statSync(this.file).size > MAX_FILE_BYTES) {
        return { appearance: { ...DEFAULT_APPEARANCE }, language: { ...DEFAULT_LANGUAGE } }
      }
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (!isPlainObject(saved)) {
        return { appearance: { ...DEFAULT_APPEARANCE }, language: { ...DEFAULT_LANGUAGE } }
      }
      // Keep sibling preference groups written by newer builds. This version
      // does not understand them, but saving one group must not erase them.
      /** @type {Record<string, unknown>} */
      const siblings = {}
      for (const [key, value] of Object.entries(saved)) {
        if (key !== 'appearance' && key !== 'language') siblings[key] = value
      }
      return {
        ...siblings,
        appearance: normalizeStoredAppearance(saved.appearance),
        language: normalizeStoredLanguage(saved.language),
      }
    } catch {
      // A missing, oversized or damaged preferences file must not block launch.
      return { appearance: { ...DEFAULT_APPEARANCE }, language: { ...DEFAULT_LANGUAGE } }
    }
  }

  /**
   * Persist a complete appearance group. The in-memory value changes only
   * after the atomic rename succeeds, so a failed write can never be reported
   * as saved.
   *
   * @param {Appearance} appearance
   * @returns {Appearance}
   */
  saveAppearance(appearance) {
    const parsed = parseAppearanceUpdate(appearance)
    if (parsed.ok === false) throw new Error(parsed.reason)
    // Replace only this group; sibling groups (language, editor, …) survive
    // even when written by a newer build this one does not understand.
    /** @type {PreferencesValue} */
    const next = { ...this.value, appearance: { ...parsed.appearance } }
    this.write(next)
    return { ...next.appearance }
  }

  /**
   * Persist a complete language group. As with appearance, the in-memory value
   * changes only after the atomic rename succeeds, so a failed write is never
   * reported as saved and a restart still sees the previous locale.
   *
   * @param {Language} language
   * @returns {Language}
   */
  saveLanguage(language) {
    const parsed = parseLanguageUpdate(language)
    if (parsed.ok === false) throw new Error(parsed.reason)
    /** @type {PreferencesValue} */
    const next = { ...this.value, language: { ...parsed.language } }
    this.write(next)
    return { ...next.language }
  }

  /**
   * @param {PreferencesValue} next
   * @returns {void}
   */
  write(next) {
    const temporary = `${this.file}.tmp`
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(temporary, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 })
      fs.renameSync(temporary, this.file)
    } catch (error) {
      try { fs.rmSync(temporary, { force: true }) } catch { /* best-effort temp cleanup */ }
      throw error
    }
    this.value = next
  }
}

module.exports = {
  DEFAULT_APPEARANCE,
  DEFAULT_LANGUAGE,
  APPEARANCE_THEMES,
  APPEARANCE_ACCENTS,
  LANGUAGE_LOCALES,
  PreferencesStore,
  normalizeStoredAppearance,
  normalizeStoredLanguage,
  parseAppearanceUpdate,
  parseLanguageUpdate,
}
