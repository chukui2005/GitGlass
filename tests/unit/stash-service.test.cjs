const {
  MAX_STASH_MESSAGE,
  REASON,
  StashService,
  classifyStashChanges,
  describeStashApplyFailure,
  normalizeStashApplyRequest,
  normalizeStashCommitId,
  normalizeStashSaveRequest,
  parseNullList,
  parseStashList,
  sameStashApplySnapshot,
  sameStashSaveSnapshot,
  stashApplyArgs,
  stashChangeKey,
  stashSaveArgs,
  validateStashMessage,
  STASH_LIST_ARGV,
  UNMERGED_ARGV,
} = require('../../electron/stash-service.cjs')

// 纯逻辑：不启动 Electron，也不碰真实仓库。真实 Git 的往返验收在
// tests/integration/stash.integration.test.cjs。

const ID = 'a'.repeat(40)
const OTHER_ID = 'b'.repeat(40)
const PARENT = 'c'.repeat(40)

/** 一条 `git stash list --format=…` 记录（`\x1e` 结尾，字段用 `\x1f` 分隔）。 */
function record({ id = ID, selector = 'stash@{0}', time = '2026-11-27T10:00:00+08:00', parents = `${PARENT} ${PARENT}`, message = 'On main: demo' } = {}) {
  return [id, selector, time, parents, message].join('\x1f') + '\x1e'
}

describe('stash list parsing', () => {
  it('reads identity, selector, time, message and untracked content', () => {
    const raw = record() + '\n' + record({ id: OTHER_ID, selector: 'stash@{1}', parents: `${PARENT} ${PARENT} ${PARENT}`, message: 'On main: with untracked' }) + '\n'
    const parsed = parseStashList(raw)
    expect(parsed.complete).toBe(true)
    expect(parsed.truncated).toBe(false)
    expect(parsed.skipped).toBe(0)
    expect(parsed.entries).toHaveLength(2)
    // 身份是完整提交 ID；stash@{n} 只用来展示。
    expect(parsed.entries[0]).toEqual({
      id: ID,
      selector: 'stash@{0}',
      time: '2026-11-27T10:00:00+08:00',
      message: 'On main: demo',
      parents: [PARENT, PARENT],
      untracked: false,
    })
    expect(parsed.entries[1]).toMatchObject({ id: OTHER_ID, selector: 'stash@{1}', untracked: true })
    expect(parsed.entries[1].parents).toHaveLength(3)
  })

  it('returns a clear empty result for an empty list', () => {
    expect(parseStashList('')).toMatchObject({ entries: [], truncated: false, complete: true, skipped: 0 })
    expect(parseStashList('\n')).toMatchObject({ entries: [], complete: true })
    expect(parseStashList(undefined)).toMatchObject({ entries: [], complete: true })
  })

  it('never fabricates an entry from a truncated read', () => {
    // 第三条只有半行：残行不构成条目，但仍然如实报告这次读取不完整。
    const raw = record() + '\n' + record({ id: OTHER_ID, selector: 'stash@{1}' }) + '\n' + `${'d'.repeat(40)}\x1fstash@{2}\x1f2026`
    const parsed = parseStashList(raw)
    expect(parsed.entries.map((entry) => entry.id)).toEqual([ID, OTHER_ID])
    expect(parsed.skipped).toBe(1)
    expect(parsed.truncated).toBe(true)
    expect(parsed.complete).toBe(false)
  })

  it('marks a read Git itself reported as truncated', () => {
    const parsed = parseStashList(record(), { truncated: true })
    expect(parsed.entries).toHaveLength(1)
    expect(parsed.truncated).toBe(true)
    expect(parsed.complete).toBe(false)
  })

  it('skips entries whose identity is not a full commit id', () => {
    const parsed = parseStashList(`${'abc1234'}\x1fstash@{0}\x1f2026-11-27T10:00:00+08:00\x1f${PARENT}\x1fOn main: short id\x1e`)
    expect(parsed.entries).toEqual([])
    expect(parsed.skipped).toBe(1)
    expect(parsed.complete).toBe(false)
  })

  it('keeps a separator inside the message as part of the message', () => {
    const parsed = parseStashList(record({ message: 'weird\x1fmessage' }))
    expect(parsed.entries[0].message).toBe('weird\x1fmessage')
    expect(parsed.complete).toBe(true)
  })

  it('is read with fixed arguments that carry the full commit id', () => {
    expect(STASH_LIST_ARGV).toEqual(['stash', 'list', '--format=%H%x1f%gd%x1f%cI%x1f%P%x1f%gs%x1e'])
    // 序号只用于展示；解析出来的身份字段是完整的 %H。
    expect(STASH_LIST_ARGV.join(' ')).toContain('%H')
    expect(UNMERGED_ARGV).toEqual(['diff', '--name-only', '--diff-filter=U', '-z'])
  })
})

