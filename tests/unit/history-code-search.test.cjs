const { searchHistoryCode } = require('../../electron/history-code-search.cjs')

const hash = 'a'.repeat(40)
const header = '\0' + hash + '\0Initial\n'
const patch = header + 'diff --git colors.ts colors.ts\n--- /dev/null\n+++ colors.ts\n@@ -0,0 +1,2 @@\n'
function fake(chunks, record = { ok: true, outputTruncated: false }) {
  const stop = vi.fn()
  const run = vi.fn(async ({ filterStdout }) => {
    for (const chunk of chunks) {
      expect(filterStdout(chunk, stop)).toBe('')
      if (stop.mock.calls.length) break
    }
    return record
  })
  return { run, stop, search: input => searchHistoryCode({ commands: { run } }, input) }
}

it('validates the search object and rejects traversal and invalid single-line queries before invoking Git', async () => {
  const { search, run } = fake([])
  for (const bad of [null, [], { query: '  ' }, { query: '\0' }, { query: 'a\nb' }, { query: 'a'.repeat(257) },
    { query: 'a', argv: ['--all'] }, ...['../foo', '/absolute', 23, 'C:relative', 'foo\\..\\app'].map(path => ({ query: 'x', path }))]) {
    expect((await search(bad)).ok).toBe(false)
  }
  expect(run).not.toHaveBeenCalled()
})

it('carries UTF-8 characters and line numbers over arbitrary chunk boundaries, with no output retained', async () => {
  const bytes = Buffer.from(patch + '+no\n+彩色\n')
  const { search, run } = fake([...bytes].map(byte => Buffer.of(byte)))
  expect(await search({ query: '彩色' })).toMatchObject({
    ok: true, truncated: false, hits: [{ hash, line: 2, change: '+', text: '彩色' }],
  })
  expect(run).toHaveBeenCalledWith(expect.objectContaining({
    retainOutput: false, env: expect.objectContaining({ GIT_NO_LAZY_FETCH: '1' }),
  }))
  expect(run.mock.calls[0][0].argv.join(' ')).not.toContain('彩色')
})

it('reports limit and incomplete-line conditions without turning an unexamined suffix into a hit', async () => {
  const { stop, search } = fake([header.repeat(501), patch + '+hit\n'])
  expect(await search({ query: 'hit' })).toMatchObject({ ok: true, hits: [], scanned: 500, truncated: true })
  expect(stop).toHaveBeenCalledTimes(1)
  const long = fake([patch + '+' + 'x'.repeat(66_000), 'hit\n+hit\n+hit'])
  expect(await long.search({ query: 'hit' })).toMatchObject({ truncated: true, hits: [{ line: 2, text: 'hit' }] })
})

it('aborts excessive input even with no matching lines', async () => {
  const { stop, search } = fake(Array(33).fill(Buffer.alloc(1024 * 1024, 120)))
  expect(await search({ query: 'absent' })).toMatchObject({ ok: true, hits: [], truncated: true })
  expect(stop).toHaveBeenCalledOnce()
})

it('distinguishes an interrupted or unavailable Git read from a complete, empty search', async () => {
  const timeout = fake([patch + '+hit\n'], { ok: false, timedOut: true })
  expect(await timeout.search({ query: 'hit' })).toMatchObject({ ok: false, reason: expect.stringContaining('超时') })
  expect((await fake([], { ok: false }).search({ query: 'x' })).ok).toBe(false)
})
