const path = require('node:path')
const fs = require('node:fs')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')
const { buildApplication, runProbe } = require('../support/probe-runner.cjs')

it('moves between two real worktrees through the shipped bridge, commits only in the new one, restores both and removes only the extra checkout', async () => {
  buildApplication()
  const repo = temporaryWorktrees()
  const { main, git, directory } = repo
  const profile = path.join(directory, 'profile')
  const linked = path.join(directory, 'repair')
  // Keep status read-only while the two diff processes have the Windows
  // index open. A concurrent stat-cache replacement can fail with EACCES.
  const snapshot = () => Promise.all([
    git(['rev-parse', 'HEAD']), git(['branch', '--show-current']), git(['--no-optional-locks', 'status', '--porcelain=v1', '-z']),
    git(['diff']), git(['diff', '--cached']), fs.readFileSync(path.join(main, 'private.md'), 'utf8'),
  ])
  const launch = stage => {
    const output = runProbe('workspace-window.cjs', '[WORKSPACE-WINDOW] ', {
      attempts: 1, // Never retry a stateful Git flow against a partially changed fixture.
      env: { GITGLASS_WORKSPACE_SANDBOX: directory, GITGLASS_WORKSPACE_STAGE: stage },
    })
    expect(output).toBe(stage)
  }
  try {
    await repo.init()
    await git(['config', 'user.name', 'GitGlass QA'])
    await git(['config', 'user.email', 'qa@example.invalid'])
    await git(['branch', 'release/mobile'])
    const detached = await repo.add('', 'review')
    await git(['worktree', 'lock', '--reason', 'Archive review', '--', detached])
    fs.writeFileSync(path.join(main, 'app.txt'), 'initial\nstaged\n')
    await git(['add', '--', 'app.txt'])
    fs.appendFileSync(path.join(main, 'app.txt'), 'unstaged\n')
    fs.writeFileSync(path.join(main, 'private.md'), 'local notes')
    const original = await snapshot()
    fs.mkdirSync(profile)
    fs.writeFileSync(path.join(profile, 'recent-repos.json'), JSON.stringify({ paths: [main] }))
    fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({ language: { locale: 'zh-CN' } }))
    launch('worktree-create')
    expect(await snapshot()).toEqual(original)
    expect(await git(['show', 'HEAD:app.txt'], linked)).toBe('repair complete')
    expect(await git(['log', '-1', '--format=%s'], linked)).toBe('fix: handle empty exports')
    expect(await git(['status', '--porcelain'], linked)).toBe('')
    const session = JSON.parse(fs.readFileSync(path.join(profile, 'workspace-session.json'), 'utf8'))
    expect(session.activePath).toBe(linked)
    expect(session).toMatchObject({ version: 2, mode: 'protected', drafts: expect.any(String) })
    expect(session.tabs.map(tab => tab.path)).toEqual([main, linked])
    expect(JSON.stringify(session)).not.toMatch(/commitMessage|原始任务草稿|follow up on export tests/)
    fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({
      appearance: { theme: 'dark', accent: 'teal' }, language: { locale: 'en-US' },
    }))
    launch('worktree-manage')
    expect(await snapshot()).toEqual(original)
    expect(fs.existsSync(linked)).toBe(false)
    expect(fs.existsSync(detached)).toBe(true)
    expect(await git(['show', 'refs/heads/hotfix/repair:app.txt'])).toBe('repair complete')
    const final = JSON.parse(fs.readFileSync(path.join(profile, 'workspace-session.json'), 'utf8'))
    expect(final.tabs).toEqual([{ path: main, identity: session.tabs[0].identity, historyMode: false }])
    expect(final.tabs[0].identity).toBeTruthy()
    expect(JSON.stringify(final)).not.toMatch(/commitMessage|原始任务草稿|follow up on export tests/)
  } finally {
    repo.cleanup()
  }
}, 220_000)
