const fs = require('node:fs')
const path = require('node:path')

// Persistent application preferences live in their own `userData/preferences.json`.
// The file is deliberately separate from the repository, window bounds and update
// state: a preference write can fail on its own without affecting the workspace.
//
// Schema (0.6.12):
//   { "appearance": { "theme": "light" | "dark" | "system",
//                     "accent": "blue" | "teal" | "violet" },
//     "language":   { "locale": "zh-CN" | "en-US" | "system" },
//     "editor": { "kind": "system" | "vscode" | "idea" | "custom",
//                 "path": "" },
//     "diffReading": { "fontSize": 11 | 12 | 13 | 14 | 16,
//                      "wrap": false | true,
//                      "tabSize": 2 | 4 | 8 }}
//
// Loading is fault tolerant per group and per field: a missing or damaged file,
// an unknown value, or a damaged sibling group falls back to that group's default
// while keeping every other valid group. Writing is all-or-nothing and atomic,
// and replaces only the group being saved.
const MAX_FILE_BYTES = 64 * 1024
// A write that would exceed MAX_FILE_BYTES is refused with this code so the
// services can report "the preferences are too large" instead of blaming the
// user data folder's write permission.
const PREFERENCES_TOO_LARGE = 'PREFERENCES_TOO_LARGE'
const PREFERENCES_TOO_LARGE_MESSAGE = '偏好配置超过 64 KiB 上限，未保存。'
// An existing preferences file that cannot be read (an exclusive lock, denied
// access, or a file above the read limit). The
// in-memory value is only the defaults, so writing it back would destroy the
// real configuration; the store refuses every write until a reload succeeds.
const PREFERENCES_UNREADABLE = 'PREFERENCES_UNREADABLE'
const PREFERENCES_UNREADABLE_MESSAGE = '偏好配置暂时无法读取，未保存。'
// A group whose displayed value came from the defaults while the file was
// unreadable. Saving it back would replace the real group with those defaults,
// so the store refuses the whole-group write until the renderer has re-read the
// real value, even after the file itself becomes readable again.
const PREFERENCES_STALE = 'PREFERENCES_STALE'
const PREFERENCES_STALE_MESSAGE = '偏好配置已重新读取，请基于最新值再修改。'
// The four groups this build owns.
const OWNED_GROUPS = Object.freeze(['appearance', 'language', 'editor', 'diffReading'])
// Windows paths are limited to 32,767 characters by the platform. Keeping the
// stored value under that limit also keeps the preferences file bounded.
const MAX_EDITOR_PATH = 32767
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/

/**
 * @typedef {'light' | 'dark' | 'system'} AppearanceTheme
 * @typedef {'blue' | 'teal' | 'violet'} AppearanceAccent
 * @typedef {{ theme: AppearanceTheme, accent: AppearanceAccent }} Appearance
 * @typedef {'zh-CN' | 'en-US' | 'system'} LanguageLocale
 * @typedef {{ locale: LanguageLocale }} Language
 * @typedef {'system' | 'vscode' | 'idea' | 'custom'} EditorKind
 * @typedef {{ kind: EditorKind, path: string }} EditorPreference
 * @typedef {11 | 12 | 13 | 14 | 16} DiffFontSize
 * @typedef {2 | 4 | 8} DiffTabSize
 * @typedef {{ fontSize: DiffFontSize, wrap: boolean, tabSize: DiffTabSize }} DiffReading
 * @typedef {Record<string, unknown> & { appearance: Appearance, language: Language, editor: EditorPreference, diffReading: DiffReading }} PreferencesValue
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

/** @type {EditorPreference} */
const DEFAULT_EDITOR = Object.freeze({ kind: 'system', path: '' })
/** @type {readonly EditorKind[]} */
const EDITOR_KINDS = Object.freeze(['system', 'vscode', 'idea', 'custom'])

