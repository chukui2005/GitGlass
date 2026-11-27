// v0.6.11 PR 2 acceptance: real Electron window + real local Git repository.
//
// Scenario A: 预览并合并 → 冲突 → 重启窗口 → 恢复冲突视图 → 解决并继续。
// Scenario B: 冲突 → 预览并中止 → 真实 HEAD / 文件状态回到合并前。
// The preload runs the production GitCommandService / RepositoryService /
// MergeService, so every UI action goes through the merged code, and every
// checkpoint below re-reads the repository with an independent Git invocation.
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const root = path.join(__dirname, '..', '..')
const screenshotRoot = process.env.GITGLASS_SCREENSHOT_DIR || path.join(root, '.screenshots', 'v0611-merge')
const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-merge-window-')))
const profile = path.join(temporaryRoot, 'profile')
fs.mkdirSync(profile)

app.setPath('userData', profile)
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('force-device-scale-factor', '1')
// 探针会关掉窗口再开一个（「重启窗口」场景）。Electron 的默认行为是关掉最后一个窗口就
// 退出整个应用，那样第二次 loadFile 只会拿到 ERR_FAILED，所以这里自己接管生命周期。
app.on('window-all-closed', () => {})

function finish(code) {
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  delete process.env.GITGLASS_MERGE_REPOSITORY
  try {
    fs.rmSync(temporaryRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  } catch {}
  app.exit(code)
}
const fail = (error) => {
  console.error('[MERGE-WINDOW-ERROR] ' + (error && error.stack ? error.stack : error))
  finish(1)
}
process.on('uncaughtException', fail)
process.on('unhandledRejection', fail)
const watchdog = setTimeout(() => fail(new Error('合并窗口探针 150 秒未完成')), 150_000)
watchdog.unref?.()

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitUntil(check, label, timeout = 25_000) {
  const deadline = Date.now() + timeout
  let last
  for (;;) {
    last = await check()
    if (last) return last
    if (Date.now() >= deadline) throw new Error(`等待超时：${label}；最后观测值=${JSON.stringify(last)}`)
    await pause(25)
  }
}

const git = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true })
const write = (repo, relative, content) => fs.writeFileSync(path.join(repo, relative), content, 'utf8')
// CSS 属性选择器：aria-label 里可能有空格、中文标点或括号，必须带引号。
const labelSelector = (label) => `[aria-label=${JSON.stringify(label)}]`

