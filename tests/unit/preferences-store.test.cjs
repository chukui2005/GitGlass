const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  DEFAULT_APPEARANCE,
  DEFAULT_DIFF_READING,
  DEFAULT_EDITOR,
  DEFAULT_LANGUAGE,
  MAX_FILE_BYTES,
  PreferencesStore,
  isPreferencesStaleError,
  isPreferencesTooLargeError,
  isPreferencesUnreadableError,
  normalizeStoredAppearance,
  normalizeStoredDiffReading,
  normalizeStoredEditor,
  normalizeStoredLanguage,
  parseAppearanceUpdate,
  parseDiffReadingUpdate,
  parseEditorUpdate,
  parseLanguageUpdate,
} = require('../../electron/preferences-store.cjs')

const directories = []
function temporaryDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-preferences-'))
  directories.push(directory)
  return directory
}

const customEditor = { kind: 'custom', path: 'C:\\Tools 工具\\编辑器.exe' }
const defaults = () => ({
  appearance: { ...DEFAULT_APPEARANCE },
  language: { ...DEFAULT_LANGUAGE },
  editor: { ...DEFAULT_EDITOR },
  diffReading: { ...DEFAULT_DIFF_READING },
})

afterEach(() => {
  while (directories.length) fs.rmSync(directories.pop(), { force: true, recursive: true })
})

describe('preferences.json appearance store', () => {
  it('starts from light/blue, zh-CN and the system editor on a missing file', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    const store = new PreferencesStore(file)
    expect(store.value).toEqual(defaults())
  })

  it('falls back per field for bad JSON, unknown values and damaged siblings', () => {
    const directory = temporaryDirectory()
    const file = path.join(directory, 'preferences.json')

    fs.writeFileSync(file, 'not json')
    expect(new PreferencesStore(file).value).toEqual(defaults())

    fs.writeFileSync(file, JSON.stringify({ appearance: { theme: 'dark', accent: 'chartreuse' }, language: { locale: 'en-US' } }))
    expect(new PreferencesStore(file).value).toEqual({
      appearance: { theme: 'dark', accent: 'blue' },
      language: { locale: 'en-US' },
      editor: { ...DEFAULT_EDITOR },
      diffReading: { ...DEFAULT_DIFF_READING },
    })

    fs.writeFileSync(file, JSON.stringify({ appearance: { theme: 42, accent: 'violet' }, editor: customEditor }))
    expect(new PreferencesStore(file).value).toEqual({
      appearance: { theme: 'light', accent: 'violet' },
      language: { ...DEFAULT_LANGUAGE },
      editor: customEditor,
      diffReading: { ...DEFAULT_DIFF_READING },
    })

    fs.writeFileSync(file, JSON.stringify({ appearance: 'dark' }))
    expect(new PreferencesStore(file).value).toEqual(defaults())

    fs.writeFileSync(file, JSON.stringify({ appearance: 'dark', language: ['en-US'], editor: 'code' }))
    expect(new PreferencesStore(file).value).toEqual(defaults())
  })

  it('ignores an oversized file instead of blocking launch', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    fs.writeFileSync(file, 'x'.repeat(65 * 1024))
    expect(new PreferencesStore(file).value).toEqual(defaults())
  })

  it('accepts only a complete known appearance group', () => {
    expect(parseAppearanceUpdate({ theme: 'system', accent: 'teal' })).toEqual({
      ok: true,
      appearance: { theme: 'system', accent: 'teal' },
    })
    for (const input of [
      null,
      [],
      {},
      { theme: 'dark' },
      { accent: 'blue' },
      { theme: 'sepia', accent: 'blue' },
      { theme: 'dark', accent: 'pink' },
      { theme: 'dark', accent: 'blue', extra: true },
      { theme: true, accent: 'blue' },
    ]) {
      expect(parseAppearanceUpdate(input).ok).toBe(false)
    }
  })

  it('normalizes stored values field by field', () => {
    expect(normalizeStoredAppearance({ theme: 'system', accent: 'teal' })).toEqual({ theme: 'system', accent: 'teal' })
    expect(normalizeStoredAppearance({ theme: 'unknown', accent: 'violet' })).toEqual({ theme: 'light', accent: 'violet' })
  })

  it('persists atomically and reloads every group after a restart', () => {
    const directory = temporaryDirectory()
    const file = path.join(directory, 'nested', 'preferences.json')
    const store = new PreferencesStore(file)
    store.saveAppearance({ theme: 'dark', accent: 'teal' })
    store.saveEditor(customEditor)
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'zh-CN' },
      editor: customEditor,
      diffReading: { ...DEFAULT_DIFF_READING },
    })
    const restarted = new PreferencesStore(file)
    expect(restarted.value).toEqual({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'zh-CN' },
      editor: customEditor,
      diffReading: { ...DEFAULT_DIFF_READING },
    })
  })

  it('replaces only one owned group and preserves the other groups', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    fs.writeFileSync(file, JSON.stringify({
      appearance: { theme: 'dark', accent: 'teal' },
      editor: customEditor,
      language: { locale: 'zh-CN' },
      updates: { automatic: false },
    }))
    const store = new PreferencesStore(file)
    store.saveAppearance({ theme: 'light', accent: 'violet' })

    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      appearance: { theme: 'light', accent: 'violet' },
      language: { locale: 'zh-CN' },
      editor: customEditor,
      diffReading: { ...DEFAULT_DIFF_READING },
      updates: { automatic: false },
    })

    store.saveEditor({ kind: 'idea', path: '' })
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      appearance: { theme: 'light', accent: 'violet' },
      language: { locale: 'zh-CN' },
      editor: { kind: 'idea', path: '' },
      diffReading: { ...DEFAULT_DIFF_READING },
      updates: { automatic: false },
    })
  })

  it('keeps memory and disk unchanged when the write fails', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    const store = new PreferencesStore(file)
    store.saveAppearance({ theme: 'dark', accent: 'teal' })

    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('access denied'), { code: 'EACCES' })
    })
    try {
      expect(() => store.saveAppearance({ theme: 'light', accent: 'blue' })).toThrow('access denied')
    } finally {
      rename.mockRestore()
    }

    const expected = {
      appearance: { theme: 'dark', accent: 'teal' },
      language: { ...DEFAULT_LANGUAGE },
      editor: { ...DEFAULT_EDITOR },
      diffReading: { ...DEFAULT_DIFF_READING },
    }
    expect(store.value).toEqual(expected)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(expected)
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    expect(new PreferencesStore(file).value).toEqual(expected)
  })
})

