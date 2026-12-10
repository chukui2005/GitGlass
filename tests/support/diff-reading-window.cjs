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
      width: 1024,
      height: 680,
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

    const waitForWorkspace = () => waitUntil(() => js(`(() => {
      const title = document.querySelector('.diff-title')
      const content = document.querySelector('.diff-content')
      if (!title || !content) return false
      return window.innerWidth === 1024
        && window.innerHeight === 680
        && title.textContent.includes('src/telemetry.ts')
        && content.textContent.includes('telemetry-telemetry')
    })()`), '工作区在 1024×680 下显示长行 Diff')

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

    await window.loadFile(path.join(root, 'dist', 'index.html'))
    await waitForWorkspace()
    window.show()
    await waitUntil(() => js('document.hasFocus() && !document.hidden'), '探针窗口获得焦点且可见')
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
        reset: group.querySelector('.settings-group-actions button').textContent,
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

    // —— 4. 重新加载页面 = 重启：三项偏好从偏好文件恢复 ——
    await window.loadFile(path.join(root, 'dist', 'index.html'))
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
      savedPreferences,
      screenshots: {
        directory: screenshotRoot,
        default: defaultScreenshot,
        wrappedZh: wrappedZhScreenshot,
        englishSettings: englishSettingsScreenshot,
        wrappedEnglish: englishScreenshot,
      },
    }))
    finish(0)
  } catch (error) {
    fail(error)
  }
})
