const fs = require('node:fs')
const path = require('node:path')
const { reviewRepo } = require('../support/review-repo.cjs')
const { buildApplication, runProbe } = require('../support/probe-runner.cjs')

it.each(['zh-CN', 'en-US'])('resolves real conflicts through the production window and isolated bridge (%s)', async locale => {
  buildApplication()
  const repo = await reviewRepo({ operation: locale === 'en-US' ? 'rebase' : 'cherry-pick' })
  try {
    const profile = path.join(repo.directory, 'profile')
    fs.mkdirSync(profile)
    fs.writeFileSync(path.join(profile, 'recent-repos.json'), JSON.stringify({ paths: [repo.main] }))
    fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({
      language: { locale }, appearance: { theme: locale === 'en-US' ? 'dark' : 'light', accent: 'teal' },
    }))
    const stage = 'review-' + locale
    expect(runProbe('workspace-window.cjs', '[WORKSPACE-WINDOW] ', {
      attempts: 1, env: { GITGLASS_WORKSPACE_SANDBOX: repo.directory, GITGLASS_WORKSPACE_STAGE: stage },
    })).toBe(stage)
    expect(await repo.git(['ls-files', '-u'])).toBe('')
    expect(await repo.git(['status', '--porcelain'])).toBe('')
    if (locale === 'en-US') expect(await repo.git(['rev-parse', 'HEAD'])).toBe(repo.original)
    else {
      expect(await repo.git(['show', ':' + repo.name])).toContain('fontSize: 17,')
      expect(await repo.git(['log', '-1', '--format=%s'])).toBe('Use teal in the editor')
    }
    expect(repo.read(repo.neighbor)).toBe('unchanged\n')
  } finally { repo.cleanup() }
}, 120_000)
