const fs = require('node:fs')
const path = require('node:path')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')

let repo
let manager
let request

beforeEach(async () => {
  repo = temporaryWorktrees()
  await repo.init()
  manager = repo.service()
  request = { kind: 'create', parent: repo.directory, name: 'Fix [合同] #23', branch: 'team/合同-23', base: 'HEAD' }
})
afterEach(() => repo.cleanup())

const target = () => path.join(request.parent, request.name)
const writes = () => manager.repository.commands.history().filter(record => record.source === 'user' && !record.rejected)
const plan = async (input = request) => {
  const result = await manager.prepare(input)
  expect(result.ok, result.reason).toBe(true)
  return result.plan
}
const snapshot = async () => Promise.all([
  repo.git(['rev-parse', 'HEAD']), repo.git(['branch', '--show-current']),
  repo.git(['status', '--porcelain=v1', '-z', '--untracked-files=all']),
  repo.git(['diff', '--cached']), repo.git(['diff']),
  fs.readFileSync(path.join(repo.main, 'local.txt'), 'utf8'),
])

it('creates a branch at the exact reviewed commit, preserving every part of the original dirty checkout', async () => {
  const file = path.join(repo.main, 'app.txt')
  fs.writeFileSync(file, 'staged\n')
  await repo.git(['add', '--', 'app.txt'])
  fs.appendFileSync(file, 'working\n')
  fs.writeFileSync(path.join(repo.main, 'local.txt'), 'private')
  const before = await snapshot()
  const preview = await plan()
  expect(writes()).toEqual([])
  expect(fs.existsSync(target())).toBe(false)
  expect(preview).toMatchObject({ path: target(), branch: request.branch, base: 'HEAD', head: before[0] })
  expect(preview.displayCommand).toContain('git worktree add')
  expect(preview.argv).toEqual(['worktree', 'add', '--quiet', '--no-track', '-b', request.branch, '--', target(), before[0]])
  const { operationId } = preview
  // The response object is not the plan retained in main.
  preview.argv.push('--force')
  const result = await manager.execute({ operationId })
  expect(result.ok, result.reason).toBe(true)
  expect(result.execution.argv).not.toContain('--force')
  expect(result.execution.stderr).toBe('')
  expect(writes()).toHaveLength(1)
  expect(writes()[0]).toMatchObject({ operationId, cwd: repo.main, ok: true, displayCommand: preview.displayCommand })
  expect(await snapshot()).toEqual(before)
  expect(await repo.git(['rev-parse', 'HEAD'], target())).toBe(before[0])
  expect(await repo.git(['branch', '--show-current'], target())).toBe(request.branch)
  expect(fs.readFileSync(path.join(target(), 'app.txt'), 'utf8')).toBe('initial\n')
  expect(fs.existsSync(path.join(target(), 'local.txt'))).toBe(false)
  expect(await manager.execute({ operationId })).toMatchObject({ ok: false, execution: { rejected: true } })
  expect(writes()).toHaveLength(1)
})

it('uses the canonical spelling of a typed parent for preview, verification and open', async () => {
  const parent = process.platform === 'win32' ? repo.directory.toLowerCase() : repo.directory
  const preview = await plan({ ...request, parent })
  expect(preview.path).toBe(target())
  const result = await manager.execute({ operationId: preview.operationId })
  expect(result.ok, result.reason).toBe(true)
  expect(await manager.resolveOpen(preview.path)).toMatchObject({ ok: true, path: target() })
})

it('checks out an idle local branch and can create from a chosen local tip rather than the current HEAD', async () => {
  const first = await repo.git(['rev-parse', 'HEAD'])
  await repo.git(['branch', 'release/one'])
  await repo.git(['commit', '--allow-empty', '-qm', 'second'])
  const fromBranch = await plan({ ...request, base: 'release/one' })
  expect(fromBranch.head).toBe(first)
  expect((await manager.execute({ operationId: fromBranch.operationId })).ok).toBe(true)
  expect(await repo.git(['rev-parse', 'HEAD'], target())).toBe(first)
  const checkout = { kind: 'checkout', branch: 'release/one', parent: repo.directory, name: 'v1' }
  const existing = await plan(checkout)
  expect(existing.argv).not.toContain('-b')
  expect((await manager.execute({ operationId: existing.operationId })).ok).toBe(true)
  expect(await repo.git(['branch', '--show-current'], existing.path)).toBe(checkout.branch)
  expect(await manager.prepare({ ...checkout, name: 'other' })).toMatchObject({ ok: false, reason: expect.stringContaining('使用') })
  expect(writes()).toHaveLength(2)
})