// The diff reading group only changes how an existing diff is laid out. Its
// defaults reproduce the display that shipped before this group existed:
// 12px code (--font-diff), no wrapping (every row keeps its own line) and the
// browser's default 8-column tabs. Nothing here touches the patch, the hunk
// locators or the line indexes.
/** @type {DiffReading} */
const DEFAULT_DIFF_READING = Object.freeze({ fontSize: 12, wrap: false, tabSize: 8 })
/** @type {readonly DiffFontSize[]} */
const DIFF_FONT_SIZES = Object.freeze([11, 12, 13, 14, 16])
/** @type {readonly DiffTabSize[]} */
const DIFF_TAB_SIZES = Object.freeze([2, 4, 8])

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
 * @returns {value is EditorKind}
 */
function isEditorKind(value) {
  return typeof value === 'string' && EDITOR_KINDS.some((kind) => kind === value)
}

/**
 * An editor path must be absolute and must not contain control characters. The
 * store deliberately does not require the file to exist yet: a program on a
 * temporarily disconnected drive should not be erased from the preferences file.
 *
 * @param {unknown} value
 * @returns {value is string}
 */
function isAbsoluteEditorPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_EDITOR_PATH) return false
  if (CONTROL_CHARACTER.test(value)) return false
  if (path.isAbsolute(value)) return true
  // Accept both Windows absolute forms even when the store runs under a POSIX
  // test runner: `C:\…` and UNC `\\server\share\…`.
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\/.test(value)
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
 * Read the editor group from disk. A custom editor without a usable absolute
 * path falls back to the system default instead of leaving the app pointing at
 * an executable it cannot ever launch.
 *
 * @param {unknown} value
 * @returns {EditorPreference}
 */
function normalizeStoredEditor(value) {
  if (!isPlainObject(value) || !isEditorKind(value.kind)) return { ...DEFAULT_EDITOR }
  if (value.kind === 'custom') {
    return isAbsoluteEditorPath(value.path) ? { kind: 'custom', path: value.path } : { ...DEFAULT_EDITOR }
  }
  // A path only belongs to the custom choice. A stale path next to a built-in
  // choice must not be interpreted as an executable to run.
  return { kind: value.kind, path: '' }
}

/**
 * Read a language group from disk. The group owns exactly one field; an
 * unknown key or value falls back to the default locale without touching the
 * appearance or editor groups.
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
 * @param {unknown} value
 * @returns {value is DiffFontSize}
 */
function isDiffFontSize(value) {
  return DIFF_FONT_SIZES.some((size) => size === value)
}

/**
 * @param {unknown} value
 * @returns {value is DiffTabSize}
 */
function isDiffTabSize(value) {
  return DIFF_TAB_SIZES.some((size) => size === value)
}

/**
 * Read the diff reading group from disk, falling back one field at a time. A
 * preferences file written before this group existed has no such group at all,
 * so all three fields keep their defaults; a file with one damaged field keeps
 * the other two.
 *
 * @param {unknown} value
 * @returns {DiffReading}
 */
function normalizeStoredDiffReading(value) {
  const diffReading = isPlainObject(value) ? value : /** @type {Record<string, unknown>} */ ({})
  return {
    fontSize: isDiffFontSize(diffReading.fontSize) ? diffReading.fontSize : DEFAULT_DIFF_READING.fontSize,
    wrap: typeof diffReading.wrap === 'boolean' ? diffReading.wrap : DEFAULT_DIFF_READING.wrap,
    tabSize: isDiffTabSize(diffReading.tabSize) ? diffReading.tabSize : DEFAULT_DIFF_READING.tabSize,
  }
}

/**
 * Validate a complete diff reading update from the renderer. As with the other
 * groups, a partial group, an unknown key or an unsupported value is rejected
 * instead of being coerced; `wrap` must be a real boolean so the string
 * "false" cannot silently read as true.
 *
 * @param {unknown} value
 * @returns {{ ok: true, diffReading: DiffReading } | { ok: false, reason: string }}
 */
