const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { spawn } = require('node:child_process')
const { EventEmitter } = require('node:events')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')
const { parsePatchHunks } = require('../../electron/patch-hunks.cjs')

let cwd
let secondCwd
afterEach(() => {
  for (const directory of [cwd, secondCwd]) if (directory) fs.rmSync(directory, { recursive: true, force: true })
  cwd = null
  secondCwd = null
})

async function initRepository(directory, commands = new GitCommandService(), options = {}) {
  const run = (argv) => commands.run({ argv, intent: 'Fixture', source: 'background', cwd: directory })
  const initArgs = ['init', '-b', 'main', ...(options.refFormat ? [`--ref-format=${options.refFormat}`] : [])]
  for (const argv of [initArgs, ['config', 'user.name', 'Line Unstage Test'], ['config', 'user.email', 'line-unstage@test.local'], ['config', 'core.autocrlf', 'false']]) {
    expect((await run(argv)).ok, argv.join(' ')).toBe(true)
  }
  return { commands, run }
}

async function setup(options = {}) {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-line-unstage-'))
  const commands = options.commands || new GitCommandService()
  const { run } = await initRepository(cwd, commands, options)
  const target = { root: cwd }
  const repository = new RepositoryService(commands, () => target.root)
  return { commands, run, repository, useRepository: (root) => { target.root = root } }
}

