const { openRepositoryPath } = require('./repository-opener.cjs')
const { resolveGitDirectory } = require('./repository-service.cjs')
const { keyOf } = require('./worktree-inventory.cjs')
const fs = require('node:fs')

function directoryIdentity(directory) {
  const stat = fs.statSync(directory, { bigint: true })
  if (!stat.isDirectory() || !stat.ino) throw new Error('Invalid directory')
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/')
}

function readWorktreeIdentity(root) {
  // Git rewrites HEAD and index on normal operations. Pin only the roots.
  try {
    const git = resolveGitDirectory(root)
    if (!git || git === root) return null
    return directoryIdentity(root) + ':' + directoryIdentity(git)
  } catch { return null }
}

/**
 * A generation is a lease on one workbench, not a path supplied by the page.
 * A read may outlive its tab. Its service objects (including the preview caches)
 * stay bound to the original root for the entire call, even across awaits.
 */
class RepositoryContext {
  constructor({ createServices, onActivate = (_path) => {}, remember = (_root) => {}, identities = new Map() }) {
    this.createServices = createServices
    this.identities = identities
    this.onActivate = onActivate
    this.remember = remember
    this.active = createServices(null)
    this.generation = 0
    this.exclusive = false
    this.initialRead = null
  }

  async run(generation, exclusive, handler) {
    if (generation !== this.generation) throw new Error('仓库已切换，请在当前标签重新操作。')
    const scope = this.active
    if (!exclusive) return handler(scope)
    if (this.exclusive) throw new Error('仓库操作尚未完成，请稍后重试。')
    this.exclusive = true
    try {
      return await handler(scope)
    } finally {
      this.exclusive = false
    }
  }

  activate(scope) {
    this.active.dispose?.()
    this.invalidateInitialRead()
    this.active = scope
    this.generation++
    this.onActivate(scope.repository.cwd)
  }

  // Only the first renderer mount can reuse the startup validation. A read
  // used by a write preflight or by any later refresh always runs Git.
  invalidateInitialRead() {
    clearTimeout(this.initialRead?.expiry)
    this.initialRead = null
  }

  takeInitialRead() {
    const pending = this.initialRead
    this.invalidateInitialRead()
    if (!pending || this.active !== pending.scope || !pending.scope.commandService.worktree.isCurrent()) return null
    return pending.state
  }

  // Called inside an exclusive IPC (or during launch before the window exists).
  // Validate with fresh services before replacing the current ones. A failed
  // status read must not retarget further writes or move the watcher.
  async open(candidate, { requireRoot = false, remember = true, validateRoot = null, beforeActivate = null, startup = false } = {}) {
    let next
    let identity
    const result = await openRepositoryPath({
      candidate,
      requireRoot,
      validateRoot,
      matchesIdentity: root => {
        const current = readWorktreeIdentity(root)
        if (!current) return false
        identity ??= this.identities.get(keyOf(root)) ?? current
        return identity === current
      },
      commandService: this.active.commandService,
      repository: this.active.repository,
      repositoryFor: (root) => {
        next = this.createServices(root)
        next.commandService.bindWorktree(root, () => readWorktreeIdentity(root) === identity)
        return next.repository
      },
      remember: (root) => { if (remember) this.remember(root) },
      setRepositoryPath: (root) => {
        beforeActivate?.()
        this.identities.set(keyOf(root), identity)
        this.activate(next)
      },
    })
    if (startup && result.ok && this.active === next) {
      const expiry = setTimeout(() => this.invalidateInitialRead(), 3000)
      expiry.unref?.()
      this.initialRead = { scope: next, state: result.state, expiry }
    }
    return result
  }

  // Closing is not a Git operation. Try neighbours in distance order,
  // preferring the right one, and keep the original context on total failure.
  async closeActive(paths, beforeActivate) {
    const index = paths.indexOf(this.active.repository.cwd)
    if (index < 0) return { ok: false, message: '标签已关闭。' }
    if (paths.length === 1) {
      beforeActivate()
      this.clear()
      return { ok: true }
    }
    for (let offset = 1; offset < paths.length; offset++) {
      for (const candidate of [paths[index + offset], paths[index - offset]]) {
        if (!candidate) continue
        const result = await this.open(candidate, { requireRoot: true, beforeActivate })
        if (result.ok) return result
      }
    }
    return { ok: false, message: '其余仓库都无法打开，已保留当前标签。请先恢复目录或关闭失效标签。' }
  }

  clear() {
    this.activate(this.createServices(null))
  }
}

module.exports = { RepositoryContext, readWorktreeIdentity }