describe('stash message validation', () => {
  it('accepts a short Chinese message and trims surrounding whitespace', () => {
    expect(validateStashMessage('  修复登录跳转  ')).toEqual({ ok: true, message: '修复登录跳转', reason: '' })
  })

  it('requires a message instead of silently falling back to Git wording', () => {
    expect(validateStashMessage('')).toEqual({ ok: false, message: '', reason: REASON.messageRequired })
    expect(validateStashMessage('   ')).toEqual({ ok: false, message: '', reason: REASON.messageRequired })
    expect(validateStashMessage(undefined)).toMatchObject({ ok: false, reason: REASON.messageRequired })
    expect(validateStashMessage(42)).toMatchObject({ ok: false, reason: REASON.messageRequired })
  })

  it('refuses a message over the length cap', () => {
    expect(validateStashMessage('x'.repeat(MAX_STASH_MESSAGE)).ok).toBe(true)
    expect(validateStashMessage('x'.repeat(MAX_STASH_MESSAGE + 1))).toEqual({
      ok: false,
      message: '',
      reason: REASON.messageTooLong,
    })
  })

  it('refuses newlines and control characters', () => {
    for (const message of ['two\nlines', 'tab\there', 'nul\u0000inside', 'escape\u001b']) {
      expect(validateStashMessage(message)).toEqual({ ok: false, message: '', reason: REASON.messageInvalid })
    }
  })
})