describe('preferences.json editor group', () => {
  it('accepts only a complete, known editor group', () => {
    expect(parseEditorUpdate({ kind: 'system', path: '' })).toEqual({ ok: true, editor: { kind: 'system', path: '' } })
    expect(parseEditorUpdate({ kind: 'vscode', path: '' })).toEqual({ ok: true, editor: { kind: 'vscode', path: '' } })
    expect(parseEditorUpdate({ kind: 'idea', path: '' })).toEqual({ ok: true, editor: { kind: 'idea', path: '' } })
    expect(parseEditorUpdate(customEditor)).toEqual({ ok: true, editor: customEditor })
    expect(parseEditorUpdate({ kind: 'custom', path: '/usr/local/bin/code' }).ok).toBe(true)

    for (const input of [
      null,
      [],
      {},
      { kind: 'system' },
      { path: '' },
      { kind: 'sublime', path: '' },
      { kind: 'custom', path: '' },
      { kind: 'custom', path: 'relative/editor.exe' },
      { kind: 'custom', path: 'C:\\Tools\\editor.exe', extra: true },
      { kind: 'system', path: 'C:\\Tools\\editor.exe' },
      { kind: 'vscode', path: 'C:\\Tools\\editor.exe' },
      { kind: 'custom', path: 42 },
      { kind: 'custom', path: `C:\\bad${String.fromCharCode(0)}.exe` },
      { kind: 'custom', path: `C:\\${'x'.repeat(32770)}.exe` },
    ]) {
      expect(parseEditorUpdate(input).ok, JSON.stringify(input)).toBe(false)
    }
  })

  it('normalizes a damaged stored group back to system and drops stale paths', () => {
    expect(normalizeStoredEditor(customEditor)).toEqual(customEditor)
    expect(normalizeStoredEditor({ kind: 'vscode', path: 'C:\\stale\\code.exe' })).toEqual({ kind: 'vscode', path: '' })
    expect(normalizeStoredEditor({ kind: 'custom', path: 'relative.exe' })).toEqual({ ...DEFAULT_EDITOR })
    expect(normalizeStoredEditor({ kind: 'custom' })).toEqual({ ...DEFAULT_EDITOR })
    expect(normalizeStoredEditor({ kind: 'unknown', path: customEditor.path })).toEqual({ ...DEFAULT_EDITOR })
    expect(normalizeStoredEditor({ external: 'code --wait' })).toEqual({ ...DEFAULT_EDITOR })
  })
})

