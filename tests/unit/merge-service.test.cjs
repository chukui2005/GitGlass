const { MergeService, parseUnmergedIndex, conflictCode, isFullMergeRef, normalizeMergeRequest, normalizeMergetoolRequest, mergeAvailability, describeStaleMerge, describeStaleAbort, classifyOutcome, mergeArgv, mergetoolArgv, CONTINUE_ARGV, ABORT_ARGV, MERGETOOL_TIMEOUT_MS, PREVIEW_EXPIRED } = require('../../electron/merge-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')

// 合并与冲突的纯逻辑：不启动 Git，也不启动 Electron。
// 真实 Git 的行为（快进、合并提交、冲突、中止、合并工具）在
// tests/integration/merge.integration.test.cjs 里用临时仓库验证。

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SHA_C = 'c'.repeat(40)

// `git ls-files -u -z` 的单条记录：`<mode> SP <object> SP <stage> TAB <path> NUL`。
const unmergedRecord = (stage, filePath, object = SHA_A, mode = '100644') => `${mode} ${object} ${stage}\t${filePath}\0`

describe('unmerged index parsing', () => {
  it('derives Git conflict codes from the stages that exist', () => {
    expect(conflictCode({ 1: SHA_A, 2: SHA_B, 3: SHA_C })).toBe('UU')
    expect(conflictCode({ 1: SHA_A, 2: SHA_B })).toBe('UD')
    expect(conflictCode({ 1: SHA_A, 3: SHA_C })).toBe('DU')
    expect(conflictCode({ 1: SHA_A })).toBe('DD')
    expect(conflictCode({ 2: SHA_B, 3: SHA_C })).toBe('AA')
    expect(conflictCode({ 2: SHA_B })).toBe('AU')
    expect(conflictCode({ 3: SHA_C })).toBe('UA')
    expect(conflictCode({})).toBe('')
    expect(conflictCode(null)).toBe('')
  })

  it('groups -z records per path and keeps the full stage objects', () => {
    const raw = unmergedRecord(1, 'file.txt') + unmergedRecord(2, 'file.txt', SHA_B) + unmergedRecord(3, 'file.txt', SHA_C)
    const parsed = parseUnmergedIndex(raw)
    expect(parsed.count).toBe(1)
    expect(parsed.files[0]).toMatchObject({ path: 'file.txt', code: 'UU', label: '双方都修改' })
    expect(parsed.files[0].stages).toEqual({ 1: SHA_A, 2: SHA_B, 3: SHA_C })
  })

  it('covers add/delete combinations in one repository', () => {
    const raw = [
      unmergedRecord(1, 'both-modified.txt') + unmergedRecord(2, 'both-modified.txt', SHA_B) + unmergedRecord(3, 'both-modified.txt', SHA_C),
      unmergedRecord(1, 'deleted-by-them.txt') + unmergedRecord(2, 'deleted-by-them.txt', SHA_B),
      unmergedRecord(1, 'deleted-by-us.txt') + unmergedRecord(3, 'deleted-by-us.txt', SHA_C),
      unmergedRecord(1, 'both-deleted.txt'),
      unmergedRecord(2, 'both-added.txt') + unmergedRecord(3, 'both-added.txt', SHA_C),
      unmergedRecord(2, 'added-by-us.txt', SHA_B),
      unmergedRecord(3, 'added-by-them.txt', SHA_C),
    ].join('')
    const codes = Object.fromEntries(parseUnmergedIndex(raw).files.map((file) => [file.path, file.code]))
    expect(codes).toEqual({
      'added-by-them.txt': 'UA',
      'added-by-us.txt': 'AU',
      'both-added.txt': 'AA',
      'both-deleted.txt': 'DD',
      'both-modified.txt': 'UU',
      'deleted-by-them.txt': 'UD',
      'deleted-by-us.txt': 'DU',
    })
  })

  // 重命名/重命名冲突里，stage 2 与 stage 3 记在各自的新路径下：旧路径只剩 stage 1，
  // 两个新路径各只有单侧记录。列表必须与 `git status` 的 DD / AU / UA 一致。
  it('keeps the rename/rename shape Git actually writes', () => {
    const raw = unmergedRecord(1, 'x.txt') + unmergedRecord(2, 'y.txt') + unmergedRecord(3, 'z.txt', SHA_C)
    const parsed = parseUnmergedIndex(raw)
    expect(parsed.files.map((file) => `${file.path}:${file.code}`)).toEqual(['x.txt:DD', 'y.txt:AU', 'z.txt:UA'])
  })

  it('keeps -z paths byte-exact (spaces, quotes, Chinese) and ignores broken records', () => {
    const raw = [
      unmergedRecord(1, 'dir with space/a "quoted" name.txt') + unmergedRecord(3, 'dir with space/a "quoted" name.txt', SHA_C),
      unmergedRecord(2, '文档/说明.md'),
      'not-a-record\0',
      '100644 shortobject 1\tmissing-stages.txt\0',
      unmergedRecord(4, 'bad-stage.txt'),
    ].join('')
    const parsed = parseUnmergedIndex(raw)
    expect(parsed.files.map((file) => file.path)).toEqual(['dir with space/a "quoted" name.txt', '文档/说明.md'])
    expect(parsed.files[0].code).toBe('DU')
    expect(parsed.files[1].code).toBe('AU')
  })

  it('returns an empty list for empty or non-string input', () => {
    expect(parseUnmergedIndex('')).toEqual({ files: [], count: 0 })
    expect(parseUnmergedIndex(null)).toEqual({ files: [], count: 0 })
    expect(parseUnmergedIndex(undefined).count).toBe(0)
  })

  it('accepts SHA-256 object ids', () => {
    const parsed = parseUnmergedIndex(unmergedRecord(2, 'sha256.txt', 'f'.repeat(64)))
    expect(parsed.files).toHaveLength(1)
    expect(parsed.files[0].code).toBe('AU')
  })
})

