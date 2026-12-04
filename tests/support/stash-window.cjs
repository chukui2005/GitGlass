// v0.6.11 PR 1 end-to-end acceptance: real Electron window + real temp Git repo.
//
// Flow: 保存 Stash（含未跟踪文件）→ 切到另一分支 → 切回 → 应用 Stash。The preload
// reuses the production RepositoryService / GitCommandService / StashService, so the
// UI drives the real validation, argv construction and command ledger.
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const root = path.join(__dirname, '..', '..')
const screenshotRoot = process.env.GITGLASS_SCREENSHOT_DIR || path.join(root, '.screenshots', 'v0611-stash')
const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-stash-window-')))
const repository = path.join(temporaryRoot, 'work')
const profile = path.join(temporaryRoot, 'profile')
const STASH_MESSAGE = '保存登录页草稿'
fs.mkdirSync(repository)
fs.mkdirSync(profile)

app.setPath('userData', profile)
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('force-device-scale-factor', '1')

function finish(code) {
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  delete process.env.GITGLASS_STASH_ROOT
  try {
    fs.rmSync(temporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {}
  app.exit(code)
}
const fail = (error) => {
  console.error('[STASH-WINDOW-ERROR] ' + (error && error.stack ? error.stack : error))
  finish(1)
}
process.on('uncaughtException', fail)
process.on('unhandledRejection', fail)
const watchdog = setTimeout(() => fail(new Error('Stash 联调探针 180 秒未完成')), 180_000)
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

// `core.autocrlf=false` keeps file bytes comparable: Git must not rewrite line
// endings on checkout or on `stash apply`, or "the same content came back" would
// be a coincidence about the machine's global Git config.
const git = (args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: repository, encoding: 'utf8', windowsHide: true })
const write = (relative, content) => fs.writeFileSync(path.join(repository, relative), content, 'utf8')
const read = (relative) => fs.readFileSync(path.join(repository, relative), 'utf8')
const status = () => git(['status', '--porcelain=v1'])
const stashIds = () => git(['stash', 'list', '--format=%H']).trim().split(/\r?\n/).filter(Boolean)
const snapshot = () => ({
  status: status(),
  diff: git(['diff']),
  cached: git(['diff', '--cached']),
  files: Object.fromEntries(['a.txt', 'notes.md'].map((name) => [name, fs.existsSync(path.join(repository, name)) ? read(name) : null])),
})

function buildFixture() {
  git(['init', '-q', '-b', 'main', '.'])
  git(['config', 'user.name', 'Stash Window Probe'])
  git(['config', 'user.email', 'stash-window@test.local'])
  git(['config', 'core.autocrlf', 'false'])
  write('a.txt', 'one\n')
  git(['add', '--', 'a.txt'])
  git(['commit', '-q', '-m', 'chore: seed'])
  // A second branch to switch to, with its own commit.
  git(['switch', '-q', '-c', 'task'])
  write('task.txt', 'task work\n')
  git(['add', '--', 'task.txt'])
  git(['commit', '-q', '-m', 'feat: task work'])
  git(['switch', '-q', 'main'])
  // The work in progress: staged + unstaged on one file, plus an untracked file.
  write('a.txt', 'staged line\n')
  git(['add', '--', 'a.txt'])
  write('a.txt', 'staged and unstaged line\n')
  write('notes.md', 'untracked notes\n')
}

async function capture(window, name) {
  const image = await window.webContents.capturePage()
  fs.mkdirSync(screenshotRoot, { recursive: true })
  fs.writeFileSync(path.join(screenshotRoot, `${name}.png`), image.toPNG())
  return image.toPNG().length
}

app.whenReady().then(async () => {
  let window
  try {
    buildFixture()
    const before = snapshot()
    if (before.status !== 'MM a.txt\n?? notes.md\n') throw new Error(`初始工作区不符合预期：${JSON.stringify(before.status)}`)
    process.env.GITGLASS_STASH_ROOT = repository

    window = new BrowserWindow({
      width: 1440,
      height: 900,
      show: false,
      useContentSize: true,
      paintWhenInitiallyHidden: true,
      webPreferences: {
        preload: path.join(__dirname, 'stash-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false,
      },
    })
    const js = (body) => window.webContents.executeJavaScript(body)
    window.webContents.on('console-message', (event) => {
      if (event.level === 'error') console.error('[RENDERER] ' + event.message)
    })
    await window.loadFile(path.join(root, 'dist', 'index.html'))
    await waitUntil(() => js(`Boolean(document.querySelector('.stash-panel')) && document.querySelector('.top-state code')?.textContent === 'main'`), '工作台与 Stash 区块出现')
    window.show()
    await waitUntil(() => js('document.hasFocus() && !document.hidden'), '联调窗口可见')

    const setInput = (selector, value) => js(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)})
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, ${JSON.stringify(value)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return input.value
    })()`)
    const clickByText = (selector, text) => js(`(() => {
      const button = [...document.querySelectorAll(${JSON.stringify(selector)})].find((node) => node.textContent.includes(${JSON.stringify(text)}))
      if (!button) return false
      button.click()
      return true
    })()`)

    // Clicking a branch row while another refresh still holds `loading` is a no-op
    // in the product (requestSwitch refuses to start), so the probe retries the
    // click until the reviewed plan actually appears instead of assuming one click
    // wins a race with the previous operation.
    const openBranchPlan = (branch) => waitUntil(async () => {
      if (await js(`Boolean([...document.querySelectorAll('.inspector-flow .primary-action')].find((node) => node.textContent.includes('确认切换分支')))`)) return true
      await js(`(() => {
        const row = [...document.querySelectorAll('.branch-row')].find((node) => node.textContent.includes(${JSON.stringify(branch)}))
        if (row && !row.disabled) row.click()
        return true
      })()`)
      await pause(120)
      return false
    }, `分支 ${branch} 的切换计划`)

    // Same for the confirm button: until the branch really moved, keep clicking.
    const confirmBranchPlan = (branch) => waitUntil(async () => {
      if (await js(`document.querySelector('.top-state code')?.textContent === ${JSON.stringify(branch)}`)) return true
      await clickByText('.inspector-flow .primary-action', '确认切换分支')
      await pause(120)
      return false
    }, `已切到 ${branch} 分支`)

    // A click on a button that is disabled while an operation runs is a no-op in
    // the product, so every reviewed step retries the click until its real result
    // shows up instead of assuming the first click landed.
    const clickUntil = (selector, text, ready, label) => waitUntil(async () => {
      if (await ready()) return true
      await clickByText(selector, text)
      await pause(120)
      return false
    }, label)

    // Do not poll Git while `git stash push` / `apply` is running: a concurrent
    // `git status` can contend for `.git/index.lock` and make the product's write
    // fail. Wait for the UI to close the reviewed plan and show its success
    // notice first, then read Git once.
    const confirmStashOperation = (label, confirmText, successText) => waitUntil(async () => {
      const state = await js(`(() => {
        const context = document.querySelector('.stash-context')
        const notice = document.querySelector('.app-notice')?.textContent || ''
        if (!context) return { context: false, confirm: false, notice, text: '' }
        const confirm = [...context.querySelectorAll('.primary-action')].some((node) => node.textContent.includes(${JSON.stringify(confirmText)}))
        return { context: true, confirm, notice, text: context.textContent || '' }
      })()`)
      if (!state.context) {
        if (!state.notice.includes(successText)) throw new Error(`${label}结束但没有成功提示：${state.notice || '(无)'}`)
        return state.notice
      }
      if (!state.confirm) throw new Error(`${label}失败：${state.text || '(没有确认按钮)'}`)
      await clickByText('.stash-context .primary-action', confirmText)
      await pause(120)
      return false
    }, `${label}完成`)

    // 1. 保存 Stash：预览 → 确认。
    await js(`[...document.querySelectorAll('.stash-actions button')].find((node) => node.getAttribute('aria-label') === '保存 Stash…').click()`)
    await waitUntil(() => js(`Boolean(document.querySelector('#stash-message'))`), '保存 Stash 预览面')
    await setInput('#stash-message', STASH_MESSAGE)
    await js(`document.querySelector('#stash-include-untracked').click()`)
    await clickUntil(
      '.stash-context .primary-action',
      '预览保存',
      () => js(`Boolean(document.querySelector('.stash-context .planned-command code'))`),
      '保存计划命令',
    )
    const saveCommand = await js(`document.querySelector('.stash-context .planned-command code').textContent`)
    const savePreview = await js(`document.querySelector('.stash-context').textContent`)
    const saveNotice = await confirmStashOperation('保存 Stash', '确认保存 Stash', '已保存 Stash')
    const saveStatus = status()
    const saveIds = stashIds()
    if (saveIds.length !== 1 || saveStatus !== '') {
      throw new Error(`保存 Stash 后 Git 状态不符：ids=${JSON.stringify(saveIds)} status=${JSON.stringify(saveStatus)} notice=${JSON.stringify(saveNotice)}`)
    }
    const stashId = saveIds[0]
    await waitUntil(() => js(`Boolean(document.querySelector('.stash-entry')) && document.querySelector('.stash-panel').textContent.includes('stash@{0}')`), '列表出现新条目')

    // 2. 切到另一条分支，做事，再切回来。
    await openBranchPlan('task')
    await confirmBranchPlan('task')
    if (!fs.existsSync(path.join(repository, 'task.txt'))) throw new Error('切到 task 后缺少 task.txt')
    await openBranchPlan('main')
    await confirmBranchPlan('main')
    const branchAfterRoundTrip = await js(`document.querySelector('.top-state code').textContent`)

    // 3. 应用同一条 Stash，并勾选「恢复暂存状态」比较索引。
    await clickUntil(
      '.stash-apply',
      '应用…',
      () => js(`Boolean(document.querySelector('.stash-context .planned-command code'))`),
      '应用计划命令',
    )
    const applyCommandWithoutIndex = await js(`document.querySelector('.stash-context .planned-command code').textContent`)
    // 选项改变 argv：界面必须重新预览，命令里出现 --index。
    await js(`(() => {
      const box = document.querySelector('#stash-restore-index')
      if (box && !box.checked) box.click()
      return true
    })()`)
    await waitUntil(() => js(`document.querySelector('.stash-context .planned-command code')?.textContent.includes('--index')`), '勾选「恢复暂存状态」后的计划')
    const applyCommand = await js(`document.querySelector('.stash-context .planned-command code').textContent`)
    const applyFacts = await js(`document.querySelector('.stash-context').textContent`)
    const applyNotice = await confirmStashOperation('应用 Stash', '确认应用 Stash', '已应用 Stash')
    await waitUntil(() => js(`Boolean(document.querySelector('.stash-entry'))`), '应用后条目仍然在列表里')

    const after = snapshot()
    const entriesAfterApply = stashIds()
    const ledger = await js(`window.gitglass.getLedger()`)
    const userRecords = ledger.filter((record) => record.source === 'user')
    const stashRecords = userRecords.filter((record) => record.intent === 'Save stash' || record.intent === 'Apply stash')
    const applyRecord = stashRecords.find((record) => record.intent === 'Apply stash')
    const conflicted = await js(`document.querySelectorAll('.stash-conflict-files li').length`)
    const screenshotBytes = await capture(window, 'v0611-stash-1440')

    console.log('[STASH-WINDOW] ' + JSON.stringify({
      repository,
      stashMessage: STASH_MESSAGE,
      saveCommand,
      applyCommandWithoutIndex,
      applyCommand,
      stashId,
      entriesAfterApply,
      branchAfterRoundTrip,
      saveNotice,
      applyNotice,
      before,
      after,
      restored: after.status === before.status && after.diff === before.diff && after.cached === before.cached,
      bytesRestored: JSON.stringify(after.files) === JSON.stringify(before.files),
      savePreviewMentions: {
        repository: savePreview.includes(repository.replace(/\\/g, '\\')),
        untracked: savePreview.includes('notes.md'),
        message: savePreview.includes(STASH_MESSAGE),
      },
      applyFactsNameEntry: applyFacts.includes(stashId),
      ledger: stashRecords.map((record) => ({ intent: record.intent, argv: record.argv, ok: record.ok, rejected: record.rejected === true })),
      applyOk: applyRecord?.ok === true,
      applyError: applyRecord ? `${applyRecord.stderr || ''}\n${applyRecord.stdout || ''}`.trim() : 'missing Apply stash record',
      userIntents: userRecords.map((record) => record.intent),
      conflictedPathsRendered: conflicted,
      screenshotBytes,
    }))
    finish(0)
  } catch (error) {
    fail(error)
  }
})
