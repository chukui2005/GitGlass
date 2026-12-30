const fs = require('node:fs')
const path = require('node:path')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')
const { buildApplication, runProbe } = require('../support/probe-runner.cjs')

beforeAll(() => buildApplication(), 120_000)

it.each(['zh-CN', 'en-US'])('opens a PR and finds its failed step with the real GitHub bridge (%s)', async locale => {
  const repo = temporaryWorktrees()
  try {
    await repo.init()
    await repo.git(['remote', 'add', 'origin', 'git@github.com:example/keyboard.git'])
    const profile = path.join(repo.directory, 'profile')
    fs.mkdirSync(profile)
    fs.writeFileSync(path.join(profile, 'recent-repos.json'), JSON.stringify({ paths: [repo.main] }))
    fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({
      language: { locale }, appearance: { theme: locale === 'en-US' ? 'dark' : 'light', accent: 'teal' },
    }))
    const stage = 'github-' + locale
    expect(runProbe('workspace-window.cjs', '[WORKSPACE-WINDOW] ', {
      attempts: 1, env: { GITGLASS_WORKSPACE_SANDBOX: repo.directory, GITGLASS_WORKSPACE_STAGE: stage },
    })).toBe(stage)
    expect(await repo.git(['status', '--porcelain'])).toBe('')
  } finally { repo.cleanup() }
}, 120_000)