describe('full ref validation', () => {
  it('accepts local branches, remote-tracking branches and tags', () => {
    for (const ref of [
      'refs/heads/main',
      'refs/heads/feature/report-1',
      'refs/remotes/origin/main',
      'refs/remotes/origin/release/2026',
      'refs/tags/v0.6.11',
      'refs/tags/release/candidate',
      'refs/heads/中文分支',
    ]) {
      expect(isFullMergeRef(ref), ref).toBe(true)
    }
  })

  it('refuses short names and anything that is not a branch, remote or tag', () => {
    for (const ref of [
      'main',
      'origin/main',
      'HEAD',
      'refs/stash',
      'refs/notes/commits',
      'refs/heads',
      'refs/heads/',
      'refs/heads/../escape',
      'refs/heads/feature//double',
      'refs/heads/a~1',
      'refs/heads/a^',
      'refs/heads/a:b',
      'refs/heads/a?b',
      'refs/heads/a*b',
      'refs/heads/a[b',
      'refs/heads/a\\b',
      'refs/heads/a b',
      'refs/heads/locked.lock',
      'refs/heads/.hidden',
      'refs/heads/dot.',
      'refs/heads/@{-1}',
      `refs/heads/${'a'.repeat(1100)}`,
    ]) {
      expect(isFullMergeRef(ref), ref).toBe(false)
    }
    expect(isFullMergeRef('refs/heads/a\0b')).toBe(false)
    expect(isFullMergeRef('refs/heads/a\nb')).toBe(false)
    expect(isFullMergeRef(null)).toBe(false)
    expect(isFullMergeRef(42)).toBe(false)
  })
})

describe('request validation', () => {
  it('accepts exactly one full ref and nothing else', () => {
    expect(normalizeMergeRequest({ ref: 'refs/heads/topic' })).toMatchObject({ ok: true, ref: 'refs/heads/topic', reason: '' })
  })

  it('refuses unknown keys so argv and working directories cannot travel from the renderer', () => {
    for (const input of [
      { ref: 'refs/heads/topic', argv: ['merge', '--abort'] },
      { ref: 'refs/heads/topic', cwd: 'D:/elsewhere' },
      { ref: 'refs/heads/topic', options: '--squash' },
    ]) {
      const request = normalizeMergeRequest(input)
      expect(request.ok).toBe(false)
      expect(request.reason).toContain('不支持')
    }
  })

  it('refuses malformed merge requests with a Chinese reason', () => {
    for (const input of [null, undefined, [], 'refs/heads/topic', {}, { ref: '' }, { ref: 'topic' }, { ref: 42 }, { ref: 'refs/heads/a\0b' }]) {
      const request = normalizeMergeRequest(input)
      expect(request.ok).toBe(false)
      expect(request.reason.length).toBeGreaterThan(0)
    }
  })

  it('accepts only a repository-relative conflict path for the merge tool', () => {
    expect(normalizeMergetoolRequest({ path: 'src/app.js' })).toMatchObject({ ok: true, path: 'src/app.js', reason: '' })
    for (const input of [null, [], {}, { path: '' }, { path: 'D:/repo/a.js' }, { path: '/etc/passwd' }, { path: '../outside.txt' }, { path: 'src/../../x' }, { path: 7 }]) {
      expect(normalizeMergetoolRequest(input).ok, JSON.stringify(input)).toBe(false)
    }
    expect(normalizeMergetoolRequest({ path: 'a.txt', argv: ['mergetool'] }).reason).toContain('不支持')
  })
})

