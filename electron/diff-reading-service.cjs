const {
  DEFAULT_DIFF_READING,
  isPreferencesStaleError,
  isPreferencesTooLargeError,
  isPreferencesUnreadableError,
  parseDiffReadingUpdate,
} = require('./preferences-store.cjs')

/**
 * @typedef {{ fontSize: 11 | 12 | 13 | 14 | 16, wrap: boolean, tabSize: 2 | 4 | 8 }} DiffReading
 * @typedef {{ diffReading: DiffReading }} DiffReadingSnapshot
 * @typedef {object} PreferencesStoreLike
 * @property {{ diffReading: DiffReading }} value
 * @property {boolean} [unreadable]
 * @property {() => { ok: boolean }} [reload]
 * @property {(group: string) => void} [confirmGroup]
 * @property {(diffReading: DiffReading) => DiffReading} saveDiffReading
 */

// The diff reading group is display-only. It is deliberately not broadcast: the
// settings dialog is the only writer and it already receives the committed
// snapshot as the invoke response, so a push channel would only duplicate that
// answer. Appearance still broadcasts because the operating system can change
// the theme without the renderer asking.
class DiffReadingService {
  /** @param {{ store: PreferencesStoreLike }} options */
  constructor({ store }) {
    this.store = store
  }

  /** @returns {DiffReadingSnapshot} */
  snapshot() {
    const stored = this.store.value.diffReading || DEFAULT_DIFF_READING
    return {
      diffReading: {
        fontSize: stored.fontSize,
        wrap: stored.wrap,
        tabSize: stored.tabSize,
      },
    }
  }

  /**
   * Read the saved group. When the preferences file exists but could not be read
   * at startup, one more read is attempted here: if it now succeeds the real
   * values come back and the settings surface may save again; if it still fails
   * the reply is `ok: false` so the renderer keeps showing the defaults without
   * pretending they are the saved values.
   *
   * @returns {{ ok: true } & DiffReadingSnapshot | { ok: false, reason: string, diffReading: DiffReading }}
   */
  read() {
    if (this.store.unreadable && typeof this.store.reload === 'function') {
      this.store.reload()
    }
    if (this.store.unreadable) {
      return {
        ok: false,
        reason: '偏好配置暂时无法读取，Diff 阅读设置将使用默认值。',
        ...this.snapshot(),
      }
    }
    // 真实值已经读回内存：本组现在可以写入了。
    if (typeof this.store.confirmGroup === 'function') this.store.confirmGroup('diffReading')
    return { ok: true, ...this.snapshot() }
  }

  /**
   * Persist a complete diff reading group. Invalid input is rejected before it
   * reaches the disk; a failed write keeps the previous snapshot and is
   * reported as a failure instead of being published as saved. A save that
   * would push the preferences file past the read limit, or one attempted while
   * the existing file is still unreadable, is refused with its own reason.
   *
   * @param {unknown} input
   * @returns {{ ok: true } & DiffReadingSnapshot | { ok: false, reason: string }}
   */
  update(input) {
    const parsed = parseDiffReadingUpdate(input)
    if (parsed.ok === false) return { ok: false, reason: parsed.reason }
    try {
      this.store.saveDiffReading(parsed.diffReading)
    } catch (error) {
      if (isPreferencesTooLargeError(error)) {
        return { ok: false, reason: 'Diff 阅读设置保存后会让偏好配置超过 64 KiB 上限，未保存。' }
      }
      if (isPreferencesUnreadableError(error)) {
        return { ok: false, reason: '偏好配置暂时无法读取，Diff 阅读设置未保存。请稍后重试。' }
      }
      if (isPreferencesStaleError(error)) {
        return { ok: false, reason: 'Diff 阅读设置来自旧的默认值，未保存。请重新读取偏好后再修改。' }
      }
      return { ok: false, reason: '无法保存 Diff 阅读设置，请检查用户数据目录的写入权限后重试。' }
    }
    return { ok: true, ...this.snapshot() }
  }
}

module.exports = {
  DEFAULT_DIFF_READING,
  DiffReadingService,
}
