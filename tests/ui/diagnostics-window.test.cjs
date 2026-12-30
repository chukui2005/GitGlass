const fs = require('node:fs')
const path = require('node:path')
const { reviewRepo } = require('../support/review-repo.cjs')
const { runProbe } = require(path.join(__dirname, '..', 'support', 'probe-runner.cjs'))

it.each(['zh-CN', 'en-US'])('predicts conflicts, inspects local data and finishes a bisection in the app (%s)', async locale => {
  const repo = await reviewRepo({ operation: null })
  try {
    const { main, directory, original, git } = repo
    const good = await git(['rev-parse', 'HEAD~2'])
    fs.writeFileSync(path.join(directory, 'good'), good)
    repo.write('poster.dat', 'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'a'.repeat(64) + '\nsize 837621\n')
    await git(['add', '--', 'poster.dat'])
    await git(['update-index', '--add', '--cacheinfo', '160000,' + original + ',packages/runtime'])
    repo.write('app.txt', 'pending\n')
    const before = await git(['status', '--porcelain'])
    const profile = path.join(directory, 'profile')
    fs.mkdirSync(profile)
    fs.writeFileSync(path.join(profile, 'recent-repos.json'), JSON.stringify({ paths: [main] }))
    fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({
      language: { locale }, appearance: { theme: locale === 'en-US' ? 'dark' : 'light', accent: 'blue' },
    }))
    const stage = 'diagnostics-' + locale
    expect(runProbe('workspace-window.cjs', '[WORKSPACE-WINDOW] ', {
      attempts: 1, env: { GITGLASS_WORKSPACE_SANDBOX: directory, GITGLASS_WORKSPACE_STAGE: stage },
    })).toBe(stage)
    expect(await git(['status', '--porcelain'])).toBe(before)
    expect(await git(['rev-parse', 'HEAD'])).toBe(original)
    expect(fs.existsSync(path.join(directory, 'gitglass-bisect'))).toBe(false)
    expect(repo.read('app.txt')).toBe('pending\n')
  } finally { repo.cleanup() }
}, 120_000)
