const fs = require('node:fs')
const path = require('node:path')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')
const { reviewServices } = require('../support/review-repo.cjs')
const { IsolatedBisection } = require('../../electron/isolated-bisection.cjs')

async function fixture(count = 4) {
  const tree = temporaryWorktrees()
  globalThis.onTestFinished(tree.cleanup)
  await tree.init()
  const { git, main, open } = tree
  const hashes = [await git(['rev-parse', 'HEAD'])]
  for (let i = 1; i <= count; i++) {
    fs.writeFileSync(path.join(main, 'app.txt'), 'step ' + i + '\n')
    await git(['commit', '-qam', 'step ' + i])
    hashes.push(await git(['rev-parse', 'HEAD']))
  }
  const sessions = new Map()
  const newService = (cwd = main) => new IsolatedBisection(reviewServices(cwd).repository, root => open.has(root), sessions)
  const service = newService()
  const start = { kind: 'start', good: hashes[0].slice(0, 12), bad: 'HEAD', name: '排查 build', parent: tree.directory }
  const prepare = (kind, verdict = '') => service.prepare({
    kind, revision: service.status().revision, ...(verdict ? { verdict } : {}),
  })
  async function confirm(result, confirmation = '') {
    expect(result.ok, result.reason).toBe(true)
    const { operationId } = result.plan
    const done = await service.execute({ operationId, ...(confirmation ? { confirmation } : {}) })
    expect(done.ok, done.reason).toBe(true)
    return done.session
  }
  return { ...tree, hashes, service, start, prepare, confirm, newService }
}

it('converges using a separate checkout, preserves staged and unstaged changes, and removes only its own checkout', async () => {
  const { main, git, hashes, service, start, prepare, confirm, newService } = await fixture()
  const hooks = path.join(main, '.git', 'review-hooks').replace(/\\/g, '/')
  fs.mkdirSync(hooks)
  fs.writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\necho ran > hook-ran.txt\n', { mode: 0o755 })
  await git(['config', 'core.hooksPath', hooks])
  const file = path.join(main, 'app.txt')
  fs.writeFileSync(file, 'staged')
  await git(['add', '--', 'app.txt'])
  fs.writeFileSync(file, 'unstaged')
  const preview = await service.prepare(start)
  const first = await confirm(preview)
  expect(first.range.current.oid).toBe(hashes[2])
  expect(fs.existsSync(path.join(first.path, 'hook-ran.txt'))).toBe(false)
  expect(fs.readFileSync(path.join(first.path, 'app.txt'), 'utf8')).toBe('step 2\n')
  expect(newService().status()).toEqual(first)
  expect((await service.execute({ operationId: preview.plan.operationId })).execution.rejected).toBe(true)
  const next = await confirm(await prepare('mark', 'good'))
  expect(next.range.current.oid).toBe(hashes[3])
  expect(fs.existsSync(path.join(next.path, 'hook-ran.txt'))).toBe(false)
  expect(await git(['config', '--get', 'core.hooksPath'])).toBe(hooks)
  const done = await confirm(await prepare('mark', 'bad'))
  expect(done.range.firstBad.oid).toBe(hashes[3])
  expect(done.range.history.map(item => item.verdict)).toEqual(['good', 'bad'])
  expect(await confirm(await prepare('remove'), start.name)).toBeNull()
  expect(fs.existsSync(first.path)).toBe(false)
  expect(await git(['branch', '--show-current'])).toBe('main')
  expect(await git(['rev-parse', 'HEAD'])).toBe(hashes[4])
  expect(await git(['show', ':app.txt'])).toBe('staged')
  expect(fs.readFileSync(file, 'utf8')).toBe('unstaged')
}, 120000)

it('keeps a skipped commit ambiguous and protects user files between preview and execution', async () => {
  const { start, service, confirm, prepare, open, git, hashes } = await fixture(2)
  const { path: root } = await confirm(await service.prepare(start))
  const done = await confirm(await prepare('mark', 'skip'))
  expect(done.range.firstBad).toBeNull()
  expect(done.range.suspects.sort()).toEqual(hashes.slice(1).sort())
  open.add(root)
  expect((await prepare('remove')).ok).toBe(false)
  open.clear()
  await git(['worktree', 'lock', root])
  expect((await prepare('remove')).ok).toBe(false)
  await git(['worktree', 'unlock', root])
  const { plan } = await prepare('remove')
  const file = path.join(root, 'result.ignored')
  fs.writeFileSync(file, 'do not remove')
  const request = { operationId: plan.operationId, confirmation: start.name }
  expect((await service.execute(request)).execution.rejected).toBe(true)
  expect((await service.execute(request)).execution.rejected).toBe(true)
  expect(service.status().revision).toBe(done.revision)
  expect(await confirm(await prepare('keep'))).toBeNull()
  expect(fs.readFileSync(file, 'utf8')).toBe('do not remove')
}, 120000)

