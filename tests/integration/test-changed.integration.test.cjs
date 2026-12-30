const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')

const script = path.resolve(__dirname, '../../scripts/test-changed.mjs')

it('checks staged, modified and new files, adds explicit probes and fails on invalid input or a failed test', async () => {
  const tree = temporaryWorktrees()
  globalThis.onTestFinished(tree.cleanup)
  await tree.init()
  const { main, git } = tree
  const write = (file, content = '') => {
    const name = path.join(main, file)
    fs.mkdirSync(path.dirname(name), { recursive: true })
    fs.writeFileSync(name, content)
  }
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: main, encoding: 'utf8', windowsHide: true })
  const list = (...args) => {
    const result = run('--list', ...args)
    expect(result.status, result.stderr).toBe(0)
    return result.stdout.split(/\r?\n/).filter(line => line.startsWith('tests/'))
  }
  const committed = 'tests/unit/committed.test.mjs'
  const modified = 'tests/unit/with spaces.test.mjs'
  const staged = 'tests/unit/staged.test.mjs'
  const extra = 'tests/ui/window.test.cjs'
  const fresh = 'tests/unit/new.test.mjs'
  write(modified)
  write(extra)
  await git(['add', '--', 'tests'])
  await git(['commit', '-qm', 'baseline'])
  expect(list()).toEqual([])
  await git(['switch', '-qc', 'feature'])
  write(committed)
  await git(['add', '--', committed])
  await git(['commit', '-qm', 'change'])
  expect(list()).toEqual([committed])
  write(modified, '// changed')
  write(staged)
  await git(['add', '--', staged])
  write(fresh)
  expect(list()).toEqual([fresh, staged, modified])
  expect(list('--branch', extra, extra)).toEqual([committed, fresh, staged, modified, extra])
  expect(run('--list', 'tests/missing.test.mjs').status).not.toBe(0)

  // A fixture runner records its arguments without starting another Vitest.
  write('node_modules/vitest/vitest.mjs', 'console.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 7')
  const failure = run()
  expect(failure.stdout).toContain(JSON.stringify(['run', fresh, staged, modified]))
  expect(failure.status).toBe(7)
})
