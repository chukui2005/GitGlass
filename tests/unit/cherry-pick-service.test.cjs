const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { CherryPickService, normalizeCherryPickRequest, describeStaleCherryPick, classifyCherryPickOutcome, cherryPickArgv, parseNameOnly, operationBlockReason, isCommitId, CHERRY_PICK_INTENT, PREVIEW_EXPIRED, OUTCOME_REASONS } = require('../../electron/cherry-pick-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')

// 遴选提交的纯逻辑：不启动 Git，也不启动 Electron。
// 真实 Git 的行为（成功、空提交、冲突、被忽略文件、根提交、计划过期）在
// tests/integration/cherry-pick.integration.test.cjs 里用临时仓库验证。
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SHA_C = 'c'.repeat(40)
const SHA256 = 'd'.repeat(64)
const TREE_OID = 'e'.repeat(40)

describe('cherry-pick request validation', () => {
  it('accepts exactly one full commit id and lowercases it', () => {
    expect(normalizeCherryPickRequest({ commit: SHA_A })).toEqual({ ok: true, reason: '', commit: SHA_A })
    expect(normalizeCherryPickRequest({ commit: 'A'.repeat(40) })).toMatchObject({ ok: true, commit: SHA_A })
    expect(normalizeCherryPickRequest({ commit: SHA256 })).toMatchObject({ ok: true, commit: SHA256 })
    expect(normalizeCherryPickRequest({ commit: 'D'.repeat(64) })).toMatchObject({ ok: true, commit: SHA256 })
  })

  it('refuses unknown keys so argv and working directories cannot travel from the renderer', () => {
    for (const input of [
      { commit: SHA_A, argv: ['cherry-pick', '--abort'] },
      { commit: SHA_A, cwd: 'D:/elsewhere' },
      { commit: SHA_A, ref: 'refs/heads/topic' },
    ]) {
      const request = normalizeCherryPickRequest(input)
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
      const request = normalizeCherryPickRequest(input)
      expect(request.ok, JSON.stringify(input)).toBe(false)
      expect(request.reason.length).toBeGreaterThan(0)
    }
    expect(normalizeCherryPickRequest({ commit: 'abc1234' }).reason).toContain('完整的提交 ID')
  })

  it('refuses control characters and over-long ids without echoing them', () => {
    for (const commit of [`${'a'.repeat(39)}\0`, `${'a'.repeat(39)}\n`, `${'a'.repeat(39)}\u007f`, 'a'.repeat(65), `\r${'a'.repeat(39)}`]) {
      const request = normalizeCherryPickRequest({ commit })
      expect(request.ok).toBe(false)
      expect(request.reason).toContain('待遴选的提交无效')
    }
  })

  it('recognises only complete SHA-1 and SHA-256 object ids', () => {
    expect(isCommitId(SHA_A)).toBe(true)
    expect(isCommitId('F'.repeat(64))).toBe(true)
    for (const value of ['', null, undefined, 42, 'abc1234', 'a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'g'.repeat(40), `${SHA_A}\n`]) {
      expect(isCommitId(value), String(value)).toBe(false)
    }
  })
})

describe('fixed argv', () => {
  it('cherry-picks one full commit without opening an editor', () => {
    expect(cherryPickArgv(SHA_A)).toEqual(['cherry-pick', '--no-edit', '--', SHA_A])
    expect(cherryPickArgv(SHA256)).toEqual(['cherry-pick', '--no-edit', '--', SHA256])
    expect(cherryPickArgv(SHA_A)).not.toContain('-e')
    expect(cherryPickArgv(SHA_A)).not.toContain('--edit')
    // `--` 必须把提交 ID 与选项分开：提交 ID 永远只作为数据出现。
    expect(cherryPickArgv(SHA_A).indexOf('--')).toBeLessThan(cherryPickArgv(SHA_A).indexOf(SHA_A))
  })

  it('pins the intent and the expired-preview wording used by the ledger and the UI', () => {
    expect(CHERRY_PICK_INTENT).toBe('Cherry-pick commit')
    expect(PREVIEW_EXPIRED).toContain('预览已过期')
    expect(OUTCOME_REASONS.picked).toBe('')
    expect(OUTCOME_REASONS.conflict).toContain('git cherry-pick --abort')
    expect(OUTCOME_REASONS.empty).toContain('git cherry-pick --skip')
    expect(OUTCOME_REASONS.stopped).toContain('git cherry-pick --continue')
    expect(OUTCOME_REASONS.failed).toContain('命令账本')
    expect(OUTCOME_REASONS['no-change']).toContain('没有可应用的变更')
  })
})

describe('changed path parsing', () => {
  it('keeps -z paths byte-exact (spaces, Chinese, newlines) and ignores empty entries', () => {
    const raw = 'plain.txt\0dir with space/a "quoted" name.txt\0文档/说明 文档.md\0\0line\nbreak.txt\0'
    expect(parseNameOnly(raw)).toEqual([
      'plain.txt',
      'dir with space/a "quoted" name.txt',
      '文档/说明 文档.md',
      'line\nbreak.txt',
    ])
  })

  it('does not split on spaces or tabs and accepts empty input', () => {
    expect(parseNameOnly('two words.txt\0tab\tname.txt\0')).toEqual(['two words.txt', 'tab\tname.txt'])
    expect(parseNameOnly('')).toEqual([])
    expect(parseNameOnly(null)).toEqual([])
    expect(parseNameOnly(undefined)).toEqual([])
  })
})

describe('plan expiry', () => {
  const snapshot = { repo: 'D:/repo', branch: 'main', head: SHA_A, commit: SHA_B }
  const current = { ...snapshot, clean: true, operation: null }

  it('accepts the same repository, commit, branch and HEAD with a clean worktree', () => {
    expect(describeStaleCherryPick(snapshot, current)).toBe('')
    expect(describeStaleCherryPick(snapshot, { ...current, ignoredCollisions: [] })).toBe('')
  })

  it('expires on a repository switch, another commit, another Git operation, a dirty worktree, another branch or a new HEAD', () => {
    expect(describeStaleCherryPick(snapshot, { ...current, repo: 'D:/other' })).toContain('切换了仓库')
    expect(describeStaleCherryPick(snapshot, { ...current, commit: SHA_C })).toContain('不一致')
    expect(describeStaleCherryPick(snapshot, { ...current, operation: 'rebase' })).toContain('其他 Git 操作')
    expect(describeStaleCherryPick(snapshot, { ...current, clean: false })).toContain('工作区')
    expect(describeStaleCherryPick(snapshot, { ...current, branch: 'feature' })).toContain('当前分支')
    expect(describeStaleCherryPick(snapshot, { ...current, head: SHA_C })).toContain('提交在预览后发生了变化')
    expect(describeStaleCherryPick(null, current)).toBe(PREVIEW_EXPIRED)
    expect(describeStaleCherryPick(snapshot, null)).toBe(PREVIEW_EXPIRED)
  })

  it('reports ignored files that appeared after the preview by their exact paths', () => {
    const reason = describeStaleCherryPick(snapshot, { ...current, ignoredCollisions: ['ignored.txt', 'dir with space/a.txt'] })
    expect(reason).toContain('被忽略的本地文件')
    expect(reason).toContain('ignored.txt')
    expect(reason).toContain('dir with space/a.txt')
  })

  it('checks the repository first, so a stale plan never explains the wrong mismatch', () => {
    const reason = describeStaleCherryPick(snapshot, { repo: 'D:/other', branch: 'feature', head: SHA_C, commit: SHA_C, clean: false, operation: 'merge' })
    expect(reason).toContain('切换了仓库')
  })
})

describe('outcome classification', () => {
  it('separates picked, conflict, empty, stopped, no-change and failed', () => {
    expect(classifyCherryPickOutcome({ ok: true, before: SHA_A, after: SHA_B, parents: [SHA_A] })).toBe('picked')
    expect(classifyCherryPickOutcome({ ok: true, before: SHA_A, after: SHA_B, parents: [SHA_A], operation: null })).toBe('picked')

    expect(classifyCherryPickOutcome({ conflicted: true })).toBe('conflict')
    expect(classifyCherryPickOutcome({ conflicted: true, ok: true, before: SHA_A, after: SHA_B, parents: [SHA_A] })).toBe('conflict')

    // Git 对空提交退出 1、留下 CHERRY_PICK_HEAD、HEAD 不动、工作区与索引都干净。
    expect(classifyCherryPickOutcome({ ok: false, before: SHA_A, after: SHA_A, files: 0, operation: 'cherry-pick' })).toBe('empty')
    expect(classifyCherryPickOutcome({ ok: false, before: SHA_A, after: SHA_A, files: -1, operation: 'cherry-pick' })).toBe('stopped')
    expect(classifyCherryPickOutcome({ ok: true, before: SHA_A, after: SHA_A, files: 0, operation: 'cherry-pick' })).toBe('stopped')
    expect(classifyCherryPickOutcome({ ok: false, before: SHA_A, after: SHA_B, files: 0, operation: 'cherry-pick' })).toBe('stopped')
    expect(classifyCherryPickOutcome({ ok: false, before: SHA_A, after: SHA_A, files: 2, operation: 'cherry-pick' })).toBe('stopped')

    expect(classifyCherryPickOutcome({ ok: true, before: SHA_A, after: SHA_A })).toBe('no-change')
    expect(classifyCherryPickOutcome({ ok: false, before: SHA_B, after: SHA_A })).toBe('failed')
  })

  it('refuses to call a commit picked when HEAD did not land on a child of the previous HEAD', () => {
    expect(classifyCherryPickOutcome({ ok: true, before: SHA_A, after: SHA_B, parents: [] })).toBe('failed')
    expect(classifyCherryPickOutcome({ ok: true, before: SHA_A, after: SHA_B, parents: [SHA_C] })).toBe('failed')
    expect(classifyCherryPickOutcome({ ok: true, before: SHA_A, after: SHA_B, parents: [SHA_A, SHA_C] })).toBe('failed')
    expect(classifyCherryPickOutcome()).toBe('failed')
    expect(classifyCherryPickOutcome({})).toBe('failed')
  })
})

describe('in-progress operation reasons', () => {
  it('names the operation the user has to finish or abort first', () => {
    expect(operationBlockReason('merge')).toContain('合并')
    expect(operationBlockReason('merge')).toContain('冲突面板')
    expect(operationBlockReason('cherry-pick')).toContain('遴选提交')
    expect(operationBlockReason('rebase')).toContain('变基')
    expect(operationBlockReason('revert')).toContain('回滚提交')
    expect(operationBlockReason('bisect')).toContain('其他 Git 操作')
    expect(operationBlockReason('')).toContain('其他 Git 操作')
    const reasons = ['merge', 'cherry-pick', 'rebase', 'revert', 'bisect'].map(operationBlockReason)
    expect(new Set(reasons).size).toBe(reasons.length)
    expect(reasons.every((reason) => reason.includes('请先') && reason.length > 10)).toBe(true)
  })
})

// 纯逻辑测试同样需要一份「可控的仓库」：真实的 RepositoryService 加一个固定应答的假
// commands。这里只创建 .git 目录与标记文件（从不执行 git 命令），因此不需要真实仓库。
const roots = []
function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-cherry-pick-unit-'))
  fs.mkdirSync(path.join(root, '.git'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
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
    unmerged: options.unmerged ?? '',
    changed: options.changed ?? 'file.txt\0',
    ignored: options.ignored ?? '',
    resolveTarget: options.resolveTarget !== false,
    mergeBase: options.mergeBase ?? SHA_A,
    mergeTreeOk: options.mergeTreeOk !== false,
    mergeTreeTruncated: options.mergeTreeTruncated === true,
    mergeTreeExitCode: options.mergeTreeExitCode ?? 0,
    mergeTreeMessage: options.mergeTreeMessage ?? '',
    mktreeOk: options.mktreeOk !== false,
    targetTree: options.targetTree ?? TREE_OID,
    targetDiff: options.targetDiff,
    targetDiffTruncated: options.targetDiffTruncated === true,
    directoryIgnored: options.directoryIgnored ?? '',
    directoryIgnoredOk: options.directoryIgnoredOk !== false,
    directoryIgnoredTruncated: options.directoryIgnoredTruncated === true,
    branchOk: options.branchOk !== false,
    branchTruncated: options.branchTruncated === true,
    statusOk: options.statusOk !== false,
    statusTruncated: options.statusTruncated === true,
    headOk: options.headOk !== false,
    headTruncated: options.headTruncated === true,
    unmergedOk: options.unmergedOk !== false,
    unmergedTruncated: options.unmergedTruncated === true,
    changedTruncated: options.changedTruncated === true,
    parentsOk: options.parentsOk !== false,
    parentsTruncated: options.parentsTruncated === true,
    parentsFormat: options.parentsFormat ?? 'normal',
    executionOk: options.executionOk !== false,
    movesHead: options.movesHead !== false,
    nextHead: options.nextHead ?? SHA_C,
  }
  const records = []
  let planned = 0
  const reply = (fields = {}) => ({ stdout: '', stderr: '', ok: true, exitCode: 0, outputTruncated: false, timedOut: false, ...fields })
  const respond = ({ argv }) => {
    const [command, ...args] = argv
    if (command === 'branch') {
      return world.branchOk === false
        ? reply({ ok: false, exitCode: 1, stderr: 'fatal: fixture branch' })
        : reply({ stdout: world.branch === 'DETACHED HEAD' ? '' : `${world.branch}\n`, outputTruncated: world.branchTruncated === true })
    }
    if (command === '--no-optional-locks' && args[0] === 'status') {
      return world.statusOk === false
        ? reply({ ok: false, exitCode: 1, stderr: 'fatal: fixture status' })
        : reply({ stdout: world.status, outputTruncated: world.statusTruncated === true })
    }
    if (command === 'rev-parse') {
      if (args.at(-1) === 'HEAD') {
        return world.headOk === false
          ? reply({ ok: false, exitCode: 1, stderr: 'fatal: fixture HEAD' })
          : reply({ stdout: `${world.head}\n`, outputTruncated: world.headTruncated === true })
      }
      if (!world.resolveTarget) return reply({ ok: false, exitCode: 1, stderr: 'fatal: bad revision' })
      return reply({ stdout: `${world.target}\n` })
    }
    if (command === 'show') return reply({ stdout: `${world.target}\n${world.parents.join(' ')}\nFixture Author\n2026-01-02T03:04:05+00:00\n${world.subject}\n` })
    if (command === 'diff-tree') {
      const targetDiff = args.includes(world.targetTree)
      return reply({
        stdout: targetDiff ? world.targetDiff ?? world.changed : world.changed,
        outputTruncated: targetDiff ? world.targetDiffTruncated === true : world.changedTruncated === true,
      })
    }
    if (command === 'merge-tree') {
      if (world.mergeTreeOk === false) return reply({ ok: false, exitCode: 128, stderr: 'fatal: fixture merge-tree' })
      const exitCode = world.mergeTreeExitCode
      return reply({
        stdout: `${world.targetTree}\0${world.mergeTreeMessage ? `${world.mergeTreeMessage}\0` : ''}`,
        ok: exitCode === 0,
        exitCode,
        outputTruncated: world.mergeTreeTruncated === true,
      })
    }
    if (command === 'mktree') {
      return world.mktreeOk === false
        ? reply({ ok: false, exitCode: 1, stderr: 'fatal: fixture mktree' })
        : reply({ stdout: `${TREE_OID}\n` })
    }
    if (command === 'check-ignore') return world.ignored ? reply({ stdout: world.ignored }) : reply({ ok: false, exitCode: 1 })
    if (command === 'merge-base') return reply({ stdout: `${world.mergeBase ?? SHA_A}\n` })
    if (command === 'ls-files') {
      if (args.includes('--others')) {
        return world.directoryIgnoredOk === false
          ? reply({ ok: false, exitCode: 1, stderr: 'fatal: fixture ls-files --others' })
          : reply({ stdout: world.directoryIgnored, outputTruncated: world.directoryIgnoredTruncated === true })
      }
      return world.unmergedOk === false
        ? reply({ ok: false, exitCode: 1, stderr: 'fatal: fixture ls-files' })
        : reply({ stdout: world.unmerged, outputTruncated: world.unmergedTruncated === true })
    }
    if (command === 'rev-list') {
      if (world.parentsOk === false) return reply({ ok: false, exitCode: 1, stderr: 'fatal: fixture rev-list' })
      let stdout = `${world.head} ${world.before}\n`
      if (world.parentsFormat === 'malformed') stdout = 'not a parent list\n'
      else if (world.parentsFormat === 'wrong-parent') stdout = `${world.head} ${SHA_C}\n`
      else if (world.parentsFormat === 'missing-parent') stdout = `${world.head}\n`
      return reply({ stdout, outputTruncated: world.parentsTruncated === true })
    }
    if (command === 'cherry-pick') {
      // 真实的 cherry-pick 会在执行过程中自己写下 CHERRY_PICK_HEAD 或未合并索引，
      // 所以「执行后状态」只能在这个时刻注入，而不是执行前。
      if (typeof options.onExecute === 'function') options.onExecute(world, root)
      if (!world.executionOk) return reply({ ok: false, exitCode: 1, stderr: 'error: fixture cherry-pick' })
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
      stdout: '', stderr: '', ok: true, exitCode: 0, outputTruncated: false, timedOut: false,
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
  const service = new CherryPickService(repository)
  return { root, world, records, commands, repository, current, service }
}

const cherryPickRecords = (records) => records.filter((record) => record.argv[1] === 'cherry-pick')
const userCherryPickRecords = (records) => records.filter((record) => record.argv[1] === 'cherry-pick' && record.source === 'user' && !record.rejected)

describe('preview lifecycle in the service', () => {
  it('previews, executes exactly once and reports a real picked outcome', async () => {
    const { service, records } = fakeService()
    const prepared = await service.prepareCherryPick({ commit: SHA_B })
    expect(prepared.ok).toBe(true)
    expect(prepared.blocked).toBe(false)
    expect(prepared.plan).toMatchObject({ intent: CHERRY_PICK_INTENT, argv: ['cherry-pick', '--no-edit', '--', SHA_B] })
    expect(prepared.plan.displayCommand).toBe(`git cherry-pick --no-edit -- ${SHA_B}`)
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
      alreadyInHistory: false,
      filesChanged: 1,
    })
    // 只预览时没有任何用户命令。
    expect(userCherryPickRecords(records)).toHaveLength(0)

    const executed = await service.executeCherryPick({ commit: SHA_B }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: true, blocked: false, outcome: 'picked', reason: '', head: SHA_C, headShort: SHA_C.slice(0, 7) })
    expect(executed.execution.argv).toEqual(['git', 'cherry-pick', '--no-edit', '--', SHA_B])
    const user = records.filter((record) => record.source === 'user')
    expect(user).toHaveLength(1)
    expect(user[0]).toMatchObject({ intent: CHERRY_PICK_INTENT, ok: true, argv: ['git', 'cherry-pick', '--no-edit', '--', SHA_B] })

    // 预览一次性：同一 operationId 再确认不会跑第二遍。
    const repeated = await service.executeCherryPick({ commit: SHA_B }, prepared.plan.operationId)
    expect(repeated).toMatchObject({ ok: false, blocked: true, reason: PREVIEW_EXPIRED, execution: null })
    expect(records.filter((record) => record.source === 'user')).toHaveLength(1)
  })

  it('marks a commit that is already an ancestor of HEAD as a possible empty pick', async () => {
    // merge-base 的输出等于该提交时才说明它在当前分支历史里；这条读取正常退出 0，
    // 账本不会把一次「不是祖先」的正常判断显示成失败。
    const { service, records } = fakeService({ mergeBase: SHA_B })
    const prepared = await service.prepareCherryPick({ commit: SHA_B })
    expect(prepared.ok, prepared.reason).toBe(true)
    expect(prepared.preview.alreadyInHistory).toBe(true)
    expect(records.find((record) => record.intent === 'Check cherry-pick commit in branch history')).toMatchObject({ ok: true, argv: ['git', 'merge-base', SHA_B, 'HEAD'] })
  })

  it('refuses a merge commit, a missing commit and a malformed request without planning', async () => {
    const mergeCommit = fakeService({ parents: [SHA_A, SHA_C] })
    const mergePrepared = await mergeCommit.service.prepareCherryPick({ commit: SHA_B })
    expect(mergePrepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(mergePrepared.reason).toContain('不能遴选合并提交')

    const missing = fakeService({ resolveTarget: false })
    const missingPrepared = await missing.service.prepareCherryPick({ commit: SHA_B })
    expect(missingPrepared).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(missingPrepared.reason).toContain('无法解析待遴选的提交')

    const { service, records } = fakeService()
    const malformed = await service.prepareCherryPick({ commit: 'abc1234' })
    expect(malformed).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(malformed.reason).toContain('完整的提交 ID')
    expect(cherryPickRecords(records)).toHaveLength(0)
  })

  it('refuses while another operation is in progress, in detached HEAD, with unmerged entries or a dirty worktree', async () => {
    const cases = [
      { marker: 'MERGE_HEAD', text: '合并' },
      { marker: 'CHERRY_PICK_HEAD', text: '遴选提交' },
      { marker: 'REVERT_HEAD', text: '回滚提交' },
      { marker: 'rebase-merge', directory: true, text: '变基' },
    ]
    for (const { marker, directory, text } of cases) {
      const fake = fakeService()
      const target = path.join(fake.root, '.git', marker)
      if (directory) fs.mkdirSync(target)
      else fs.writeFileSync(target, `${SHA_B}\n`)
      const prepared = await fake.service.prepareCherryPick({ commit: SHA_B })
      expect(prepared, marker).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
      expect(prepared.reason, marker).toContain(text)
      expect(userCherryPickRecords(fake.records), marker).toHaveLength(0)
    }

    const detached = fakeService({ branch: 'DETACHED HEAD' })
    const detachedPrepared = await detached.service.prepareCherryPick({ commit: SHA_B })
    expect(detachedPrepared).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(detachedPrepared.reason).toContain('分离 HEAD')

    const unmerged = fakeService({ unmerged: `100644 ${SHA_A} 2\tfile.txt\0` })
    const unmergedPrepared = await unmerged.service.prepareCherryPick({ commit: SHA_B })
    expect(unmergedPrepared).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(unmergedPrepared.reason).toContain('未解决的冲突文件')

    const dirty = fakeService({ status: ' M file.txt\0?? notes.txt\0' })
    const dirtyPrepared = await dirty.service.prepareCherryPick({ commit: SHA_B })
    expect(dirtyPrepared).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(dirtyPrepared.reason).toContain('未提交的变更')
    expect(dirtyPrepared.reason).toContain('不会自动 stash')
  })

  it('refuses to let a cherry-pick overwrite an ignored local file', async () => {
    // 被忽略的本地文件从不出现在 git status 里，所以「工作区干净」挡不住覆盖：
    // 入口必须自己发现它，并且一个字节都不碰。
    const fake = fakeService({ changed: 'ignored.txt\0', ignored: 'ignored.txt\0' })
    const local = path.join(fake.root, 'ignored.txt')
    fs.writeFileSync(local, 'local scratch\n', 'utf8')
    const prepared = await fake.service.prepareCherryPick({ commit: SHA_B })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('被忽略的本地文件')
    expect(prepared.reason).toContain('ignored.txt')
    expect(fs.readFileSync(local, 'utf8')).toBe('local scratch\n')
    expect(userCherryPickRecords(fake.records)).toHaveLength(0)
  })

  it('refuses to plan when the actual cherry-pick target tree cannot be computed safely', async () => {
    for (const options of [{ mergeTreeOk: false }, { mergeTreeTruncated: true }, { targetDiffTruncated: true }, { targetTree: 'not-a-tree' }]) {
      const fake = fakeService(options)
      const prepared = await fake.service.prepareCherryPick({ commit: SHA_B })
      expect(prepared, JSON.stringify(options)).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
      expect(prepared.reason).toContain('目标路径')
      expect(userCherryPickRecords(fake.records)).toHaveLength(0)
    }
  })

  it('blocks conservatively when the state of an ignored path cannot be read', async () => {
    // blocker 是文件，blocker/child 无法 lstat（ENOTDIR）。这不能当成「不存在」，
    // 因为无法证明执行是安全的。
    const fake = fakeService({ changed: 'blocker/child\0', ignored: 'blocker/child\0' })
    fs.writeFileSync(path.join(fake.root, 'blocker'), 'not a directory\n')
    const prepared = await fake.service.prepareCherryPick({ commit: SHA_B })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('无法可靠读取')
    expect(prepared.reasonCode).toBe('ignored-path-unreadable')
    expect(prepared.reasonParams.issues[0]).toMatchObject({ cause: 'not-directory', path: 'blocker/child', ancestor: 'blocker' })
    expect(userCherryPickRecords(fake.records)).toHaveLength(0)
  })

  it('blocks a file/directory conflict because its alternative path cannot be predicted', async () => {
    const fake = fakeService({
      changed: 'foo\0',
      mergeTreeExitCode: 1,
      mergeTreeMessage: 'CONFLICT (file/directory)',
      targetDiff: 'foo~1234567 (add foo file)\0',
    })
    const prepared = await fake.service.prepareCherryPick({ commit: SHA_B })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('文件与目录')
    expect(userCherryPickRecords(fake.records)).toHaveLength(0)
  })

  it('blocks any conflict that introduces paths outside the source commit', async () => {
    const fake = fakeService({
      changed: 'foo\0',
      mergeTreeExitCode: 1,
      targetDiff: 'foo~unexpected\0',
    })
    const prepared = await fake.service.prepareCherryPick({ commit: SHA_B })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('替代路径')
  })

  it('still allows an ordinary content conflict whose result paths are source paths', async () => {
    const fake = fakeService({
      changed: 'shared.txt\0',
      mergeTreeExitCode: 1,
      targetDiff: 'shared.txt\0',
    })
    const prepared = await fake.service.prepareCherryPick({ commit: SHA_B })
    expect(prepared.ok, prepared.reason).toBe(true)
  })

  it('blocks a target path that is a directory with ignored contents', async () => {
    const fake = fakeService({ changed: 'foo\0', directoryIgnored: 'foo/cache\0foo/nested/cache2\0' })
    fs.mkdirSync(path.join(fake.root, 'foo'))
    const prepared = await fake.service.prepareCherryPick({ commit: SHA_B })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('foo/cache')
    expect(prepared.reason).toContain('foo/nested/cache2')
  })

  it('blocks when a target directory cannot be inspected completely', async () => {
    for (const options of [{ directoryIgnoredOk: false }, { directoryIgnoredTruncated: true }]) {
      const fake = fakeService({ changed: 'foo\0', ...options })
      fs.mkdirSync(path.join(fake.root, 'foo'))
      const prepared = await fake.service.prepareCherryPick({ commit: SHA_B })
      expect(prepared, JSON.stringify(options)).toMatchObject({ ok: false, blocked: true, plan: null })
      expect(prepared.reason).toContain('目标目录')
    }
  })

  it('checks directory contents for a root commit too', async () => {
    const fake = fakeService({ parents: [], changed: 'foo\0', directoryIgnored: 'foo/cache\0' })
    fs.mkdirSync(path.join(fake.root, 'foo'))
    const prepared = await fake.service.prepareCherryPick({ commit: SHA_B })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('foo/cache')
  })

  it('blocks a root commit when the empty tree or root target simulation is unavailable', async () => {
    const fake = fakeService({ parents: [], mktreeOk: false })
    const prepared = await fake.service.prepareCherryPick({ commit: SHA_B })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('空树')
  })

  it('expires the plan when the target, the worktree or the repository changed after the preview', async () => {
    const target = fakeService()
    const targetPlan = await target.service.prepareCherryPick({ commit: SHA_B })
    const mismatched = await target.service.executeCherryPick({ commit: SHA_A }, targetPlan.plan.operationId)
    expect(mismatched).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(mismatched.reason).toContain('重新预览')
    expect(mismatched.record).toMatchObject({ rejected: true, intent: CHERRY_PICK_INTENT })
    expect(userCherryPickRecords(target.records)).toHaveLength(0)

    const dirty = fakeService()
    const dirtyPlan = await dirty.service.prepareCherryPick({ commit: SHA_B })
    dirty.world.status = '?? dirty.txt\0'
    const dirtyExecution = await dirty.service.executeCherryPick({ commit: SHA_B }, dirtyPlan.plan.operationId)
    expect(dirtyExecution).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(dirtyExecution.reason).toContain('工作区在预览后出现了改动')
    expect(dirtyExecution.record).toMatchObject({ rejected: true, displayCommand: '本地校验拒绝，未执行 Git 命令' })
    expect(userCherryPickRecords(dirty.records)).toHaveLength(0)

    const switched = fakeService()
    const other = fakeService()
    const switchedPlan = await switched.service.prepareCherryPick({ commit: SHA_B })
    switched.current.root = other.root
    const crossRepo = await switched.service.executeCherryPick({ commit: SHA_B }, switchedPlan.plan.operationId)
    expect(crossRepo).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(crossRepo.reason).toContain('切换了仓库')
    expect(userCherryPickRecords(switched.records)).toHaveLength(0)

    const unknown = await switched.service.executeCherryPick({ commit: SHA_B }, 'not-a-preview')
    expect(unknown).toMatchObject({ ok: false, blocked: true, reason: PREVIEW_EXPIRED, execution: null })
  })

  it('reports an empty pick as a failure state instead of success', async () => {    // Git 对空提交退出 1、留下 CHERRY_PICK_HEAD，但索引与工作区都干净。
    const emptyPick = (state, root) => {
      fs.writeFileSync(path.join(root, '.git', 'CHERRY_PICK_HEAD'), `${SHA_B}\n`)
      state.executionOk = false
    }
    const { service, records, world } = fakeService({ movesHead: false, onExecute: emptyPick })
    const prepared = await service.prepareCherryPick({ commit: SHA_B })
    expect(prepared.ok, prepared.reason).toBe(true)
    const executed = await service.executeCherryPick({ commit: SHA_B }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: false, outcome: 'empty', reason: OUTCOME_REASONS.empty })
    expect(executed.conflicts).toMatchObject({ unmergedCount: 0, operation: 'cherry-pick' })
    expect(executed.head).toBe(world.before)
    expect(userCherryPickRecords(records)).toHaveLength(1)
  })

  it('reports a conflict from the unmerged index and never claims success', async () => {
    // 执行前索引是干净的（否则预览就该拦住）；未合并项只可能在执行之后出现。
    const unmergedRecord = (stage) => `100644 ${SHA_A} ${stage}\tshared.txt\0`
    const conflict = (state, root) => {
      fs.writeFileSync(path.join(root, '.git', 'CHERRY_PICK_HEAD'), `${SHA_B}\n`)
      state.unmerged = unmergedRecord(1) + unmergedRecord(2) + unmergedRecord(3)
      state.executionOk = false
    }
    const { service, records } = fakeService({ movesHead: false, onExecute: conflict })
    const prepared = await service.prepareCherryPick({ commit: SHA_B })
    expect(prepared.ok, prepared.reason).toBe(true)
    const executed = await service.executeCherryPick({ commit: SHA_B }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: false, outcome: 'conflict', reason: OUTCOME_REASONS.conflict })
    expect(executed.conflicts).toMatchObject({ unmergedCount: 1, files: [{ path: 'shared.txt', code: 'UU' }] })
    expect(userCherryPickRecords(records)).toHaveLength(1)
  })
})

