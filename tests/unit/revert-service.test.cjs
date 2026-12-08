const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  RevertService,
  normalizeRevertRequest,
  describeStaleRevert,
  classifyRevertOutcome,
  isConfirmedEmptyRevert,
  revertArgv,
  REVERT_INTENT,
  PREVIEW_EXPIRED,
  OUTCOME_REASONS,
} = require('../../electron/revert-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')

// 撤销提交的纯逻辑与可控假 Git：不启动 Electron，也不依赖系统 Git。
// 真实 Git 的成功、根提交、空结果、冲突、文件目录冲突和路径保护在
// tests/integration/revert.integration.test.cjs 里用临时仓库验证。
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SHA_C = 'c'.repeat(40)
const SHA_D = 'd'.repeat(40)
const SHA256 = 'e'.repeat(64)
const TREE_A = '1'.repeat(40)
const TREE_B = '2'.repeat(40)

describe('revert request validation', () => {
  it('accepts exactly one full commit id and lowercases it', () => {
    expect(normalizeRevertRequest({ commit: SHA_A })).toEqual({ ok: true, reason: '', commit: SHA_A })
    expect(normalizeRevertRequest({ commit: 'A'.repeat(40) })).toMatchObject({ ok: true, commit: SHA_A })
    expect(normalizeRevertRequest({ commit: SHA256 })).toMatchObject({ ok: true, commit: SHA256 })
  })

  it('refuses unknown keys so argv and working directories cannot travel from the renderer', () => {
    for (const input of [
      { commit: SHA_A, argv: ['revert', '--abort'] },
      { commit: SHA_A, cwd: 'D:/elsewhere' },
      { commit: SHA_A, ref: 'refs/heads/topic' },
    ]) {
      const request = normalizeRevertRequest(input)
      expect(request.ok, JSON.stringify(input)).toBe(false)
      expect(request.reason).toContain('不支持')
    }
  })

  it('refuses partial ids, malformed input and anything that is not a string', () => {
    for (const input of [
      null,
      undefined,
      [],
      'a'.repeat(40),
      {},
      { commit: '' },
      { commit: 42 },
      { commit: 'abc1234' },
      { commit: 'a'.repeat(39) },
      { commit: 'a'.repeat(41) },
      { commit: 'g'.repeat(40) },
      { commit: ` ${SHA_A}` },
    ]) {
      const request = normalizeRevertRequest(input)
      expect(request.ok, JSON.stringify(input)).toBe(false)
      expect(request.reason.length).toBeGreaterThan(0)
    }
    expect(normalizeRevertRequest({ commit: 'abc1234' }).reason).toContain('完整的提交 ID')
  })

  it('refuses control characters and over-long ids without echoing them', () => {
    for (const commit of [`${'a'.repeat(39)}\0`, `${'a'.repeat(39)}\n`, `${'a'.repeat(39)}\u007f`, 'a'.repeat(65), `\r${'a'.repeat(39)}`]) {
      const request = normalizeRevertRequest({ commit })
      expect(request.ok).toBe(false)
      expect(request.reason).toContain('待撤销的提交无效')
    }
  })
})

describe('fixed argv and outcome wording', () => {
  it('reverts one full commit without opening an editor', () => {
    expect(revertArgv(SHA_A)).toEqual(['revert', '--no-edit', '--', SHA_A])
    expect(revertArgv(SHA256)).toEqual(['revert', '--no-edit', '--', SHA256])
    expect(revertArgv(SHA_A)).not.toContain('-e')
    expect(revertArgv(SHA_A)).not.toContain('--edit')
    expect(revertArgv(SHA_A).indexOf('--')).toBeLessThan(revertArgv(SHA_A).indexOf(SHA_A))
  })

  it('pins the intent and the expired-preview wording used by the ledger and the UI', () => {
    expect(REVERT_INTENT).toBe('Revert commit')
    expect(PREVIEW_EXPIRED).toContain('预览已过期')
    expect(OUTCOME_REASONS.reverted).toBe('')
    expect(OUTCOME_REASONS.conflict).toContain('git revert --abort')
    expect(OUTCOME_REASONS.empty).toContain('无需运行 git revert --skip')
    expect(OUTCOME_REASONS.stopped).toContain('git revert --continue')
    expect(OUTCOME_REASONS.failed).toContain('命令账本')
    expect(OUTCOME_REASONS.failed).toContain('实际退出码')
    expect(OUTCOME_REASONS['no-change']).toContain('没有创建新的撤销提交')
  })

  it('only confirms a true empty revert from exit 1 plus Git’s explicit clean message', () => {
    const empty = {
      ok: false,
      exitCode: 1,
      stdout: 'On branch main\nnothing to commit, working tree clean\n',
      stderr: '',
      timedOut: false,
      outputTruncated: false,
    }
    expect(isConfirmedEmptyRevert(empty)).toBe(true)
    // 索引锁等真实失败可能退出 128；即使看起来干净也不能当成空结果。
    expect(isConfirmedEmptyRevert({ ...empty, exitCode: 128 })).toBe(false)
    // 退出 1 但没有 Git 的明确空输出，仍无法确认。
    expect(isConfirmedEmptyRevert({ ...empty, stdout: '', stderr: 'error: fixture' })).toBe(false)
    expect(isConfirmedEmptyRevert({ ...empty, timedOut: true })).toBe(false)
    expect(isConfirmedEmptyRevert({ ...empty, outputTruncated: true })).toBe(false)
    expect(isConfirmedEmptyRevert({ ...empty, ok: true })).toBe(false)
    expect(isConfirmedEmptyRevert(null)).toBe(false)
  })
})

