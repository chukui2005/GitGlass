const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  DEFAULT_APPEARANCE,
  PreferencesStore,
  normalizeStoredAppearance,
  parseAppearanceUpdate,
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
  it('starts from light/blue on a missing file', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    const store = new PreferencesStore(file)
    expect(store.value).toEqual({ appearance: DEFAULT_APPEARANCE })
  })

  it('falls back per field for bad JSON, unknown values and damaged siblings', () => {
    const directory = temporaryDirectory()
    const file = path.join(directory, 'preferences.json')

    fs.writeFileSync(file, 'not json')
    expect(new PreferencesStore(file).value).toEqual({ appearance: DEFAULT_APPEARANCE })

    fs.writeFileSync(file, JSON.stringify({ appearance: { theme: 'dark', accent: 'chartreuse' }, language: { locale: 'zh-CN' } }))
    expect(new PreferencesStore(file).value).toEqual({
      appearance: { theme: 'dark', accent: 'blue' },
      language: { locale: 'zh-CN' },
    })

    fs.writeFileSync(file, JSON.stringify({ appearance: { theme: 42, accent: 'violet' } }))
    expect(new PreferencesStore(file).value).toEqual({ appearance: { theme: 'light', accent: 'violet' } })

    fs.writeFileSync(file, JSON.stringify({ appearance: 'dark' }))
    expect(new PreferencesStore(file).value).toEqual({ appearance: DEFAULT_APPEARANCE })
  })

  it('ignores an oversized file instead of blocking launch', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    fs.writeFileSync(file, 'x'.repeat(65 * 1024))
    expect(new PreferencesStore(file).value).toEqual({ appearance: DEFAULT_APPEARANCE })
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
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ appearance: { theme: 'dark', accent: 'teal' } })
    const restarted = new PreferencesStore(file)
    expect(restarted.value).toEqual({ appearance: { theme: 'dark', accent: 'teal' } })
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

    expect(store.value).toEqual({ appearance: { theme: 'dark', accent: 'teal' } })
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ appearance: { theme: 'dark', accent: 'teal' } })
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    expect(new PreferencesStore(file).value).toEqual({ appearance: { theme: 'dark', accent: 'teal' } })
  })
})
