const fs = require('node:fs')
const { reviewRepo, reviewServices, theme } = require('../support/review-repo.cjs')

const resolved = theme('jade-private', 21)
describe('one-use recovery plans against real Git state', () => {
  let repo
  let service
  const start = async (operation, extra = false) => {
    repo = await reviewRepo({ operation, extra })
    service = repo.merge.recovery
  }
  const prepare = async action => {
    const kind = repo.repository.operationInProgress()
    const response = await service.prepare({ kind, action })
    expect(response.ok, response.reason).toBe(true)
    expect(response.plan.argv).toEqual([kind, '--' + action])
    return response.plan
  }
  const stage = async (result = resolved) => {
    repo.write(repo.name, result)
    await repo.git(['add', '--', repo.name])
  }
  const verifyRejected = async plan => {
    const before = await repo.git(['rev-parse', 'HEAD'])
    const result = await service.execute(plan.operationId)
    expect(result).toMatchObject({ ok: false, blocked: true, record: { rejected: true, argv: [], exitCode: null } })
    expect(await repo.git(['rev-parse', 'HEAD'])).toBe(before)
    expect(repo.commands.history().some(record => record.source === 'user' && !record.rejected)).toBe(false)
  }
  afterEach(() => { vi.restoreAllMocks(); repo?.cleanup(); repo = null })

  for (const kind of ['cherry-pick', 'rebase']) {
    it('continues ' + kind + ' only with a reviewed index and keeps the prepared subject', async () => {
      await start(kind)
      expect(await service.prepare({ kind, action: 'continue' })).toMatchObject({ ok: false, reason: expect.stringContaining('解决并暂存') })
      await stage()
      const plan = await prepare('continue')
      expect(plan).toMatchObject({
        operation: { staged: 1, kind }, changes: [{ path: repo.name, staged: true, conflict: false }],
        cwd: repo.main, displayCommand: 'git ' + kind + ' --continue',
      })
      expect(JSON.stringify(plan)).not.toContain('jade-private')
      const [result, duplicate] = await Promise.all([service.execute(plan.operationId), service.execute(plan.operationId)])
      expect(duplicate.blocked).toBe(true)
      expect(result, result.reason).toMatchObject({ ok: true, outcome: 'complete', execution: { ok: true, exitCode: 0, operationId: plan.operationId } })
      expect(await repo.git(['log', '-1', '--format=%s'])).toBe(kind === 'rebase' ? 'Adjust the desktop theme' : 'Use teal in the editor')
      expect(await repo.git(['rev-parse', 'HEAD^'])).toBe(kind === 'rebase' ? repo.topic : repo.original)
      expect(await repo.git(['branch', '--show-current'])).toBe('main')
      expect(await repo.git(['status', '--porcelain'])).toBe('')
      expect(repo.read(repo.name)).toBe(resolved)
      expect((await repo.merge.conflicts()).recovery).toBeNull()
      const writes = repo.commands.history().filter(row => row.source === 'user' && !row.rejected)
      expect(writes).toHaveLength(1)
      expect(writes[0]).toMatchObject({ argv: ['git', kind, '--continue'], cwd: repo.main, operationId: plan.operationId, exitCode: 0 })
      expect(JSON.stringify(repo.commands.history())).not.toContain('jade-private')
    })

    it.each(['skip', 'abort'])('executes a confirmed %s for ' + kind + ' while the index is unmerged', async action => {
      await start(kind)
      const before = repo.read(repo.name)
      const plan = await prepare(action)
      expect(plan.changes).toMatchObject([{ path: repo.name, staged: false, conflict: true }])
      expect(repo.read(repo.name)).toBe(before)
      const result = await service.execute(plan.operationId)
      const expected = action === 'skip' && kind === 'rebase' ? repo.topic : repo.original
      expect(result, result.reason).toMatchObject({ ok: true, outcome: 'complete', head: expected })
      expect(await repo.git(['rev-parse', 'HEAD'])).toBe(expected)
      expect(await repo.git(['branch', '--show-current'])).toBe('main')
      expect(await repo.git(['status', '--porcelain'])).toBe('')
      expect(repo.repository.operationInProgress()).toBeNull()
    })

    it('reports failure when another Git process locks the index during ' + kind + ' recovery', async () => {
      await start(kind)
      const plan = await prepare(kind === 'rebase' ? 'abort' : 'skip')
      const lock = repo.absolute('.git/index.lock')
      const original = repo.read(repo.name)
      const run = repo.commands.run.bind(repo.commands)
      // Git acquires its own lock after the last read. A refusal there leaves
      // the original conflict, not a stop at the next commit.
      vi.spyOn(repo.commands, 'run').mockImplementation(async request => {
        if (request.operationId !== plan.operationId) return run(request)
        fs.writeFileSync(lock, 'busy', { flag: 'wx' })
        try { return await run(request) } finally { fs.unlinkSync(lock) }
      })
      const result = await service.execute(plan.operationId)
      expect(result).toMatchObject({
        ok: false, outcome: 'failed', reason: expect.stringContaining('命令账本'),
        next: { kind, commit: plan.operation.commit, unmerged: 1 },
        execution: { ok: false, operationId: plan.operationId },
      })
      expect(repo.read(repo.name)).toBe(original)
      expect((await service.execute(plan.operationId)).blocked).toBe(true)
    })

    it('stops at the next ' + kind + ' conflict without automatically resolving it', async () => {
      await start(null, true)
      if (kind === 'cherry-pick') await repo.stop(['cherry-pick', 'topic~1', 'topic'])
      else {
        await repo.commit('crimson', 17, 'Another step')
        await repo.stop(['rebase', 'topic'])
      }
      await stage()
      const plan = await prepare('continue')
      expect(plan.operation.remaining).toBe(1)
      const result = await service.execute(plan.operationId)
      expect(result, result.reason).toMatchObject({
        ok: false, outcome: 'conflict', execution: { ok: false },
        next: { kind, unmerged: 1, remaining: 0, availability: { continue: false, abort: true } },
      })
      expect(result.next.commit).not.toBe(plan.operation.commit)
      expect((await repo.merge.conflicts()).unmergedCount).toBe(1)
      const abort = await prepare('abort')
      expect((await service.execute(abort.operationId)).head).toBe(plan.start)
    })
  }

  it('handles a resolved apply-backend rebase using the original message', async () => {
    await start(null)
    await repo.stop(['rebase', '--apply', 'topic'])
    await stage()
    const plan = await prepare('continue')
    expect((await service.execute(plan.operationId)).ok).toBe(true)
    expect(await repo.git(['log', '-1', '--format=%s'])).toBe('Adjust the desktop theme')
  })

  it.each(['cherry-pick', 'rebase'])('requires explicit confirmation to skip an empty %s', async kind => {
    await start(kind)
    await repo.git(['checkout', '--ours', '--', repo.name])
    await repo.git(['add', '--', repo.name])
    expect((await service.prepare({ kind, action: 'continue' })).reason).toContain('没有暂存')
    const before = await repo.git(['rev-parse', 'HEAD'])
    const plan = await prepare('skip')
    expect(plan.changes).toEqual([])
    expect(await service.execute(plan.operationId)).toMatchObject({ ok: true, head: before })
  })

  it('rejects same-length file edits, changed stages, a different message and expired confirmation', async () => {
    await start('cherry-pick')
    const conflict = await prepare('abort')
    const edit = repo.read(repo.name).replace('violet', 'orange')
    repo.write(repo.name, edit)
    await verifyRejected(conflict)
    expect(repo.read(repo.name)).toBe(edit)
    await stage()
    const first = await prepare('continue')
    await stage(resolved.replace('jade', 'lime'))
    await verifyRejected(first)
    const second = await prepare('continue')
    repo.write('.git/MERGE_MSG', 'Message was edited\n')
    await verifyRejected(second)
    const third = await prepare('continue')
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 310000)
    await verifyRejected(third)
  })

  it('rejects a late branch update, wrong action, unowned id, and an already cancelled plan', async () => {
    await start('rebase')
    const { main, git, topic } = repo
    for (const input of [{ kind: 'cherry-pick', action: 'skip' }, { kind: 'rebase', action: '--abort' },
      { kind: 'rebase', action: 'abort', argv: ['status'] }, { kind: 'rebase', action: 'constructor' }, null]) {
      expect((await service.prepare(input)).blocked).toBe(true)
    }
    const plan = await prepare('abort')
    expect((await reviewServices(main).merge.recovery.execute(plan.operationId)).blocked).toBe(true)
    expect(service.cancel(plan.operationId)).toBe(true)
    expect(repo.commands.history().some(entry => entry.operationId === plan.operationId)).toBe(false)
    await verifyRejected(plan)
    const next = await prepare('skip')
    await git(['update-ref', 'refs/heads/main', topic])
    await verifyRejected(next)
    expect(repo.repository.operationInProgress()).toBe('rebase')
  })

  it.each(['HEAD', 'index'])('checks %s again after collecting the list of paths', async changed => {
    await start('cherry-pick')
    const plan = await prepare('abort')
    const { commands, git, topic, neighbor, write } = repo
    const run = commands.runCapturingOutput.bind(commands)
    let changedOnce = false
    vi.spyOn(commands, 'runCapturingOutput').mockImplementation(async options => {
      const output = await run(options)
      if (options.intent === 'Verify recovery index' && !changedOnce) {
        changedOnce = true
        if (changed === 'HEAD') await git(['update-ref', 'HEAD', topic])
        else {
          write(neighbor, 'staged while checking\n')
          await git(['add', '--', neighbor])
        }
      }
      return output
    })
    const result = await service.execute(plan.operationId)
    expect(changedOnce).toBe(true)
    expect(result).toMatchObject({ blocked: true, record: { rejected: true } })
    expect(repo.repository.operationInProgress()).toBe('cherry-pick')
    expect(commands.history().some(row => row.source === 'user' && !row.rejected)).toBe(false)
  })

  it('refuses uncertain redirected paths when an ignored file appears during a multi-pick', async () => {
    await start(null)
    const { git, write } = repo
    await git(['switch', 'topic'])
    write('addition.txt', 'new on topic\n')
    await git(['add', '--', 'addition.txt'])
    await git(['commit', '-qm', 'Add a file'])
    await git(['switch', 'main'])
    await repo.stop(['cherry-pick', 'topic~1', 'topic'])
    await stage()
    const plan = await prepare('continue')
    expect(plan.upcoming).toContain('addition.txt')
    write('local.ignored', 'keep me')
    await verifyRejected(plan)
    expect((await service.prepare({ kind: 'cherry-pick', action: 'continue' })).reason).toContain('路径冲突')
    expect(repo.read('local.ignored')).toBe('keep me')
  })

  it('protects an ignored file that rebase --abort would overwrite', async () => {
    await start(null)
    const name = 'new.ignored'
    repo.write(name, 'tracked on original branch\n')
    await repo.git(['add', '-f', '--', name])
    await repo.git(['commit', '-qm', 'Add an ignored path'])
    await repo.stop(['rebase', 'topic'])
    const plan = await prepare('abort')
    expect(plan.upcoming).toContain(name)
    repo.write(name, 'local notes\n')
    await verifyRejected(plan)
    expect((await service.prepare({ kind: 'rebase', action: 'abort' })).reason).toContain('已忽略')
    expect(repo.read(name)).toBe('local notes\n')
  })
})