function parseDiffReadingUpdate(value) {
  if (!isPlainObject(value)) {
    return { ok: false, reason: 'Diff 阅读设置必须是包含字号、自动换行和 Tab 宽度的对象。' }
  }
  const keys = Object.keys(value)
  if (keys.some((key) => key !== 'fontSize' && key !== 'wrap' && key !== 'tabSize')) {
    return { ok: false, reason: 'Diff 阅读设置包含未知字段，未保存。' }
  }
  for (const key of ['fontSize', 'wrap', 'tabSize']) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      return { ok: false, reason: 'Diff 阅读设置必须同时包含字号、自动换行和 Tab 宽度。' }
    }
  }
  if (!isDiffFontSize(value.fontSize)) {
    return { ok: false, reason: 'Diff 字号只能是 11、12、13、14 或 16 像素。' }
  }
  if (typeof value.wrap !== 'boolean') {
    return { ok: false, reason: '自动换行只能是开启或关闭。' }
  }
  if (!isDiffTabSize(value.tabSize)) {
    return { ok: false, reason: 'Tab 宽度只能是 2、4 或 8。' }
  }
  return { ok: true, diffReading: { fontSize: value.fontSize, wrap: value.wrap, tabSize: value.tabSize } }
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
 * Validate one complete editor group. Unknown keys, a missing path, a path on a
 * built-in editor and a relative custom path are rejected rather than coerced.
 *
 * @param {unknown} value
 * @returns {{ ok: true, editor: EditorPreference } | { ok: false, reason: string }}
 */
