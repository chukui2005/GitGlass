const fs = require('node:fs')
const path = require('node:path')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')
const { buildApplication, runProbe } = require('../support/probe-runner.cjs')

it.each(['zh-CN', 'en-US'])('finds a historical change, compares images and restores one block in a real window (%s)', async locale => {
  buildApplication()
  const repo = temporaryWorktrees()
  try {
    await repo.init()
    const file = path.join(repo.main, 'theme[1].ts')
    const icon = path.join(repo.main, 'logo.png')
    const png = name => fs.readFileSync(path.join(__dirname, '../../public', name + '.png'))
    fs.writeFileSync(icon, png('favicon-16'))
    await repo.git(['add', 'logo.png'])
    await repo.git(['commit', '-qm', 'Add icon'])
    fs.writeFileSync(icon, png('icon-256'))
    fs.writeFileSync(file, 'radius = theme[1]\nkeep\ncolor = teal\n')
    await repo.git(['add', '--', 'theme[1].ts', 'logo.png'])
    await repo.git(['commit', '-qm', 'Update theme and icon'])
    const head = await repo.git(['rev-parse', 'HEAD'])
    const staged = 'radius = 16\nkeep\ncolor = blue\n'
    fs.writeFileSync(file, staged)
    await repo.git(['add', '--', 'theme[1].ts'])
    fs.writeFileSync(file, 'radius = 24\nkeep\ncolor = violet\n')
    const profile = path.join(repo.directory, 'profile')
    fs.mkdirSync(profile)
    fs.writeFileSync(path.join(profile, 'recent-repos.json'), JSON.stringify({ paths: [repo.main] }))
    fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({
      language: { locale }, appearance: { theme: locale === 'en-US' ? 'dark' : 'light', accent: 'teal' },
    }))
    const stage = 'history-tools-' + locale
    expect(runProbe('workspace-window.cjs', '[WORKSPACE-WINDOW] ', {
      attempts: 1, env: { GITGLASS_WORKSPACE_SANDBOX: repo.directory, GITGLASS_WORKSPACE_STAGE: stage },
    })).toBe(stage)
    expect(await repo.git(['rev-parse', 'HEAD'])).toBe(head)
    expect(await repo.git(['show', ':theme[1].ts'])).toBe(staged.trimEnd())
    expect(fs.readFileSync(file, 'utf8')).toBe('radius = theme[1]\nkeep\ncolor = violet\n')
    expect(fs.readFileSync(icon).equals(png('icon-256'))).toBe(true)
  } finally { repo.cleanup() }
}, 120_000)
