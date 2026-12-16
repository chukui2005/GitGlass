// Diff 阅读偏好（设置 → 外观）的真窗口探针：真实 Electron 窗口 + 真实临时 Git 仓库
// + 真实 dist/ 构建，窗口固定在最小尺寸 1024×680，分别用中文和英文各测一遍。
//
// 它要回答的是自动化 jsdom 断言回答不了的问题：
//   1. 折行真的发生（行高变成多个视觉行），横向滚动条真的消失；
//   2. 字号与 Tab 宽度真的作用到计算样式上；
//   3. 每个源代码行仍是单独一条 `.diff-line`，行号文本一个没变；
//   4. 选中并复制的文本仍是源代码本身（制表符保留），不是排版后的文本；
//   5. 重新加载页面（= 重启）后三项偏好从偏好文件恢复。
//
// 所有等待都是轮询目标状态，不用固定 sleep。以 Electron 主进程方式运行：
//   npx electron tests/support/diff-reading-window.cjs
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const root = path.join(__dirname, '..', '..')
const screenshotRoot = process.env.GITGLASS_SCREENSHOT_DIR || path.join(root, '.screenshots', 'diff-reading')
const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-diff-reading-')))
const temporaryProfile = path.join(temporaryRoot, 'profile')
const preferencesFile = path.join(temporaryRoot, 'diff-reading.json')
const repository = path.join(temporaryRoot, 'GitGlass-long-lines')
fs.mkdirSync(temporaryProfile)
fs.mkdirSync(repository)

app.setPath('userData', temporaryProfile)
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('force-device-scale-factor', '1')

