const { randomUUID } = require('node:crypto')
const { keyOf } = require('./worktree-inventory.cjs')
const { readWorktreeIdentity } = require('./repository-context.cjs')
const { validRoot, validIdentity, validMessage } = require('./session-format.cjs')
const { READ_ERROR } = require('./update-store.cjs')

const PURPOSE = 'gitglass.update.draft'
const PENDING = '上次更新的草稿尚未恢复。请先打开原标签，或备份草稿后关闭该标签。'
const FAILED = '无法保存当前草稿，更新未开始。'
const CHANGED = '无法确认原工作树，更新未开始。请检查目录后重试。'
const UNREADABLE = '无法读取更新前的草稿。记录已保留，请核对 Windows 账户后重启，或在软件更新中清除。'
const CONFLICT = '更新记录与普通会话中的仓库或草稿不同。请先备份当前草稿，关闭对应标签后重启，或在软件更新中清除更新记录。'

function check(value) {
  if (!value) throw new Error(UNREADABLE)
}

async function encode(protection, view) {
  const { repoPath, identity, historyMode, commitMessage } = view
  const data = { version: 2, repoPath, identity, historyMode }
  if (commitMessage) data.draft = await protection.seal(PURPOSE, { repoPath, identity, historyMode, commitMessage })
  return data
}

async function decode(protection, data) {
  check(validRoot(data?.repoPath) && typeof data.historyMode === 'boolean')
  const { repoPath, historyMode } = data
  // 0.7.0 and earlier had no filesystem identity. Preserve the original
  // path and let the normal repository opener verify it on first use.
  if (!Object.hasOwn(data, 'version')) {
    check(validMessage(data.commitMessage) && !Object.hasOwn(data, 'draft'))
    return { repoPath, historyMode, commitMessage: data.commitMessage, identity: null }
  }
  const { identity } = data
  check(data.version === 2 && !Object.hasOwn(data, 'commitMessage') && (identity === null || validIdentity(identity)))
  if (!Object.hasOwn(data, 'draft')) return { repoPath, identity, historyMode, commitMessage: '' }
  const value = await protection.open(PURPOSE, data.draft)
  check(value?.repoPath === repoPath && value.identity === identity && value.historyMode === historyMode)
  check(validMessage(value.commitMessage) && value.commitMessage)
  return { repoPath, identity, historyMode, commitMessage: value.commitMessage }
}

// The one-shot updater copy is independent of the user's ordinary restore
// mode. Only the main process can pick its directory or read a protected value.
class UpdateRecovery {
  constructor(store, workspace, protection) {
    this.store = store
    this.workspace = workspace
    this.protection = protection
    this.problem = null
    this.prepared = null
    this.receipt = null
  }

  async load() {
    const { store, workspace } = this
    if (store.unreadable) {
      this.problem = { message: READ_ERROR, canClear: false }
      return
    }
    const data = store.value.resume
    if (data === null) return
    try {
      // An older, repository-less installation had no draft to deliver.
      if (data?.repoPath === null && data.commitMessage === '' && !Object.hasOwn(data, 'version')) {
        store.save({ resume: null })
        return
      }
      const view = await decode(this.protection, data)
      const key = keyOf(view.repoPath)
      const existing = [...workspace.tabs.keys()].find(path => keyOf(path) === key)
      const identity = workspace.identities.get(key)
      const draft = workspace.tabs.get(existing)?.commitMessage
      if ((existing && existing !== view.repoPath) || (identity && view.identity && identity !== view.identity) ||
        (draft && draft !== view.commitMessage)) {
        this.problem = { message: CONFLICT, canClear: true }
        return
      }
      if (!data.version) {
        view.identity = identity || readWorktreeIdentity(view.repoPath)
        // A failed migration leaves the old file untouched. The user can
        // still receive the original draft or take a copy from its offline tab.
        try { store.save({ resume: await encode(this.protection, view) }) } catch { /* kept until acknowledgement */ }
      }
      if (view.identity) workspace.identities.set(key, view.identity)
      workspace.restoreUpdate(view)
    } catch {
      this.problem = { message: UNREADABLE, canClear: true }
    }
  }

  clearProblem() {
    if (!this.problem?.canClear) return false
    this.store.save({ resume: null })
    this.problem = null
    return true
  }

  get status() {
    if (this.problem) return this.problem
    const pending = this.workspace.pendingUpdatePath
    if (!pending || pending === this.workspace.activePath) return null
    // The only pending data without a version is a legacy file whose
    // migration failed. Tell the user before another installation.
    const message = this.store.value.resume?.version === 2 ? PENDING
      : '旧版更新草稿仍以明文保留。请核对系统保护和文件权限，打开原标签，或备份草稿后关闭该标签。'
    return { message, canClear: false }
  }

  matches(root, identity) {
    return validRoot(root) && validIdentity(identity) && this.workspace.activePath === root &&
      this.workspace.identities.get(keyOf(root)) === identity && readWorktreeIdentity(root) === identity
  }

  // Called with the operation gate held. Check the directory both before
  // and after async storage work, then write one record for this attempt.
  async prepare(root, session) {
    const { store, workspace } = this
    if (this.problem) throw new Error(this.problem.message)
    if (store.value.resume !== null) throw new Error(PENDING)
    if (!validMessage(session?.commitMessage) || typeof session.historyMode !== 'boolean') throw new Error(FAILED)
    const { commitMessage, historyMode } = session
    if (!root) {
      if (commitMessage || workspace.activePath || !await workspace.flush()) throw new Error(FAILED)
      return
    }
    const identity = workspace.identities.get(keyOf(root))
    if (!this.matches(root, identity)) throw new Error(CHANGED)
    if (!workspace.update(session) || !await workspace.flush()) throw new Error(FAILED)
    let resume
    try { resume = await encode(this.protection, { repoPath: root, identity, historyMode, commitMessage }) }
    catch { throw new Error('Windows 无法保护更新前的草稿，更新未开始。请备份草稿后重试。') }
    if (!this.matches(root, identity)) throw new Error(CHANGED)
    if (store.value.resume !== null) throw new Error(PENDING)
    try { store.save({ resume }) } catch { throw new Error(FAILED) }
    this.prepared = resume
  }

  rollback() {
    if (this.prepared && this.store.value.resume === this.prepared) this.store.save({ resume: null })
    this.prepared = null
  }

  offer(generation) {
    const view = this.workspace.activeUpdate()
    if (!view) return null
    const identity = this.workspace.identities.get(keyOf(view.repoPath))
    if (!this.matches(view.repoPath, identity)) return null
    this.receipt = { generation, root: view.repoPath, identity, token: randomUUID() }
    return { ...view, receipt: this.receipt.token }
  }

  consume(generation, token) {
    const receipt = this.receipt
    if (!receipt || receipt.generation !== generation || receipt.token !== token ||
      !this.matches(receipt.root, receipt.identity)) return false
    return this.acknowledge(receipt.root)
  }

  acknowledge(root) {
    const cleared = this.workspace.acknowledgeUpdate(root, () => this.store.save({ resume: null }))
    if (cleared) this.receipt = null
    return cleared
  }
}

module.exports = { UpdateRecovery }
