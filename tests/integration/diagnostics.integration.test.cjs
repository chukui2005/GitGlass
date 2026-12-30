const fs = require('node:fs')
const path = require('node:path')
const { reviewRepo, reviewServices } = require('../support/review-repo.cjs')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')
const { predictionBranches, predictMerge } = require('../../electron/merge-prediction.cjs')
const { submodules } = require('../../electron/repository-assets.cjs')

it('reports real conflicts without writing to the source object store, index, references or files', async () => {
  const tree = await reviewRepo({ operation: null })
  globalThis.onTestFinished(tree.cleanup)
  const { name, git, original, topic, repository, commands } = tree
  tree.write(name, 'private staged text')
  await git(['add', '--', name])
  tree.write(name, 'private working text')
  const index = tree.absolute('.git/index')
  const before = fs.readFileSync(index)
  const files = () => fs.readdirSync(tree.absolute('.git/objects'), { recursive: true }).sort()
  const objects = files()
  const info = await predictionBranches(repository)
  expect(info).toMatchObject({ ok: true, head: original })
  const temp = []
  const run = commands.runCapturingOutput.bind(commands)
  commands.runCapturingOutput = async request => {
    if (request.argv[0] === 'merge-tree') temp.push(request.cwd)
    expect(request.retainOutput).toBe(false)
    return run(request)
  }
  const input = { head: original, ref: 'refs/heads/topic', oid: topic }
  expect(await predictMerge(repository, input)).toMatchObject({ ok: true, paths: [name], outcome: 'conflict', ...input })
  expect(temp).toHaveLength(1)
  expect(fs.existsSync(temp[0])).toBe(false)
  expect(fs.readFileSync(index)).toEqual(before)
  expect(files()).toEqual(objects)
  expect(tree.read(name)).toBe('private working text')
  expect(await git(['rev-parse', 'HEAD'])).toBe(original)
  expect(await git(['rev-parse', 'topic'])).toBe(topic)
  await git(['update-ref', input.ref, original])
  expect(await predictMerge(repository, input)).toMatchObject({ ok: false, reason: expect.stringContaining('变化') })
}, 60000)

it('identifies remote fast forwards and already included commits, rejecting a late reference move', async () => {
  const tree = temporaryWorktrees()
  globalThis.onTestFinished(tree.cleanup)
  await tree.init()
  const { main, git } = tree
  const { repository, commands } = reviewServices(main)
  const head = await git(['rev-parse', 'HEAD'])
  const ref = 'refs/remotes/origin/dev'
  await git(['commit', '--allow-empty', '-qm', 'next'])
  const oid = await git(['rev-parse', 'HEAD'])
  await git(['update-ref', ref, oid])
  await git(['switch', '-q', '--detach', head])
  const input = { ref, head, oid }
  expect((await predictMerge(repository, input)).outcome).toBe('forward')
  expect((await predictMerge(repository, { ...input, ref: 'refs/heads/main', head: oid })).ok).toBe(false)
  expect((await predictMerge(repository, { ...input, head: oid })).ok).toBe(false)
  const run = commands.runCapturingOutput.bind(commands)
  commands.runCapturingOutput = async request => {
    const result = await run(request)
    if (request.argv[0] === 'merge-base') await git(['update-ref', ref, head])
    return result
  }
  expect((await predictMerge(repository, input)).ok).toBe(false)
  expect((await predictMerge(repository, { ...input, oid: head })).outcome).toBe('included')
}, 60000)

it('reads initialized, changed and missing gitlinks without following a directory link', async () => {
  const tree = temporaryWorktrees()
  globalThis.onTestFinished(tree.cleanup)
  await tree.init()
  const { main, git } = tree
  const { repository } = reviewServices(main)
  const actual = await git(['rev-parse', 'HEAD'])
  const root = path.join(main, 'client')
  await git(['clone', '--quiet', '--no-local', '--', main, root], tree.directory)
  await git(['commit', '--allow-empty', '-qm', 'advance'])
  const expected = await git(['rev-parse', 'HEAD'])
  fs.writeFileSync(path.join(root, 'notes.txt'), 'local only')
  await git(['config', 'status.showUntrackedFiles', 'no'], root)
  fs.mkdirSync(path.join(main, 'missing'))
  fs.symlinkSync(root, path.join(main, 'link'), 'junction')
  for (const name of ['client', 'missing', 'link']) {
    await git(['update-index', '--add', '--cacheinfo', '160000,' + expected + ',' + name])
  }
  expect(await submodules(repository)).toEqual({ ok: true, files: [
    { path: 'client', actual, expected, state: 'different', dirty: true },
    { path: 'link', expected, state: 'unknown' },
    { path: 'missing', expected, state: 'uninitialized' },
  ] })
  const stages = [{ stage: 2, oid: actual }, { stage: 3, oid: expected }]
  const update = ['0 ' + '0'.repeat(40) + '\tclient', ...stages.map(({ stage, oid }) => '160000 ' + oid + ' ' + stage + '\tclient')]
  const record = await repository.commands.run({
    cwd: main, argv: ['update-index', '--index-info'], input: update.join('\n') + '\n', intent: 'Prepare conflicting gitlinks',
  })
  expect(record.ok, record.stderr).toBe(true)
  expect((await submodules(repository)).files[0]).toEqual({ path: 'client', stages, actual, dirty: true, state: 'unmerged' })
}, 60000)
