const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { MAX_SAVED_TABS } = require('../../electron/workspace-session.cjs')
const { buildApplication, runProbe } = require('../support/probe-runner.cjs')

it.each(['en-US', 'zh-CN'])('loads the settings chunk and English catalog on demand and retries without losing the draft (%s)', async locale => {
  buildApplication()
  const sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-panel-')))
  try {
    const profile = path.join(sandbox, 'profile')
    const cwd = path.join(sandbox, 'customer', 'api')
    fs.mkdirSync(profile)
    fs.mkdirSync(cwd, { recursive: true })
    expect((await new GitCommandService().run({
      cwd, argv: ['init', '-b', 'main'], source: 'background', intent: 'Initialize panel test repository',
    })).ok).toBe(true)
    fs.writeFileSync(path.join(profile, 'recent-repos.json'), JSON.stringify({ paths: [cwd] }))
    fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({ language: { locale } }))
    const stage = locale === 'en-US' ? 'chunks' : 'catalog'
    expect(runProbe('workspace-window.cjs', '[WORKSPACE-WINDOW] ', {
      attempts: 1, env: { GITGLASS_WORKSPACE_SANDBOX: sandbox, GITGLASS_WORKSPACE_STAGE: stage },
    })).toBe(stage)
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
  }
}, 90_000)

it('restores two independent drafts across real window restarts and deletes the opted-in copy on disable', async () => {
  buildApplication()
  const sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-workspace-window-')))
  const profile = path.join(sandbox, 'profile')
  try {
    fs.mkdirSync(profile)
    const paths = []
    for (const name of ['customer', 'billing']) {
      const cwd = path.join(sandbox, name, 'api')
      paths.push(cwd)
      fs.mkdirSync(cwd, { recursive: true })
      const commands = new GitCommandService()
      const run = argv => commands.run({ cwd, argv, source: 'background', intent: 'Create test repository' })
      expect((await run(['init', '-b', name === 'customer' ? 'feature/auth' : 'main'])).ok).toBe(true)
      fs.writeFileSync(path.join(cwd, 'report.js'), 'export const days = 30\n')
      expect((await run(['add', '--', 'report.js'])).ok).toBe(true)
      fs.writeFileSync(path.join(cwd, 'report.js'), 'export const days = 31\n')
    }
    fs.writeFileSync(path.join(profile, 'recent-repos.json'), JSON.stringify({ paths }))
    for (const stage of ['save', 'restore']) {
      if (stage === 'restore') {
        const saved = JSON.parse(fs.readFileSync(path.join(profile, 'workspace-session.json'), 'utf8'))
        expect(saved).toMatchObject({ version: 2, mode: 'protected', drafts: expect.any(String) })
        expect(JSON.stringify(saved)).not.toMatch(/commitMessage|修正登录状态|align monthly report/)
        expect(saved.tabs.map(tab => tab.path)).toEqual(paths)
        expect(saved.tabs.every(tab => Boolean(tab.identity))).toBe(true)
        expect(saved.tabs[1].historyMode).toBe(true)
        fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({
          appearance: { theme: 'dark', accent: 'teal' }, language: { locale: 'en-US' },
        }))
      }
      const output = runProbe('workspace-window.cjs', '[WORKSPACE-WINDOW] ', {
        env: { GITGLASS_WORKSPACE_SANDBOX: sandbox, GITGLASS_WORKSPACE_STAGE: stage },
      })
      expect(output).toBe(stage)
    }
    expect(fs.existsSync(path.join(profile, 'workspace-session.json'))).toBe(false)
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
  }
}, 180_000)

it('can copy an offline draft and reconnect the original checkout without giving its replacement any state', async () => {
  buildApplication()
  const sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-reconnect-')))
  const profile = path.join(sandbox, 'profile')
  const paths = ['customer', 'billing', 'replacement'].map(name => path.join(sandbox, name, 'api'))
  try {
    fs.mkdirSync(profile)
    for (const cwd of paths) {
      fs.mkdirSync(cwd, { recursive: true })
      const init = await new GitCommandService().run({
        cwd, argv: ['init', '-b', 'main'], source: 'background', intent: 'Create recovery fixture',
      })
      expect(init.ok).toBe(true)
      fs.writeFileSync(path.join(cwd, 'notes.txt'), cwd)
    }
    fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({
      language: { locale: 'en-US' }, appearance: { theme: 'dark', accent: 'teal' },
    }))
    fs.writeFileSync(path.join(profile, 'workspace-session.json'), JSON.stringify({
      version: 1, activePath: paths[0],
      tabs: paths.slice(0, 2).map((root, i) => ({ path: root, historyMode: false, commitMessage: 'task ' + i })),
    }))
    expect(runProbe('workspace-window.cjs', '[WORKSPACE-WINDOW] ', {
      attempts: 1, env: { GITGLASS_WORKSPACE_SANDBOX: sandbox, GITGLASS_WORKSPACE_STAGE: 'reconnect' },
    })).toBe('reconnect')
    for (const root of paths) {
      expect(fs.readFileSync(path.join(root, 'notes.txt'), 'utf8')).toBe(root)
      expect(fs.existsSync(path.join(root, '.git', 'index'))).toBe(false)
    }
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
  }
}, 90_000)