describe('fixed argv', () => {
  it('merges a full ref without ever opening an editor or being interactive', () => {
    expect(mergeArgv('refs/heads/topic')).toEqual(['merge', '--no-edit', '--no-overwrite-ignore', '--', 'refs/heads/topic'])
    expect(mergeArgv('refs/tags/v1')).toEqual(['merge', '--no-edit', '--no-overwrite-ignore', '--', 'refs/tags/v1'])
    expect(mergeArgv('refs/heads/topic')).not.toContain('-e')
    expect(mergeArgv('refs/heads/topic')).not.toContain('--squash')
  })

  it('never lets a merge silently overwrite an ignored local file', () => {
    // Git's default is --overwrite-ignore: a fast-forward merge replaces a file that
    // is ignored (so `git status` never showed it) without asking. GitGlass always
    // pins the safe side, and the real-Git regression proves Git honours it.
    expect(mergeArgv('refs/heads/topic')).toContain('--no-overwrite-ignore')
    expect(mergeArgv('refs/heads/topic')).not.toContain('--overwrite-ignore')
    expect(mergeArgv('refs/heads/topic').indexOf('--no-overwrite-ignore')).toBeLessThan(mergeArgv('refs/heads/topic').indexOf('--'))
  })

  it('continues through Git\'s own merge message and aborts with the merge command', () => {
    // git merge --continue rejects extra options, and opens an editor on its own;
    // commit --no-edit reuses .git/MERGE_MSG (Git's own "Merge branch …" text).
    // --cleanup=strip is what keeps the "# Conflicts:" comment lines out of the
    // commit message (--no-edit alone defaults to cleanup=whitespace).
    expect(CONTINUE_ARGV).toEqual(['commit', '--no-edit', '--cleanup=strip'])
    expect(ABORT_ARGV).toEqual(['merge', '--abort'])
  })

  it('runs the merge tool for one explicit path only', () => {
    expect(mergetoolArgv('src/app.js')).toEqual(['mergetool', '--no-prompt', '--', 'src/app.js'])
    expect(MERGETOOL_TIMEOUT_MS).toBeGreaterThan(60_000)
  })
})

describe('continue / abort / mergetool availability', () => {
  it('needs MERGE_HEAD for continue and abort, and an empty unmerged index for continue', () => {
    expect(mergeAvailability({ readable: true, mergeInProgress: true, unmergedCount: 0 })).toEqual({ continue: true, abort: true, mergetool: false })
    expect(mergeAvailability({ readable: true, mergeInProgress: true, unmergedCount: 2 })).toEqual({ continue: false, abort: true, mergetool: true })
    // Stash apply 制造的索引冲突没有 MERGE_HEAD：能看、能解决，但不能继续或中止合并。
    expect(mergeAvailability({ readable: true, mergeInProgress: false, unmergedCount: 2 })).toEqual({ continue: false, abort: false, mergetool: true })
    expect(mergeAvailability({ readable: true, mergeInProgress: false, unmergedCount: 0 })).toEqual({ continue: false, abort: false, mergetool: false })
  })

  it('offers nothing when the index could not be read completely', () => {
    expect(mergeAvailability({ readable: false, mergeInProgress: true, unmergedCount: 0 })).toEqual({ continue: false, abort: false, mergetool: false })
    expect(mergeAvailability()).toEqual({ continue: false, abort: false, mergetool: false })
  })
})

