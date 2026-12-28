const fs = require('node:fs')
const path = require('node:path')
const { compareImages } = require('../../electron/image-comparison.cjs')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')
const { reviewServices } = require('../support/review-repo.cjs')

const icon = name => fs.readFileSync(path.join(__dirname, '../../public', name + '.png'))
const original = icon('favicon-16')
const staged = icon('favicon-32')
const local = icon('icon-256')
const name = '标记[1].png'
const expected = bytes => 'data:image/png;base64,' + bytes.toString('base64')

describe('bounded local image comparisons', () => {
  let tree, repository, git, commands, file
  const compare = (area, extra = {}) => compareImages(repository, { area, path: name, ...extra })
  beforeEach(async () => {
    tree = temporaryWorktrees()
    git = tree.git
    await tree.init()
    ;({ repository, commands } = reviewServices(tree.main))
    file = path.join(tree.main, name)
  })
  afterEach(() => { vi.restoreAllMocks(); tree?.cleanup() })

  it('keeps HEAD, index, working file and first-parent history separate for literal paths', async () => {
    fs.writeFileSync(file, original)
    fs.writeFileSync(path.join(tree.main, '标记1.png'), 'not this file')
    await git(['add', '-A'])
    await git(['commit', '-qm', 'original icon'])
    fs.writeFileSync(file, staged)
    await git(['add', '-A'])
    fs.writeFileSync(file, local)
    await git(['config', 'diff.external', 'must-not-run'])
    const index = path.join(tree.main, '.git', 'index')
    const prior = fs.readFileSync(index)
    expect(await compare('staged')).toMatchObject({
      ok: true, before: { width: 16, src: expected(original) }, after: { height: 32, src: expected(staged) },
    })
    expect(await compare('unstaged')).toMatchObject({
      ok: true, before: { src: expected(staged) }, after: { width: 256, size: local.length, src: expected(local) },
    })
    expect(fs.readFileSync(index)).toEqual(prior)
    expect(fs.readFileSync(file)).toEqual(local)
    await git(['commit', '-qm', 'second icon'])
    const sha = await git(['rev-parse', 'HEAD'])
    expect(await compare('commit', { sha })).toMatchObject({
      ok: true, before: { src: expected(original) }, after: { src: expected(staged) },
    })
    expect(commands.history().every(r => r.outputRetained === false && !r.stdout && !r.stderr)).toBe(true)
    expect(JSON.stringify(commands.history())).not.toContain('PNG')
  })

  it('distinguishes additions, deletions, and renames from unreadable files', async () => {
    fs.writeFileSync(file, original)
    expect(await compare('unstaged')).toMatchObject({ ok: true, before: null, after: { width: 16 } })
    await git(['add', '-A'])
    expect(await compare('staged')).toMatchObject({ ok: true, before: null, after: { width: 16 } })
    await git(['commit', '-qm', 'one image'])
    expect(await compare('commit', { sha: await git(['rev-parse', 'HEAD']) })).toMatchObject({ ok: true, before: null, after: { width: 16 } })
    const newPath = 'new.png'
    await git(['mv', '--', name, newPath])
    expect(await compare('staged', { oldPath: name, path: newPath })).toMatchObject({ ok: true, before: { width: 16 }, after: { width: 16 } })
    fs.unlinkSync(path.join(tree.main, newPath))
    expect(await compare('unstaged', { path: newPath })).toMatchObject({ ok: true, before: { width: 16 }, after: null })
    await git(['add', '-A'])
    expect(await compare('staged')).toMatchObject({ ok: true, before: { width: 16 }, after: null })
  })

  it('refuses unrelated, ignored, linked, malformed or oversized worktree images', async () => {
    for (const path of ['../outside.png', 'C:/outside.png', '.git/config.png', 'folder\\.\\x.png', 'icon.svg']) {
      expect((await compare('unstaged', { path })).ok).toBe(false)
    }
    expect((await compare('commit', { sha: 'HEAD' })).ok).toBe(false)
    expect(commands.history()).toHaveLength(0)
    fs.mkdirSync(path.join(tree.main, 'cache'))
    fs.writeFileSync(path.join(tree.main, 'cache', 'private.png'), original)
    expect((await compare('unstaged', { path: 'cache/private.png' })).ok).toBe(false)
    fs.writeFileSync(file, '<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    expect((await compare('unstaged')).ok).toBe(false)
    const oversized = Buffer.from(original)
    oversized.writeUInt32BE(8193, 16)
    fs.writeFileSync(file, oversized)
    expect(await compare('unstaged')).toMatchObject({ ok: false, reason: expect.stringContaining('过大') })
    fs.writeFileSync(file, original.subarray(0, -6))
    expect((await compare('unstaged')).ok).toBe(false)
    fs.writeFileSync(file, original)
    fs.linkSync(file, path.join(tree.main, 'alias.png'))
    expect((await compare('unstaged')).ok).toBe(false)
  })

  it('compares against the first parent of a merge and rejects indexed symlinks', async () => {
    fs.writeFileSync(file, original)
    await git(['add', '-A'])
    await git(['commit', '-qm', 'old icon'])
    await git(['switch', '-qc', 'new-icon'])
    fs.writeFileSync(file, staged)
    await git(['commit', '-qam', 'new icon'])
    await git(['switch', '-q', 'main'])
    await git(['merge', '--no-ff', '-qm', 'merge icon', 'new-icon'])
    const sha = await git(['rev-parse', 'HEAD'])
    const detail = await repository.commitDetail(sha)
    expect(detail.changedFiles).toContainEqual({ status: 'M', path: name, oldPath: null })
    expect((await repository.fileCommitDiff(sha, name)).binary).toBe(true)
    expect(await compare('commit', { sha })).toMatchObject({ ok: true, before: { width: 16 }, after: { width: 32 } })
    const oid = await git(['rev-parse', 'HEAD:' + name])
    await git(['update-index', '--cacheinfo', '120000', oid, name])
    expect((await compare('staged')).ok).toBe(false)
  })

  it('checks JPEG markers instead of trusting the file extension', async () => {
    // One grayscale pixel with a single baseline scan.
    const jpg = Buffer.from('/9j/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP//Z', 'base64')
    const target = path.join(tree.main, 'pixel.JPEG')
    fs.writeFileSync(target, jpg)
    expect(await compare('unstaged', { path: 'pixel.JPEG' })).toMatchObject({
      ok: true, before: null, after: { width: 1, height: 1, src: 'data:image/jpeg;base64,' + jpg.toString('base64') },
    })
    fs.writeFileSync(target, jpg.subarray(0, -2))
    expect((await compare('unstaged', { path: 'pixel.JPEG' })).ok).toBe(false)
  })

  it('does not release partial bytes when the combined output budget is exceeded', async () => {
    fs.writeFileSync(file, original)
    await git(['add', '-A'])
    const { record, stdout } = await commands.runCapturingBytes({
      cwd: tree.main, argv: ['cat-file', 'blob', ':' + name], intent: 'Read image blob',
      source: 'background', maxOutputBytes: 17, retainOutput: true,
    })
    expect(record).toMatchObject({ outputRetained: false, outputTruncated: true, stdout: '', stderr: '' })
    expect(stdout).toEqual(Buffer.alloc(0))
  })
})
