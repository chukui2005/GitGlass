const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  DEFAULT_APPEARANCE,
  DEFAULT_EDITOR,
  DEFAULT_LANGUAGE,
  PreferencesStore,
  normalizeStoredAppearance,
  normalizeStoredEditor,
  normalizeStoredLanguage,
  parseAppearanceUpdate,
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
    })

    fs.writeFileSync(file, JSON.stringify({ appearance: { theme: 42, accent: 'violet' }, editor: customEditor }))
    expect(new PreferencesStore(file).value).toEqual({
      appearance: { theme: 'light', accent: 'violet' },
      language: { ...DEFAULT_LANGUAGE },
      editor: customEditor,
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
    })
    const restarted = new PreferencesStore(file)
    expect(restarted.value).toEqual({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'zh-CN' },
      editor: customEditor,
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
      updates: { automatic: false },
    })

    store.saveEditor({ kind: 'idea', path: '' })
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      appearance: { theme: 'light', accent: 'violet' },
      language: { locale: 'zh-CN' },
      editor: { kind: 'idea', path: '' },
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
      ['appearance', { theme: 'light', accent: 'violet' }],
      ['language', { locale: 'system' }],
      ['editor', { kind: 'idea', path: '' }],
      ['language', { locale: 'zh-CN' }],
      ['appearance', { theme: 'system', accent: 'blue' }],
      ['editor', { kind: 'system', path: '' }],
    ]
    const expected = { ...defaults() }
    for (const [group, value] of steps) {
      if (group === 'appearance') store.saveAppearance(value)
      else if (group === 'language') store.saveLanguage(value)
      else store.saveEditor(value)
      expected[group] = { ...value }
      expect(store.value).toEqual(expected)
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(expected)
      expect(fs.existsSync(`${file}.tmp`)).toBe(false)
      // A new instance models the next launch: nothing may be lost on restart.
      expect(new PreferencesStore(file).value).toEqual(expected)
    }
  })

  it('does not let a failed write of one group damage the other two', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    const store = new PreferencesStore(file)
    store.saveAppearance({ theme: 'dark', accent: 'teal' })
    store.saveLanguage({ locale: 'en-US' })
    store.saveEditor(customEditor)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))

    for (const attempt of [
      () => store.saveAppearance({ theme: 'light', accent: 'blue' }),
      () => store.saveLanguage({ locale: 'zh-CN' }),
      () => store.saveEditor({ kind: 'vscode', path: '' }),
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
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    expect(store.value).toEqual({ ...defaults(), language: { locale: 'en-US' } })
  })
})
