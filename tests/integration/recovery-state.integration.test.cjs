const { reviewRepo, reviewServices, theme } = require('../support/review-repo.cjs')

describe('operation identity from Git, independent of the conflict list', () => {
  let repo
  afterEach(() => { repo?.cleanup(); repo = null })

  it.each(['cherry-pick', 'rebase', 'apply'])('recognizes %s before and after staging the final path and restarting', async mode => {
    const kind = mode === 'apply' ? 'rebase' : mode
    repo = await reviewRepo({ operation: mode === 'apply' ? null : mode })
    if (mode === 'apply') await repo.stop(['rebase', '--apply', 'topic'])
    const info = { kind, branch: 'refs/heads/main', commit: kind === 'rebase' ? repo.original : repo.topic, step: 1, total: 1 }
    const before = await repo.merge.conflicts()
    expect(before.recovery, before.recovery?.reason).toMatchObject({
      ...info, unmerged: 1, staged: 0, availability: { continue: false, abort: true, skip: true },
    })
    expect(before.recovery.reason).toMatch(/解决并暂存/)
    repo.write(repo.name, theme('emerald', 16))
    await repo.git(['add', '--', repo.name])
    const after = await reviewServices(repo.main).merge.conflicts()
    expect(after).toMatchObject({
      mergeInProgress: false, files: [], operation: kind,
      recovery: { ...info, unmerged: 0, staged: 1, availability: { continue: true, abort: true, skip: true } },
    })
    repo.write(repo.name, theme('orange', 17))
    expect((await repo.merge.conflicts()).recovery.reason).toMatch(/未暂存/)
  })

  it('distinguishes an empty cherry-pick from an ended pick', async () => {
    repo = await reviewRepo({ operation: null })
    await repo.stop(['cherry-pick', 'HEAD'])
    expect((await repo.merge.conflicts()).recovery).toMatchObject({
      commit: repo.original, unmerged: 0, staged: 0, reason: expect.stringContaining('没有暂存'),
      availability: { continue: false, skip: true, abort: true },
    })
    await repo.git(['cherry-pick', '--skip'])
    expect((await repo.merge.conflicts()).recovery).toBeNull()
  })

  it('reads the remaining plain picks from a real Git sequencer', async () => {
    repo = await reviewRepo({ operation: null, extra: true })
    await repo.stop(['cherry-pick', 'topic~1', 'topic'])
    expect((await repo.merge.conflicts()).recovery).toMatchObject({
      kind: 'cherry-pick', remaining: 1, original: repo.original, commit: await repo.git(['rev-parse', 'topic~1']),
    })
  })

  it.each(['stash', 'revert', 'am'])('does not offer cherry-pick or rebase actions during %s', async operation => {
    repo = await reviewRepo({ operation: null })
    const { git, stop, write, name } = repo
    if (operation === 'stash') {
      await git(['switch', 'topic'])
      write(name, theme('jade', 21))
      await git(['stash', 'push'])
      await git(['switch', 'main'])
      await stop(['stash', 'apply'])
    } else if (operation === 'am') {
      const patch = await git(['format-patch', '-1', '--output-directory', '..', 'topic'])
      await stop(['am', '-3', '--keep-cr', patch])
    } else await stop(['revert', '--no-edit', 'topic'])
    expect(await repo.merge.conflicts()).toMatchObject({
      operation: operation === 'stash' ? null : operation, unmergedCount: 1, recovery: null, mergeInProgress: false,
    })
    if (operation !== 'stash') {
      expect(await repo.merge.prepareMerge({ ref: 'refs/heads/topic' })).toMatchObject({
        blocked: true, reason: expect.stringContaining('git ' + operation),
      })
    }
  })

  it('withholds every action for inconsistent, missing, or interactive control state', async () => {
    repo = await reviewRepo({ operation: 'rebase' })
    const { write, read, merge } = repo
    const disabled = async () => {
      const { recovery } = await merge.conflicts()
      expect(recovery.availability).toEqual({ continue: false, abort: false, skip: false })
      return recovery.reason
    }
    const todo = '.git/rebase-merge/git-rebase-todo'
    const saved = read(todo)
    write(todo, 'exec echo extra\n')
    expect(await disabled()).toMatch(/额外命令/)
    write(todo, saved)
    write('.git/REVERT_HEAD', repo.original)
    expect(await merge.conflicts()).toMatchObject({ recovery: null, operation: 'ambiguous' })
    write('.git/CHERRY_PICK_HEAD', repo.topic)
    write('.git/MERGE_HEAD', repo.original)
    expect(await merge.conflicts()).toMatchObject({ recovery: null, operation: 'ambiguous', mergeInProgress: false })
    expect((await merge.prepareMerge({ ref: 'refs/heads/topic' })).reason).toContain('git status')
    expect((await merge.recovery.prepare({ kind: 'rebase', action: 'abort' })).blocked).toBe(true)
    expect((await merge.continueMerge()).blocked).toBe(true)
  })

  it('requires the stopped commit and the original branch tip to be verifiable', async () => {
    repo = await reviewRepo({ operation: 'rebase' })
    await repo.git(['update-ref', 'refs/heads/main', repo.topic])
    const moved = (await repo.merge.conflicts()).recovery
    expect(moved.availability.abort).toBe(false)
    expect(moved.reason).toMatch(/已变化/)
    repo.write('.git/rebase-merge/stopped-sha', '')
    expect((await repo.merge.conflicts()).recovery.reason).toMatch(/git status/)
  })
})