// A repository whose `topic` branch and `main` branch change the same line, so a
// real merge stops on a content conflict. Each scenario gets its own folder: on
// Windows a worktree that a closed window still holds cannot be deleted fast.
function buildRepository(repo) {
  fs.mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { encoding: 'utf8', windowsHide: true })
  git(repo, ['config', 'user.name', 'Merge Probe'])
  git(repo, ['config', 'user.email', 'merge-probe@test.local'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  // 编辑器指向不存在的命令：合并一旦启动编辑器就会失败，探针因此能证明 --no-edit 生效。
  git(repo, ['config', 'core.editor', 'gitglass-editor-must-not-run'])
  write(repo, 'shared.txt', 'base\n')
  write(repo, 'keep.txt', 'keep\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'chore: base'])
  git(repo, ['switch', '-q', '-c', 'topic'])
  write(repo, 'shared.txt', 'topic\n')
  git(repo, ['commit', '-q', '-am', 'feat: topic change'])
  const topic = git(repo, ['rev-parse', 'HEAD']).trim()
  git(repo, ['switch', '-q', 'main'])
  write(repo, 'shared.txt', 'main\n')
  git(repo, ['commit', '-q', '-am', 'feat: main change'])
  return { base: git(repo, ['rev-parse', 'HEAD~1']).trim(), main: git(repo, ['rev-parse', 'HEAD']).trim(), topic }
}

async function capture(window, name) {
  const image = await window.webContents.capturePage()
  fs.mkdirSync(screenshotRoot, { recursive: true })
  fs.writeFileSync(path.join(screenshotRoot, `${name}.png`), image.toPNG())
  return image.toPNG().length
}

function createWindow(repo) {
  process.env.GITGLASS_MERGE_REPOSITORY = repo
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    useContentSize: true,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      preload: path.join(__dirname, 'merge-preload.cjs'),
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

async function openWorkbench(window) {
  const js = (body) => window.webContents.executeJavaScript(body)
  await window.loadFile(path.join(root, 'dist', 'index.html'))
  await waitUntil(() => js(`Boolean(document.querySelector(${JSON.stringify(labelSelector('合并分支'))}))`), '顶栏合并入口')
  window.show()
  await waitUntil(() => js('document.hasFocus() && !document.hidden'), '探针窗口可见')
  await waitUntil(() => js(`document.querySelector('.top-state code')?.textContent === 'main'`), '工作区读到 main 分支')
  return js
}

async function restart(window, repo) {
  window.destroy()
  const next = createWindow(repo)
  const js = await openWorkbench(next)
  return { window: next, js }
}

// 点击统一走「等按钮出现且可用再点」：界面在刷新期间会禁用控件，固定延时一定会翻车。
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

function clickTextWhenEnabled(js, text) {
  return waitUntil(
    () =>
      js(`(() => {
        const button = [...document.querySelectorAll('.context-panel button')].find((node) => node.textContent.trim() === ${JSON.stringify(text)})
        if (!button || button.disabled) return false
        button.click()
        return true
      })()`),
    `点击 ${text}`,
  )
}

async function setSelect(js, selector, value) {
  return js(`(() => {
    const select = document.querySelector(${JSON.stringify(selector)})
    if (!select) return null
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
    setter.call(select, ${JSON.stringify(value)})
    select.dispatchEvent(new Event('change', { bubbles: true }))
    return select.value
  })()`)
}

const panelMessage = (js) => js(`document.querySelector('.conflict-panel .conflict-message')?.textContent.trim() || ''`)

async function planAndConflict(js) {
  await clickWhenEnabled(js, labelSelector('合并分支'), '打开合并计划')
  await waitUntil(() => js(`Boolean(document.querySelector('#merge-target'))`), '合并计划面')
  await waitUntil(() => js(`[...document.querySelectorAll('#merge-target option')].some((option) => option.value === 'refs/heads/topic')`), '待合并引用列表')
  await setSelect(js, '#merge-target', 'refs/heads/topic')
  await clickTextWhenEnabled(js, '预览合并')
  await waitUntil(() => js(`Boolean(document.querySelector('.context-panel .planned-command code'))`), '合并计划命令')
  const plannedCommand = await js(`document.querySelector('.context-panel .planned-command code').textContent`)
  const previewFacts = await js(`[...document.querySelectorAll('.context-panel .file-facts dd code')].map((node) => node.textContent.trim())`)
  return { plannedCommand, previewFacts }
}

async function runScenarioA(repo) {
  const fixture = buildRepository(repo)
  let window = createWindow(repo)
  let js = await openWorkbench(window)

  // ---- 发起合并：选目标 → 预览 → 确认。
  const plan = await planAndConflict(js)
  const headBeforeMerge = git(repo, ['rev-parse', 'HEAD']).trim()
  await clickTextWhenEnabled(js, '确认合并')

  // ---- 冲突：界面与真实索引必须说同一件事。
  await waitUntil(() => js(`Boolean(document.querySelector(${JSON.stringify(labelSelector('选择冲突文件 shared.txt'))}))`), '冲突视图列出 shared.txt')
  const conflictNotice = await js(`document.querySelector('.app-notice')?.textContent.trim() || ''`)
  const conflictCodes = await js(`[...document.querySelectorAll('.conflict-panel .conflict-code')].map((node) => node.textContent.trim())`)
  const continueDisabled = await js(`Boolean(document.querySelector(${JSON.stringify(labelSelector('继续合并（创建合并提交）'))})?.disabled)`)
  // 冲突视图可能在这次刷新还在进行时先出现（按钮此时禁用），等它真正可用再记录。
  const abortEnabled = await waitUntil(
    () => js(`(() => { const b = document.querySelector(${JSON.stringify(labelSelector('中止合并'))}); return Boolean(b) && !b.disabled })()`),
    '中止合并可用',
  )
  const hintWhileConflicted = await js(`document.querySelector('.conflict-hint')?.textContent.trim() || ''`)
  const mergeHeadAfterConflict = git(repo, ['rev-parse', 'MERGE_HEAD']).trim()
  const unmergedAfterConflict = git(repo, ['diff', '--name-only', '--diff-filter=U']).trim().split(/\r?\n/).filter(Boolean)
  const openingContent = fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8')
  if (!openingContent.includes('<<<<<<<')) throw new Error('冲突文件里没有冲突标记')
  const conflictScreenshot = await capture(window, 'v0611-merge-conflict')
  // 账本住在渲染进程：重启窗口会换一个新的 GitCommandService，所以先把重启前的用户操作读出来。
  const ledgerBeforeRestart = await js(`window.gitglass.getLedger()`)
  const mergeRecords = ledgerBeforeRestart
    .filter((record) => record.source === 'user')
    .map((record) => ({ intent: record.intent, argv: record.argv, ok: record.ok, rejected: record.rejected === true }))

  // ---- 重启窗口：冲突视图必须自己回来（状态来自 Git，不来自内存）。
  const restarted = await restart(window, repo)
  window = restarted.window
  js = restarted.js
  await waitUntil(() => js(`Boolean(document.querySelector(${JSON.stringify(labelSelector('选择冲突文件 shared.txt'))}))`), '重启后恢复冲突视图')
  const afterRestart = {
    listed: true,
    continueDisabled: await js(`Boolean(document.querySelector(${JSON.stringify(labelSelector('继续合并（创建合并提交）'))})?.disabled)`),
    abortEnabled: await js(`(() => { const b = document.querySelector(${JSON.stringify(labelSelector('中止合并'))}); return Boolean(b) && !b.disabled })()`),
  }

  // ---- 从「历史审查」跳回冲突列表，确认键盘焦点落在第一个冲突文件上。
  await clickWhenEnabled(js, labelSelector('历史审查'), '切到历史审查')
  await waitUntil(() => js(`Boolean(document.querySelector('.reference-panel'))`), '历史审查视图')
  await clickWhenEnabled(js, labelSelector('处理冲突文件'), '处理冲突文件入口')
  const focusAfterJump = await waitUntil(
    () => js(`document.activeElement?.getAttribute('aria-label') || ''`),
    '冲突列表焦点',
    8_000,
  ).catch(() => '')

  // ---- 解决并暂存：标记已处理走现有暂存逻辑，继续只在索引干净后可用。
  // 合并进行中时顶栏横幅显示的是「仓库正在进行合并」，所以冲突相关的反馈落在冲突视图里。
  write(repo, 'shared.txt', 'resolved by probe\n')
  await js(`window.gitglass.__notifyRepositoryChanged('index')`)
  await clickWhenEnabled(js, labelSelector('标记 shared.txt 已处理'), '标记已处理')
  const stagedNotice = await waitUntil(() => panelMessage(js), '标记已处理的冲突视图反馈')
  await waitUntil(() => js(`(() => { const b = document.querySelector(${JSON.stringify(labelSelector('继续合并（创建合并提交）'))}); return Boolean(b) && !b.disabled })()`), '继续合并可用')
  const unmergedAfterStage = git(repo, ['diff', '--name-only', '--diff-filter=U']).trim()
  await clickWhenEnabled(js, labelSelector('继续合并（创建合并提交）'), '继续合并')
  await waitUntil(() => js(`!document.querySelector(${JSON.stringify(labelSelector('继续合并（创建合并提交）'))})`), '合并结束后冲突面板收起')

  const mergeCommit = {
    message: git(repo, ['log', '-1', '--pretty=%s']).trim(),
    parents: git(repo, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/),
    mergeHeadExists: fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')),
    status: git(repo, ['status', '--porcelain=v1']).trim(),
  }
  const ledgerAfterRestart = await js(`window.gitglass.getLedger()`)
  const userRecords = ledgerAfterRestart
    .filter((record) => record.source === 'user')
    .map((record) => ({ intent: record.intent, argv: record.argv, ok: record.ok, rejected: record.rejected === true }))
  const finalScreenshot = await capture(window, 'v0611-merge-continued')

  window.destroy()
  return {
    fixture,
    ...plan,
    headBeforeMerge,
    conflictNotice,
    conflictCodes,
    continueDisabled,
    abortEnabled,
    hintWhileConflicted,
    mergeRecords,
    mergeHeadAfterConflict,
    unmergedAfterConflict,
    afterRestart,
    focusAfterJump,
    stagedNotice,
    unmergedAfterStage,
    mergeCommit,
    userRecords,
    conflictScreenshot,
    finalScreenshot,
  }
}

async function runScenarioB(repo) {
  const fixture = buildRepository(repo)
  const window = createWindow(repo)
  const js = await openWorkbench(window)

  const plan = await planAndConflict(js)
  await clickTextWhenEnabled(js, '确认合并')
  await waitUntil(() => js(`Boolean(document.querySelector(${JSON.stringify(labelSelector('中止合并'))}))`), '冲突视图（中止场景）')

  const beforeAbort = {
    head: git(repo, ['rev-parse', 'HEAD']).trim(),
    status: git(repo, ['status', '--porcelain=v1']).trim(),
    content: fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'),
    mergeHead: git(repo, ['rev-parse', 'MERGE_HEAD']).trim(),
  }

  await clickWhenEnabled(js, labelSelector('中止合并'), '打开中止预览')
  await waitUntil(() => js(`Boolean(document.querySelector('.context-panel .planned-command code'))`), '中止计划命令')
  const abortCommand = await js(`document.querySelector('.context-panel .planned-command code').textContent`)
  const abortPreview = await js(`[...document.querySelectorAll('.context-panel .file-facts dd')].map((node) => node.textContent.trim())`)
  await clickTextWhenEnabled(js, '确认中止合并')
  await waitUntil(() => js(`!document.querySelector(${JSON.stringify(labelSelector('中止合并'))})`), '中止后冲突面板收起')
  // 中止结束本次合并：状态横幅消失，界面回到「仓库已回到正常状态」。
  const abortNotice = await waitUntil(
    () => js(`document.querySelector('.app-notice')?.textContent.includes('已回到正常状态') ? document.querySelector('.app-notice').textContent.trim() : ''`),
    '中止后的状态通知',
  )

  const afterAbort = {
    head: git(repo, ['rev-parse', 'HEAD']).trim(),
    status: git(repo, ['status', '--porcelain=v1']).trim(),
    content: fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'),
    mergeHeadExists: fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')),
    unmerged: git(repo, ['diff', '--name-only', '--diff-filter=U']).trim(),
  }
  const ledger = await js(`window.gitglass.getLedger()`)
  const abortRecords = ledger
    .filter((record) => record.source === 'user' && record.argv.includes('--abort'))
    .map((record) => ({ argv: record.argv, ok: record.ok }))
  const screenshot = await capture(window, 'v0611-merge-aborted')
  window.destroy()
  return { fixture, ...plan, beforeAbort, abortCommand, abortPreview, abortNotice, afterAbort, abortRecords, screenshot }
}

app.whenReady().then(async () => {
  try {
    const scenarioA = await runScenarioA(path.join(temporaryRoot, 'work-a'))
    const scenarioB = await runScenarioB(path.join(temporaryRoot, 'work-b'))
    console.log('[MERGE-WINDOW] ' + JSON.stringify({ scenarioA, scenarioB, screenshots: screenshotRoot }))
    finish(0)
  } catch (error) {
    fail(error)
  }
})
