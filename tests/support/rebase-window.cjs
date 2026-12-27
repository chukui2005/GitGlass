// Interactive-rebase acceptance: real Electron window + real local Git repository.
//
// Scenario A: history → base → plan → fixup → confirm → real rewrite → verified
//             order, messages and file contents.
// Scenario B: reorder → conflict → real rebase state survives a window restart →
//             review all three recovery plans, then abort externally to restore HEAD.
// The preload runs the production InteractiveRebaseService, so every click goes
// through the same code the main process registers behind rebase:prepare/execute.
// Every checkpoint below re-reads the repository with an independent Git call.
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const root = path.join(__dirname, '..', '..')
const screenshotRoot = process.env.GITGLASS_SCREENSHOT_DIR || path.join(root, '.screenshots', 'interactive-rebase')
const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-rebase-window-')))
const profile = path.join(temporaryRoot, 'profile')
fs.mkdirSync(profile)

app.setPath('userData', profile)
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('force-device-scale-factor', '1')
// The probe closes a window and opens another ("restart" scenario). Electron quits
// the whole app when the last window closes, which would make the second loadFile
// fail with ERR_FAILED, so this probe owns the lifecycle itself.
app.on('window-all-closed', () => {})

function finish(code) {
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  delete process.env.GITGLASS_REBASE_REPOSITORY
  try {
    fs.rmSync(temporaryRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  } catch {}
  app.exit(code)
}
const fail = (error) => {
  console.error('[REBASE-WINDOW-ERROR] ' + (error && error.stack ? error.stack : error))
  finish(1)
}
process.on('uncaughtException', fail)
process.on('unhandledRejection', fail)
const watchdog = setTimeout(() => fail(new Error('变基窗口探针 180 秒未完成')), 180_000)
watchdog.unref?.()

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitUntil(check, label, timeout = 30_000) {
  const deadline = Date.now() + timeout
  let last
  for (;;) {
    last = await check()
    if (last) return last
    if (Date.now() >= deadline) throw new Error(`等待超时：${label}；最后观测值 ${JSON.stringify(last)}`)
    await pause(25)
  }
}

const git = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true })
const write = (repo, relative, content) => fs.writeFileSync(path.join(repo, relative), content, 'utf8')
const labelSelector = (label) => `[aria-label=${JSON.stringify(label)}]`
const read = (repo, relative) => fs.readFileSync(path.join(repo, relative), 'utf8')
const exists = (repo, relative) => fs.existsSync(path.join(repo, relative))

