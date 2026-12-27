// Opt-in benchmark. Never use a user's working tree as a fixture.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('..', import.meta.url))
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
  const write = (i, text) => fs.writeFileSync(path.join(cwd, '任务-' + String(i).padStart(5, '0') + '.txt'), text + '\n')
  for (let i = 0; i < size; i++) write(i, 'base')
  git(cwd, 'add', '.')
  git(cwd, '-c', 'user.name=QA', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
  write(0, 'staged')
  git(cwd, 'add', '.')
  for (let i = 0; i < Math.min(3000, size); i++) write(i, 'uncommitted ' + i)
  write(size, 'untracked')
}
function snapshot(cwd) {
  return [
    git(cwd, 'rev-parse', 'HEAD'), git(cwd, 'ls-files', '--stage', '-z'),
    git(cwd, '--no-optional-locks', 'status', '--porcelain', '-z', '-uall'),
    git(cwd, 'diff', '--binary'), fs.readFileSync(path.join(cwd, '任务-10001.txt')),
  ]
}
try {
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '')
  const profile = path.join(home, 'profile')
  fs.mkdirSync(profile)
  const activePath = tabs[0].path
  prepare(activePath, 10001)
  prepare(tabs.at(-1).path, 1)
  const before = snapshot(activePath)
  fs.writeFileSync(path.join(profile, 'workspace-session.json'), JSON.stringify({ version: 1, activePath, tabs }))
  const output = execFileSync(require('electron'), [path.join(root, 'tests/support/measure-workspace.cjs')], {
    cwd: root, env: { ...env, GITGLASS_MEASURE_PROFILE: profile }, encoding: 'utf8',
    windowsHide: true, timeout: 180000, stdio: ['ignore', 'pipe', 'inherit'],
  })
  const line = output.split(/\r?\n/).find(text => text.startsWith('[WORKSPACE-MEASURE] '))
  assert.ok(line, 'Missing Electron measurement')
  const result = JSON.parse(line.slice('[WORKSPACE-MEASURE] '.length))
  assert.deepEqual(snapshot(activePath), before, 'The benchmark changed the repository')
  assert.equal(result.largeRows, 3002)
  assert.equal(result.tabs, tabs.length)
  console.log(JSON.stringify({ ...result, repositoryUnchanged: true }, null, 2))
} finally {
  if (path.dirname(home) === temp && fs.realpathSync.native(home) === home &&
      /^gitglass-measure-[a-zA-Z0-9]{6}$/.test(path.basename(home))) {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
  }
}
