const {
  LANGUAGE_MODES,
  LanguageService,
  resolveSystemLanguage,
} = require('../../electron/language-service.cjs')

function fakeStore(locale = 'zh-CN') {
  return {
    value: { language: { locale }, appearance: { theme: 'light', accent: 'blue' } },
    saveLanguage: vi.fn(function saveLanguage(next) {
      this.value = { ...this.value, language: { ...next } }
      return { ...next }
    }),
  }
}

describe('language service and system fallback', () => {
  it('supports exactly zh-CN, en-US and system', () => {
    expect(LANGUAGE_MODES).toEqual(['zh-CN', 'en-US', 'system'])
  })

  it('resolves every Chinese locale to zh-CN and everything else to en-US', () => {
    expect(resolveSystemLanguage('zh-CN')).toBe('zh-CN')
    expect(resolveSystemLanguage('zh-Hans-CN')).toBe('zh-CN')
    expect(resolveSystemLanguage('zh-TW')).toBe('zh-CN')
    expect(resolveSystemLanguage('en-US')).toBe('en-US')
    expect(resolveSystemLanguage('fr-FR')).toBe('en-US')
    expect(resolveSystemLanguage('')).toBe('en-US')
    expect(resolveSystemLanguage(undefined)).toBe('en-US')
    expect(resolveSystemLanguage(['zh-CN', 'en-US'])).toBe('zh-CN')
  })

  it('defaults to Simplified Chinese and resolves system mode from the OS', () => {
    const chinese = new LanguageService({ store: fakeStore('system'), getSystemLocale: () => 'zh-Hans-CN' })
    expect(chinese.read()).toEqual({
      ok: true,
      language: { locale: 'system' },
      effectiveLanguage: 'zh-CN',
      systemLanguage: 'zh-CN',
    })
    const english = new LanguageService({ store: fakeStore('system'), getSystemLocale: () => 'de-DE' })
    expect(english.read()).toMatchObject({ effectiveLanguage: 'en-US', systemLanguage: 'en-US' })
    const fallback = new LanguageService({ store: fakeStore(), getSystemLocale: () => { throw new Error('no locale') } })
    expect(fallback.read()).toMatchObject({ effectiveLanguage: 'zh-CN' })
  })

  it('lets an explicit choice win over the system locale', () => {
    const store = fakeStore('en-US')
    const service = new LanguageService({ store, getSystemLocale: () => 'zh-CN' })
    expect(service.read()).toMatchObject({ effectiveLanguage: 'en-US', systemLanguage: 'zh-CN' })
  })

  it('rejects unknown keys and values before touching disk', () => {
    const store = fakeStore()
    const onChange = vi.fn()
    const service = new LanguageService({ store, getSystemLocale: () => 'zh-CN', onChange })

    for (const input of [null, 'en-US', {}, { locale: 'fr-FR' }, { locale: 'en-US', extra: true }, { locale: true }]) {
      expect(service.update(input)).toMatchObject({ ok: false })
    }
    expect(store.saveLanguage).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('does not publish or retain a failed write', () => {
    const store = fakeStore('zh-CN')
    store.saveLanguage.mockImplementationOnce(() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    })
    const onChange = vi.fn()
    const service = new LanguageService({ store, getSystemLocale: () => 'en-US', onChange })

    expect(service.update({ locale: 'en-US' })).toEqual({
      ok: false,
      reason: '无法保存语言设置，请检查用户数据目录的写入权限后重试。',
    })
    expect(store.value.language).toEqual({ locale: 'zh-CN' })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('persists a complete group and publishes the resolved snapshot', () => {
    const store = fakeStore()
    const onChange = vi.fn()
    const service = new LanguageService({ store, getSystemLocale: () => 'en-US', onChange })

    expect(service.update({ locale: 'system' })).toEqual({
      ok: true,
      language: { locale: 'system' },
      effectiveLanguage: 'en-US',
      systemLanguage: 'en-US',
    })
    expect(store.saveLanguage).toHaveBeenCalledWith({ locale: 'system' })
    expect(onChange).toHaveBeenCalledWith({
      language: { locale: 'system' },
      effectiveLanguage: 'en-US',
      systemLanguage: 'en-US',
    })
  })

  it('only re-broadcasts a system-locale change while following the system', () => {
    const systemStore = fakeStore('system')
    const explicitStore = fakeStore('zh-CN')
    const systemChanged = vi.fn()
    const explicitChanged = vi.fn()
    const system = new LanguageService({ store: systemStore, getSystemLocale: () => 'en-US', onChange: systemChanged })
    const explicit = new LanguageService({ store: explicitStore, getSystemLocale: () => 'en-US', onChange: explicitChanged })

    expect(system.refreshSystemLanguage()).toBe(true)
    expect(systemChanged).toHaveBeenCalledTimes(1)
    expect(explicit.refreshSystemLanguage()).toBe(false)
    expect(explicitChanged).not.toHaveBeenCalled()
  })
})
