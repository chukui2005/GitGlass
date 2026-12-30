const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')

it('checks both history workloads in an isolated repository and removes the sample', () => {
  const tree = temporaryWorktrees()
  globalThis.onTestFinished(tree.cleanup)
  const script = path.join(__dirname, '..', '..', 'scripts', 'report-history.mjs')
  const temp = tree.main
  const run = spawnSync(process.execPath, [script, '201', '1'], {
    cwd: temp, encoding: 'utf8', windowsHide: true, timeout: 30000,
    env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp, GIT_DIR: 'unrelated' },
  })
  expect(run.status, run.error?.message || run.stderr).toBe(0)
  const data = JSON.parse(run.stdout)
  expect(data).toMatchObject({ count: 201, repeats: 1, unit: 'ms', common: { matches: 200 }, rare: { matches: 1 } })
  for (const sample of [data.common, data.rare]) {
    expect(sample.times).toEqual([sample.median])
    expect(sample.median).toBeGreaterThanOrEqual(0)
  }
  expect(data.common.last).not.toBe(data.rare.first)
  expect(fs.readdirSync(temp)).toEqual([])
}, 40000)