it('reveals the full active tab after branch data arrives, resizing and cycling a full session', async () => {
  buildApplication()
  const sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-many-tabs-')))
  try {
    const profile = path.join(sandbox, 'profile')
    fs.mkdirSync(profile)
    const tabs = Array.from({ length: MAX_SAVED_TABS }, (_, index) => ({
      path: path.join(sandbox, 'area ' + index + ' 仓库 [dev]', 'api'),
      commitMessage: 'draft ' + index, historyMode: false,
    }))
    // Only the two endpoints should need to exist. The other tabs are offline.
    const last = tabs.at(-1)
    for (const { path: cwd } of [tabs[0], last]) {
      fs.mkdirSync(cwd, { recursive: true })
      const init = await new GitCommandService().run({
        cwd, argv: ['init', '-b', 'feature/fix-empty-report'], source: 'background', intent: 'Create test repository',
      })
      expect(init.ok).toBe(true)
      fs.writeFileSync(path.join(cwd, 'notes.txt'), 'local edit')
    }
    for (let i = 0; i < 200; i++) {
      fs.writeFileSync(path.join(last.path, 'row-' + String(i).padStart(3, '0') + '.txt'), 'local edit')
    }
    const file = path.join(profile, 'workspace-session.json')
    fs.writeFileSync(file, JSON.stringify({ version: 1, tabs, activePath: last.path }))
    expect(runProbe('workspace-window.cjs', '[WORKSPACE-WINDOW] ', {
      env: { GITGLASS_WORKSPACE_SANDBOX: sandbox, GITGLASS_WORKSPACE_STAGE: 'many-tabs' },
    })).toBe('many-tabs')
    const migrated = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(migrated).toMatchObject({ version: 2, mode: 'protected', activePath: last.path, drafts: expect.any(String) })
    expect(migrated.tabs.map(tab => tab.path)).toEqual(tabs.map(tab => tab.path))
    expect(migrated.tabs.filter(tab => tab.identity).map(tab => tab.path)).toEqual([tabs[0].path, last.path])
    expect(JSON.stringify(migrated)).not.toMatch(/commitMessage|draft 0|draft 63/)
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
  }
}, 180_000)

it('retains an offline update draft across a second restart until its own repository opens', async () => {
  buildApplication()
  const sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-offline-update-')))
  const profile = path.join(sandbox, 'profile')
  const A = path.join(sandbox, 'customer', 'api')
  const B = path.join(sandbox, 'billing', 'api')
  const offline = path.join(sandbox, 'offline')
  try {
    fs.mkdirSync(profile)
    for (const cwd of [A, B]) {
      fs.mkdirSync(cwd, { recursive: true })
      const init = await new GitCommandService().run({ cwd, argv: ['init', '-b', 'main'], intent: 'Initialize test repository', source: 'background' })
      expect(init.ok).toBe(true)
      fs.writeFileSync(path.join(cwd, 'file.txt'), 'same filename')
    }
    fs.renameSync(A, offline)
    fs.writeFileSync(path.join(profile, 'recent-repos.json'), JSON.stringify({ paths: [B] }))
    fs.writeFileSync(path.join(profile, 'updates.json'), JSON.stringify({
      automatic: false, resume: { repoPath: A, commitMessage: 'update draft for customer', historyMode: false },
    }))
    for (const stage of ['update-offline', 'update-return']) {
      if (stage === 'update-return') fs.renameSync(offline, A)
      const output = runProbe('workspace-window.cjs', '[WORKSPACE-WINDOW] ', {
        attempts: 1, env: { GITGLASS_WORKSPACE_SANDBOX: sandbox, GITGLASS_WORKSPACE_STAGE: stage },
      })
      expect(output).toBe(stage)
    }
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
  }
}, 180_000)

it('binds the production preload to one activation even across repositories with identical names', async () => {
  buildApplication()
  const sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-workspace-main-')))
  try {
    fs.mkdirSync(path.join(sandbox, 'profile'))
    for (const name of ['one', 'two']) {
      const cwd = path.join(sandbox, name, 'api')
      fs.mkdirSync(cwd, { recursive: true })
      const init = await new GitCommandService().run({ cwd, argv: ['init', '-b', 'main'], source: 'background', intent: 'Create test repository' })
      expect(init.ok).toBe(true)
      fs.writeFileSync(path.join(cwd, 'notes.txt'), name)
    }
    const output = runProbe('workspace-main.cjs', '[WORKSPACE-MAIN] ', { env: { GITGLASS_WORKSPACE_SANDBOX: sandbox } })
    expect(output).toBe('OK')
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
  }
}, 120_000)