describe('preferences.json language group', () => {
  it('accepts only a complete known language group', () => {
    expect(parseLanguageUpdate({ locale: 'zh-CN' })).toEqual({ ok: true, language: { locale: 'zh-CN' } })
    expect(parseLanguageUpdate({ locale: 'en-US' })).toEqual({ ok: true, language: { locale: 'en-US' } })
    expect(parseLanguageUpdate({ locale: 'system' })).toEqual({ ok: true, language: { locale: 'system' } })
    for (const input of [
      null,
      [],
      'en-US',
      {},
      { locale: 'fr-FR' },
      { locale: 'EN-US' },
      { locale: 'en-US', extra: true },
      { locale: true },
    ]) {
      expect(parseLanguageUpdate(input).ok).toBe(false)
    }
  })

  it('normalizes stored language independently of the appearance group', () => {
    expect(normalizeStoredLanguage({ locale: 'en-US' })).toEqual({ locale: 'en-US' })
    expect(normalizeStoredLanguage({ locale: 'fr-FR' })).toEqual({ locale: 'zh-CN' })
    expect(normalizeStoredLanguage('en-US')).toEqual({ locale: 'zh-CN' })
  })

  it('persists the language group atomically and preserves sibling groups', () => {
    const directory = path.join(temporaryDirectory(), 'nested')
    fs.mkdirSync(directory, { recursive: true })
    const file = path.join(directory, 'preferences.json')
    fs.writeFileSync(file, JSON.stringify({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'zh-CN' },
      // A valid sibling group: `editor` is an owned, validated group now, so an
      // invalid shape would (correctly) fall back to the default instead of being
      // preserved. The invalid-shape fallback has its own test above.
      editor: { kind: 'vscode', path: '' },
    }))
    const store = new PreferencesStore(file)
    expect(store.saveLanguage({ locale: 'en-US' })).toEqual({ locale: 'en-US' })
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'en-US' },
      editor: { kind: 'vscode', path: '' },
      diffReading: { ...DEFAULT_DIFF_READING },
    })
    expect(new PreferencesStore(file).value.language).toEqual({ locale: 'en-US' })
  })

  it('keeps the saved language when a language write fails', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    const store = new PreferencesStore(file)
    store.saveLanguage({ locale: 'en-US' })
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('access denied'), { code: 'EACCES' })
    })
    try {
      expect(() => store.saveLanguage({ locale: 'zh-CN' })).toThrow('access denied')
    } finally {
      rename.mockRestore()
    }
    expect(store.value.language).toEqual({ locale: 'en-US' })
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).language).toEqual({ locale: 'en-US' })
    expect(new PreferencesStore(file).value.language).toEqual({ locale: 'en-US' })
  })
})

