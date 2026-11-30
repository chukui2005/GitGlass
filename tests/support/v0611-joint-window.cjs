// v0.6.11 joint acceptance: Stash + merge/conflicts in one real Electron window.
//
// This probe exists for the one interaction that only appears after the two PRs are
// merged: a **stash apply** that leaves an unmerged index *without* `MERGE_HEAD`.
// The shared conflict view has to list and resolve those files while offering no
// 继续合并 / 中止合并, and a real in-progress merge has to offer them. The same
// window therefore walks:
//
//   A. 预览并合并 → 冲突 → 重启窗口 → 恢复冲突视图 → 解决并暂存 → 继续合并
//   B. 预览并合并 → 冲突 → 中止合并 → 回到合并前
//   C. 保存 Stash → 切到任务分支 → 应用 Stash → 冲突交给共用冲突视图 → 解决
//
// Run as an Electron main process: npx electron tests/support/v0611-joint-window.cjs
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const root = path.join(__dirname, '..', '..')
const screenshotRoot = process.env.GITGLASS_SCREENSHOT_DIR || path.join(root, '.screenshots', 'v0611-joint')
const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-v0611-joint-')))
const repository = path.join(temporaryRoot, 'work')
const profile = path.join(temporaryRoot, 'profile')
const STASH_MESSAGE = '保存登录页草稿'
const CONFLICT_FILE = 'shared.txt'
fs.mkdirSync(repository)
fs.mkdirSync(profile)

app.setPath('userData', profile)
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('force-device-scale-factor', '1')
process.env.GITGLASS_JOINT_ROOT = repository
// 关闭最后一个窗口不能退出应用：探针用「新窗口」表示一次重启，默认的
// window-all-closed → quit 会让第二次 loadFile 只拿到 ERR_FAILED。
app.on('window-all-closed', () => {})

