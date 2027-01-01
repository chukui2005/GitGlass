const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')
const { StashService } = require('../../electron/stash-service.cjs')

// v0.6.11 PR 1「Stash」的真实 Git 验收：保存、切换分支、取回，以及外部新增/删除条目、
// 切库、取消、空仓库、脏工作区与冲突。每条断言都以实际文件内容与索引为准。
let workspace
afterEach(() => {
  if (workspace) fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  workspace = null
})

function tempWorkspace() {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-stash-'))
  return workspace
}

// Every fixture pins core.autocrlf=false: otherwise Git rewrites line endings on
// checkout/apply and a byte-for-byte comparison would compare CRLF with LF.
const GIT_CONFIG = ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false']

function gitRaw(cwd, argv) {
  try {
    return { ok: true, stdout: execFileSync('git', [...GIT_CONFIG, ...argv], { cwd, encoding: 'utf8', windowsHide: true }), stderr: '', code: 0 }
  } catch (error) {
    return { ok: false, stdout: String(error.stdout || ''), stderr: String(error.stderr || ''), code: error.status ?? -1 }
  }
}

function git(cwd, argv) {
  const result = gitRaw(cwd, argv)
  expect(result.ok, `git ${argv.join(' ')} 失败：${result.stderr}`).toBe(true)
  return result.stdout
}

function write(root, relative, content) {
  const target = path.join(root, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, 'utf8')
}

const read = (root, relative) => fs.readFileSync(path.join(root, relative), 'utf8')
const exists = (root, relative) => fs.existsSync(path.join(root, relative))

/** `{ diff, cached, status, files }`: 工作区与索引的完整可比快照。 */
function snapshot(root, fileNames) {
  return {
    diff: git(root, ['diff']),
    cached: git(root, ['diff', '--cached']),
    status: git(root, ['status', '--porcelain=v1']),
    files: Object.fromEntries(fileNames.map((name) => [name, exists(root, name) ? read(root, name) : null])),
  }
}

/** 一个已提交过一次的空仓库，提交里带 `a.txt`。 */
function seedRepository(root, { commit = true, objectFormat = 'sha1' } = {}) {
  git(root, ['init', '-q', '--object-format=' + objectFormat, '-b', 'main', '.'])
  git(root, ['config', 'user.name', 'Stash Fixture'])
  git(root, ['config', 'user.email', 'stash@test.local'])
  // The repository itself must hold this: the service runs real `git stash`
  // without extra `-c` flags, and a global core.autocrlf=true would rewrite line
  // endings on checkout and make a byte comparison fail for the wrong reason.
  git(root, ['config', 'core.autocrlf', 'false'])
  git(root, ['config', 'core.safecrlf', 'false'])
  write(root, 'a.txt', 'one\n')
  if (!commit) return
  git(root, ['add', '--', 'a.txt'])
  git(root, ['commit', '-q', '-m', 'chore: seed'])
}

/**
 * 一条「打开的仓库」：cwd 由 current.root 决定，因此切库就是改这一个值——和生产里
 * RepositoryService 拿到的 getRepoPath 一样。
 */
function openWorkspace(root) {
  const current = { root }
  const commands = new GitCommandService()
  const repository = new RepositoryService(commands, () => current.root)
  const stash = new StashService(repository, commands)
  return { current, commands, repository, stash }
}

function setup(options = {}) {
  tempWorkspace()
  const root = path.join(workspace, 'work')
  fs.mkdirSync(root)
  seedRepository(root, options)
  return { root, ...openWorkspace(root) }
}

const userRecords = (commands) => commands.history().filter((record) => record.source === 'user')
const nonRejectedUserRecords = (commands) => userRecords(commands).filter((record) => record.rejected !== true)

