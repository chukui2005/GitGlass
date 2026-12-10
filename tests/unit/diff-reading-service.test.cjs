const { DEFAULT_DIFF_READING, DiffReadingService } = require('../../electron/diff-reading-service.cjs')
const { PREFERENCES_TOO_LARGE, PREFERENCES_TOO_LARGE_MESSAGE, PREFERENCES_UNREADABLE, PREFERENCES_UNREADABLE_MESSAGE } = require('../../electron/preferences-store.cjs')

function fakeStore(initial = { fontSize: 12, wrap: false, tabSize: 8 }) {
  return {
    value: {
      diffReading: { ...initial },
      appearance: { theme: 'light', accent: 'blue' },
      language: { locale: 'zh-CN' },
      editor: { kind: 'system', path: '' },
    },
    saveDiffReading: vi.fn(function saveDiffReading(next) {
      this.value = { ...this.value, diffReading: { ...next } }
      return { ...next }
    }),
  }
}

describe('diff reading service', () => {
  it('reads the stored group as a defensive copy', () => {
    const store = fakeStore({ fontSize: 16, wrap: true, tabSize: 2 })
    const service = new DiffReadingService({ store })
    const read = service.read()
    expect(read).toEqual({ ok: true, diffReading: { fontSize: 16, wrap: true, tabSize: 2 } })
    read.diffReading.wrap = false
    expect(store.value.diffReading.wrap).toBe(true)
  })

  it('falls back to the shipped defaults when the store has no group yet', () => {
    const store = fakeStore()
    delete store.value.diffReading
    expect(new DiffReadingService({ store }).read()).toEqual({ ok: true, diffReading: { ...DEFAULT_DIFF_READING } })
  })

  it('saves a complete group and returns the committed snapshot', () => {
    const store = fakeStore()
    const service = new DiffReadingService({ store })
    expect(service.update({ fontSize: 14, wrap: true, tabSize: 4 })).toEqual({
      ok: true,
      diffReading: { fontSize: 14, wrap: true, tabSize: 4 },
    })
    expect(store.saveDiffReading).toHaveBeenCalledWith({ fontSize: 14, wrap: true, tabSize: 4 })
    expect(service.read().diffReading).toEqual({ fontSize: 14, wrap: true, tabSize: 4 })
  })

  it('rejects an invalid group before touching the store', () => {
    const store = fakeStore()
    const service = new DiffReadingService({ store })
    for (const input of [
      null,
      'wrap',
      {},
      { fontSize: 12, wrap: false },
      { fontSize: 15, wrap: false, tabSize: 8 },
      { fontSize: 12, wrap: 'false', tabSize: 8 },
      { fontSize: 12, wrap: false, tabSize: 8, extra: 1 },
    ]) {
      const result = service.update(input)
      expect(result.ok, JSON.stringify(input)).toBe(false)
      expect(result.reason.length).toBeGreaterThan(0)
    }
    expect(store.saveDiffReading).not.toHaveBeenCalled()
    expect(service.read().diffReading).toEqual({ ...DEFAULT_DIFF_READING })
  })

  it('reports a failed write instead of publishing it as saved', () => {
    const store = fakeStore({ fontSize: 13, wrap: true, tabSize: 2 })
    store.saveDiffReading = vi.fn(() => {
      throw Object.assign(new Error('access denied'), { code: 'EACCES' })
    })
    const service = new DiffReadingService({ store })
    expect(service.update({ fontSize: 16, wrap: false, tabSize: 8 })).toEqual({
      ok: false,
      reason: '无法保存 Diff 阅读设置，请检查用户数据目录的写入权限后重试。',
    })
    expect(service.read().diffReading).toEqual({ fontSize: 13, wrap: true, tabSize: 2 })
  })

  it('names the size limit instead of blaming the folder permission', () => {
    const store = fakeStore({ fontSize: 13, wrap: true, tabSize: 2 })
    store.saveDiffReading = vi.fn(() => {
      throw Object.assign(new Error(PREFERENCES_TOO_LARGE_MESSAGE), { code: PREFERENCES_TOO_LARGE })
    })
    const service = new DiffReadingService({ store })
    const result = service.update({ fontSize: 16, wrap: false, tabSize: 8 })
    expect(result).toEqual({
      ok: false,
      reason: 'Diff 阅读设置保存后会让偏好配置超过 64 KiB 上限，未保存。',
    })
    expect(result.reason).not.toContain('写入权限')
    expect(service.read().diffReading).toEqual({ fontSize: 13, wrap: true, tabSize: 2 })
  })

  it('reports an unreadable preferences file instead of a successful read', () => {
    const store = fakeStore()
    store.unreadable = true
    // 重新读取仍然失败：read 必须给出 ok:false，渲染层才不会把默认值当成已保存值。
    store.reload = vi.fn(function reload() {
      this.unreadable = true
      return { ok: false, value: this.value }
    })
    const service = new DiffReadingService({ store })
    const read = service.read()
    expect(read.ok).toBe(false)
    expect(read.reason).toContain('暂时无法读取')
    // 仍然给出默认快照，Diff 照常按默认值显示。
    expect(read.diffReading).toEqual({ ...DEFAULT_DIFF_READING })
    expect(store.reload).toHaveBeenCalled()
  })

  it('reopens saving after a retry re-reads the real configuration', () => {
    const store = fakeStore()
    store.unreadable = true
    store.reload = vi.fn(function reload() {
      this.unreadable = false
      this.value = { ...this.value, diffReading: { fontSize: 14, wrap: true, tabSize: 4 } }
      return { ok: true, value: this.value }
    })
    const service = new DiffReadingService({ store })
    expect(service.read()).toEqual({ ok: true, diffReading: { fontSize: 14, wrap: true, tabSize: 4 } })
    // 之后只改字号，其余两项来自刚读回的真实配置。
    expect(service.update({ fontSize: 16, wrap: true, tabSize: 4 })).toEqual({
      ok: true,
      diffReading: { fontSize: 16, wrap: true, tabSize: 4 },
    })
  })

  it('names the unreadable file when a save is refused because of it', () => {
    const store = fakeStore({ fontSize: 13, wrap: true, tabSize: 2 })
    store.saveDiffReading = vi.fn(() => {
      throw Object.assign(new Error(PREFERENCES_UNREADABLE_MESSAGE), { code: PREFERENCES_UNREADABLE })
    })
    const service = new DiffReadingService({ store })
    const result = service.update({ fontSize: 16, wrap: false, tabSize: 8 })
    expect(result).toEqual({
      ok: false,
      reason: '偏好配置暂时无法读取，Diff 阅读设置未保存。请稍后重试。',
    })
    expect(result.reason).not.toContain('写入权限')
    expect(service.read().diffReading).toEqual({ fontSize: 13, wrap: true, tabSize: 2 })
  })
})
