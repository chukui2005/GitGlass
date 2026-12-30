const { candidates, endpoints, mark, startRange, calculate } = require('../../electron/bisection-range.cjs')
const { WorktreeError } = require('../../electron/worktree-inventory.cjs')
const { IsolatedBisection } = require('../../electron/isolated-bisection.cjs')
const { reviewServices } = require('../support/review-repo.cjs')

const a = 'a'.repeat(40)
const b = 'b'.repeat(40)
const c = 'c'.repeat(40)
const order = b + ' (dist=1)\n' + a + ' (dist=1)\n' + c + ' (HEAD -> main, dist=0)\n'

it('redacts credentials from commit titles before shortening them for review', async () => {
  const title = 'See https://user:' + 'secret'.repeat(50) + '@example.test/'
  const commands = { runCapturingOutput: async ({ argv }) => ({
    record: { ok: true }, stdout: argv[0] === 'rev-list' ? order : title,
  }) }
  const range = await calculate({ commands, cwd: process.cwd() }, { good: 'd'.repeat(40), originalBad: c, history: [] })
  expect(range.current.subject).toBe('See https://example.test/')
})

it('uses the Git ranking and never tests the bad tip or skipped candidates', () => {
  expect(candidates(order, c, new Set())).toEqual({ candidate: b, remaining: 3, suspects: [] })
  expect(candidates(order, c, new Set([b])).candidate).toBe(a)
  expect(candidates(order, c, new Set([a, b]))).toEqual({ candidate: '', remaining: 3, suspects: [b, a, c] })
  for (const raw of [order + order, order.slice(0, -1), 'abc\n', b + ' (dist=1)\n']) {
    expect(() => candidates(raw, c, new Set())).toThrow(WorktreeError)
  }
})

it('keeps the previous choice immutable and records skipped commits without excluding them as good', () => {
  const current = { oid: b, subject: 'change' }
  const range = { good: a, originalBad: c, history: [], current }
  const skipped = mark(range, 'skip')
  expect(skipped.history).toEqual([{ ...current, verdict: 'skip' }])
  expect(endpoints(skipped)).toEqual({ goods: [a], bad: c, skipped: new Set([b]) })
  expect(endpoints(mark(range, 'good')).goods).toEqual([a, b])
  expect(endpoints(mark(range, 'bad')).bad).toBe(b)
  expect(() => mark(range, '-c')).toThrow(WorktreeError)
  expect(range.history).toEqual([])
})

it('rejects arbitrary revisions and expired or modified confirmations before running Git', async () => {
  const service = new IsolatedBisection(reviewServices(process.cwd()).repository, () => false, new Map(), () => 360000)
  await expect(startRange({}, { good: 'HEAD~1', bad: '-c' })).rejects.toThrow(WorktreeError)
  expect((await service.prepare({ kind: 'start', argv: [] })).ok).toBe(false)
  const snapshot = { kind: 'remove', confirmation: 'OnlyThis' }
  for (const [created, confirmation] of [[0, 'OnlyThis'], [360000, 'other']]) {
    service.repository.rememberPreview('one', { family: 'bisection', created, snapshot })
    const result = await service.execute({ operationId: 'one', confirmation })
    expect(result).toMatchObject({ ok: false, execution: { rejected: true } })
    expect(service.repository.takePreview('one', 'bisection')).toBeNull()
  }
})