function parseEditorUpdate(value) {
  if (!isPlainObject(value)) {
    return { ok: false, reason: '编辑器设置必须是包含类型和程序路径的对象。' }
  }
  const keys = Object.keys(value)
  if (keys.some((key) => key !== 'kind' && key !== 'path')) {
    return { ok: false, reason: '编辑器设置包含未知字段，未保存。' }
  }
  if (!Object.prototype.hasOwnProperty.call(value, 'kind') || !Object.prototype.hasOwnProperty.call(value, 'path')) {
    return { ok: false, reason: '编辑器设置必须同时包含类型和程序路径。' }
  }
  if (!isEditorKind(value.kind)) {
    return { ok: false, reason: '编辑器类型只能是系统默认、VS Code、IntelliJ IDEA 或手选程序。' }
  }
  if (typeof value.path !== 'string' || value.path.length > MAX_EDITOR_PATH || CONTROL_CHARACTER.test(value.path)) {
    return { ok: false, reason: '编辑器程序路径无效，未保存。' }
  }
  if (value.kind !== 'custom') {
    if (value.path !== '') return { ok: false, reason: '只有手选程序可以保存自定义路径。' }
    return { ok: true, editor: { kind: value.kind, path: '' } }
  }
  if (!isAbsoluteEditorPath(value.path)) {
    return { ok: false, reason: '手选编辑器必须提供程序的绝对路径。' }
  }
  return { ok: true, editor: { kind: 'custom', path: value.path } }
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
    // True when the file exists but could not be read (EBUSY/EACCES/…). While
    // it is set, `value` only holds defaults and must never be written back.
    this.unreadable = false
    // Owned groups whose current in-memory value is a default that stands in for
    // a real value we could not read. Cleared one group at a time once the real
    // value has been read back into the renderer (see `confirmGroup`).
    /** @type {Set<string>} */
    this.staleGroups = new Set()
    this.value = this.load()
  }

  /** @returns {PreferencesValue} */
  load() {
    const defaults = () => ({
      appearance: { ...DEFAULT_APPEARANCE },
      language: { ...DEFAULT_LANGUAGE },
      editor: { ...DEFAULT_EDITOR },
      diffReading: { ...DEFAULT_DIFF_READING },
    })
    this.unreadable = false
    let raw
    try {
      if (fs.statSync(this.file).size > MAX_FILE_BYTES) {
        throw new Error(PREFERENCES_TOO_LARGE_MESSAGE)
      }
      raw = fs.readFileSync(this.file, 'utf8')
    } catch (error) {
      // A missing file is a normal first start: the defaults become the real
      // configuration and may be saved. Any other failure means a file exists
      // that we cannot read right now, so keep the defaults for display only.
      if (!isMissingFileError(error)) {
        this.unreadable = true
        // Every owned group is now showing a default in place of an unknown
        // saved value.
        this.staleGroups = new Set(OWNED_GROUPS)
      }
      return defaults()
    }
    try {
      const saved = JSON.parse(raw)
      if (!isPlainObject(saved)) {
        return defaults()
      }
      // Keep sibling preference groups written by newer builds. This version
      // does not understand them, but saving one owned group must not erase them.
      /** @type {Record<string, unknown>} */
      const siblings = {}
      for (const [key, value] of Object.entries(saved)) {
        if (!OWNED_GROUPS.includes(key)) siblings[key] = value
      }
      return {
        ...siblings,
        appearance: normalizeStoredAppearance(saved.appearance),
        language: normalizeStoredLanguage(saved.language),
        editor: normalizeStoredEditor(saved.editor),
        diffReading: normalizeStoredDiffReading(saved.diffReading),
      }
    } catch {
      // A damaged file must not block launch; its groups fall back one by one
      // and the next save replaces it, as before.
      return defaults()
    }
  }

  /**
   * Try to read the file again after a transient failure. Used when the settings
   * surface retries, and before any write is accepted while unreadable.
   *
   * A successful read clears `unreadable` and refreshes `value` with the real
   * configuration, but the stale-group marks stay: the renderer still holds the
   * old defaults until it reads again, so a write built from those defaults must
   * keep being refused.
   *
   * @returns {{ ok: boolean, value: PreferencesValue }}
   */
  reload() {
    const stale = new Set(this.staleGroups)
    this.value = this.load()
    // `load()` rebuilt `staleGroups` from the file state; keep the marks that
    // were already there so a reload cannot silently re-authorize a stale group.
    this.staleGroups = this.unreadable ? new Set(OWNED_GROUPS) : stale
    return { ok: !this.unreadable, value: this.value }
  }

  /**
   * True when a group is still showing a default in place of an unknown value.
   *
   * @param {string} group
   * @returns {boolean}
   */
  isStale(group) {
    return this.staleGroups.has(group)
  }

  /**
   * Mark a group as refreshed: the caller has read the real value back and may
   * now write it. Called by a service's `read()` after it returns real values.
   *
   * @param {string} group
   * @returns {void}
   */
  confirmGroup(group) {
    this.staleGroups.delete(group)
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
    this.commit('appearance', parsed.appearance)
    return { ...this.value.appearance }
  }

  /**
   * Persist a complete editor group. Only `editor` is replaced; appearance,
   * language and any sibling groups written by another build survive.
   *
   * @param {EditorPreference} editor
   * @returns {EditorPreference}
   */
  saveEditor(editor) {
    const parsed = parseEditorUpdate(editor)
    if (parsed.ok === false) throw new Error(parsed.reason)
    this.commit('editor', parsed.editor)
    return { ...this.value.editor }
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
    this.commit('language', parsed.language)
    return { ...this.value.language }
  }

  /**
   * Persist a complete diff reading group. Only the reading layout is stored:
   * the patch, the hunk locators and the line indexes never pass through here.
   *
   * @param {DiffReading} diffReading
   * @returns {DiffReading}
   */
  saveDiffReading(diffReading) {
    const parsed = parseDiffReadingUpdate(diffReading)
    if (parsed.ok === false) throw new Error(parsed.reason)
    this.commit('diffReading', parsed.diffReading)
    return { ...this.value.diffReading }
  }

  /**
   * Replace only the named group. Sibling groups (the other owned groups and
   * anything written by a newer build) survive every save, in memory and on disk.
   *
   * While the file is unreadable the in-memory value is only the defaults, so a
   * save would erase the real configuration. The store therefore tries one more
   * read first: if it succeeds, the new group is merged onto the real values; if
   * it still fails, the save is refused and nothing is written.
   *
   * A group that was showing a default in place of an unknown value stays
   * refused even after the file becomes readable: the caller's value was built
   * from that default, so writing it would still replace the real group. The
   * group is only writable again after its service read the real value back.
   *
   * @param {'appearance' | 'language' | 'editor' | 'diffReading'} group
   * @param {Appearance | Language | EditorPreference | DiffReading} value
   */
  commit(group, value) {
    if (this.unreadable) {
      const restored = this.reload()
      if (!restored.ok) {
        const error = new Error(PREFERENCES_UNREADABLE_MESSAGE)
        // @ts-expect-error 自定义错误码：服务层据此说明「配置暂时读不到」。
        error.code = PREFERENCES_UNREADABLE
        throw error
      }
    }
    if (this.staleGroups.has(group)) {
      const error = new Error(PREFERENCES_STALE_MESSAGE)
      // @ts-expect-error 自定义错误码：服务层据此要求界面先重新读取。
      error.code = PREFERENCES_STALE
      throw error
    }
    /** @type {PreferencesValue} */
    const next = { ...this.value, [group]: { ...value } }
    this.write(next)
  }

  /**
   * @param {PreferencesValue} next
   * @returns {void}
   */
  write(next) {
    const temporary = `${this.file}.tmp`
    // The read path refuses a file above MAX_FILE_BYTES, so the write path must
    // refuse it too: otherwise a save could succeed and then be unreadable after
    // a restart (the reader would silently fall back to the defaults). The check
    // is on the serialized UTF-8 byte count, which is what `statSync().size`
    // reports, and it runs before the temporary file is created so a rejected
    // write leaves both the file and the in-memory snapshot untouched.
    const serialized = JSON.stringify(next)
    const bytes = Buffer.byteLength(serialized, 'utf8')
    if (bytes > MAX_FILE_BYTES) {
      const error = new Error(PREFERENCES_TOO_LARGE_MESSAGE)
      // @ts-expect-error 自定义错误码：服务层据此给出「配置超限」而不是「写入权限」的提示。
      error.code = PREFERENCES_TOO_LARGE
      throw error
    }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(temporary, serialized, { encoding: 'utf8', mode: 0o600 })
      fs.renameSync(temporary, this.file)
    } catch (error) {
      try { fs.rmSync(temporary, { force: true }) } catch { /* best-effort temp cleanup */ }
      throw error
    }
    this.value = next
  }
}

