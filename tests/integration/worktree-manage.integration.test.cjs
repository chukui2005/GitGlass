const fs = require('node:fs')
const path = require('node:path')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')

let repo
let root
let service
let remove
let admin

beforeEach(async () => {
  repo = temporaryWorktrees()
  await repo.init()
  root = await repo.add('fix/页面', 'fix [页面] & v2')
  service = repo.service()
  remove = { kind: 'remove', path: root }
  admin = await repo.git(['rev-parse', '--absolute-git-dir'], root)
})
afterEach(() => repo.cleanup())

const preview = async (input = remove) => {
  const result = await service.prepare(input)
  expect(result.ok, result.reason).toBe(true)
  return result.plan
}
const confirm = (plan, confirmation = 'fix/页面') => service.execute({ operationId: plan.operationId, confirmation })
const writes = () => service.repository.commands.history().filter(record => record.source === 'user' && !record.rejected)
const refuse = async (input = remove) => {
  const result = await service.prepare(input)
  expect(result).toMatchObject({ ok: false, plan: null, reason: expect.any(String) })
  expect(fs.existsSync(root)).toBe(true)
  return result.reason
}

it('locks and unlocks a dirty extra worktree, preserving files and showing the exact reason', async () => {
  fs.writeFileSync(path.join(root, 'app.txt'), 'private\n')
  const input = { kind: 'lock', path: root, reason: '离线笔记本' }
  const lock = await preview(input)
  expect(lock.argv).toEqual(['worktree', 'lock', '--reason', input.reason, '--', root])
  const locked = await service.execute({ operationId: lock.operationId })
  expect(locked.ok, locked.reason).toBe(true)
  expect(locked.inventory.trees.find(tree => tree.path === root)).toMatchObject({ locked: true, lockReason: input.reason })
  expect(await refuse()).toContain('锁定')
  await refuse(input)
  const unlock = await preview({ kind: 'unlock', path: root })
  expect(unlock.lockReason).toBe(input.reason)
  const unlocked = await service.execute({ operationId: unlock.operationId })
  expect(unlocked.ok, unlocked.reason).toBe(true)
  expect(unlocked.inventory.trees.find(tree => tree.path === root).locked).toBe(false)
  expect(fs.readFileSync(path.join(root, 'app.txt'), 'utf8')).toBe('private\n')
  expect(writes().map(record => record.intent)).toEqual(['Unlock worktree', 'Lock worktree'])
  await refuse()
})

it('only removes an unopened, clean linked directory after exact branch confirmation and keeps the branch, original index and sibling', async () => {
  const sibling = await repo.add('other')
  const oid = await repo.git(['rev-parse', 'HEAD'], root)
  fs.writeFileSync(path.join(repo.main, 'app.txt'), 'pending\n')
  await repo.git(['add', '--', 'app.txt'])
  const staged = await repo.git(['diff', '--cached'])
  const wrong = await preview()
  expect(wrong.argv).toEqual(['worktree', 'remove', '--', root])
  expect((await confirm(wrong, 'fix/页面 ')).ok).toBe(false)
  expect((await confirm(wrong)).ok).toBe(false)
  expect(fs.existsSync(root)).toBe(true)
  const valid = await preview()
  const result = await confirm(valid)
  expect(result.ok, result.reason).toBe(true)
  expect(result.execution.operationId).toBe(valid.operationId)
  expect(result.removedPath).toBe(root)
  expect(fs.existsSync(root)).toBe(false)
  expect(fs.existsSync(sibling)).toBe(true)
  expect(await repo.git(['rev-parse', 'refs/heads/fix/页面'])).toBe(oid)
  expect(await repo.git(['diff', '--cached'])).toBe(staged)
  expect(writes()).toHaveLength(1)
  expect(writes()[0].argv).toEqual(['git', ...valid.argv])
  expect(result.inventory.branches.find(branch => branch.name === 'fix/页面').occupied).toEqual([])
})

it('blocks the main, current, detached, unavailable and open trees and rechecks newly opened tabs', async () => {
  await refuse({ kind: 'lock', path: repo.main, reason: '' })
  await refuse({ kind: 'remove', path: repo.main })
  const fromCurrent = repo.service(root)
  expect((await fromCurrent.prepare(remove)).ok).toBe(false)
  const detached = await repo.add('')
  await refuse({ kind: 'remove', path: detached })
  await refuse({ kind: 'remove', path: root + path.sep + '..' })
  const plan = await preview()
  repo.open.add(root)
  expect(await refuse()).toContain('打开')
  expect((await confirm(plan)).ok).toBe(false)
  repo.open.delete(root)
  fs.renameSync(root, path.join(repo.directory, 'offline'))
  expect((await service.prepare(remove)).ok).toBe(false)
  expect(writes()).toHaveLength(0)
})

