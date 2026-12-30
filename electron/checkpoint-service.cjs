const { isUtf8 } = require('node:buffer')
const { waitForGitReads } = require('./git-command-service.cjs')
const { digest } = require('./conflict-file.cjs')
const { readWorktreeIdentity } = require('./repository-context.cjs')
const { isCommitHash, hasPendingSequence, resolveGitDirectory } = require('./repository-service.cjs')
const { fileArgs } = require('./file-args.mjs')
const { attributes, textAttributes } = require('./text-attributes.cjs')
const {
  CheckpointError, requireCheck, pathsOf, localFile, localFiles, baseFiles, reviewFiles, fileChanges,
} = require('./checkpoint-files.cjs')

const readIntent = 'Read task checkpoint'
const expired = '检查点、工作区或暂存区已经变化，请重新审阅。'
const previewLifetime = 5 * 60_000
const maxCheckpoints = 4

async function resultOf(operation) {
  try { return { ok: true, ...await operation() } }
  catch (error) {
    return { ok: false, reason: error instanceof CheckpointError ? error.message : 'read' }
  }
}

// Store only the original work for an open tab. The review and one-use
// confirmation belong to its current generation, and never survive a switch.
class CheckpointService {
  constructor(repository, checkpoints) {
    this.repository = repository
    this.checkpoints = checkpoints
    this.root = repository.cwd
    this.review = null
    this.pending = null
  }

  get point() { return this.checkpoints.get(this.root) }

  status() {
    const point = this.point
    if (!point) return { ok: true, point: null }
    const { id, title, created, branch, head, completed, limited } = point
    return { ok: true, point: { id, title, created, branch, head, completed, limited, previous: point.original.size } }
  }

  async readBytes(argv, input = null, maxOutputBytes = 256 * 1024) {
    const { record, stdout } = await this.repository.commands.runCapturingBytes({
      cwd: this.root, argv, input, intent: readIntent, source: 'background', maxOutputBytes,
    })
    requireCheck(record.ok && !record.outputTruncated, 'read')
    return stdout
  }

  async read(argv) {
    const stdout = await this.readBytes(argv)
    requireCheck(isUtf8(stdout), 'path')
    return stdout.toString('utf8')
  }

  async attributes(paths) {
    if (!paths.length) return new Map()
    const raw = await this.read(['check-attr', '-z', ...attributes, '--', ...paths])
    const attrs = textAttributes(raw, paths)
    requireCheck(attrs, 'read')
    return attrs
  }

  async head() {
    const head = await this.repository.readHeadOid(this.root, readIntent)
    requireCheck(isCommitHash(head), 'head')
    return head
  }

  async state(existing = this.repository.state()) {
    const [state, head] = await waitForGitReads([existing, this.head()])
    requireCheck(state.ok, 'read')
    requireCheck(!state.operation && !hasPendingSequence(resolveGitDirectory(this.root)) &&
      !state.files.some(file => file.status === 'conflicted'), 'busy')
    return { state, head }
  }

  start(title = '') {
    return resultOf(async () => {
      requireCheck(!this.point && this.root)
      requireCheck(this.checkpoints.size < maxCheckpoints, 'capacity')
      requireCheck(typeof title === 'string' && !/\p{Cc}/u.test(title) && title.length <= 80, 'title')
      const identity = readWorktreeIdentity(this.root)
      requireCheck(identity, 'read')
      const { state, head } = await this.state()
      const original = await localFiles(this.root, pathsOf(state).names, identity)
      const limited = [...original.values()].filter(file => file.kind === 'limited').length
      requireCheck(head === await this.head() && identity === readWorktreeIdentity(this.root) && !this.point)
      this.checkpoints.set(this.root, {
        id: this.repository.commands.createOperationId(), identity, title: title.trim(), created: Date.now(),
        head, branch: state.branch, original, limited, completed: 0, expected: null,
      })
      return this.status()
    })
  }

  end(id) {
    if (!id || this.point?.id !== id) return { ok: false, reason: 'stale' }
    this.checkpoints.delete(this.root)
    this.review = this.pending = null
    return this.status()
  }

  changes(head, next) {
    return this.read(['diff', '--no-ext-diff', '--no-textconv', '--raw', '--no-abbrev', '-z',
      '--no-renames', '--ignore-submodules=none', ...(next ? [head, next] : ['--cached', head]), '--'])
  }

  async followCommit(point, head) {
    if (head === point.head) return
    requireCheck(point.expected, 'history')
    const [parents, changes] = await waitForGitReads([
      this.read(['rev-list', '--parents', '-1', head]), this.changes(point.head, head),
    ])
    requireCheck(parents.trim() === head + ' ' + point.head && digest(changes) === point.expected, 'history')
    point.head = head
    point.completed++
    point.expected = null
  }

