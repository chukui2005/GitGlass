// Measure service time with a real local history and the production query path.
// The fixture, repository configuration and object store live only for this run.
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { median } from './report-startup.mjs'
import { parseRounds } from './report-workspace.mjs'
import { performance } from 'node:perf_hooks'
import { strict as assert } from 'node:assert'
import { GitCommandService } from '../electron/git-command-service.cjs'
import { RepositoryService } from '../electron/repository-service.cjs'

if (process.argv.length > 4) throw new Error('Usage: node scripts/report-history.mjs [commits] [rounds]')
const count = Number(process.argv[2] || 30000)
const repeats = parseRounds(process.argv[3] ?? '7')
assert(Number.isInteger(count) && count > 200 && count <= 100000)
const temp = await realpath(tmpdir())
const cwd = await mkdtemp(join(temp, 'gitglass-history-bench-'))
// Isolate the benchmark from settings like log.showSignature and the default object format.
for (const key of Object.keys(process.env)) {
  if (/^GIT_/i.test(key)) delete process.env[key]
}
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = join(cwd, 'empty.gitconfig')
const commands = new GitCommandService()
const repository = new RepositoryService(commands, () => cwd)
const git = async (argv, input) => {
  const record = await commands.run({ cwd, argv, input, source: 'background', intent: 'Prepare history sample', timeoutMs: 120000 })
  assert(record.ok, record.stderr)
  return record.stdout.trim()
}

async function measure(keyword, expected) {
  const times = []
  const hashes = (await git(['rev-list', expected === 1 ? '--max-parents=0' : '--max-count=200', 'HEAD'])).split(/\r?\n/)
  for (let round = 0; round <= repeats; round++) {
    const start = performance.now()
    const result = await repository.queryHistory({ keyword })
    const duration = performance.now() - start
    assert(result.ok, result.reason)
    assert.equal(result.commits.length, expected)
    assert.equal(result.truncated, expected === 200)
    assert.deepEqual(result.commits.map(commit => commit.hash), hashes)
    if (round) times.push(Number(duration.toFixed(1)))
  }
  return { keyword, first: hashes[0], last: hashes.at(-1), matches: expected, times, median: median(times) }
}

try {
  await git(['init', '--quiet', '--template=', '-b', 'main'])
  const input = Array.from({ length: count }, (_, i) => {
    const message = 'change ' + i + (i === 0 ? ' initial-only' : '') + '\n\n' + 'description '.repeat(16)
    return 'commit refs/heads/main\ncommitter Test <test@example.invalid> ' + (1700000000 + i) +
      ' +0000\ndata ' + message.length + '\n' + message + '\n\n'
  }).join('')
  await git(['fast-import', '--quiet'], input)
  assert.equal(Number(await git(['rev-list', '--count', 'HEAD'])), count)
  const version = await git(['--version'])
  const common = await measure('change', 200)
  const rare = await measure('initial-only', 1)
  console.log(JSON.stringify({ version, node: process.version, count, repeats, unit: 'ms', common, rare }))
} finally {
  if (dirname(cwd) === temp && await realpath(cwd) === cwd && /^gitglass-history-bench-[a-zA-Z0-9]{6}$/.test(basename(cwd))) {
    await rm(cwd, { recursive: true, force: true, maxRetries: 4 })
  }
}