describe('plan expiry and outcome classification', () => {
  const snapshot = { repo: 'D:/repo', branch: 'main', head: SHA_A, commit: SHA_B, expectedResultTree: TREE_B, expectedEmpty: false }
  const current = { ...snapshot, clean: true, operation: null }

  it('accepts the same repository, commit, branch, HEAD and result with a clean worktree', () => {
    expect(describeStaleRevert(snapshot, current)).toBe('')
    expect(describeStaleRevert(snapshot, { ...current, ignoredCollisions: [] })).toBe('')
  })

  it('expires on a repository switch, another commit, another operation, a dirty worktree, another branch, a new HEAD or changed result', () => {
    expect(describeStaleRevert(snapshot, { ...current, repo: 'D:/other' })).toContain('切换了仓库')
    expect(describeStaleRevert(snapshot, { ...current, commit: SHA_C })).toContain('不一致')
    expect(describeStaleRevert(snapshot, { ...current, operation: 'rebase' })).toContain('其他 Git 操作')
    expect(describeStaleRevert(snapshot, { ...current, clean: false })).toContain('工作区')
    expect(describeStaleRevert(snapshot, { ...current, branch: 'feature' })).toContain('当前分支')
    expect(describeStaleRevert(snapshot, { ...current, head: SHA_C })).toContain('提交在预览后发生了变化')
    expect(describeStaleRevert(snapshot, { ...current, expectedResultTree: TREE_A })).toContain('撤销结果')
    expect(describeStaleRevert(snapshot, { ...current, expectedEmpty: true })).toContain('撤销结果')
    expect(describeStaleRevert(null, current)).toBe(PREVIEW_EXPIRED)
    expect(describeStaleRevert(snapshot, null)).toBe(PREVIEW_EXPIRED)
  })

  it('reports ignored files that appeared after the preview by their exact paths', () => {
    const reason = describeStaleRevert(snapshot, { ...current, ignoredCollisions: ['ignored.txt', 'dir with space/a.txt'] })
    expect(reason).toContain('被忽略的本地文件')
    expect(reason).toContain('ignored.txt')
    expect(reason).toContain('dir with space/a.txt')
  })

  it('separates reverted, conflict, empty, stopped, no-change and failed', () => {
    expect(classifyRevertOutcome({ ok: true, before: SHA_A, after: SHA_B, parents: [SHA_A] })).toBe('reverted')
    expect(classifyRevertOutcome({ ok: true, before: SHA_A, after: SHA_B, parents: [SHA_A], operation: null })).toBe('reverted')
    expect(classifyRevertOutcome({ conflicted: true })).toBe('conflict')
    expect(classifyRevertOutcome({ conflicted: true, ok: true, before: SHA_A, after: SHA_B, parents: [SHA_A] })).toBe('conflict')
    expect(classifyRevertOutcome({ ok: false, before: SHA_A, after: SHA_A, files: 0, expectedEmpty: true, emptyConfirmed: true })).toBe('empty')
    // 预览算出空结果只是证据之一；没有 Git 明确空输出时不能把失败说成空结果。
    expect(classifyRevertOutcome({ ok: false, before: SHA_A, after: SHA_A, files: 0, expectedEmpty: true })).toBe('failed')
    expect(classifyRevertOutcome({ ok: false, before: SHA_A, after: SHA_A, files: 0, expectedEmpty: true, emptyConfirmed: false })).toBe('failed')
    expect(classifyRevertOutcome({ ok: false, before: SHA_A, after: SHA_A, files: 0, expectedEmpty: false })).toBe('failed')
    expect(classifyRevertOutcome({ ok: false, before: SHA_A, after: SHA_A, files: 0, operation: 'revert' })).toBe('stopped')
    expect(classifyRevertOutcome({ ok: true, before: SHA_A, after: SHA_A })).toBe('no-change')
    expect(classifyRevertOutcome({ ok: false, before: SHA_A, after: SHA_B, parents: [SHA_A] })).toBe('failed')
    expect(classifyRevertOutcome({ ok: true, before: SHA_A, after: SHA_B, parents: [SHA_C] })).toBe('failed')
    expect(classifyRevertOutcome({ ok: true, before: SHA_A, after: SHA_B, parents: [SHA_A, SHA_C] })).toBe('failed')
    expect(classifyRevertOutcome()).toBe('failed')
  })
})