describe('stash request validation', () => {
  it('accepts the two business fields of a save request', () => {
    expect(normalizeStashSaveRequest({ message: '  keep it  ', includeUntracked: true })).toEqual({
      ok: true,
      reason: '',
      message: 'keep it',
      includeUntracked: true,
      operationId: null,
    })
    expect(normalizeStashSaveRequest({ message: 'keep it' })).toMatchObject({ ok: true, includeUntracked: false })
  })

  it('refuses unknown keys so argv, cwd or Git options cannot arrive from the renderer', () => {
    for (const field of ['argv', 'cwd', 'path', 'options', 'patch', 'index']) {
      const request = normalizeStashSaveRequest({ message: 'x', [field]: 'y' })
      expect(request, field).toMatchObject({ ok: false, reason: REASON.unknownSaveField })
    }
  })

  it('refuses a non-object save request and a non-boolean option', () => {
    expect(normalizeStashSaveRequest(null)).toMatchObject({ ok: false, reason: REASON.invalidSaveRequest })
    expect(normalizeStashSaveRequest('save')).toMatchObject({ ok: false, reason: REASON.invalidSaveRequest })
    expect(normalizeStashSaveRequest([])).toMatchObject({ ok: false, reason: REASON.invalidSaveRequest })
    expect(normalizeStashSaveRequest({ message: 'x', includeUntracked: 'yes' })).toMatchObject({
      ok: false,
      reason: REASON.invalidOption,
    })
  })

  it('only accepts a valid operation id when the request is an execution', () => {
    expect(normalizeStashSaveRequest({ message: 'x' }, { allowOperationId: true })).toMatchObject({ ok: true, operationId: null })
    expect(normalizeStashSaveRequest({ message: 'x', operationId: 'op-1' }, { allowOperationId: true })).toMatchObject({
      ok: true,
      operationId: 'op-1',
    })
    expect(normalizeStashSaveRequest({ message: 'x', operationId: 'bad id' }, { allowOperationId: true })).toMatchObject({
      ok: false,
      reason: REASON.invalidOperationId,
    })
    // 预览请求不接受 operationId：它是主进程生成的，不是用户输入的。
    expect(normalizeStashSaveRequest({ message: 'x', operationId: 'op-1' })).toMatchObject({
      ok: false,
      reason: REASON.unknownSaveField,
    })
  })

  it('accepts only a full commit id and one boolean for an apply request', () => {
    expect(normalizeStashApplyRequest({ id: ID })).toEqual({ ok: true, reason: '', id: ID, restoreIndex: false, operationId: null })
    expect(normalizeStashApplyRequest({ id: ID, restoreIndex: true })).toMatchObject({ ok: true, restoreIndex: true })
    // stash@{0} 不能当身份：序号会随外部增删整体移动。
    for (const id of ['stash@{0}', 'abc1234', '', 42, `${ID}\n`]) {
      expect(normalizeStashApplyRequest({ id }), String(id)).toMatchObject({ ok: false, reason: REASON.invalidId })
    }
    expect(normalizeStashApplyRequest({ id: ID, restoreIndex: 1 })).toMatchObject({ ok: false, reason: REASON.invalidRestoreOption })
    expect(normalizeStashApplyRequest({ id: ID, argv: ['stash', 'apply', ID] })).toMatchObject({
      ok: false,
      reason: REASON.unknownApplyField,
    })
    expect(normalizeStashApplyRequest({})).toMatchObject({ ok: false, reason: REASON.invalidId })
    expect(normalizeStashApplyRequest(null)).toMatchObject({ ok: false, reason: REASON.invalidApplyRequest })
  })

  it('accepts only full lowercase object ids in either Git storage format', () => {
    const longId = 'ab'.repeat(32)
    for (const id of [ID, longId]) expect(normalizeStashCommitId(id)).toBe(id)
    for (const id of [ID.toUpperCase(), longId.toUpperCase(), ID.slice(1), ID + 'a',
      longId.slice(1), longId + 'a', 'g' + longId.slice(1), ID + ' ', longId + '\n',
      'HEAD', 'stash@{0}', null]) {
      expect(normalizeStashCommitId(id)).toBe('')
    }
  })
})

describe('stash fixed argv', () => {
  it('saves tracked changes by default and adds --include-untracked only on request', () => {
    expect(stashSaveArgs({ message: 'demo', includeUntracked: false })).toEqual(['stash', 'push', '-m', 'demo'])
    expect(stashSaveArgs({ message: 'demo', includeUntracked: true })).toEqual([
      'stash',
      'push',
      '--include-untracked',
      '-m',
      'demo',
    ])
  })

  it('keeps the message as one data argument so it is never read as a flag', () => {
    const argv = stashSaveArgs({ message: '--include-untracked', includeUntracked: false })
    expect(argv).toEqual(['stash', 'push', '-m', '--include-untracked'])
    // -m 的证据：说明永远紧跟在 -m 之后，不会变成独立选项。
    expect(argv[argv.indexOf('-m') + 1]).toBe('--include-untracked')
  })

  it('applies by full commit id with --index only on request', () => {
    expect(stashApplyArgs({ id: ID, restoreIndex: false })).toEqual(['stash', 'apply', ID])
    expect(stashApplyArgs({ id: ID, restoreIndex: true })).toEqual(['stash', 'apply', '--index', ID])
    // 首版只 apply：没有 drop / clear / pop。
    for (const argv of [stashApplyArgs({ id: ID, restoreIndex: true }), stashApplyArgs({ id: ID, restoreIndex: false })]) {
      expect(argv).not.toContain('drop')
      expect(argv).not.toContain('clear')
      expect(argv).not.toContain('pop')
      expect(argv[argv.length - 1]).toBe(ID)
    }
  })

  it('never names a selector or a working directory anywhere in the arguments', () => {
    for (const argv of [stashSaveArgs({ message: 'demo', includeUntracked: true }), stashApplyArgs({ id: ID, restoreIndex: true })]) {
      expect(argv.some((entry) => entry.includes('stash@{'))).toBe(false)
      expect(argv.some((entry) => /[\\/]/.test(entry) && entry !== '--include-untracked')).toBe(false)
    }
  })
})