describe('unconfirmed post-execution reads', () => {
  // Git 退出 0 之后，只要任一决定性读取失败或被截断，就不能把结局说成成功。
  const cases = [
    ['status read failure', (world) => { world.statusOk = false }],
    ['branch read failure', (world) => { world.branchOk = false }],
    ['status output truncated', (world) => { world.statusTruncated = true }],
    ['branch output truncated', (world) => { world.branchTruncated = true }],
    ['unmerged index read failure', (world) => { world.unmergedOk = false }],
    ['unmerged index truncated', (world) => { world.unmergedTruncated = true }],
    ['HEAD read failure', (world) => { world.headOk = false }],
    ['HEAD read truncated', (world) => { world.headTruncated = true }],
  ]
  for (const [label, mutate] of cases) {
    it(`does not report success when ${label}`, async () => {
      const { service } = fakeService({ onExecute: (world) => mutate(world) })
      const prepared = await service.prepareCherryPick({ commit: SHA_B })
      expect(prepared.ok, prepared.reason).toBe(true)
      const executed = await service.executeCherryPick({ commit: SHA_B }, prepared.plan.operationId)
      expect(executed, label).toMatchObject({ ok: false, blocked: false, outcome: 'unconfirmed' })
      expect(executed.reason, label).toContain('无法完整读取当前状态')
    })
  }

  for (const [label, mutate] of [
    ['parent read failure', (world) => { world.parentsOk = false }],
    ['parent read truncated', (world) => { world.parentsTruncated = true }],
    ['parent output malformed', (world) => { world.parentsFormat = 'malformed' }],
    ['parent output missing the parent', (world) => { world.parentsFormat = 'missing-parent' }],
    ['parent output points at another commit', (world) => { world.parentsFormat = 'wrong-parent' }],
  ]) {
    it(`does not report success or a plain failure when ${label}`, async () => {
      const { service } = fakeService({ onExecute: (world) => mutate(world) })
      const prepared = await service.prepareCherryPick({ commit: SHA_B })
      const executed = await service.executeCherryPick({ commit: SHA_B }, prepared.plan.operationId)
      expect(executed, label).toMatchObject({ ok: false, blocked: false, outcome: 'unconfirmed' })
      expect(executed.reason, label).toContain('父关系')
      expect(executed.reason, label).not.toContain('遴选没有完成')
    })
  }
})
