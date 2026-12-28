const fs = require('node:fs')
const path = require('node:path')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')
const { HistoryRestore } = require('../../electron/history-restore.cjs')

const name = 'src/按钮[1].txt'
const neighbor = 'src/按钮1.txt'
const history = 'left-private\nsame\nright-private'
const local = 'left-local\r\nsame\r\nright-local\r\n'
let repo
afterEach(() => { vi.restoreAllMocks(); repo?.cleanup(); repo = null })

async function setup() {
  repo = temporaryWorktrees()
  const { git, main } = repo
  await repo.init()
  const absolute = relative => path.join(main, relative)
  const read = (relative = name) => fs.readFileSync(absolute(relative), 'utf8')
  const write = (value, relative = name) => fs.writeFileSync(absolute(relative), value)
  fs.mkdirSync(absolute('src'))
  write(history)
  write('sibling\n', neighbor)
  write('', 'empty.txt')
  write(Buffer.from([0, 88]), 'binary.bin')
  await git(['add', '-A'])
  await git(['commit', '-qm', 'historical'])
  const sha = await git(['rev-parse', 'HEAD'])
  const commands = new GitCommandService()
  const repository = new RepositoryService(commands, () => main)
  const service = new HistoryRestore(repository)
  const plan = async (file = name) => {
    const result = await service.preview(sha, file)
    expect(result.ok, result.reason).toBe(true)
    return result.plan
  }
  const index = () => fs.readFileSync(absolute('.git/index'))
  write(local)
  return { service, commands, repository, git, absolute, read, write, sha, plan, index }
}