describe('stash change grouping', () => {
  // parseStatus 的形状：未跟踪条目是 area 'unstaged' + status 'added'。
  const files = [
    { path: 'src/app.js', area: 'staged', status: 'modified' },
    { path: 'src/app.js', area: 'unstaged', status: 'modified' },
    { path: 'notes.md', area: 'unstaged', status: 'added' },
    { path: 'gone.md', area: 'staged', status: 'deleted' },
  ]

  it('separates untracked files from tracked changes', () => {
    const { tracked, untracked } = classifyStashChanges(files)
    expect(tracked.map((entry) => `${entry.area}:${entry.path}`)).toEqual(['staged:src/app.js', 'unstaged:src/app.js', 'staged:gone.md'])
    expect(untracked).toEqual([{ path: 'notes.md', area: 'untracked', untracked: true }])
  })

  it('keys the included changes by area and path, sorted, and honours the option', () => {
    const { tracked, untracked } = classifyStashChanges(files)
    expect(stashChangeKey({ tracked, untracked, includeUntracked: false })).toEqual([
      'staged:gone.md',
      'staged:src/app.js',
      'unstaged:src/app.js',
    ])
    expect(stashChangeKey({ tracked, untracked, includeUntracked: true })).toEqual([
      'staged:gone.md',
      'staged:src/app.js',
      'unstaged:src/app.js',
      'untracked:notes.md',
    ])
    expect(stashChangeKey({ tracked: [], untracked: [], includeUntracked: true })).toEqual([])
  })

  it('ignores malformed entries instead of inventing paths', () => {
    const { tracked, untracked } = classifyStashChanges([null, {}, { path: '' }, { path: 7 }])
    expect(tracked).toEqual([])
    expect(untracked).toEqual([])
    expect(classifyStashChanges(undefined)).toEqual({ tracked: [], untracked: [] })
  })

  it('parses NUL-separated unmerged paths', () => {
    expect(parseNullList('a.txt\0src/b.js\0')).toEqual(['a.txt', 'src/b.js'])
    expect(parseNullList('a.txt\0a.txt\0')).toEqual(['a.txt'])
    expect(parseNullList('')).toEqual([])
    expect(parseNullList(undefined)).toEqual([])
  })
})

describe('stash plan expiry', () => {
  const snapshot = {
    repo: 'C:/work/demo',
    branch: 'main',
    message: 'demo',
    includeUntracked: false,
    key: ['staged:a.txt'],
  }

  it('keeps a save plan valid while repository, branch, message, option and changes hold', () => {
    expect(sameStashSaveSnapshot(snapshot, { ...snapshot })).toBe(true)
  })

  it('drops a save plan when the repository or the branch changes', () => {
    expect(sameStashSaveSnapshot(snapshot, { ...snapshot, repo: 'C:/work/other' })).toBe(false)
    expect(sameStashSaveSnapshot(snapshot, { ...snapshot, branch: 'feature' })).toBe(false)
  })

  it('drops a save plan when the reviewed message or option changes', () => {
    expect(sameStashSaveSnapshot(snapshot, { ...snapshot, message: 'edited' })).toBe(false)
    expect(sameStashSaveSnapshot(snapshot, { ...snapshot, includeUntracked: true })).toBe(false)
  })

  it('drops a save plan when the changes to be included change', () => {
    expect(sameStashSaveSnapshot(snapshot, { ...snapshot, key: ['staged:b.txt'] })).toBe(false)
    expect(sameStashSaveSnapshot(snapshot, { ...snapshot, key: ['staged:a.txt', 'unstaged:a.txt'] })).toBe(false)
    expect(sameStashSaveSnapshot(snapshot, { ...snapshot, key: [] })).toBe(false)
    expect(sameStashSaveSnapshot(snapshot, null)).toBe(false)
  })

  it('expires an apply plan when repository, branch, entry or the index option changes', () => {
    const apply = { repo: 'C:/work/demo', branch: 'main', id: ID, restoreIndex: false }
    expect(sameStashApplySnapshot(apply, { ...apply })).toBe(true)
    expect(sameStashApplySnapshot(apply, { ...apply, repo: 'C:/work/other' })).toBe(false)
    expect(sameStashApplySnapshot(apply, { ...apply, branch: 'feature' })).toBe(false)
    expect(sameStashApplySnapshot(apply, { ...apply, id: OTHER_ID })).toBe(false)
    expect(sameStashApplySnapshot(apply, { ...apply, restoreIndex: true })).toBe(false)
    expect(sameStashApplySnapshot(apply, undefined)).toBe(false)
  })
})

