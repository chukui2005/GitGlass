// Opt-in benchmark. Never use a user's working tree as a fixture.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('..', import.meta.url))

export function parseRounds(value = '5') {
  if (!/^(?:[13579]|[12][13579])$/.test(value)) {
    throw new Error('Choose an odd number of rounds from 1 to 29 (default 5)')
  }
  return Number(value)
}

export function assertUnchanged(before, after, index) {
  const fields = ['HEAD', 'index file', 'staged entries', 'worktree files', 'status', 'diff']
  assert.equal(before.length, fields.length)
  assert.equal(after.length, fields.length)
  fields.forEach((field, j) => assert.deepEqual(after[j], before[j], 'Changed ' + field + ' in repository ' + index))
}

export function validateReport(result, rounds) {
  assert.equal(result.largeRows, 3002)
  assert.equal(result.tabs, 64)
  for (const key of ['refreshMs', 'toSmallMs', 'toLargeMs', 'rendererWorkingSetMiB', 'mainWorkingSetMiB']) {
    const expected = rounds + (key.endsWith('MiB') ? 1 : 0)
    assert.equal(result[key].length, expected, 'Missing ' + key + ' samples')
    assert.ok(result[key].every(n => Number.isFinite(n) && n > 0), 'Invalid ' + key + ' sample')
  }
}

function main(rounds, longPaths) {
  if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) throw new Error('Run npm run build first')
  const temp = fs.realpathSync.native(os.tmpdir())
  const home = fs.mkdtempSync(path.join(temp, 'gitglass-measure-'))
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, 'empty.gitconfig') }
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key) && !['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'].includes(key)) delete env[key]
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.VITE_DEV_SERVER_URL
  delete env.GITGLASS_REPOSITORY
  const tabs = Array.from({ length: 64 }, (_, index) => ({
    path: path.join(home, 'area ' + index + ' 仓库', 'api'),
    historyMode: false,
    commitMessage: 'task ' + index + '\n' + '多行草稿 '.repeat(128),
  }))
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
  function prepare(cwd, size) {
    fs.mkdirSync(cwd, { recursive: true })
    git(cwd, 'init', '-q', '-b', 'main')
    const prefix = longPaths && size > 1 ? '任务-workspace-' : '任务-'
    const write = (i, text) => fs.writeFileSync(path.join(cwd, prefix + String(i).padStart(5, '0') + '.txt'), text + '\n')
    for (let i = 0; i < size; i++) write(i, 'base')
    git(cwd, 'add', '.')
    git(cwd, '-c', 'user.name=QA', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
    write(0, 'staged')
    git(cwd, 'add', '.')
    for (let i = 0; i < Math.min(3000, size); i++) write(i, 'uncommitted ' + i)
    write(size, 'untracked')
  }
  function snapshot(cwd) {
    const digest = createHash('sha256')
    for (const name of fs.readdirSync(cwd).sort()) {
      if (name === '.git') continue
      const data = fs.readFileSync(path.join(cwd, name))
      digest.update(JSON.stringify([name, data.length])).update(data)
    }
    return [
      git(cwd, 'rev-parse', 'HEAD'), fs.readFileSync(path.join(cwd, '.git', 'index')),
      git(cwd, 'ls-files', '--stage', '-z'), digest.digest('hex'),
      git(cwd, '--no-optional-locks', 'status', '--porcelain', '-z', '-uall'),
      git(cwd, '--no-optional-locks', 'diff', '--binary'),
    ]
  }
  try {
    fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '')
    const profile = path.join(home, 'profile')
    fs.mkdirSync(profile)
    const activePath = tabs[0].path
    prepare(activePath, 10001)
    prepare(tabs.at(-1).path, 1)
    const observed = [activePath, tabs.at(-1).path]
    const before = observed.map(snapshot)
    const statusBytes = before[0][4].length
    assert.equal(statusBytes > 64 * 1024, longPaths, 'Unexpected status size')
    fs.writeFileSync(path.join(profile, 'workspace-session.json'), JSON.stringify({ version: 1, activePath, tabs }))
    const output = execFileSync(require('electron'), [path.join(root, 'tests/support/measure-workspace.cjs')], {
      cwd: root, env: { ...env, GITGLASS_MEASURE_PROFILE: profile, GITGLASS_ROUNDS: String(rounds) }, encoding: 'utf8',
      windowsHide: true, timeout: Math.max(180000, rounds * 30000), stdio: ['ignore', 'pipe', 'inherit'],
    })
    const line = output.split(/\r?\n/).find(text => text.startsWith('[WORKSPACE-MEASURE] '))
    assert.ok(line, 'Missing Electron measurement')
    const result = JSON.parse(line.slice('[WORKSPACE-MEASURE] '.length))
    observed.forEach((cwd, i) => assertUnchanged(before[i], snapshot(cwd), i))
    validateReport(result, rounds)
    const raw = fs.readFileSync(path.join(profile, 'workspace-session.json'), 'utf8')
    const saved = JSON.parse(raw)
    assert.deepEqual(saved.tabs.map(tab => tab.path), tabs.map(tab => tab.path))
    assert.equal(saved.activePath, activePath)
    if (saved.version === 2) {
      assert.equal(saved.mode, 'protected')
      assert.ok(saved.drafts && !raw.includes('多行草稿') && !raw.includes('commitMessage'))
    }
    console.log(JSON.stringify({ ...result, rounds, statusBytes, sessionVersion: saved.version, repositoryUnchanged: true }, null, 2))
  } finally {
    if (path.dirname(home) === temp && fs.realpathSync.native(home) === home &&
        /^gitglass-measure-[a-zA-Z0-9]{6}$/.test(path.basename(home))) {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const longPaths = args.at(-1) === '--long-paths'
  if (longPaths) args.pop()
  if (args.length > 1) throw new Error('Usage: node scripts/report-workspace.mjs [rounds] [--long-paths]')
  main(parseRounds(args[0]), longPaths)
}
