const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { BranchComparison } = require('../../electron/branch-comparison.cjs')
const { reviewRepo, reviewServices } = require('../support/review-repo.cjs')

const base = 'refs/heads/main'
const target = 'refs/heads/topic'
const remote = 'refs/remotes/origin/topic'
const alias = 'refs/remotes/origin/HEAD'

describe('fixed-tip branch review in a real repository', () => {
  let repo
  let comparison
  beforeEach(async () => {
    repo = await reviewRepo({ operation: null, extra: true, binary: true })
    comparison = new BranchComparison(repo.repository)
  })
  afterEach(() => { vi.restoreAllMocks(); repo?.cleanup(); repo = null })

  it('counts the two sides, reverses the directed patch, and leaves local state untouched', async () => {
    const { git, topic, original, write, read, name, neighbor } = repo
    await git(['tag', 'topic', original])
    await git(['update-ref', remote, topic])
    write(neighbor, 'staged only\n')
    await git(['add', '--', neighbor])
    write(name, 'unstaged only\n')
    const status = () => git(['status', '--porcelain=v1', '-z'])
    const before = await status()
    const forward = await comparison.compare(base, target)
    expect(forward).toMatchObject({
      ok: true, base: { ref: base, commit: original, unique: 1 }, target: { ref: target, commit: topic, unique: 2 },
      files: [{ status: 'M', path: 'icons.bin' }, { status: 'M', path: name }],
    })
    const reverse = await comparison.compare(remote, base)
    expect(reverse).toMatchObject({ ok: true, base: { unique: 2 }, target: { unique: 1 } })
    expect((await comparison.file(forward.id, 1)).diff).toMatch(/- {2}accent: 'violet',\r?\n\+ {2}accent: 'amber'/)
    expect((await comparison.file(reverse.id, 1)).diff).toMatch(/- {2}accent: 'amber',\r?\n\+ {2}accent: 'violet'/)
    expect(await comparison.file(forward.id, 0)).toMatchObject({ ok: true, binary: true, diff: '' })
    expect(await comparison.compare(target, remote)).toMatchObject({ ok: true, files: [], base: { unique: 0 }, target: { unique: 0 } })
    expect(await status()).toBe(before)
    expect(await git(['rev-parse', 'HEAD'])).toBe(original)
    expect(read(name)).toBe('unstaged only\n')
    expect(JSON.stringify(repo.commands.history())).not.toMatch(/accent:|fontSize:/)
  })

  it('restricts a rename patch to the two literal paths even with matching names and diff helpers', async () => {
    const { git, write, name, neighbor } = repo
    await git(['branch', 'before'])
    const renamed = 'src/新主题[1].ts'
    await git(['mv', '--', name, renamed])
    write(neighbor, 'should not be selected\n')
    write('src/新主题1.ts', 'should not be selected either\n')
    await git(['add', '-A'])
    await git(['commit', '-qm', 'Rename the theme'])
    await git(['config', 'diff.external', 'must-not-run'])
    const view = await comparison.compare('refs/heads/before', base)
    const index = view.files.findIndex(file => file.oldPath === name)
    expect(view.files[index]).toEqual({ path: renamed, oldPath: name, status: 'R100' })
    const patch = await comparison.file(view.id, index)
    expect(patch.diff).toContain('rename from ' + name)
    expect(patch.diff).not.toContain('should not be selected')
    expect((await comparison.compare(base, 'refs/heads/before')).files).toContainEqual({ status: 'R100', oldPath: renamed, path: name })
  })

  it('rejects aliases, invalid input, moved or missing tips and stale or foreign row ids', async () => {
    const { git, topic, original } = repo
    await git(['update-ref', remote, topic])
    await git(['symbolic-ref', alias, remote])
    for (const ref of [base, 'topic', 'refs/tags/topic', 'refs/heads/t*', 'refs/heads/topic~1', '--all', alias, null, [target]]) {
      expect((await comparison.compare(base, ref)).ok).toBe(false)
    }
    const view = await comparison.compare(base, remote)
    expect((await comparison.file(view.id, '0')).ok).toBe(false)
    expect((await comparison.file(view.id, -1)).ok).toBe(false)
    expect((await new BranchComparison(repo.repository).file(view.id, 0)).ok).toBe(false)
    await git(['update-ref', remote, original])
    expect((await comparison.file(view.id, 0)).reason).toMatch(/分支已移动/)
    await git(['update-ref', '-d', remote])
    expect((await comparison.compare(base, remote)).ok).toBe(false)
  })

  it('leaves missing objects in a blobless clone unfetched even when its remote is available', async () => {
    const { git, main, directory } = repo
    const clone = path.join(directory, 'partial')
    await git(['config', 'uploadpack.allowFilter', 'true'])
    await git(['config', 'uploadpack.allowAnySHA1InWant', 'true'])
    await git(['clone', '--quiet', '--no-checkout', '--filter=blob:none', pathToFileURL(main).href, clone])
    const objects = () => fs.readdirSync(path.join(clone, '.git', 'objects', 'pack')).sort()
    const before = objects()
    const offline = new BranchComparison(reviewServices(clone).repository)
    const view = await offline.compare(base, remote)
    expect(view.ok).toBe(true)
    const index = view.files.findIndex(file => file.path === repo.name)
    expect(index).toBeGreaterThanOrEqual(0)
    expect((await offline.file(view.id, index)).ok).toBe(false)
    expect(objects()).toEqual(before)
  })

  it('never treats a partial file list as empty or complete and marks a cropped patch', async () => {
    const { commands } = repo
    const run = commands.runCapturingOutput.bind(commands)
    const spy = vi.spyOn(commands, 'runCapturingOutput')
    let limit = 13
    spy.mockImplementation(options => {
      expect(options.env.GIT_NO_LAZY_FETCH).toBe('1')
      return run(options.argv.includes('diff') ? { ...options, maxOutputBytes: limit } : options)
    })
    expect(await comparison.compare(base, target)).toMatchObject({ ok: false, reason: expect.stringContaining('完整读取文件清单') })
    limit = 1000
    const view = await comparison.compare(base, target)
    limit = 100
    expect(await comparison.file(view.id, 1)).toMatchObject({ ok: true, truncated: true })
    spy.mockImplementation(async options => options.argv.includes('--name-status')
      ? { record: { ok: true }, stdout: 'M\0one\0R100\0part' } : run(options))
    expect((await comparison.compare(base, target)).ok).toBe(false)
  })
})