function finish(code) {
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  delete process.env.GITGLASS_JOINT_ROOT
  try {
    fs.rmSync(temporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {}
  app.exit(code)
}
const fail = (error) => {
  console.error('[V0611-JOINT-ERROR] ' + (error && error.stack ? error.stack : error))
  finish(1)
}
process.on('uncaughtException', fail)
process.on('unhandledRejection', fail)
const watchdog = setTimeout(() => fail(new Error('v0.6.11 联合验收探针 300 秒未完成')), 300_000)
watchdog.unref?.()

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitUntil(check, label, timeout = 30_000) {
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
// endings on checkout, merge or stash apply.
const git = (args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: repository, encoding: 'utf8', windowsHide: true }).trim()
const write = (relative, content) => fs.writeFileSync(path.join(repository, relative), content, 'utf8')
const head = () => git(['rev-parse', 'HEAD'])
const parents = () => git(['rev-list', '--parents', '-n', '1', 'HEAD']).split(/\s+/).slice(1)
const status = () => git(['status', '--porcelain=v1'])
const unmerged = () => git(['diff', '--name-only', '--diff-filter=U']).split(/\r?\n/).filter(Boolean)
const stashIds = () => git(['stash', 'list', '--format=%H']).split(/\r?\n/).filter(Boolean)
const mergeHead = () => {
  const file = path.join(repository, '.git', 'MERGE_HEAD')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : ''
}

function buildFixture() {
  git(['init', '-q', '-b', 'main', '.'])
  git(['config', 'user.name', 'Joint Probe'])
  git(['config', 'user.email', 'joint-probe@test.local'])
  git(['config', 'core.autocrlf', 'false'])
  write(CONFLICT_FILE, 'base\n')
  git(['add', '--', CONFLICT_FILE])
  git(['commit', '-q', '-m', 'chore: seed'])
  // Two branches that each rewrite the same line: merging either one conflicts.
  git(['switch', '-q', '-c', 'topic'])
  write(CONFLICT_FILE, 'topic\n')
  git(['commit', '-q', '-am', 'feat: topic edits shared line'])
  git(['switch', '-q', '-c', 'topic2', 'main'])
  write(CONFLICT_FILE, 'topic2\n')
  git(['commit', '-q', '-am', 'feat: topic2 edits shared line'])
  // Main must move too, or merging either branch would simply fast-forward and the
  // probe would never reach a real conflict.
  git(['switch', '-q', 'main'])
  write(CONFLICT_FILE, 'main work\n')
  git(['commit', '-q', '-am', 'feat: main edits shared line'])
}

async function capture(window, name) {
  const image = await window.webContents.capturePage()
  fs.mkdirSync(screenshotRoot, { recursive: true })
  fs.writeFileSync(path.join(screenshotRoot, `${name}.png`), image.toPNG())
  return image.toPNG().length
}

async function openWindow() {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    useContentSize: true,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      preload: path.join(__dirname, 'v0611-joint-preload.cjs'),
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
  window.webContents.on('preload-error', (_event, preloadPath, error) => {
    console.error('[PRELOAD-ERROR] ' + preloadPath + ' ' + (error && error.stack ? error.stack : error))
  })
  window.webContents.on('did-fail-load', (_event, code, description) => {
    console.error('[DID-FAIL-LOAD] ' + code + ' ' + description)
  })
  await window.loadFile(path.join(root, 'dist', 'index.html'))
  await waitUntil(() => js(`Boolean(document.querySelector('.top-state code')) && Boolean(document.querySelector('.status-panel'))`), '工作台出现')
  window.show()
  await waitUntil(() => js('document.hasFocus() && !document.hidden'), '联调窗口可见')
  return { window, js }
}

app.whenReady().then(async () => {
  let session
  try {
    buildFixture()
    const mainHeadBeforeMerge = head()
    const topicHead = git(['rev-parse', 'refs/heads/topic'])
    session = await openWindow()
    let { js } = session

    const clickByText = (selector, text) => js(`(() => {
      const button = [...document.querySelectorAll(${JSON.stringify(selector)})].find((node) => node.textContent.includes(${JSON.stringify(text)}))
      if (!button) return false
      button.click()
      return true
    })()`)
    const clickAria = (label) => js(`(() => {
      const button = document.querySelector('[aria-label="' + ${JSON.stringify(label)} + '"]')
      if (!button) return false
      button.click()
      return true
    })()`)
    const textOf = (selector) => js(`document.querySelector(${JSON.stringify(selector)})?.textContent || ''`)
    const countOf = (selector) => js(`document.querySelectorAll(${JSON.stringify(selector)}).length`)
    const ariaLabels = (selector) => js(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((node) => node.getAttribute('aria-label'))`)
    const disabledOf = (label) => js(`(() => {
      const button = document.querySelector('[aria-label="' + ${JSON.stringify(label)} + '"]')
      return button ? button.disabled : null
    })()`)
    const setInput = (selector, value) => js(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)})
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, ${JSON.stringify(value)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return input.value
    })()`)
    const setSelect = (selector, value) => js(`(() => {
      const select = document.querySelector(${JSON.stringify(selector)})
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
      setter.call(select, ${JSON.stringify(value)})
      select.dispatchEvent(new Event('change', { bubbles: true }))
      return select.value
    })()`)
    // A click on a control that is disabled while an operation runs is a no-op in
    // the product, so every reviewed step retries until the real result shows up.
    const clickUntil = (selector, text, ready, label) => waitUntil(async () => {
      if (await ready()) return true
      await clickByText(selector, text)
      await pause(120)
      return false
    }, label)

    const reviewMerge = async (ref) => {
      await waitUntil(async () => {
        if (await js(`Boolean(document.querySelector('#merge-target'))`)) return true
        await clickAria('合并分支')
        await pause(120)
        return false
      }, '合并计划面')
      await setSelect('#merge-target', ref)
      await clickUntil('.merge-plan .primary-action', '预览合并',
        () => js(`Boolean(document.querySelector('.merge-plan .planned-command code'))`), `合并 ${ref} 的计划`)
      const plannedCommand = await textOf('.merge-plan .planned-command code')
      const preview = await textOf('.merge-plan .file-facts')
      return { plannedCommand, preview }
    }

    const conflictFacts = async () => ({
      rows: await countOf('.conflict-panel .conflict-row'),
      names: await ariaLabels('.conflict-panel .conflict-select'),
      codes: await js(`[...document.querySelectorAll('.conflict-panel .conflict-code')].map((node) => node.textContent)`),
      actions: await ariaLabels('.conflict-actions button'),
      continueDisabled: await disabledOf('继续合并（创建合并提交）'),
      abortDisabled: await disabledOf('中止合并'),
      hints: await js(`[...document.querySelectorAll('.conflict-panel .conflict-hint')].map((node) => node.textContent)`),
    })

    // ---------------------------------------------------------------- A. merge → conflict → restart → resolve → continue
    const mergeReview = await reviewMerge('refs/heads/topic')
    await clickUntil('.merge-plan .primary-action', '确认合并', async () => unmerged().length > 0, '真实合并冲突')
    // 冲突视图的内容来自一次真实索引读取：等它渲染出来再取样，而不是抢在刷新之前。
    await waitUntil(async () => (await countOf('.conflict-panel .conflict-row')) > 0, '合并冲突进入冲突视图')
    // 冲突刚发生时 loading 还没落地，按钮因此短暂禁用；等真实可用性稳定后再取样。
    await waitUntil(async () => (await disabledOf('中止合并')) === false, '合并冲突的中止入口可用')
    const mergeHeadAfterConflict = mergeHead()
    const afterMergeConflict = await conflictFacts()

    // 重启窗口：真实进程里账本住在主进程，这里新建渲染进程，冲突视图必须自己恢复。
    await new Promise((resolve) => {
      session.window.once('closed', resolve)
      session.window.destroy()
    })
    session = await openWindow()
    js = session.js
    await waitUntil(() => unmerged().length > 0, '重启后索引仍是未合并状态')
    await waitUntil(async () => (await countOf('.conflict-panel .conflict-row')) > 0, '重启后冲突视图恢复')
    await waitUntil(async () => (await disabledOf('中止合并')) === false, '重启后中止入口可用')
    const afterRestart = await conflictFacts()

    // 解决：写入真实内容并用冲突视图的「标记已处理」暂存，索引成为最终裁决者。
    write(CONFLICT_FILE, 'resolved in joint probe\n')
    // 一次点击可能落在 loading 期间（产品里禁用即 no-op），所以按真实索引重试。
    await waitUntil(async () => {
      if (unmerged().length === 0) return true
      await clickAria(`标记 ${CONFLICT_FILE} 已处理`)
      await pause(150)
      return false
    }, '标记已处理后索引不再有未合并项')
    await waitUntil(() => js(`document.querySelector('.conflict-panel').textContent.includes('冲突已全部解决，可以继续合并。')`), '冲突视图给出可以继续的提示')
    await waitUntil(async () => (await disabledOf('继续合并（创建合并提交）')) === false, '继续合并按钮变为可用')
    const continueEnabled = true
    await waitUntil(async () => {
      if (parents().length === 2) return true
      await clickAria('继续合并（创建合并提交）')
      await pause(150)
      return false
    }, '继续合并产生真实的合并提交')
    const mergeCommit = { head: head(), parents: parents(), message: git(['log', '-1', '--pretty=%s']) }
    const mergedStatus = status()
    // 合并结束、索引干净后冲突视图自己收起。
    await waitUntil(() => js(`document.querySelector('.conflict-panel') === null`), '合并结束后冲突视图收起')
    const afterContinue = { mergeHead: mergeHead(), panelGone: true }

    // ---------------------------------------------------------------- B. merge → conflict → abort
    const mergeBase = head()
    const reviewAbort = await reviewMerge('refs/heads/topic2')
    await clickUntil('.merge-plan .primary-action', '确认合并', async () => unmerged().length > 0, '第二次真实合并冲突')
    const beforeAbortUnmerged = unmerged()
    await waitUntil(async () => {
      if (await js(`Boolean(document.querySelector('[aria-label="中止合并"]'))`)) return true
      await pause(120)
      return false
    }, '中止入口出现')
    await waitUntil(async () => {
      if (await js(`Boolean(document.querySelector('.merge-abort'))`)) return true
      await clickAria('中止合并')
      await pause(150)
      return false
    }, '中止确认面出现')
    await clickUntil('.merge-abort .primary-action', '确认中止合并', async () => mergeHead() === '' && head() === mergeBase, '中止后回到合并前')
    const afterAbort = { head: head(), expectedHead: mergeBase, status: status(), mergeHead: mergeHead(), unmerged: unmerged() }

    // ---------------------------------------------------------------- C. stash apply → conflict in the shared view
    // Git may exit before the renderer finishes processing the abort and refreshing the workbench.
    await waitUntil(() => js(`!document.querySelector('.conflict-panel') &&
      Boolean(document.querySelector('button[aria-label="保存 Stash…"]:not(:disabled)'))`), '中止完成后工作台恢复可操作')
    write(CONFLICT_FILE, 'stashed work\n')
    await waitUntil(async () => {
      if ((await textOf('.status-panel')).includes(CONFLICT_FILE)) return true
      // Index events in the automatic refresh quiet window are intentionally dropped.
      await js(`window.gitglass.__notifyRepositoryChanged('index')`)
      return false
    }, '工作区刷新出未暂存改动')
    await waitUntil(async () => {
      if (await js(`Boolean(document.querySelector('#stash-message'))`)) return true
      await clickAria('保存 Stash…')
      await pause(120)
      return false
    }, '保存 Stash 预览面')
    await setInput('#stash-message', STASH_MESSAGE)
    await clickUntil('.stash-context .primary-action', '预览保存',
      () => js(`Boolean(document.querySelector('.stash-context .planned-command code'))`), '保存 Stash 计划')
    const stashSaveCommand = await textOf('.stash-context .planned-command code')
    await clickUntil('.stash-context .primary-action', '确认保存 Stash',
      async () => stashIds().length === 1 && status() === '', 'Stash 已保存且工作区干净')
    const stashId = stashIds()[0]

    // 切到任务分支：工作区干净，切换计划才会出现。
    await waitUntil(async () => {
      if (await js(`[...document.querySelectorAll('.inspector-flow .primary-action')].some((node) => node.textContent.includes('确认切换分支'))`)) return true
      await js(`(() => {
        const row = [...document.querySelectorAll('.branch-row')].find((node) => node.textContent.includes('topic'))
        if (row && !row.disabled) row.click()
        return true
      })()`)
      await pause(120)
      return false
    }, '切到 topic 的计划')
    await clickUntil('.inspector-flow .primary-action', '确认切换分支',
      () => js(`document.querySelector('.top-state code')?.textContent === 'topic'`), '已切到 topic')

    await clickUntil('.stash-apply', '应用…',
      () => js(`Boolean(document.querySelector('.stash-context .planned-command code'))`), '应用 Stash 计划')
    const stashApplyCommand = await textOf('.stash-context .planned-command code')
    await clickUntil('.stash-context .primary-action', '确认应用 Stash',
      async () => unmerged().length > 0, 'Stash 应用产生真实冲突')
    await waitUntil(async () => (await countOf('.conflict-panel .conflict-row')) > 0, 'Stash 冲突进入共用冲突视图')
    const stashConflict = await conflictFacts()
    const stashApplyContext = await textOf('.stash-context')
    const stashEntriesAfterConflict = stashIds()
    const stashPanelText = await textOf('.stash-panel')
    // 冲突来自 stash apply：没有 MERGE_HEAD，继续 / 中止整块都不应出现。
    const stashConflictMergeHead = mergeHead()

    // 用共用冲突视图解决同一个文件。
    write(CONFLICT_FILE, 'resolved after stash apply\n')
    await waitUntil(async () => {
      if (unmerged().length === 0) return true
      await clickAria(`标记 ${CONFLICT_FILE} 已处理`)
      await pause(150)
      return false
    }, 'Stash 冲突解决后索引干净')
    await waitUntil(() => js(`document.querySelector('.conflict-panel') === null`), 'Stash 冲突解决后冲突视图收起')
    const conflictPanelGone = await js(`document.querySelector('.conflict-panel') === null`)

    const ledger = await js(`window.gitglass.getLedger()`)
    const userRecords = ledger.filter((record) => record.source === 'user')
    const screenshotBytes = await capture(session.window, 'v0611-joint-1440')

    console.log('[V0611-JOINT] ' + JSON.stringify({
      repository,
      mainHeadBeforeMerge,
      topicHead,
      merge: {
        plannedCommand: mergeReview.plannedCommand,
        previewNamesCommitIds: mergeReview.preview.includes(mainHeadBeforeMerge.slice(0, 7)),
        mergeHeadAfterConflict,
        afterConflict: afterMergeConflict,
        afterRestart,
        continueEnabled,
        mergeCommit,
        mergedStatus,
        afterContinue,
      },
      abort: {
        plannedCommand: reviewAbort.plannedCommand,
        beforeAbortUnmerged,
        afterAbort,
      },
      stash: {
        message: STASH_MESSAGE,
        saveCommand: stashSaveCommand,
        applyCommand: stashApplyCommand,
        id: stashId,
        mergeHead: stashConflictMergeHead,
        conflict: stashConflict,
        entriesAfterConflict: stashEntriesAfterConflict,
        panelStillListsEntry: stashEntriesAfterConflict.length === 1 && stashPanelText.includes('stash@{0}'),
        applyContextMentionsConflict: /冲突/.test(stashApplyContext) && stashApplyContext.includes(CONFLICT_FILE),
        conflictPanelGone,
      },
      ledger: userRecords.map((record) => ({ intent: record.intent, argv: record.argv, ok: record.ok })),
      screenshotBytes,
    }))
    finish(0)
  } catch (error) {
    fail(error)
  }
})
