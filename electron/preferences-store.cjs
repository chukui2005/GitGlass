const fs = require('node:fs')
const path = require('node:path')

// Persistent application preferences live in their own `userData/preferences.json`.
// The file is deliberately separate from the repository, window bounds and update
// state: a preference write can fail on its own without affecting the workspace.
//
// Schema (0.6.12, first feature):
//   { "appearance": { "theme": "light" | "dark" | "system",
//                     "accent": "blue" | "teal" | "violet" } }
//
// Loading is fault tolerant per field: a missing or damaged file, an unknown
// value, or a damaged sibling field falls back to that field's default while
// keeping every other valid field. Writing is all-or-nothing and atomic.
const MAX_FILE_BYTES = 64 * 1024

/**
 * @typedef {'light' | 'dark' | 'system'} AppearanceTheme
 * @typedef {'blue' | 'teal' | 'violet'} AppearanceAccent
 * @typedef {{ theme: AppearanceTheme, accent: AppearanceAccent }} Appearance
 * @typedef {Record<string, unknown> & { appearance: Appearance }} PreferencesValue
 */

/** @type {Appearance} */
const DEFAULT_APPEARANCE = Object.freeze({ theme: 'light', accent: 'blue' })
/** @type {readonly AppearanceTheme[]} */
const APPEARANCE_THEMES = Object.freeze(['light', 'dark', 'system'])
/** @type {readonly AppearanceAccent[]} */
const APPEARANCE_ACCENTS = Object.freeze(['blue', 'teal', 'violet'])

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
        return { appearance: { ...DEFAULT_APPEARANCE } }
      }
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (!isPlainObject(saved)) {
        return { appearance: { ...DEFAULT_APPEARANCE } }
      }
      // Keep sibling preference groups written by newer builds. This version
      // does not understand them, but saving appearance must not erase them.
      /** @type {Record<string, unknown>} */
      const siblings = {}
      for (const [key, value] of Object.entries(saved)) {
        if (key !== 'appearance') siblings[key] = value
      }
      return { ...siblings, appearance: normalizeStoredAppearance(saved.appearance) }
    } catch {
      // A missing, oversized or damaged preferences file must not block launch.
      return { appearance: { ...DEFAULT_APPEARANCE } }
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
    return { ...next.appearance }
  }
}

module.exports = {
  DEFAULT_APPEARANCE,
  APPEARANCE_THEMES,
  APPEARANCE_ACCENTS,
  PreferencesStore,
  normalizeStoredAppearance,
  parseAppearanceUpdate,
}
