const fs = require('node:fs')
const { replaceJson } = require('./atomic-json.cjs')
const { DraftProtection, ProtectionError } = require('./draft-protection.cjs')
const {
  readSession, serializeSession, validRoot, MAX_SESSION_BYTES, MAX_SAVED_TABS, MAX_DRAFT, SizeError,
} = require('./session-format.cjs')

const READ_ERROR = '无法读取上次的标签和草稿。原文件已保留，可在设置中清除。'
const SAVE_ERROR = '无法保存标签和草稿，本次修改仅在当前窗口有效。'
const SIZE_ERROR = '标签或草稿超过本地保存上限，请减少标签或缩短提交说明。'
const CLEAR_ERROR = '无法清除本地会话，请检查文件权限后重试。'
const PROTECT_ERROR = 'Windows 无法保护提交草稿。原有文件已保留，可重试或改为只保存标签。'
const DECRYPT_ERROR = '无法在当前 Windows 账户下读取草稿。原文件已保留，请检查账户或在设置中明确清除。'
const MIGRATION_ERROR = '旧版明文会话尚未迁移。原文件已保留，请检查系统保护和目录权限后重试。'

class WorkspaceSession {
  constructor(file, onError, protection) {
    this.file = file
    this.onError = onError
    this.protection = protection
    this.tabs = new Map()
    // Closed tabs can still be reopened with their in-window drafts.
    this.identities = new Map()
    this.activePath = null
    this.pendingUpdatePath = null
    this.pendingUpdateView = null
    this.mode = 'off'
    this.unreadable = false
    this.legacy = false
    this.error = ''
    this.timer = null
    this.revision = 0
    this.savedRevision = 0
    this.queue = Promise.resolve(true)
    this.pending = 0
  }

  static async open(file, onError = (_message) => {}, protection = new DraftProtection(null)) {
    const session = new WorkspaceSession(file, onError, protection)
    try {
      const saved = await readSession(file, protection)
      if (saved) {
        session.tabs = saved.tabs
        session.identities = saved.identities
        session.activePath = saved.activePath
        session.mode = saved.mode
        session.legacy = saved.legacy
        if (saved.legacy) session.revision++
      }
    } catch (error) {
      session.unreadable = true
      session.error = error instanceof ProtectionError ? DECRYPT_ERROR : READ_ERROR
    }
    return session
  }

  get enabled() { return this.mode !== 'off' }

  launchCandidates({ explicit, resume, recent }) {
    const ordinary = this.enabled ? [this.activePath, ...this.tabs.keys()] : recent
    return [...new Set([explicit, resume, ...ordinary].filter(validRoot))]
  }

  // Keep an offline update draft accessible as its own tab. The separate
  // updater copy survives a fallback launch, even when regular restore is off.
  restoreUpdate(resume) {
    if (!resume || !validRoot(resume.repoPath) || typeof resume.commitMessage !== 'string' ||
      resume.commitMessage.length > MAX_DRAFT) return
    this.revision++
    this.pendingUpdatePath = resume.repoPath
    this.pendingUpdateView = {
      commitMessage: resume.commitMessage, historyMode: resume.historyMode === true,
    }
    this.tabs.set(resume.repoPath, this.pendingUpdateView)
  }

  activeUpdate() {
    const root = this.pendingUpdatePath
    if (!root || root !== this.activePath) return null
    return { repoPath: root, ...this.pendingUpdateView }
  }

  acknowledgeUpdate(root, clear) {
    if (!root || root !== this.pendingUpdatePath) return false
    clear()
    this.pendingUpdatePath = null
    this.pendingUpdateView = null
    return true
  }

  snapshot(includeDrafts = true) {
    return {
      enabled: this.enabled,
      mode: this.mode,
      unreadable: this.unreadable,
      error: this.error,
      activePath: this.activePath,
      tabs: [...this.tabs].map(([root, view]) => includeDrafts
        ? { path: root, ...view }
        : { path: root, historyMode: view.historyMode }),
    }
  }

  activate(root) {
    if (root && !this.tabs.has(root)) this.tabs.set(root, { commitMessage: '', historyMode: false })
    this.activePath = root
    this.revision++
    void this.flush()
  }

  forget(root) {
    this.tabs.delete(root)
    if (this.activePath === root) this.activePath = null
    this.revision++
    void this.flush()
  }

  update(view) {
    const current = this.tabs.get(this.activePath)
    if (!current || typeof view?.commitMessage !== 'string' || typeof view.historyMode !== 'boolean') return false
    if (current.commitMessage === view.commitMessage && current.historyMode === view.historyMode) return true
    const persist = this.mode !== 'tabs' || view.historyMode !== current.historyMode || this.pending
    this.tabs.set(this.activePath, { commitMessage: view.commitMessage, historyMode: view.historyMode })
    if (persist) this.revision++
    if (this.enabled && persist) {
      this.cancelTimer()
      this.timer = setTimeout(() => { void this.flush() }, 350)
      this.timer.unref?.()
    }
    return true
  }

  cancelTimer() {
    clearTimeout(this.timer)
    this.timer = null
  }

  report(message) {
    if (message === this.error) return
    this.error = message
    this.onError(message)
  }

  // Encryption is asynchronous. Serialize changes of mode, deletion and writes
  // in request order. A stale timer always checks the mode at execution time.
  enqueue(action) {
    this.pending++
    const run = async () => {
      try { return await action() }
      finally { this.pending-- }
    }
    this.queue = this.queue.then(run, run)
    return this.queue
  }

  async persist(mode) {
    try {
      // Discard an obsolete encrypted snapshot if an edit or tab switch
      // arrived during the OS call. The disk only receives the newest one.
      for (;;) {
        const revision = this.revision
        const json = await serializeSession(this, mode, this.protection)
        if (revision !== this.revision) continue
        replaceJson(this.file, json)
        this.savedRevision = revision
        this.legacy = false
        this.mode = mode
        this.report('')
        return true
      }
    } catch (error) {
      this.report(this.legacy ? MIGRATION_ERROR : error instanceof SizeError ? SIZE_ERROR
        : error instanceof ProtectionError ? PROTECT_ERROR : SAVE_ERROR)
      return false
    }
  }

  async setEnabled(value) {
    const mode = value === true ? 'protected' : value === false ? 'off' : value
    if (!['off', 'tabs', 'protected'].includes(mode)) return false
    this.cancelTimer()
    return this.enqueue(() => {
      if (mode !== 'off') return this.unreadable ? false : this.persist(mode)
      try {
        fs.rmSync(this.file, { force: true })
        this.cancelTimer()
        this.mode = 'off'
        this.unreadable = false
        this.legacy = false
        this.report('')
        return true
      } catch {
        this.report(CLEAR_ERROR)
        return false
      }
    })
  }

  flush() {
    this.cancelTimer()
    if (!this.enabled && !this.pending) return Promise.resolve(true)
    return this.enqueue(() => {
      if (!this.enabled || this.savedRevision === this.revision) return true
      return this.persist(this.mode)
    })
  }

  get needsFlush() {
    return this.pending > 0 || (this.enabled && this.savedRevision !== this.revision)
  }

  finish() { return this.flush() }
}

module.exports = { WorkspaceSession, MAX_SESSION_BYTES, MAX_SAVED_TABS, MAX_DRAFT }
