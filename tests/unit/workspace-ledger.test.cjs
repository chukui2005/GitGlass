const { GitCommandService, CommandLedger } = require('../../electron/git-command-service.cjs')

it('scopes every kind of record by initiating worktree without changing cwd or increasing the window budget', async () => {
  const ledger = new CommandLedger(3)
  const owner = '/one/api'
  const otherRoot = '/two/api'
  const first = new GitCommandService({ owner, ledger, existsSync: () => false })
  const other = new GitCommandService({ owner: otherRoot, ledger })
  const returning = new GitCommandService({ owner, ledger })
  const query = { intent: 'Read status', cwd: otherRoot, source: 'background', argv: ['status'] }
  const firstAttempt = await first.run(query)
  expect(firstAttempt.cwd).toBe(otherRoot)
  expect(firstAttempt).not.toHaveProperty('owner')
  expect(other.history()).toEqual([])
  expect(returning.history()).toEqual([firstAttempt])
  const failure = first.recordRejection({ ...query, userMessage: 'Cannot remove this tree' })
  const outcome = other.recordOutcome({ ...query, ok: true })
  expect(other.history()).toEqual([outcome])
  expect(returning.history()).toEqual([failure, firstAttempt])
  const final = await returning.run({ ...query, cwd: null })
  expect(first.history()).toEqual([final, failure])
  expect(other.history()).toEqual([outcome])
  expect(Object.isFrozen(final)).toBe(true)
  first.history().pop()
  expect(returning.history()).toEqual([final, failure])
})
