const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const {
  check, keyOf, inspectWorktrees, verifyTarget, removedTree, failure, MAX_AGE_MS,
  WorktreeError, localGitEnvironment,
} = require('./worktree-inventory.cjs')
const { hasKeys, destination } = require('./worktree-creation.cjs')
const { checkCleanTree, checkAttributes } = require('./worktree-removal.cjs')
const { inspectGit } = require('./diagnostic-git.cjs')
const { NO_HOOKS_CONFIG } = require('./git-command-service.cjs')
const { readWorktreeIdentity } = require('./repository-context.cjs')
const { startRange, mark, calculate } = require('./bisection-range.cjs')
const { safeRelative } = require('./conflict-file.cjs')

const EXPIRED = '排查进度或确认已变化。请重新查看排查并预览。'
const MOVED = '不能确认隔离目录、提交或锁定状态。请关闭对应标签并检查工作树，或保留目录结束。'
const FAILED = '未能确认排查结果。请先在工作树列表和命令账本核对目录，不要重复执行。'
const SPECIAL = '候选提交包含子模块、链接或特殊过滤器，或无法确认文件属性。请改用独立的本地克隆。'
// A candidate is for manual testing. Never run the project's post-checkout
// script while creating or advancing the isolated checkout.
const CHECKOUT = ['-c', 'submodule.recurse=false', '-c', 'core.fsmonitor=false', ...NO_HOOKS_CONFIG]

function state(session) {
  if (!session) return null
  const { revision, range, path, checkout } = session
  return { revision, range, path, checkout }
}

async function checkCandidate(repository, oid) {
  const { stdout } = await inspectGit(repository, ['ls-tree', '-r', '-z', oid],
    'Inspect bisection checkout', { reason: SPECIAL })
  if (!stdout) return
  check(stdout.endsWith('\0'), SPECIAL)
  const names = stdout.slice(0, -1).split('\0').map(line => {
    const match = /^100(?:644|755) blob [a-f0-9]+\t(.+)$/u.exec(line)
    check(match && safeRelative(match[1]) && !match[1].startsWith('"'), SPECIAL)
    return match[1]
  })
  try { await checkAttributes(repository, repository.cwd, names, oid) }
  catch { throw new WorktreeError(SPECIAL) }
}

async function verifyIsolation(repository, inventory, snapshot) {
  check(isDeepStrictEqual(snapshot.active, inventory.active) && snapshot.commonId === inventory.commonId, MOVED)
  const tree = await verifyTarget(repository, inventory, snapshot.path, MOVED)
  check(!tree.main && !tree.current && !tree.open && !tree.locked && tree.detached &&
    tree.head === snapshot.checkout, MOVED)
  const identity = inventory.identities.get(tree.path)
  if (snapshot.identity) check(isDeepStrictEqual(identity, snapshot.identity), MOVED)
  return { tree, identity }
}

class IsolatedBisection {
  constructor(repository, isOpen = (_root) => false, sessions = new Map(), now = Date.now) {
    this.repository = repository
    this.isOpen = isOpen
    this.sessions = sessions
    this.now = now
  }

  get key() { return keyOf(this.repository.cwd) }

  get session() {
    const saved = this.sessions.get(this.key)
    if (!saved) return null
    const { rootId, gitId } = saved.active
    return readWorktreeIdentity(this.repository.cwd) === rootId + ':' + gitId ? saved : null
  }

  status() { return state(this.session) }