it('does not remove local data, including ignored files and untracked empty directories that native Git can miss', async () => {
  const app = path.join(root, 'app.txt')
  fs.writeFileSync(app, 'changed\n')
  await refuse()
  await repo.git(['add', '--', 'app.txt'], root)
  await refuse()
  await repo.git(['restore', '--staged', '--worktree', '--', 'app.txt'], root)
  const untracked = path.join(root, 'private notes.md')
  fs.writeFileSync(untracked, 'stay')
  await refuse()
  fs.renameSync(untracked, path.join(repo.directory, 'private notes.md'))
  const empty = path.join(root, 'empty')
  fs.mkdirSync(empty)
  await refuse()
  fs.renameSync(empty, path.join(repo.directory, 'formerly empty'))
  const valid = await preview()
  const ignored = path.join(root, 'cache', 'secret')
  fs.mkdirSync(path.dirname(ignored))
  fs.writeFileSync(ignored, 'preserve')
  expect(await repo.git(['status', '--porcelain'], root)).toBe('')
  expect((await confirm(valid)).ok).toBe(false)
  await refuse()
  expect(fs.readFileSync(ignored, 'utf8')).toBe('preserve')
  expect(writes()).toHaveLength(0)
}, 30_000)

it('rejects a copied tree, a changed branch and a new lock even when the same path still exists', async () => {
  const plan = await preview()
  const original = path.join(repo.directory, 'saved')
  fs.renameSync(root, original)
  fs.cpSync(original, root, { recursive: true })
  expect((await confirm(plan)).ok).toBe(false)
  const onBranch = await preview()
  await repo.git(['switch', '-qc', 'elsewhere'], root)
  expect((await confirm(onBranch)).ok).toBe(false)
  const unlocked = await preview()
  await repo.git(['worktree', 'lock', '--', root])
  expect((await confirm(unlocked, 'elsewhere')).ok).toBe(false)
  expect(fs.existsSync(root)).toBe(true)
  expect(writes()).toEqual([])
}, 30_000)

it('detects ongoing operations, index locks, special flags, hidden edits and custom content filters', async () => {
  for (const marker of ['MERGE_HEAD', 'BISECT_LOG', 'index.lock']) {
    const file = path.join(admin, marker)
    fs.writeFileSync(file, 'pending')
    expect(await refuse()).toContain('未完成')
    fs.unlinkSync(file)
  }
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    await repo.git(['update-index', '--' + flag, '--', 'app.txt'], root)
    expect(await refuse()).toContain('特殊索引')
    await repo.git(['update-index', '--no-' + flag, '--', 'app.txt'], root)
  }
  const stamp = new Date('2020-01-01T00:00:00.000Z')
  const file = path.join(root, 'app.txt')
  fs.utimesSync(file, stamp, stamp)
  await repo.git(['update-index', '--refresh'], root)
  fs.writeFileSync(file, 'changed\n')
  fs.utimesSync(file, stamp, stamp)
  expect(await refuse()).toContain('有改动')
  expect(fs.readFileSync(file, 'utf8')).toBe('changed\n')
  fs.writeFileSync(file, 'initial\n')
  fs.writeFileSync(path.join(repo.main, '.git', 'info', 'attributes'), 'app.txt filter=custom\n')
  expect(await refuse()).toContain('过滤器')
  expect(writes()).toEqual([])
}, 30_000)

it('will not remove an attached tree when an external process changes the index during the final checks', async () => {
  const plan = await preview()
  const commands = service.repository.commands
  const original = commands.runCapturingOutput.bind(commands)
  let changed = false
  vi.spyOn(commands, 'runCapturingOutput').mockImplementation(async request => {
    if (!changed && request.intent === 'Check worktree for local data') {
      changed = true
      fs.writeFileSync(path.join(root, 'late.ignored'), 'late')
    }
    return original(request)
  })
  expect((await confirm(plan)).ok).toBe(false)
  expect(changed).toBe(true)
  expect(fs.existsSync(path.join(root, 'late.ignored'))).toBe(true)
  expect(writes()).toEqual([])
})