it('rejects a changed checkout, a replaced directory, and a concurrent start', async () => {
  const { start, service, confirm, prepare } = await fixture()
  const { path: root } = await confirm(await service.prepare(start))
  expect((await service.prepare(start)).ok).toBe(false)
  const file = path.join(root, 'app.txt')
  const original = fs.readFileSync(file)
  fs.writeFileSync(file, 'dirty')
  expect((await prepare('mark', 'good')).ok).toBe(false)
  fs.writeFileSync(file, original)
  fs.renameSync(root, root + '.saved')
  fs.mkdirSync(root)
  for (const name of ['.git', '.gitignore', 'app.txt']) fs.copyFileSync(path.join(root + '.saved', name), path.join(root, name))
  expect((await prepare('mark', 'bad')).ok).toBe(false)
  expect((await prepare('remove')).ok).toBe(false)
  expect(fs.existsSync(root)).toBe(true)
}, 120000)

it('handles adjacent commits without a checkout and refuses an inverted range', async () => {
  const { start, hashes, service, confirm, prepare } = await fixture(1)
  expect((await service.prepare({ ...start, good: 'HEAD', bad: hashes[0] })).ok).toBe(false)
  expect((await service.prepare({ ...start, good: 'HEAD' })).ok).toBe(false)
  const result = await service.prepare({ ...start, parent: '' })
  expect(result.plan.command).toBe('')
  const session = await confirm(result)
  expect(session.path).toBe('')
  expect(session.range.firstBad.oid).toBe(hashes[1])
  expect(await confirm(await prepare('keep'))).toBeNull()
}, 60000)

it('does not attach a prior investigation to a new worktree at the same location', async () => {
  const { git, add, newService, start } = await fixture(1)
  const origin = await add('first', 'source')
  const service = newService(origin)
  const { plan } = await service.prepare(start)
  const { session } = await service.execute({ operationId: plan.operationId })
  expect(newService(origin).status()).toEqual(session)
  await git(['worktree', 'remove', '--', origin])
  const replacement = await add('second', 'source')
  expect(replacement).toBe(origin)
  const next = newService(replacement)
  expect(next.status()).toBeNull()
  expect((await next.prepare({ kind: 'keep', revision: session.revision })).ok).toBe(false)
  expect((await next.prepare(start)).ok).toBe(true)
}, 60000)

it('rejects output created during candidate inspection and never overwrites a late ignored file', async () => {
  const { main, git, service, start, prepare, confirm } = await fixture(2)
  const name = 'result.ignored'
  fs.writeFileSync(path.join(main, name), 'tracked on next candidate')
  await git(['add', '-f', '--', name])
  await git(['commit', '-qm', 'track result'])
  await git(['commit', '--allow-empty', '-qm', 'bad'])
  const first = await confirm(await service.prepare(start))
  const file = path.join(first.path, name)
  const commands = service.repository.commands
  const read = commands.runCapturingOutput.bind(commands)
  const write = commands.run.bind(commands)
  const inject = () => fs.writeFileSync(file, 'local output', { flag: 'wx' })
  const execute = plan => service.execute({ operationId: plan.operationId })
  const before = await prepare('mark', 'good')
  commands.runCapturingOutput = request => {
    if (request.argv[0] === 'ls-tree') inject()
    return read(request)
  }
  expect((await execute(before.plan)).execution.rejected).toBe(true)
  expect(fs.readFileSync(file, 'utf8')).toBe('local output')
  commands.runCapturingOutput = read
  fs.unlinkSync(file)
  const late = await prepare('mark', 'good')
  commands.run = request => { inject(); return write(request) }
  expect((await execute(late.plan)).ok).toBe(false)
  expect(fs.readFileSync(file, 'utf8')).toBe('local output')
  expect(await git(['rev-parse', 'HEAD'], first.path)).toBe(first.checkout)
  expect(service.status()).toEqual(first)
}, 120000)