describe('v0.6.11 stash save and apply (real Git)', () => {
  it.each(['sha1', 'sha256'])('round-trips staged, unstaged and untracked content through save and --index apply (%s)', async (objectFormat) => {
    const { root, stash, commands } = setup({ objectFormat })
    // staged + unstaged on the same file, plus an untracked file.
    write(root, 'a.txt', 'two\n')
    git(root, ['add', '--', 'a.txt'])
    write(root, 'a.txt', 'three\n')
    write(root, 'b.txt', 'untracked\n')
    const before = snapshot(root, ['a.txt', 'b.txt'])
    expect(before.status).toBe('MM a.txt\n?? b.txt\n')

    const prepared = await stash.prepareSave({ message: 'round trip', includeUntracked: true })
    expect(prepared.ok).toBe(true)
    expect(prepared.plan.argv).toEqual(['stash', 'push', '--include-untracked', '-m', 'round trip'])
    expect(prepared.plan.displayCommand).toBe('git stash push --include-untracked -m "round trip"')
    expect(prepared.changes.included.map((entry) => `${entry.area}:${entry.path}`)).toEqual(['staged:a.txt', 'unstaged:a.txt', 'untracked:b.txt'])
    expect(prepared.repo).toBe(root)
    expect(prepared.branch).toBe('main')

    const saved = await stash.executeSave({ message: 'round trip', includeUntracked: true }, prepared.plan.operationId)
    expect(saved.execution.ok, saved.execution.stderr).toBe(true)
    expect(saved.execution.argv).toEqual(['git', 'stash', 'push', '--include-untracked', '-m', 'round trip'])
    // 保存后工作区与索引都回到 HEAD：a.txt 是提交里的内容，b.txt 已被收进 Stash。
    expect(git(root, ['status', '--porcelain=v1'])).toBe('')
    expect(read(root, 'a.txt')).toBe('one\n')
    expect(exists(root, 'b.txt')).toBe(false)
    expect(saved.entries).toHaveLength(1)
    expect(saved.entries[0]).toMatchObject({ selector: 'stash@{0}', untracked: true, message: 'On main: round trip' })

    const entryId = git(root, ['rev-parse', 'refs/stash']).trim()
    expect(saved.entries[0].id).toBe(entryId)
    expect(entryId).toHaveLength(objectFormat === 'sha256' ? 64 : 40)
    const listed = await stash.list()
    expect(listed.truncated).toBe(false)
    expect(listed.entries.map((entry) => entry.id)).toEqual([entryId])
    const applyPreview = await stash.prepareApply({ id: entryId, restoreIndex: true })
    expect(applyPreview.ok).toBe(true)
    expect(applyPreview.plan.argv).toEqual(['stash', 'apply', '--index', entryId])
    expect(applyPreview.time).toBe(saved.entries[0].time)

    const applied = await stash.executeApply({ id: entryId, restoreIndex: true }, applyPreview.plan.operationId)
    expect(applied.ok, applied.reason).toBe(true)
    expect(applied.conflicted).toBe(false)
    expect(applied.conflictedPaths).toEqual([])
    // 应用保留条目：首版不做 drop。
    expect(applied.entries.map((entry) => entry.id)).toEqual([entryId])

    const after = snapshot(root, ['a.txt', 'b.txt'])
    expect(after).toEqual(before)
    expect(after.status).toBe('MM a.txt\n?? b.txt\n')
    expect(nonRejectedUserRecords(commands).map((record) => record.intent)).toEqual(['Apply stash', 'Save stash'])
  })

  it('keeps tracked-only content out of --include-untracked and stores untracked files separately', async () => {
    const { root, stash } = setup()
    write(root, 'a.txt', 'two\n')
    write(root, 'b.txt', 'untracked\n')

    const trackedOnly = await stash.prepareSave({ message: 'tracked only', includeUntracked: false })
    expect(trackedOnly.ok).toBe(true)
    expect(trackedOnly.plan.argv).toEqual(['stash', 'push', '-m', 'tracked only'])
    expect(trackedOnly.changes.included.map((entry) => entry.path)).toEqual(['a.txt'])
    // 未跟踪文件不在本次保存范围内，预览里单独列出。
    expect(trackedOnly.changes.untracked.map((entry) => entry.path)).toEqual(['b.txt'])

    const saved = await stash.executeSave({ message: 'tracked only', includeUntracked: false }, trackedOnly.plan.operationId)
    expect(saved.execution.ok).toBe(true)
    expect(saved.entries[0].untracked).toBe(false)
    // 未跟踪文件留在工作区，没有被这条 Stash 收走。
    expect(exists(root, 'b.txt')).toBe(true)
    expect(git(root, ['status', '--porcelain=v1'])).toBe('?? b.txt\n')

    const withUntracked = await stash.prepareSave({ message: 'with untracked', includeUntracked: true })
    expect(withUntracked.ok).toBe(true)
    const second = await stash.executeSave({ message: 'with untracked', includeUntracked: true }, withUntracked.plan.operationId)
    expect(second.entries).toHaveLength(2)
    expect(second.entries[0].untracked).toBe(true)
    expect(second.entries[1].untracked).toBe(false)
    expect(git(root, ['status', '--porcelain=v1'])).toBe('')

    // 不带 --index 取回带未跟踪内容的条目：文件重新出现，且是未跟踪状态。
    const preview = await stash.prepareApply({ id: second.entries[0].id, restoreIndex: false })
    expect(preview.plan.argv).toEqual(['stash', 'apply', second.entries[0].id])
    const applied = await stash.executeApply({ id: second.entries[0].id, restoreIndex: false }, preview.plan.operationId)
    expect(applied.ok).toBe(true)
    expect(read(root, 'b.txt')).toBe('untracked\n')
    expect(git(root, ['status', '--porcelain=v1'])).toBe('?? b.txt\n')
  })

  it('restores the index only when --index is requested', async () => {
    const { root, stash } = setup()
    write(root, 'a.txt', 'staged\n')
    git(root, ['add', '--', 'a.txt'])
    write(root, 'a.txt', 'staged and unstaged\n')
    const before = snapshot(root, ['a.txt'])
    expect(before.status).toBe('MM a.txt\n')

    const prepared = await stash.prepareSave({ message: 'index restore', includeUntracked: false })
    await stash.executeSave({ message: 'index restore', includeUntracked: false }, prepared.plan.operationId)
    const entryId = (await stash.list()).entries[0].id

    // 不带 --index：全部改动落在工作区，索引与 HEAD 一致。
    const withoutIndex = await stash.prepareApply({ id: entryId, restoreIndex: false })
    const first = await stash.executeApply({ id: entryId, restoreIndex: false }, withoutIndex.plan.operationId)
    expect(first.ok).toBe(true)
    expect(git(root, ['status', '--porcelain=v1'])).toBe(' M a.txt\n')
    expect(git(root, ['diff', '--cached'])).toBe('')
    expect(read(root, 'a.txt')).toBe('staged and unstaged\n')
    git(root, ['restore', '--worktree', '--staged', '--', 'a.txt'])

    // 带 --index：索引与工作区都恢复到保存前的样子。
    const withIndex = await stash.prepareApply({ id: entryId, restoreIndex: true })
    const second = await stash.executeApply({ id: entryId, restoreIndex: true }, withIndex.plan.operationId)
    expect(second.ok).toBe(true)
    const after = snapshot(root, ['a.txt'])
    expect(after).toEqual(before)
    expect(after.status).toBe('MM a.txt\n')
  })

  it('applies the same entry after switching away, doing other work and switching back', async () => {
    const { root, stash } = setup()
    write(root, 'a.txt', 'work in progress\n')
    const prepared = await stash.prepareSave({ message: 'switch task', includeUntracked: false })
    await stash.executeSave({ message: 'switch task', includeUntracked: false }, prepared.plan.operationId)
    const entryId = (await stash.list()).entries[0].id
    expect(git(root, ['status', '--porcelain=v1'])).toBe('')

    git(root, ['switch', '-q', '-c', 'task'])
    write(root, 'task.txt', 'another task\n')
    git(root, ['add', '--', 'task.txt'])
    git(root, ['commit', '-q', '-m', 'feat: task work'])
    const taskHead = git(root, ['rev-parse', 'HEAD']).trim()
    git(root, ['switch', '-q', 'main'])

    const preview = await stash.prepareApply({ id: entryId, restoreIndex: false })
    expect(preview.ok).toBe(true)
    const applied = await stash.executeApply({ id: entryId, restoreIndex: false }, preview.plan.operationId)
    expect(applied.ok, applied.reason).toBe(true)
    expect(applied.state.branch).toBe('main')
    expect(read(root, 'a.txt')).toBe('work in progress\n')
    expect(git(root, ['status', '--porcelain=v1'])).toBe(' M a.txt\n')
    expect(applied.entries.map((entry) => entry.id)).toEqual([entryId])
    // 另一条分支上的工作没有被动机动。
    expect(git(root, ['rev-parse', 'task']).trim()).toBe(taskHead)
  })

  it('addresses entries by full commit id when an external stash shifts the numbering', async () => {
    const { root, stash } = setup()
    write(root, 'a.txt', 'first change\n')
    const first = await stash.prepareSave({ message: 'first', includeUntracked: false })
    await stash.executeSave({ message: 'first', includeUntracked: false }, first.plan.operationId)
    const firstId = (await stash.list()).entries[0].id

    // 外部新增一条 Stash：序号整体移动，first 变成 stash@{1}。
    write(root, 'a.txt', 'second change\n')
    const external = gitRaw(root, ['stash', 'push', '-m', 'external'])
    expect(external.ok, external.stderr).toBe(true)
    const entries = (await stash.list()).entries
    expect(entries).toHaveLength(2)
    expect(entries[0].selector).toBe('stash@{0}')
    expect(entries[1]).toMatchObject({ id: firstId, selector: 'stash@{1}' })

    const preview = await stash.prepareApply({ id: firstId, restoreIndex: false })
    expect(preview.ok).toBe(true)
    expect(preview.selector).toBe('stash@{1}')
    // 计划里的目标是完整提交 ID，不是会移动的 stash@{n}。
    expect(preview.plan.argv).toEqual(['stash', 'apply', firstId])
    const applied = await stash.executeApply({ id: firstId, restoreIndex: false }, preview.plan.operationId)
    expect(applied.ok, applied.reason).toBe(true)
    // 取回的是 first 的内容，而不是序号移动后 stash@{0} 指向的那条。
    expect(read(root, 'a.txt')).toBe('first change\n')
  })

  it('refuses an entry that was deleted externally and touches no files', async () => {
    const { root, stash, commands } = setup()
    write(root, 'a.txt', 'keep me\n')
    const first = await stash.prepareSave({ message: 'kept', includeUntracked: false })
    await stash.executeSave({ message: 'kept', includeUntracked: false }, first.plan.operationId)
    write(root, 'a.txt', 'drop me\n')
    const second = await stash.prepareSave({ message: 'dropped', includeUntracked: false })
    await stash.executeSave({ message: 'dropped', includeUntracked: false }, second.plan.operationId)
    const entries = (await stash.list()).entries
    const droppedId = entries[0].id
    const keptId = entries[1].id
    const userBefore = nonRejectedUserRecords(commands).length

    // 外部删除最新那条：列表里只剩 kept。
    expect(gitRaw(root, ['stash', 'drop', 'stash@{0}']).ok).toBe(true)
    const prepared = await stash.prepareApply({ id: droppedId, restoreIndex: false })
    expect(prepared.ok).toBe(false)
    expect(prepared.blocked).toBe(true)
    expect(prepared.plan).toBeNull()
    expect(prepared.reason).toContain('已不存在')
    expect(prepared.entries.map((entry) => entry.id)).toEqual([keptId])

    // 预览成功后条目被删：执行必须整条拒绝，且不写任何 Git 命令记录。
    const live = await stash.prepareApply({ id: keptId, restoreIndex: false })
    expect(live.ok).toBe(true)
    expect(gitRaw(root, ['stash', 'drop', 'stash@{0}']).ok).toBe(true)
    const attempted = await stash.executeApply({ id: keptId, restoreIndex: false }, live.plan.operationId)
    expect(attempted.ok).toBe(false)
    expect(attempted.blocked).toBe(true)
    expect(attempted.execution).toBeNull()
    expect(attempted.reason).toContain('已不存在')
    expect(git(root, ['status', '--porcelain=v1'])).toBe('')
    expect(read(root, 'a.txt')).toBe('one\n')
    expect(nonRejectedUserRecords(commands).length).toBe(userBefore)
  })

  it('invalidates a reviewed plan after the repository switches', async () => {
    const { root, current, stash, commands } = setup()
    write(root, 'a.txt', 'for the first repository\n')
    const prepared = await stash.prepareSave({ message: 'stale preview', includeUntracked: false })
    expect(prepared.ok).toBe(true)

    // 切到另一个临时仓库：同一份计划不能再落到新仓库上。
    const otherRoot = path.join(workspace, 'other')
    fs.mkdirSync(otherRoot)
    seedRepository(otherRoot)
    current.root = otherRoot

    const executed = await stash.executeSave({ message: 'stale preview', includeUntracked: false }, prepared.plan.operationId)
    expect(executed.ok).toBe(false)
    expect(executed.blocked).toBe(true)
    expect(executed.execution).toBeNull()
    expect(executed.reason).toContain('预览后发生了变化')
    // 两个仓库都没有产生写入记录，也没有新 Stash。
    expect(nonRejectedUserRecords(commands)).toEqual([])
    expect(git(root, ['stash', 'list', '--format=%H'])).toBe('')
    expect(git(otherRoot, ['stash', 'list', '--format=%H'])).toBe('')
    expect(git(otherRoot, ['status', '--porcelain=v1'])).toBe('')
  })

  it('records nothing when a reviewed plan is cancelled', async () => {
    const { root, stash, commands } = setup()
    write(root, 'a.txt', 'cancel me\n')
    const save = await stash.prepareSave({ message: 'cancelled save', includeUntracked: false })
    expect(save.ok).toBe(true)
    // 取消 = 从不调用执行。
    expect(nonRejectedUserRecords(commands)).toEqual([])
    expect(git(root, ['stash', 'list', '--format=%H'])).toBe('')
    expect(git(root, ['status', '--porcelain=v1'])).toBe(' M a.txt\n')

    // 已用过（或伪造）的 operationId 不会跑第二遍，也不会留下写入记录。
    const saved = await stash.executeSave({ message: 'cancelled save', includeUntracked: false }, save.plan.operationId)
    expect(saved.ok).toBe(true)
    const replay = await stash.executeSave({ message: 'cancelled save', includeUntracked: false }, save.plan.operationId)
    expect(replay.ok).toBe(false)
    expect(replay.reason).toContain('已过期')
    expect(nonRejectedUserRecords(commands).map((record) => record.intent)).toEqual(['Save stash'])
    expect(git(root, ['stash', 'list', '--format=%H']).trim().split(/\r?\n/)).toHaveLength(1)
  })

  it('refuses to save in an empty repository without a commit', async () => {
    const { root, stash, commands } = setup({ commit: false })
    expect(git(root, ['status', '--porcelain=v1'])).toBe('?? a.txt\n')
    const prepared = await stash.prepareSave({ message: 'empty repository', includeUntracked: true })
    expect(prepared.ok).toBe(false)
    expect(prepared.blocked).toBe(true)
    expect(prepared.plan).toBeNull()
    expect(prepared.reason).toBe('仓库还没有提交，无法保存 Stash。')
    // 空仓库的列表是清晰的空状态，不是错误。
    const listed = await stash.list()
    expect(listed.ok).toBe(true)
    expect(listed.entries).toEqual([])
    expect(nonRejectedUserRecords(commands)).toEqual([])
  })

  it('blocks applying onto a dirty worktree until the user handles it', async () => {
    const { root, stash, commands } = setup()
    write(root, 'a.txt', 'stashed content\n')
    const prepared = await stash.prepareSave({ message: 'dirty target', includeUntracked: false })
    await stash.executeSave({ message: 'dirty target', includeUntracked: false }, prepared.plan.operationId)
    const entryId = (await stash.list()).entries[0].id

    // 计划是先拿到的，工作区是之后变脏的：执行必须再次复核。
    const preview = await stash.prepareApply({ id: entryId, restoreIndex: false })
    expect(preview.ok).toBe(true)
    write(root, 'c.txt', 'local work\n')
    const blocked = await stash.prepareApply({ id: entryId, restoreIndex: false })
    expect(blocked.ok).toBe(false)
    expect(blocked.reason).toBe('工作区已有改动，请先处理后再应用。')

    const executed = await stash.executeApply({ id: entryId, restoreIndex: false }, preview.plan.operationId)
    expect(executed.ok).toBe(false)
    expect(executed.execution).toBeNull()
    // 工作区已经有改动：给出可执行的中文原因，而不是「预览过期」这种含糊说法。
    expect(executed.reason).toBe('工作区已有改动，请先处理后再应用。')
    // 工作区没有被覆盖，也没有多出写入记录。
    expect(read(root, 'c.txt')).toBe('local work\n')
    expect(read(root, 'a.txt')).toBe('one\n')
    expect(nonRejectedUserRecords(commands).map((record) => record.intent)).toEqual(['Save stash'])
  })

  it('reports the real conflicted files after an apply conflict and keeps the entry readable', async () => {
    const { root, stash } = setup()
    write(root, 'a.txt', 'stashed line\n')
    const prepared = await stash.prepareSave({ message: 'conflict source', includeUntracked: false })
    await stash.executeSave({ message: 'conflict source', includeUntracked: false }, prepared.plan.operationId)
    const entryId = (await stash.list()).entries[0].id

    // 同一个文件在 main 上又被改了一次：应用时必然冲突。
    write(root, 'a.txt', 'committed elsewhere\n')
    git(root, ['add', '--', 'a.txt'])
    git(root, ['commit', '-q', '-m', 'chore: conflicting change'])

    const preview = await stash.prepareApply({ id: entryId, restoreIndex: false })
    expect(preview.ok).toBe(true)
    const applied = await stash.executeApply({ id: entryId, restoreIndex: false }, preview.plan.operationId)
    expect(applied.ok).toBe(false)
    // 冲突文件必须来自真实索引读取，而不是解析 stderr。
    expect(applied.conflicted).toBe(true)
    expect(applied.conflictedPaths).toEqual(['a.txt'])
    expect(git(root, ['diff', '--name-only', '--diff-filter=U', '-z'])).toBe('a.txt\0')
    expect(git(root, ['ls-files', '-u', '--format=%(path)'])).toContain('a.txt')
    expect(applied.reason).toContain('冲突')
    expect(applied.state.files.map((file) => file.path)).toContain('a.txt')
    // 条目仍然可读：冲突不影响 apply 保留条目。
    expect(applied.entries.map((entry) => entry.id)).toEqual([entryId])
    expect(applied.entry).toMatchObject({ id: entryId })
    const listed = await stash.list()
    expect(listed.entries.map((entry) => entry.id)).toEqual([entryId])
  })
})
