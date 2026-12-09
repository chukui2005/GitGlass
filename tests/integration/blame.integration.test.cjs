const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')

const OLD_PATH = '配置 note.txt'
const NEW_PATH = 'docs/配置 renamed.txt'

let cwd
let commands
let repository

afterEach(() => {
  if (cwd) fs.rmSync(cwd, { recursive: true, force: true })
  cwd = null
  commands = null
  repository = null
})

async function run(argv, env = null) {
  const record = await commands.run({ argv, intent: 'Fixture', source: 'background', cwd, env })
  expect(record.ok).toBe(true)
  return record
}

async function commit(message, author, isoTime) {
  const env = { GIT_AUTHOR_DATE: isoTime, GIT_COMMITTER_DATE: isoTime }
  await run(['add', '-A'])
  await run(['commit', '--author', author, '-m', message], env)
  return (await run(['rev-parse', 'HEAD'])).stdout.trim()
}

async function write(relativePath, content) {
  const target = path.join(cwd, relativePath)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, 'utf8')
}

async function setup() {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-blame-'))
  commands = new GitCommandService()
  repository = new RepositoryService(commands, () => cwd)
  await run(['init', '-b', 'main'])
  await run(['config', 'core.autocrlf', 'false'])
  await run(['config', 'core.quotePath', 'true'])
  await run(['config', 'user.name', 'Fixture Committer'])
  await run(['config', 'user.email', 'fixture@example.test'])

  await write(OLD_PATH, 'alpha\nbeta\ngamma\n')
  const first = await commit('feat: add 配置 note', 'Older Author <older@example.test>', '2020-01-01T10:00:00+08:00')
  await write(OLD_PATH, 'alpha\nbeta changed\ngamma\n')
  const second = await commit('fix: change middle line', 'Middle Author <middle@example.test>', '2020-02-02T11:30:00+08:00')
  await write(OLD_PATH, 'alpha\nbeta changed\ngamma\ndelta\n')
  const third = await commit('feat: append fourth line', 'Newer Author <newer@example.test>', '2020-03-03T12:45:00+08:00')
  fs.mkdirSync(path.join(cwd, 'docs'), { recursive: true })
  await run(['mv', OLD_PATH, NEW_PATH])
  const renamed = await commit('refactor: rename 配置 note', 'Rename Author <rename@example.test>', '2020-04-04T13:00:00+08:00')
  return { first, second, third, renamed }
}

function ledgerWithoutFixture() {
  return commands.history().filter((record) => record.intent !== 'Fixture')
}

