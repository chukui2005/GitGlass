// After npm run build, run node scripts/report-diff.mjs [odd number of rounds].
// The app uses a separate profile and a synthetic, single-file Git repository.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { assertUnchanged, parseRounds } from './report-workspace.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const electron = createRequire(import.meta.url)('electron')
if (process.argv.length > 3) throw new Error('Usage: node scripts/report-diff.mjs [rounds]')
const rounds = parseRounds(process.argv[2])
const lines = 4096
if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) throw new Error('Run npm run build first')
const temp = fs.realpathSync.native(os.tmpdir())
const home = fs.mkdtempSync(path.join(temp, 'gitglass-diff-'))
const repo = path.join(home, 'demo')
const profile = path.join(home, 'profile')
const target = path.join(repo, 'review.txt')
const env = { ...process.env }
for (const key of Object.keys(env)) {
  if (/^(?:GIT_|GITGLASS_|ELECTRON_RUN_AS_NODE$|VITE_DEV_SERVER_URL$)/i.test(key)) delete env[key]
}
env.GIT_CONFIG_NOSYSTEM = '1'
env.GIT_CONFIG_GLOBAL = path.join(home, 'empty.gitconfig')
const git = (...args) => execFileSync('git', args, { cwd: repo, env, windowsHide: true })
const snapshot = () => [
  git('rev-parse', 'HEAD'), fs.readFileSync(path.join(repo, '.git', 'index')),
  git('ls-files', '--stage', '-z'), fs.readFileSync(target),
  git('--no-optional-locks', 'status', '--porcelain', '-z', '-uall'), git('--no-optional-locks', 'diff', '--binary'),
]
try {
  fs.mkdirSync(repo)
  fs.mkdirSync(profile)
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '')
  git('init', '-q', '-b', 'main')
  fs.writeFileSync(target, '')
  git('add', 'review.txt')
  git('-c', 'user.name=QA', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
  fs.writeFileSync(target, Array.from({ length: lines }, (_, i) => 'row-' + (i + 1) + '\n').join(''))
  const before = snapshot()
  fs.writeFileSync(path.join(profile, 'recent-repos.json'), JSON.stringify({ paths: [repo] }))
  // Enable keyboard line navigation. Never press Enter or launch an editor.
  fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({ editor: { kind: 'vscode', path: '' } }))
  const output = execFileSync(electron, [path.join(root, 'tests/support/measure-diff.cjs')], {
    cwd: root, env: { ...env, GITGLASS_MEASURE_PROFILE: profile, GITGLASS_ROUNDS: String(rounds), GITGLASS_LINES: String(lines) },
    encoding: 'utf8', windowsHide: true, timeout: 120000, stdio: ['ignore', 'pipe', 'inherit'],
  })
  assertUnchanged(before, snapshot(), 0)
  const prefix = '[DIFF-MEASURE] '
  const data = output.split(/\r?\n/).find(line => line.startsWith(prefix))
  assert.ok(data, 'Missing Electron measurement')
  const { viewport, samples } = JSON.parse(data.slice(prefix.length))
  const medianMs = {}
  for (const key of ['End', 'Home', 'ArrowDown', 'draft']) {
    const series = samples[key]
    assert.equal(series.length, rounds)
    assert.ok(series.every(ms => Number.isFinite(ms) && ms > 0))
    medianMs[key] = [...series].sort((a, b) => a - b)[Math.floor(rounds / 2)]
  }
  console.log(JSON.stringify({ viewport, lines, rounds, medianMs, samples, repositoryUnchanged: true }, null, 2))
} finally {
  if (path.dirname(home) === temp && fs.realpathSync.native(home) === home && /^gitglass-diff-[a-zA-Z0-9]{6}$/.test(path.basename(home))) {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
  }
}
