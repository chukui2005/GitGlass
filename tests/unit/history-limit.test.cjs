const { RepositoryService } = require('../../electron/repository-service.cjs')

const row = ['a'.repeat(40), 'aaaaaaa', '', 'match in the body', 'tester', '', '', ''].join('\x1f') + '\0关键词\0'
function query(count, outcome) {
  const stop = vi.fn()
  const commands = {
    run: async ({ filterStdout }) => {
      const bytes = Buffer.from(row.repeat(count))
      const stdout = filterStdout(bytes.subarray(0, 156), stop) + filterStdout(bytes.subarray(156), stop)
      expect(stop).toHaveBeenCalledTimes(count > 200 ? 1 : 0)
      return { stdout, ...outcome }
    },
  }
  return new RepositoryService(commands, () => 'D:/repo').queryHistory({ keyword: '关键词' })
}

it('stops at the 201st complete hit and keeps the first 200 from the same chunk', async () => {
  const complete = await query(200, { ok: true })
  expect(complete.truncated).toBe(false)
  const bounded = await query(201, { ok: false, stoppedAtLimit: true, outputTruncated: true, exitCode: -1 })
  expect(bounded).toMatchObject({ ok: true, truncated: true, record: { ok: false, exitCode: -1 } })
  expect(bounded.commits).toHaveLength(200)
  expect(bounded.commits).toEqual(complete.commits)
})

it('keeps real command errors and timeouts visible after a stop request', async () => {
  for (const outcome of [{ exitCode: 128 }, { timedOut: true, stoppedAtLimit: true }]) {
    const result = await query(201, { ok: false, outputTruncated: true, ...outcome })
    expect(result).toMatchObject({ ok: false, commits: [] })
    expect(result.reason).toBeTruthy()
  }
})

it('ignores matches confined to decorations, parents, dates or non-prefix hash text', async () => {
  const hash = '12abcd34' + '6'.repeat(32)
  const bytes = Buffer.from([
    hash, '12abcd3', '7'.repeat(40), 'First 修复', 'Kim', 'user@example.test', '2026-10-13', 'refs/heads/work',
  ].join('\x1f') + '\0正文包含关键字\0')
  const commands = {
    run: async ({ filterStdout }) => ({
      ok: true,
      stdout: Array.from(bytes, byte => filterStdout(Buffer.of(byte))).join(''),
    }),
  }
  const repository = new RepositoryService(commands, () => 'D:/repo')
  for (const keyword of ['12AB', '修复', 'KIM', 'EXAMPLE.TEST', '含关键']) {
    const result = await repository.queryHistory({ keyword })
    expect(result.commits.map(entry => entry.hash), keyword).toEqual([hash])
  }
  for (const keyword of ['abcd34', '777777', '2026-10', 'work']) {
    const result = await repository.queryHistory({ keyword })
    expect(result.ok).toBe(true)
    expect(result.commits, keyword).toEqual([])
  }
})
