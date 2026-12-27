const fs = require('node:fs')
const path = require('node:path')
const { reviewRepo, reviewServices, theme } = require('../support/review-repo.cjs')

const choices = [{ kind: 'ours' }, { kind: 'theirs' }]
async function ready(repo, decisions = choices) {
  const view = await repo.editor.read({ path: repo.name })
  expect(view.ok, view.reason).toBe(true)
  const result = await repo.editor.prepare({ path: repo.name, snapshot: view.snapshot, choices: decisions })
  expect(result.ok, result.reason).toBe(true)
  return result.plan
}

describe('three-way editor in a real worktree', () => {
  let repo
  afterEach(() => { vi.restoreAllMocks(); repo?.cleanup(); repo = null })

  it('writes the reviewed CRLF file with no final newline without staging or retaining content', async () => {
    repo = await reviewRepo()
    const { editor, git, read, name, neighbor, commands } = repo
    const before = read(name)
    const unmerged = await git(['ls-files', '-u', '-z'])
    expect((await repo.repository.state()).files).toEqual([
      expect.objectContaining({ path: name, status: 'conflicted', area: 'unstaged' }),
    ])
    expect((await repo.repository.stageAll()).rejected).toBe(true)
    expect((await repo.repository.stageSelected([name])).ok).toBe(false)
    expect((await repo.repository.unstageAll()).rejected).toBe(true)
    expect((await repo.repository.commit('do not commit')).rejected).toBe(true)
    const view = await editor.read({ path: name })
    expect(view).toMatchObject({ ok: true, operation: 'merge', blocks: [
      { ours: "  accent: 'violet',\r\n", theirs: "  accent: 'teal',\r\n", ancestor: "  accent: 'blue',\r\n" },
      { ours: '  fontSize: 13,\r\n', theirs: '  fontSize: 14,\r\n' },
    ] })
    const manual = "  accent: '青色-private',"
    const plan = await ready(repo, [{ kind: 'manual', text: manual }, choices[1]])
    expect(plan.text).toBe(theme('青色-private', 14))
    expect(read(name)).toBe(before)
    const output = plan.text
    plan.text = 'forged'
    const result = await editor.execute(plan.operationId)
    expect(result).toMatchObject({ ok: true, record: {
      target: name, operationId: plan.operationId, argv: [], exitCode: null, source: 'user',
    } })
    expect(read(name)).toBe(output)
    expect(read(neighbor)).toBe('unchanged\n')
    expect(await git(['ls-files', '-u', '-z'])).toBe(unmerged)
    expect((await editor.execute(plan.operationId)).ok).toBe(false)
    expect(JSON.stringify(commands.history())).not.toMatch(/accent:|青色-private|fontSize:|<<<<<<<|teal|violet/)
    expect((await repo.repository.stage(name)).ok).toBe(true)
    expect(await git(['ls-files', '-u'])).toBe('')
    expect(await git(['show', ':' + name])).toBe(output)
    expect((await repo.repository.diff({ path: name, area: 'staged' })).stdout).toContain('青色-private')
    expect(JSON.stringify(commands.history())).not.toContain('青色-private')
    const reopened = reviewServices(repo.main)
    expect((await reopened.repository.diff({ path: name, area: 'staged' })).stdout).toContain('青色-private')
    expect(JSON.stringify(reopened.commands.history())).not.toContain('青色-private')
    expect(reopened.commands.history().find(entry => entry.intent === 'Read file diff'))
      .toMatchObject({ outputRetained: false, stdout: '' })
    expect(fs.readdirSync(repo.absolute('src')).sort()).toEqual(['theme1.ts', 'theme[1].ts'])
  })

  it('isolates conflict writes and recovery across linked worktrees after a restart', async () => {
    repo = await reviewRepo({ operation: null, style: 'zdiff3' })
    const { git, name, original } = repo
    const linked = await repo.add('feature/linked', '工作区 [2]')
    const { commands, editor, repository } = reviewServices(linked)
    const stop = await commands.run({
      cwd: linked, source: 'user', argv: ['cherry-pick', 'topic'], intent: 'Start a linked cherry-pick',
    })
    expect(stop.ok).toBe(false)
    const plan = await ready({ editor, name }, [{ kind: 'theirs' }, { kind: 'manual', text: '  fontSize: 22,' }])
    expect((await repo.editor.execute(plan.operationId)).ok).toBe(false)
    expect((await editor.execute(plan.operationId)).ok).toBe(true)
    expect(await git(['ls-files', '-u'], linked)).toContain(name)
    expect((await repository.stage(name)).ok).toBe(true)

    const { merge } = reviewServices(linked)
    expect((await merge.conflicts()).recovery.availability.continue).toBe(true)
    const resume = await merge.recovery.prepare({ kind: 'cherry-pick', action: 'continue' })
    expect(resume.ok, resume.reason).toBe(true)
    const id = resume.plan.operationId
    expect((await repo.merge.recovery.execute(id)).ok).toBe(false)
    expect((await merge.recovery.execute(id)).ok).toBe(true)
    expect(await git(['show', 'HEAD:' + name], linked)).toBe(theme('teal', 22))
    expect(await git(['status', '--porcelain'], linked)).toBe('')
    expect(await git(['rev-parse', 'HEAD'])).toBe(original)
    expect(await git(['status', '--porcelain'])).toBe('')
  })

  it('rejects equal-length edits before and after preview and makes cancellation final', async () => {
    repo = await reviewRepo({ style: 'merge' })
    const { editor, name, read, write } = repo
    const view = await editor.read({ path: name })
    const next = read(name).replace('paper', 'white')
    write(name, next)
    expect((await editor.prepare({ path: name, snapshot: view.snapshot, choices })).ok).toBe(false)
    const first = await ready(repo)
    expect(editor.cancel(first.operationId)).toBe(true)
    expect(repo.commands.history().some(entry => entry.operationId === first.operationId)).toBe(false)
    expect((await editor.execute(first.operationId)).ok).toBe(false)
    const second = await ready(repo)
    write(name, next.replace('white', 'black'))
    const result = await editor.execute(second.operationId)
    expect(result).toMatchObject({ ok: false, blocked: true, record: { rejected: true, operationId: second.operationId } })
    expect(read(name)).toBe(next.replace('white', 'black'))
    expect((await editor.execute(second.operationId)).ok).toBe(false)
  })

  it('rejects switched worktrees, lost operation metadata and already staged paths', async () => {
    repo = await reviewRepo()
    const { editor, name, absolute, read, write, git } = repo
    const original = read(name)
    const plan = await ready(repo)
    const other = reviewServices(await repo.add())
    expect((await other.editor.execute(plan.operationId)).ok).toBe(false)
    expect(fs.existsSync(absolute('.git/index.lock'))).toBe(false)
    const marker = read('.git/MERGE_HEAD')
    write('.git/MERGE_HEAD', repo.original + '\n')
    expect((await editor.execute(plan.operationId)).ok).toBe(false)
    write('.git/MERGE_HEAD', marker)
    const second = await ready(repo)
    await git(['--literal-pathspecs', 'add', '--', name])
    expect((await editor.execute(second.operationId)).ok).toBe(false)
    expect(read(name)).toBe(original)
  })

  it('blocks locked indexes, binary blobs, unsupported drivers, unsafe paths and truncated reads', async () => {
    repo = await reviewRepo({ binary: true })
    const { editor, name, commands, write, read } = repo
    for (const file of ['icons.bin', '../outside', '.git/HEAD', 'src/../x', 'C:/x', 'src/other.ts', 'src/theme1.ts', 'src/demo:stream']) {
      expect((await editor.read({ path: file })).ok, file).toBe(false)
    }
    const plan = await ready(repo)
    write('.git/index.lock', 'in use')
    expect((await editor.execute(plan.operationId)).ok).toBe(false)
    expect(read('.git/index.lock')).toBe('in use')
    fs.unlinkSync(repo.absolute('.git/index.lock'))
    write('.gitattributes', '*.ts filter=special\n')
    expect((await editor.read({ path: name })).ok).toBe(false)
    write('.gitattributes', '')
    const run = commands.runCapturingOutput.bind(commands)
    vi.spyOn(commands, 'runCapturingOutput').mockImplementation(async input => {
      const result = await run(input)
      return input.argv.includes('ls-files') ? { ...result, record: { ...result.record, outputTruncated: true } } : result
    })
    expect((await editor.read({ path: name })).ok).toBe(false)
  })

  it('holds the index lock until sibling Git reads settle after a truncated response', async () => {
    repo = await reviewRepo()
    const { editor, commands, absolute, name, read, original } = repo
    const plan = await ready(repo)
    const before = read(name)
    const lock = absolute('.git/index.lock')
    const attributes = Promise.withResolvers()
    vi.spyOn(commands, 'runCapturingOutput').mockImplementation(async ({ argv }) => {
      if (argv.includes('check-attr')) return attributes.promise
      if (argv.includes('ls-files')) return { record: { ok: true, outputTruncated: true }, stdout: '' }
      return { record: { ok: true }, stdout: original + '\n' }
    })
    const writing = editor.execute(plan.operationId)
    // Let the truncated read reject while the attribute check is still pending.
    await new Promise(resolve => setImmediate(resolve))
    const held = fs.existsSync(lock)
    attributes.resolve({ record: { ok: true }, stdout: '' })
    expect(await writing).toMatchObject({ ok: false, blocked: true, record: { rejected: true } })
    expect(held).toBe(true)
    expect(fs.existsSync(lock)).toBe(false)
    expect(read(name)).toBe(before)
  })

  it('keeps a competing index lock when it replaces our own lock during verification', async () => {
    repo = await reviewRepo()
    const { absolute, editor, read, write, name } = repo
    const plan = await ready(repo)
    const original = read(name)
    const inspect = editor.inspect.bind(editor)
    const lock = '.git/index.lock'
    vi.spyOn(editor, 'inspect').mockImplementationOnce(async file => {
      const state = await inspect(file)
      fs.renameSync(absolute(lock), absolute('.git/previous.lock'))
      write(lock, '')
      return state
    })
    const result = await editor.execute(plan.operationId)
    expect(result).toMatchObject({ ok: false, blocked: true, record: { rejected: true } })
    expect(read(lock)).toBe('')
    expect(read(name)).toBe(original)
  })

  it('rejects replaced files with identical bytes and parent junctions', async () => {
    repo = await reviewRepo()
    const { name, editor, absolute, read, write } = repo
    const before = read(name)
    const plan = await ready(repo)
    fs.renameSync(absolute(name), absolute('old'))
    write(name, before)
    expect((await editor.execute(plan.operationId)).ok).toBe(false)
    const next = await ready(repo)
    const external = path.join(repo.directory, 'outside')
    fs.renameSync(absolute('src'), external)
    fs.symlinkSync(external, absolute('src'), 'junction')
    expect((await editor.execute(next.operationId)).ok).toBe(false)
    expect(read(name)).toBe(before)
    fs.unlinkSync(absolute('src'))
  })

  it('restores the original after a publish error and preserves both writers during a race', async () => {
    repo = await reviewRepo()
    const { editor, name, read, write, absolute } = repo
    const original = read(name)
    const link = fs.linkSync
    let compete = false
    vi.spyOn(fs, 'linkSync').mockImplementation((source, dest) => {
      if (dest === absolute(name) && path.basename(source) === 'result') {
        if (compete) write(name, 'external writer')
        throw new Error('simulated publish failure')
      }
      return link(source, dest)
    })
    expect((await editor.execute((await ready(repo)).operationId)).ok).toBe(false)
    expect(read(name)).toBe(original)
    compete = true
    const failure = await editor.execute((await ready(repo)).operationId)
    expect(failure).toMatchObject({ ok: false, uncertain: true })
    expect(read(name)).toBe('external writer')
    expect(fs.readFileSync(failure.backup, 'utf8')).toBe(original)
    expect(fs.existsSync(absolute('.git/index.lock'))).toBe(false)
  })
})