  inspect(id) {
    this.review = this.pending = null
    return resultOf(async () => {
      const point = this.point
      requireCheck(point && point.id === id && point.identity === readWorktreeIdentity(this.root))
      const { state, head } = await this.state()
      requireCheck(state.branch === point.branch, 'history')
      await this.followCommit(point, head)
      const { names, visible } = pathsOf(state, point.original)
      const [base, attrs] = await waitForGitReads([
        baseFiles(this, head, names, point.original), this.attributes(names),
      ])
      for (const path of base.keys()) visible.add(path)
      const current = await localFiles(this.root, names, point.identity, visible)
      const items = reviewFiles(state, point.original, base, current, attrs)
      requireCheck(this.point === point && head === await this.head() && readWorktreeIdentity(this.root) === point.identity)
      const reviewId = this.repository.commands.createOperationId()
      const staged = state.files.some(file => file.area === 'staged')
      this.review = { id: reviewId, point, items, staged }
      return {
        ...this.status(), reviewId, staged, detached: state.branch === 'DETACHED HEAD',
        files: Array.from(items.values(), item => item.row),
      }
    })
  }

  checkedReview(id) {
    const review = this.review
    requireCheck(review && id === review.id && this.point === review.point &&
      this.point.identity === readWorktreeIdentity(this.root))
    return review
  }

  requireCurrent(review, head, branch) {
    requireCheck(review === this.checkedReview(review.id))
    requireCheck(head === review.point.head && branch === review.point.branch, 'history')
  }

  detail(id, path) {
    return resultOf(async () => {
      const review = this.checkedReview(id)
      const item = review.items.get(path)
      requireCheck(item && item.row.status !== 'limited', 'path')
      const [head, branch] = await waitForGitReads([this.head(), this.read(['branch', '--show-current'])])
      this.requireCurrent(review, head, branch.trim() || 'DETACHED HEAD')
      return fileChanges(item, localFile(this.root, path))
    })
  }

  release(id) {
    if (this.review?.id === id) this.review = this.pending = null
  }

  async verifySelection(review, paths, existing) {
    const { state, head } = await this.state(existing)
    this.requireCurrent(review, head, state.branch)
    requireCheck(state.branch !== 'DETACHED HEAD', 'history')
    requireCheck(!review.staged && !state.files.some(file => file.area === 'staged'), 'staged')
    const available = new Set(state.files.filter(file => file.area === 'unstaged' && !file.oldPath).map(file => file.path))
    for (const path of paths) requireCheck(review.items.get(path)?.row.eligible && available.has(path), 'changed')
    const [attrs, current] = await waitForGitReads([
      this.attributes(paths), localFiles(this.root, paths, review.point.identity),
    ])
    for (const [path, file] of current) {
      const reviewed = review.items.get(path)
      requireCheck(file.key && file.key === reviewed.key && reviewed.eol === attrs.get(path), 'changed')
    }
  }

  prepare(id, paths) {
    this.pending = null
    return resultOf(async () => {
      const review = this.checkedReview(id)
      requireCheck(Array.isArray(paths) && paths.length && paths.length <= review.items.size &&
        new Set(paths).size === paths.length, 'selection')
      await this.verifySelection(review, paths)
      const plan = this.repository.plan(fileArgs(['add'], paths), 'Stage selected files')
      this.pending = { operationId: plan.operationId, paths: [...paths], review, expires: Date.now() + previewLifetime }
      return { plan: { operationId: plan.operationId, displayCommand: plan.displayCommand, paths } }
    })
  }

  cancel(operationId) {
    if (this.pending?.operationId === operationId) this.pending = null
  }

  execute(operationId) {
    const pending = this.pending
    this.pending = null
    return resultOf(async () => {
      requireCheck(pending && operationId === pending.operationId && Date.now() < pending.expires)
      const { paths, review } = pending
      let reason = 'changed'
      const execution = await this.repository.stageSelected(paths, {
        operationId,
        beforeStage: async state => {
          const check = await resultOf(() => this.verifySelection(review, paths, state))
          if (!check.ok || Date.now() >= pending.expires) {
            reason = check.reason || 'stale'
            return expired
          }
        },
      })
      this.review = null
      requireCheck(execution.ok, execution.rejected ? reason : 'stage')
      const point = review.point
      point.expected = null
      // A failed follow-up read must not turn a successful add into a retry.
      const captured = await resultOf(async () => {
        const diff = await this.changes(point.head)
        const included = diff.split('\0').filter((_, index) => index % 2)
        requireCheck(included.length === paths.length && included.every(path => paths.includes(path)))
        point.expected = digest(diff)
      })
      return { count: paths.length, canContinue: captured.ok }
    })
  }
}

module.exports = { CheckpointService }