describe('preferences.json joint groups', () => {
  it('keeps appearance, language and editor consistent across alternating saves and a restart', () => {
    const file = path.join(temporaryDirectory(), 'nested', 'preferences.json')
    const store = new PreferencesStore(file)
    // Alternating writes are the regression: each group must survive every save of
    // its siblings, both in memory, on disk and after a fresh load (a restart).
    const steps = [
      ['appearance', { theme: 'dark', accent: 'teal' }],
      ['language', { locale: 'en-US' }],
      ['editor', customEditor],
      ['diffReading', { fontSize: 16, wrap: true, tabSize: 2 }],
      ['appearance', { theme: 'light', accent: 'violet' }],
      ['language', { locale: 'system' }],
      ['editor', { kind: 'idea', path: '' }],
      ['diffReading', { fontSize: 11, wrap: false, tabSize: 4 }],
      ['language', { locale: 'zh-CN' }],
      ['appearance', { theme: 'system', accent: 'blue' }],
      ['editor', { kind: 'system', path: '' }],
    ]
    const expected = { ...defaults() }
    for (const [group, value] of steps) {
      if (group === 'appearance') store.saveAppearance(value)
      else if (group === 'language') store.saveLanguage(value)
      else if (group === 'editor') store.saveEditor(value)
      else store.saveDiffReading(value)
      expected[group] = { ...value }
      expect(store.value).toEqual(expected)
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(expected)
      expect(fs.existsSync(`${file}.tmp`)).toBe(false)
      // A new instance models the next launch: nothing may be lost on restart.
      expect(new PreferencesStore(file).value).toEqual(expected)
    }
  })

  it('does not let a failed write of one group damage the other groups', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    const store = new PreferencesStore(file)
    store.saveAppearance({ theme: 'dark', accent: 'teal' })
    store.saveLanguage({ locale: 'en-US' })
    store.saveEditor(customEditor)
    store.saveDiffReading({ fontSize: 14, wrap: true, tabSize: 2 })
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))

    for (const attempt of [
      () => store.saveAppearance({ theme: 'light', accent: 'blue' }),
      () => store.saveLanguage({ locale: 'zh-CN' }),
      () => store.saveEditor({ kind: 'vscode', path: '' }),
      () => store.saveDiffReading({ fontSize: 12, wrap: false, tabSize: 8 }),
    ]) {
      const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('access denied'), { code: 'EACCES' })
      })
      try {
        expect(attempt).toThrow('access denied')
      } finally {
        rename.mockRestore()
      }
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(saved)
      expect(store.value).toEqual(saved)
      expect(new PreferencesStore(file).value).toEqual(saved)
      expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    }
  })

  it('preserves a sibling group written by a newer build through every save', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    fs.writeFileSync(file, JSON.stringify({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'en-US' },
      editor: customEditor,
      future: { experimental: true },
    }))
    const store = new PreferencesStore(file)
    store.saveLanguage({ locale: 'system' })
    store.saveAppearance({ theme: 'light', accent: 'blue' })
    store.saveEditor({ kind: 'vscode', path: '' })
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      appearance: { theme: 'light', accent: 'blue' },
      language: { locale: 'system' },
      editor: { kind: 'vscode', path: '' },
      diffReading: { ...DEFAULT_DIFF_READING },
      future: { experimental: true },
    })
  })

  it('rejects an invalid group without touching the other groups on disk', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    const store = new PreferencesStore(file)
    store.saveLanguage({ locale: 'en-US' })
    const before = fs.readFileSync(file, 'utf8')
    expect(() => store.saveAppearance({ theme: 'sepia', accent: 'blue' })).toThrow()
    expect(() => store.saveLanguage({ locale: 'fr-FR' })).toThrow()
    expect(() => store.saveEditor({ kind: 'custom', path: 'relative.exe' })).toThrow()
    expect(() => store.saveDiffReading({ fontSize: 15, wrap: true, tabSize: 2 })).toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    expect(store.value).toEqual({ ...defaults(), language: { locale: 'en-US' } })
  })
})

