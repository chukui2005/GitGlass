const fs = require('node:fs')
const path = require('node:path')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')
const { runProbe } = require(path.join(__dirname, '..', 'support', 'probe-runner.cjs'))

it.each(['zh-CN', 'en-US'])('reviews and commits one task group across real worktree tabs (%s)', async locale => {
  const repo = temporaryWorktrees()
  try {
    await repo.init()
    await repo.git(['config', 'user.name', 'GitGlass QA'])
    await repo.git(['config', 'user.email', 'qa@example.invalid'])
    const second = await repo.add('review', 'other')
    fs.writeFileSync(path.join(repo.main, 'app.txt'), 'prior work\n')
    const profile = path.join(repo.directory, 'profile')
    fs.mkdirSync(profile)
    fs.writeFileSync(path.join(profile, 'recent-repos.json'), JSON.stringify({ paths: [repo.main, second] }))
    fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({
      language: { locale }, appearance: { theme: locale === 'en-US' ? 'dark' : 'light', accent: 'blue' },
    }))
    const stage = 'checkpoint-' + locale
    expect(runProbe('workspace-window.cjs', '[WORKSPACE-WINDOW] ', {
      attempts: 1, env: { GITGLASS_WORKSPACE_SANDBOX: repo.directory, GITGLASS_WORKSPACE_STAGE: stage },
    })).toBe(stage)
    expect(await repo.git(['log', '-1', '--format=%s'])).toBe('feat: search shortcuts')
    expect(await repo.git(['show', '--format=', '--name-only', 'HEAD'])).toBe('src/search.js\ntests/search.test.js')
    expect(await repo.git(['status', '--porcelain'])).toBe(' M app.txt\n?? notes.md')
    expect(await repo.git(['status', '--porcelain'], second)).toBe('')
    expect(fs.readFileSync(path.join(repo.main, 'app.txt'), 'utf8')).toBe('prior work\nextra\n')
  } finally { repo.cleanup() }
}, 120_000)
