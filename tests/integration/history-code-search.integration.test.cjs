const fs = require('node:fs')
const path = require('node:path')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')
const { reviewServices } = require('../support/review-repo.cjs')
const { searchHistoryCode } = require('../../electron/history-code-search.cjs')

describe('searching changed lines in a real Git history', () => {
  let repo
  let repository
  let commands
  let root
  let tip
  const file = 'src/配色 [1].ts'
  const needle = 'Alpha[1].*($)/?'
  const write = (name, body) => fs.writeFileSync(path.join(repo.main, name), body)
  const search = (query, path) => searchHistoryCode(repository, { query, path })

  beforeAll(async () => {
    repo = temporaryWorktrees()
    await repo.init(true)
    const { git } = repo
    await git(['config', 'core.autocrlf', 'false'])
    await git(['config', 'commit.gpgSign', 'false'])
    fs.mkdirSync(path.join(repo.main, 'src'))
    write(file, 'first\n-- old ' + needle + '\nconstant\n')
    write('src/配色 1.ts', 'neighbor ' + needle + '\n')
    write('src/data.bin', Buffer.from('\0' + needle))
    write('secret.txt', 'https://user:do-not-share@example.invalid/file?token=not-in-ipc\n')
    await git(['add', '-A'])
    await git(['commit', '-qm', 'Start'])
    root = await git(['rev-parse', 'HEAD'])
    write(file, 'first\n++ new ' + needle + '\nconstant\n')
    await git(['add', '-A'])
    await git(['commit', '-qm', 'Replace'])
    tip = await git(['rev-parse', 'HEAD'])
    write('large.txt', 'frequent\n'.repeat(202))
    await git(['add', '-A'])
    await git(['commit', '-qm', needle])
    await git(['config', 'diff.external', 'this-command-must-never-run'])
    write(file, 'index-only marker\n')
    await git(['add', '--', file])
    write(file, 'worktree-only marker\n')
    ;({ repository, commands } = reviewServices(repo.main))
  })

  afterAll(() => repo?.cleanup())

  it('includes initial lines and both sides of a replacement, not matching subjects or binary content', async () => {
    const before = fs.readFileSync(path.join(repo.main, '.git/index'))
    const result = await search(needle)
    expect(result).toMatchObject({ ok: true, truncated: false, scanned: 3 })
    expect(result.hits).toHaveLength(4)
    expect(result.hits).toEqual(expect.arrayContaining([
      { hash: root, subject: 'Start', path: file, line: 2, change: '+', text: '-- old ' + needle },
      { hash: tip, subject: 'Replace', path: file, line: 2, change: '-', text: '-- old ' + needle },
      { hash: tip, subject: 'Replace', path: file, line: 2, change: '+', text: '++ new ' + needle },
      expect.objectContaining({ hash: root, path: 'src/配色 1.ts', change: '+' }),
    ]))
    expect((await search(needle.toLowerCase())).hits).toEqual([])
    expect((await search('only marker')).hits).toEqual([])
    expect(fs.readFileSync(path.join(repo.main, '.git/index'))).toEqual(before)
    expect(fs.readFileSync(path.join(repo.main, file), 'utf8')).toBe('worktree-only marker\n')
    expect(JSON.stringify(commands.history())).not.toContain(needle)
    expect(commands.history()[0]).toMatchObject({ outputRetained: false, stdout: '', stderr: '' })
  })

  it('uses literal, repository-relative paths and redacts snippets before sending them to the renderer', async () => {
    const result = await search(needle, file.replace('/', '\\'))
    expect(result.hits).toHaveLength(3)
    expect(result.hits.every(hit => hit.path === file)).toBe(true)
    const secrets = await search('example.invalid', 'secret.txt')
    expect(secrets.hits[0].text).toBe('https://example.invalid/file?token=<redacted>')
    expect(JSON.stringify([secrets, commands.history()])).not.toMatch(/do-not-share|not-in-ipc/)
    expect(commands.history()[0].argv).toContain('--no-textconv')
  })

  it('marks a partial result when the hit budget runs out', async () => {
    const result = await search('frequent')
    expect(result).toMatchObject({ ok: true, truncated: true })
    expect(result.hits).toHaveLength(200)
    expect(result.hits.at(-1)).toMatchObject({ path: 'large.txt', line: 200, change: '+' })
    expect(commands.history()[0]).toMatchObject({ outputTruncated: true, outputRetained: false })
  })
})
