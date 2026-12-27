const { readMarkers, readChanges, summary, isRecovery, invalid, complex, requireState, oid } = require('./recovery-state.cjs')
const { waitForGitReads } = require('./git-command-service.cjs')

const { recoveryFiles, indexDigest, collision, limited, redirected } = require('./recovery-files.cjs')

const intents = { continue: 'Continue', skip: 'Skip', abort: 'Abort' }
const expired = '这份预览已过期，请重新预览后再执行。'
const uncertain = '已请求 Git 执行，但无法确认最终状态。请先刷新并检查命令账本，避免重复操作。'
const failed = 'Git 未完成恢复。请核对命令账本和当前操作，必要时在终端运行 git status。'
const conflict = 'Git 在下一处冲突暂停。请逐个解决并暂存文件，再继续。'
const complete = '操作已完成，已重新核对工作区和索引。'
const skipped = '已跳过当前提交，已重新核对工作区和索引。'
const aborted = '操作已中止，已核对原来的提交和工作区。'
const environment = { GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' }
const moved = '操作或工作区已变化。请刷新后重新预览。'
const statusArgs = ['--no-optional-locks', 'status', '--porcelain=v1', '--no-renames', '-z', '--untracked-files=no', '--ignore-submodules=none']
const reasonFor = error => [complex, moved, collision, limited, redirected, expired].includes(error?.message) ? error.message : invalid

class OperationRecovery {
  constructor(repository) {
    this.repository = repository
  }

  async read(cwd, argv, intent, input = null, maxOutputBytes = 1024 * 1024) {
    const { stdout, record } = await this.repository.commands.runCapturingOutput({
      cwd, argv, intent, input, maxOutputBytes, retainOutput: false, source: 'background', env: environment,
    })
    requireState(record.ok && !record.outputTruncated)
    return stdout
  }

  async commits(cwd, markers) {
    const { commit, original, onto, pending, safety } = markers
    const ids = ['HEAD', commit, ...[original, onto].filter(Boolean), ...pending]
    const raw = await this.read(cwd, ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
      'Verify recovery commits', ids.join('\n') + '\n')
    const rows = raw.trimEnd().split(/\r?\n/)
    requireState(rows.length === ids.length)
    const resolved = rows.map((row, i) => {
      const [id, type] = row.split(' ')
      requireState(oid.test(id) && type === 'commit' && (!i || id.startsWith(ids[i])))
      return id
    })
    requireState(!safety || safety === resolved[0], moved)
    return { head: resolved[0], next: resolved.slice(ids.length - pending.length) }
  }

  async checkBranch(cwd, markers) {
    if (!markers.branch || markers.kind !== 'rebase') return
    const result = await this.read(cwd, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(symref)', '--', markers.branch],
      'Verify original rebase branch', null, 8192)
    requireState(result.replace(/\r?\n$/, '') === markers.branch + '\t' + markers.original + '\t', moved)
  }

  async inspect(cwd, kind) {
    const markers = readMarkers(cwd, kind)
    const [commits, status] = await waitForGitReads([
      this.commits(cwd, markers),
      this.read(cwd, statusArgs, 'Read recovery changes'),
      this.checkBranch(cwd, markers),
    ])
    const state = readChanges(status)
    requireState(markers.key === readMarkers(cwd, kind).key, moved)
    return { markers, state, ...commits, summary: summary(markers, state) }
  }

  async describe(cwd, kind, index) {
    if (!isRecovery(kind)) return null
    try {
      requireState(index.ok)
      const view = await this.inspect(cwd, kind)
      requireState(index.count === view.state.unmerged, moved)
      return view.summary
    } catch (error) {
      return { kind, reason: reasonFor(error), availability: { continue: false, skip: false, abort: false } }
    }
  }

  reject(reason, entry = null) {
    const record = this.repository.commands.recordRejection({
      argv: null, source: 'user', intent: entry?.plan?.intent || 'Validate operation recovery',
      cwd: this.repository.cwd, operationId: entry?.plan?.operationId, stderr: reason, userMessage: reason,
    })
    return { ok: false, reason, blocked: true, record }
  }

  async capture(cwd, kind, action) {
    const before = indexDigest(cwd)
    const view = await this.inspect(cwd, kind)
    if (!view.summary.availability[action]) return { blocked: view.summary.reason }
    const files = await recoveryFiles(this.read.bind(this), cwd, view, action, async () => {
      const [head] = await waitForGitReads([
        this.read(cwd, ['rev-parse', '--verify', 'HEAD'], 'Recheck recovery HEAD'),
        this.checkBranch(cwd, view.markers),
      ])
      requireState(head.trim() === view.head, moved)
    })
    requireState(this.repository.cwd === cwd && readMarkers(cwd, kind).key === view.markers.key &&
      before === indexDigest(cwd), moved)
    return { ...view, ...files, blocked: '' }
  }

  async prepare(input) {
    const { kind, action } = input || {}
    if (!isRecovery(kind) || typeof action !== 'string' || !Object.hasOwn(intents, action) ||
        Object.keys(input).length !== 2) return this.reject(invalid)
    const cwd = this.repository.cwd
    try {
      const view = await this.capture(cwd, kind, action)
      if (view.blocked || !('key' in view)) return this.reject(view.blocked)
      const plan = this.repository.plan([kind, '--' + action], intents[action] + ' ' + kind)
      const entry = {
        family: 'recovery', plan, kind, action, key: view.key, remaining: view.next.length,
        start: view.markers.original || view.head, commit: view.markers.commit, expires: Date.now() + 300000,
      }
      this.repository.rememberPreview(plan.operationId, entry)
      return {
        ok: true, plan: { ...plan, action, operation: view.summary, changes: view.changes, upcoming: view.upcoming, start: entry.start },
      }
    } catch (error) { return this.reject(reasonFor(error)) }
  }

  cancel(id) {
    return Boolean(this.repository.takePreview(id, 'recovery'))
  }

  async execute(id) {
    // Consume before the first await so two confirmations cannot race.
    const entry = this.repository.takePreview(id, 'recovery')
    if (!entry || Date.now() >= entry.expires) return this.reject(expired, entry)
    const { plan, kind, action, commit } = entry
    const { cwd, intent, operationId } = plan
    try {
      requireState(this.repository.cwd === cwd, moved)
      const view = await this.capture(cwd, kind, action)
      requireState('key' in view && entry.key === view.key, moved)
      requireState(Date.now() < entry.expires, expired)
    } catch (error) { return this.reject(reasonFor(error), entry) }

    const execution = await this.repository.commands.run({
      cwd, source: 'user', intent, operationId, target: commit, argv: [kind, '--' + action],
      env: { ...environment, GIT_EDITOR: ':', GIT_SEQUENCE_EDITOR: ':' }, retainOutput: false,
    })
    try {
      const result = await this.after(cwd, entry, execution)
      return { ...result, execution }
    } catch {
      return { ok: false, outcome: 'unconfirmed', reason: uncertain, execution }
    }
  }

  async after(cwd, entry, execution) {
    const [state, index, current] = await waitForGitReads([
      this.repository.state(cwd),
      this.read(cwd, ['ls-files', '-u', '-z'], 'Verify recovery conflicts'),
      this.read(cwd, ['rev-parse', '--verify', 'HEAD'], 'Verify recovery result'),
    ])
    const head = current.trim()
    requireState(cwd === this.repository.cwd && state.ok && oid.test(head))
    if (isRecovery(state.operation)) {
      const { summary: next } = await this.inspect(cwd, state.operation)
      requireState(next.kind === entry.kind && Boolean(index) === Boolean(next.unmerged))
      // A competing writer or a failed hook can leave the original conflict
      // in place. The same commit can also occur twice in a pick sequence.
      const sameStep = next.commit === entry.commit && next.remaining === entry.remaining
      if (entry.action === 'abort' || sameStep) {
        requireState(!execution.ok)
        return { ok: false, outcome: 'failed', next, reason: failed, head }
      }
      const outcome = next.unmerged ? 'conflict' : !next.staged ? 'empty' : 'stopped'
      return { ok: false, outcome, next, reason: index ? conflict : next.reason || failed, head }
    }
    if (!execution.ok) return { ok: false, outcome: 'failed', reason: failed, head }
    requireState(!state.operation && !index && (entry.action !== 'abort' || head === entry.start))
    const reason = entry.action === 'abort' ? aborted : entry.action === 'skip' ? skipped : complete
    return { ok: true, outcome: 'complete', reason, head }
  }
}

module.exports = { OperationRecovery }
