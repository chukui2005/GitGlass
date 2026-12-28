const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')

const OLD_PATH = '配置 note.txt'
const NEW_PATH = 'docs/配置 renamed.txt'

// Resolve ssh-keygen without relying on an interactive shell PATH. The Windows
// OpenSSH Client installs to a stable absolute path; `where.exe` is the fallback
// for non-default installs. GITGLASS_SSH_KEYGEN makes the lookup explicit in CI.
function resolveSshKeygen() {
  const override = process.env.GITGLASS_SSH_KEYGEN
  if (override) {
    if (fs.existsSync(override)) return override
    throw new Error(`GITGLASS_SSH_KEYGEN does not exist: ${override}`)
  }
  if (process.platform !== 'win32') return 'ssh-keygen'
  const windowsRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const installed = path.join(windowsRoot, 'System32', 'OpenSSH', 'ssh-keygen.exe')
  if (fs.existsSync(installed)) return installed
  try {
    const found = execFileSync('where.exe', ['ssh-keygen.exe'], { encoding: 'utf8', windowsHide: true })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean)
    if (found && fs.existsSync(found)) return found
  } catch {
    // Fall through to the explicit dependency error below.
  }
  throw new Error('ssh-keygen was not found. Install the Windows OpenSSH Client or set GITGLASS_SSH_KEYGEN to ssh-keygen.exe.')
}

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
      '--no-textconv',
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

  it('passes commitDetail paths straight to blame with quotePath enabled', async () => {
    const commits = await setup()

    const addDetail = await repository.commitDetail(commits.first)
    const added = addDetail.changedFiles.find((entry) => entry.path === OLD_PATH)
    expect(added).toMatchObject({ status: 'A', path: OLD_PATH, oldPath: null })
    const addedBlame = await repository.fileBlame(commits.first, added.path)
    expect(addedBlame).toMatchObject({ ok: true, path: OLD_PATH })
    expect(addedBlame.lines.map((line) => line.content)).toEqual(['alpha', 'beta', 'gamma'])

    const modifiedDetail = await repository.commitDetail(commits.second)
    const modified = modifiedDetail.changedFiles.find((entry) => entry.path === OLD_PATH)
    expect(modified).toMatchObject({ status: 'M', path: OLD_PATH, oldPath: null })
    const modifiedBlame = await repository.fileBlame(commits.second, modified.path)
    expect(modifiedBlame).toMatchObject({ ok: true, path: OLD_PATH })
    expect(modifiedBlame.lines.map((line) => line.content)).toEqual(['alpha', 'beta changed', 'gamma'])

    // Rename records keep the old path separately and expose the new path as
    // `path`, exactly what fileBlame needs at the rename commit.
    const renameDetail = await repository.commitDetail(commits.renamed)
    expect(renameDetail.files.argv).toEqual([
      'git',
      'show',
      '--no-show-signature',
      '--no-ext-diff',
      '--diff-merges=first-parent',
      '--format=',
      '--name-status',
      '-z',
      '--find-renames',
      commits.renamed,
    ])
    const renamed = renameDetail.changedFiles.find((entry) => entry.path === NEW_PATH)
    expect(renamed).toMatchObject({ path: NEW_PATH, oldPath: OLD_PATH })
    expect(renamed.status).toMatch(/^R/)
    const renamedBlame = await repository.fileBlame(commits.renamed, renamed.path)
    expect(renamedBlame).toMatchObject({ ok: true, path: NEW_PATH })
    expect(renamedBlame.lines.map((line) => line.content)).toEqual([
      'alpha',
      'beta changed',
      'gamma',
      'delta',
    ])

    // Deletion keeps the deleted path in `path`, not in `oldPath`.
    fs.rmSync(path.join(cwd, NEW_PATH))
    const deletedCommit = await commit('test: delete 配置 note', 'Delete Author <delete@example.test>', '2020-09-09T18:00:00+08:00')
    const deleteDetail = await repository.commitDetail(deletedCommit)
    expect(deleteDetail.changedFiles.find((entry) => entry.path === NEW_PATH)).toMatchObject({
      status: 'D',
      path: NEW_PATH,
      oldPath: null,
    })
  }, 30_000)

  it('parses token-like paths from raw name-status output and opens both files in blame', async () => {
    await setup()
    await write('a&token=sample.txt', 'token-like path line\n')
    await write('normal file.txt', 'normal path line\n')
    const tokenCommit = await commit('test: token-like paths', 'Token Author <token@example.test>', '2020-09-10T18:30:00+08:00')

    const detail = await repository.commitDetail(tokenCommit)
    expect(detail.changedFiles).toEqual(expect.arrayContaining([
      { status: 'A', path: 'a&token=sample.txt', oldPath: null },
      { status: 'A', path: 'normal file.txt', oldPath: null },
    ]))
    // The ledger copy is redacted, but redaction stops at NUL: the next ordinary
    // path is still present instead of being swallowed by the token value.
    expect(detail.files.stdout).toContain('<redacted>')
    expect(detail.files.stdout).toContain('\0')
    expect(detail.files.stdout).toContain('normal file.txt')
    expect(detail.files.stdout).not.toContain('a&token=sample.txt')

    const tokenBlame = await repository.fileBlame(tokenCommit, 'a&token=sample.txt')
    expect(tokenBlame).toMatchObject({ ok: true, path: 'a&token=sample.txt' })
    expect(tokenBlame.lines.map((line) => line.content)).toEqual(['token-like path line'])
    const normalBlame = await repository.fileBlame(tokenCommit, 'normal file.txt')
    expect(normalBlame).toMatchObject({ ok: true, path: 'normal file.txt' })
    expect(normalBlame.lines.map((line) => line.content)).toEqual(['normal path line'])
  }, 30_000)

  it('does not apply textconv drivers or change their cache notes', async () => {
    await setup()
    await write('.gitattributes', 'sample.text diff=rewrite\n')
    await write('sample.text', 'alpha\nbeta\n')
    const sampleCommit = await commit('test: add textconv sample', 'Textconv Author <textconv@example.test>', '2020-10-10T19:00:00+08:00')

    // The driver is created after the commit so it stays untracked and cannot
    // affect the fixture. It logs every invocation to prove blame skipped it.
    const driver = path.join(cwd, 'textconv-driver.cjs')
    const invocationLog = path.join(cwd, 'textconv-invocations.log')
    fs.writeFileSync(driver, [
      "const fs = require('node:fs')",
      `fs.appendFileSync(${JSON.stringify(invocationLog)}, 'x')`,
      'process.stdout.write(fs.readFileSync(process.argv[2], "utf8").replace(/alpha/g, "REWRITTEN"))',
    ].join('\n'), 'utf8')
    await run(['config', 'diff.rewrite.textconv', `node "${driver.replace(/\\/g, '/')}"`])
    await run(['config', 'diff.rewrite.cachetextconv', 'true'])

    // Prove the driver is active: --textconv rewrites alpha and writes a cache note.
    const rewritten = await run(['cat-file', '--textconv', `${sampleCommit}:sample.text`])
    expect(rewritten.stdout).toContain('REWRITTEN')
    const refsBefore = (await run(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/notes/textconv/'])).stdout
    const logBefore = fs.readFileSync(invocationLog, 'utf8')

    const result = await repository.fileBlame(sampleCommit, 'sample.text')
    expect(result.ok).toBe(true)
    expect(result.lines.map((line) => line.content)).toEqual(['alpha', 'beta'])
    expect((await run(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/notes/textconv/'])).stdout).toBe(refsBefore)
    expect(fs.readFileSync(invocationLog, 'utf8')).toBe(logBefore)
  }, 30_000)

  it('loads a real blamed commit that sits outside the 80-row history page', async () => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-blame-outside-'))
    commands = new GitCommandService()
    repository = new RepositoryService(commands, () => cwd)
    await run(['init', '-b', 'main'])
    await run(['config', 'core.autocrlf', 'false'])
    await run(['config', 'user.name', 'Fixture Committer'])
    await run(['config', 'user.email', 'fixture@example.test'])
    await write('outside.txt', 'outside page line\n')
    const outsideCommit = await commit('feat: outside page', 'Outside Author <outside@example.test>', '2020-12-12T21:00:00+08:00')
    for (let index = 0; index < 80; index += 1) {
      expect((await run(['commit', '--allow-empty', '-m', `chore: page filler ${index}`])).ok).toBe(true)
    }

    const page = await repository.commits()
    expect(page.commits).toHaveLength(80)
    expect(page.commits.some((entry) => entry.hash === outsideCommit)).toBe(false)

    const blame = await repository.fileBlame(outsideCommit, 'outside.txt')
    expect(blame.ok).toBe(true)
    expect(blame.lines[0].hash).toBe(outsideCommit)

    // The renderer jump uses history:commit / history:detail by full ID; both
    // must resolve a commit that the current page never contained.
    const loaded = await repository.commitBySha(outsideCommit)
    expect(loaded).toMatchObject({ ok: true, commit: { hash: outsideCommit, subject: 'feat: outside page' } })
    const detail = await repository.commitDetail(outsideCommit)
    expect(detail).toMatchObject({
      ok: true,
      hash: outsideCommit,
      subject: 'feat: outside page',
      authorName: 'Outside Author',
    })
    expect(detail.changedFiles).toContainEqual({ status: 'A', path: 'outside.txt', oldPath: null })
  }, 30_000)

  it('keeps signature output out of structured commit reads', async () => {
    await setup()
    const key = path.join(cwd, 'signing_key')
    execFileSync(resolveSshKeygen(), ['-q', '-t', 'ed25519', '-N', '', '-f', key], { stdio: 'ignore', windowsHide: true })
    const publicKey = fs.readFileSync(`${key}.pub`, 'utf8').trim()
    const allowedSigners = path.join(cwd, 'allowed_signers')
    fs.writeFileSync(allowedSigners, `fixture@example.test ${publicKey}\n`, 'utf8')
    const forward = (value) => value.replace(/\\/g, '/')
    await run(['config', 'gpg.format', 'ssh'])
    await run(['config', 'user.signingkey', forward(key)])
    await run(['config', 'gpg.ssh.allowedSignersFile', forward(allowedSigners)])

    await write('signed.txt', 'signed line\n')
    await run(['add', '-A'])
    expect((await run(['commit', '-S', '-m', 'chore: signed commit'])).ok).toBe(true)
    const signed = (await run(['rev-parse', 'HEAD'])).stdout.trim()
    // A valid signature is required, not just a gpgsig header.
    expect((await run(['verify-commit', signed])).ok).toBe(true)

    await run(['config', 'log.showSignature', 'true'])
    const bySha = await repository.commitBySha(signed)
    expect(bySha).toMatchObject({
      ok: true,
      commit: { hash: signed, subject: 'chore: signed commit' },
    })
    const detail = await repository.commitDetail(signed)
    expect(detail).toMatchObject({ ok: true, hash: signed, subject: 'chore: signed commit' })
    expect(detail.changedFiles).toContainEqual({ status: 'A', path: 'signed.txt', oldPath: null })

    // Ordinary, filtered and file-history log reads must contain only real
    // commits; a signature verification line would otherwise parse as a row.
    const page = await repository.commits()
    expect(page.record.argv).toContain('--no-show-signature')
    expect(page.commits).toHaveLength(5)
    expect(page.commits[0]).toMatchObject({ hash: signed, subject: 'chore: signed commit' })
    expect(page.commits.every((entry) => /^[0-9a-f]{40}$/.test(entry.hash))).toBe(true)
    expect(page.commits.some((entry) => entry.subject.includes('Good "git" signature'))).toBe(false)

    const filtered = await repository.queryHistory({ keyword: 'signed', author: '', branch: '', filePath: '' })
    expect(filtered.record.argv).toContain('--no-show-signature')
    expect(filtered.commits).toHaveLength(1)
    expect(filtered.commits[0]).toMatchObject({ hash: signed, subject: 'chore: signed commit' })
    expect(filtered.commits.every((entry) => /^[0-9a-f]{40}$/.test(entry.hash))).toBe(true)

    const fileHistory = await repository.fileHistory('signed.txt')
    expect(fileHistory.record.argv).toContain('--no-show-signature')
    expect(fileHistory.entries).toHaveLength(1)
    expect(fileHistory.entries[0]).toMatchObject({ hash: signed, subject: 'chore: signed commit' })

    expect(bySha.record.argv).toContain('--no-show-signature')
    expect(detail.detail.argv).toContain('--no-show-signature')
    expect(detail.files.argv).toContain('--no-show-signature')
  }, 30_000)

  it('reads a real Chinese history file line by line without decoding damage', async () => {
    await setup()
    const expected = Array.from({ length: 800 }, (_, index) => `第 ${index + 1} 行：逐行历史正文，保留中文与空格。`)
    await write('正文 中文.txt', `${expected.join('\n')}\n`)
    const textCommit = await commit('test: add Chinese body', 'Chinese Author <chinese@example.test>', '2020-11-11T20:00:00+08:00')

    const result = await repository.fileBlame(textCommit, '正文 中文.txt')
    expect(result.ok).toBe(true)
    expect(result.lineCount).toBe(expected.length)
    expect(result.lines.map((line) => line.line)).toEqual(expected.map((_, index) => index + 1))
    expect(result.lines.map((line) => line.content)).toEqual(expected)
    expect(result.lines.some((line) => line.content.includes('\ufffd'))).toBe(false)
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