// A linear history with three independent commits, so reordering never conflicts.
function buildLinearRepository(repo) {
  fs.mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { encoding: 'utf8', windowsHide: true })
  git(repo, ['config', 'user.name', 'Rebase Probe'])
  git(repo, ['config', 'user.email', 'rebase-probe@test.local'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  // An editor that cannot run proves no step ever opens one.
  git(repo, ['config', 'core.editor', 'gitglass-editor-must-not-run'])
  git(repo, ['config', 'sequence.editor', 'gitglass-sequence-editor-must-not-run'])
  write(repo, 'a.txt', 'base\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'chore: base'])
  const base = git(repo, ['rev-parse', 'HEAD']).trim()
  write(repo, 'a.txt', 'one\n')
  git(repo, ['commit', '-q', '-am', 'feat: one'])
  const first = git(repo, ['rev-parse', 'HEAD']).trim()
  write(repo, 'b.txt', 'two\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'feat: two'])
  const second = git(repo, ['rev-parse', 'HEAD']).trim()
  write(repo, 'c.txt', 'three\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'feat: three'])
  const third = git(repo, ['rev-parse', 'HEAD']).trim()
  return { base, first, second, third, head: third }
}

// The same line changed on both commits, so reordering stops on a real conflict.
function buildConflictingRepository(repo) {
  fs.mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { encoding: 'utf8', windowsHide: true })
  git(repo, ['config', 'user.name', 'Rebase Probe'])
  git(repo, ['config', 'user.email', 'rebase-probe@test.local'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'core.editor', 'gitglass-editor-must-not-run'])
  git(repo, ['config', 'sequence.editor', 'gitglass-sequence-editor-must-not-run'])
  write(repo, 'shared.txt', 'line1\nline2\nline3\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'chore: base'])
  const base = git(repo, ['rev-parse', 'HEAD']).trim()
  write(repo, 'shared.txt', 'first\nline2\nline3\n')
  git(repo, ['commit', '-q', '-am', 'feat: first'])
  const first = git(repo, ['rev-parse', 'HEAD']).trim()
  write(repo, 'shared.txt', 'second\nline2\nline3\n')
  git(repo, ['commit', '-q', '-am', 'feat: second'])
  const second = git(repo, ['rev-parse', 'HEAD']).trim()
  return { base, first, second, head: second }
}

function createWindow(repo) {
  process.env.GITGLASS_REBASE_REPOSITORY = repo
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    useContentSize: true,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      preload: path.join(__dirname, 'rebase-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  })
  window.webContents.on('console-message', (event) => {
    if (event.level === 'error') console.error('[RENDERER] ' + event.message)
  })
  return window
}

async function openWorkbench(window, { expectBranch = 'main' } = {}) {
  const js = (body) => window.webContents.executeJavaScript(body)
  await window.loadFile(path.join(root, 'dist', 'index.html'))
  await waitUntil(() => js(`Boolean(document.querySelector(${JSON.stringify(labelSelector('历史审查'))}))`), '顶栏历史审查入口')
  window.show()
  await waitUntil(() => js('document.hasFocus() && !document.hidden'), '探针窗口可见')
  // 变基进行中 HEAD 是分离的（`git branch --show-current` 为空），所以重启场景
  // 只要求顶栏已经读到某个分支状态，而不是固定的分支名。
  await waitUntil(
    () => js(`Boolean(document.querySelector('.top-state code')?.textContent.trim())`),
    expectBranch ? `工作区读到 ${expectBranch} 分支` : '工作区读到分支状态',
  )
  if (expectBranch) {
    await waitUntil(() => js(`document.querySelector('.top-state code')?.textContent === ${JSON.stringify(expectBranch)}`), `工作区读到 ${expectBranch} 分支`)
  }
  return js
}

async function restart(window, repo, options = {}) {
  window.destroy()
  const next = createWindow(repo)
  const js = await openWorkbench(next, options)
  return { window: next, js }
}

function clickWhenEnabled(js, selector, label) {
  return waitUntil(
    () =>
      js(`(() => {
        const button = document.querySelector(${JSON.stringify(selector)})
        if (!button || button.disabled) return false
        button.click()
        return true
      })()`),
    label,
  )
}

function clickTextWhenEnabled(js, text, scope = '.context-panel') {
  return waitUntil(
    () =>
      js(`(() => {
        const button = [...document.querySelectorAll(${JSON.stringify(scope + ' button')})].find((node) => node.textContent.trim() === ${JSON.stringify(text)})
        if (!button || button.disabled) return false
        button.click()
        return true
      })()`),
    `点击 ${text}`,
  )
}

// History review → select the base commit → open the rebase planner.
async function openPlanner(js, subject) {
  await clickWhenEnabled(js, labelSelector('历史审查'), '切换到历史审查')
  await waitUntil(() => js(`Boolean(document.querySelector(${JSON.stringify(labelSelector(`查看提交 ${subject}`))}))`), '历史列表出现基点提交')
  await clickWhenEnabled(js, labelSelector(`查看提交 ${subject}`), '选中基点提交')
  await waitUntil(() => js("Boolean(document.querySelector('.commit-more summary'))"), '更多操作入口')
  await js("document.querySelector('.commit-more summary').click()")
  // 入口按钮的可访问名称来自可见文案（没有 aria-label），因此按文字点击。
  await clickTextWhenEnabled(js, '交互式变基', '.context-panel')
  await waitUntil(() => js(`Boolean(document.querySelector('.rebase-plan'))`), '变基计划面')
}

async function capture(window, name) {
  const image = await window.webContents.capturePage()
  fs.mkdirSync(screenshotRoot, { recursive: true })
  fs.writeFileSync(path.join(screenshotRoot, `${name}.png`), image.toPNG())
  return image.toPNG().length
}

const planFacts = (js) =>
  js(`(() => {
    const panel = document.querySelector('.rebase-plan')
    if (!panel) return null
    const facts = {}
    for (const row of panel.querySelectorAll('.file-facts > div')) {
      const key = row.querySelector('dt')?.textContent.trim()
      const value = row.querySelector('dd')?.textContent.trim()
      if (key) facts[key] = value
    }
    const entries = [...panel.querySelectorAll('.rebase-entry')].map((node) => ({
      code: node.querySelector('code')?.textContent.trim(),
      subject: node.querySelector('.rebase-entry-subject')?.textContent.trim(),
      note: node.querySelector('.rebase-entry-note')?.textContent.trim(),
    }))
    return {
      heading: panel.querySelector('h2')?.textContent.trim(),
      facts,
      entries,
      todo: panel.querySelector('.rebase-todo')?.textContent || '',
      command: panel.querySelector('.planned-command code')?.textContent.trim() || '',
      hint: panel.querySelector('.inspector-hint')?.textContent.trim() || '',
      confirmDisabled: Boolean([...panel.querySelectorAll('button')].find((node) => node.textContent.trim() === '确认改写')?.disabled),
    }
  })()`)

async function runScenarioA(repo) {
  const fixture = buildLinearRepository(repo)
  const window = createWindow(repo)
  const js = await openWorkbench(window)
  await openPlanner(js, 'chore: base')

  // ---- 计划：基点 / 分支 / 原 HEAD / 将改写的提交 / 顺序 / fixup 目标 / todo / 命令。
  const initialPlan = await waitUntil(async () => {
    const facts = await planFacts(js)
    return facts && facts.entries.length === 3 ? facts : false
  }, '变基计划加载')
  if (initialPlan.command !== `git rebase --interactive --no-autostash --no-autosquash -- ${fixture.base} main`) {
    throw new Error(`计划命令不符：${initialPlan.command}`)
  }
  if (!initialPlan.todo.includes(`pick ${fixture.first}`) || !initialPlan.todo.includes(`pick ${fixture.third}`)) {
    throw new Error(`todo 不符：${initialPlan.todo}`)
  }
  if (!initialPlan.confirmDisabled) throw new Error('原样顺序的计划必须禁用确认')
  const screenshotPlan = await capture(window, 'rebase-plan')

  // ---- fixup：把第二条合入第一条（保留第一条的说明）。
  await clickWhenEnabled(js, labelSelector(`把提交 ${fixture.second.slice(0, 7)} 改为 fixup`), '把第二条改为 fixup')
  const fixupPlan = await waitUntil(async () => {
    const facts = await planFacts(js)
    return facts && facts.entries.some((entry) => entry.note?.startsWith('fixup：')) ? facts : false
  }, 'fixup 计划刷新')
  if (fixupPlan.confirmDisabled) throw new Error('fixup 之后确认必须可用')
  const screenshotFixup = await capture(window, 'rebase-fixup')

  // ---- 确认：真实改写。
  await clickTextWhenEnabled(js, '确认改写')
  const notice = await waitUntil(
    () => js(`document.querySelector('.app-notice')?.textContent.trim() || ''`),
    '改写完成通知',
  )
  const planGone = await waitUntil(() => js(`!document.querySelector('.rebase-plan')`), '计划面关闭')

  const after = {
    head: git(repo, ['rev-parse', 'HEAD']).trim(),
    subjects: git(repo, ['log', '--reverse', '--format=%s', `${fixture.base}..HEAD`]).trim().split(/\r?\n/).filter(Boolean),
    hashes: git(repo, ['log', '--reverse', '--format=%H', `${fixture.base}..HEAD`]).trim().split(/\r?\n/).filter(Boolean),
    status: git(repo, ['status', '--porcelain=v1']).trim(),
    a: read(repo, 'a.txt'),
    b: read(repo, 'b.txt'),
    c: read(repo, 'c.txt'),
    rebaseStateLeft: exists(repo, '.git/rebase-merge') || exists(repo, '.git/rebase-apply'),
  }
  // 原 HEAD 仍可通过 reflog 找回。
  const reflog = git(repo, ['reflog', '--format=%H']).trim().split(/\r?\n/)
  const ledger = await js(`window.gitglass.getLedger()`)
  const executed = ledger
    .filter((record) => record.source === 'user' && record.argv[1] === 'rebase' && !record.rejected)
    .map((record) => ({ argv: record.argv, ok: record.ok, exitCode: record.exitCode }))
  const screenshotDone = await capture(window, 'rebase-done')
  window.destroy()
  return {
    fixture,
    initialPlan,
    fixupPlan,
    notice,
    planGone,
    after,
    originalHeadRecoverable: reflog.includes(fixture.head),
    executed,
    screenshots: { plan: screenshotPlan, fixup: screenshotFixup, done: screenshotDone },
  }
}

async function inspectRecovery(js) {
  return waitUntil(() => js(`(() => {
    const root = document.querySelector('.operation-recovery')
    if (!root?.querySelector('[data-action="abort"]:not(:disabled)')) return false
    return {
      commit: root.querySelector('code')?.title,
      hint: root.querySelector('.conflict-hint')?.textContent.trim(),
      actions: [...root.querySelectorAll('button')].map(item => [item.getAttribute('aria-label'), item.disabled]),
    }
  })()`), '变基恢复操作')
}

async function previewRecovery(js, action) {
  await clickWhenEnabled(js, '.operation-recovery [data-action="' + action + '"]', '预览恢复操作 ' + action)
  const command = await waitUntil(() => js(`document.querySelector('.recovery-command code')?.textContent`), '恢复命令')
  await clickTextWhenEnabled(js, '取消', '.recovery-dialog')
  await waitUntil(() => js(`!document.querySelector('.recovery-dialog')`), '取消恢复操作')
  return command
}

async function runScenarioB(repo) {
  const fixture = buildConflictingRepository(repo)
  let window = createWindow(repo)
  let js = await openWorkbench(window)
  await openPlanner(js, 'chore: base')
  await waitUntil(async () => {
    const facts = await planFacts(js)
    return facts && facts.entries.length === 2 ? facts : false
  }, '变基计划加载')

  // 交换两条提交：真实冲突。
  await clickWhenEnabled(js, labelSelector(`上移提交 ${fixture.second.slice(0, 7)}`), '上移第二条提交')
  await waitUntil(async () => {
    const facts = await planFacts(js)
    return facts && facts.entries[0]?.code === fixture.second.slice(0, 7) ? facts : false
  }, '顺序交换后的计划')
  await clickTextWhenEnabled(js, '确认改写')

  // 核对真实索引、冲突来源及当前可用的操作。
  await waitUntil(() => js(`Boolean(document.querySelector(${JSON.stringify(labelSelector('选择冲突文件 shared.txt'))}))`), '冲突面板列出 shared.txt')
  const recovery = await inspectRecovery(js)
  const banner = await waitUntil(
    () => js(`(() => { const text = document.querySelector('.app-notice')?.textContent || ''; return text.includes('变基') ? text.trim() : '' })()`),
    '停在变基状态的通知',
  )
  const continueMergeButton = await js(`Boolean(document.querySelector(${JSON.stringify(labelSelector('继续合并（创建合并提交）'))}))`)
  const conflictState = {
    unmerged: git(repo, ['diff', '--name-only', '--diff-filter=U']).trim().split(/\r?\n/).filter(Boolean),
    rebaseMergeExists: exists(repo, '.git/rebase-merge'),
    rebaseHeadExists: exists(repo, '.git/REBASE_HEAD'),
    headName: read(repo, '.git/rebase-merge/head-name').trim(),
    onto: read(repo, '.git/rebase-merge/onto').trim(),
    hasMarkers: read(repo, 'shared.txt').includes('<<<<<<<'),
    status: git(repo, ['status', '--porcelain=v1']).trim(),
  }
  const screenshotConflict = await capture(window, 'rebase-conflict')

  // ---- 重启窗口：真实 rebase 状态在磁盘上，界面必须自己认出来。
  const restarted = await restart(window, repo, { expectBranch: '' })
  window = restarted.window
  js = restarted.js
  const restartRecovery = await inspectRecovery(js)
  const restartBanner = await waitUntil(
    () => js(`(() => { const text = document.querySelector('.app-notice')?.textContent || ''; return text.includes('变基') ? text.trim() : '' })()`),
    '重启后的变基状态横幅',
  )
  const restartConflicts = await waitUntil(
    () => js(`(() => {
      const labels = [...document.querySelectorAll('.conflict-panel .conflict-select')].map((node) => node.getAttribute('aria-label'))
      return labels.length ? labels : false
    })()`),
    '重启后的冲突列表',
  )

  const skipCommand = await previewRecovery(js, 'skip')
  const abortCommand = await previewRecovery(js, 'abort')
  const unresolved = git(repo, ['diff', '--name-only', '--diff-filter=U']).trim()
  git(repo, ['checkout', '--theirs', '--', 'shared.txt'])
  await clickWhenEnabled(js, '.conflict-resolve', '标记变基冲突已处理')
  const continueCommand = await previewRecovery(js, 'continue')
  const stoppedCommit = git(repo, ['rev-parse', 'REBASE_HEAD']).trim()

  // 窗口外用真实 Git 命令中止；真实应用会由 .git 的 fs.watch 事件触发刷新，
  // 探针没有 watcher，因此投递同一个事件。
  git(repo, ['rebase', '--abort'])
  await js(`window.gitglass._probeNotifyRepositoryChanged('head')`)
  const afterAbort = {
    head: git(repo, ['rev-parse', 'HEAD']).trim(),
    status: git(repo, ['status', '--porcelain=v1']).trim(),
    content: read(repo, 'shared.txt'),
    rebaseMergeExists: exists(repo, '.git/rebase-merge'),
  }
  await waitUntil(() => js(`!document.querySelector('.conflict-panel')`), '中止后冲突面板收起')
  window.destroy()
  return {
    fixture,
    banner,
    recovery,
    restartRecovery,
    previews: { skipCommand, abortCommand, continueCommand, unresolved, stoppedCommit },
    continueMergeButton,
    conflictState,
    restartBanner,
    restartConflicts,
    afterAbort,
    screenshots: { conflict: screenshotConflict },
  }
}

// A linear history whose only commit renames old.txt → new.txt. The worktree keeps an
// ignored old.txt, so the first checkout of the base would delete it.
function buildRenameRepository(repo) {
  fs.mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { encoding: 'utf8', windowsHide: true })
  git(repo, ['config', 'user.name', 'Rebase Probe'])
  git(repo, ['config', 'user.email', 'rebase-probe@test.local'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'core.editor', 'gitglass-editor-must-not-run'])
  write(repo, 'old.txt', 'tracked\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'chore: base'])
  const base = git(repo, ['rev-parse', 'HEAD']).trim()
  git(repo, ['mv', 'old.txt', 'new.txt'])
  git(repo, ['commit', '-q', '-m', 'feat: rename old to new'])
  const renamed = git(repo, ['rev-parse', 'HEAD']).trim()
  write(repo, '.gitignore', 'old.txt\n')
  git(repo, ['add', '.gitignore'])
  git(repo, ['commit', '-q', '-m', 'chore: ignore old.txt'])
  write(repo, 'old.txt', 'LOCAL')
  return { base, renamed, head: git(repo, ['rev-parse', 'HEAD']).trim() }
}

// A linear history where the previewed branch is `main` and `side` points at the same
// commit: the plan must be pinned to `main`.
function buildTwoBranchRepository(repo) {
  fs.mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { encoding: 'utf8', windowsHide: true })
  git(repo, ['config', 'user.name', 'Rebase Probe'])
  git(repo, ['config', 'user.email', 'rebase-probe@test.local'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'core.editor', 'gitglass-editor-must-not-run'])
  write(repo, 'a.txt', 'base\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'chore: base'])
  const base = git(repo, ['rev-parse', 'HEAD']).trim()
  write(repo, 'a.txt', 'one\n')
  git(repo, ['commit', '-q', '-am', 'feat: one'])
  const first = git(repo, ['rev-parse', 'HEAD']).trim()
  write(repo, 'b.txt', 'two\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'feat: two'])
  const second = git(repo, ['rev-parse', 'HEAD']).trim()
  git(repo, ['branch', 'side'])
  return { base, first, second, head: second }
}

async function runScenarioC(repo) {
  const fixture = buildRenameRepository(repo)
  const window = createWindow(repo)
  const js = await openWorkbench(window)
  await openPlanner(js, 'chore: base')
  // 预览必须被阻止：第一次检出基点会删除被忽略的 old.txt。
  const alert = await waitUntil(
    () => js(`document.querySelector('.rebase-plan [role="alert"]')?.textContent.trim() || ''`),
    '被忽略文件保护提示',
  )
  const confirmGone = await js(`![...document.querySelectorAll('.rebase-plan button')].some((node) => node.textContent.trim() === '确认改写')`)
  const screenshot = await capture(window, 'rebase-ignored-file')
  const after = {
    old: read(repo, 'old.txt'),
    head: git(repo, ['rev-parse', 'HEAD']).trim(),
    status: git(repo, ['status', '--porcelain=v1']).trim(),
    rebaseState: exists(repo, '.git/rebase-merge'),
  }
  const ledger = await js(`window.gitglass.getLedger()`)
  const rebaseCommands = ledger.filter((record) => record.argv[1] === 'rebase' && !record.rejected)
  window.destroy()
  return { fixture, alert, confirmGone, after, rebaseCommands: rebaseCommands.length, screenshot }
}

async function runScenarioD(repo) {
  const fixture = buildTwoBranchRepository(repo)
  const window = createWindow(repo)
  const js = await openWorkbench(window)
  await openPlanner(js, 'chore: base')
  await waitUntil(async () => {
    const facts = await planFacts(js)
    return facts && facts.entries.length === 2 ? facts : false
  }, '变基计划加载')
  const command = await js(`document.querySelector('.rebase-plan .planned-command code')?.textContent.trim() || ''`)
  await clickWhenEnabled(js, labelSelector(`上移提交 ${fixture.second.slice(0, 7)}`), '上移第二条提交')
  await waitUntil(async () => {
    const facts = await planFacts(js)
    return facts && facts.entries[0]?.code === fixture.second.slice(0, 7) ? facts : false
  }, '顺序交换后的计划')
  const sideBefore = git(repo, ['rev-parse', 'refs/heads/side']).trim()
  await clickTextWhenEnabled(js, '确认改写')
  await waitUntil(() => js(`!document.querySelector('.rebase-plan')`), '计划面关闭')
  const after = {
    branch: git(repo, ['branch', '--show-current']).trim(),
    main: git(repo, ['rev-parse', 'refs/heads/main']).trim(),
    side: git(repo, ['rev-parse', 'refs/heads/side']).trim(),
    sideBefore,
    mainSubjects: git(repo, ['log', '--no-show-signature', '--reverse', '--format=%s', `${fixture.base}..main`]).trim().split(/\r?\n/).filter(Boolean),
    sideSubjects: git(repo, ['log', '--no-show-signature', '--reverse', '--format=%s', `${fixture.base}..side`]).trim().split(/\r?\n/).filter(Boolean),
  }
  window.destroy()
  return { fixture, command, after }
}

// A linear history used for the "another commit lands after the write gate" case.
function buildLateCommitRepository(repo) {
  fs.mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { encoding: 'utf8', windowsHide: true })
  git(repo, ['config', 'user.name', 'Rebase Probe'])
  git(repo, ['config', 'user.email', 'rebase-probe@test.local'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'core.editor', 'gitglass-editor-must-not-run'])
  write(repo, 'a.txt', 'base\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'chore: base'])
  const base = git(repo, ['rev-parse', 'HEAD']).trim()
  write(repo, 'a.txt', 'one\n')
  git(repo, ['commit', '-q', '-am', 'feat: one'])
  const first = git(repo, ['rev-parse', 'HEAD']).trim()
  write(repo, 'b.txt', 'two\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'feat: two'])
  const second = git(repo, ['rev-parse', 'HEAD']).trim()
  return { base, first, second, head: second }
}

async function runScenarioE(repo) {
  const fixture = buildLateCommitRepository(repo)
  const window = createWindow(repo)
  const js = await openWorkbench(window)
  await openPlanner(js, 'chore: base')
  await waitUntil(async () => {
    const facts = await planFacts(js)
    return facts && facts.entries.length === 2 ? facts : false
  }, '变基计划加载')
  await clickWhenEnabled(js, labelSelector(`上移提交 ${fixture.second.slice(0, 7)}`), '上移第二条提交')
  await waitUntil(async () => {
    const facts = await planFacts(js)
    return facts && facts.entries[0]?.code === fixture.second.slice(0, 7) ? facts : false
  }, '顺序交换后的计划')

  // 在「写前校验通过」与「Git 进程启动」之间，由窗口外的真实 Git 提交一个 late.txt。
  // 序列编辑器必须发现分支已经变化并拒绝这次改写。
  await js(`window.gitglass._probeInsertLateCommit(${JSON.stringify(repo)})`)
  await clickTextWhenEnabled(js, '确认改写')
  // 观察实际界面：通知文本、面板是否还在、以及真实仓库状态。
  const observe = () => js(`(() => {
    const panel = document.querySelector('.rebase-plan')
    return {
      notice: document.querySelector('.app-notice')?.textContent.trim() || '',
      planOpen: Boolean(panel),
      alert: panel?.querySelector('[role="alert"]')?.textContent.trim() || '',
    }
  })()`)
  const observed = await waitUntil(async () => {
    const state = await observe()
    return state.notice || state.alert ? state : false
  }, '序列编辑器拒绝后的界面状态')
  const notice = observed.notice
  const planStillOpen = observed.planOpen
  const after = {
    head: git(repo, ['rev-parse', 'HEAD']).trim(),
    subject: git(repo, ['log', '--no-show-signature', '-1', '--format=%s']).trim(),
    late: read(repo, 'late.txt'),
    lateTracked: git(repo, ['ls-files', 'late.txt']).trim(),
    branch: git(repo, ['branch', '--show-current']).trim(),
    status: git(repo, ['status', '--porcelain=v1']).trim(),
    rebaseMerge: exists(repo, '.git/rebase-merge'),
    rebaseApply: exists(repo, '.git/rebase-apply'),
  }
  const ledger = await js(`window.gitglass.getLedger()`)
  const succeeded = ledger.filter((record) => record.argv[1] === 'rebase' && record.source === 'user' && !record.rejected && record.ok)
  window.destroy()
  return { fixture, notice, planStillOpen, after, succeeded: succeeded.length }
}

// A linear history whose only commit renames old.txt → new.txt, with a `pre-rebase`
// hook that writes an ignored old.txt after the last main-process read.
function buildHookRepository(repo) {
  fs.mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { encoding: 'utf8', windowsHide: true })
  git(repo, ['config', 'user.name', 'Rebase Probe'])
  git(repo, ['config', 'user.email', 'rebase-probe@test.local'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'core.editor', 'gitglass-editor-must-not-run'])
  write(repo, 'old.txt', 'tracked\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'chore: base'])
  const base = git(repo, ['rev-parse', 'HEAD']).trim()
  git(repo, ['mv', 'old.txt', 'new.txt'])
  git(repo, ['commit', '-q', '-m', 'feat: rename old to new'])
  const renamed = git(repo, ['rev-parse', 'HEAD']).trim()
  write(repo, '.gitignore', 'old.txt\n')
  git(repo, ['add', '.gitignore'])
  git(repo, ['commit', '-q', '-m', 'chore: ignore old.txt'])
  const head = git(repo, ['rev-parse', 'HEAD']).trim()
  // 钩子先于序列编辑器运行：它在主进程复核之后写出被忽略的 old.txt。
  const hookPath = path.join(repo, '.git', 'hooks', 'pre-rebase')
  fs.mkdirSync(path.dirname(hookPath), { recursive: true })
  fs.writeFileSync(hookPath, "#!/bin/sh\nprintf 'LOCAL-FROM-HOOK' > old.txt\nexit 0\n", 'utf8')
  return { base, renamed, head }
}

async function runScenarioF(repo) {
  const fixture = buildHookRepository(repo)
  const window = createWindow(repo)
  const js = await openWorkbench(window)
  await openPlanner(js, 'chore: base')
  await waitUntil(async () => {
    const facts = await planFacts(js)
    return facts && facts.entries.length === 2 ? facts : false
  }, '变基计划加载')
  await clickWhenEnabled(js, labelSelector(`上移提交 ${fixture.head.slice(0, 7)}`), '上移忽略提交')
  await waitUntil(async () => {
    const facts = await planFacts(js)
    return facts && facts.entries[0]?.code === fixture.head.slice(0, 7) ? facts : false
  }, '顺序交换后的计划')
  await clickTextWhenEnabled(js, '确认改写')
  const observed = await waitUntil(async () => {
    const state = await js(`(() => {
      const panel = document.querySelector('.rebase-plan')
      return {
        notice: document.querySelector('.app-notice')?.textContent.trim() || '',
        planOpen: Boolean(panel),
        alert: panel?.querySelector('[role="alert"]')?.textContent.trim() || '',
      }
    })()`)
    return state.notice || state.alert ? state : false
  }, '钩子写出被忽略文件后的界面状态')
  const after = {
    old: fs.existsSync(path.join(repo, 'old.txt')) ? read(repo, 'old.txt') : null,
    oldTracked: git(repo, ['ls-files', 'old.txt']).trim(),
    head: git(repo, ['rev-parse', 'HEAD']).trim(),
    branch: git(repo, ['branch', '--show-current']).trim(),
    status: git(repo, ['status', '--porcelain=v1']).trim(),
    rebaseMerge: exists(repo, '.git/rebase-merge'),
    rebaseApply: exists(repo, '.git/rebase-apply'),
  }
  const ledger = await js(`window.gitglass.getLedger()`)
  const succeeded = ledger.filter((record) => record.argv[1] === 'rebase' && record.source === 'user' && !record.rejected && record.ok)
  window.destroy()
  return { fixture, notice: observed.notice, planStillOpen: observed.planOpen, after, succeeded: succeeded.length }
}

app.whenReady().then(async () => {
  try {
    const scenarioA = await runScenarioA(path.join(temporaryRoot, 'work-a'))
    const scenarioB = await runScenarioB(path.join(temporaryRoot, 'work-b'))
    const scenarioC = await runScenarioC(path.join(temporaryRoot, 'work-c'))
    const scenarioD = await runScenarioD(path.join(temporaryRoot, 'work-d'))
    const scenarioE = await runScenarioE(path.join(temporaryRoot, 'work-e'))
    const scenarioF = await runScenarioF(path.join(temporaryRoot, 'work-f'))
    console.log('[REBASE-WINDOW] ' + JSON.stringify({ scenarioA, scenarioB, scenarioC, scenarioD, scenarioE, scenarioF, screenshots: screenshotRoot }))
    finish(0)
  } catch (error) {
    fail(error)
  }
})