/**
 * True when a failed save was refused because the serialized preferences would
 * exceed the read limit. Services use this to report the real cause.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
function isPreferencesTooLargeError(error) {
  return Boolean(error) && typeof error === 'object' && /** @type {any} */ (error).code === PREFERENCES_TOO_LARGE
}

/**
 * True when a save was refused because the existing preferences file could not
 * be read (so writing the defaults would destroy it).
 *
 * @param {unknown} error
 * @returns {boolean}
 */
function isPreferencesUnreadableError(error) {
  return Boolean(error) && typeof error === 'object' && /** @type {any} */ (error).code === PREFERENCES_UNREADABLE
}

/**
 * True when a save was refused because the caller's group was still built from
 * the defaults that stood in for an unreadable file.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
function isPreferencesStaleError(error) {
  return Boolean(error) && typeof error === 'object' && /** @type {any} */ (error).code === PREFERENCES_STALE
}

/**
 * A missing file is a normal first start; everything else (EBUSY from an
 * exclusive Windows lock, EACCES, EPERM, EMFILE, …) means a file exists that we
 * cannot read right now.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
function isMissingFileError(error) {
  return Boolean(error) && typeof error === 'object' && /** @type {any} */ (error).code === 'ENOENT'
}

module.exports = {
  DEFAULT_APPEARANCE,
  DEFAULT_LANGUAGE,
  APPEARANCE_THEMES,
  APPEARANCE_ACCENTS,
  LANGUAGE_LOCALES,
  DEFAULT_EDITOR,
  EDITOR_KINDS,
  DEFAULT_DIFF_READING,
  DIFF_FONT_SIZES,
  DIFF_TAB_SIZES,
  MAX_FILE_BYTES,
  OWNED_GROUPS,
  PREFERENCES_TOO_LARGE,
  PREFERENCES_TOO_LARGE_MESSAGE,
  PREFERENCES_UNREADABLE,
  PREFERENCES_UNREADABLE_MESSAGE,
  PREFERENCES_STALE,
  PREFERENCES_STALE_MESSAGE,
  PreferencesStore,
  normalizeStoredAppearance,
  normalizeStoredLanguage,
  normalizeStoredEditor,
  normalizeStoredDiffReading,
  parseAppearanceUpdate,
  parseLanguageUpdate,
  parseEditorUpdate,
  parseDiffReadingUpdate,
  isAbsoluteEditorPath,
  isMissingFileError,
  isPreferencesTooLargeError,
  isPreferencesUnreadableError,
  isPreferencesStaleError,
}