describe('single-file history restore in a real worktree', () => {
  it('restores only the selected block, retains CRLF and preserves the complete index, HEAD and literal sibling', async () => {
    const { service, sha, commands, read, write, git, plan, index } = await setup()
    write('staged-private\n')
    await git(['--literal-pathspecs', 'add', '--', name])
    write(local)
    const baseline = index()
    const preview = await plan()
    expect(preview).toMatchObject({
      path: name, sha, exists: true, staged: true,
      blocks: [
        { index: 0, before: 'left-local\r\n', after: 'left-private\r\n' },
        { index: 1, before: 'right-local\r\n', after: 'right-private' },
      ],
    })
    expect(read()).toBe(local)
    expect(index().equals(baseline)).toBe(true)
    preview.blocks[1].after = 'forged'
    expect(await service.execute(preview.operationId, [1])).toMatchObject({
      ok: true, path: name, record: { argv: [], source: 'user', operationId: preview.operationId, exitCode: null },
    })
    expect(read()).toBe('left-local\r\nsame\r\nright-private')
    expect(read(neighbor)).toBe('sibling\n')
    expect(index().equals(baseline)).toBe(true)
    expect(await git(['rev-parse', 'HEAD'])).toBe(sha)
    expect((await service.execute(preview.operationId, [0])).ok).toBe(false)
    expect(JSON.stringify(commands.history())).not.toMatch(/left-local|private|right-local|forged/)
    expect((await service.execute((await plan()).operationId, 'all')).ok).toBe(true)
    expect(read()).toBe(history.replaceAll('\n', '\r\n'))
    expect(index().equals(baseline)).toBe(true)
    expect((await service.preview(sha, name)).ok).toBe(false)
  }, 60000)

  it('creates missing files only in full and never overwrites a new, untracked or racing file', async () => {
    const { service, git, absolute, read, write, plan, index, sha } = await setup()
    await git(['--literal-pathspecs', 'rm', '-qf', '--', name, 'empty.txt'])
    await git(['commit', '-qm', 'remove both'])
    const baseline = index()
    const partial = await plan()
    expect(partial.exists).toBe(false)
    expect((await service.execute(partial.operationId, [0])).ok).toBe(false)
    expect(fs.existsSync(absolute(name))).toBe(false)
    const raced = await plan()
    write('from another editor')
    expect((await service.execute(raced.operationId, 'all')).ok).toBe(false)
    expect((await service.preview(sha, name)).reason).toContain('尚未受 Git 跟踪')
    expect(read()).toBe('from another editor')
    fs.unlinkSync(absolute(name))
    expect((await service.execute((await plan()).operationId, 'all')).ok).toBe(true)
    expect(read()).toBe(history)
    expect((await service.execute((await plan('empty.txt')).operationId, 'all')).ok).toBe(true)
    expect(read('empty.txt')).toBe('')
    expect(index().equals(baseline)).toBe(true)
  }, 60000)

  it('rejects stale plans after an external edit, staging, HEAD movement, worktree switch, cancellation or expiry', async () => {
    const { service, read, write, git, plan, repository, absolute } = await setup()
    const first = await plan()
    write('newer edit')
    expect((await service.execute(first.operationId, 'all')).ok).toBe(false)
    const second = await plan()
    await git(['--literal-pathspecs', 'add', '--', name])
    expect((await service.execute(second.operationId, 'all')).ok).toBe(false)
    const third = await plan()
    await git(['commit', '-qm', 'commit staged'])
    expect((await service.execute(third.operationId, 'all')).ok).toBe(false)
    const cancel = await plan()
    expect(service.cancel(cancel.operationId)).toBe(true)
    expect((await service.execute(cancel.operationId, 'all')).ok).toBe(false)
    const expired = await plan()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300001)
    expect((await service.execute(expired.operationId, 'all')).ok).toBe(false)
    vi.restoreAllMocks()
    const switched = await plan()
    repository.getRepoPath = () => path.dirname(absolute('.'))
    expect((await service.execute(switched.operationId, 'all')).ok).toBe(false)
    expect(read()).toBe('newer edit')
    expect(fs.existsSync(absolute('.git/index.lock'))).toBe(false)
  }, 60000)

  it('blocks unsafe names, hard links, non-text files, filters, unfinished operations and over-budget input', async () => {
    const { service, absolute, sha, write, read } = await setup()
    for (const file of [null, 'C:/temp.txt', '../outside', '.git/index', 'src/../etc', 'src/file:stream', 'git~1/config', 'src//bad']) {
      expect((await service.preview(sha, file)).ok).toBe(false)
    }
    expect((await service.preview('HEAD', name)).ok).toBe(false)
    expect((await service.preview(sha, 'binary.bin')).ok).toBe(false)
    fs.linkSync(absolute(name), absolute('other.txt'))
    expect((await service.preview(sha, name)).ok).toBe(false)
    fs.unlinkSync(absolute('other.txt'))
    write('*.txt filter=example\n', '.gitattributes')
    expect((await service.preview(sha, name)).ok).toBe(false)
    fs.unlinkSync(absolute('.gitattributes'))
    write(sha + '\n', '.git/MERGE_HEAD')
    expect((await service.preview(sha, name)).ok).toBe(false)
    fs.unlinkSync(absolute('.git/MERGE_HEAD'))
    for (const contents of ['long'.repeat(131073), 'mixed\r\nlines\n', 'binary\0text', 'a\n'.repeat(30001)]) {
      write(contents)
      expect((await service.preview(sha, name)).ok).toBe(false)
      expect(read()).toBe(contents)
    }
  }, 60000)

  it('requires distinct plan-owned indices, keeps foreign locks and preserves exact insert/delete boundaries', async () => {
    const { service, read, write, plan, absolute } = await setup()
    write('same\nright-private\ntrailing\n')
    for (const choice of [[], [1, 1], ['0'], [99], { path: name, text: 'forged' }]) {
      const { operationId } = await plan()
      expect((await service.execute(operationId, choice)).ok).toBe(false)
      expect((await service.execute(operationId, 'all')).ok).toBe(false)
    }
    const locked = await plan()
    write('other process', '.git/index.lock')
    expect((await service.execute(locked.operationId, 'all')).ok).toBe(false)
    expect(read('.git/index.lock')).toBe('other process')
    fs.unlinkSync(absolute('.git/index.lock'))
    const fresh = await plan()
    expect(fresh.blocks[0]).toMatchObject({ before: '', after: 'left-private\n' })
    expect((await service.execute(fresh.operationId, [0])).ok).toBe(true)
    expect(read()).toBe('left-private\nsame\nright-private\ntrailing\n')
  }, 60000)

  it('keeps competing writes made while acquiring the HEAD lock, even for a missing destination', async () => {
    const { service, absolute, commands, read, write, plan, index } = await setup()
    const baseline = index()
    const original = commands.beginHeadTransaction.bind(commands)
    vi.spyOn(commands, 'beginHeadTransaction').mockImplementation(async input => {
      const lock = await original(input)
      if (lock.ok) write('saved by an editor')
      return lock
    })
    for (const missing of [false, true]) {
      if (missing) fs.unlinkSync(absolute(name))
      const preview = await plan()
      expect(preview.exists).toBe(!missing)
      expect((await service.execute(preview.operationId, 'all')).ok).toBe(false)
      expect(read()).toBe('saved by an editor')
      expect(index().equals(baseline)).toBe(true)
      expect(fs.existsSync(absolute('.git/index.lock'))).toBe(false)
      expect(fs.existsSync(absolute('.git/HEAD.lock'))).toBe(false)
    }
  }, 60000)

  it('refuses to follow a redirected parent directory after preview', async () => {
    const { service, absolute, sha, plan } = await setup()
    const preview = await plan()
    const outside = path.join(repo.directory, 'separate')
    fs.renameSync(absolute('src'), outside)
    fs.symlinkSync(outside, absolute('src'), 'junction')
    expect((await service.execute(preview.operationId, 'all')).ok).toBe(false)
    expect((await service.preview(sha, name)).ok).toBe(false)
    expect(fs.readFileSync(path.join(outside, path.basename(name)), 'utf8')).toBe(local)
  }, 60000)

  it('does not let an older response evict a newer plan and never accepts a partial source blob', async () => {
    const { service, commands, sha, read, plan } = await setup()
    const inspect = service.inspect.bind(service)
    const early = await inspect(sha, name)
    let resolve
    vi.spyOn(service, 'inspect').mockImplementationOnce(() => new Promise(done => { resolve = done }))
    const old = service.preview(sha, name)
    const newer = await plan()
    resolve(early)
    expect((await old).ok).toBe(false)
    expect(service.cancel(newer.operationId)).toBe(true)
    const capture = commands.runCapturingBytes.bind(commands)
    vi.spyOn(commands, 'runCapturingBytes').mockImplementation(input =>
      capture(input.argv[0] === 'cat-file' ? { ...input, maxOutputBytes: 5 } : input))
    expect((await service.preview(sha, name)).ok).toBe(false)
    expect(read()).toBe(local)
  }, 60000)
})