describe('real Git blame integration', () => {
  it('reads the selected historical file version, not the worktree', async () => {
    const commits = await setup()
    // Leave deliberate uncommitted content behind. Blame must ignore it.
    await write(NEW_PATH, 'WORKTREE ONLY\nsecond worktree line\n')
    const worktreeBefore = fs.readFileSync(path.join(cwd, NEW_PATH), 'utf8')
    const headBefore = (await run(['rev-parse', 'HEAD'])).stdout.trim()
    const indexBefore = (await run(['ls-files', '-s', '-z'])).stdout
    const diffBefore = (await run(['diff', '--'])).stdout

    const result = await repository.fileBlame(commits.third, OLD_PATH)
    expect(result.ok).toBe(true)
    expect(result.hash).toBe(commits.third)
    expect(result.path).toBe(OLD_PATH)
    expect(result.lineCount).toBe(4)
    expect(result.binary).toBe(false)
    expect(result.truncated).toBe(false)
    expect(result.lines.map((line) => line.line)).toEqual([1, 2, 3, 4])
    expect(result.lines.map((line) => line.content)).toEqual(['alpha', 'beta changed', 'gamma', 'delta'])
    // Line 1 and 3 were introduced by the first commit, line 2 by the second,
    // line 4 by the third. Authors and times must come from those commits.
    expect(result.lines.map((line) => line.hash)).toEqual([
      commits.first,
      commits.second,
      commits.first,
      commits.third,
    ])
    expect(result.lines.map((line) => line.author)).toEqual([
      'Older Author',
      'Middle Author',
      'Older Author',
      'Newer Author',
    ])
    expect(result.lines[0].authoredAt).toContain('2020-01-01T10:00:00+08:00')
    expect(result.lines[1].authoredAt).toContain('2020-02-02T11:30:00+08:00')
    expect(result.lines[0].summary).toBe('feat: add 配置 note')

    // Reading never touches HEAD, the index or the worktree.
    expect((await run(['rev-parse', 'HEAD'])).stdout.trim()).toBe(headBefore)
    expect((await run(['ls-files', '-s', '-z'])).stdout).toBe(indexBefore)
    expect((await run(['diff', '--'])).stdout).toBe(diffBefore)
    expect(fs.readFileSync(path.join(cwd, NEW_PATH), 'utf8')).toBe(worktreeBefore)
    // The ledger keeps audit metadata but neither the full file nor the rows.
    const blameRecords = ledgerWithoutFixture().filter((record) => record.intent === 'Read file blame')
    expect(blameRecords).toHaveLength(1)
    expect(blameRecords[0]).toMatchObject({ source: 'background', outputRetained: false, stdout: '' })
    expect(blameRecords[0].argv).toEqual([
      'git',
      'blame',
      '--root',
      '--porcelain',
      commits.third,
      '--',
      OLD_PATH,
    ])
    for (const record of ledgerWithoutFixture()) {
      expect(record.stdout || '').not.toContain('beta changed')
    }
  }, 30_000)

  it('follows the path at each commit across a rename', async () => {
    const commits = await setup()
    const oldVersion = await repository.fileBlame(commits.second, OLD_PATH)
    expect(oldVersion.ok).toBe(true)
    expect(oldVersion.lines.map((line) => line.content)).toEqual(['alpha', 'beta changed', 'gamma'])

    const renamedVersion = await repository.fileBlame(commits.renamed, NEW_PATH)
    expect(renamedVersion.ok).toBe(true)
    expect(renamedVersion.path).toBe(NEW_PATH)
    expect(renamedVersion.lines.map((line) => line.content)).toEqual(['alpha', 'beta changed', 'gamma', 'delta'])
    // Blame follows the rename back to the old path; lines keep their original
    // commits even though the file now lives under docs/.
    expect(renamedVersion.lines.map((line) => line.hash)).toEqual([
      commits.first,
      commits.second,
      commits.first,
      commits.third,
    ])

    // The old path does not exist after the rename, and the new path does not
    // exist before it. Both failures name the path, not a generic Git error.
    const oldPathAfterRename = await repository.fileBlame(commits.renamed, OLD_PATH)
    expect(oldPathAfterRename.ok).toBe(false)
    expect(oldPathAfterRename.reason).toContain('不存在')
    const newPathBeforeRename = await repository.fileBlame(commits.second, NEW_PATH)
    expect(newPathBeforeRename.ok).toBe(false)
    expect(newPathBeforeRename.reason).toContain('不存在')
  }, 30_000)

  it('rejects invalid commits and paths without reading content', async () => {
    const commits = await setup()
    await expect(repository.fileBlame('not-a-sha', OLD_PATH)).resolves.toMatchObject({
      ok: false,
      reason: '提交 SHA 无效。',
    })
    await expect(repository.fileBlame('0'.repeat(40), OLD_PATH)).resolves.toMatchObject({
      ok: false,
      reason: '提交不存在或不是有效提交。',
    })
    await expect(repository.fileBlame(commits.third, '../outside.txt')).resolves.toMatchObject({
      ok: false,
      reason: '文件路径必须是当前仓库中的相对路径。',
    })
    await expect(repository.fileBlame(commits.third, 'missing.txt')).resolves.toMatchObject({
      ok: false,
      reason: '该提交中不存在此文件路径。',
    })
    await expect(repository.fileBlame(commits.third, '')).resolves.toMatchObject({
      ok: false,
      reason: '文件路径必须是当前仓库中的相对路径。',
    })
  }, 30_000)

  it('reports binary, empty and over-limit files before running blame', async () => {
    await setup()
    await write('logo.bin', Buffer.from([0, 1, 2, 3, 4, 5]))
    const binaryCommit = await commit('test: binary', 'Binary Author <binary@example.test>', '2020-05-05T14:00:00+08:00')
    const binary = await repository.fileBlame(binaryCommit, 'logo.bin')
    expect(binary).toMatchObject({ ok: false, binary: true })
    expect(binary.reason).toContain('二进制')

    await write('empty.txt', '')
    const emptyCommit = await commit('test: empty', 'Empty Author <empty@example.test>', '2020-06-06T15:00:00+08:00')
    const empty = await repository.fileBlame(emptyCommit, 'empty.txt')
    expect(empty).toMatchObject({ ok: true, lineCount: 0, lines: [], binary: false })

    await write('many-lines.txt', `${'line\n'.repeat(2001)}`)
    const manyCommit = await commit('test: many lines', 'Many Author <many@example.test>', '2020-07-07T16:00:00+08:00')
    const many = await repository.fileBlame(manyCommit, 'many-lines.txt')
    expect(many).toMatchObject({ ok: false, tooLarge: true, lineCount: 2001 })
    expect(many.limit).toEqual({ bytes: 512 * 1024, lines: 2000 })
    expect(many.lines).toBeUndefined()

    await write('large-bytes.txt', 'x'.repeat(513 * 1024))
    const largeCommit = await commit('test: large bytes', 'Large Author <large@example.test>', '2020-08-08T17:00:00+08:00')
    const large = await repository.fileBlame(largeCommit, 'large-bytes.txt')
    expect(large).toMatchObject({ ok: false, tooLarge: true })
    expect(large.bytes).toBe(513 * 1024)
  }, 30_000)
})