describe('plan expiry', () => {
  const snapshot = { repo: 'D:/repo', branch: 'main', head: SHA_A, ref: 'refs/heads/topic', target: SHA_B }
  const current = { ...snapshot, clean: true, operation: null }

  it('accepts the same repository, branch, commits and a clean worktree', () => {
    expect(describeStaleMerge(snapshot, current)).toBe('')
  })

  it('expires on a repository switch, a moved ref, a new commit, a dirty worktree and another Git operation', () => {
    expect(describeStaleMerge(snapshot, { ...current, repo: 'D:/other' })).toContain('切换了仓库')
    expect(describeStaleMerge(snapshot, { ...current, target: SHA_C })).toContain('引用在预览后移动')
    expect(describeStaleMerge(snapshot, { ...current, head: SHA_C })).toContain('提交在预览后发生了变化')
    expect(describeStaleMerge(snapshot, { ...current, branch: 'feature' })).toContain('当前分支')
    expect(describeStaleMerge(snapshot, { ...current, clean: false })).toContain('工作区')
    expect(describeStaleMerge(snapshot, { ...current, operation: 'rebase' })).toContain('其他 Git 操作')
    expect(describeStaleMerge(snapshot, { ...current, ref: 'refs/heads/other' })).toContain('不一致')
    expect(describeStaleMerge(null, current)).toBe(PREVIEW_EXPIRED)
    expect(describeStaleMerge(snapshot, null)).toBe(PREVIEW_EXPIRED)
  })

  it('binds an abort preview to the repository, branch, HEAD and MERGE_HEAD', () => {
    // 四项都要各自成立才允许执行：两个克隆可以停在同一个合并目标上，姓名与哈希都一样，
    // 只有仓库路径不同 —— 那正是「在 A 里预览、切到 B 再确认」会误中止别人的场景。
    const abortSnapshot = { repo: 'D:/repo', branch: 'main', head: SHA_A, mergeHead: SHA_B }
    const abortCurrent = { ...abortSnapshot }
    expect(describeStaleAbort(abortSnapshot, abortCurrent)).toBe('')
    expect(describeStaleAbort(abortSnapshot, { ...abortCurrent, repo: 'D:/clone-b' })).toContain('切换了仓库')
    expect(describeStaleAbort(abortSnapshot, { ...abortCurrent, branch: 'feature' })).toContain('当前分支')
    expect(describeStaleAbort(abortSnapshot, { ...abortCurrent, head: SHA_C })).toContain('提交在预览后发生了变化')
    expect(describeStaleAbort(abortSnapshot, { ...abortCurrent, mergeHead: SHA_C })).toContain('合并的状态')
    expect(describeStaleAbort(null, abortCurrent)).toBe(PREVIEW_EXPIRED)
    expect(describeStaleAbort(abortSnapshot, null)).toBe(PREVIEW_EXPIRED)
  })
})

describe('outcome classification', () => {
  it('separates conflicts, failures, up-to-date, fast-forward and a real merge commit', () => {
    expect(classifyOutcome({ conflicted: true, ok: false })).toBe('conflict')
    expect(classifyOutcome({ ok: false, before: SHA_A, after: SHA_A })).toBe('failed')
    expect(classifyOutcome({ ok: true, before: SHA_A, after: SHA_A })).toBe('up-to-date')
    expect(classifyOutcome({ ok: true, before: SHA_A, after: SHA_B, parents: [SHA_A] })).toBe('fast-forward')
    expect(classifyOutcome({ ok: true, before: SHA_A, after: SHA_C, parents: [SHA_A, SHA_B] })).toBe('merged')
  })
})

// 计划过期、索引读取与拒绝记录都能在不启动 Git 的前提下验证：RepositoryService 只依赖
// 一个 commands 对象，这里用一份固定应答的假实现替换它。
function fakeRepository({ head = SHA_A, target = SHA_B, status = '', unmerged = '', checkRef = true, mergeResult = null } = {}) {
  const records = []
  const commands = {
    history: () => records,
    async runCapturingOutput(request) {
      const record = await this.run(request)
      return { record, stdout: record.stdout }
    },
    plan: ({ argv, intent, cwd, operationId }) => ({ phase: 'planned', operationId: operationId || `plan-${records.length + 1}`, intent, argv: [...argv], displayCommand: `git ${argv.join(' ')}`, cwd }),
    recordRejection: ({ argv, intent, source, cwd, stderr, userMessage, target: rejectedTarget = '' }) => {
      const record = { intent, source, argv: ['git', ...argv], rejected: true, ok: false, cwd, stderr, userMessage, target: rejectedTarget }
      records.unshift(record)
      return record
    },
    async run({ argv }) {
      const answer = (stdout = '', ok = true) => {
        const record = { argv: ['git', ...argv], stdout, stderr: ok ? '' : 'fatal: fixture', ok, exitCode: ok ? 0 : 1, outputTruncated: false }
        records.unshift(record)
        return record
      }
      if (argv[0] === 'branch') return answer('main\n')
      if (argv[0] === '--no-optional-locks' && argv[1] === 'status') return answer(status)
      if (argv[0] === 'check-ref-format') return answer('', checkRef)
      if (argv[0] === 'rev-parse') return answer(argv.at(-1) === 'HEAD' ? `${head}\n` : `${target}\n`)
      if (argv[0] === 'ls-files') return answer(unmerged)
      if (argv[0] === 'merge' || argv[0] === 'commit') return answer('', mergeResult === null ? true : mergeResult)
      if (argv[0] === 'rev-list') return answer(`${SHA_C} ${head} ${target}\n`)
      return answer('')
    },
  }
  const repository = new RepositoryService(commands, () => 'D:/repo')
  return { repository, commands, records, service: new MergeService(repository) }
}

