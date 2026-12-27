const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')
const { RepositoryContext } = require('../../electron/repository-context.cjs')

let sandbox
let first
let second
let context
let visited
let remembered

function services(root) {
  const commandService = new GitCommandService()
  return { commandService, repository: new RepositoryService(commandService, () => root) }
}

async function fixture(group) {
  const root = path.join(sandbox, group, 'sample')
  fs.mkdirSync(root, { recursive: true })
  const { repository } = services(root)
  const init = await repository.run(['init', '-b', 'main'], 'Initialize test repository')
  expect(init.ok).toBe(true)
  fs.writeFileSync(path.join(root, 'notes.txt'), group)
  return fs.realpathSync.native(root)
}

beforeEach(async () => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-workspace-context-'))
  ;[first, second] = await Promise.all([fixture('A'), fixture('B')])
  visited = []
  remembered = []
  context = new RepositoryContext({
    createServices: services,
    onActivate: (root) => visited.push(root),
    remember: (root) => remembered.push(root),
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(sandbox, { recursive: true, force: true })
})

it('hands the validated startup read to one mount and expires it on a change or switch', async () => {
  const opened = await context.open(first, { startup: true })
  expect(context.takeInitialRead()).toBe(opened.state)
  expect(context.takeInitialRead()).toBeNull()
  await context.open(first, { startup: true })
  context.invalidateInitialRead()
  expect(context.takeInitialRead()).toBeNull()
  await context.open(first, { startup: true })
  await context.open(second)
  expect(context.takeInitialRead()).toBeNull()
  await context.open(first, { startup: true })
  fs.renameSync(path.join(first, '.git'), path.join(first, 'moved-admin'))
  expect(context.takeInitialRead()).toBeNull()
})

it('avoids a second status for the sidebar but still validates a remote action with fresh Git state', async () => {
  await context.open(first)
  const { repository, commandService } = context.active
  const statusCount = () => commandService.history().filter(record => record.intent === 'Read working tree status').length
  expect(statusCount()).toBe(1)
  expect(await repository.remoteSummary()).toMatchObject({ ok: true, state: null, remotes: [] })
  expect(statusCount()).toBe(1)
  fs.writeFileSync(path.join(first, 'later.txt'), 'new')
  const plan = await repository.prepareRemote('pull')
  expect(statusCount()).toBe(2)
  expect(plan.blocked).toBe(true)
  expect(plan.overview.state.files.some(file => file.path === 'later.txt')).toBe(true)
})

it('isolates the selected worktree and index from the launching process while allowing an explicit scratch index', async () => {
  const gitDir = path.join(first, '.git')
  vi.stubEnv('GIT_DIR', gitDir)
  vi.stubEnv('GIT_COMMON_DIR', gitDir)
  vi.stubEnv('GIT_WORK_TREE', first)
  vi.stubEnv('GIT_INDEX_FILE', path.join(gitDir, 'index'))
  vi.stubEnv('GIT_CONFIG_COUNT', '1')
  vi.stubEnv('GIT_CONFIG_KEY_0', 'core.worktree')
  vi.stubEnv('GIT_CONFIG_VALUE_0', first)
  expect(await context.open(second)).toMatchObject({ ok: true, path: second })
  const { repository } = context.active
  const scratch = path.join(sandbox, 'scratch-index')
  const copy = await repository.commands.run({
    cwd: second, argv: ['add', '--', 'notes.txt'], intent: 'Stage in a temporary index', source: 'background',
    env: { GIT_INDEX_FILE: scratch },
  })
  expect(copy.ok).toBe(true)
  expect(fs.existsSync(scratch)).toBe(true)
  expect(fs.existsSync(path.join(second, '.git', 'index'))).toBe(false)
  const result = await context.run(context.generation, true, scope => scope.repository.stage('notes.txt'))
  expect(result.ok).toBe(true)
  expect(fs.existsSync(path.join(second, '.git', 'index'))).toBe(true)
  expect(fs.existsSync(path.join(first, '.git', 'index'))).toBe(false)
  expect(process.env.GIT_DIR).toBe(gitDir)
  vi.unstubAllEnvs()
  expect((await repository.run(['show', ':notes.txt'], 'Check staged content')).stdout).toBe('B')
})

it('binds late reads to the original root and rejects an old writer even after an A-B-A round trip', async () => {
  expect(await context.open(first)).toMatchObject({ ok: true, path: first })
  const initial = context.generation
  let finish
  const slow = context.run(initial, false, async ({ repository }) => {
    await new Promise((resolve) => { finish = resolve })
    return repository.state()
  })
  expect(await context.run(initial, true, () => context.open(second))).toMatchObject({ ok: true, path: second })
  finish()
  expect(await slow).toMatchObject({ ok: true, path: first })
  const staleWrite = () => context.run(initial, true, ({ repository }) => repository.stage('notes.txt'))
  await expect(staleWrite()).rejects.toThrow('仓库已切换')
  expect(await context.active.repository.state()).toMatchObject({ path: second, files: [{ area: 'unstaged' }] })
  await context.run(context.generation, true, () => context.open(first))
  await expect(staleWrite()).rejects.toThrow('仓库已切换')
  expect(await context.active.repository.state()).toMatchObject({ path: first, files: [{ area: 'unstaged' }] })
  expect(visited).toEqual([first, second, first])
})

it('does not change the active repository on missing, nested or unreadable roots', async () => {
  await context.open(first)
  const before = context.active
  const child = path.join(second, 'inner')
  fs.mkdirSync(child)
  expect((await context.open(child, { requireRoot: true })).ok).toBe(false)
  expect((await context.open(path.join(second, 'missing'))).ok).toBe(false)
  fs.writeFileSync(path.join(second, '.git', 'index'), 'invalid index')
  expect(await context.open(second)).toMatchObject({ ok: false, state: { ok: false } })
  expect(context.active).toBe(before)
  expect(remembered).toEqual([first])
  expect(visited).toEqual([first])
  expect(context.generation).toBe(1)
  context.clear()
  expect(context.active.repository.cwd).toBeNull()
  expect(context.generation).toBe(2)
})

it('consumes a closing tab’s pending restart data only when its successor is ready', async () => {
  await context.open(first)
  const before = context.active
  const calls = []
  const beforeActivate = () => calls.push(context.active.repository.cwd)
  const invalid = await context.open(path.join(second, 'missing'), { beforeActivate })
  expect(invalid.ok).toBe(false)
  expect(calls).toEqual([])
  await expect(context.open(second, { beforeActivate: () => { throw new Error('read-only') } })).rejects.toThrow('read-only')
  expect(context.active).toBe(before)
  expect((await context.open(second, { beforeActivate })).ok).toBe(true)
  expect(calls).toEqual([first])
  expect(context.active.repository.cwd).toBe(second)
})

it('keeps writes and activations mutually exclusive and releases the lock after errors', async () => {
  await context.open(first)
  let release
  const busy = context.run(1, true, () => new Promise((resolve) => { release = resolve }))
  await expect(context.run(1, true, () => context.open(second))).rejects.toThrow('尚未完成')
  await expect(context.run(1, true, ({ repository }) => repository.stage('notes.txt'))).rejects.toThrow('尚未完成')
  release()
  await busy
  await expect(context.run(1, true, () => { throw new Error('failed') })).rejects.toThrow('failed')
  expect(await context.run(1, true, () => context.open(second))).toMatchObject({ ok: true, path: second })
})

it('cannot stage into an enclosing repository when a nested .git disappears or the selected root is replaced', async () => {
  const nested = path.join(first, 'embedded')
  fs.mkdirSync(nested)
  const bootstrap = services(nested).repository
  await bootstrap.run(['init', '-b', 'main'], 'Initialize nested checkout')
  fs.writeFileSync(path.join(nested, 'notes.txt'), 'nested')
  const inner = path.join(nested, 'src')
  fs.mkdirSync(inner)
  expect(await context.open(inner)).toMatchObject({ ok: true, path: nested })
  const original = context.active.repository
  const marker = path.join(nested, '.git')
  fs.renameSync(marker, path.join(sandbox, 'removed-marker'))
  expect(await original.stage('notes.txt')).toMatchObject({ ok: false, rejected: true })
  expect(fs.existsSync(path.join(first, '.git', 'index'))).toBe(false)
  await bootstrap.run(['init', '-b', 'replacement'], 'Replace nested repository')
  expect(await original.stage('notes.txt')).toMatchObject({ ok: false, rejected: true })
  expect(fs.existsSync(path.join(marker, 'index'))).toBe(false)
  expect(await context.open(nested, { requireRoot: true })).toMatchObject({ ok: false, changedRoot: true })
  // A fresh session with no saved draft can explicitly open the new checkout.
  const fresh = new RepositoryContext({ createServices: services })
  expect(await fresh.open(nested, { requireRoot: true })).toMatchObject({ ok: true, path: nested })
  expect((await fresh.active.repository.stage('notes.txt')).ok).toBe(true)
  expect(fs.existsSync(path.join(first, '.git', 'index'))).toBe(false)
  expect(fs.existsSync(path.join(marker, 'index'))).toBe(true)
})

it('keeps the active watcher and generation on failed close, then skips the replaced and missing neighbours', async () => {
  await context.open(second)
  await context.open(first)
  const scope = context.active
  const generation = context.generation
  const old = path.join(sandbox, 'offline')
  fs.renameSync(second, old)
  const replacement = await fixture('B')
  expect(replacement).toBe(second)
  const missing = path.join(sandbox, 'missing')
  const before = vi.fn()
  expect(await context.open(second)).toMatchObject({ ok: false, changedRoot: true })
  expect(await context.closeActive([missing, first, second], before)).toMatchObject({ ok: false })
  expect(before).not.toHaveBeenCalled()
  expect(context.active).toBe(scope)
  expect(context.generation).toBe(generation)
  expect(visited).toEqual([second, first])
  expect(remembered).toEqual([second, first])
  const third = await fixture('C')
  expect(await context.closeActive([missing, first, second, third], before)).toMatchObject({ ok: true, path: third })
  expect(before).toHaveBeenCalledTimes(1)
  expect(context.active.repository.cwd).toBe(third)
  expect(visited).toEqual([second, first, third])
  expect(remembered).toEqual(visited)
  expect(fs.existsSync(path.join(replacement, '.git', 'index'))).toBe(false)
  fs.renameSync(replacement, path.join(sandbox, 'other'))
  fs.renameSync(old, second)
  expect(await context.open(second)).toMatchObject({ ok: true, path: second })
  expect(visited.at(-1)).toBe(second)
})

it('checks the exact directory after asynchronous validation even when the original path was unknown', async () => {
  await context.open(first)
  const validateRoot = async root => {
    fs.renameSync(root, path.join(sandbox, 'before-replace'))
    await fixture('B')
    return true
  }
  const beforeActivate = vi.fn()
  expect(await context.open(second, { validateRoot, beforeActivate })).toMatchObject({ ok: false, changedRoot: true })
  expect(beforeActivate).not.toHaveBeenCalled()
  expect(visited).toEqual([first])
  expect(remembered).toEqual([first])
  expect(context.identities.size).toBe(1)
})

it('rechecks target identity after its status read without replacing the existing services on failure', async () => {
  await context.open(first)
  const previous = context.active
  const validateRoot = vi.fn(async () => false)
  const response = await context.open(second, { requireRoot: true, validateRoot })
  expect(response.ok).toBe(false)
  expect(validateRoot).toHaveBeenCalledWith(second)
  expect(context.active).toBe(previous)
  expect(visited).toEqual([first])
})