it('rechecks the parent directory identity and a destination that was created after preview, including empty folders', async () => {
  const initial = await plan()
  fs.mkdirSync(target())
  const result = await manager.execute({ operationId: initial.operationId })
  expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('已存在'), execution: { rejected: true } })
  expect(fs.readdirSync(target())).toEqual([])
  request.parent = path.join(repo.directory, 'container')
  fs.mkdirSync(request.parent)
  const second = await plan()
  fs.renameSync(request.parent, path.join(repo.directory, 'former'))
  fs.mkdirSync(request.parent)
  expect((await manager.execute({ operationId: second.operationId })).ok).toBe(false)
  expect(fs.existsSync(target())).toBe(false)
  expect(writes()).toEqual([])
})

it('rejects an expired, altered or already-consumed plan and a moved starting branch without creating the destination', async () => {
  let time = 0
  manager.now = () => time
  const first = await plan()
  time += 5 * 60 * 1000
  expect((await manager.execute({ operationId: first.operationId })).ok).toBe(false)
  const second = await plan()
  expect((await manager.execute({ operationId: second.operationId, argv: ['worktree', 'prune'] })).ok).toBe(false)
  expect((await manager.execute({ operationId: second.operationId })).ok).toBe(false)
  await repo.git(['branch', 'base'])
  const original = await repo.git(['rev-parse', 'HEAD'])
  await repo.git(['commit', '-qm', 'advance', '--allow-empty'])
  const third = await plan({ ...request, base: 'base' })
  expect(third.head).toBe(original)
  await repo.git(['branch', '-f', 'base', 'HEAD'])
  expect(await manager.execute({ operationId: third.operationId })).toMatchObject({ ok: false, execution: { rejected: true } })
  expect(writes()).toEqual([])
  expect(fs.existsSync(target())).toBe(false)
})

it('rejects existing, nested, linked, invalid and ambiguous destinations or branch names before any write', async () => {
  const inner = path.join(repo.main, 'src')
  fs.mkdirSync(inner)
  const link = path.join(repo.directory, 'alias')
  fs.symlinkSync(inner, link, 'junction')
  const foreign = path.join(repo.directory, 'foreign')
  fs.mkdirSync(foreign)
  await repo.git(['init', '-q', '-b', 'main'], foreign)
  await repo.git(['branch', 'busy'])
  await repo.git(['tag', 'busy'])
  const paths = [
    { name: 'app' }, { parent: inner }, { parent: foreign }, { parent: link },
    { branch: 'bad..branch' }, { branch: 'busy/sub' }, { base: 'unknown' },
    { branch: '@{-1}' }, { branch: '--force' }, { branch: 'HEAD' },
  ]
  for (const changes of paths) {
    const result = await manager.prepare({ ...request, ...changes })
    expect(result.ok, JSON.stringify(changes)).toBe(false)
  }
  expect((await manager.prepare({ kind: 'checkout', branch: 'busy', parent: repo.directory, name: 'ambiguous' })).ok).toBe(false)
  expect(writes()).toEqual([])
  expect(fs.existsSync(target())).toBe(false)
}, 30_000)

it('does not retry a failed post-checkout hook, delete a partial checkout or report a successful command as a failure to execute', async () => {
  const hooks = path.join(repo.directory, 'hooks')
  fs.mkdirSync(hooks)
  fs.writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\necho keep > leftover.txt\nexit 1\n', { mode: 0o755 })
  await repo.git(['config', 'core.hooksPath', hooks.replace(/\\/g, '/')])
  const preview = await plan()
  const failed = await manager.execute({ operationId: preview.operationId })
  expect(failed).toMatchObject({ ok: false, execution: { ok: false, operationId: preview.operationId } })
  expect(fs.readFileSync(path.join(target(), 'leftover.txt'), 'utf8').trim()).toBe('keep')
  expect(writes()).toHaveLength(1)
  await repo.git(['config', '--unset', 'core.hooksPath'])
  const next = await plan({ ...request, name: 'newer', branch: 'newer' })
  vi.spyOn(manager, 'list').mockResolvedValueOnce({ ok: false, trees: [], branches: [] })
  const result = await manager.execute({ operationId: next.operationId })
  expect(result).toMatchObject({ ok: false, execution: { ok: true }, reason: expect.stringContaining('避免重复执行') })
  expect(await repo.git(['branch', '--show-current'], next.path)).toBe('newer')
  expect(writes()).toHaveLength(2)
  expect((await manager.execute({ operationId: next.operationId })).ok).toBe(false)
  expect(writes()).toHaveLength(2)
})