describe('preview lifecycle in the service', () => {
  it('previews, executes once, and refuses a second confirmation', async () => {
    const { service, repository, records } = fakeRepository()
    const prepared = await service.prepareMerge({ ref: 'refs/heads/topic' })
    expect(prepared.ok).toBe(true)
    expect(prepared.plan.argv).toEqual(['merge', '--no-edit', '--no-overwrite-ignore', '--', 'refs/heads/topic'])
    expect(prepared.preview).toMatchObject({ branch: 'main', head: SHA_A, target: SHA_B })

    const executed = await service.executeMerge({ ref: 'refs/heads/topic' }, prepared.plan.operationId)
    expect(executed.ok).toBe(true)
    const userRecords = records.filter((record) => record.argv[0] === 'git' && record.argv[1] === 'merge')
    expect(userRecords).toHaveLength(1)

    // 预览一次有效：同一 operationId 再确认不会跑第二遍。
    expect(repository.takePreview(prepared.plan.operationId, 'merge')).toBeNull()
    const repeated = await service.executeMerge({ ref: 'refs/heads/topic' }, prepared.plan.operationId)
    expect(repeated).toMatchObject({ ok: false, blocked: true, reason: PREVIEW_EXPIRED })
    expect(records.filter((record) => record.argv[1] === 'merge' && !record.rejected)).toHaveLength(1)
  })

  it('refuses a plan whose branch target moved, and records the rejection', async () => {
    const { service, records } = fakeRepository()
    const prepared = await service.prepareMerge({ ref: 'refs/heads/topic' })
    // 预览之后引用指向了别的提交：假实现用第二次 prepare 的 target 模拟读取结果变化。
    const moved = fakeRepository({ target: SHA_C })
    moved.repository.previews = service.repository.previews
    const result = await moved.service.executeMerge({ ref: 'refs/heads/topic' }, prepared.plan.operationId)
    expect(result.ok).toBe(false)
    expect(result.blocked).toBe(true)
    expect(result.reason).toContain('引用在预览后移动')
    expect(result.record).toMatchObject({ rejected: true, intent: 'Merge branch' })
    expect(records.filter((record) => record.argv[1] === 'merge' && !record.rejected)).toHaveLength(0)
  })

  it('refuses a dirty worktree and another Git operation instead of planning', async () => {
    const dirty = fakeRepository({ status: ' M file.txt\0' })
    const refused = await dirty.service.prepareMerge({ ref: 'refs/heads/topic' })
    expect(refused).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(refused.reason).toContain('未提交的变更')

    const conflict = fakeRepository({ status: '', unmerged: `${'100644'} ${SHA_A} 2\tfile.txt\0` })
    const conflicted = await conflict.service.conflicts()
    expect(conflicted.unmergedCount).toBe(1)
    expect(conflicted.availability).toMatchObject({ continue: false, abort: false, mergetool: true })

    const badRef = fakeRepository({ checkRef: false })
    const invalid = await badRef.service.prepareMerge({ ref: 'refs/heads/topic' })
    expect(invalid.ok).toBe(false)
    expect(invalid.reason).toContain('Git ref 规则')
  })

  it('refuses to continue or abort when no merge is in progress', async () => {
    const { service } = fakeRepository()
    const continued = await service.continueMerge()
    expect(continued).toMatchObject({ ok: false, blocked: true })
    expect(continued.reason).toContain('没有进行中的合并')
    const aborted = await service.prepareAbort()
    expect(aborted).toMatchObject({ ok: false, blocked: true, plan: null })
  })

  it('keeps the conflict view independent of who created the conflict', async () => {
    // 索引有未合并项、但没有 MERGE_HEAD：可查看与解决，不提供继续/中止。
    const { service } = fakeRepository({ unmerged: `100644 ${SHA_A} 1\tx.txt\0` })
    const view = await service.conflicts()
    expect(view).toMatchObject({ ok: true, unmergedCount: 1, mergeInProgress: false, operation: null })
    expect(view.availability).toEqual({ continue: false, abort: false, mergetool: true })
    expect(view.files[0]).toMatchObject({ path: 'x.txt', code: 'DD' })
  })

  it('refuses the merge tool for a file that is not in the unmerged index', async () => {
    const { service } = fakeRepository({ unmerged: `100644 ${SHA_A} 2\tother.txt\0` })
    const prepared = await service.prepareMergetool({ path: 'file.txt' })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(prepared.reason).toContain('不在冲突列表')
  })
})