describe('preferences.json diff reading group', () => {
  it('starts from 12px, no wrapping and 8-column tabs when the file predates the group', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    // A preferences file written by the previous release: no `diffReading` key.
    fs.writeFileSync(file, JSON.stringify({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'en-US' },
      editor: { kind: 'vscode', path: '' },
    }))
    const store = new PreferencesStore(file)
    expect(store.value.diffReading).toEqual({ fontSize: 12, wrap: false, tabSize: 8 })
    expect(store.value.appearance).toEqual({ theme: 'dark', accent: 'teal' })
    expect(store.value.language).toEqual({ locale: 'en-US' })
    expect(store.value.editor).toEqual({ kind: 'vscode', path: '' })
  })

  it('accepts only a complete, known diff reading group', () => {
    expect(parseDiffReadingUpdate({ fontSize: 16, wrap: true, tabSize: 2 })).toEqual({
      ok: true,
      diffReading: { fontSize: 16, wrap: true, tabSize: 2 },
    })
    expect(parseDiffReadingUpdate({ fontSize: 11, wrap: false, tabSize: 4 }).ok).toBe(true)
    for (const input of [
      null,
      [],
      'dark',
      {},
      { fontSize: 12, wrap: false },
      { fontSize: 12, tabSize: 8 },
      { wrap: false, tabSize: 8 },
      { fontSize: 15, wrap: false, tabSize: 8 },
      { fontSize: 12, wrap: 'false', tabSize: 8 },
      { fontSize: 12, wrap: 0, tabSize: 8 },
      { fontSize: 12, wrap: false, tabSize: 3 },
      { fontSize: 12, wrap: false, tabSize: '8' },
      { fontSize: 12, wrap: false, tabSize: 8, extra: true },
    ]) {
      expect(parseDiffReadingUpdate(input).ok, JSON.stringify(input)).toBe(false)
    }
  })

  it('normalizes stored fields one at a time so one bad value cannot reset the others', () => {
    expect(normalizeStoredDiffReading({ fontSize: 14, wrap: true, tabSize: 4 })).toEqual({
      fontSize: 14,
      wrap: true,
      tabSize: 4,
    })
    expect(normalizeStoredDiffReading({ fontSize: 99, wrap: true, tabSize: 2 })).toEqual({
      fontSize: 12,
      wrap: true,
      tabSize: 2,
    })
    expect(normalizeStoredDiffReading({ fontSize: 16, wrap: 'yes', tabSize: 2 })).toEqual({
      fontSize: 16,
      wrap: false,
      tabSize: 2,
    })
    expect(normalizeStoredDiffReading({ fontSize: 16, wrap: true, tabSize: 3 })).toEqual({
      fontSize: 16,
      wrap: true,
      tabSize: 8,
    })
    expect(normalizeStoredDiffReading(null)).toEqual({ ...DEFAULT_DIFF_READING })
    expect(normalizeStoredDiffReading('wrap')).toEqual({ ...DEFAULT_DIFF_READING })
  })

  it('persists only its own group and survives a restart', () => {
    const directory = path.join(temporaryDirectory(), 'nested')
    fs.mkdirSync(directory, { recursive: true })
    const file = path.join(directory, 'preferences.json')
    fs.writeFileSync(file, JSON.stringify({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'en-US' },
      editor: customEditor,
    }))
    const store = new PreferencesStore(file)
    expect(store.saveDiffReading({ fontSize: 13, wrap: true, tabSize: 4 })).toEqual({
      fontSize: 13,
      wrap: true,
      tabSize: 4,
    })
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'en-US' },
      editor: customEditor,
      diffReading: { fontSize: 13, wrap: true, tabSize: 4 },
    })
    // The other three groups are untouched by a diff reading write.
    expect(new PreferencesStore(file).value).toEqual({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'en-US' },
      editor: customEditor,
      diffReading: { fontSize: 13, wrap: true, tabSize: 4 },
    })
  })

  it('keeps the saved diff reading group when the write fails', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    const store = new PreferencesStore(file)
    store.saveDiffReading({ fontSize: 14, wrap: true, tabSize: 2 })
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('access denied'), { code: 'EACCES' })
    })
    try {
      expect(() => store.saveDiffReading({ fontSize: 12, wrap: false, tabSize: 8 })).toThrow('access denied')
    } finally {
      rename.mockRestore()
    }
    expect(store.value.diffReading).toEqual({ fontSize: 14, wrap: true, tabSize: 2 })
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).diffReading).toEqual({ fontSize: 14, wrap: true, tabSize: 2 })
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
  })
})