  async describe(input) {
    const session = this.session
    const repository = this.repository
    const kind = input?.kind
    const starting = kind === 'start'
    if (starting) {
      check(!session && hasKeys(input, ['kind', 'good', 'bad', 'parent', 'name']), EXPIRED)
    } else {
      check(session && input?.revision === session.revision, EXPIRED)
      if (kind === 'mark') check(hasKeys(input, ['kind', 'revision', 'verdict']), EXPIRED)
      else check(['keep', 'remove'].includes(kind) && hasKeys(input, ['kind', 'revision']), EXPIRED)
    }

    const previous = session?.revision || ''
    const cwd = repository.cwd
    if (kind === 'keep') {
      return { kind, previous, cwd, path: session.path, intent: 'Finish bisection', argv: [] }
    }
    // Ranking and attribute checks can take long enough for a build to
    // produce new files. Validate the checkout after this work, not before.
    const range = kind === 'remove' ? null
      : await calculate(repository, starting ? await startRange(repository, input) : mark(session.range, input.verdict))
    const oid = range?.current?.oid
    if (oid) await checkCandidate(repository, oid)
    const inventory = await inspectWorktrees(repository, this.isOpen)
    const { active, commonId } = inventory
    const base = { kind, previous, active, commonId, cwd }
    if (session) {
      const { tree } = await verifyIsolation(repository, inventory, session)
      await checkCleanTree(repository, inventory, tree)
    }
    if (kind === 'remove') {
      return {
        ...base, path: session.path, confirmation: path.basename(session.path),
        intent: 'Remove bisection worktree', argv: ['worktree', 'remove', '--', session.path],
      }
    }

    const next = {
      ...base, range, verdict: input.verdict, checkout: oid || session?.checkout || '',
      path: session?.path || '', identity: session?.identity,
    }
    if (!oid) return { ...next, intent: 'Record bisection result', argv: [] }
    if (starting) {
      const { target, id } = await destination(input, inventory)
      return {
        ...next, path: target, parentId: id, intent: 'Create bisection worktree',
        argv: [...CHECKOUT, 'worktree', 'add', '--quiet', '--detach', '--', target, oid],
      }
    }
    return {
      ...next, cwd: session.path, intent: 'Switch bisection commit',
      argv: [...CHECKOUT, 'switch', '--quiet', '--no-overwrite-ignore', '--detach', oid],
    }
  }

  async prepare(input) {
    try {
      const snapshot = await this.describe(input)
      const { argv, cwd, intent, kind, path, range, verdict, confirmation } = {
        range: null, verdict: '', confirmation: '', ...snapshot,
      }
      const { operationId, displayCommand } = this.repository.commands.plan({ argv, cwd, intent })
      this.repository.rememberPreview(operationId, {
        family: 'bisection', created: this.now(), input: { ...input }, snapshot,
      })
      return { ok: true, plan: { operationId, kind, path, range, verdict, confirmation, cwd, command: argv.length ? displayCommand : '' } }
    } catch (error) { return failure(error, MOVED) }
  }

  async execute(request) {
    const { repository } = this
    const operationId = request?.operationId
    const saved = repository.takePreview(operationId, 'bisection')
    const snapshot = saved?.snapshot
    try {
      const age = this.now() - saved?.created
      check(saved && age >= 0 && age < MAX_AGE_MS, EXPIRED)
      if (snapshot.kind === 'remove') {
        check(hasKeys(request, ['operationId', 'confirmation']) && request.confirmation === snapshot.confirmation,
          '输入的目录名与排查计划不符，请重新预览。')
      } else check(hasKeys(request, ['operationId']), EXPIRED)
      check(isDeepStrictEqual(snapshot, await this.describe(saved.input)), EXPIRED)
    } catch (error) {
      const result = failure(error, MOVED)
      const execution = repository.commands.recordRejection({
        intent: snapshot?.intent || 'Review bisection', source: 'user', cwd: repository.cwd,
        operationId: saved ? operationId : null, stderr: result.reason, userMessage: result.reason,
      })
      return { ...result, execution }
    }

    const { argv, intent, cwd, kind, path: target } = snapshot
    const execution = argv.length
      ? await repository.commands.run({ argv, intent, cwd, source: 'user', operationId, env: localGitEnvironment(cwd), retainOutput: false })
      : repository.commands.recordOutcome({
        intent, cwd, operationId, ok: true, displayNote: kind === 'keep' ? '结束排查，保留已有目录' : '记录二分结果，未切换提交',
      })
    try {
      check(execution.ok, FAILED)
      let identity = snapshot.identity
      if (argv.length) {
        const inventory = await inspectWorktrees(repository, this.isOpen)
        if (kind === 'remove') {
          check(await removedTree(inventory.trees, target), FAILED)
        } else {
          identity = (await verifyIsolation(repository, inventory, snapshot)).identity
        }
      }
      if (kind === 'remove' || kind === 'keep') this.sessions.delete(this.key)
      else {
        const { range, checkout, active, commonId } = snapshot
        this.sessions.set(this.key, { revision: operationId, range, path: target, checkout, active, commonId, identity })
      }
      return {
        ok: true, session: this.status(), execution, removedPath: kind === 'remove' ? target : '',
        worktreesChanged: kind === 'remove' || (kind === 'start' && Boolean(target)),
      }
    } catch {
      return { ok: false, reason: FAILED, path: target, execution, worktreesChanged: true }
    }
  }
}

module.exports = { IsolatedBisection }
