const { DEFAULT_DIFF_READING, isPreferencesTooLargeError, parseDiffReadingUpdate } = require('./preferences-store.cjs')

/**
 * @typedef {{ fontSize: 11 | 12 | 13 | 14 | 16, wrap: boolean, tabSize: 2 | 4 | 8 }} DiffReading
 * @typedef {{ diffReading: DiffReading }} DiffReadingSnapshot
 * @typedef {object} PreferencesStoreLike
 * @property {{ diffReading: DiffReading }} value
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

  /** @returns {{ ok: true } & DiffReadingSnapshot} */
  read() {
    return { ok: true, ...this.snapshot() }
  }

  /**
   * Persist a complete diff reading group. Invalid input is rejected before it
   * reaches the disk; a failed write keeps the previous snapshot and is
   * reported as a failure instead of being published as saved. A save that
   * would push the preferences file past the read limit is refused with its own
   * reason, because "check the folder's write permission" would be misleading.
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
      return { ok: false, reason: '无法保存 Diff 阅读设置，请检查用户数据目录的写入权限后重试。' }
    }
    return { ok: true, ...this.snapshot() }
  }
}

module.exports = {
  DEFAULT_DIFF_READING,
  DiffReadingService,
}