describe('preferences.json size limit', () => {
  it('keeps an oversized legacy file intact when a setting is saved', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    const oldPreferences = {
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'en-US' },
      future: { padding: '界'.repeat(MAX_FILE_BYTES / 2) },
    }
    const before = Buffer.from(JSON.stringify(oldPreferences))
    fs.writeFileSync(file, before)
    const store = new PreferencesStore(file)
    expect(store.value).toEqual(defaults())
    expect(() => store.saveDiffReading({ fontSize: 16, wrap: true, tabSize: 4 })).toThrow()
    expect(fs.readFileSync(file)).toEqual(before)
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)

    const smallerPreferences = { ...oldPreferences, future: { padding: 'kept' } }
    fs.writeFileSync(file, JSON.stringify(smallerPreferences))
    expect(store.reload().ok).toBe(true)
    store.confirmGroup('diffReading')
    store.saveDiffReading({ fontSize: 16, wrap: true, tabSize: 4 })
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject(smallerPreferences)
  })

  // 一份刚好在 64 KiB 读取上限内的旧配置（没有 `diffReading` 组）。保存 Diff 偏好
  // 会给文件加上这一组、把字节数顶过上限：修复前写入成功，重启读取却因为
  // `statSync().size > MAX_FILE_BYTES` 整体回退默认值，主题、语言、编辑器与扩展组
  // 一起丢失。填充用 ASCII，所以字节数可以直接按字符数推算。
  function legacyPreferencesAtLimit({ withDiffReading = false } = {}) {
    /** @type {Record<string, unknown>} */
    const value = {
      appearance: { theme: 'light', accent: 'blue' },
      language: { locale: 'zh-CN' },
      editor: { kind: 'system', path: '' },
      future: { padding: '' },
    }
    if (withDiffReading) value.diffReading = { fontSize: 11, wrap: false, tabSize: 8 }
    const base = Buffer.byteLength(JSON.stringify(value), 'utf8')
    value.future.padding = 'x'.repeat(MAX_FILE_BYTES - base)
    const text = JSON.stringify(value)
    expect(Buffer.byteLength(text, 'utf8')).toBe(MAX_FILE_BYTES)
    return text
  }

  it('refuses a write that would exceed the read limit and keeps the file and memory unchanged', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    fs.writeFileSync(file, legacyPreferencesAtLimit())
    const before = fs.readFileSync(file)
    const store = new PreferencesStore(file)
    const memoryBefore = JSON.parse(JSON.stringify(store.value))

    let thrown
    try {
      store.saveDiffReading({ fontSize: 16, wrap: true, tabSize: 4 })
    } catch (error) {
      thrown = error
    }
    expect(isPreferencesTooLargeError(thrown)).toBe(true)
    expect(thrown.message).toContain('64 KiB')
    // 文件字节与内存快照都没有变化，也没有留下临时文件。
    expect(fs.readFileSync(file).equals(before)).toBe(true)
    expect(store.value).toEqual(memoryBefore)
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
  })

  it('accepts a write that lands exactly on the limit and reloads it after a restart', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    const legacy = legacyPreferencesAtLimit()
    // 把填充收短到「写入这一组之后正好等于上限」。
    const target = JSON.parse(legacy)
    target.diffReading = { fontSize: 16, wrap: true, tabSize: 4 }
    const delta = Buffer.byteLength(JSON.stringify(target), 'utf8') - MAX_FILE_BYTES
    target.future.padding = target.future.padding.slice(delta)
    fs.writeFileSync(file, JSON.stringify(target))

    const store = new PreferencesStore(file)
    // 内容不变的重写正好落在上限上：必须接受（不能因为差一字节就永远存不进去）。
    expect(store.saveDiffReading({ fontSize: 16, wrap: true, tabSize: 4 })).toEqual({
      fontSize: 16,
      wrap: true,
      tabSize: 4,
    })
    expect(fs.statSync(file).size).toBe(MAX_FILE_BYTES)
    const restarted = new PreferencesStore(file).value
    expect(restarted.diffReading).toEqual({ fontSize: 16, wrap: true, tabSize: 4 })
    expect(restarted.appearance).toEqual({ theme: 'light', accent: 'blue' })
    expect(restarted.future).toEqual(target.future)
  })

  it('reports the size cause for every group and leaves the other groups readable', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    fs.writeFileSync(file, legacyPreferencesAtLimit())
    const before = fs.readFileSync(file)
    const store = new PreferencesStore(file)
    const memoryBefore = JSON.parse(JSON.stringify(store.value))

    // 四组都换成序列化更长的值：每一种都必须被同一个上限挡住。
    for (const attempt of [
      () => store.saveDiffReading({ fontSize: 16, wrap: true, tabSize: 4 }),
      () => store.saveAppearance({ theme: 'system', accent: 'violet' }),
      () => store.saveLanguage({ locale: 'system' }),
      () => store.saveEditor({ kind: 'custom', path: customEditor.path }),
    ]) {
      let thrown
      try {
        attempt()
      } catch (error) {
        thrown = error
      }
      expect(isPreferencesTooLargeError(thrown)).toBe(true)
      expect(fs.readFileSync(file).equals(before)).toBe(true)
      expect(store.value).toEqual(memoryBefore)
    }

    // 重开后四组与扩展组仍然可读，没有被「超限」这次失败波及。
    const restarted = new PreferencesStore(file).value
    expect(restarted.appearance).toEqual({ theme: 'light', accent: 'blue' })
    expect(restarted.language).toEqual({ locale: 'zh-CN' })
    expect(restarted.editor).toEqual({ kind: 'system', path: '' })
    expect(restarted.diffReading).toEqual({ ...DEFAULT_DIFF_READING })
    expect(restarted.future).toEqual(memoryBefore.future)
  })
})

