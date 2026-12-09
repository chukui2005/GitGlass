const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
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

async function initRepository(directory, commands = new GitCommandService()) {
  const run = (argv) => commands.run({ argv, intent: 'Fixture', source: 'background', cwd: directory })
  for (const argv of [['init', '-b', 'main'], ['config', 'user.name', 'Line Stage Test'], ['config', 'user.email', 'line-stage@test.local'], ['config', 'core.autocrlf', 'false']]) {
    expect((await run(argv)).ok, argv.join(' ')).toBe(true)
  }
  return { commands, run }
}

async function setup(options = {}) {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-line-stage-'))
  const commands = options.commands || new GitCommandService()
  const { run } = await initRepository(cwd, commands)
  // 仓库根目录每次调用都重新读取，测试可以在操作途中切换仓库。
  const target = { root: cwd }
  const repository = new RepositoryService(commands, () => target.root)
  return { commands, run, repository, useRepository: (root) => { target.root = root } }
}

const lines = (count, prefix = 'line') => Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`)
const hunkHeaders = (raw) => raw.split('\n').filter((line) => line.startsWith('@@'))
const rangeOf = (header) => /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(header)?.[0] ?? header
const rangesOf = (headers) => headers.map(rangeOf)
const gitBlobHash = (content) => {
  const buffer = Buffer.from(content, 'utf8')
  return createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex')
}
const indexBlobHash = async (run, name) => (await git(run, ['rev-parse', `:${name}`])).trim()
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

// 用主进程同一份解析结果把「块体内行下标」找出来：测试不猜下标，也不依赖展示文本。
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

// 一个 40 行的种子文件 + 两处相距 28 行的改动 → 两个独立 Diff 块。
async function seedTwoHunks(run) {
  const base = lines(40)
  writeFile('app.txt', `${base.join('\n')}\n`)
  await git(run, ['add', '--', 'app.txt'])
  await git(run, ['commit', '-m', 'chore: seed repository'])
  const edited = [...base]
  edited[2] = 'line 3 first edit'
  edited[30] = 'line 31 second edit'
  writeFile('app.txt', `${edited.join('\n')}\n`)
  return { base, edited }
}

async function readDiff(repository, filePath = 'app.txt', area = 'unstaged') {
  const read = await repository.diff({ path: filePath, area })
  expect(read.ok, read.stderr).toBe(true)
  return read
}

async function setupTwoFiles(commands = new GitCommandService()) {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-line-stage-flags-'))
  const { run } = await initRepository(cwd, commands)
  const repository = new RepositoryService(commands, () => cwd)
  const base = lines(40)
  writeFile('app.txt', `${base.join('\n')}\n`)
  writeFile('other.txt', 'other\n')
  await git(run, ['add', '--', 'app.txt', 'other.txt'])
  await git(run, ['commit', '-m', 'chore: seed flag files'])
  return { commands, run, repository, base }
}

async function setupSparseRepository(commands = new GitCommandService(), { sparseIndex = true, indexSparse = true } = {}) {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-line-stage-sparse-'))
  const { run } = await initRepository(cwd, commands)
  const repository = new RepositoryService(commands, () => cwd)
  writeFile('dir1/a.txt', 'one\n')
  writeFile('dir2/b.txt', 'two\n')
  writeFile('root.txt', 'root\n')
  await git(run, ['add', '--', 'dir1/a.txt', 'dir2/b.txt', 'root.txt'])
  await git(run, ['commit', '-m', 'chore: seed sparse files'])
  const init = sparseIndex
    ? ['sparse-checkout', 'init', '--cone', '--sparse-index']
    : ['sparse-checkout', 'init', '--cone']
  await git(run, init)
  await git(run, ['sparse-checkout', 'set', 'dir1'])
  if (sparseIndex && !indexSparse) await git(run, ['config', '--worktree', 'index.sparse', 'false'])
  return { commands, run, repository }
}

function stagedCalls(commands) {
  return commands.history().filter((record) => record.intent === 'Stage diff lines' && record.source === 'user' && record.ok)
}

// 在临时索引 apply 返回后、真实索引写入前执行一次外部 Git 操作。
// 这是稳定复现「校验后、加锁前索引被改写」的测试钩子。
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

// 在「索引路径解析」返回后切库：按行暂存与按行取消暂存共用同一条事务，
// 这里验证暂存方向同样固定在请求开始时的仓库上。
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

const referenceLocks = (directory) => ({
  head: fs.existsSync(path.join(directory, '.git', 'HEAD.lock')),
  branch: fs.existsSync(path.join(directory, '.git', 'refs', 'heads', 'main.lock')),
  index: fs.existsSync(path.join(directory, '.git', 'index.lock')),
})

async function statusPaths(run) {
  const raw = await git(run, ['status', '--porcelain=v1', '-z'])
  return raw.split('\0').filter(Boolean).map((record) => record.slice(3))
}

// 读取 Git trace2 的 refresh/sum_scan：只统计这次 status 真正重新扫描的文件数。
function traceSumScan(tracePath) {
  const line = fs.readFileSync(tracePath, 'utf8').split('\n').find((entry) => entry.includes('"key":"refresh/sum_scan"'))
  return line ? Number(JSON.parse(line).value) : -1
}

async function tracedStatus(commands, cwd) {
  const tracePath = path.join(os.tmpdir(), `gg-status-trace-${Date.now()}-${Math.random().toString(16).slice(2)}.json`)
  const record = await commands.run({
    argv: ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
    intent: 'Fixture traced status',
    source: 'background',
    cwd,
    env: { GIT_TRACE2_EVENT: tracePath },
  })
  expect(record.ok, record.stderr).toBe(true)
  const scans = traceSumScan(tracePath)
  fs.rmSync(tracePath, { force: true })
  return scans
}

describe('line staging (real Git)', () => {
  it('stages only the selected added line inside a hunk and leaves the rest in the worktree', async () => {
    const { commands, run, repository } = await setup()
    const base = lines(40)
    writeFile('app.txt', `${base.join('\n')}\n`)
    await git(run, ['add', '--', 'app.txt'])
    await git(run, ['commit', '-m', 'chore: seed repository'])
    const edited = [...base]
    edited[2] = 'line 3 edited'
    edited[30] = 'line 31 edited'
    // 在同一块里再加两行新增：只选第二行，第一行必须留在工作区。
    edited.splice(3, 0, 'added A', 'added B')
    writeFile('app.txt', `${edited.join('\n')}\n`)
    const before = readBytes('app.txt')

    const read = await readDiff(repository)
    expect(read.hunkSupport.hunks).toHaveLength(2)
    const [first] = read.hunkSupport.hunks
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+added B')
    expect(selected).toHaveLength(1)

    const staged = await repository.stageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: first, lines: selected })
    expect(staged.ok, staged.reason).toBe(true)
    expect(staged.selectedLines).toBe(1)
    expect(staged.execution).toMatchObject({
      ok: true,
      argv: [],
      exitCode: null,
      intent: 'Stage diff lines',
      source: 'user',
      target: 'app.txt',
      hunk: first.range,
      displayNote: expect.stringContaining('索引事务完成'),
    })
    expect(staged.execution.displayNote).toContain('真实索引已原子替换')
    expect(staged.execution.displayCommand).toBe('')

    // 索引里只出现选中的新增行：未选中的新增、同一块的删除/替换都没有进入索引。
    const expected = [...base]
    expected.splice(3, 0, 'added B')
    expect(await indexBlobHash(run, 'app.txt')).toBe(gitBlobHash(`${expected.join('\n')}\n`))
    const cached = await git(run, ['diff', '--cached', '--', 'app.txt'])
    expect(cached).toContain('+added B')
    expect(cached).not.toContain('added A')
    expect(cached).not.toContain('line 3 edited')
    expect(cached).not.toContain('line 31 edited')
    // 未选中的行仍在未暂存区，第二块也没有被碰。
    const unstaged = await git(run, ['diff', '--', 'app.txt'])
    expect(unstaged).toContain('+line 3 edited')
    expect(unstaged).toContain('+added A')
    expect(unstaged).toContain('+line 31 edited')
    // 工作区文件字节没有被补丁改写。
    expect(Buffer.compare(before, readBytes('app.txt'))).toBe(0)
    // 账本：临时索引上的 apply 是后台校验，用户操作只有一条成功的索引事务记录；没有整文件 add。
    expect(stagedCalls(commands)).toHaveLength(1)
    expect(stagedCalls(commands)[0].operationId).toBe(staged.execution.operationId)
    const tempApplies = commands.history().filter((record) => record.intent === 'Apply line patch to temporary index')
    expect(tempApplies).toHaveLength(1)
    expect(tempApplies[0]).toMatchObject({
      source: 'background',
      ok: true,
      exitCode: 0,
      argv: ['git', 'apply', '--cached', '--whitespace=nowarn', '--no-ignore-whitespace', '-'],
      target: 'app.txt',
      hunk: first.range,
    })
    expect(commands.history().some((record) => record.argv[1] === 'add' && record.intent !== 'Fixture')).toBe(false)
    // 执行后返回的状态已经反映两个区域。
    expect(staged.state.files.filter((file) => file.path === 'app.txt').map((file) => file.area).sort()).toEqual(['staged', 'unstaged'])
  }, 25_000)

  it('rebuilds a safe cache on the temporary index instead of rescanning clean files', async () => {
    const { commands, run, repository } = await setup()
    const cleanCount = 80
    for (let index = 0; index < cleanCount; index += 1) writeFile(`clean-${String(index).padStart(3, '0')}.txt`, `clean ${index}\n`)
    const base = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`)
    writeFile('target.txt', `${base.join('\n')}\n`)
    writeFile('other.txt', 'alpha\n')
    await git(run, ['add', '-A'])
    await git(run, ['commit', '-m', 'chore: seed cache files'])

    const edited = [...base]
    edited[14] = 'line 15 changed'
    writeFile('target.txt', `${edited.join('\n')}\n`)
    // 同样大小、不同内容的无关修改；把 mtime 推后，确保不是同秒 stat 歧义。
    writeFile('other.txt', 'omega\n')
    const future = new Date(Date.now() + 5000)
    fs.utimesSync(path.join(cwd, 'target.txt'), future, future)
    fs.utimesSync(path.join(cwd, 'other.txt'), future, future)
    const targetBefore = readBytes('target.txt')
    const otherBefore = readBytes('other.txt')

    // 暂存前的只读 status 只应检查两个改动文件，而不是全部 82 个。
    const beforeScans = await tracedStatus(commands, cwd)
    expect(beforeScans).toBeGreaterThan(0)
    expect(beforeScans).toBeLessThan(cleanCount)

    const read = await readDiff(repository, 'target.txt')
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 15 changed')
    const staged = await repository.stageHunkLines({ path: 'target.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(staged.ok, staged.reason).toBe(true)

    // 中间不插入任何会写索引的 Git 命令：连续两次只读 status。
    const firstScans = await tracedStatus(commands, cwd)
    const secondScans = await tracedStatus(commands, cwd)
    // 只有 target.txt 与 other.txt 需要重新检查；80 个干净文件不再被扫描。
    for (const scans of [firstScans, secondScans]) {
      expect(scans).toBeGreaterThan(0)
      expect(scans).toBeLessThan(cleanCount)
      expect(scans).toBeLessThanOrEqual(4)
    }

    // 同大小无关修改仍可见、未暂存，工作区字节原样。
    expect(await statusPaths(run)).toContain('other.txt')
    const otherDiff = await git(run, ['diff', '--', 'other.txt'])
    expect(otherDiff).toContain('-alpha')
    expect(otherDiff).toContain('+omega')
    expect(await git(run, ['diff', '--cached', '--', 'other.txt'])).toBe('')
    expect(Buffer.compare(otherBefore, readBytes('other.txt'))).toBe(0)
    // 目标文件的选中行已暂存，剩余改动仍在工作区，字节不变。
    expect(await git(run, ['diff', '--cached', '--', 'target.txt'])).toContain('+line 15 changed')
    expect(await git(run, ['diff', '--', 'target.txt'])).toContain('-line 15')
    expect(Buffer.compare(targetBefore, readBytes('target.txt'))).toBe(0)
  }, 40_000)

  it('stages only the selected deleted line and keeps the other deletion unstaged', async () => {
    const { run, repository } = await setup()
    const base = lines(40)
    writeFile('app.txt', `${base.join('\n')}\n`)
    await git(run, ['add', '--', 'app.txt'])
    await git(run, ['commit', '-m', 'chore: seed repository'])
    // 删除第 4、5 行：一块里两个删除，只选第 4 行。
    const edited = base.filter((_, index) => index !== 3 && index !== 4)
    writeFile('app.txt', `${edited.join('\n')}\n`)
    const before = readBytes('app.txt')

    const read = await readDiff(repository)
    expect(read.hunkSupport.hunks).toHaveLength(1)
    const selected = bodyIndex(read.stdout, 0, '-line 4')
    const staged = await repository.stageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: [selected] })
    expect(staged.ok, staged.reason).toBe(true)

    const expected = base.filter((_, index) => index !== 3)
    expect(await gitBlobHash(`${expected.join('\n')}\n`)).toBe(await indexBlobHash(run, 'app.txt'))
    const cached = await git(run, ['diff', '--cached', '--', 'app.txt'])
    expect(cached).toContain('-line 4')
    expect(cached).not.toContain('-line 5')
    // 第 5 行的删除仍在工作区。
    const unstaged = await git(run, ['diff', '--', 'app.txt'])
    expect(unstaged).toContain('-line 5')
    expect(unstaged).not.toContain('-line 4')
    expect(Buffer.compare(before, readBytes('app.txt'))).toBe(0)
  }, 25_000)

  it('resolves adjacent replacements line by line with real Git semantics', async () => {
    const { run, repository } = await setup()
    for (const name of ['added.txt', 'removed.txt', 'replaced.txt']) writeFile(name, 'one\ntwo\nthree\n')
    await git(run, ['add', '--', 'added.txt', 'removed.txt', 'replaced.txt'])
    await git(run, ['commit', '-m', 'chore: seed replacements'])
    for (const name of ['added.txt', 'removed.txt', 'replaced.txt']) writeFile(name, 'one\nTWO\nthree\n')

    // 只选新增行：索引保留旧行，并把新行插在它后面。
    const addedRead = await readDiff(repository, 'added.txt')
    const plus = bodyIndex(addedRead.stdout, 0, '+TWO')
    expect((await repository.stageHunkLines({ path: 'added.txt', snapshot: addedRead.snapshot, hunk: addedRead.hunkSupport.hunks[0], lines: [plus] })).ok).toBe(true)
    expect(await git(run, ['show', ':added.txt'])).toBe('one\ntwo\nTWO\nthree\n')

    // 只选删除行：索引删掉旧行，新增行留在工作区。
    const removedRead = await readDiff(repository, 'removed.txt')
    const minus = bodyIndex(removedRead.stdout, 0, '-two')
    expect((await repository.stageHunkLines({ path: 'removed.txt', snapshot: removedRead.snapshot, hunk: removedRead.hunkSupport.hunks[0], lines: [minus] })).ok).toBe(true)
    expect(await git(run, ['show', ':removed.txt'])).toBe('one\nthree\n')

    // 两行都选：就是完整的相邻替换。
    const replacedRead = await readDiff(repository, 'replaced.txt')
    const both = bodyIndexes(replacedRead.stdout, 0, (line) => line === '-two' || line === '+TWO')
    expect((await repository.stageHunkLines({ path: 'replaced.txt', snapshot: replacedRead.snapshot, hunk: replacedRead.hunkSupport.hunks[0], lines: both })).ok).toBe(true)
    expect(await git(run, ['show', ':replaced.txt'])).toBe('one\nTWO\nthree\n')

    // 三份工作区文件都没有被索引操作改写。
    for (const name of ['added.txt', 'removed.txt', 'replaced.txt']) expect(readBytes(name).toString()).toBe('one\nTWO\nthree\n')
  }, 25_000)

  it('keeps existing staged content, other files and unselected worktree changes intact', async () => {
    const { run, repository } = await setup()
    const base = lines(40)
    writeFile('app.txt', `${base.join('\n')}\n`)
    writeFile('other.txt', 'other\n')
    await git(run, ['add', '--', 'app.txt', 'other.txt'])
    await git(run, ['commit', '-m', 'chore: seed repository'])

    // 已经暂存两处：app.txt 一块、other.txt 整个文件。
    const staged = [...base]
    staged[2] = 'line 3 already staged'
    staged[34] = 'line 35 already staged'
    writeFile('app.txt', `${staged.join('\n')}\n`)
    writeFile('other.txt', 'other staged\n')
    await git(run, ['add', '--', 'app.txt', 'other.txt'])
    const cachedBefore = await git(run, ['diff', '--cached'])

    // 同一文件再留两块未暂存改动。
    const withUnstaged = [...staged]
    withUnstaged[20] = 'line 21 unstaged first'
    withUnstaged[30] = 'line 31 unstaged second'
    writeFile('app.txt', `${withUnstaged.join('\n')}\n`)
    const before = readBytes('app.txt')

    const read = await readDiff(repository)
    expect(read.hunkSupport.hunks).toHaveLength(2)
    const [first, second] = read.hunkSupport.hunks
    const selected = bodyIndexes(read.stdout, 1, (line) => line === '+line 31 unstaged second')
    const result = await repository.stageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: second, lines: selected })
    expect(result.ok, result.reason).toBe(true)

    // 原有的 app.txt 已暂存块、other.txt 与刚刚选中的行都在；没选中的块不在。
    const cached = await git(run, ['diff', '--cached', '--', 'app.txt'])
    expect(cached).toContain('+line 3 already staged')
    expect(cached).toContain('+line 35 already staged')
    expect(cached).toContain('+line 31 unstaged second')
    expect(cached).not.toContain('+line 21 unstaged first')
    expect(await git(run, ['diff', '--cached', '--', 'other.txt'])).toContain('+other staged')
    // 没选中的删除与第一块仍在未暂存区：只选「+」行意味着索引保留了旧行，
    // 因此同一块里会剩下一个删除行（这正是部分选择的真实语义）。
    const unstagedHeaders = hunkHeaders(await git(run, ['diff', '--', 'app.txt']))
    expect(unstagedHeaders).toHaveLength(2)
    const unstaged = await git(run, ['diff', '--', 'app.txt'])
    expect(unstaged).toContain('+line 21 unstaged first')
    expect(unstaged).toContain('-line 31')
    expect(unstaged).not.toContain('+line 31 unstaged second')
    expect(Buffer.compare(before, readBytes('app.txt'))).toBe(0)
    // 第一块的旧位置没有因为第二块的部分暂存而改变，现有按块入口可以继续使用。
    expect(rangesOf(unstagedHeaders)[0]).toBe(first.range)
    // 原有暂存内容没有被改写：other.txt 的 blob 与操作前一致。
    expect(cachedBefore).toContain('+other staged')
  }, 25_000)

  it('supports the same split across two commits and keeps the last change unstaged', async () => {
    const { run, repository } = await setup()
    const base = lines(24)
    writeFile('app.txt', `${base.join('\n')}\n`)
    await git(run, ['add', '--', 'app.txt'])
    await git(run, ['commit', '-m', 'chore: seed repository'])

    const edited = [...base]
    edited[2] = 'line 3 edited'
    edited[19] = 'line 20 edited'
    edited.splice(3, 0, 'extra')
    writeFile('app.txt', `${edited.join('\n')}\n`)
    const before = readBytes('app.txt')

    const firstRead = await readDiff(repository)
    const extra = bodyIndex(firstRead.stdout, 0, '+extra')
    expect((await repository.stageHunkLines({ path: 'app.txt', snapshot: firstRead.snapshot, hunk: firstRead.hunkSupport.hunks[0], lines: [extra] })).ok).toBe(true)
    expect((await repository.commit('feat: add extra line')).ok).toBe(true)
    // 第一次提交只包含选中的新增行。
    const firstCommit = [...base]
    firstCommit.splice(3, 0, 'extra')
    expect(await git(run, ['show', 'HEAD:app.txt'])).toBe(`${firstCommit.join('\n')}\n`)
    expect(await git(run, ['show', 'HEAD:app.txt'])).not.toContain('line 3 edited')
    expect(await git(run, ['show', 'HEAD:app.txt'])).not.toContain('line 20 edited')

    // 第二次：选中相邻替换的删除与新增，剩下第 20 行改动继续留在工作区。
    const secondRead = await readDiff(repository)
    const replace = bodyIndexes(secondRead.stdout, 0, (line) => line === '-line 3' || line === '+line 3 edited')
    expect(replace).toHaveLength(2)
    expect((await repository.stageHunkLines({ path: 'app.txt', snapshot: secondRead.snapshot, hunk: secondRead.hunkSupport.hunks[0], lines: replace })).ok).toBe(true)
    expect((await repository.commit('feat: replace line three')).ok).toBe(true)

    const secondCommit = [...base]
    secondCommit[2] = 'line 3 edited'
    secondCommit.splice(3, 0, 'extra')
    expect(await git(run, ['show', 'HEAD:app.txt'])).toBe(`${secondCommit.join('\n')}\n`)
    expect(await git(run, ['show', 'HEAD~1:app.txt'])).toBe(`${firstCommit.join('\n')}\n`)
    // 只有第 20 行改动仍未暂存；工作区保留最终内容。
    expect(await git(run, ['diff', '--cached'])).toBe('')
    const unstaged = await git(run, ['diff', '--', 'app.txt'])
    expect(unstaged).toContain('+line 20 edited')
    expect(unstaged).not.toContain('line 3 edited')
    expect(Buffer.compare(before, readBytes('app.txt'))).toBe(0)
    expect((await git(run, ['status', '--porcelain=v1'])).trim()).toBe('M app.txt')
  }, 30_000)

  it('rejects stale snapshots, external staging, a repository switch and an index lock', async () => {
    const { commands, run, repository, useRepository } = await setup()
    await seedTwoHunks(run)
    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 1, (line) => line === '+line 31 second edit')
    const locator = { path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[1], lines: selected }

    // 1) 编辑器改了工作区：快照过期，索引不变，工作区保留编辑器写入的内容。
    writeFile('app.txt', 'completely rewritten\nby an editor\n')
    const stale = await repository.stageHunkLines(locator)
    expect(stale.ok).toBe(false)
    expect(stale.reason).toContain('Diff 已过期')
    expect(stale.record).toMatchObject({ rejected: true, intent: 'Stage diff lines', target: 'app.txt', hunk: read.hunkSupport.hunks[1].range })
    expect(stale.record.displayCommand).toContain('本地校验拒绝，未执行 Git 命令')
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toBe('')
    expect(readBytes('app.txt').toString()).toBe('completely rewritten\nby an editor\n')

    // 2) 另一个 Git 进程先暂存了整个文件：文件已不在未暂存区。
    writeFile('app.txt', `${lines(40).map((line, index) => (index === 30 ? 'line 31 external' : line)).join('\n')}\n`)
    await git(run, ['add', '--', 'app.txt'])
    const cachedExternal = await git(run, ['diff', '--cached', '--', 'app.txt'])
    const external = await repository.stageHunkLines(locator)
    expect(external.ok).toBe(false)
    expect(external.reason).toContain('已不在未暂存区')
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toBe(cachedExternal)

    // 3) 旧仓库的请求不能落到新仓库。
    writeFile('app.txt', `${lines(40).map((line, index) => (index === 4 ? 'line 5 fresh unstaged' : index === 30 ? 'line 31 external' : line)).join('\n')}\n`)
    const fresh = await readDiff(repository)
    expect(fresh.hunkSupport.ok, fresh.hunkSupport.reason).toBe(true)
    secondCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-line-stage-other-'))
    const other = await initRepository(secondCwd)
    writeFile('app.txt', 'other line 1\nother line 2\n', secondCwd)
    await git(other.run, ['add', '--', 'app.txt'])
    await git(other.run, ['commit', '-m', 'chore: other repository'])
    writeFile('app.txt', 'other line 1 changed\nother line 2\n', secondCwd)
    useRepository(secondCwd)
    const switched = await repository.stageHunkLines({ path: 'app.txt', snapshot: fresh.snapshot, hunk: fresh.hunkSupport.hunks[0], lines: [bodyIndex(fresh.stdout, 0, '+line 5 fresh unstaged')] })
    expect(switched.ok).toBe(false)
    expect(switched.reason).toContain('Diff 已过期')
    expect(await git(other.run, ['diff', '--cached', '--', 'app.txt'])).toBe('')
    expect(await git(other.run, ['diff', '--', 'app.txt'])).toContain('+other line 1 changed')

    // 4) 索引锁：真实执行 Git 失败，不能伪造成功。
    useRepository(cwd)
    writeFile('app.txt', `${lines(40).map((line, index) => (index === 2 ? 'line 3 locked retry' : index === 30 ? 'line 31 locked retry' : line)).join('\n')}\n`)
    const beforeLocked = readBytes('app.txt')
    const cachedBeforeLocked = await git(run, ['diff', '--cached', '--', 'app.txt'])
    const lockRead = await readDiff(repository)
    const lockSelected = bodyIndexes(lockRead.stdout, 0, (line) => line === '+line 3 locked retry')
    const lock = path.join(cwd, '.git', 'index.lock')
    fs.writeFileSync(lock, '')
    const locked = await repository.stageHunkLines({ path: 'app.txt', snapshot: lockRead.snapshot, hunk: lockRead.hunkSupport.hunks[0], lines: lockSelected })
    expect(locked.ok).toBe(false)
    // 仍然使用 Git 的 index.lock 互斥：外部锁存在时不能写入真实索引。
    expect(locked.reason).toContain('index.lock')
    expect(locked.execution).toMatchObject({ ok: false, intent: 'Stage diff lines', target: 'app.txt' })
    // 这是执行过索引校验后的失败，不能伪装成「未执行 Git 命令」。
    expect(locked.execution.rejected).toBeFalsy()
    expect(locked.execution.failed).toBe(true)
    expect(locked.execution.displayNote).toContain('真实索引未改动')
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toBe(cachedBeforeLocked)
    expect(Buffer.compare(beforeLocked, readBytes('app.txt'))).toBe(0)
    fs.rmSync(lock)

    // 解锁后重新读取即可继续。
    const retryRead = await readDiff(repository)
    const retry = await repository.stageHunkLines({ path: 'app.txt', snapshot: retryRead.snapshot, hunk: retryRead.hunkSupport.hunks[0], lines: bodyIndexes(retryRead.stdout, 0, (line) => line === '+line 3 locked retry') })
    expect(retry.ok, retry.reason).toBe(true)
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toContain('+line 3 locked retry')
    expect(commands.history().some((record) => record.rejected && record.intent === 'Stage diff lines')).toBe(true)
  }, 40_000)

  it('rejects an index change between the diff read and the index snapshot', async () => {
    // 在「读取块补丁」返回之后、apply 之前，让另一个 Git 命令改写索引：
    // 主进程必须报告真实失败，而不是把部分补丁应用到新索引上。
    class RacingCommands extends GitCommandService {
      constructor() {
        super()
        this.afterPatchRead = null
      }
      async runCapturingOutput(request) {
        const result = await super.runCapturingOutput(request)
        if (request.intent === 'Read hunk patch' && this.afterPatchRead) {
          const hook = this.afterPatchRead
          this.afterPatchRead = null
          await hook()
        }
        return result
      }
    }
    const commands = new RacingCommands()
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-line-stage-race-'))
    const { run } = await initRepository(cwd, commands)
    const repository = new RepositoryService(commands, () => cwd)
    const base = lines(40)
    writeFile('app.txt', `${base.join('\n')}\n`)
    await git(run, ['add', '--', 'app.txt'])
    await git(run, ['commit', '-m', 'chore: seed repository'])
    const edited = [...base]
    edited[2] = 'line 3 race'
    edited[30] = 'line 31 race'
    writeFile('app.txt', `${edited.join('\n')}\n`)
    const before = readBytes('app.txt')
    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 3 race')
    commands.afterPatchRead = async () => {
      await commands.run({ argv: ['add', '--', 'app.txt'], intent: 'Fixture external add', source: 'background', cwd })
    }
    const failed = await repository.stageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(failed.ok).toBe(false)
    // 临时索引快照与 Diff 旧侧不是同一个对象：在 apply 之前就拒绝。
    expect(failed.reason).toContain('索引在操作期间发生了变化')
    expect(failed.execution).toBeNull()
    expect(failed.record).toMatchObject({ rejected: true, intent: 'Stage diff lines', target: 'app.txt' })
    // 外部进程留下的索引内容保持原样；工作区文件字节不变。
    expect(await git(run, ['show', ':app.txt'])).toBe(`${edited.join('\n')}\n`)
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toContain('+line 3 race')
    expect(Buffer.compare(before, readBytes('app.txt'))).toBe(0)
  }, 25_000)

  it('refuses a late external index change with identical context instead of staging at the second block', async () => {
    // 同一文件有两段完全相同的 a..g，工作区只在第一段 d 后加 SELECTED。
    // 临时索引算好后、真实索引写入前，外部 Git 进程把第一段 d 改成 CHANGED：
    // 旧实现会让 git apply 偏移匹配到第二段；现在必须在锁内发现条目变化并拒绝。
    const commands = new HookedAfterTemporaryApply()
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-line-stage-late-race-'))
    const { run } = await initRepository(cwd, commands)
    const repository = new RepositoryService(commands, () => cwd)
    const block = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    const middle = Array.from({ length: 15 }, (_, index) => `middle ${index + 1}`)
    const base = [...block, ...middle, ...block]
    writeFile('app.txt', `${base.join('\n')}\n`)
    await git(run, ['add', '--', 'app.txt'])
    await git(run, ['commit', '-m', 'chore: seed repeated context'])
    const work = [...block.slice(0, 4), 'SELECTED', ...block.slice(4), ...middle, ...block]
    writeFile('app.txt', `${work.join('\n')}\n`)
    const before = readBytes('app.txt')
    const read = await readDiff(repository)
    expect(read.hunkSupport.hunks).toHaveLength(1)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+SELECTED')
    expect(selected).toHaveLength(1)

    let externalIndex = ''
    commands.hook = async () => {
      const external = [...block, ...middle, ...block]
      external[3] = 'CHANGED'
      externalIndex = `${external.join('\n')}\n`
      const blob = await commands.run({ argv: ['hash-object', '-w', '--stdin'], intent: 'Fixture external blob', source: 'background', cwd, input: externalIndex })
      expect(blob.ok, blob.stderr).toBe(true)
      const updated = await commands.run({ argv: ['update-index', '--cacheinfo', '100644', blob.stdout.trim(), 'app.txt'], intent: 'Fixture external index change', source: 'background', cwd })
      expect(updated.ok, updated.stderr).toBe(true)
    }
    const failed = await repository.stageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toContain('索引在操作期间发生了变化')
    // 临时索引已经真实执行过 apply；这是安全失败，不是「未执行 Git 命令」。
    expect(failed.record).toMatchObject({ ok: false, failed: true, intent: 'Stage diff lines', target: 'app.txt' })
    expect(failed.record.rejected).toBeUndefined()
    expect(failed.execution).toMatchObject({ ok: false, failed: true })
    // 外部索引改动保持原样，SELECTED 不得出现在第一段或第二段。
    expect(await git(run, ['show', ':app.txt'])).toBe(externalIndex)
    const cached = await git(run, ['diff', '--cached', '--', 'app.txt'])
    expect(cached).toContain('+CHANGED')
    expect(cached).not.toContain('SELECTED')
    expect(Buffer.compare(before, readBytes('app.txt'))).toBe(0)
    // 账本没有任何成功的按行暂存记录。
    expect(commands.history().filter((record) => record.intent === 'Stage diff lines' && record.ok)).toHaveLength(0)
  }, 30_000)

  it('does not overwrite an external assume-unchanged clear', async () => {
    const commands = new HookedAfterTemporaryApply()
    const { run, repository, base } = await setupTwoFiles(commands)
    await git(run, ['update-index', '--assume-unchanged', '--', 'other.txt'])
    writeFile('other.txt', 'other changed\n')
    const otherBytes = readBytes('other.txt')
    expect(await git(run, ['ls-files', '-v', '--', 'other.txt'])).toMatch(/^h /)
    expect(await statusPaths(run)).not.toContain('other.txt')

    const edited = [...base]
    edited[30] = 'line 31 selected'
    writeFile('app.txt', `${edited.join('\n')}\n`)
    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 31 selected')
    commands.hook = async () => {
      const cleared = await commands.run({ argv: ['update-index', '--no-assume-unchanged', '--', 'other.txt'], intent: 'Fixture clear assume-unchanged', source: 'background', cwd })
      expect(cleared.ok, cleared.stderr).toBe(true)
    }
    const failed = await repository.stageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toContain('索引在操作期间发生了变化')
    // 外部清除标志的结果必须保留：标志已清除，git status 重新显示工作区修改。
    expect(await git(run, ['ls-files', '-v', '--', 'other.txt'])).toMatch(/^H /)
    expect(await statusPaths(run)).toContain('other.txt')
    expect(Buffer.compare(otherBytes, readBytes('other.txt'))).toBe(0)
    // 目标文件没有被这次被拒绝的事务暂存。
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toBe('')
    expect(commands.history().filter((record) => record.intent === 'Stage diff lines' && record.ok)).toHaveLength(0)
  }, 30_000)

  it('does not overwrite an external skip-worktree clear', async () => {
    const commands = new HookedAfterTemporaryApply()
    const { run, repository, base } = await setupTwoFiles(commands)
    await git(run, ['update-index', '--skip-worktree', '--', 'other.txt'])
    writeFile('other.txt', 'other changed\n')
    const otherBytes = readBytes('other.txt')
    expect(await git(run, ['ls-files', '-v', '--', 'other.txt'])).toMatch(/^S /)
    expect(await statusPaths(run)).not.toContain('other.txt')

    const edited = [...base]
    edited[30] = 'line 31 selected'
    writeFile('app.txt', `${edited.join('\n')}\n`)
    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 31 selected')
    commands.hook = async () => {
      const cleared = await commands.run({ argv: ['update-index', '--no-skip-worktree', '--', 'other.txt'], intent: 'Fixture clear skip-worktree', source: 'background', cwd })
      expect(cleared.ok, cleared.stderr).toBe(true)
    }
    const failed = await repository.stageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toContain('索引在操作期间发生了变化')
    expect(await git(run, ['ls-files', '-v', '--', 'other.txt'])).toMatch(/^H /)
    expect(await statusPaths(run)).toContain('other.txt')
    expect(Buffer.compare(otherBytes, readBytes('other.txt'))).toBe(0)
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toBe('')
  }, 30_000)

  it('does not overwrite an external assume-unchanged set', async () => {
    const commands = new HookedAfterTemporaryApply()
    const { run, repository, base } = await setupTwoFiles(commands)
    writeFile('other.txt', 'other changed\n')
    const otherBytes = readBytes('other.txt')
    expect(await statusPaths(run)).toContain('other.txt')

    const edited = [...base]
    edited[30] = 'line 31 selected'
    writeFile('app.txt', `${edited.join('\n')}\n`)
    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 31 selected')
    commands.hook = async () => {
      const flagged = await commands.run({ argv: ['update-index', '--assume-unchanged', '--', 'other.txt'], intent: 'Fixture set assume-unchanged', source: 'background', cwd })
      expect(flagged.ok, flagged.stderr).toBe(true)
    }
    const failed = await repository.stageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toContain('索引在操作期间发生了变化')
    // 外部设置标志的结果同样保留：标志仍在，status 继续隐藏 other.txt。
    expect(await git(run, ['ls-files', '-v', '--', 'other.txt'])).toMatch(/^h /)
    expect(await statusPaths(run)).not.toContain('other.txt')
    expect(Buffer.compare(otherBytes, readBytes('other.txt'))).toBe(0)
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toBe('')
  }, 30_000)

  it('preserves unrelated index flags on a successful transaction', async () => {
    const { commands, run, repository, base } = await setupTwoFiles()
    await git(run, ['update-index', '--assume-unchanged', '--', 'other.txt'])
    writeFile('other.txt', 'other changed\n')
    const otherBytes = readBytes('other.txt')

    const edited = [...base]
    edited[30] = 'line 31 selected'
    writeFile('app.txt', `${edited.join('\n')}\n`)
    const before = readBytes('app.txt')
    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 31 selected')
    const staged = await repository.stageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(staged.ok, staged.reason).toBe(true)
    // 成功路径不碰无关条目的标志：assume-unchanged 仍在，status 继续隐藏 other.txt。
    expect(await git(run, ['ls-files', '-v', '--', 'other.txt'])).toMatch(/^h /)
    expect(await statusPaths(run)).not.toContain('other.txt')
    expect(Buffer.compare(otherBytes, readBytes('other.txt'))).toBe(0)
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toContain('+line 31 selected')
    expect(Buffer.compare(before, readBytes('app.txt'))).toBe(0)
    expect(stagedCalls(commands)).toHaveLength(1)
  }, 30_000)

  it('refuses a split index and leaves it untouched', async () => {
    const { commands, run, repository, base } = await setupTwoFiles()
    await git(run, ['update-index', '--split-index'])
    expect((await git(run, ['rev-parse', '--shared-index-path'])).trim()).not.toBe('')
    const edited = [...base]
    edited[30] = 'line 31 selected'
    writeFile('app.txt', `${edited.join('\n')}\n`)
    const before = readBytes('app.txt')
    const indexPath = path.join(cwd, '.git', 'index')
    const indexBytesBefore = fs.readFileSync(indexPath)
    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 31 selected')
    const failed = await repository.stageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toContain('split index')
    expect(failed.record).toMatchObject({ rejected: true, intent: 'Stage diff lines' })
    expect(commands.history().some((record) => record.intent === 'Apply line patch to temporary index')).toBe(false)
    expect((await git(run, ['rev-parse', '--shared-index-path'])).trim()).not.toBe('')
    // 拒绝后界面触发的状态刷新也不能改写真实索引。
    await repository.state()
    expect(Buffer.compare(indexBytesBefore, fs.readFileSync(indexPath))).toBe(0)
    expect(Buffer.compare(before, readBytes('app.txt'))).toBe(0)
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toBe('')
  }, 30_000)

  it('stages a line change with a cone sparse-checkout that uses a full index', async () => {
    const { commands, run, repository } = await setupSparseRepository(new GitCommandService(), { sparseIndex: false })
    expect(await git(run, ['config', '--bool', '--get', '--default', 'false', 'index.sparse'])).toBe('false\n')
    // 完整索引仍列出未检出目录的条目；之前用内存折叠判断会把它误判为 sparse index。
    expect(await git(run, ['ls-files', '-s', '--', 'dir2/b.txt'])).toContain('dir2/b.txt')
    expect(await git(run, ['ls-files', '-v', '--', 'dir2/b.txt'])).toMatch(/^S /)
    expect(fs.existsSync(path.join(cwd, 'dir2'))).toBe(false)

    writeFile('root.txt', 'root changed\n')
    const rootBefore = readBytes('root.txt')
    const dir2OidBefore = (await git(run, ['rev-parse', ':dir2/b.txt'])).trim()
    const read = await readDiff(repository, 'root.txt')
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+root changed')
    expect(selected).toHaveLength(1)
    const staged = await repository.stageHunkLines({ path: 'root.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(staged.ok, staged.reason).toBe(true)
    // 索引只增加所选变更；未检出目录条目与 skip-worktree 标志保持原样。
    expect(await git(run, ['show', ':root.txt'])).toBe('root\nroot changed\n')
    expect((await git(run, ['rev-parse', ':dir2/b.txt'])).trim()).toBe(dir2OidBefore)
    expect(await git(run, ['ls-files', '-v', '--', 'dir2/b.txt'])).toMatch(/^S /)
    expect(fs.existsSync(path.join(cwd, 'dir2'))).toBe(false)
    expect(Buffer.compare(rootBefore, readBytes('root.txt'))).toBe(0)
    expect(await git(run, ['diff', '--cached', '--', 'root.txt'])).toContain('+root changed')
    expect(stagedCalls(commands)).toHaveLength(1)
  }, 30_000)

  for (const indexSparse of [true, false]) {
    it(`refuses an actual sparse index with index.sparse=${indexSparse}`, async () => {
      const commands = new GitCommandService()
      const { run, repository } = await setupSparseRepository(commands, { sparseIndex: true, indexSparse })
      expect(await git(run, ['config', '--bool', '--get', 'index.sparse'])).toBe(`${indexSparse}\n`)
      const sparseListing = await git(run, ['-c', 'index.sparse=true', 'ls-files', '--sparse', '-s'])
      expect(sparseListing).toContain('040000')
      expect(sparseListing).toContain('dir2/')

      writeFile('root.txt', 'root changed\n')
      const rootBefore = readBytes('root.txt')
      const indexPath = path.join(cwd, '.git', 'index')
      const indexBytesBefore = fs.readFileSync(indexPath)
      const indexOidBefore = (await git(run, ['rev-parse', ':root.txt'])).trim()
      const read = await readDiff(repository, 'root.txt')
      const selected = bodyIndexes(read.stdout, 0, (line) => line === '+root changed')
      expect(selected).toHaveLength(1)

      // 从「调用整个按行暂存请求之前」取样；请求内部的 state() 与拒绝后的界面刷新都只能读。
      const failed = await repository.stageHunkLines({ path: 'root.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
      expect(failed.ok).toBe(false)
      expect(failed.reason).toContain('sparse index')
      expect(failed.record).toMatchObject({ rejected: true, intent: 'Stage diff lines', target: 'root.txt' })
      expect(commands.history().some((record) => record.intent === 'Apply line patch to temporary index')).toBe(false)
      await repository.state()
      expect(Buffer.compare(indexBytesBefore, fs.readFileSync(indexPath))).toBe(0)
      expect((await git(run, ['rev-parse', ':root.txt'])).trim()).toBe(indexOidBefore)
      const sparseAfter = await git(run, ['-c', 'index.sparse=true', 'ls-files', '--sparse', '-s'])
      expect(sparseAfter).toContain('040000')
      expect(sparseAfter).toContain('dir2/')
      expect(await statusPaths(run)).toContain('root.txt')
      expect(Buffer.compare(rootBefore, readBytes('root.txt'))).toBe(0)
      expect(fs.existsSync(path.join(cwd, 'dir2'))).toBe(false)
      expect(commands.history().filter((record) => record.intent === 'Stage diff lines' && record.ok)).toHaveLength(0)
    }, 30_000)
  }

  it('handles Chinese and space paths, a real a/ directory, CRLF, a missing final newline and similar context', async () => {
    const { run, repository } = await setup()
    const cases = [
      { name: '配置 说明.txt', before: 'x\ny\n', after: 'x\nY 中文说明\nzzz\n', line: '+zzz', expected: 'x\ny\nzzz\n' },
      { name: 'a/inner.txt', before: 'p\nq\n', after: 'p\nQ\n', line: '+Q', expected: 'p\nq\nQ\n' },
      { name: 'crlf.txt', before: 'one\r\ntwo\r\nthree\r\n', after: 'one\r\ntwo changed\r\nthree\r\nfour\r\n', line: '+four', expected: 'one\r\ntwo\r\nthree\r\nfour\r\n' },
    ]
    for (const item of cases) {
      writeFile(item.name, item.before)
      await git(run, ['add', '--', item.name])
      await git(run, ['commit', '-m', `chore: seed ${item.name}`])
      writeFile(item.name, item.after)
      const before = readBytes(item.name)
      const read = await readDiff(repository, item.name)
      expect(read.hunkSupport.ok, item.name).toBe(true)
      const selected = bodyIndexes(read.stdout, 0, (line) => line.replace(/\r$/, '') === item.line)
      expect(selected, item.name).toHaveLength(1)
      const staged = await repository.stageHunkLines({ path: item.name, snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
      expect(staged.ok, `${item.name}: ${staged.reason}`).toBe(true)
      expect(staged.execution.target).toBe(item.name)
      expect(await indexBlobHash(run, item.name), item.name).toBe(gitBlobHash(item.expected))
      // 真实命中的路径与工作区字节都正确（中文、空格和 a/ 目录没有被误解析）。
      expect(Buffer.compare(before, readBytes(item.name)), item.name).toBe(0)
    }

    // 文件末尾没有换行：只选删除最后一行，索引保留前面的换行。
    writeFile('no-eol.txt', 'alpha\nbeta')
    await git(run, ['add', '--', 'no-eol.txt'])
    await git(run, ['commit', '-m', 'chore: seed no-eol'])
    writeFile('no-eol.txt', 'alpha\nBETA')
    const beforeNoEol = readBytes('no-eol.txt')
    const noEolRead = await readDiff(repository, 'no-eol.txt')
    const noEolDelete = bodyIndexes(noEolRead.stdout, 0, (line) => line === '-beta')
    const noEolStaged = await repository.stageHunkLines({ path: 'no-eol.txt', snapshot: noEolRead.snapshot, hunk: noEolRead.hunkSupport.hunks[0], lines: noEolDelete })
    expect(noEolStaged.ok, noEolStaged.reason).toBe(true)
    expect(await git(run, ['show', ':no-eol.txt'])).toBe('alpha\n')
    expect(await git(run, ['diff', '--cached', '--', 'no-eol.txt'])).toContain('-beta')
    expect(Buffer.compare(beforeNoEol, readBytes('no-eol.txt'))).toBe(0)

    // 无换行的相邻替换：两行一起选中可以成立；只选新增行必须拒绝。
    writeFile('no-eol-replace.txt', 'gamma\ndelta')
    await git(run, ['add', '--', 'no-eol-replace.txt'])
    await git(run, ['commit', '-m', 'chore: seed no-eol replacement'])
    writeFile('no-eol-replace.txt', 'gamma\nDELTA')
    const replaceRead = await readDiff(repository, 'no-eol-replace.txt')
    const onlyAddition = bodyIndexes(replaceRead.stdout, 0, (line) => line === '+DELTA')
    const refused = await repository.stageHunkLines({ path: 'no-eol-replace.txt', snapshot: replaceRead.snapshot, hunk: replaceRead.hunkSupport.hunks[0], lines: onlyAddition })
    expect(refused.ok).toBe(false)
    expect(refused.reason).toContain('换行')
    expect(await git(run, ['diff', '--cached', '--', 'no-eol-replace.txt'])).toBe('')
    const both = bodyIndexes(replaceRead.stdout, 0, (line) => line === '-delta' || line === '+DELTA')
    const replaced = await repository.stageHunkLines({ path: 'no-eol-replace.txt', snapshot: replaceRead.snapshot, hunk: replaceRead.hunkSupport.hunks[0], lines: both })
    expect(replaced.ok, replaced.reason).toBe(true)
    expect(await git(run, ['show', ':no-eol-replace.txt'])).toBe('gamma\nDELTA')

    // 上下文完全相同的两处改动：只暂存第二块，不能因为上下文相同而落到第一块。
    const repeated = Array.from({ length: 80 }, () => 'value')
    writeFile('similar.txt', `${repeated.join('\n')}\n`)
    await git(run, ['add', '--', 'similar.txt'])
    await git(run, ['commit', '-m', 'chore: seed similar context'])
    const similar = [...repeated]
    similar[9] = 'VALUE'
    similar[69] = 'VALUE'
    writeFile('similar.txt', `${similar.join('\n')}\n`)
    const similarRead = await readDiff(repository, 'similar.txt')
    expect(similarRead.hunkSupport.hunks).toHaveLength(2)
    const secondHunk = similarRead.hunkSupport.hunks[1]
    const secondAddition = bodyIndexes(similarRead.stdout, 1, (line) => line === '+VALUE')
    const similarStaged = await repository.stageHunkLines({ path: 'similar.txt', snapshot: similarRead.snapshot, hunk: secondHunk, lines: secondAddition })
    expect(similarStaged.ok, similarStaged.reason).toBe(true)
    const indexLines = (await git(run, ['show', ':similar.txt'])).split('\n')
    // 索引 = 原文件 + 在第 70 行后插入 VALUE；第 10 行仍是 value。
    expect(indexLines[9]).toBe('value')
    expect(indexLines[69]).toBe('value')
    expect(indexLines[70]).toBe('VALUE')
    expect(indexLines[79]).toBe('value')
    expect(await git(run, ['diff', '--cached', '--', 'similar.txt'])).toContain('+VALUE')
    expect(await git(run, ['diff', '--', 'similar.txt'])).toContain('+VALUE')
  }, 40_000)

  it('rejects unsupported files and invalid selections without touching the index', async () => {
    const { commands, run, repository } = await setup()
    writeFile('binary.dat', Buffer.from([0, 1, 2, 3]))
    writeFile('gone.txt', 'gone\n')
    writeFile('mode.txt', 'mode\n')
    writeFile('tracked.txt', 'tracked\n')
    writeFile('context.txt', 'one\ntwo\nthree\n')
    await git(run, ['add', '--', 'binary.dat', 'gone.txt', 'mode.txt', 'tracked.txt', 'context.txt'])
    await git(run, ['commit', '-m', 'chore: seed files'])

    // 二进制：Diff 没有可应用的行。
    writeFile('binary.dat', Buffer.from([0, 9, 2, 3]))
    const binaryRead = await readDiff(repository, 'binary.dat')
    expect(binaryRead.hunkSupport.ok).toBe(false)
    const binaryAttempt = await repository.stageHunkLines({ path: 'binary.dat', snapshot: binaryRead.snapshot, hunk: { index: 0, contentHash: 'a'.repeat(64) }, lines: [0] })
    expect(binaryAttempt.ok).toBe(false)
    expect(binaryAttempt.reason).toContain('二进制')
    expect((await repository.stage('binary.dat')).ok).toBe(true)

    // 未跟踪的新文件与删除的文件：状态不是「修改」，保留整文件流程。
    writeFile('brand-new.txt', 'new\n')
    const addedRead = await readDiff(repository, 'brand-new.txt')
    const addedAttempt = await repository.stageHunkLines({ path: 'brand-new.txt', snapshot: addedRead.snapshot, hunk: { index: 0, contentHash: 'a'.repeat(64) }, lines: [0] })
    expect(addedAttempt.reason).toContain('新增、删除或重命名')
    expect((await repository.stage('brand-new.txt')).ok).toBe(true)

    fs.rmSync(path.join(cwd, 'gone.txt'))
    const deletedRead = await readDiff(repository, 'gone.txt')
    const deletedAttempt = await repository.stageHunkLines({ path: 'gone.txt', snapshot: deletedRead.snapshot, hunk: { index: 0, contentHash: 'a'.repeat(64) }, lines: [0] })
    expect(deletedAttempt.reason).toContain('新增、删除或重命名')
    expect((await repository.stage('gone.txt')).ok).toBe(true)

    // 重命名（已暂存）：没有按行入口，整文件流程仍可用。
    await git(run, ['mv', 'tracked.txt', 'renamed.txt'])
    const renamedRead = await readDiff(repository, 'renamed.txt', 'staged')
    expect(renamedRead.hunkSupport.ok).toBe(false)
    const renamedAttempt = await repository.stageHunkLines({ path: 'renamed.txt', snapshot: renamedRead.snapshot, hunk: { index: 0, contentHash: 'a'.repeat(64) }, lines: [0] })
    expect(renamedAttempt.ok).toBe(false)

    // 权限变化与文本块混在一起：拒绝，权限和内容都不动。
    writeFile('tool.sh', 'echo one\necho two\n')
    await git(run, ['add', '--', 'tool.sh'])
    await git(run, ['commit', '-m', 'chore: seed script'])
    writeFile('tool.sh', 'echo one\necho TWO\n')
    await git(run, ['add', '--', 'tool.sh'])
    await git(run, ['update-index', '--chmod=+x', '--', 'tool.sh'])
    const modeRead = await readDiff(repository, 'tool.sh', 'staged')
    expect(modeRead.hunkSupport.ok).toBe(false)
    expect(modeRead.hunkSupport.reason).toContain('权限变化')
    expect(await git(run, ['ls-files', '-s', '--', 'tool.sh'])).toMatch(/^100755 /)

    // 有效 Diff 上的非法行选择：上下文行、重复、空、超限都必须在执行前拒绝。
    writeFile('context.txt', 'one\nTWO\nthree\nfour\n')
    const contextRead = await readDiff(repository, 'context.txt')
    expect(contextRead.hunkSupport.ok).toBe(true)
    const contextIndex = bodyIndexes(contextRead.stdout, 0, (line) => line === ' three')[0]
    const beforeIndex = await indexBlobHash(run, 'context.txt')
    const attempts = [
      { lines: [], reason: '请先选择' },
      { lines: [contextIndex], reason: '只能选择新增行或删除行' },
      { lines: [1, 1], reason: '已变化' },
      { lines: Array.from({ length: 2001 }, (_, index) => index), reason: '最多按行暂存' },
    ]
    for (const attempt of attempts) {
      const result = await repository.stageHunkLines({ path: 'context.txt', snapshot: contextRead.snapshot, hunk: contextRead.hunkSupport.hunks[0], lines: attempt.lines })
      expect(result.ok, JSON.stringify(attempt.lines)).toBe(false)
      expect(result.reason).toContain(attempt.reason)
      expect(result.record).toMatchObject({ rejected: true, intent: 'Stage diff lines', target: 'context.txt' })
      expect(result.execution).toBeNull()
    }
    expect(await indexBlobHash(run, 'context.txt')).toBe(beforeIndex)
    expect(commands.history().filter((record) => record.intent === 'Stage diff lines' && record.ok)).toHaveLength(0)
  }, 30_000)

  it('keeps internal blob reads out of the ledger and IPC while verifying selected lines', async () => {
    const { commands, run, repository } = await setup()
    const sample = 'INTERNAL-BLOB-SAMPLE-8c1f'
    const base = lines(40)
    // 敏感样例位于未修改的行（第 5 行），不在选中的块或补丁上下文里。
    base[4] = `${sample} internal line`
    writeFile('app.txt', `${base.join('\n')}\n`)
    await git(run, ['add', '--', 'app.txt'])
    await git(run, ['commit', '-m', 'chore: seed internal sample'])
    const edited = [...base]
    edited[30] = 'line 31 selected'
    writeFile('app.txt', `${edited.join('\n')}\n`)
    const before = readBytes('app.txt')
    const read = await readDiff(repository)
    // 展示层读取本来就不包含整份 blob；敏感行在 hunk 之外。
    expect(read.stdout).not.toContain(sample)

    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 31 selected')
    const staged = await repository.stageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(staged.ok, staged.reason).toBe(true)
    // 索引内容仍完整保留敏感行；证明校验读到了 blob，但没有把它留在记录里。
    expect(await git(run, ['show', ':app.txt'])).toContain(sample)
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toContain('+line 31 selected')

    const blobRecords = commands.history().filter((record) => record.intent === 'Read index blob')
    expect(blobRecords.length).toBeGreaterThan(0)
    for (const record of blobRecords) {
      // 只保留退出状态与截断信息；原始 blob 内容既不进账本也不随 IPC 返回。
      expect(record.stdout).toBe('')
      expect(record.outputRetained).toBe(false)
      expect(record.ok).toBe(true)
      expect(record.outputTruncated).toBe(false)
    }
    // 只检查产品命令记录；测试自身的 git show 夹具会读取完整 blob，不属于 IPC/账本边界。
    const productRecords = commands.history().filter((record) => record.intent !== 'Fixture')
    expect(JSON.stringify(productRecords)).not.toContain(sample)
    expect(JSON.stringify(staged)).not.toContain(sample)
    expect(readBytes('app.txt').toString()).toContain(sample)
    expect(Buffer.compare(before, readBytes('app.txt'))).toBe(0)
  }, 30_000)

  it('rejects unmerged and truncated diffs while the whole-file flow keeps working', async () => {
    const { run, repository } = await setup()
    writeFile('conf.txt', 'one\ntwo\nthree\n')
    await git(run, ['add', '--', 'conf.txt'])
    await git(run, ['commit', '-m', 'chore: seed conflict base'])
    await git(run, ['checkout', '-b', 'side'])
    writeFile('conf.txt', 'one\nSIDE\nthree\n')
    await git(run, ['commit', '-am', 'side change'])
    await git(run, ['checkout', 'main'])
    writeFile('conf.txt', 'one\nMAIN\nthree\n')
    await git(run, ['commit', '-am', 'main change'])
    expect((await run(['merge', 'side'])).ok).toBe(false)
    const unmergedRead = await readDiff(repository, 'conf.txt')
    expect(unmergedRead.hunkSupport.ok).toBe(false)
    expect(unmergedRead.hunkSupport.reason).toContain('未合并')
    const unmergedAttempt = await repository.stageHunkLines({ path: 'conf.txt', snapshot: unmergedRead.snapshot, hunk: { index: 0, contentHash: 'a'.repeat(64) }, lines: [0] })
    expect(unmergedAttempt.ok).toBe(false)
    expect(unmergedAttempt.reason).toContain('未合并')
    expect((await repository.state()).operation).toBe('merge')
    // 结束冲突状态后继续验证截断；按块操作没有碰索引或冲突标记。
    await git(run, ['merge', '--abort'])
    expect((await repository.state()).operation).toBe(null)

    // 截断：大文件输出超过读取预算，不猜最后一块的边界。
    const base = Array.from({ length: 8000 }, (_, index) => `line ${index} ${'x'.repeat(80)}`)
    writeFile('big.txt', `${base.join('\n')}\n`)
    await git(run, ['add', '--', 'big.txt'])
    await git(run, ['commit', '-m', 'chore: seed large file'])
    writeFile('big.txt', `${base.map((line) => `${line} edited`).join('\n')}\n`)
    const bigRead = await readDiff(repository, 'big.txt')
    expect(bigRead.outputTruncated).toBe(true)
    expect(bigRead.hunkSupport.ok).toBe(false)
    expect(bigRead.hunkSupport.reason).toContain('截断')
    const bigAttempt = await repository.stageHunkLines({ path: 'big.txt', snapshot: bigRead.snapshot, hunk: { index: 0, contentHash: 'a'.repeat(64) }, lines: [0] })
    expect(bigAttempt.ok).toBe(false)
    expect(bigAttempt.reason).toContain('截断')
    expect((await repository.stage('big.txt')).ok).toBe(true)
  }, 30_000)

  it('stages the unredacted bytes of a selected credential-looking line and keeps them out of the ledger', async () => {
    const { commands, run, repository } = await setup()
    const secretLine = 'endpoint = https://api.example.test/v1/items?access_token=SECRET-TOKEN-42'
    writeFile('api.txt', 'base\n')
    await git(run, ['add', '--', 'api.txt'])
    await git(run, ['commit', '-m', 'chore: seed api client'])
    writeFile('api.txt', `base\n${secretLine}\nnormal\n`)
    const before = readBytes('api.txt')

    const read = await readDiff(repository, 'api.txt')
    expect(read.stdout).not.toContain('SECRET-TOKEN-42')
    expect(read.stdout).toContain('<redacted>')
    const normal = bodyIndexes(read.stdout, 0, (line) => line === '+normal')
    const first = await repository.stageHunkLines({ path: 'api.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: normal })
    expect(first.ok, first.reason).toBe(true)
    expect(await indexBlobHash(run, 'api.txt')).toBe(gitBlobHash('base\nnormal\n'))

    // 再选看起来像凭据的那一行：补丁必须带原始字节进索引，但账本与 IPC 响应只保留脱敏文本。
    const secondRead = await readDiff(repository, 'api.txt')
    const secret = bodyIndexes(secondRead.stdout, 0, (line) => line.startsWith('+endpoint'))
    const second = await repository.stageHunkLines({ path: 'api.txt', snapshot: secondRead.snapshot, hunk: secondRead.hunkSupport.hunks[0], lines: secret })
    expect(second.ok, second.reason).toBe(true)
    expect(await indexBlobHash(run, 'api.txt')).toBe(gitBlobHash(`base\n${secretLine}\nnormal\n`))
    expect(await indexBlobHash(run, 'api.txt')).not.toBe(gitBlobHash('base\nnormal\nendpoint = https://api.example.test/v1/items?access_token=<redacted>\n'))
    expect(JSON.stringify(commands.history())).not.toContain('SECRET-TOKEN-42')
    expect(JSON.stringify(second)).not.toContain('SECRET-TOKEN-42')
    expect(await git(run, ['diff', '--cached', '--', 'api.txt'])).toContain('access_token=<redacted>')
    expect(Buffer.compare(before, readBytes('api.txt'))).toBe(0)
  }, 25_000)

  it('leaves the existing hunk staging flow working on the same file after a line stage', async () => {
    const { run, repository } = await setup()
    await seedTwoHunks(run)
    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 3 first edit')
    expect((await repository.stageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })).ok).toBe(true)

    // 行操作后重新读取：剩下的第二块仍可按块暂存。
    const refreshed = await readDiff(repository)
    expect(refreshed.hunkSupport.hunks).toHaveLength(2)
    const second = refreshed.hunkSupport.hunks[1]
    expect((await repository.stageHunk({ path: 'app.txt', snapshot: refreshed.snapshot, hunk: second })).ok).toBe(true)
    const cached = await git(run, ['diff', '--cached', '--', 'app.txt'])
    expect(cached).toContain('+line 3 first edit')
    expect(cached).toContain('+line 31 second edit')
  }, 25_000)

  it('rejects a repository switch after the index path is resolved and leaves both clones untouched', async () => {
    const commands = new HookedAfterIndexPathRead()
    const { run, repository, useRepository } = await setup({ commands })
    const base = lines(30)
    writeFile('app.txt', `${base.join('\n')}\n`)
    await git(run, ['add', '--', 'app.txt'])
    await git(run, ['commit', '-m', 'chore: seed clone source'])
    const edited = [...base]
    edited[10] = 'line 11 unstaged'
    writeFile('app.txt', `${edited.join('\n')}\n`)

    // B 是 A 的克隆，工作区改动完全相同；两边索引都等于 HEAD。
    secondCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-line-stage-clone-'))
    await git(run, ['clone', '-q', cwd, secondCwd])
    const other = await initRepository(secondCwd)
    writeFile('app.txt', `${edited.join('\n')}\n`, secondCwd)

    const read = await readDiff(repository)
    const selected = bodyIndexes(read.stdout, 0, (line) => line === '+line 11 unstaged')
    const aIndex = fs.readFileSync(path.join(cwd, '.git', 'index'))
    const bIndex = fs.readFileSync(path.join(secondCwd, '.git', 'index'))
    const aWorktree = readBytes('app.txt')
    const bWorktree = readBytes('app.txt', secondCwd)

    commands.hook = async () => { useRepository(secondCwd) }
    const failed = await repository.stageHunkLines({ path: 'app.txt', snapshot: read.snapshot, hunk: read.hunkSupport.hunks[0], lines: selected })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toContain('仓库在操作期间发生了切换')
    expect(failed.record.cwd).toBe(cwd)
    // 两个克隆的索引、工作区与锁状态都不变：A 的补丁没有写进 B。
    expect(Buffer.compare(aIndex, fs.readFileSync(path.join(cwd, '.git', 'index')))).toBe(0)
    expect(Buffer.compare(bIndex, fs.readFileSync(path.join(secondCwd, '.git', 'index')))).toBe(0)
    expect(Buffer.compare(aWorktree, readBytes('app.txt'))).toBe(0)
    expect(Buffer.compare(bWorktree, readBytes('app.txt', secondCwd))).toBe(0)
    expect(await git(run, ['diff', '--cached', '--', 'app.txt'])).toBe('')
    expect(await git(other.run, ['diff', '--cached', '--', 'app.txt'])).toBe('')
    expect(referenceLocks(cwd)).toEqual({ head: false, branch: false, index: false })
    expect(referenceLocks(secondCwd)).toEqual({ head: false, branch: false, index: false })
  }, 30_000)
})