// 可控的假 Git：只实现 RevertService 读取的固定 argv，不启动真实进程。
const roots = []
function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-revert-unit-'))
  fs.mkdirSync(path.join(root, '.git'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

function fakeService(options = {}) {
  const root = options.root ?? tempRoot()
  const world = {
    branch: options.branch ?? 'main',
    head: options.head ?? SHA_A,
    before: options.head ?? SHA_A,
    target: options.target ?? SHA_B,
    parents: options.parents ?? [SHA_A],
    subject: options.subject ?? 'feat: fixture',
    status: options.status ?? '',
    statusTruncated: options.statusTruncated === true,
    unmerged: options.unmerged ?? '',
    resolveTarget: options.resolveTarget !== false,
    changed: options.changed ?? 'file.txt\0',
    targetDiff: options.targetDiff ?? options.changed ?? 'file.txt\0',
    ignored: options.ignored ?? '',
    directoryIgnored: options.directoryIgnored ?? '',
    targetTree: options.targetTree ?? TREE_B,
    headTree: options.headTree ?? TREE_A,
    afterTree: options.afterTree ?? options.targetTree ?? TREE_B,
    mergeTreeOk: options.mergeTreeOk !== false,
    mergeTreeExitCode: options.mergeTreeExitCode ?? 0,
    mergeTreeMessage: options.mergeTreeMessage ?? '',
    mergeTreeTruncated: options.mergeTreeTruncated === true,
    targetDiffTruncated: options.targetDiffTruncated === true,
    changedTruncated: options.changedTruncated === true,
    mktreeOk: options.mktreeOk !== false,
    treeOk: options.treeOk !== false,
    treeTruncated: options.treeTruncated === true,
    checkIgnoreOk: options.checkIgnoreOk !== false,
    checkIgnoreTruncated: options.checkIgnoreTruncated === true,
    directoryIgnoredOk: options.directoryIgnoredOk !== false,
    directoryIgnoredTruncated: options.directoryIgnoredTruncated === true,
    branchOk: options.branchOk !== false,
    statusOk: options.statusOk !== false,
    headOk: options.headOk !== false,
    headTruncated: options.headTruncated === true,
    unmergedOk: options.unmergedOk !== false,
    unmergedTruncated: options.unmergedTruncated === true,
    parentsOk: options.parentsOk !== false,
    parentsTruncated: options.parentsTruncated === true,
    parentsFormat: options.parentsFormat ?? 'normal',
    executionOk: options.executionOk !== false,
    movesHead: options.movesHead !== false,
    nextHead: options.nextHead ?? SHA_C,
    revertExitCode: options.revertExitCode ?? 1,
    revertStdout: options.revertStdout ?? '',
    revertStderr: options.revertStderr ?? 'error: fixture revert',
    revertTimedOut: options.revertTimedOut === true,
    revertOutputTruncated: options.revertOutputTruncated === true,
  }
  const records = []
  let planned = 0
  const reply = (fields = {}) => ({ stdout: '', stderr: '', ok: true, exitCode: 0, outputTruncated: false, timedOut: false, ...fields })
  const respond = ({ argv }) => {
    const [command, ...args] = argv
    if (command === 'branch') {
      return world.branchOk === false ? reply({ ok: false, exitCode: 1, stderr: 'fatal: fixture branch' }) : reply({ stdout: world.branch === 'DETACHED HEAD' ? '' : `${world.branch}\n` })
    }
    if (command === '--no-optional-locks' && args[0] === 'status') {
      return world.statusOk === false ? reply({ ok: false, exitCode: 1, stderr: 'fatal: fixture status' }) : reply({ stdout: world.status, outputTruncated: world.statusTruncated === true })
    }
    if (command === 'rev-parse') {
      const ref = args.at(-1) ?? ''
      if (ref === 'HEAD') {
        return world.headOk === false ? reply({ ok: false, exitCode: 1, stderr: 'fatal: fixture HEAD' }) : reply({ stdout: `${world.head}\n`, outputTruncated: world.headTruncated === true })
      }
      if (ref.endsWith('^{commit}')) {
        return world.resolveTarget ? reply({ stdout: `${world.target}\n` }) : reply({ ok: false, exitCode: 1, stderr: 'fatal: bad revision' })
      }
      if (ref.endsWith('^{tree}')) {
        if (world.treeOk === false) return reply({ ok: false, exitCode: 1, stderr: 'fatal: fixture tree' })
        return reply({ stdout: `${world.head === world.before ? world.headTree : world.afterTree}\n`, outputTruncated: world.treeTruncated === true })
      }
      return reply({ stdout: `${world.target}\n` })
    }
    if (command === 'show') return reply({ stdout: `${world.target}\n${world.parents.join(' ')}\nFixture Author\n2026-01-02T03:04:05+00:00\n${world.subject}\n` })
    if (command === 'diff-tree') {
      if (args.includes('--root')) return reply({ stdout: world.changed, outputTruncated: world.changedTruncated === true })
      return reply({ stdout: world.targetDiff, outputTruncated: world.targetDiffTruncated === true })
    }
    if (command === 'merge-tree') {
      if (world.mergeTreeOk === false) return reply({ ok: false, exitCode: 128, stderr: 'fatal: fixture merge-tree' })
      return reply({
        stdout: `${world.targetTree}\0${world.mergeTreeMessage ? `${world.mergeTreeMessage}\0` : ''}`,
        ok: world.mergeTreeExitCode === 0,
        exitCode: world.mergeTreeExitCode,
        outputTruncated: world.mergeTreeTruncated === true,
      })
    }
    if (command === 'mktree') return world.mktreeOk === false ? reply({ ok: false, exitCode: 1, stderr: 'fatal: fixture mktree' }) : reply({ stdout: `${TREE_A}\n` })
    if (command === 'check-ignore') {
      if (world.checkIgnoreOk === false) return reply({ ok: false, exitCode: 2, stderr: 'fatal: fixture check-ignore' })
      if (world.checkIgnoreTruncated === true) return reply({ stdout: world.ignored, outputTruncated: true })
      return world.ignored ? reply({ stdout: world.ignored }) : reply({ ok: false, exitCode: 1 })
    }
    if (command === 'ls-files') {
      if (args.includes('--others')) {
        return world.directoryIgnoredOk === false
          ? reply({ ok: false, exitCode: 1, stderr: 'fatal: fixture ls-files --others' })
          : reply({ stdout: world.directoryIgnored, outputTruncated: world.directoryIgnoredTruncated === true })
      }
      return world.unmergedOk === false ? reply({ ok: false, exitCode: 1, stderr: 'fatal: fixture ls-files' }) : reply({ stdout: world.unmerged, outputTruncated: world.unmergedTruncated === true })
    }
    if (command === 'rev-list') {
      if (world.parentsOk === false) return reply({ ok: false, exitCode: 1, stderr: 'fatal: fixture rev-list' })
      let stdout = `${world.head} ${world.before}\n`
      if (world.parentsFormat === 'malformed') stdout = 'not a parent list\n'
      else if (world.parentsFormat === 'wrong-parent') stdout = `${world.head} ${SHA_D}\n`
      else if (world.parentsFormat === 'missing-parent') stdout = `${world.head}\n`
      return reply({ stdout, outputTruncated: world.parentsTruncated === true })
    }
    if (command === 'revert') {
      if (typeof options.onExecute === 'function') options.onExecute(world, root)
      if (!world.executionOk) {
        return reply({
          ok: false,
          exitCode: world.revertExitCode,
          stdout: world.revertStdout,
          stderr: world.revertStderr,
          timedOut: world.revertTimedOut,
          outputTruncated: world.revertOutputTruncated,
        })
      }
      if (world.movesHead) world.head = world.nextHead
      return reply()
    }
    return reply()
  }
  const store = (request, result) => {
    const entry = {
      id: `record-${records.length + 1}`,
      operationId: request.operationId || `op-${records.length + 1}`,
      intent: request.intent,
      source: request.source || 'background',
      argv: ['git', ...request.argv],
      displayCommand: `git ${request.argv.join(' ')}`,
      command: `git ${request.argv.join(' ')}`,
      cwd: request.cwd || root,
      stdout: '',
      stderr: '',
      ok: true,
      exitCode: 0,
      outputTruncated: false,
      timedOut: false,
      ...result,
    }
    records.unshift(entry)
    return entry
  }
  const commands = {
    history: () => records,
    plan: ({ argv, intent, cwd, operationId }) => ({ phase: 'planned', operationId: operationId || `plan-${++planned}`, intent, argv: [...argv], displayCommand: `git ${argv.join(' ')}`, cwd: cwd || root }),
    recordRejection: ({ argv, intent, source, cwd, stderr, userMessage }) => {
      const entry = {
        id: `rejected-${records.length + 1}`,
        operationId: `op-rejected-${records.length + 1}`,
        intent,
        source,
        argv: ['git', ...argv],
        displayCommand: '本地校验拒绝，未执行 Git 命令',
        command: '本地校验拒绝，未执行 Git 命令',
        cwd: cwd || root,
        stdout: '',
        stderr,
        userMessage,
        exitCode: null,
        ok: false,
        outputTruncated: false,
        timedOut: false,
        rejected: true,
      }
      records.unshift(entry)
      return entry
    },
    async run(request) {
      return store(request, respond(request))
    },
    async runCapturingOutput(request) {
      const record = store(request, respond(request))
      return { record, stdout: record.stdout }
    },
  }
  const current = { root }
  const repository = new RepositoryService(commands, () => current.root)
  const service = new RevertService(repository)
  return { root, world, records, commands, repository, current, service }
}

const userReverts = (records) => records.filter((record) => record.argv[1] === 'revert' && record.source === 'user' && !record.rejected)

describe('preview lifecycle in the service', () => {
  it('previews, executes exactly once and reports a real reverted outcome', async () => {
    const { service, records } = fakeService()
    const prepared = await service.prepareRevert({ commit: SHA_B })
    expect(prepared.ok, prepared.reason).toBe(true)
    expect(prepared.blocked).toBe(false)
    expect(prepared.plan).toMatchObject({ intent: REVERT_INTENT, argv: ['revert', '--no-edit', '--', SHA_B] })
    expect(prepared.plan.displayCommand).toBe(`git revert --no-edit -- ${SHA_B}`)
    expect(prepared.preview).toEqual({
      commit: SHA_B,
      commitShort: SHA_B.slice(0, 7),
      subject: 'feat: fixture',
      author: 'Fixture Author',
      authoredAt: '2026-01-02T03:04:05+00:00',
      parents: [SHA_A],
      branch: 'main',
      head: SHA_A,
      headShort: SHA_A.slice(0, 7),
      filesChanged: 1,
      expectedEmpty: false,
    })
    expect(userReverts(records)).toHaveLength(0)

    const executed = await service.executeRevert({ commit: SHA_B }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: true, blocked: false, outcome: 'reverted', reason: '', head: SHA_C, headShort: SHA_C.slice(0, 7) })
    expect(executed.execution.argv).toEqual(['git', 'revert', '--no-edit', '--', SHA_B])
    const user = records.filter((record) => record.source === 'user')
    expect(user).toHaveLength(1)
    expect(user[0]).toMatchObject({ intent: REVERT_INTENT, ok: true, argv: ['git', 'revert', '--no-edit', '--', SHA_B] })

    const repeated = await service.executeRevert({ commit: SHA_B }, prepared.plan.operationId)
    expect(repeated).toMatchObject({ ok: false, blocked: true, reason: PREVIEW_EXPIRED, execution: null })
    expect(records.filter((record) => record.source === 'user')).toHaveLength(1)
  })

  it('refuses a merge commit, a missing commit and a malformed request without planning', async () => {
    const mergeCommit = fakeService({ parents: [SHA_A, SHA_C] })
    const mergePrepared = await mergeCommit.service.prepareRevert({ commit: SHA_B })
    expect(mergePrepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(mergePrepared.reason).toContain('不能撤销合并提交')

    const missing = fakeService({ resolveTarget: false })
    const missingPrepared = await missing.service.prepareRevert({ commit: SHA_B })
    expect(missingPrepared).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(missingPrepared.reason).toContain('无法解析待撤销的提交')
    expect(userReverts(missing.records)).toHaveLength(0)

    const malformed = await fakeService().service.prepareRevert({ commit: 'abc1234' })
    expect(malformed).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(malformed.reason).toContain('完整的提交 ID')
  })

  it('refuses while another operation is in progress, in detached HEAD, with unmerged entries or a dirty worktree', async () => {
    for (const [marker, text] of [['MERGE_HEAD', '合并'], ['CHERRY_PICK_HEAD', '遴选提交'], ['REVERT_HEAD', '回滚提交']]) {
      const fake = fakeService()
      fs.writeFileSync(path.join(fake.root, '.git', marker), `${SHA_B}\n`)
      const prepared = await fake.service.prepareRevert({ commit: SHA_B })
      expect(prepared, marker).toMatchObject({ ok: false, blocked: true, plan: null })
      expect(prepared.reason, marker).toContain(text)
      expect(userReverts(fake.records)).toHaveLength(0)
    }
    const rebase = fakeService()
    fs.mkdirSync(path.join(rebase.root, '.git', 'rebase-merge'))
    expect((await rebase.service.prepareRevert({ commit: SHA_B })).reason).toContain('变基')

    const detached = fakeService({ branch: 'DETACHED HEAD' })
    expect((await detached.service.prepareRevert({ commit: SHA_B })).reason).toContain('分离 HEAD')

    const unmerged = fakeService({ unmerged: `100644 ${SHA_A} 2\tfile.txt\0` })
    expect((await unmerged.service.prepareRevert({ commit: SHA_B })).reason).toContain('未解决的冲突文件')

    const dirty = fakeService({ status: ' M file.txt\0?? notes.txt\0' })
    const dirtyPrepared = await dirty.service.prepareRevert({ commit: SHA_B })
    expect(dirtyPrepared).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(dirtyPrepared.reason).toContain('未提交的变更')
    expect(dirtyPrepared.reason).toContain('不会自动 stash')
  })

  it('blocks when target paths, the merge simulation or ignored checks cannot be read completely', async () => {
    const cases = [
      [{ mergeTreeOk: false }, '目标路径'],
      [{ mergeTreeTruncated: true }, '目标路径'],
      [{ targetDiffTruncated: true }, '目标路径'],
      [{ changedTruncated: true }, '改动文件'],
      [{ targetTree: 'not-a-tree' }, '目标路径'],
      [{ treeOk: false }, '文件树'],
      [{ treeTruncated: true }, '文件树'],
      [{ checkIgnoreOk: false }, '被忽略'],
      [{ checkIgnoreTruncated: true }, '被忽略'],
      [{ directoryIgnoredOk: false }, '目标目录'],
      [{ directoryIgnoredTruncated: true }, '目标目录'],
    ]
    for (const [options, text] of cases) {
      const fake = fakeService(options)
      if (options.directoryIgnoredOk === false || options.directoryIgnoredTruncated) {
        fs.mkdirSync(path.join(fake.root, 'file.txt'))
      }
      const prepared = await fake.service.prepareRevert({ commit: SHA_B })
      expect(prepared, JSON.stringify(options)).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
      expect(prepared.reason, JSON.stringify(options)).toContain(text)
      expect(userReverts(fake.records), JSON.stringify(options)).toHaveLength(0)
    }
  })

  it('blocks an ignored local file and a file/directory alternative path', async () => {
    const ignored = fakeService({ ignored: 'file.txt\0' })
    fs.writeFileSync(path.join(ignored.root, 'file.txt'), 'local\n')
    const ignoredPrepared = await ignored.service.prepareRevert({ commit: SHA_B })
    expect(ignoredPrepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(ignoredPrepared.reason).toContain('被忽略的本地文件')
    expect(fs.readFileSync(path.join(ignored.root, 'file.txt'), 'utf8')).toBe('local\n')

    const alternative = fakeService({
      changed: 'foo\0',
      targetDiff: 'foo~parent of abc (delete foo)\0',
      mergeTreeExitCode: 1,
      mergeTreeMessage: 'CONFLICT (file/directory)',
    })
    const alternativePrepared = await alternative.service.prepareRevert({ commit: SHA_B })
    expect(alternativePrepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(alternativePrepared.reason).toContain('文件与目录')
  })

  it('blocks a target path that is a directory with ignored contents', async () => {
    const fake = fakeService({ changed: 'foo\0', directoryIgnored: 'foo/cache\0foo/nested/cache2\0' })
    fs.mkdirSync(path.join(fake.root, 'foo'))
    const prepared = await fake.service.prepareRevert({ commit: SHA_B })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('foo/cache')
    expect(prepared.reason).toContain('foo/nested/cache2')
  })

  it('expires the plan when the target, worktree, repository, result or ignored content changes', async () => {
    const target = fakeService()
    const targetPlan = await target.service.prepareRevert({ commit: SHA_B })
    const mismatched = await target.service.executeRevert({ commit: SHA_A }, targetPlan.plan.operationId)
    expect(mismatched).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(mismatched.reason).toContain('重新预览')
    expect(mismatched.record).toMatchObject({ rejected: true, intent: REVERT_INTENT })
    expect(userReverts(target.records)).toHaveLength(0)

    const dirty = fakeService()
    const dirtyPlan = await dirty.service.prepareRevert({ commit: SHA_B })
    dirty.world.status = '?? dirty.txt\0'
    const dirtyExecution = await dirty.service.executeRevert({ commit: SHA_B }, dirtyPlan.plan.operationId)
    expect(dirtyExecution).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(dirtyExecution.reason).toContain('工作区在预览后出现了改动')
    expect(dirtyExecution.record).toMatchObject({ rejected: true, displayCommand: '本地校验拒绝，未执行 Git 命令' })
    expect(userReverts(dirty.records)).toHaveLength(0)

    const switched = fakeService()
    const other = fakeService()
    const switchedPlan = await switched.service.prepareRevert({ commit: SHA_B })
    switched.current.root = other.root
    const crossRepo = await switched.service.executeRevert({ commit: SHA_B }, switchedPlan.plan.operationId)
    expect(crossRepo).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(crossRepo.reason).toContain('切换了仓库')
    expect(userReverts(switched.records)).toHaveLength(0)

    const unknown = await switched.service.executeRevert({ commit: SHA_B }, 'not-a-preview')
    expect(unknown).toMatchObject({ ok: false, blocked: true, reason: PREVIEW_EXPIRED, execution: null })
  })

  it('reports empty, conflict, stopped and failed outcomes without claiming success', async () => {
    const empty = fakeService({
      targetTree: TREE_A,
      headTree: TREE_A,
      executionOk: false,
      movesHead: false,
      revertExitCode: 1,
      revertStdout: 'On branch main\nnothing to commit, working tree clean\n',
      revertStderr: '',
    })
    const emptyPlan = await empty.service.prepareRevert({ commit: SHA_B })
    expect(emptyPlan.ok, emptyPlan.reason).toBe(true)
    expect(emptyPlan.preview.expectedEmpty).toBe(true)
    const emptyResult = await empty.service.executeRevert({ commit: SHA_B }, emptyPlan.plan.operationId)
    expect(emptyResult).toMatchObject({ ok: false, outcome: 'empty' })
    expect(emptyResult.execution.ok).toBe(false)

    const conflict = fakeService({
      unmerged: '',
      executionOk: false,
      movesHead: false,
      onExecute: (world, root) => {
        fs.writeFileSync(path.join(root, '.git', 'REVERT_HEAD'), `${SHA_B}\n`)
        world.unmerged = [
          `100644 ${SHA_A} 1\tshared.txt`,
          `100644 ${SHA_B} 2\tshared.txt`,
          `100644 ${SHA_C} 3\tshared.txt`,
        ].join('\0') + '\0'
      },
    })
    const conflictPlan = await conflict.service.prepareRevert({ commit: SHA_B })
    const conflictResult = await conflict.service.executeRevert({ commit: SHA_B }, conflictPlan.plan.operationId)
    expect(conflictResult).toMatchObject({ ok: false, outcome: 'conflict' })
    expect(conflictResult.conflicts).toMatchObject({ unmergedCount: 1, operation: 'revert' })

    const stopped = fakeService({
      executionOk: false,
      movesHead: false,
      onExecute: (world, root) => {
        fs.writeFileSync(path.join(root, '.git', 'REVERT_HEAD'), `${SHA_B}\n`)
        world.status = ''
      },
    })
    const stoppedPlan = await stopped.service.prepareRevert({ commit: SHA_B })
    const stoppedResult = await stopped.service.executeRevert({ commit: SHA_B }, stoppedPlan.plan.operationId)
    expect(stoppedResult).toMatchObject({ ok: false, outcome: 'stopped' })

    const failed = fakeService({ executionOk: false, movesHead: false })
    const failedPlan = await failed.service.prepareRevert({ commit: SHA_B })
    const failedResult = await failed.service.executeRevert({ commit: SHA_B }, failedPlan.plan.operationId)
    expect(failedResult).toMatchObject({ ok: false, outcome: 'failed' })

    // 预览预计为空，但 Git 因索引锁退出 128：不能沿用空结果。
    const locked = fakeService({
      targetTree: TREE_A,
      headTree: TREE_A,
      executionOk: false,
      movesHead: false,
      revertExitCode: 128,
      revertStderr: "fatal: Unable to create '.git/index.lock': File exists.",
    })
    const lockedPlan = await locked.service.prepareRevert({ commit: SHA_B })
    expect(lockedPlan.preview.expectedEmpty).toBe(true)
    const lockedResult = await locked.service.executeRevert({ commit: SHA_B }, lockedPlan.plan.operationId)
    expect(lockedResult).toMatchObject({ ok: false, outcome: 'failed', execution: { exitCode: 128 } })
    expect(lockedResult.reason).toContain('实际退出码')
  })
})

describe('unconfirmed post-execution reads', () => {
  const cases = [
    ['status read failure', (world) => { world.statusOk = false }],
    ['status output truncated', (world) => { world.statusTruncated = true }],
    ['unmerged index read failure', (world) => { world.unmergedOk = false }],
    ['unmerged index truncated', (world) => { world.unmergedTruncated = true }],
    ['HEAD read failure', (world) => { world.headOk = false }],
    ['HEAD read truncated', (world) => { world.headTruncated = true }],
    ['tree read failure', (world) => { world.treeOk = false }],
    ['tree mismatch', (world) => { world.afterTree = TREE_A }],
  ]
  for (const [label, mutate] of cases) {
    it(`does not report success when ${label}`, async () => {
      const { service } = fakeService({ onExecute: (world) => mutate(world) })
      const prepared = await service.prepareRevert({ commit: SHA_B })
      expect(prepared.ok, prepared.reason).toBe(true)
      const executed = await service.executeRevert({ commit: SHA_B }, prepared.plan.operationId)
      expect(executed, label).toMatchObject({ ok: false, blocked: false, outcome: 'unconfirmed' })
      expect(executed.reason, label).toContain('结果无法确认')
    })
  }

  it('does not claim success or plain failure when Git exits non-zero after HEAD moved', async () => {
    const { service } = fakeService({
      executionOk: false,
      onExecute: (world) => { world.head = SHA_C },
    })
    const prepared = await service.prepareRevert({ commit: SHA_B })
    const executed = await service.executeRevert({ commit: SHA_B }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: false, outcome: 'unconfirmed' })
    expect(executed.reason).toContain('Git 返回了失败状态')
    expect(executed.reason).not.toContain('撤销没有完成')
  })

  for (const [label, mutate] of [
    ['parent read failure', (world) => { world.parentsOk = false }],
    ['parent read truncated', (world) => { world.parentsTruncated = true }],
    ['parent output malformed', (world) => { world.parentsFormat = 'malformed' }],
    ['parent output missing the parent', (world) => { world.parentsFormat = 'missing-parent' }],
    ['parent output points at another commit', (world) => { world.parentsFormat = 'wrong-parent' }],
  ]) {
    it(`does not report success or a plain failure when ${label}`, async () => {
      const { service } = fakeService({ onExecute: (world) => mutate(world) })
      const prepared = await service.prepareRevert({ commit: SHA_B })
      const executed = await service.executeRevert({ commit: SHA_B }, prepared.plan.operationId)
      expect(executed, label).toMatchObject({ ok: false, blocked: false, outcome: 'unconfirmed' })
      expect(executed.reason, label).toContain('父关系')
      expect(executed.reason, label).not.toContain('撤销没有完成')
    })
  }
})