describe('stash apply failure copy', () => {
  it('names the conflict instead of hiding it in stderr', () => {
    expect(describeStashApplyFailure({ ok: false, stderr: 'CONFLICT (content)' }, { conflicted: true })).toBe(REASON.conflict)
  })

  it('suggests dropping --index when Git could not restore the index', () => {
    expect(
      describeStashApplyFailure({ ok: false, stderr: 'error: could not restore untracked files from stash' }, { conflicted: false, restoreIndex: true }),
    ).toBe(REASON.applyIndexFailed)
    expect(
      describeStashApplyFailure({ ok: false, stderr: 'Try without --index.' }, { conflicted: false, restoreIndex: true }),
    ).toBe(REASON.applyIndexFailed)
  })

  it('falls back to one Chinese sentence and keeps the raw output in the ledger', () => {
    expect(describeStashApplyFailure({ ok: false, stderr: 'fatal: something odd' }, { conflicted: false })).toBe(REASON.applyFailed)
    expect(describeStashApplyFailure(null, { conflicted: false })).toBe(REASON.applyFailed)
  })
})

// 「决定性读取失败或被截断时终止写入」是契约的一部分，用假仓库覆盖：
// 不启动 Electron、不碰真实 Git，只验证服务的分支。
describe('stash writes abort on a decisive read', () => {
  /** 只实现 StashService 用到的那几个方法。 */
  function fakeRepository({ truncatedStatus = false, files = [{ path: 'a.txt', area: 'unstaged', status: 'modified' }], stashList = '' } = {}) {
    const records = []
    const previews = new Map()
    const commands = {
      recordRejection(request) {
        const record = { intent: request.intent, source: 'user', rejected: true, ok: false, exitCode: null, userMessage: request.userMessage, argv: request.argv }
        records.push(record)
        return record
      },
    }
    const repository = {
      commands,
      cwd: 'C:/work/stash-fixture',
      previews,
      runCalls: [],
      plan(argv, intent, operationId) {
        return { phase: 'planned', operationId: operationId || 'op-generated', intent, argv: [...argv], displayCommand: argv.join(' '), cwd: repository.cwd }
      },
      rememberPreview(operationId, entry) {
        previews.set(operationId, entry)
      },
      takePreview(operationId, family) {
        const entry = previews.get(operationId)
        if (!entry || entry.family !== family) return null
        previews.delete(operationId)
        return entry
      },
      operationInProgress: () => null,
      state: async () => ({
        ok: true,
        path: repository.cwd,
        branch: 'main',
        files,
        operation: null,
        // 真实 state() 会带回这次读取的记录：截断标志就在这些记录上。
        records: [{ intent: 'Read working tree status', outputTruncated: truncatedStatus }],
      }),
      async run(argv, intent, source, operationId) {
        repository.runCalls.push({ argv, intent, source, operationId })
        const ok = { ok: true, stdout: '', stderr: '', exitCode: 0, outputTruncated: false, intent, source, operationId, argv: ['git', ...argv] }
        if (argv[0] === 'stash' && argv[1] === 'list') return { ...ok, stdout: stashList }
        if (argv[0] === 'stash') return { ...ok, stdout: 'Saved working directory' }
        if (argv[0] === 'rev-parse') return { ...ok, stdout: `${'d'.repeat(40)}\n` }
        return ok
      },
    }
    return repository
  }

  it('refuses to build a save plan from a truncated worktree read', async () => {
    const repository = fakeRepository({ truncatedStatus: true })
    const stash = new StashService(repository, repository.commands)
    const prepared = await stash.prepareSave({ message: '截断', includeUntracked: false })
    expect(prepared.ok).toBe(false)
    expect(prepared.plan).toBeNull()
    expect(prepared.reason).toBe(REASON.stateTruncated)
    // 没有计划就没有预览：渲染层拿不到可确认的 operationId。
    expect(repository.previews.size).toBe(0)
  })

  it('aborts a confirmed save and records the rejection when the state read turns truncated', async () => {
    const repository = fakeRepository()
    const stash = new StashService(repository, repository.commands)
    const prepared = await stash.prepareSave({ message: '先预览', includeUntracked: false })
    expect(prepared.ok).toBe(true)

    // 确认前的读取被截断：写入必须终止。
    repository.state = async () => ({ ok: false, path: repository.cwd, branch: '', files: [], operation: null, records: [{ outputTruncated: true }] })
    const executed = await stash.executeSave({ message: '先预览', includeUntracked: false }, prepared.plan.operationId)
    expect(executed.ok).toBe(false)
    expect(executed.execution).toBeNull()
    expect(executed.reason).toBe(REASON.stateTruncated)
    // 没有运行 git stash push，但这次确认留下了「本地校验拒绝」的记录。
    expect(repository.runCalls.filter((call) => call.argv[0] === 'stash' && call.argv[1] === 'push')).toEqual([])
    expect(executed.record).toMatchObject({ rejected: true, intent: 'Save stash', exitCode: null })
  })

  it.each(['save', 'apply'])('records a rejected %s if the state read fails after confirmation', async (action) => {
    const save = action === 'save'
    const repository = save ? fakeRepository() : fakeRepository({ files: [], stashList: record() })
    const stash = new StashService(repository, repository.commands)
    const request = save ? { message: 'demo', includeUntracked: false } : { id: ID, restoreIndex: false }
    const preview = save ? await stash.prepareSave(request) : await stash.prepareApply(request)
    expect(preview.ok).toBe(true)
    repository.state = async () => ({ ok: false, files: [], error: '读取失败', records: [{ ok: false }] })
    const result = save
      ? await stash.executeSave(request, preview.plan.operationId)
      : await stash.executeApply(request, preview.plan.operationId)
    expect(result).toMatchObject({
      blocked: true, execution: null, reason: '读取失败',
      record: { rejected: true, intent: save ? 'Save stash' : 'Apply stash', exitCode: null },
    })
    expect(repository.runCalls.some(({ argv }) => argv[0] === 'stash' && argv[1] !== 'list')).toBe(false)
  })

  it('runs nothing and records nothing for an unknown or already-used preview', async () => {
    const repository = fakeRepository()
    const stash = new StashService(repository, repository.commands)
    const unknown = await stash.executeSave({ message: '没有预览', includeUntracked: false }, 'op-never-issued')
    expect(unknown.ok).toBe(false)
    expect(unknown.reason).toBe(REASON.previewExpired)
    expect(unknown.execution).toBeNull()
    expect(unknown.record).toBeUndefined()
    expect(repository.runCalls.some((call) => call.argv[0] === 'stash')).toBe(false)
  })

  it('refuses an apply preview while the worktree is dirty', async () => {
    const repository = fakeRepository({ stashList: [`${ID}\x1fstash@{0}\x1f2026-11-27T10:00:00+08:00\x1f${PARENT} ${PARENT}\x1fOn main: demo\x1e`, ''].join('\n') })
    const stash = new StashService(repository, repository.commands)
    const prepared = await stash.prepareApply({ id: ID, restoreIndex: false })
    expect(prepared.ok).toBe(false)
    expect(prepared.reason).toBe(REASON.worktreeDirty)
    expect(repository.previews.size).toBe(0)
  })
})
