const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { MAX_REPOSITORY_PATH } = require('./repository-opener.cjs')

const MAX_SESSION_BYTES = 2 * 1024 * 1024
const MAX_SAVED_TABS = 64
const MAX_DRAFT = 65536
const READ_ERROR = '无法读取上次的标签和草稿。原文件已保留，可在设置中清除。'
const SAVE_ERROR = '无法保存标签和草稿，本次修改仅在当前窗口有效。'
const SIZE_ERROR = '标签或草稿超过本地保存上限，请减少标签或缩短提交说明。'
const CLEAR_ERROR = '无法清除本地会话，请检查文件权限后重试。'

function validRoot(root) {
  return typeof root === 'string' && root.length <= MAX_REPOSITORY_PATH &&
    !root.includes('\0') && path.isAbsolute(root) && path.resolve(root) === root
}

function validView(view) {
  return view && typeof view.commitMessage === 'string' && typeof view.historyMode === 'boolean'
}

function readSession(file) {
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.size > MAX_SESSION_BYTES) throw new Error(READ_ERROR)
  const value = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (value?.version !== 1 || !Array.isArray(value.tabs) || value.tabs.length > MAX_SAVED_TABS) throw new Error(READ_ERROR)
  const tabs = new Map()
  for (const tab of value.tabs) {
    if (!validView(tab) || !validRoot(tab.path) || tabs.has(tab.path) || tab.commitMessage.length > MAX_DRAFT) {
      throw new Error(READ_ERROR)
    }
    tabs.set(tab.path, { commitMessage: tab.commitMessage, historyMode: tab.historyMode })
  }
  if (value.activePath !== null && !tabs.has(value.activePath)) throw new Error(READ_ERROR)
  return { tabs, activePath: value.activePath }
}

/** Only already-opened roots can be updated by the page. A file exists only
 * after explicit opt-in. Closing a tab removes its saved draft as well. */
class WorkspaceSession {
  constructor(file, onError = (_message) => {}) {
    this.file = file
    this.onError = onError
    this.tabs = new Map()
    // A closed root can be reopened with its in-window draft. Forget a pin
    // only after verified worktree removal, not on a normal close.
    this.identities = new Map()
    this.activePath = null
    this.pendingUpdatePath = null
    this.enabled = false
    this.unreadable = false
    this.error = ''
    this.timer = null
    try {
      const saved = readSession(file)
      this.enabled = true
      this.tabs = saved.tabs
      this.activePath = saved.activePath
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.unreadable = true
        this.error = READ_ERROR
      }
    }
  }

  launchCandidates({ explicit, resume, recent }) {
    const ordinary = this.enabled ? [this.activePath, ...this.tabs.keys()] : recent
    return [...new Set([explicit, resume, ...ordinary].filter(validRoot))]
  }

  // Keep an offline update draft accessible as its own tab. The separate
  // updater copy survives a fallback launch, even when regular restore is off.
  restoreUpdate(resume) {
    if (!resume || !validRoot(resume.repoPath) || typeof resume.commitMessage !== 'string' ||
      resume.commitMessage.length > MAX_DRAFT) return
    this.pendingUpdatePath = resume.repoPath
    this.tabs.set(resume.repoPath, {
      commitMessage: resume.commitMessage, historyMode: resume.historyMode === true,
    })
  }

  activeUpdate() {
    const root = this.pendingUpdatePath
    if (!root || root !== this.activePath) return null
    return { repoPath: root, ...this.tabs.get(root) }
  }

  acknowledgeUpdate(root, clear) {
    if (!root || root !== this.pendingUpdatePath) return false
    clear()
    this.pendingUpdatePath = null
    return true
  }

  snapshot(includeDrafts = true) {
    return {
      enabled: this.enabled,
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
    this.flush()
  }

  forget(root) {
    this.tabs.delete(root)
    if (this.activePath === root) this.activePath = null
    this.flush()
  }

  update(view) {
    const current = this.tabs.get(this.activePath)
    if (!current || !validView(view)) return false
    if (current.commitMessage === view.commitMessage && current.historyMode === view.historyMode) return true
    this.tabs.set(this.activePath, { commitMessage: view.commitMessage, historyMode: view.historyMode })
    if (this.enabled) {
      clearTimeout(this.timer)
      this.timer = setTimeout(() => this.flush(), 350)
      this.timer.unref?.()
    }
    return true
  }

  setEnabled(enabled) {
    if (typeof enabled !== 'boolean' || (enabled && this.unreadable)) return false
    if (enabled) {
      const previous = this.enabled
      this.enabled = true
      if (this.flush()) return true
      this.enabled = previous
      return false
    }
    try {
      fs.rmSync(this.file, { force: true })
      clearTimeout(this.timer)
      this.timer = null
      this.enabled = false
      this.unreadable = false
      this.report('')
      return true
    } catch {
      this.report(CLEAR_ERROR)
      return false
    }
  }

  report(message) {
    if (message === this.error) return
    this.error = message
    this.onError(message)
  }

  flush() {
    clearTimeout(this.timer)
    this.timer = null
    if (!this.enabled) return true
    const { activePath, tabs } = this.snapshot()
    if (tabs.length > MAX_SAVED_TABS || tabs.some((tab) => tab.commitMessage.length > MAX_DRAFT)) {
      this.report(SIZE_ERROR)
      return false
    }
    const json = JSON.stringify({ version: 1, activePath, tabs })
    if (Buffer.byteLength(json) > MAX_SESSION_BYTES) {
      this.report(SIZE_ERROR)
      return false
    }
    const temporary = this.file + '.' + randomUUID() + '.tmp'
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(temporary, json, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      fs.renameSync(temporary, this.file)
      this.report('')
      return true
    } catch {
      try { fs.rmSync(temporary, { force: true }) } catch { /* keep the original failure */ }
      this.report(SAVE_ERROR)
      return false
    }
  }

  finish() {
    if (this.timer) this.flush()
  }
}

module.exports = { WorkspaceSession, MAX_SESSION_BYTES, MAX_SAVED_TABS, MAX_DRAFT }