function finish(exitCode) {
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  delete process.env.GITGLASS_WORKBENCH_REPO
  delete process.env.GITGLASS_DIFF_PREFERENCES_FILE
  try {
    fs.rmSync(temporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {}
  app.exit(exitCode)
}

const fail = (error) => {
  console.error('[DIFF-READING-ERROR] ' + (error && error.stack ? error.stack : error))
  finish(1)
}
process.on('uncaughtException', fail)
process.on('unhandledRejection', fail)
const watchdog = setTimeout(() => fail(new Error('Diff 阅读探针 120 秒未完成')), 120_000)
watchdog.unref?.()

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(check, label, timeout = 20_000) {
  const deadline = Date.now() + timeout
  let last
  for (;;) {
    last = await check()
    if (last) return last
    if (Date.now() >= deadline) throw new Error(`等待超时：${label}；最后观测值=${JSON.stringify(last)}`)
    await pause(25)
  }
}

const git = (args) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', windowsHide: true })

const FILE_PATH = 'src/telemetry.ts'
const VIEWPORT = { width: 1024, height: 680 }
// 已暂存区域用的第二个文件：同样带一条长行，保证两段 Diff 都能复现块头折行。
const STAGED_PATH = 'src/telemetry-staged.ts'
// 一条 240 字符、以制表符缩进的长行：不折行时必然超出 1024px 窗口的中栏。
const LONG_LINE = `\tconst endpoint = "${'telemetry-'.repeat(24)}";`
const SHORT_LINE = '\tconst retries = 2;'

function write(relative, content) {
  const target = path.join(repository, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, 'utf8')
}

function buildRepository() {
  git(['init', '-q'])
  git(['symbolic-ref', 'HEAD', 'refs/heads/main'])
  git(['config', 'user.email', 'dev@example.com'])
  git(['config', 'user.name', 'GitGlass Dev'])
  write(FILE_PATH, [
    'export const telemetry = {',
    `\tconst endpoint = "${'telemetry-'.repeat(24)}";`,
    SHORT_LINE,
    '};',
    '',
  ].join('\n'))
  git(['add', '-A'])
  git(['commit', '-q', '-m', 'chore: seed the long-line fixture'])
  // 未暂存改动：长行本身变了（+ / − 各一行长代码），另外新增一行短代码。
  write(FILE_PATH, [
    'export const telemetry = {',
    `${LONG_LINE} // 长行注释`,
    SHORT_LINE,
    '\tconst sampled = true;',
    '};',
    '',
  ].join('\n'))
  // 已暂存改动：第二个文件先提交、再改长行并只把这一版写进索引。
  // 必须是「已跟踪文件的修改」，新增文件没有按块/按行入口。
  write(STAGED_PATH, [
    'export const stagedTelemetry = {',
    `\tconst endpoint = "${'staged-'.repeat(26)}";`,
    SHORT_LINE,
    '};',
    '',
  ].join('\n'))
  git(['add', '--', STAGED_PATH])
  git(['commit', '-q', '-m', 'chore: seed the staged long-line fixture'])
  write(STAGED_PATH, [
    'export const stagedTelemetry = {',
    `\tconst endpoint = "${'staged-'.repeat(26)}"; // 已暂存的长行`,
    SHORT_LINE,
    '\tconst sampled = false;',
    '};',
    '',
  ].join('\n'))
  git(['add', '--', STAGED_PATH])
}

const measure = `(() => {
  const content = document.querySelector('.diff-content')
  const rows = [...document.querySelectorAll('.diff-content .diff-line')]
  const longRow = [...document.querySelectorAll('.diff-content .diff-line.plus')]
    .find((row) => row.querySelector('code') && row.querySelector('code').textContent.startsWith('\\t'))
  const code = longRow ? longRow.querySelector('code') : null
  const style = content ? getComputedStyle(content) : null
  const codeStyle = code ? getComputedStyle(code) : null
  const numbers = rows.map((row) => [...row.querySelectorAll('.diff-line-number')].map((node) => node.textContent))
  return {
    viewport: { width: window.innerWidth, height: window.innerHeight },
    lang: document.documentElement.lang,
    wrap: document.documentElement.dataset.diffWrap,
    fontFamily: style ? style.fontFamily : null,
    fontSize: style ? style.fontSize : null,
    lineHeight: style ? style.lineHeight : null,
    tabSize: codeStyle ? codeStyle.tabSize : null,
    whiteSpace: codeStyle ? codeStyle.whiteSpace : null,
    overflowX: content ? content.scrollWidth - content.clientWidth : null,
    documentOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    rows: rows.length,
    numbers,
    longRowHeight: longRow ? Math.round(longRow.getBoundingClientRect().height) : null,
    longRowWidth: longRow ? Math.round(longRow.getBoundingClientRect().width) : null,
    longRowCode: code ? code.textContent : null,
    longRowCodeLength: code ? code.textContent.length : null,
  }
})()`

// 选中长行的代码并读回选区文本：折行只改变排版，复制出来的仍是源代码（含制表符）。
const copyLongLine = `(() => {
  const rows = [...document.querySelectorAll('.diff-content .diff-line.plus')]
  const row = rows.find((candidate) => candidate.querySelector('code') && candidate.querySelector('code').textContent.startsWith('\\t'))
  if (!row) return null
  const range = document.createRange()
  range.selectNodeContents(row.querySelector('code'))
  const selection = window.getSelection()
  selection.removeAllRanges()
  selection.addRange(range)
  const text = selection.toString()
  selection.removeAllRanges()
  return text
})()`

// 折行时块头必须仍然可读：范围文字的可见宽度 > 0，块头高度回到一行到两行，
// 操作按钮全部可点。这条检查分别针对未暂存与已暂存两段 Diff 的按行选择状态。
const measureHunkHeader = `(() => {
  const content = document.querySelector('.diff-content')
  const hunk = content ? content.querySelector('.diff-line.hunk') : null
  if (!hunk) return null
  const code = hunk.querySelector('code')
  const box = hunk.getBoundingClientRect()
  const codeBox = code ? code.getBoundingClientRect() : null
  const buttons = [...hunk.querySelectorAll('.diff-hunk-actions button')]
  return {
    hunkHeight: Math.round(box.height),
    hunkWidth: Math.round(box.width),
    rangeText: code ? code.textContent.trim() : null,
    rangeWidth: codeBox ? Math.round(codeBox.width) : 0,
    rangeVisibleWidth: codeBox ? Math.round(Math.min(codeBox.width, codeBox.right) - Math.max(codeBox.left, 0)) : 0,
    rangeScrollWidth: code ? code.scrollWidth : 0,
    rangeLines: codeBox ? Math.round(codeBox.height / Math.max(1, Number.parseFloat(getComputedStyle(code).lineHeight) || 1)) : 0,
    buttons: buttons.map((button) => {
      const rect = button.getBoundingClientRect()
      return {
        label: button.getAttribute('aria-label') || button.textContent.trim(),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        disabled: button.disabled,
        inViewport: rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= window.innerHeight,
      }
    }),
    contentOverflowX: content.scrollWidth - content.clientWidth,
    documentOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
})()`

async function capture(window, name) {
  const image = await window.webContents.capturePage()
  fs.mkdirSync(screenshotRoot, { recursive: true })
  fs.writeFileSync(path.join(screenshotRoot, `${name}.png`), image.toPNG())
  return image.toPNG().length
}

app.whenReady().then(async () => {
  let window
  try {
    buildRepository()
    process.env.GITGLASS_WORKBENCH_REPO = repository
    process.env.GITGLASS_DIFF_PREFERENCES_FILE = preferencesFile

    window = new BrowserWindow({
      width: 1100,
      height: 740,
      show: false,
      useContentSize: true,
      paintWhenInitiallyHidden: true,
      webPreferences: {
        preload: path.join(__dirname, 'workbench-preload.cjs'),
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

    const readViewport = () => js('({ width: window.innerWidth, height: window.innerHeight })')
    const waitForViewport = async () => {
      let viewport
      try {
        await waitUntil(async () => {
          viewport = await readViewport()
          return viewport.width === VIEWPORT.width && viewport.height === VIEWPORT.height
        }, `视口稳定在 ${VIEWPORT.width}×${VIEWPORT.height}`)
      } catch (error) {
        throw new Error(`${error.message}；渲染视口=${JSON.stringify(viewport)}；窗口内容尺寸=${JSON.stringify(window.getContentSize())}`, { cause: error })
      }
    }

    const readWorkspace = () => js(`(() => ({
      title: document.querySelector('.diff-title')?.textContent || '',
      rows: document.querySelectorAll('.diff-content .diff-line').length,
      containsLongLine: document.querySelector('.diff-content')?.textContent.includes('telemetry-telemetry') || false,
    }))()`)
    const waitForWorkspace = async () => {
      let workspace
      try {
        await waitUntil(async () => {
          workspace = await readWorkspace()
          return workspace.title.includes(FILE_PATH) && workspace.containsLongLine
        }, '工作区显示未暂存的长行 Diff')
      } catch (error) {
        throw new Error(`${error.message}；Diff 状态=${JSON.stringify(workspace)}`, { cause: error })
      }
    }

    // 仓库里有两个文件，打开后默认选中的可能是已暂存的那个：先显式选中未暂存文件。
    const openUnstagedDiff = () => waitUntil(() => js(`(() => {
      const section = [...document.querySelectorAll('.file-section')]
        .find((node) => /未暂存改动|Unstaged changes/.test(node.textContent))
      if (!section) return false
      const row = [...section.querySelectorAll('.file-select')]
        .find((node) => (node.getAttribute('title') || '').includes(${JSON.stringify(FILE_PATH)}))
      if (!row) return false
      row.click()
      return true
    })()`), '选中未暂存的长行文件')

    const openSettings = () => waitUntil(() => js(`(() => {
      const gear = document.querySelector('.settings-trigger')
      if (!gear) return false
      gear.click()
      const dialog = document.querySelector('dialog.settings-dialog')
      return Boolean(dialog && dialog.open)
    })()`), '设置对话框打开')

    const closeSettings = () => waitUntil(() => js(`(() => {
      const dialog = document.querySelector('dialog.settings-dialog')
      // 已经关闭：这就是目标状态（React 卸载对话框需要一次提交）。
      if (!dialog) return true
      const close = dialog.querySelector('.settings-heading [aria-label="关闭设置"], .settings-heading [aria-label="Close settings"]')
      if (close) close.click()
      return false
    })()`), '设置对话框关闭')

    // 通过真实的设置控件改偏好（不是直接写 CSS 变量）。
    const setSelect = (selector, value) => js(`(() => {
      const select = document.querySelector(${JSON.stringify(selector)})
      if (!select) return false
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
      setter.call(select, ${JSON.stringify(String(value))})
      select.dispatchEvent(new Event('change', { bubbles: true }))
      return select.value
    })()`)

    const chooseWrap = (label) => js(`(() => {
      const radio = [...document.querySelectorAll('dialog.settings-dialog input[name="diff-reading-wrap"]')]
        .find((input) => input.closest('label') && input.closest('label').textContent.trim() === ${JSON.stringify(label)})
      if (!radio) return false
      radio.click()
      return radio.checked
    })()`)

    const chooseLanguage = (label) => js(`(() => {
      const radio = [...document.querySelectorAll('dialog.settings-dialog input[name="settings-language"]')]
        .find((input) => input.closest('label') && input.closest('label').textContent.trim() === ${JSON.stringify(label)})
      if (!radio) return false
      radio.click()
      return radio.checked
    })()`)

    // 按行选择：点块头里的「按行选择 / Select lines」，再选一条改动行。
    const beginLineSelection = () => waitUntil(() => js(`(() => {
      const buttons = [...document.querySelectorAll('.diff-line.hunk .diff-hunk-actions button')]
      const button = buttons.find((node) => /^(按行选择此块|Select lines)/.test(node.getAttribute('aria-label') || ''))
      if (!button) {
        window.__hunkDebug = buttons.map((node) => (node.getAttribute('aria-label') || node.textContent.trim()) + ':' + node.disabled)
        return false
      }
      if (button.disabled) {
        window.__hunkDebug = 'disabled:' + button.getAttribute('aria-label')
        return false
      }
      button.click()
      return true
    })()`).catch(async (error) => {
      const debug = await js('window.__hunkDebug || null')
      throw new Error(`${error.message}；块头按钮=${JSON.stringify(debug)}`)
    }), '进入按行选择')

    const selectOneLine = () => waitUntil(() => js(`(() => {
      const toggle = document.querySelector('.diff-line .diff-marker-toggle:not([disabled])')
      if (!toggle) return false
      toggle.click()
      return true
    })()`), '选中一条改动行')

    const cancelLineSelection = () => waitUntil(() => js(`(() => {
      const cancel = [...document.querySelectorAll('.diff-line-selection button')]
        .find((node) => /^(取消按行选择|Clear the line selection)/.test(node.getAttribute('aria-label') || ''))
      if (!cancel) return true
      cancel.click()
      return false
    })()`), '退出按行选择')

    // 已暂存 / 未暂存两段 Diff 之间的切换。
    const selectArea = (area, filePath = null) => waitUntil(() => js(`(() => {
      const wanted = ${JSON.stringify(area)} === 'staged'
        ? /已暂存改动|Staged changes/
        : /未暂存改动|Unstaged changes/
      const section = [...document.querySelectorAll('.file-section')].find((node) => wanted.test(node.textContent))
      if (!section) return false
      const rows = [...section.querySelectorAll('.file-select')]
      const row = ${JSON.stringify(filePath)}
        ? rows.find((node) => (node.getAttribute('title') || '').includes(${JSON.stringify(filePath)}))
        : rows[0]
      if (!row) return false
      row.click()
      return true
    })()`), `选中 ${area} 区域的文件`)

    // 键盘位置：方向键定位一行后读回高亮行的代码与块头文案。
    const moveKeyboard = (times) => waitUntil(() => js(`(() => {
      const content = document.querySelector('.diff-content.keyboard-open')
      if (!content) return false
      content.focus()
      for (let step = 0; step < ${JSON.stringify(times)}; step += 1) {
        content.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      }
      return Boolean(document.querySelector('.diff-line.active'))
    })()`), '方向键定位到一行')

    const readKeyboardState = () => js(`(() => {
      const active = document.querySelector('.diff-line.active')
      const hunk = document.querySelector('.diff-line.hunk')
      return {
        activeCode: active ? active.querySelector('code').textContent : null,
        activeRow: active ? active.getAttribute('data-diff-row') : null,
        hunkText: hunk ? hunk.querySelector('code').textContent.trim() : null,
        activeCount: document.querySelectorAll('.diff-line.active').length,
      }
    })()`)

    const pressEnter = () => waitUntil(() => js(`(() => {
      const content = document.querySelector('.diff-content.keyboard-open')
      if (!content) return false
      content.focus()
      content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      return true
    })()`), 'Enter 打开当前行')

    await window.loadFile(path.join(root, 'dist', 'index.html'))
    window.show()
    await waitUntil(() => js('document.hasFocus() && !document.hidden'), '探针窗口获得焦点且可见')
    // Windows publishes the renderer's final viewport after the visible resize.
    window.setContentSize(VIEWPORT.width, VIEWPORT.height)
    await waitForViewport()
    await openUnstagedDiff()
    await waitForWorkspace()

    // —— 1. 默认值就是原来的显示效果：12px、不折行、8 列 Tab ——
    const defaults = await js(measure)
    if (defaults.wrap !== 'false') throw new Error(`默认不应该是折行：${defaults.wrap}`)
    if (defaults.fontSize !== '12px') throw new Error(`默认字号应为 12px：${defaults.fontSize}`)
    if (defaults.tabSize !== '8') throw new Error(`默认 Tab 宽度应为 8：${defaults.tabSize}`)
    if (defaults.whiteSpace !== 'pre') throw new Error(`默认应保留不折行：${defaults.whiteSpace}`)
    if (!(defaults.overflowX > 0)) throw new Error(`默认长行应该产生横向滚动：${defaults.overflowX}`)
    const defaultScreenshot = await capture(window, 'diff-reading-1024-zh-default')

    // —— 2. 在设置里改成 16px / 自动换行 / 2 列 Tab ——
    await openSettings()
    await waitUntil(() => setSelect('#diff-reading-font-size', 16), '字号下拉改为 16px')
    await waitUntil(() => setSelect('#diff-reading-tab-size', 2), 'Tab 宽度下拉改为 2')
    await waitUntil(() => chooseWrap('自动换行'), '自动换行打开')
    await waitUntil(() => js(`document.documentElement.dataset.diffWrap === 'true'
      && getComputedStyle(document.querySelector('.diff-content')).fontSize === '16px'
      && getComputedStyle(document.querySelector('.diff-content .diff-line code')).tabSize === '2'`), '三项偏好即时生效')
    await closeSettings()

    const wrapped = await js(measure)
    if (wrapped.overflowX > 1) throw new Error(`折行后仍有横向滚动：${wrapped.overflowX}`)
    if (wrapped.documentOverflowX > 1) throw new Error(`折行后窗口出现横向滚动：${wrapped.documentOverflowX}`)
    if (wrapped.whiteSpace !== 'pre-wrap') throw new Error(`折行应使用 pre-wrap：${wrapped.whiteSpace}`)
    if (wrapped.fontSize !== '16px') throw new Error(`字号应即时生效：${wrapped.fontSize}`)
    if (wrapped.tabSize !== '2') throw new Error(`Tab 宽度应即时生效：${wrapped.tabSize}`)
    if (wrapped.rows !== defaults.rows) throw new Error(`折行不应改变行数：${wrapped.rows} vs ${defaults.rows}`)
    if (JSON.stringify(wrapped.numbers) !== JSON.stringify(defaults.numbers)) {
      throw new Error('折行不应改变行号文本')
    }
    if (wrapped.longRowCode !== defaults.longRowCode) throw new Error('折行不应改变代码文本')
    if (!(wrapped.longRowHeight > Number.parseFloat(wrapped.lineHeight) * 2)) {
      throw new Error(`长行应在代码列内折成多行：height=${wrapped.longRowHeight}, line-height=${wrapped.lineHeight}`)
    }
    if (defaults.longRowHeight >= wrapped.longRowHeight) {
      throw new Error('折行前的长行不应该比折行后更高')
    }
    const copied = await js(copyLongLine)
    const expectedCopy = `${LONG_LINE} // 长行注释`
    if (copied !== expectedCopy) throw new Error(`复制的文本应与源代码一致：${JSON.stringify(copied)}`)
    const wrappedZhScreenshot = await capture(window, 'diff-reading-1024-zh-wrapped')

    // —— 3. 英文界面：同一个 1024×680 窗口，长行折行后不溢出 ——
    await openSettings()
    await waitUntil(() => chooseLanguage('English'), '界面语言切到 English')
    await waitUntil(() => js(`document.documentElement.lang === 'en-US'
      && Boolean(document.querySelector('dialog.settings-dialog'))`), '英文设置对话框渲染')
    const englishDialog = await js(`(() => {
      const dialog = document.querySelector('dialog.settings-dialog')
      const group = dialog.querySelector('[aria-labelledby="settings-diff-reading"]')
      const rows = [...group.querySelectorAll('.settings-row')]
      return {
        legend: group.querySelector('.settings-subheading').textContent,
        labels: rows.map((row) => row.querySelector('.settings-label').textContent),
        choices: [...group.querySelectorAll('.settings-choice span')].map((node) => node.textContent),
        reset: group.querySelector('.settings-reset').getAttribute('aria-label'),
        controlColumns: new Set([...dialog.querySelectorAll('.settings-choices')].map(el => el.getBoundingClientRect().left)).size,
        overflowBody: dialog.querySelector('.settings-body').scrollWidth - dialog.querySelector('.settings-body').clientWidth,
        overflowX: dialog.scrollWidth - dialog.clientWidth,
        fontLabel: dialog.querySelector('label[for="diff-reading-font-size"]').textContent,
        tabLabel: dialog.querySelector('label[for="diff-reading-tab-size"]').textContent,
        fontValue: dialog.querySelector('#diff-reading-font-size').value,
        tabValue: dialog.querySelector('#diff-reading-tab-size').value,
      }
    })()`)
    const englishSettingsScreenshot = await capture(window, 'diff-reading-1024-en-settings')
    await closeSettings()
    const english = await js(measure)
    if (english.lang !== 'en-US') throw new Error(`界面语言应为 en-US：${english.lang}`)
    if (english.overflowX > 1) throw new Error(`英文界面折行后仍有横向滚动：${english.overflowX}`)
    if (english.rows !== defaults.rows) throw new Error('切换语言不应改变行数')
    if (english.fontSize !== '16px' || english.tabSize !== '2') {
      throw new Error('切换语言不应重置 Diff 阅读偏好')
    }
    const englishScreenshot = await capture(window, 'diff-reading-1024-en-wrapped')

    // —— 3b. 英文 + 16px + 折行下的块头：按行选择时范围文字不能被操作区挤没 ——
    // 复现条件与缺陷一致：1024×680、英文、默认栏宽、16px、折行，点「Select lines」。
    const unstagedHunk = await (async () => {
      await beginLineSelection()
      await selectOneLine()
      const measured = await waitUntil(() => js(measureHunkHeader), '未暂存块头测量')
      const screenshot = await capture(window, 'diff-reading-1024-en-hunk-unstaged')
      await cancelLineSelection()
      return { ...measured, screenshotBytes: screenshot }
    })()

    // 已暂存区域：仓库里另有一个只改了长行的已暂存文件，在同一窗口里对它重复一次。
    await selectArea('staged', STAGED_PATH)
    await waitUntil(() => js(`Boolean(document.querySelector('.diff-title') && /Staged|已暂存/.test(document.querySelector('.diff-title').textContent))`), '已暂存 Diff 打开')
    const stagedHunkDebug = await js(`(() => ({
      title: document.querySelector('.diff-title') ? document.querySelector('.diff-title').textContent.replace(/\\s+/g, ' ') : null,
      hunkRows: document.querySelectorAll('.diff-content .diff-line.hunk').length,
      buttons: [...document.querySelectorAll('.diff-content .diff-line.hunk button')].map((node) => (node.getAttribute('aria-label') || node.textContent.trim()) + ':' + node.disabled),
      lineSupport: document.querySelector('.diff-content') ? document.querySelector('.diff-content').textContent.slice(0, 120) : null,
    }))()`)
    const stagedHunk = await (async () => {
      await beginLineSelection()
      await selectOneLine()
      const measured = await waitUntil(() => js(measureHunkHeader), '已暂存块头测量')
      const screenshot = await capture(window, 'diff-reading-1024-en-hunk-staged')
      await cancelLineSelection()
      return { ...measured, screenshotBytes: screenshot }
    })().catch((error) => {
      throw new Error(`${error.message}；已暂存块头=${JSON.stringify(stagedHunkDebug)}`)
    })

    for (const [label, state] of [['未暂存', unstagedHunk], ['已暂存', stagedHunk]]) {
      if (!state) throw new Error(`${label}块头没有渲染`)
      if (!state.rangeText) throw new Error(`${label}块头没有范围文字`)
      // 范围文字必须有真实可见宽度，而且没有被折成一列竖排。
      if (!(state.rangeVisibleWidth > 80)) {
        throw new Error(`${label}块头范围文字可见宽度过小：${state.rangeVisibleWidth}px（${state.rangeText}）`)
      }
      if (state.rangeLines > 3) {
        throw new Error(`${label}块头范围文字被折成 ${state.rangeLines} 行`)
      }
      // 块头高度回到正常量级：范围文字一行 + 操作按钮最多两行。缺陷时是 504px
      // （文字被挤成 0 宽后竖排），所以 160px 既能挡住回归，也不锁死按钮换行。
      if (state.hunkHeight > 160) {
        throw new Error(`${label}块头高度异常：${state.hunkHeight}px ${JSON.stringify(state)}`)
      }
      if (state.contentOverflowX > 1 || state.documentOverflowX > 1) {
        throw new Error(`${label}块头在折行下出现横向溢出：${state.contentOverflowX}/${state.documentOverflowX}`)
      }
      // 两个按钮都在视口内、尺寸正常、可点击。
      if (state.buttons.length < 2) throw new Error(`${label}块头按钮缺失：${JSON.stringify(state.buttons)}`)
      for (const button of state.buttons) {
        if (!(button.width > 0 && button.height > 0)) {
          throw new Error(`${label}块头按钮尺寸为 0：${button.label}`)
        }
        if (!button.inViewport) throw new Error(`${label}块头按钮不在视口内：${button.label}`)
      }
    }

    // 回到未暂存区域，为键盘位置的检查准备一个稳定的 Diff。
    await selectArea('unstaged')
    await waitUntil(() => js(`Boolean(document.querySelector('.diff-content.keyboard-open'))`), '未暂存 Diff 的键盘导航可用')

    // —— 3c. 键盘位置跨语言切换保留：高亮与 Enter 目标都不变 ——
    await moveKeyboard(2)
    const beforeLanguage = await readKeyboardState()
    if (!beforeLanguage.activeCode) throw new Error('方向键没有定位到任何行')
    await openSettings()
    await waitUntil(() => chooseLanguage('简体中文'), '界面语言切回中文')
    await closeSettings()
    await waitUntil(() => js(`document.documentElement.lang === 'zh-CN'`), '中文界面渲染')
    const afterLanguage = await readKeyboardState()
    if (afterLanguage.activeCount !== 1) throw new Error(`语言切换后高亮数量异常：${afterLanguage.activeCount}`)
    if (afterLanguage.activeRow !== beforeLanguage.activeRow) {
      throw new Error(`语言切换改变了高亮行：${beforeLanguage.activeRow} → ${afterLanguage.activeRow}`)
    }
    if (afterLanguage.activeCode !== beforeLanguage.activeCode) {
      throw new Error('语言切换改变了高亮行的代码')
    }
    // 块头文案确实跟着语言变了，说明重算发生了。
    if (afterLanguage.hunkText === beforeLanguage.hunkText) {
      throw new Error('语言切换没有刷新块头文案')
    }
    await pressEnter()
    const editorRequests = await waitUntil(async () => {
      const requests = await js('window.gitglass.__editorRequests()')
      return requests.length ? requests : false
    }, 'Enter 打开编辑器')
    const lastRequest = editorRequests[editorRequests.length - 1]
    if (lastRequest.line !== 2) {
      throw new Error(`Enter 没有跳到同一行：${JSON.stringify(lastRequest)}`)
    }
    if (!/telemetry\.ts$/.test(lastRequest.path)) {
      throw new Error(`Enter 打开的文件不对：${lastRequest.path}`)
    }

    // —— 4. 重新加载页面 = 重启：三项偏好从偏好文件恢复 ——
    await window.loadFile(path.join(root, 'dist', 'index.html'))
    await waitForViewport()
    await openUnstagedDiff()
    await waitForWorkspace()
    const restarted = await js(measure)
    if (restarted.wrap !== 'true' || restarted.fontSize !== '16px' || restarted.tabSize !== '2') {
      throw new Error(`重启后没有恢复偏好：${JSON.stringify({ wrap: restarted.wrap, fontSize: restarted.fontSize, tabSize: restarted.tabSize })}`)
    }
    const savedPreferences = JSON.parse(fs.readFileSync(preferencesFile, 'utf8'))

    console.log('[DIFF-READING] ' + JSON.stringify({
      repository,
      viewport: defaults.viewport,
      defaults: {
        wrap: defaults.wrap,
        fontSize: defaults.fontSize,
        lineHeight: defaults.lineHeight,
        tabSize: defaults.tabSize,
        whiteSpace: defaults.whiteSpace,
        overflowX: defaults.overflowX,
        rows: defaults.rows,
        longRowHeight: defaults.longRowHeight,
        longRowCodeLength: defaults.longRowCodeLength,
      },
      wrapped: {
        wrap: wrapped.wrap,
        fontSize: wrapped.fontSize,
        lineHeight: wrapped.lineHeight,
        tabSize: wrapped.tabSize,
        whiteSpace: wrapped.whiteSpace,
        overflowX: wrapped.overflowX,
        documentOverflowX: wrapped.documentOverflowX,
        rows: wrapped.rows,
        longRowHeight: wrapped.longRowHeight,
        longRowCodeLength: wrapped.longRowCodeLength,
        numbersUnchanged: JSON.stringify(wrapped.numbers) === JSON.stringify(defaults.numbers),
        codeUnchanged: wrapped.longRowCode === defaults.longRowCode,
      },
      copy: { expected: expectedCopy, received: copied, tabs: (copied.match(/\t/g) || []).length },
      english: {
        lang: english.lang,
        overflowX: english.overflowX,
        rows: english.rows,
        fontSize: english.fontSize,
        tabSize: english.tabSize,
        dialog: englishDialog,
      },
      restarted: {
        wrap: restarted.wrap,
        fontSize: restarted.fontSize,
        tabSize: restarted.tabSize,
        overflowX: restarted.overflowX,
      },
      hunkHeader: { unstaged: unstagedHunk, staged: stagedHunk },
      keyboard: {
        before: beforeLanguage,
        after: afterLanguage,
        lastEditorRequest: lastRequest,
      },
      savedPreferences,
      screenshots: {
        directory: screenshotRoot,
        default: defaultScreenshot,
        wrappedZh: wrappedZhScreenshot,
        englishSettings: englishSettingsScreenshot,
        wrappedEnglish: englishScreenshot,
        hunkUnstaged: unstagedHunk.screenshotBytes,
        hunkStaged: stagedHunk.screenshotBytes,
      },
    }))
    finish(0)
  } catch (error) {
    fail(error)
  }
})
