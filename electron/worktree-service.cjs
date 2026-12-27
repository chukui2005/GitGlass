const { isDeepStrictEqual } = require('node:util')
const fs = require('node:fs/promises')
const { redactCredentials } = require('./git-command-service.cjs')
const { checkRemoval } = require('./worktree-removal.cjs')
const { creation, hasKeys, INVALID } = require('./worktree-creation.cjs')
const {
  inspectWorktrees, identifyTree, resolveTree, keyOf, WorktreeError, check, INCOMPLETE, UNAVAILABLE,
} = require('./worktree-inventory.cjs')

const EXPIRED = '工作树计划已失效，请刷新并重新预览。'
const FAILED = '工作树命令未成功。请检查命令账本、分支和目录后再操作。'
const UNCONFIRMED = 'Git 已执行成功，但无法核实工作树结果。请刷新清单，避免重复执行。'
const MAX_AGE_MS = 5 * 60 * 1000

function failure(error, fallback) {
  return { ok: false, reason: error instanceof WorktreeError ? error.message : fallback }
}

async function verifyTarget(repository, inventory, root) {
  const tree = inventory.trees.find(entry => entry.path === root)
  check(tree?.available, UNAVAILABLE)
  const { gitDir, common } = await resolveTree(repository, tree.path)
  check(keyOf(common) === keyOf(inventory.common) &&
    keyOf(gitDir) === keyOf(inventory.identities.get(tree.path).gitDir), UNAVAILABLE)
  return tree
}

async function management(repository, inventory, input) {
  const { kind, path } = input
  const locking = kind === 'lock'
  check(hasKeys(input, locking ? ['kind', 'path', 'reason'] : ['kind', 'path']), INVALID)
  const tree = await verifyTarget(repository, inventory, path)
  check(!tree.main, '主工作树不能锁定、解锁或移除。')
  const { branch, head } = tree
  const identity = inventory.identities.get(path)
  if (kind === 'remove') {
    await checkRemoval(repository, inventory, tree)
    return {
      intent: 'Remove worktree', argv: ['worktree', 'remove', '--', path],
      identity, details: { kind, path, branch, head },
    }
  }
  check(locking !== tree.locked, '工作树锁定状态已变化，请刷新清单。')
  const reason = locking ? input.reason : tree.lockReason
  if (locking) {
    check(typeof reason === 'string' && reason.length <= 200 && !/[\r\n\0]|\p{Surrogate}/u.test(reason) &&
      reason.trim() === reason && redactCredentials(reason) === reason, '锁定原因限 200 个字符，请使用不含凭据的单行文字。')
  }
  return {
    intent: locking ? 'Lock worktree' : 'Unlock worktree',
    argv: ['worktree', kind, ...(locking && reason ? ['--reason', reason] : []), '--', path],
    identity, details: { kind, path, branch, head, lockReason: reason },
  }
}

async function reflectsChange({ trees, branches }, details) {
  const target = trees.find(tree => tree.path === details.path)
  if (details.kind === 'remove') {
    try {
      await fs.lstat(details.path)
      return false
    } catch (error) {
      return error.code === 'ENOENT' && !target &&
        branches.some(branch => branch.name === details.branch && branch.head === details.head)
    }
  }
  if (!target?.available || target.branch !== details.branch || target.head !== details.head) return false
  if (details.kind === 'lock') return target.locked && target.lockReason === details.lockReason
  return !target.locked
}

class WorktreeService {
  constructor(repository, isOpen = (_root) => false, now = Date.now) {
    this.repository = repository
    this.isOpen = isOpen
    this.now = now
  }

  async list() {
    try {
      const { trees, branches } = await inspectWorktrees(this.repository, this.isOpen)
      return { ok: true, trees, branches }
    } catch (error) {
      return { ...failure(error, INCOMPLETE), trees: [], branches: [] }
    }
  }

  async resolveOpen(root) {
    try {
      const inventory = await inspectWorktrees(this.repository, this.isOpen)
      const tree = await verifyTarget(this.repository, inventory, root)
      const original = inventory.identities.get(tree.path)
      const validateRoot = async openedRoot => {
        if (keyOf(openedRoot) !== keyOf(tree.path)) return false
        try {
          return isDeepStrictEqual(original, await identifyTree(tree, inventory.common))
        } catch { return false }
      }
      return { ok: true, path: tree.path, validateRoot }
    } catch (error) {
      return failure(error, UNAVAILABLE)
    }
  }

  async describe(input) {
    check(input && typeof input === 'object' && !Array.isArray(input), INVALID)
    const inventory = await inspectWorktrees(this.repository, this.isOpen)
    const operation = ['lock', 'unlock', 'remove'].includes(input.kind)
      ? await management(this.repository, inventory, input)
      : await creation(this.repository, inventory, input)
    const current = inventory.trees.find(tree => tree.current)
    return {
      ...operation, active: inventory.active, commonId: inventory.commonId,
      root: current.path, branch: current.branch, head: current.head,
    }
  }

  async prepare(input) {
    try {
      const snapshot = await this.describe(input)
      const plan = this.repository.plan(snapshot.argv, snapshot.intent)
      this.repository.rememberPreview(plan.operationId, {
        family: 'worktree', input: { ...input }, snapshot, created: this.now(),
      })
      return { ok: true, plan: { ...plan, ...snapshot.details } }
    } catch (error) {
      return { ...failure(error, UNAVAILABLE), plan: null }
    }
  }

  async execute(request) {
    const repository = this.repository
    const operationId = request?.operationId
    const saved = repository.takePreview(operationId, 'worktree')
    let reviewed
    try {
      check(saved, EXPIRED)
      const details = saved.snapshot.details
      if (details.kind === 'remove') {
        check(hasKeys(request, ['operationId', 'confirmation']) && request.confirmation === details.branch,
          '输入的分支名与移除计划不符，请重新预览。')
      } else check(hasKeys(request, ['operationId']), EXPIRED)
      const age = this.now() - saved.created
      check(age >= 0 && age < MAX_AGE_MS, EXPIRED)
      reviewed = saved.snapshot
      const current = await this.describe(saved.input)
      check(isDeepStrictEqual(reviewed, current), EXPIRED)
    } catch (error) {
      const result = failure(error, UNAVAILABLE)
      const execution = repository.commands.recordRejection({
        intent: saved?.snapshot.intent || 'Manage worktrees', source: 'user',
        cwd: repository.cwd, stderr: result.reason, userMessage: result.reason,
      })
      return { ...result, execution }
    }

    const execution = await repository.run(reviewed.argv, reviewed.intent, 'user', operationId)
    if (!execution.ok) return { ok: false, execution, reason: FAILED }
    const inventory = await this.list()
    const verified = inventory.ok && await reflectsChange(inventory, reviewed.details)
    if (verified && reviewed.details.kind === 'remove') {
      return { ok: true, execution, inventory, reason: '', removedPath: reviewed.details.path }
    }
    return { ok: Boolean(verified), execution, inventory, reason: verified ? '' : UNCONFIRMED }
  }
}

module.exports = { WorktreeService }