const lines = (count, prefix = 'line') => Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`)
const readBytes = (name, directory = cwd) => fs.readFileSync(path.join(directory, name))
const writeFile = (name, content, directory = cwd) => {
  const file = path.join(directory, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}
const git = async (run, argv) => {
  const record = await run(argv)
  expect(record.ok, `${argv.join(' ')}: ${record.stderr}`).toBe(true)
  return record.stdout
}
const gitBlobHash = (content) => {
  const buffer = Buffer.from(content, 'utf8')
  return createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex')
}
const indexBlobHash = async (run, name) => (await git(run, ['rev-parse', `:${name}`])).trim()
// 读取索引里某个字面路径 stage 0 条目的对象 ID（不经过 pathspec glob）。
const literalIndexOid = async (run, name) => {
  const raw = await git(run, ['--literal-pathspecs', 'ls-files', '-s', '-z', '--', name])
  const entry = raw.split('\0').find(Boolean) || ''
  const tab = entry.indexOf('\t')
  return tab > 0 ? entry.slice(0, tab).split(' ')[1] : ''
}

// 用主进程同一份解析结果定位块体内行下标：测试不猜下标，也不依赖展示文本。
function bodyIndexes(raw, hunkIndex, predicate) {
  const parsed = parsePatchHunks(raw)
  expect(parsed.ok, parsed.reason).toBe(true)
  return parsed.hunks[hunkIndex].lines
    .slice(1)
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => predicate(line))
    .map(({ index }) => index)
}
const bodyIndex = (raw, hunkIndex, line) => bodyIndexes(raw, hunkIndex, (candidate) => candidate === line)[0]

async function readDiff(repository, filePath = 'app.txt', area = 'staged') {
  const read = await repository.diff({ path: filePath, area })
  expect(read.ok, read.stderr).toBe(true)
  return read
}

// 一个已提交的文件 + 一处已暂存的改动（工作区与索引一致，未暂存区为空）。
async function seedStaged(run, name, before, after, directory = cwd) {
  writeFile(name, before, directory)
  await git(run, ['add', '--', name])
  await git(run, ['commit', '-m', `chore: seed ${name}`])
  writeFile(name, after, directory)
  await git(run, ['add', '--', name])
}

const unstagedCalls = (commands) => commands.history().filter((record) => record.intent === 'Unstage diff lines')
const tempApplies = (commands) => commands.history().filter((record) => record.intent === 'Apply line patch to temporary index')

class HookedAfterTemporaryApply extends GitCommandService {
  constructor() {
    super()
    this.hook = null
  }
  async execute(request) {
    const result = await super.execute(request)
    if (request.intent === 'Apply line patch to temporary index' && this.hook) {
      const hook = this.hook
      this.hook = null
      await hook()
    }
    return result
  }
}

// 在「索引路径解析」返回后触发：这是 A 的请求最容易落到 B 的时间点——
// 补丁与快照已经来自 A，但后续读取还没有开始。
class HookedAfterIndexPathRead extends GitCommandService {
  constructor() {
    super()
    this.hook = null
  }
  async execute(request) {
    const result = await super.execute(request)
    if (request.intent === 'Resolve Git index path' && this.hook) {
      const hook = this.hook
      this.hook = null
      await hook()
    }
    return result
  }
}

async function hashBlob(commands, directory, text) {
  const record = await commands.run({ argv: ['hash-object', '-w', '--stdin'], intent: 'Fixture blob', source: 'background', cwd: directory, input: text })
  expect(record.ok, record.stderr).toBe(true)
  return record.stdout.trim()
}

async function cloneRepository(run, source, target) {
  fs.mkdirSync(target, { recursive: true })
  await git(run, ['clone', '-q', source, target])
  const cloned = new GitCommandService()
  const clonedRun = (argv) => cloned.run({ argv, intent: 'Fixture', source: 'background', cwd: target })
  for (const argv of [['config', 'user.name', 'Line Unstage Clone'], ['config', 'user.email', 'line-unstage-clone@test.local']]) {
    expect((await clonedRun(argv)).ok, argv.join(' ')).toBe(true)
  }
  return { commands: cloned, run: clonedRun }
}

const referenceLocks = (directory) => ({
  head: fs.existsSync(path.join(directory, '.git', 'HEAD.lock')),
  branch: fs.existsSync(path.join(directory, '.git', 'refs', 'heads', 'main.lock')),
  index: fs.existsSync(path.join(directory, '.git', 'index.lock')),
})

// 只吞掉 update-ref 的 stdout：真实 Git 仍会 prepare 并持锁，服务端永远等不到
// `prepare: ok`，于是超时路径被真实触发（用于仓库层的事务超时用例）。
function spawnWithSilentStdout(spawnImpl) {
  return (command, args, options) => {
    const child = spawnImpl(command, args, options)
    if (!args.includes('update-ref')) return child
    child.stdout?.on('data', () => {})
    return {
      stdin: child.stdin,
      stdout: new EventEmitter(),
      stderr: child.stderr,
      on: (...listenerArgs) => child.on(...listenerArgs),
      kill: (...killArgs) => child.kill(...killArgs),
      get exitCode() { return child.exitCode },
      get signalCode() { return child.signalCode },
    }
  }
}

// 在引用事务真正开始后 400ms 才释放外部锁：150ms 的服务端超时必然先触发，
// Git 在锁释放之后才 prepare 成功，因此会产生一个迟到的 prepare: ok。
class LateLockCommands extends GitCommandService {
  constructor(options) {
    super(options)
    this.releaseLock = null
  }
  beginHeadTransaction(input) {
    const pending = super.beginHeadTransaction(input)
    if (this.releaseLock) {
      const release = this.releaseLock
      this.releaseLock = null
      setTimeout(release, 400)
    }
    return pending
  }
}

describe('line unstaging (real Git)', () => {
  it('unstages only the selected addition and keeps the rest of the staged change', async () => {
    const { commands, run, repository } = await setup()
    const base = lines(40)
    const edited = [...base]
    edited.splice(3, 0, 'added A', 'added B')
    await seedStaged(run, 'app.txt', `${base.join('\n')}\n`, `${edited.join('\n')}\n`)
    const before = readBytes('app.txt')

    const read = await readDiff(repository)
    expect(read.area).toBe('staged')
    expect(read.hunkSupport.ok, read.hunkSupport.reason).toBe(true)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+added B')
    expect(selected).toHaveLength(1)

    const result = await repository.unstageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(result.ok, result.reason).toBe(true)
    expect(result).toMatchObject({ direction: 'unstage', area: 'staged', path: 'app.txt', selectedLines: 1 })
    expect(result.execution).toMatchObject({
      ok: true,
      argv: [],
      exitCode: null,
      intent: 'Unstage diff lines',
      source: 'user',
      target: 'app.txt',
      hunk: read.hunkSupport.hunks[0].range,
      displayNote: expect.stringContaining('索引事务完成'),
    })

    // 索引只剩未选中的 'added A'；'added B' 的暂存已撤回。
    const expected = [...base]
    expected.splice(3, 0, 'added A')
    expect(await indexBlobHash(run, 'app.txt')).toBe(gitBlobHash(`${expected.join('\n')}\n`))
    const cached = await git(run, ['diff', '--cached', '--', 'app.txt'])
    expect(cached).toContain('+added A')
    expect(cached).not.toContain('added B')
    // 工作区仍是最终内容：未暂存的 added B 回到未暂存区。
    const unstaged = await git(run, ['diff', '--', 'app.txt'])
    expect(unstaged).toContain('+added B')
    expect(unstaged).not.toContain('+added A')
    expect(Buffer.compare(before, readBytes('app.txt'))).toBe(0)
    expect(result.state.files.filter((file) => file.path === 'app.txt').map((file) => file.area).sort()).toEqual(['staged', 'unstaged'])
    expect(unstagedCalls(commands).filter((record) => record.ok)).toHaveLength(1)
    // 写回完成后引用锁与索引锁都已释放：外部 Git 可以继续移动 HEAD。
    expect(referenceLocks(cwd)).toEqual({ head: false, branch: false, index: false })
    const headNow = (await git(run, ['rev-parse', 'HEAD'])).trim()
    expect((await run(['update-ref', 'HEAD', headNow])).ok).toBe(true)
  }, 25_000)

  it('unstages only the selected deletion and restores adjacent content otherwise untouched', async () => {
    const { commands, run, repository } = await setup()
    const base = lines(40)
    const edited = base.filter((_, index) => index !== 3 && index !== 4)
    await seedStaged(run, 'app.txt', `${base.join('\n')}\n`, `${edited.join('\n')}\n`)
    const before = readBytes('app.txt')

    const read = await readDiff(repository)
    const selected = bodyIndex(read.stdout, 0, '-line 4')
    const result = await repository.unstageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: [selected] })
    expect(result.ok, result.reason).toBe(true)

    // 只撤回第 4 行的删除：索引里恢复 line 4，第 5 行仍是已暂存的删除。
    const expected = base.filter((_, index) => index !== 4)
    expect(await gitBlobHash(`${expected.join('\n')}\n`)).toBe(await indexBlobHash(run, 'app.txt'))
    const cached = await git(run, ['diff', '--cached', '--', 'app.txt'])
    expect(cached).toContain('-line 5')
    expect(cached).not.toContain('-line 4')
    const unstaged = await git(run, ['diff', '--', 'app.txt'])
    expect(unstaged).toContain('-line 4')
    expect(unstaged).not.toContain('-line 5')
    expect(Buffer.compare(before, readBytes('app.txt'))).toBe(0)
    expect(tempApplies(commands)).toHaveLength(1)
    expect(tempApplies(commands)[0]).toMatchObject({
      source: 'background',
      ok: true,
      exitCode: 0,
      argv: ['git', 'apply', '--cached', '--whitespace=nowarn', '--no-ignore-whitespace', '-R', '-'],
      target: 'app.txt',
    })
  }, 25_000)

  it('resolves an adjacent replacement by real Git semantics for each side and both sides', async () => {
    const { run, repository } = await setup()
    const before = 'one\ntwo\nthree\n'
    const after = 'one\nTWO\nthree\n'
    for (const name of ['plus.txt', 'minus.txt', 'both.txt']) {
      writeFile(name, before)
      await git(run, ['add', '--', name])
    }
    await git(run, ['commit', '-m', 'chore: seed replacements'])
    for (const name of ['plus.txt', 'minus.txt', 'both.txt']) writeFile(name, after)
    await git(run, ['add', '--', '.'])

    // 只选新增行：撤回新增，删除仍然暂存 → 索引里既没有 two 也没有 TWO。
    const plusRead = await readDiff(repository, 'plus.txt')
    const plus = bodyIndex(plusRead.stdout, 0, '+TWO')
    const plusResult = await repository.unstageHunkLines({ path: 'plus.txt', snapshot: plusRead.snapshot, hunk: plusRead.hunkSupport.hunks[0], lines: [plus] })
    expect(plusResult.ok, plusResult.reason).toBe(true)
    expect(await git(run, ['show', ':plus.txt'])).toBe('one\nthree\n')

    // 只选删除行：撤回删除，新增仍然暂存 → 索引里两行都在。
    const minusRead = await readDiff(repository, 'minus.txt')
    const minus = bodyIndex(minusRead.stdout, 0, '-two')
    expect((await repository.unstageHunkLines({ path: 'minus.txt', snapshot: minusRead.snapshot, hunk: minusRead.hunkSupport.hunks[0], lines: [minus] })).ok).toBe(true)
    expect(await git(run, ['show', ':minus.txt'])).toBe('one\ntwo\nTWO\nthree\n')

    // 两侧同选：整个替换撤回，索引回到 HEAD 内容。
    const bothRead = await readDiff(repository, 'both.txt')
    const both = bodyIndexes(bothRead.stdout, 0, (line) => line === '-two' || line === '+TWO')
    expect(both).toHaveLength(2)
    expect((await repository.unstageHunkLines({ path: 'both.txt', snapshot: bothRead.snapshot, hunk: bothRead.hunkSupport.hunks[0], lines: both })).ok).toBe(true)
    expect(await git(run, ['show', ':both.txt'])).toBe(before)

    // 磁盘文件从未被索引操作改写。
    for (const name of ['plus.txt', 'minus.txt', 'both.txt']) expect(readBytes(name).toString()).toBe(after)
  }, 25_000)

  it('keeps other staged hunks, other staged files and unstaged changes intact', async () => {
    const { run, repository } = await setup()
    const base = lines(40)
    writeFile('app.txt', `${base.join('\n')}\n`)
    writeFile('other.txt', 'other\n')
    await git(run, ['add', '--', 'app.txt', 'other.txt'])
    await git(run, ['commit', '-m', 'chore: seed repository'])

    // app.txt 暂存两处、other.txt 整份暂存。
    const staged = [...base]
    staged[2] = 'line 3 already staged'
    staged[30] = 'line 31 already staged'
    writeFile('app.txt', `${staged.join('\n')}\n`)
    writeFile('other.txt', 'other staged\n')
    await git(run, ['add', '--', 'app.txt', 'other.txt'])
    const otherOidBefore = (await git(run, ['rev-parse', ':other.txt'])).trim()

    // 同一文件再留一处未暂存改动。
    const withUnstaged = [...staged]
    withUnstaged[20] = 'line 21 unstaged'
    writeFile('app.txt', `${withUnstaged.join('\n')}\n`)
    const before = readBytes('app.txt')
    const otherBytes = readBytes('other.txt')
    const cachedBefore = await git(run, ['diff', '--cached', '--', 'app.txt'])

    const read = await readDiff(repository)
    expect(read.hunkSupport.hunks).toHaveLength(2)
    const selected = bodyIndexes(read.stdout, 1, (line) => line === '+line 31 already staged')
    const result = await repository.unstageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[1], lines: selected })
    expect(result.ok, result.reason).toBe(true)

    const cached = await git(run, ['diff', '--cached', '--', 'app.txt'])
    expect(cached).toContain('+line 3 already staged')
    expect(cached).not.toContain('+line 31 already staged')
    // 索引内容逐字核对：第 3 行的已暂存改动保留，第 31 行的新增撤回后
    // 那条已暂存的删除仍在（索引里没有 line 31）。
    const expectedIndex = [...base]
    expectedIndex[2] = 'line 3 already staged'
    expectedIndex.splice(30, 1)
    expect(await indexBlobHash(run, 'app.txt')).toBe(gitBlobHash(`${expectedIndex.join('\n')}\n`))
    // 另一块的已暂存内容逐字未变，other.txt 的对象 ID 也没变。
    expect(cachedBefore).toContain('+line 3 already staged')
    expect((await git(run, ['rev-parse', ':other.txt'])).trim()).toBe(otherOidBefore)
    expect(await git(run, ['diff', '--cached', '--', 'other.txt'])).toContain('+other staged')
    // 未暂存改动仍是工作区里的那一份，磁盘字节不变。
    const unstagedAfter = await git(run, ['diff', '--', 'app.txt'])
    expect(unstagedAfter).toContain('+line 21 unstaged')
    expect(await git(run, ['diff', '--', 'other.txt'])).toBe('')
    expect(Buffer.compare(before, readBytes('app.txt'))).toBe(0)
    expect(Buffer.compare(otherBytes, readBytes('other.txt'))).toBe(0)
    // 已暂存与未暂存两个区域都仍然存在，用户可以继续整文件或整块操作。
    expect((await repository.state()).files.filter((file) => file.path === 'app.txt').map((file) => file.area).sort()).toEqual(['staged', 'unstaged'])
  }, 25_000)

  it('keeps repeated context straight when only the second hunk is unstaged', async () => {
    const { run, repository } = await setup()
    const repeated = Array.from({ length: 80 }, () => 'value')
    writeFile('similar.txt', `${repeated.join('\n')}\n`)
    await git(run, ['add', '--', 'similar.txt'])
    await git(run, ['commit', '-m', 'chore: seed similar context'])
    const staged = [...repeated]
    staged[9] = 'VALUE'
    staged[69] = 'VALUE'
    writeFile('similar.txt', `${staged.join('\n')}\n`)
    await git(run, ['add', '--', 'similar.txt'])

    const read = await readDiff(repository, 'similar.txt')
    expect(read.hunkSupport.hunks).toHaveLength(2)
    const selected = bodyIndexes(read.stdout, 1, (line) => line === '+VALUE')
    const result = await repository.unstageHunkLines({ path: 'similar.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[1], lines: selected })
    expect(result.ok, result.reason).toBe(true)

    const indexLines = (await git(run, ['show', ':similar.txt'])).split('\n')
    // 第二段撤回，第一段仍是已暂存的 VALUE（重复上下文不能让补丁偏移到第一段）。
    expect(indexLines[9]).toBe('VALUE')
    expect(indexLines[69]).toBe('value')
    expect(indexLines[70]).toBe('value')
    const cached = await git(run, ['diff', '--cached', '--', 'similar.txt'])
    expect(cached).toContain('+VALUE')
    expect((cached.match(/^\+VALUE$/gm) || [])).toHaveLength(1)
    expect(await git(run, ['diff', '--', 'similar.txt'])).toContain('+VALUE')
  }, 25_000)

  it('refuses stale snapshots, external staging, a repository switch and an index lock', async () => {
    const { commands, run, repository, useRepository } = await setup()
    const base = lines(40)
    const staged = [...base]
    staged[2] = 'line 3 staged'
    staged[30] = 'line 31 staged'
    await seedStaged(run, 'app.txt', `${base.join('\n')}\n`, `${staged.join('\n')}\n`)
    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 1, (line) => line === '+line 31 staged')
    const locator = { path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[1], lines: selected }

    // 1) 编辑器改工作区：已暂存 Diff 不变，所以这次仍按原快照撤回，磁盘内容不被索引写入改写。
    writeFile('app.txt', 'editor rewrote the worktree\n')
    const worktreeChanged = await repository.unstageHunkLines(locator)
    expect(worktreeChanged.ok, worktreeChanged.reason).toBe(true)
    expect(readBytes('app.txt').toString()).toBe('editor rewrote the worktree\n')

    // 2) 外部 Git 重新暂存整个文件：旧快照过期，索引保持外部写入的结果。
    // 上一步改过索引与工作区，先把夹具恢复到「HEAD = 原始文件」，再重新暂存。
    await git(run, ['reset', '--hard', 'HEAD'])
    writeFile('app.txt', `${staged.join('\n')}\n`)
    await git(run, ['add', '--', 'app.txt'])
    writeFile('app.txt', `${base.map((line, index) => (index === 30 ? 'line 31 external' : line)).join('\n')}\n`)
    await git(run, ['add', '--', 'app.txt'])
    const externalCached = await git(run, ['diff', '--cached', '--', 'app.txt'])
    const fresh = await readDiff(repository)
    const freshSelected = bodyIndexes(fresh.stdout, 0, (line) => line === '+line 31 external')
    const stale = await repository.unstageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[1], lines: selected })
    expect(stale.ok).toBe(false)
    expect(stale.reason).toContain('Diff 已过期')
    expect(stale.record).toMatchObject({ rejected: true, intent: 'Unstage diff lines', target: 'app.txt' })
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toBe(externalCached)

    // 3) 切库后旧仓库的选择不能落到新仓库。
    secondCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-line-unstage-other-'))
    const other = await initRepository(secondCwd)
    await seedStaged(other.run, 'app.txt', 'other one\nother two\n', 'other one\nother TWO\n', secondCwd)
    const otherCached = await git(other.run, ['diff', '--cached', '--', 'app.txt'])
    useRepository(secondCwd)
    const switched = await repository.unstageHunkLines({ path: 'app.txt', snapshot: fresh.snapshot, hunk: fresh.hunkSupport.hunks[0], lines: freshSelected })
    expect(switched.ok).toBe(false)
    expect(switched.reason).toContain('Diff 已过期')
    expect(await git(other.run, ['diff', '--cached', '--', 'app.txt'])).toBe(otherCached)

    // 4) 索引锁：真实执行阶段失败，不能伪装成本地拒绝。
    useRepository(cwd)
    writeFile('app.txt', `${staged.join('\n')}\n`)
    await git(run, ['add', '--', 'app.txt'])
    const lockedRead = await readDiff(repository)
    const lockedSelected = bodyIndexes(lockedRead.stdout, 0, (line) => line === '+line 3 staged')
    const indexBytesBefore = fs.readFileSync(path.join(cwd, '.git', 'index'))
    const lock = path.join(cwd, '.git', 'index.lock')
    fs.writeFileSync(lock, '')
    const locked = await repository.unstageHunkLines({ path: 'app.txt', snapshot: lockedRead.snapshot, hunk: lockedRead.hunkSupport.hunks[0], lines: lockedSelected })
    expect(locked.ok).toBe(false)
    expect(locked.reason).toContain('index.lock')
    expect(locked.execution).toMatchObject({ ok: false, intent: 'Unstage diff lines', target: 'app.txt' })
    expect(locked.execution.rejected).toBeFalsy()
    expect(locked.execution.failed).toBe(true)
    expect(locked.execution.displayNote).toContain('真实索引未改动')
    expect(Buffer.compare(indexBytesBefore, fs.readFileSync(path.join(cwd, '.git', 'index')))).toBe(0)
    fs.rmSync(lock)

    // 解锁后同一个选择可以继续使用。
    const retry = await repository.unstageHunkLines({ path: 'app.txt', snapshot: lockedRead.snapshot, hunk: lockedRead.hunkSupport.hunks[0], lines: lockedSelected })
    expect(retry.ok, retry.reason).toBe(true)
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).not.toContain('+line 3 staged')
    expect(commands.history().some((record) => record.rejected && record.intent === 'Unstage diff lines')).toBe(true)
  }, 40_000)

  it('refuses to write when HEAD moved after the diff was read', async () => {
    const commands = new HookedAfterTemporaryApply()
    const { run, repository } = await setup({ commands })
    const base = lines(40)
    const staged = [...base]
    staged[30] = 'line 31 staged'
    await seedStaged(run, 'app.txt', `${base.join('\n')}\n`, `${staged.join('\n')}\n`)
    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 31 staged')
    // 只移动 HEAD（树不变、索引不动）：新提交指向与旧 HEAD 相同的树，
    // 因此已暂存 Diff 仍是同一份；只有引用事务里的 `verify HEAD` 能发现这次变化。
    let indexBeforeCommit
    commands.hook = async () => {
      indexBeforeCommit = fs.readFileSync(path.join(cwd, '.git', 'index'))
      const tree = (await git(run, ['rev-parse', 'HEAD^{tree}'])).trim()
      const moved = (await git(run, ['commit-tree', tree, '-p', 'HEAD', '-m', 'moved head'])).trim()
      await git(run, ['update-ref', 'HEAD', moved])
    }
    const failed = await repository.unstageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toContain('HEAD 在操作期间发生了变化')
    expect(failed.execution).toMatchObject({ ok: false, failed: true, intent: 'Unstage diff lines' })
    expect(failed.execution.rejected).toBeUndefined()
    // 索引字节原样保留，已暂存内容仍在。
    expect(Buffer.compare(indexBeforeCommit, fs.readFileSync(path.join(cwd, '.git', 'index')))).toBe(0)
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toContain('+line 31 staged')
    expect(commands.history().filter((record) => record.intent === 'Unstage diff lines' && record.ok)).toHaveLength(0)
    // 失败路径不留下任何锁，外部 Git 仍可移动 HEAD。
    expect(referenceLocks(cwd)).toEqual({ head: false, branch: false, index: false })
    const movedHead = (await git(run, ['rev-parse', 'HEAD'])).trim()
    expect((await run(['update-ref', 'HEAD', movedHead])).ok).toBe(true)
  }, 30_000)

  it('binds the staged snapshot to the HEAD that produced it, even for a same-tree commit', async () => {
    const { run, repository } = await setup()
    const base = lines(30)
    const staged = [...base]
    staged[10] = 'line 11 staged'
    await seedStaged(run, 'app.txt', `${base.join('\n')}\n`, `${staged.join('\n')}\n`)
    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 11 staged')
    const indexBytesBefore = fs.readFileSync(path.join(cwd, '.git', 'index'))
    const worktreeBefore = readBytes('app.txt')
    const diffBefore = await git(run, ['diff', '--cached', '--', 'app.txt'])

    // 同树新提交：已暂存 Diff 的字节一模一样，只有 HEAD 的对象 ID 变了。
    const tree = (await git(run, ['rev-parse', 'HEAD^{tree}'])).trim()
    const moved = (await git(run, ['commit-tree', tree, '-p', 'HEAD', '-m', 'same tree commit'])).trim()
    await git(run, ['update-ref', 'HEAD', moved])
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toBe(diffBefore)

    const failed = await repository.unstageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toContain('Diff 已过期')
    expect(failed.record).toMatchObject({ rejected: true, intent: 'Unstage diff lines' })
    expect(Buffer.compare(indexBytesBefore, fs.readFileSync(path.join(cwd, '.git', 'index')))).toBe(0)
    expect(Buffer.compare(worktreeBefore, readBytes('app.txt'))).toBe(0)
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toBe(diffBefore)
  }, 25_000)

  it('rejects a repository switch after the index path is resolved and leaves both clones untouched', async () => {
    const commands = new HookedAfterIndexPathRead()
    const { run, repository, useRepository } = await setup({ commands })
    const base = lines(30)
    const staged = [...base]
    staged[10] = 'line 11 staged'
    await seedStaged(run, 'app.txt', `${base.join('\n')}\n`, `${staged.join('\n')}\n`)

    // B 是 A 的克隆，再暂存完全相同的内容：两个索引与工作区逐字节一致。
    secondCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-line-unstage-clone-'))
    const other = await cloneRepository(run, cwd, secondCwd)
    writeFile('app.txt', `${staged.join('\n')}\n`, secondCwd)
    await git(other.run, ['add', '--', 'app.txt'])

    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 11 staged')
    const aIndex = fs.readFileSync(path.join(cwd, '.git', 'index'))
    const bIndex = fs.readFileSync(path.join(secondCwd, '.git', 'index'))
    const aWorktree = readBytes('app.txt')
    const bWorktree = readBytes('app.txt', secondCwd)
    // 两个索引的 stat 缓存不同（克隆与工作区写入时间不同），但暂存内容完全相同。
    expect((await git(run, ['rev-parse', ':app.txt'])).trim()).toBe((await git(other.run, ['rev-parse', ':app.txt'])).trim())
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toBe(await git(other.run, ['diff', '--cached', '--', 'app.txt']))

    commands.hook = async () => { useRepository(secondCwd) }
    const failed = await repository.unstageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toContain('仓库在操作期间发生了切换')
    expect(failed.record.cwd).toBe(cwd)
    // 两个克隆的索引、工作区和锁状态都不变。
    expect(Buffer.compare(aIndex, fs.readFileSync(path.join(cwd, '.git', 'index')))).toBe(0)
    expect(Buffer.compare(bIndex, fs.readFileSync(path.join(secondCwd, '.git', 'index')))).toBe(0)
    expect(Buffer.compare(aWorktree, readBytes('app.txt'))).toBe(0)
    expect(Buffer.compare(bWorktree, readBytes('app.txt', secondCwd))).toBe(0)
    expect(referenceLocks(cwd)).toEqual({ head: false, branch: false, index: false })
    expect(referenceLocks(secondCwd)).toEqual({ head: false, branch: false, index: false })
    // 两个仓库的已暂存内容仍是操作前的那一份。
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toContain('+line 11 staged')
    expect(await git(other.run, ['diff', '--cached', '--', 'app.txt'])).toContain('+line 11 staged')
  }, 30_000)

  it('refuses line operations on a staged symlink while whole-hunk unstaging still works', async () => {
    const { commands, run, repository } = await setup()
    const blobOne = await hashBlob(commands, cwd, 'target1')
    await git(run, ['update-index', '--add', '--cacheinfo', '120000', blobOne, 'link'])
    await git(run, ['commit', '-m', 'chore: add symlink'])
    const blobTwo = await hashBlob(commands, cwd, 'target2')
    await git(run, ['update-index', '--cacheinfo', '120000', blobTwo, 'link'])
    expect(await git(run, ['status', '--porcelain=v1', '--', 'link'])).toBe('MD link\n')

    const read = await readDiff(repository, 'link')
    expect(read.hunkSupport.ok, read.hunkSupport.reason).toBe(true)
    expect(read.lineSupport.ok).toBe(false)
    expect(read.lineSupport.reason).toContain('符号链接')
    const indexBytesBefore = fs.readFileSync(path.join(cwd, '.git', 'index'))

    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+target2')
    expect(selected).toHaveLength(1)
    const refused = await repository.unstageHunkLines({ path: 'link', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(refused.ok).toBe(false)
    expect(refused.reason).toContain('符号链接')
    expect(refused.record).toMatchObject({ rejected: true, intent: 'Unstage diff lines', target: 'link' })
    expect(Buffer.compare(indexBytesBefore, fs.readFileSync(path.join(cwd, '.git', 'index')))).toBe(0)
    // 整块入口保持不变：仍然可以把这一块整体撤回。
    const whole = await repository.unstageHunk({ path: 'link', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0] })
    expect(whole.ok, whole.reason).toBe(true)
    expect((await git(run, ['rev-parse', ':link'])).trim()).toBe(blobOne)
  }, 30_000)

  it('preserves an assume-unchanged flag on an unrelated file', async () => {
    const { run, repository } = await setup()
    writeFile('app.txt', 'one\ntwo\nthree\n')
    writeFile('other.txt', 'other\n')
    await git(run, ['add', '--', '.'])
    await git(run, ['commit', '-m', 'chore: seed flagged file'])
    await git(run, ['update-index', '--assume-unchanged', '--', 'other.txt'])
    writeFile('other.txt', 'other changed\n')
    const otherBytes = readBytes('other.txt')
    writeFile('app.txt', 'one\nTWO\nthree\n')
    await git(run, ['add', '--', 'app.txt'])

    const read = await readDiff(repository, 'app.txt')
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+TWO')
    const result = await repository.unstageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(result.ok, result.reason).toBe(true)
    // 无关条目的标志与工作区字节都不受索引替换影响。
    expect(await git(run, ['ls-files', '-v', '--', 'other.txt'])).toMatch(/^h /)
    expect(await git(run, ['status', '--porcelain=v1', '--', 'other.txt'])).toBe('')
    expect(Buffer.compare(otherBytes, readBytes('other.txt'))).toBe(0)
    expect(await git(run, ['show', ':app.txt'])).toBe('one\nthree\n')
  }, 30_000)

  it('round-trips a large UTF-8 diff whose multibyte characters cross the read chunk boundary', async () => {
    const { run, repository } = await setup()
    const base = ['short line', '中'.repeat(40_000), 'tail line']
    await seedStaged(run, 'utf8.txt', `${base.join('\n')}\n`, `${base.join('\n')}\n`)
    const edited = [...base]
    edited[1] = '中'.repeat(39_999) + '文'
    writeFile('utf8.txt', `${edited.join('\n')}\n`)
    await git(run, ['add', '--', 'utf8.txt'])
    const worktreeBefore = readBytes('utf8.txt')
    const read = await readDiff(repository, 'utf8.txt')
    expect(read.stdout).not.toContain('\uFFFD')
    // Restoring the original line requires unstaging both sides of the replacement.
    const selected = bodyIndexes(read.stdout, 0, (line) => line.startsWith('+中') || line.startsWith('-中'))
    expect(selected).toHaveLength(2)
    const result = await repository.unstageHunkLines({ path: 'utf8.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(result.ok, result.reason).toBe(true)
    expect(await indexBlobHash(run, 'utf8.txt')).toBe((await git(run, ['rev-parse', 'HEAD:utf8.txt'])).trim())
    expect(readBytes('utf8.txt').equals(worktreeBefore)).toBe(true)
  }, 40_000)

  it('refuses an index content or flag change between the diff read and the write', async () => {
    const commands = new HookedAfterTemporaryApply()
    const { run, repository } = await setup({ commands })
    writeFile('app.txt', 'one\ntwo\nthree\n')
    writeFile('other.txt', 'other\n')
    await git(run, ['add', '--', '.'])
    await git(run, ['commit', '-m', 'chore: seed race files'])
    writeFile('app.txt', 'one\nTWO\nthree\n')
    await git(run, ['add', '--', 'app.txt'])
    writeFile('other.txt', 'other changed\n')
    const otherBytes = readBytes('other.txt')
    const read = await readDiff(repository, 'app.txt')
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+TWO')
    const indexBytesBefore = fs.readFileSync(path.join(cwd, '.git', 'index'))
    // 临时索引校验完成后、真实索引写入前，外部 Git 只改另一个文件的标志：
    // 目标条目的对象 ID 没变，只有整份索引字节能发现这次变化。
    commands.hook = async () => {
      const flagged = await commands.run({ argv: ['update-index', '--assume-unchanged', '--', 'other.txt'], intent: 'Fixture external flag', source: 'background', cwd })
      expect(flagged.ok, flagged.stderr).toBe(true)
    }
    const failed = await repository.unstageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toContain('索引在操作期间发生了变化')
    // 外部标志保留，索引字节不是被这次事务覆盖成旧副本。
    expect(await git(run, ['ls-files', '-v', '--', 'other.txt'])).toMatch(/^h /)
    expect(Buffer.compare(indexBytesBefore, fs.readFileSync(path.join(cwd, '.git', 'index')))).not.toBe(0)
    expect(await git(run, ['show', ':app.txt'])).toBe('one\nTWO\nthree\n')
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toContain('+TWO')
    expect(Buffer.compare(otherBytes, readBytes('other.txt'))).toBe(0)
    expect(commands.history().filter((record) => record.intent === 'Unstage diff lines' && record.ok)).toHaveLength(0)
  }, 30_000)

  it('rejects unsupported files and invalid selections without touching the index', async () => {
    const { commands, run, repository } = await setup()
    writeFile('binary.dat', Buffer.from([0, 1, 2, 3]))
    writeFile('gone.txt', 'gone\n')
    writeFile('context.txt', 'one\ntwo\nthree\n')
    await git(run, ['add', '--', 'binary.dat', 'gone.txt', 'context.txt'])
    await git(run, ['commit', '-m', 'chore: seed files'])

    // 二进制：Diff 没有可应用的行。
    writeFile('binary.dat', Buffer.from([0, 9, 2, 3]))
    await git(run, ['add', '--', 'binary.dat'])
    const binaryRead = await readDiff(repository, 'binary.dat')
    expect(binaryRead.hunkSupport.ok).toBe(false)
    const binaryAttempt = await repository.unstageHunkLines({ path: 'binary.dat', snapshot: binaryRead.snapshot, hunk: { index: 0, contentHash: 'a'.repeat(64) }, lines: [0] })
    expect(binaryAttempt.ok).toBe(false)
    expect(binaryAttempt.reason).toContain('二进制')

    // 新增文件（已暂存）：状态不是「修改」，保留整文件流程。
    writeFile('brand-new.txt', 'new\n')
    await git(run, ['add', '--', 'brand-new.txt'])
    const addedRead = await readDiff(repository, 'brand-new.txt')
    const addedAttempt = await repository.unstageHunkLines({ path: 'brand-new.txt', snapshot: addedRead.snapshot, hunk: { index: 0, contentHash: 'a'.repeat(64) }, lines: [0] })
    expect(addedAttempt.ok).toBe(false)
    expect(addedAttempt.reason).toContain('新增、删除或重命名')
    expect((await repository.unstage('brand-new.txt')).ok).toBe(true)

    // 删除文件（已暂存）。
    fs.rmSync(path.join(cwd, 'gone.txt'))
    await git(run, ['add', '--', 'gone.txt'])
    const deletedRead = await readDiff(repository, 'gone.txt')
    const deletedAttempt = await repository.unstageHunkLines({ path: 'gone.txt', snapshot: deletedRead.snapshot, hunk: { index: 0, contentHash: 'a'.repeat(64) }, lines: [0] })
    expect(deletedAttempt.ok).toBe(false)
    expect(deletedAttempt.reason).toContain('新增、删除或重命名')
    expect((await repository.unstage('gone.txt')).ok).toBe(true)

    // 权限变化与文本块混在一起：拒绝，权限和内容都不动。
    writeFile('tool.sh', 'echo one\necho two\n')
    await git(run, ['add', '--', 'tool.sh'])
    await git(run, ['commit', '-m', 'chore: seed script'])
    writeFile('tool.sh', 'echo one\necho TWO\n')
    await git(run, ['add', '--', 'tool.sh'])
    await git(run, ['update-index', '--chmod=+x', '--', 'tool.sh'])
    const modeRead = await readDiff(repository, 'tool.sh')
    expect(modeRead.hunkSupport.ok).toBe(false)
    expect(modeRead.hunkSupport.reason).toContain('权限变化')
    expect(await git(run, ['ls-files', '-s', '--', 'tool.sh'])).toMatch(/^100755 /)

    // 合法 Diff 上的非法选择：上下文行、重复、空、超限。
    writeFile('context.txt', 'one\nTWO\nthree\nfour\n')
    await git(run, ['add', '--', 'context.txt'])
    const contextRead = await readDiff(repository, 'context.txt')
    expect(contextRead.hunkSupport.ok).toBe(true)
    const contextIndex = bodyIndexes(contextRead.stdout, 0, (line) => line === ' three')[0]
    const beforeIndex = await indexBlobHash(run, 'context.txt')
    const attempts = [
      { lines: [], reason: '请先选择' },
      { lines: [contextIndex], reason: '只能选择新增行或删除行' },
      { lines: [1, 1], reason: '已变化' },
      { lines: Array.from({ length: 2001 }, (_, index) => index), reason: '最多按行取消暂存' },
    ]
    for (const attempt of attempts) {
      const result = await repository.unstageHunkLines({ path: 'context.txt', snapshot: contextRead.snapshot, hunk: contextRead.hunkSupport.hunks[0], lines: attempt.lines })
      expect(result.ok, JSON.stringify(attempt.lines)).toBe(false)
      expect(result.reason).toContain(attempt.reason)
      expect(result.record).toMatchObject({ rejected: true, intent: 'Unstage diff lines', target: 'context.txt' })
      expect(result.execution).toBeNull()
    }
    expect(await indexBlobHash(run, 'context.txt')).toBe(beforeIndex)
    expect(unstagedCalls(commands).filter((record) => record.ok)).toHaveLength(0)
  }, 30_000)

  it('refuses split and sparse indexes, unmerged and truncated diffs', async () => {
    const { commands, run, repository } = await setup()
    writeFile('a.txt', 'one\ntwo\n')
    writeFile('dir1/inner.txt', 'inner\n')
    writeFile('dir2/other.txt', 'other\n')
    await git(run, ['add', '--', '.'])
    await git(run, ['commit', '-m', 'chore: seed index formats'])
    writeFile('a.txt', 'one\nTWO\n')
    await git(run, ['add', '--', 'a.txt'])

    // split index：索引字节里出现 link 扩展时拒绝，且不改写索引。
    await git(run, ['update-index', '--split-index'])
    expect((await git(run, ['rev-parse', '--shared-index-path'])).trim()).not.toBe('')
    const splitRead = await readDiff(repository, 'a.txt')
    const splitSelected = bodyIndexes(splitRead.stdout, 0, (line) => line === '+TWO')
    const indexPath = path.join(cwd, '.git', 'index')
    const splitBytes = fs.readFileSync(indexPath)
    const split = await repository.unstageHunkLines({ path: 'a.txt', snapshot: splitRead.snapshot, hunk: splitRead.hunkSupport.hunks[0], lines: splitSelected })
    expect(split.ok).toBe(false)
    expect(split.reason).toContain('按行取消暂存')
    expect(tempApplies(commands)).toHaveLength(0)
    await repository.state()
    expect(Buffer.compare(splitBytes, fs.readFileSync(indexPath))).toBe(0)
    await git(run, ['update-index', '--no-split-index'])

    // sparse index：sdir 扩展同样拒绝。
    await git(run, ['sparse-checkout', 'init', '--cone', '--sparse-index'])
    await git(run, ['sparse-checkout', 'set', 'dir1'])
    expect(await git(run, ['-c', 'index.sparse=true', 'ls-files', '--sparse', '-s'])).toContain('dir2/')
    const sparseRead = await readDiff(repository, 'a.txt')
    expect(sparseRead.hunkSupport.ok, sparseRead.hunkSupport.reason).toBe(true)
    const sparseSelected = bodyIndexes(sparseRead.stdout, 0, (line) => line === '+TWO')
    const sparse = await repository.unstageHunkLines({ path: 'a.txt', snapshot: sparseRead.snapshot, hunk: sparseRead.hunkSupport.hunks[0], lines: sparseSelected })
    expect(sparse.ok).toBe(false)
    expect(sparse.reason).toContain('sparse index')
    expect(sparse.reason).toContain('按行取消暂存')
    await git(run, ['sparse-checkout', 'disable'])

    // 未合并：拒绝并保留冲突状态。
    writeFile('conf.txt', 'one\ntwo\nthree\n')
    await git(run, ['add', '--', 'conf.txt'])
    await git(run, ['commit', '-m', 'chore: seed conflict base'])
    await git(run, ['checkout', '-q', '-b', 'side'])
    writeFile('conf.txt', 'one\nSIDE\nthree\n')
    await git(run, ['commit', '-am', 'side change'])
    await git(run, ['checkout', '-q', 'main'])
    writeFile('conf.txt', 'one\nMAIN\nthree\n')
    await git(run, ['commit', '-am', 'main change'])
    expect((await run(['merge', 'side'])).ok).toBe(false)
    const unmergedRead = await repository.diff({ path: 'conf.txt', area: 'staged' })
    expect(unmergedRead.hunkSupport.ok).toBe(false)
    expect(unmergedRead.hunkSupport.reason).toContain('未合并')
    const unmerged = await repository.unstageHunkLines({ path: 'conf.txt', snapshot: unmergedRead.snapshot, hunk: { index: 0, contentHash: 'a'.repeat(64) }, lines: [0] })
    expect(unmerged.ok).toBe(false)
    expect(unmerged.reason).toContain('未合并')
    expect((await repository.state()).operation).toBe('merge')
    await git(run, ['merge', '--abort'])

    // 截断：大 Diff 超读取预算，不给按行入口。
    const big = Array.from({ length: 8000 }, (_, index) => `line ${index} ${'x'.repeat(80)}`)
    writeFile('big.txt', `${big.join('\n')}\n`)
    await git(run, ['add', '--', 'big.txt'])
    await git(run, ['commit', '-m', 'chore: seed large file'])
    writeFile('big.txt', `${big.map((line) => `${line} edited`).join('\n')}\n`)
    await git(run, ['add', '--', 'big.txt'])
    const bigRead = await readDiff(repository, 'big.txt')
    expect(bigRead.outputTruncated).toBe(true)
    expect(bigRead.hunkSupport.ok).toBe(false)
    const bigAttempt = await repository.unstageHunkLines({ path: 'big.txt', snapshot: bigRead.snapshot, hunk: { index: 0, contentHash: 'a'.repeat(64) }, lines: [0] })
    expect(bigAttempt.ok).toBe(false)
    expect(bigAttempt.reason).toContain('截断')
    // 整文件取消暂存仍然可用。
    expect((await repository.unstage('big.txt')).ok).toBe(true)
  }, 40_000)

  it('handles Chinese and space paths, CRLF and a missing final newline', async () => {
    const { run, repository } = await setup()
    const cases = [
      { name: '配置 说明.txt', before: 'x\ny\n', after: 'x\nY 中文说明\nzzz\n', line: '+Y 中文说明', expected: 'x\nzzz\n' },
      { name: 'a/inner.txt', before: 'p\nq\n', after: 'p\nQ\n', line: '+Q', expected: 'p\n' },
      { name: 'crlf.txt', before: 'one\r\ntwo\r\nthree\r\n', after: 'one\r\ntwo changed\r\nthree\r\nfour\r\n', line: '+four', expected: 'one\r\ntwo changed\r\nthree\r\n' },
    ]
    for (const item of cases) {
      await seedStaged(run, item.name, item.before, item.after)
      const before = readBytes(item.name)
      const read = await readDiff(repository, item.name)
      expect(read.hunkSupport.ok, item.name).toBe(true)
      const selected = bodyIndexes(read.stdout, 0, (line) => line.replace(/\r$/, '') === item.line)
      expect(selected, item.name).toHaveLength(1)
      const result = await repository.unstageHunkLines({ path: item.name, snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
      expect(result.ok, `${item.name}: ${result.reason}`).toBe(true)
      expect(result.execution.target).toBe(item.name)
      expect(await indexBlobHash(run, item.name), item.name).toBe(gitBlobHash(item.expected))
      expect(Buffer.compare(before, readBytes(item.name)), item.name).toBe(0)
    }

    // 文件末尾没有换行：只撤回新增的最后一行，索引恢复结尾换行。
    writeFile('no-eol.txt', 'alpha\nbeta')
    await git(run, ['add', '--', 'no-eol.txt'])
    await git(run, ['commit', '-m', 'chore: seed no-eol'])
    writeFile('no-eol.txt', 'alpha\nBETA')
    await git(run, ['add', '--', 'no-eol.txt'])
    const noEolRead = await readDiff(repository, 'no-eol.txt')
    const noEolSelected = bodyIndexes(noEolRead.stdout, 0, (line) => line === '+BETA')
    const noEol = await repository.unstageHunkLines({ path: 'no-eol.txt', snapshot: noEolRead.snapshot, hunk: noEolRead.hunkSupport.hunks[0], lines: noEolSelected })
    expect(noEol.ok, noEol.reason).toBe(true)
    expect(await git(run, ['show', ':no-eol.txt'])).toBe('alpha\n')
    expect(await git(run, ['diff', '--cached', '--', 'no-eol.txt'])).toContain('-beta')

    // 无换行的相邻替换：只撤回新增会留下「已暂存的删除」，索引变成带结尾换行的
    // gamma；随后可以再撤回那条删除，恢复没有结尾换行的原文件。
    for (const name of ['no-eol-plus.txt', 'no-eol-both.txt']) {
      writeFile(name, 'gamma\ndelta')
      await git(run, ['add', '--', name])
    }
    await git(run, ['commit', '-m', 'chore: seed no-eol replacement'])
    for (const name of ['no-eol-plus.txt', 'no-eol-both.txt']) {
      writeFile(name, 'gamma\nDELTA')
      await git(run, ['add', '--', name])
    }
    const plusRead = await readDiff(repository, 'no-eol-plus.txt')
    const onlyAddition = bodyIndexes(plusRead.stdout, 0, (line) => line === '+DELTA')
    const onlyAddResult = await repository.unstageHunkLines({ path: 'no-eol-plus.txt', snapshot: plusRead.snapshot, hunk: plusRead.hunkSupport.hunks[0], lines: onlyAddition })
    expect(onlyAddResult.ok, onlyAddResult.reason).toBe(true)
    expect(await git(run, ['show', ':no-eol-plus.txt'])).toBe('gamma\n')
    const restoreRead = await readDiff(repository, 'no-eol-plus.txt')
    const restore = bodyIndexes(restoreRead.stdout, 0, (line) => line === '-delta')
    expect(restore).toHaveLength(1)
    expect((await repository.unstageHunkLines({ path: 'no-eol-plus.txt', snapshot: restoreRead.snapshot, hunk: restoreRead.hunkSupport.hunks[0], lines: restore })).ok).toBe(true)
    expect(await git(run, ['show', ':no-eol-plus.txt'])).toBe('gamma\ndelta')

    // 两侧同选：整个替换一次撤回。
    const bothRead = await readDiff(repository, 'no-eol-both.txt')
    const bothSelected = bodyIndexes(bothRead.stdout, 0, (line) => line === '-delta' || line === '+DELTA')
    expect(bothSelected).toHaveLength(2)
    expect((await repository.unstageHunkLines({ path: 'no-eol-both.txt', snapshot: bothRead.snapshot, hunk: bothRead.hunkSupport.hunks[0], lines: bothSelected })).ok).toBe(true)
    expect(await git(run, ['show', ':no-eol-both.txt'])).toBe('gamma\ndelta')
  }, 40_000)

  it('leaves line staging and whole-hunk unstaging working on the same file', async () => {
    const { run, repository } = await setup()
    const base = lines(40)
    writeFile('app.txt', `${base.join('\n')}\n`)
    await git(run, ['add', '--', 'app.txt'])
    await git(run, ['commit', '-m', 'chore: seed repository'])
    // 先暂存一处改动，再留下另一处未暂存改动。
    const staged = [...base]
    staged[30] = 'line 31 staged'
    writeFile('app.txt', `${staged.join('\n')}\n`)
    await git(run, ['add', '--', 'app.txt'])
    const work = [...staged]
    work[2] = 'line 3 unstaged'
    writeFile('app.txt', `${work.join('\n')}\n`)

    // 普通按行暂存继续可用。
    const unstagedRead = await readDiff(repository, 'app.txt', 'unstaged')
    const stageLine = bodyIndexes(unstagedRead.stdout, 0, (line) => line === '+line 3 unstaged')
    const stagedLine = await repository.stageHunkLines({ path: 'app.txt', snapshot: unstagedRead.snapshot, hunk: unstagedRead.hunkSupport.hunks[0], lines: stageLine })
    expect(stagedLine.ok, stagedLine.reason).toBe(true)
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toContain('+line 3 unstaged')

    // 按行取消暂存同一个文件的第一块。
    const stagedRead = await readDiff(repository, 'app.txt', 'staged')
    expect(stagedRead.hunkSupport.hunks).toHaveLength(2)
    const unstageLine = bodyIndexes(stagedRead.stdout, 0, (line) => line === '+line 3 unstaged')
    const unstagedLine = await repository.unstageHunkLines({ path: 'app.txt', snapshot: stagedRead.snapshot, hunk: stagedRead.hunkSupport.hunks[0], lines: unstageLine })
    expect(unstagedLine.ok, unstagedLine.reason).toBe(true)
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).not.toContain('+line 3 unstaged')
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toContain('+line 31 staged')

    // 按块取消暂存剩下那一块继续可用。
    const refreshed = await readDiff(repository, 'app.txt', 'staged')
    const hunk = await repository.unstageHunk({ path: 'app.txt', snapshot: refreshed.snapshot, hunk: refreshed.hunkSupport.hunks.at(-1) })
    expect(hunk.ok, hunk.reason).toBe(true)
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toBe('')
    expect(await git(run, ['diff', '--', 'app.txt'])).toContain('+line 3 unstaged')
  }, 30_000)

  it('refuses the write when an external reference lock already exists', async () => {
    const { commands, run, repository } = await setup()
    const base = lines(30)
    const staged = [...base]
    staged[10] = 'line 11 staged'
    await seedStaged(run, 'app.txt', `${base.join('\n')}\n`, `${staged.join('\n')}\n`)
    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 11 staged')
    const indexBytes = fs.readFileSync(path.join(cwd, '.git', 'index'))
    const lockPath = path.join(cwd, '.git', 'HEAD.lock')
    fs.writeFileSync(lockPath, 'external-lock')

    const failed = await repository.unstageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toContain('无法锁定 HEAD 引用')
    expect(failed.execution).toMatchObject({ ok: false, failed: true, intent: 'Unstage diff lines' })
    expect(failed.execution.rejected).toBeUndefined()
    // 外部锁原样保留；索引字节与已暂存内容不变；没有成功记录。
    expect(fs.readFileSync(lockPath, 'utf8')).toBe('external-lock')
    expect(Buffer.compare(indexBytes, fs.readFileSync(path.join(cwd, '.git', 'index')))).toBe(0)
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toContain('+line 11 staged')
    expect(fs.existsSync(path.join(cwd, '.git', 'index.lock'))).toBe(false)
    expect(commands.history().filter((record) => record.intent === 'Unstage diff lines' && record.ok)).toHaveLength(0)
    // 引用事务本身进入账本：真实 argv、失败的退出码与 stderr 都在。
    const transaction = commands.history().find((record) => record.intent === 'Hold HEAD for index write')
    expect(transaction).toMatchObject({ source: 'background', ok: false, target: 'app.txt', hunk: read.hunkSupport.hunks[0].range })
    expect(transaction.stdout).not.toContain('prepare: ok')
    fs.rmSync(lockPath)
  }, 30_000)

  it('times out waiting for prepare: ok without touching the index and releases its locks', async () => {
    const commands = new GitCommandService({ spawnImpl: spawnWithSilentStdout(spawn), refTransactionTimeoutMs: 300 })
    const { run, repository } = await setup({ commands })
    const base = lines(30)
    const staged = [...base]
    staged[10] = 'line 11 staged'
    await seedStaged(run, 'app.txt', `${base.join('\n')}\n`, `${staged.join('\n')}\n`)
    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 11 staged')
    const indexBytes = fs.readFileSync(path.join(cwd, '.git', 'index'))

    const failed = await repository.unstageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toContain('等待 HEAD 引用锁超时')
    expect(Buffer.compare(indexBytes, fs.readFileSync(path.join(cwd, '.git', 'index')))).toBe(0)
    expect(await git(run, ['show', ':app.txt'])).toBe(`${staged.join('\n')}\n`)
    expect(referenceLocks(cwd)).toEqual({ head: false, branch: false, index: false })
    expect(commands.history().filter((record) => record.intent === 'Unstage diff lines' && record.ok)).toHaveLength(0)
    const transaction = commands.history().find((record) => record.intent === 'Hold HEAD for index write')
    expect(transaction).toMatchObject({ ok: false, timedOut: true })
    // 超时失败后外部 Git 仍然可以移动 HEAD。
    const head = (await git(run, ['rev-parse', 'HEAD'])).trim()
    expect((await run(['update-ref', 'HEAD', head])).ok).toBe(true)
  }, 40_000)

  it('loses the write after a timeout even when prepare: ok arrives late', async () => {
    // 服务端 150ms 到期；Git 的引用锁等待上限 3s。事务开始 400ms 后测试释放
    // 外部锁，Git 随后会 prepare 成功并打印迟到的 prepare: ok——它只能用于诊断。
    const commands = new LateLockCommands({ refTransactionTimeoutMs: 150, refLockTimeoutMs: 3_000 })
    const { run, repository } = await setup({ commands })
    const base = lines(30)
    const staged = [...base]
    staged[10] = 'line 11 staged'
    await seedStaged(run, 'app.txt', `${base.join('\n')}\n`, `${staged.join('\n')}\n`)
    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 11 staged')
    const indexPath = path.join(cwd, '.git', 'index')
    const indexBytes = fs.readFileSync(indexPath)
    const lockPath = path.join(cwd, '.git', 'HEAD.lock')
    fs.writeFileSync(lockPath, 'external-lock')
    let lockPresentWhenReleased = false
    commands.releaseLock = () => {
      lockPresentWhenReleased = fs.existsSync(lockPath)
      fs.rmSync(lockPath, { force: true })
    }

    const failed = await repository.unstageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toContain('等待 HEAD 引用锁超时')
    // 真实索引逐字节不变，已暂存内容仍在。
    expect(lockPresentWhenReleased).toBe(true)
    expect(Buffer.compare(indexBytes, fs.readFileSync(indexPath))).toBe(0)
    expect(await git(run, ['show', ':app.txt'])).toBe(`${staged.join('\n')}\n`)
    // 账本只有失败结果：没有成功的取消暂存；事务记录失败但保留迟到的回执作诊断。
    expect(commands.history().filter((record) => record.intent === 'Unstage diff lines' && record.ok)).toHaveLength(0)
    const transaction = commands.history().find((record) => record.intent === 'Hold HEAD for index write')
    expect(transaction).toMatchObject({ ok: false, timedOut: true })
    expect(transaction.stdout).toContain('prepare: ok')
    // 测试删除了自己的外部锁；之后外部 Git 仍可移动 HEAD。
    expect(fs.existsSync(lockPath)).toBe(false)
    const head = (await git(run, ['rev-parse', 'HEAD'])).trim()
    expect((await run(['update-ref', 'HEAD', head])).ok).toBe(true)
  }, 30_000)

  it('holds the HEAD reference transaction in a reftable repository', async () => {
    const { commands, run, repository } = await setup({ refFormat: 'reftable' })
    expect(fs.existsSync(path.join(cwd, '.git', 'reftable'))).toBe(true)
    const base = lines(30)
    const staged = [...base]
    staged[10] = 'line 11 staged'
    await seedStaged(run, 'app.txt', `${base.join('\n')}\n`, `${staged.join('\n')}\n`)
    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '-line 11' || line === '+line 11 staged')
    expect(selected).toHaveLength(2)
    const result = await repository.unstageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(result.ok, result.reason).toBe(true)
    expect(await git(run, ['show', ':app.txt'])).toBe(`${base.join('\n')}\n`)
    const transaction = commands.history().find((record) => record.intent === 'Hold HEAD for index write')
    expect(transaction).toMatchObject({ ok: true })
    expect(transaction.stdout).toContain('prepare: ok')
    expect(transaction.stdout).toContain('abort: ok')
  }, 30_000)

  for (const item of [
    { label: 'assume-unchanged', commands: [['--assume-unchanged']], tag: 'h' },
    { label: 'skip-worktree', commands: [['--skip-worktree']], tag: 'S' },
    { label: 'assume-unchanged and skip-worktree together', commands: [['--skip-worktree'], ['--assume-unchanged']], tag: 's' },
  ]) {
    it(`preserves ${item.label} on the selected file across the transaction`, async () => {
      const { run, repository } = await setup()
      await seedStaged(run, 'app.txt', 'one\ntwo\nthree\n', 'one\nTWO\nthree\n')
      for (const flag of item.commands) await git(run, ['update-index', ...flag, '--', 'app.txt'])
      expect((await git(run, ['ls-files', '-v', '--', 'app.txt'])).trim()).toBe(`${item.tag} app.txt`)
      const before = readBytes('app.txt')

      const read = await readDiff(repository)
      expect(read.hunkSupport.ok, read.hunkSupport.reason).toBe(true)
      const both = bodyIndexes(read.stdout, 0, (line) => line === '-two' || line === '+TWO')
      expect(both).toHaveLength(2)
      const result = await repository.unstageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: both })
      expect(result.ok, result.reason).toBe(true)
      // 索引内容回到 HEAD，条目标志原样保留，工作区字节不变。
      expect(await git(run, ['show', ':app.txt'])).toBe('one\ntwo\nthree\n')
      expect((await git(run, ['ls-files', '-v', '--', 'app.txt'])).trim()).toBe(`${item.tag} app.txt`)
      expect(Buffer.compare(before, readBytes('app.txt'))).toBe(0)
      expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toBe('')
    }, 30_000)
  }

  it('queries entry types by literal path so file[1].txt and file1.txt stay distinct', async () => {
    const { commands, run, repository } = await setup()
    writeFile('file1.txt', 'a\nb\n')
    writeFile('file[1].txt', 'one\ntwo\n')
    await git(run, ['add', '--', 'file1.txt', 'file[1].txt'])
    await git(run, ['commit', '-m', 'chore: seed lookalike files'])
    // file[1].txt 是符号链接；file1.txt 是普通文件。
    const targetOne = await hashBlob(commands, cwd, 'target-one')
    await git(run, ['update-index', '--add', '--cacheinfo', '120000', targetOne, 'file[1].txt'])
    await git(run, ['commit', '-m', 'chore: symlink entry'])
    const targetTwo = await hashBlob(commands, cwd, 'target-two')
    await git(run, ['update-index', '--cacheinfo', '120000', targetTwo, 'file[1].txt'])
    writeFile('file1.txt', 'a\nB\n')
    await git(run, ['add', '--', 'file1.txt'])

    const regular = await readDiff(repository, 'file1.txt')
    expect(regular.lineSupport).toEqual({ ok: true, reason: '' })
    expect(regular.hunkSupport.hunks).toHaveLength(1)
    // 无字面路径时 file[1].txt 会 glob 到 file1.txt（甚至两份 Diff）；这里必须是
    // 它自己的符号链接条目，因此没有按行入口。
    const link = await readDiff(repository, 'file[1].txt')
    expect(link.hunkSupport.ok, link.hunkSupport.reason).toBe(true)
    expect(link.hunkSupport.hunks).toHaveLength(1)
    expect(link.lineSupport.ok).toBe(false)
    expect(link.lineSupport.reason).toContain('符号链接')

    // 普通文件按行撤销只动它自己。
    const both = bodyIndexes(regular.stdout, 0, (line) => line === '-b' || line === '+B')
    expect(both).toHaveLength(2)
    const unstaged = await repository.unstageHunkLines({ path: 'file1.txt', snapshot: regular.snapshot, hunk: regular.hunkSupport.hunks[0], lines: both })
    expect(unstaged.ok, unstaged.reason).toBe(true)
    expect(await git(run, ['show', ':file1.txt'])).toBe('a\nb\n')
    expect(await literalIndexOid(run, 'file[1].txt')).toBe(targetTwo)

    // 符号链接仍可整块撤回。
    const whole = await repository.unstageHunk({ path: 'file[1].txt', snapshot: link.snapshot, hunk: link.hunkSupport.hunks[0] })
    expect(whole.ok, whole.reason).toBe(true)
    expect(await literalIndexOid(run, 'file[1].txt')).toBe(targetOne)
  }, 30_000)
})