describe('preferences.json unreadable at startup', () => {
  // 一份完整配置：主题、语言、编辑器、Diff 与更高版本写入的扩展组。
  const completePreferences = {
    appearance: { theme: 'dark', accent: 'teal' },
    language: { locale: 'en-US' },
    editor: { kind: 'idea', path: '' },
    diffReading: { fontSize: 14, wrap: true, tabSize: 4 },
    future: { experimental: true, note: '扩展组' },
  }

  function writeComplete(directory) {
    const file = path.join(directory, 'preferences.json')
    fs.writeFileSync(file, JSON.stringify(completePreferences))
    return file
  }

  // Windows 上用独占锁打开文件后读取会得到 EBUSY；EACCES 是另一种常见的
  // 「文件在，但现在读不到」。两者都必须与「文件不存在」区分开。
  function failingRead(code) {
    return vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error(`${code}: resource busy`), { code })
    })
  }

  it('treats a missing file as a normal first start and allows saving', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    const store = new PreferencesStore(file)
    expect(store.unreadable).toBe(false)
    expect(() => store.saveDiffReading({ fontSize: 16, wrap: true, tabSize: 2 })).not.toThrow()
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).diffReading).toEqual({ fontSize: 16, wrap: true, tabSize: 2 })
  })

  it('marks an existing but unreadable file and shows the defaults', () => {
    for (const code of ['EBUSY', 'EACCES']) {
      const directory = temporaryDirectory()
      const file = writeComplete(directory)
      const read = failingRead(code)
      let store
      try {
        store = new PreferencesStore(file)
      } finally {
        read.mockRestore()
      }
      expect(store.unreadable, code).toBe(true)
      // 内存里只有默认值，但文件本身没有被碰过。
      expect(store.value.appearance).toEqual({ ...DEFAULT_APPEARANCE })
      expect(store.value.diffReading).toEqual({ ...DEFAULT_DIFF_READING })
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(completePreferences)
    }
  })

  it('refuses every group while the file stays unreadable and keeps the bytes unchanged', () => {
    const directory = temporaryDirectory()
    const file = writeComplete(directory)
    const read = failingRead('EBUSY')
    let store
    try {
      store = new PreferencesStore(file)
    } finally {
      read.mockRestore()
    }
    const before = fs.readFileSync(file)
    const memoryBefore = JSON.parse(JSON.stringify(store.value))

    // 之后的每次提交都会再试一次读取：仍然读不到就必须拒绝，而不是拿默认快照覆盖。
    // 只让带编码的读取（store 用的就是 'utf8'）失败，测试自己仍能按字节读回文件。
    const stillBusy = vi.spyOn(fs, 'readFileSync').mockImplementation((target, options) => {
      if (typeof options === 'string') {
        throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })
      }
      return Buffer.from(before)
    })
    try {
      for (const attempt of [
        () => store.saveAppearance({ theme: 'light', accent: 'blue' }),
        () => store.saveLanguage({ locale: 'zh-CN' }),
        () => store.saveEditor({ kind: 'system', path: '' }),
        () => store.saveDiffReading({ fontSize: 16, wrap: true, tabSize: 2 }),
      ]) {
        let thrown
        try {
          attempt()
        } catch (error) {
          thrown = error
        }
        expect(isPreferencesUnreadableError(thrown)).toBe(true)
        expect(thrown.message).toContain('无法读取')
        // 字节与内存快照都没变，也没有留下临时文件。
        expect(fs.readFileSync(file).equals(before)).toBe(true)
        expect(store.value).toEqual(memoryBefore)
        expect(fs.existsSync(`${file}.tmp`)).toBe(false)
      }
    } finally {
      stillBusy.mockRestore()
    }
    // 重开（文件仍可读）时，原来的四组与扩展组完好。
    expect(new PreferencesStore(file).value).toEqual(completePreferences)
  })

  it('refuses a save built from the old defaults even after the file is readable', () => {
    const directory = temporaryDirectory()
    const file = writeComplete(directory)
    const read = failingRead('EBUSY')
    let store
    try {
      store = new PreferencesStore(file)
    } finally {
      read.mockRestore()
    }
    expect(store.unreadable).toBe(true)
    const before = fs.readFileSync(file)

    // 文件已经解锁可读，但调用方手里的这一组仍是启动时的默认值：
    // 直接写入必须被拒绝，否则真实值会被默认值覆盖（缺陷复现点）。
    let thrown
    try {
      store.saveDiffReading({ fontSize: 16, wrap: true, tabSize: 4 })
    } catch (error) {
      thrown = error
    }
    expect(isPreferencesStaleError(thrown)).toBe(true)
    expect(thrown.message).toContain('重新读取')
    expect(fs.readFileSync(file).equals(before)).toBe(true)

    // 读回真实值（服务层在 read() 里调用 confirmGroup）之后才允许写入。
    expect(store.reload()).toMatchObject({ ok: true })
    expect(store.value).toEqual(completePreferences)
    store.confirmGroup('diffReading')
    expect(store.saveDiffReading({ fontSize: 16, wrap: true, tabSize: 4 })).toEqual({
      fontSize: 16,
      wrap: true,
      tabSize: 4,
    })
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(saved).toEqual({
      ...completePreferences,
      diffReading: { fontSize: 16, wrap: true, tabSize: 4 },
    })
    // 重启后读到的就是这份内容。
    expect(new PreferencesStore(file).value).toEqual(saved)
  })

  it('keeps every group stale until its own service confirms a real read', () => {
    const directory = temporaryDirectory()
    const file = writeComplete(directory)
    const read = failingRead('EBUSY')
    let store
    try {
      store = new PreferencesStore(file)
    } finally {
      read.mockRestore()
    }
    expect(store.reload()).toMatchObject({ ok: true })
    // 解锁后四组都仍是「旧默认值」，逐一确认之前都不能写。
    expect(store.isStale('appearance')).toBe(true)
    expect(store.isStale('diffReading')).toBe(true)
    for (const attempt of [
      () => store.saveAppearance({ theme: 'light', accent: 'blue' }),
      () => store.saveLanguage({ locale: 'zh-CN' }),
      () => store.saveEditor({ kind: 'system', path: '' }),
      () => store.saveDiffReading({ fontSize: 12, wrap: false, tabSize: 8 }),
    ]) {
      expect(() => attempt()).toThrow(/重新读取/)
    }

    // 只确认外观：其余三组仍然锁定，外观可以写，而且合并到真实值上。
    store.confirmGroup('appearance')
    expect(store.saveAppearance({ theme: 'dark', accent: 'violet' })).toEqual({ theme: 'dark', accent: 'violet' })
    expect(store.isStale('diffReading')).toBe(true)
    expect(() => store.saveDiffReading({ fontSize: 12, wrap: false, tabSize: 8 })).toThrow(/重新读取/)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(saved).toEqual({
      ...completePreferences,
      appearance: { theme: 'dark', accent: 'violet' },
    })
  })

  it('reports the reload outcome so a retry can reopen the controls', () => {
    const directory = temporaryDirectory()
    const file = writeComplete(directory)
    const read = failingRead('EBUSY')
    let store
    try {
      store = new PreferencesStore(file)
    } finally {
      read.mockRestore()
    }
    expect(store.unreadable).toBe(true)
    expect(store.reload()).toMatchObject({ ok: true })
    expect(store.unreadable).toBe(false)
    expect(store.value).toEqual(completePreferences)

    // 仍然读不到时 reload 返回失败，内存快照保持默认值。
    const stillBusy = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })
    })
    try {
      expect(store.reload()).toMatchObject({ ok: false })
    } finally {
      stillBusy.mockRestore()
    }
    expect(store.unreadable).toBe(true)
    expect(store.value.appearance).toEqual({ ...DEFAULT_APPEARANCE })
  })

  it('keeps the existing fallbacks for a missing group and a single damaged field', () => {
    // 缺字段 / 单字段异常仍然逐字段回退，与「读不到文件」是两件事。
    const directory = temporaryDirectory()
    const file = path.join(directory, 'preferences.json')
    fs.writeFileSync(file, JSON.stringify({
      appearance: { theme: 'dark', accent: 'chartreuse' },
      diffReading: { fontSize: 15, wrap: true, tabSize: 4 },
      future: { experimental: true },
    }))
    const store = new PreferencesStore(file)
    expect(store.unreadable).toBe(false)
    expect(store.value.appearance).toEqual({ theme: 'dark', accent: 'blue' })
    expect(store.value.diffReading).toEqual({ fontSize: 12, wrap: true, tabSize: 4 })
    expect(store.value.language).toEqual({ ...DEFAULT_LANGUAGE })
    expect(store.value.future).toEqual({ experimental: true })
  })
})
