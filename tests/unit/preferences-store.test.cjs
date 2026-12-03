const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  DEFAULT_APPEARANCE,
  DEFAULT_LANGUAGE,
  PreferencesStore,
  normalizeStoredAppearance,
  normalizeStoredLanguage,
  parseAppearanceUpdate,
  parseLanguageUpdate,
} = require('../../electron/preferences-store.cjs')

const directories = []
function temporaryDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-preferences-'))
  directories.push(directory)
  return directory
}

afterEach(() => {
  while (directories.length) fs.rmSync(directories.pop(), { force: true, recursive: true })
})

describe('preferences.json appearance store', () => {
  it('starts from light/blue and zh-CN on a missing file', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    const store = new PreferencesStore(file)
    expect(store.value).toEqual({ appearance: DEFAULT_APPEARANCE, language: DEFAULT_LANGUAGE })
  })

  it('falls back per field for bad JSON, unknown values and damaged siblings', () => {
    const directory = temporaryDirectory()
    const file = path.join(directory, 'preferences.json')

    fs.writeFileSync(file, 'not json')
    expect(new PreferencesStore(file).value).toEqual({ appearance: DEFAULT_APPEARANCE, language: DEFAULT_LANGUAGE })

    fs.writeFileSync(file, JSON.stringify({ appearance: { theme: 'dark', accent: 'chartreuse' }, language: { locale: 'en-US' } }))
    expect(new PreferencesStore(file).value).toEqual({
      appearance: { theme: 'dark', accent: 'blue' },
      language: { locale: 'en-US' },
    })

    fs.writeFileSync(file, JSON.stringify({ appearance: { theme: 42, accent: 'violet' }, language: { locale: 'fr-FR' } }))
    expect(new PreferencesStore(file).value).toEqual({
      appearance: { theme: 'light', accent: 'violet' },
      language: { locale: 'zh-CN' },
    })

    fs.writeFileSync(file, JSON.stringify({ appearance: 'dark', language: ['en-US'] }))
    expect(new PreferencesStore(file).value).toEqual({ appearance: DEFAULT_APPEARANCE, language: DEFAULT_LANGUAGE })
  })

  it('ignores an oversized file instead of blocking launch', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    fs.writeFileSync(file, 'x'.repeat(65 * 1024))
    expect(new PreferencesStore(file).value).toEqual({ appearance: DEFAULT_APPEARANCE, language: DEFAULT_LANGUAGE })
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

  it('persists atomically and reloads after a restart', () => {
    const directory = temporaryDirectory()
    const file = path.join(directory, 'nested', 'preferences.json')
    const store = new PreferencesStore(file)
    store.saveAppearance({ theme: 'dark', accent: 'teal' })
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'zh-CN' },
    })
    const restarted = new PreferencesStore(file)
    expect(restarted.value).toEqual({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'zh-CN' },
    })
  })

  it('replaces only the appearance group and preserves sibling preference groups', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    fs.writeFileSync(file, JSON.stringify({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'zh-CN' },
      editor: { external: 'code --wait' },
    }))
    const store = new PreferencesStore(file)
    store.saveAppearance({ theme: 'light', accent: 'violet' })

    const expected = {
      appearance: { theme: 'light', accent: 'violet' },
      language: { locale: 'zh-CN' },
      editor: { external: 'code --wait' },
    }
    expect(store.value).toEqual(expected)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(expected)
    expect(new PreferencesStore(file).value).toEqual(expected)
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

    expect(store.value).toEqual({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'zh-CN' },
    })
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'zh-CN' },
    })
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    expect(new PreferencesStore(file).value).toEqual({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'zh-CN' },
    })
  })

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
      editor: { external: 'code --wait' },
    }))
    const store = new PreferencesStore(file)
    expect(store.saveLanguage({ locale: 'en-US' })).toEqual({ locale: 'en-US' })
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      appearance: { theme: 'dark', accent: 'teal' },
      language: { locale: 'en-US' },
      editor: { external: 'code --wait' },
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
