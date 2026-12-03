const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  DEFAULT_APPEARANCE,
  DEFAULT_EDITOR,
  PreferencesStore,
  normalizeStoredAppearance,
  normalizeStoredEditor,
  parseAppearanceUpdate,
  parseEditorUpdate,
} = require('../../electron/preferences-store.cjs')

const directories = []
function temporaryDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-preferences-'))
  directories.push(directory)
  return directory
}

const customEditor = { kind: 'custom', path: 'C:\\Tools 工具\\编辑器.exe' }
const defaults = () => ({ appearance: { ...DEFAULT_APPEARANCE }, editor: { ...DEFAULT_EDITOR } })

afterEach(() => {
  while (directories.length) fs.rmSync(directories.pop(), { force: true, recursive: true })
})

describe('preferences.json appearance store', () => {
  it('starts from light/blue and the system editor on a missing file', () => {
    const file = path.join(temporaryDirectory(), 'preferences.json')
    const store = new PreferencesStore(file)
    expect(store.value).toEqual(defaults())
  })

  it('falls back per field for bad JSON, unknown values and damaged siblings', () => {
    const directory = temporaryDirectory()
    const file = path.join(directory, 'preferences.json')

    fs.writeFileSync(file, 'not json')
    expect(new PreferencesStore(file).value).toEqual(defaults())

    fs.writeFileSync(file, JSON.stringify({ appearance: { theme: 'dark', accent: 'chartreuse' }, language: { locale: 'zh-CN' } }))
    expect(new PreferencesStore(file).value).toEqual({
      appearance: { theme: 'dark', accent: 'blue' },
      editor: { ...DEFAULT_EDITOR },
      language: { locale: 'zh-CN' },
    })

    fs.writeFileSync(file, JSON.stringify({ appearance: { theme: 42, accent: 'violet' }, editor: customEditor }))
    expect(new PreferencesStore(file).value).toEqual({
      appearance: { theme: 'light', accent: 'violet' },
      editor: customEditor,
    })

    fs.writeFileSync(file, JSON.stringify({ appearance: 'dark' }))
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

  it('persists atomically and reloads both groups after a restart', () => {
    const directory = temporaryDirectory()
    const file = path.join(directory, 'nested', 'preferences.json')
    const store = new PreferencesStore(file)
    store.saveAppearance({ theme: 'dark', accent: 'teal' })
    store.saveEditor(customEditor)
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      appearance: { theme: 'dark', accent: 'teal' },
      editor: customEditor,
    })
    const restarted = new PreferencesStore(file)
    expect(restarted.value).toEqual({
      appearance: { theme: 'dark', accent: 'teal' },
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
      editor: customEditor,
      language: { locale: 'zh-CN' },
      updates: { automatic: false },
    })

    store.saveEditor({ kind: 'idea', path: '' })
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      appearance: { theme: 'light', accent: 'violet' },
      editor: { kind: 'idea', path: '' },
      language: { locale: 'zh-CN' },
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

    expect(store.value).toEqual({ appearance: { theme: 'dark', accent: 'teal' }, editor: { ...DEFAULT_EDITOR } })
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ appearance: { theme: 'dark', accent: 'teal' }, editor: { ...DEFAULT_EDITOR } })
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    expect(new PreferencesStore(file).value).toEqual({ appearance: { theme: 'dark', accent: 'teal' }, editor: { ...DEFAULT_EDITOR } })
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
