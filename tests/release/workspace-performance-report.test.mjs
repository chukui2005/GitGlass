import { assertUnchanged, parseRounds, validateReport } from '../../scripts/report-workspace.mjs'

it('accepts only bounded, odd sample counts and defaults to five rounds', () => {
  expect(parseRounds()).toBe(5)
  for (const value of ['1', '9', '15', '29']) expect(parseRounds(value)).toBe(Number(value))
  for (const value of ['0', '2', '-1', '31', '2.5', '', '../repo', '1e0']) {
    expect(() => parseRounds(value)).toThrow('rounds')
  }
})

it('checks both raw index bytes and content even when Git status has not changed', () => {
  const before = ['HEAD', 'index', 'staged', 'worktree', 'status', 'diff'].map(value => Buffer.from(value))
  const after = before.map(data => Buffer.from(data))
  expect(() => assertUnchanged(before, after, 0)).not.toThrow()
  for (const [index, field] of ['HEAD', 'index file', 'staged entries', 'worktree files', 'status', 'diff'].entries()) {
    const modified = after.slice()
    modified[index] = Buffer.from('new data')
    expect(() => assertUnchanged(before, modified, 1)).toThrow('Changed ' + field + ' in repository 1')
  }
})

it('rejects incomplete probes instead of reporting medians for a partial workload', () => {
  const data = {
    tabs: 64, largeRows: 3002,
    refreshMs: [804], toSmallMs: [402], toLargeMs: [852],
    rendererWorkingSetMiB: [112, 134], mainWorkingSetMiB: [141, 168],
  }
  expect(() => validateReport(data, 1)).not.toThrow()
  expect(() => validateReport(data, 3)).toThrow('Missing refreshMs')
  expect(() => validateReport({ ...data, tabs: 2 }, 1)).toThrow()
  expect(() => validateReport({ ...data, largeRows: 101 }, 1)).toThrow()
  expect(() => validateReport({ ...data, mainWorkingSetMiB: [0, 164] }, 1)).toThrow('Invalid mainWorkingSetMiB')
})
