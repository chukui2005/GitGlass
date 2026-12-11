const fs = require('node:fs')
const path = require('node:path')
const { spawn: nodeSpawn } = require('node:child_process')
const {
  DEFAULT_EDITOR,
  isAbsoluteEditorPath,
  isPreferencesStaleError,
  isPreferencesTooLargeError,
  isPreferencesUnreadableError,
  parseEditorUpdate,
} = require('./preferences-store.cjs')

// Editors are launched with a fixed argument array and `shell: false`. The
// renderer can only name a repository-relative file and an optional diff line;
// it can never supply a program, an argument, a working directory or a command
// string. The custom program itself is chosen in Settings through a native file
// dialog and persisted in the `editor` preference group.
const EDITOR_LABELS = Object.freeze({
  system: '系统默认程序',
  vscode: 'VS Code',
  idea: 'IntelliJ IDEA',
  custom: '手选程序',
})
const MAX_LINE = 10_000_000
const SHA256_PATTERN = /^[0-9a-f]{64}$/
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/
const OPEN_REQUEST_KEYS = new Set(['area', 'path', 'line', 'snapshot'])

/**
 * @typedef {'system' | 'vscode' | 'idea' | 'custom'} EditorKind
 * @typedef {{ kind: EditorKind, path: string }} EditorPreference
 * @typedef {{ ok: true, kind: EditorKind, command: string, supportsLine: boolean, label: string }
 *   | { ok: false, kind: EditorKind, reason: string }} ResolvedEditor
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function editorLabel(kind) {
  return EDITOR_LABELS[kind] || EDITOR_LABELS.system
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isRepositoryRelativePath(value) {
  if (typeof value !== 'string' || !value || value.length > 1024 || CONTROL_CHARACTER.test(value)) return false
  if (/^[\\/]|^[A-Za-z]:[\\/]/.test(value) || value === '.' || value === '..') return false
  return !value.split(/[\\/]/).some((part) => part === '..' || part === '.')
}

/**
 * The only request shape accepted from the renderer. `line` is a diff row's
 * new-side line number, `snapshot` is the snapshot returned by `getDiff`.
 *
 * @param {unknown} input
 * @returns {{ ok: true, area: 'staged' | 'unstaged', path: string, line: number | null, snapshot: string }
 *   | { ok: false, reason: string }}
 */
function normalizeEditorOpenRequest(input) {
  if (!isPlainObject(input)) return { ok: false, reason: '缺少编辑器打开请求。' }
  const value = /** @type {any} */ (input)
  if (Object.keys(value).some((key) => !OPEN_REQUEST_KEYS.has(key))) {
    return { ok: false, reason: '编辑器打开请求包含不支持的内容。' }
  }
  if (value.area !== 'staged' && value.area !== 'unstaged') {
    return { ok: false, reason: '编辑器打开请求必须说明已暂存或未暂存区域。' }
  }
  if (!isRepositoryRelativePath(value.path)) {
    return { ok: false, reason: '只能打开当前仓库中的相对路径。' }
  }
  const line = value.line === undefined || value.line === null ? null : value.line
  if (line !== null && (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1 || line > MAX_LINE)) {
    return { ok: false, reason: 'Diff 行号无效。' }
  }
  const snapshot = value.snapshot === undefined || value.snapshot === null ? '' : value.snapshot
  if (typeof snapshot !== 'string' || (snapshot !== '' && !SHA256_PATTERN.test(snapshot))) {
    return { ok: false, reason: 'Diff 版本标识无效。' }
  }
  return { area: value.area, path: value.path, line, snapshot, ok: true }
}

/**
 * The exact argv for each supported editor. VS Code and IntelliJ IDEA have a
 * documented line argument; the system default and a manually chosen program
 * only receive the file path, because GitGlass cannot assume their arguments.
 *
 * @param {EditorKind} kind
 * @param {string} filePath absolute path
 * @param {number | null} line
 * @returns {string[]}
 */
function editorArguments(kind, filePath, line) {
  if (line && kind === 'vscode') return ['--goto', `${filePath}:${line}:1`]
  if (line && kind === 'idea') return ['--line', String(line), filePath]
  return [filePath]
}

function supportsLineJump(kind) {
  return kind === 'vscode' || kind === 'idea'
}

/**
 * @param {string} filePath
 * @param {string} root
 * @returns {boolean}
 */
function isInsideRepository(filePath, root) {
  const relative = path.relative(root, filePath)
  return relative !== ''
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
}

function safeStat(statSync, candidate) {
  try {
    return statSync(candidate)
  } catch {
    return null
  }
}

/**
 * @param {(directory: string, options: { withFileTypes: true }) => import('node:fs').Dirent[]} readdirSync
 * @param {string} directory
 * @returns {import('node:fs').Dirent[]}
 */
function safeReaddir(readdirSync, directory) {
  try {
    return readdirSync(directory, { withFileTypes: true })
  } catch {
    return []
  }
}

/**
 * Look for one of `names` in the supplied directories. PATH entries are data:
 * every candidate is joined with `path.join` and checked, never executed through
 * a shell.
 *
 * @param {string[]} directories
 * @param {string[]} names
 * @param {{ existsSync: typeof fs.existsSync, statSync: typeof fs.statSync }} context
 * @returns {string}
 */
function findInDirectories(directories, names, context) {
  for (const directory of directories) {
    if (!directory) continue
    const cleaned = String(directory).replace(/^"(.*)"$/, '$1')
    if (!cleaned) continue
    for (const name of names) {
      const candidate = path.join(cleaned, name)
      const stat = safeStat(context.statSync, candidate)
      if (stat?.isFile()) return candidate
    }
  }
  return ''
}

/**
 * Bounded directory walk for JetBrains' versioned install folders. It never
 * follows symlinked directories and never leaves the supplied root.
 *
 * @param {string} root
 * @param {string[]} names
 * @param {{ existsSync: typeof fs.existsSync, statSync: typeof fs.statSync, readdirSync: typeof fs.readdirSync }} context
 * @param {number} maxDepth
 * @returns {string}
 */
function findBelow(root, names, context, maxDepth = 4) {
  const queue = [{ directory: root, depth: 0 }]
  while (queue.length) {
    const current = queue.shift()
    if (!current) break
    const found = findInDirectories([current.directory], names, context)
    if (found) return found
    if (current.depth >= maxDepth) continue
    for (const entry of safeReaddir(context.readdirSync, current.directory)) {
      if (!entry.isDirectory()) continue
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      queue.push({ directory: path.join(current.directory, entry.name), depth: current.depth + 1 })
    }
  }
  return ''
}

function pathDirectories(env) {
  const raw = env.PATH || env.Path || env.path || ''
  return String(raw).split(path.delimiter).filter(Boolean)
}

/**
 * @param {NodeJS.Platform} platform
 * @returns {string[]}
 */
function vscodeNames(platform) {
  return platform === 'win32' ? ['Code.exe', 'code.exe'] : ['code', 'code-insiders']
}

/**
 * @param {NodeJS.Platform} platform
 * @param {Record<string, string | undefined>} env
 * @param {{ existsSync: typeof fs.existsSync, statSync: typeof fs.statSync, readdirSync: typeof fs.readdirSync }} context
 * @returns {string}
 */
function findVscode(platform, env, context) {
  const fromPath = findInDirectories(pathDirectories(env), vscodeNames(platform), context)
  if (fromPath) return fromPath
  if (platform === 'win32') {
    const roots = [
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code') : '',
      env.PROGRAMFILES ? path.join(env.PROGRAMFILES, 'Microsoft VS Code') : '',
      env['PROGRAMFILES(X86)'] ? path.join(env['PROGRAMFILES(X86)'], 'Microsoft VS Code') : '',
      env.ProgramW6432 ? path.join(env.ProgramW6432, 'Microsoft VS Code') : '',
    ]
    return findInDirectories(roots, ['Code.exe'], context)
  }
  const roots = platform === 'darwin'
    ? ['/Applications/Visual Studio Code.app/Contents/Resources/app/bin']
    : ['/usr/share/code', '/usr/bin', '/snap/bin']
  return findInDirectories(roots, ['code'], context)
}

/**
 * @param {NodeJS.Platform} platform
 * @param {Record<string, string | undefined>} env
 * @param {{ existsSync: typeof fs.existsSync, statSync: typeof fs.statSync, readdirSync: typeof fs.readdirSync }} context
 * @returns {string}
 */
function findIdea(platform, env, context) {
  const names = platform === 'win32' ? ['idea64.exe', 'idea.exe'] : ['idea', 'idea.sh']
  const fromPath = findInDirectories(pathDirectories(env), names, context)
  if (fromPath) return fromPath
  const homes = [env.IDEA_HOME, env.INTELLIJ_IDEA_HOME]
    .filter((home) => typeof home === 'string' && home)
    .map((home) => (/[\\/]bin[\\/]?$/i.test(home) ? home : path.join(home, 'bin')))
  const fromHome = findInDirectories(homes, names, context)
  if (fromHome) return fromHome
  if (platform === 'win32') {
    const directRoots = [
      env.PROGRAMFILES ? path.join(env.PROGRAMFILES, 'JetBrains') : '',
      env['PROGRAMFILES(X86)'] ? path.join(env['PROGRAMFILES(X86)'], 'JetBrains') : '',
    ]
    for (const root of directRoots) {
      if (!root) continue
      const found = findBelow(root, names, context, 2)
      if (found) return found
    }
    // Per-user installs are one level deep (`%LOCALAPPDATA%\Programs\IntelliJ IDEA …`).
    if (env.LOCALAPPDATA) {
      for (const entry of safeReaddir(context.readdirSync, path.join(env.LOCALAPPDATA, 'Programs'))) {
        if (!entry.isDirectory() || !/^intellij/i.test(entry.name)) continue
        const found = findInDirectories([path.join(env.LOCALAPPDATA, 'Programs', entry.name, 'bin')], names, context)
        if (found) return found
      }
      // Toolbox keeps versioned installs below apps/<product>/ch-<n>/<build>/bin.
      const toolbox = path.join(env.LOCALAPPDATA, 'JetBrains', 'Toolbox', 'apps')
      for (const entry of safeReaddir(context.readdirSync, toolbox)) {
        if (!entry.isDirectory() || !/^IDEA/i.test(entry.name)) continue
        const found = findBelow(path.join(toolbox, entry.name), names, context, 4)
        if (found) return found
      }
    }
    return ''
  }
  if (platform === 'darwin') {
    return findInDirectories(['/Applications/IntelliJ IDEA.app/Contents/MacOS'], ['idea'], context)
  }
  return findInDirectories(['/opt/idea/bin', '/usr/local/bin', '/usr/bin', '/snap/bin'], names, context)
}

/**
 * @param {EditorPreference} editor
 * @param {{
 *   platform: NodeJS.Platform,
 *   env: Record<string, string | undefined>,
 *   existsSync: typeof fs.existsSync,
 *   statSync: typeof fs.statSync,
 *   readdirSync: typeof fs.readdirSync,
 *   executables: Partial<Record<EditorKind, string>>,
 * }} context
 * @returns {ResolvedEditor}
 */
function resolveEditorProgram(editor, context) {
  const kind = editor.kind
  const label = editorLabel(kind)
  if (kind === 'system') {
    // Electron's shell.openPath resolves the real Windows file association and
    // returns an error string instead of throwing. It is not a spawned command.
    return { ok: true, kind, command: 'shell.openPath', supportsLine: false, label }
  }
  const override = context.executables?.[kind]
  let command = ''
  if (typeof override === 'string' && override) {
    command = override
  } else if (kind === 'vscode') {
    command = findVscode(context.platform, context.env, context)
  } else if (kind === 'idea') {
    command = findIdea(context.platform, context.env, context)
  } else if (kind === 'custom') {
    const checked = validateCustomProgram(editor.path, context)
    if (checked.ok === false) return { ok: false, kind, reason: checked.reason }
    command = checked.path
  }
  if (!command) {
    const name = kind === 'vscode' ? 'VS Code' : kind === 'idea' ? 'IntelliJ IDEA' : '自定义编辑器'
    return { ok: false, kind, reason: `未检测到${name}的可执行文件。请在设置中重新选择或改用系统默认程序。` }
  }
  return { ok: true, kind, command, supportsLine: supportsLineJump(kind), label }
}

/**
 * Validate the program chosen in Settings. `.bat` / `.cmd` files are refused on
 * Windows on purpose: launching them requires a command interpreter, and this
 * app never uses a shell.
 *
 * @param {unknown} candidate
 * @param {{
 *   platform: NodeJS.Platform,
 *   existsSync: typeof fs.existsSync,
 *   statSync: typeof fs.statSync,
 * }} context
 * @returns {{ ok: true, path: string } | { ok: false, reason: string }}
 */
function validateCustomProgram(candidate, context) {
  if (!isAbsoluteEditorPath(candidate)) {
    return { ok: false, reason: '自定义编辑器必须是可执行文件的绝对路径。' }
  }
  if (context.platform === 'win32') {
    const extension = path.extname(candidate).toLowerCase()
    if (extension !== '.exe' && extension !== '.com') {
      return { ok: false, reason: '自定义编辑器只能选择 .exe 或 .com 程序；GitGlass 不会通过命令行解释器启动程序。' }
    }
  }
  const stat = safeStat(context.statSync, candidate)
  if (!stat?.isFile()) {
    return { ok: false, reason: '自定义编辑器程序不存在或不是文件。' }
  }
  return { ok: true, path: candidate }
}

class EditorService {
  /**
   * @param {object} options
   * @param {{ value: { editor: EditorPreference }, saveEditor: (editor: EditorPreference) => EditorPreference,
   *   unreadable?: boolean, reload?: () => { ok: boolean }, confirmGroup?: (group: string) => void }} options.store
   * @param {{ cwd: string, state: () => Promise<any>, diff: (file: { path: string, area: string }) => Promise<any> }} options.repository
   * @param {NodeJS.Platform} [options.platform]
   * @param {Record<string, string | undefined>} [options.env]
   * @param {typeof fs.existsSync} [options.existsSync]
   * @param {typeof fs.statSync} [options.statSync]
   * @param {typeof fs.readdirSync} [options.readdirSync]
   * @param {typeof fs.realpathSync} [options.realpathSync]
   * @param {((filePath: string) => Promise<string>) | null} [options.openPath]
   * @param {typeof nodeSpawn} [options.spawnImpl]
   * @param {Partial<Record<EditorKind, string>>} [options.executables]
   */
  constructor({
    store,
    repository,
    platform = process.platform,
    env = process.env,
    existsSync = fs.existsSync,
    statSync = fs.statSync,
    readdirSync = fs.readdirSync,
    realpathSync = fs.realpathSync,
    openPath = null,
    spawnImpl = nodeSpawn,
    executables = {},
  }) {
    this.store = store
    this.repository = repository
    this.platform = platform
    this.env = env
    this.existsSync = existsSync
    this.statSync = statSync
    this.readdirSync = readdirSync
    this.realpathSync = realpathSync
    this.openPath = openPath
    this.spawnImpl = spawnImpl
    this.executables = executables
  }

  /** @returns {EditorPreference} */
  editor() {
    return { ...this.store.value.editor }
  }

  context() {
    return {
      platform: this.platform,
      env: this.env,
      existsSync: this.existsSync,
      statSync: this.statSync,
      readdirSync: this.readdirSync,
      executables: this.executables,
    }
  }

  /** @param {EditorPreference} editor */
  inspect(editor) {
    return resolveEditorProgram(editor, this.context())
  }

  /** @param {unknown} candidate */
  inspectProgram(candidate) {
    return validateCustomProgram(candidate, this.context())
  }

  /**
   * @param {EditorKind} kind
   * @returns {{ available: boolean, path: string, reason: string, lineJump: boolean, label: string }}
   */
  availabilityFor(kind) {
    /** @type {EditorPreference} */
    const editor = kind === 'custom'
      ? { kind: 'custom', path: this.store.value.editor.path }
      : { kind, path: '' }
    const resolved = resolveEditorProgram(editor, this.context())
    if (resolved.ok === true) {
      return { available: true, path: resolved.command, reason: '', lineJump: resolved.supportsLine, label: resolved.label }
    }
    return { available: false, path: '', reason: resolved.reason, lineJump: supportsLineJump(kind), label: editorLabel(kind) }
  }

  /** @returns {Record<EditorKind, { available: boolean, path: string, reason: string, lineJump: boolean, label: string }>} */
  availability() {
    return {
      system: this.availabilityFor('system'),
      vscode: this.availabilityFor('vscode'),
      idea: this.availabilityFor('idea'),
      custom: this.availabilityFor('custom'),
    }
  }

  /**
   * Read the saved editor choice. A temporarily unreadable preferences file
   * reports `ok: false` with the default snapshot, so the renderer keeps showing
   * the system opener without treating it as the saved choice.
   *
   * @returns {{ ok: true, editor: EditorPreference, availability: ReturnType<EditorService['availability']> }
   *   | { ok: false, reason: string, editor: EditorPreference, availability: ReturnType<EditorService['availability']> }}
   */
  read() {
    if (this.store.unreadable && typeof this.store.reload === 'function') {
      this.store.reload()
    }
    if (this.store.unreadable) {
      return {
        ok: false,
        reason: '偏好配置暂时无法读取，编辑器设置将使用系统默认程序。',
        editor: this.editor(),
        availability: this.availability(),
      }
    }
    if (typeof this.store.confirmGroup === 'function') this.store.confirmGroup('editor')
    return { ok: true, editor: this.editor(), availability: this.availability() }
  }

  /**
   * Persist a complete editor group. Invalid input and a failed atomic write
   * both leave the previous preference in place.
   *
   * @param {unknown} input
   * @returns {{ ok: true, editor: EditorPreference, availability: ReturnType<EditorService['availability']> }
   *   | { ok: false, reason: string }}
   */
  update(input) {
    const parsed = parseEditorUpdate(input)
    if (parsed.ok === false) return { ok: false, reason: parsed.reason }
    try {
      this.store.saveEditor(parsed.editor)
    } catch (error) {
      if (isPreferencesTooLargeError(error)) {
        return { ok: false, reason: '编辑器设置保存后会让偏好配置超过 64 KiB 上限，未保存。' }
      }
      if (isPreferencesUnreadableError(error)) {
        return { ok: false, reason: '偏好配置暂时无法读取，编辑器设置未保存。请稍后重试。' }
      }
      if (isPreferencesStaleError(error)) {
        return { ok: false, reason: '编辑器设置来自旧的默认值，未保存。请重新打开设置后再修改。' }
      }
      return { ok: false, reason: '无法保存编辑器设置，请检查用户数据目录的写入权限后重试。' }
    }
    return this.read()
  }

  /**
   * @param {any} current
   * @param {number} line
   * @returns {boolean}
   */
  lineInCurrentDiff(current, line) {
    // `hunkSupport` is the normal path for whole-file-capable diffs. Added,
    // renamed and mode-changing files are refused for *hunk staging*, but their
    // text hunk headers still describe the same new-side lines on disk, so the
    // read-only editor jump may use those headers as a fallback.
    const hunks = current?.hunkSupport?.ok ? current.hunkSupport.hunks : []
    const inHunk = (hunk) => (
      Number.isSafeInteger(hunk.newStart)
      && Number.isSafeInteger(hunk.newLines)
      && hunk.newLines > 0
      && line >= hunk.newStart
      && line < hunk.newStart + hunk.newLines
    )
    if (Array.isArray(hunks) && hunks.some(inHunk)) return true
    if (!hunks.length) {
      const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm
      const text = String(current?.stdout || '')
      let match = header.exec(text)
      while (match) {
        const newStart = Number(match[1])
        const newLines = match[2] === undefined ? 1 : Number(match[2])
        if (newLines > 0 && line >= newStart && line < newStart + newLines) return true
        match = header.exec(text)
      }
    }
    return false
  }

  /**
   * Re-read the same diff the renderer displayed and decide whether the line
   * still maps to the file on disk. A stale snapshot, an area that exposes the
   * index instead of the worktree, or a line outside the current hunks all
   * degrade to "open the current file" instead of jumping to a moved line.
   *
   * @param {{ area: 'staged' | 'unstaged', path: string, line: number | null, snapshot: string }} request
   * @param {any} state
   * @returns {Promise<{ line: number | null, reason: string }>}
   */
  async reliableLine(request, state) {
    if (request.line === null) return { line: null, reason: '' }
    if (!supportsLineJump(this.store.value.editor.kind)) {
      return { line: null, reason: '当前编辑器不支持跳转到指定行。' }
    }
    // The staged diff's new side is the index. It only maps to the worktree when
    // this file has no unstaged changes at all; a file can legitimately appear
    // in both areas at once.
    const hasUnstaged = Array.isArray(state?.files) && state.files.some((file) => (
      file.path === request.path && file.area === 'unstaged'
    ))
    if (request.area === 'staged' && hasUnstaged) {
      return { line: null, reason: '这个文件还有未暂存改动，暂存 Diff 的行号无法可靠对应磁盘。' }
    }
    if (!request.snapshot) {
      return { line: null, reason: '无法确认这份 Diff 仍对应当前磁盘。' }
    }
    const current = await this.repository.diff({ area: request.area, path: request.path })
    if (!current?.ok) {
      return { line: null, reason: '无法重新读取当前 Diff，已改为打开文件。' }
    }
    if (current.snapshot !== request.snapshot) {
      return { line: null, reason: '这份 Diff 已过期，已改为打开当前文件。' }
    }
    if (!this.lineInCurrentDiff(current, request.line)) {
      return { line: null, reason: '请求的行已不在当前 Diff 中，已改为打开文件。' }
    }
    return { line: request.line, reason: '' }
  }

  /**
   * Resolve a real path defensively. A file that vanished during the read is
   * reported by the caller as a failed open, never as a path to a stale target.
   *
   * @param {string} candidate
   * @returns {string}
   */
  realPath(candidate) {
    try {
      return String(this.realpathSync(candidate))
    } catch {
      return ''
    }
  }

  /**
   * A small identity used only to detect that the file changed between the
   * diff/snapshot read and the editor launch. Same-size edits are caught by the
   * timestamps; an editor save always moves at least one of them.
   *
   * @param {import('node:fs').Stats | null} stat
   * @returns {{ size: number, mtimeMs: number, ctimeMs: number, ino: number } | null}
   */
  fileIdentity(stat) {
    if (!stat?.isFile()) return null
    return {
      size: Number(stat.size),
      mtimeMs: Number(stat.mtimeMs),
      ctimeMs: Number(stat.ctimeMs),
      ino: Number(stat.ino || 0),
    }
  }

  /**
   * System default means the operating system association: Electron's
   * `shell.openPath` returns an empty string on success and a human-readable
   * error otherwise. No process is spawned and no shell is involved.
   *
   * @param {string} filePath
   * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
   */
  async openWithSystem(filePath) {
    if (typeof this.openPath !== 'function') {
      return { ok: false, reason: '系统默认程序不可用，请检查 Electron 的 shell.openPath 是否可用。' }
    }
    let failure
    try {
      failure = await this.openPath(filePath)
    } catch {
      return { ok: false, reason: '无法调用系统默认程序打开文件。' }
    }
    if (typeof failure !== 'string') {
      return { ok: false, reason: '系统默认程序返回了无效结果。' }
    }
    if (failure) return { ok: false, reason: `系统默认程序无法打开文件：${failure}` }
    return { ok: true }
  }

  /**
   * Start a detached editor process and resolve once the OS accepted it. The
   * editor may stay open for hours, so GitGlass never waits for exit.
   *
   * @param {string} command
   * @param {string[]} argv
   * @param {string} cwd
   * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
   */
  launch(command, argv, cwd) {
    return new Promise((resolve) => {
      let settled = false
      const settle = (result) => {
        if (settled) return
        settled = true
        resolve(result)
      }
      let child
      try {
        child = this.spawnImpl(command, argv, {
          cwd,
          shell: false,
          windowsHide: true,
          detached: true,
          stdio: 'ignore',
        })
      } catch {
        settle({ ok: false, reason: '无法启动编辑器。' })
        return
      }
      child?.once?.('error', () => settle({ ok: false, reason: '无法启动编辑器。' }))
      child?.once?.('spawn', () => settle({ ok: true }))
      child?.unref?.()
    })
  }

  /**
   * @param {unknown} input
   * @returns {Promise<{
   *   ok: boolean,
   *   reason: string,
   *   path: string,
   *   editor: EditorKind,
   *   editorLabel: string,
   *   line: number | null,
   *   lineExact: boolean,
   *   lineReason: string,
   *   fallback: boolean,
   *   fallbackReason: string,
   * }>}
   */
  async open(input) {
    const request = normalizeEditorOpenRequest(input)
    if (request.ok === false) {
      return this.failure(request.reason)
    }
    const repositoryRoot = this.repository.cwd
    if (typeof repositoryRoot !== 'string' || !repositoryRoot) {
      return this.failure('请先打开一个 Git 仓库。')
    }
    const fullPath = path.resolve(repositoryRoot, request.path)
    if (!isInsideRepository(fullPath, repositoryRoot)) {
      return this.failure('只能打开当前仓库中的文件。')
    }
    // Check the real target, not only the lexical path: a symlink or junction
    // inside the repository can otherwise open a file outside the worktree.
    const realRoot = this.realPath(repositoryRoot)
    const realFile = this.realPath(fullPath)
    if (!realRoot) {
      return this.failure('无法定位当前仓库的真实路径，请刷新后重试。')
    }
    if (!realFile) {
      return this.failure('这个文件已从磁盘删除，无法在编辑器中打开。')
    }
    if (!isInsideRepository(realFile, realRoot)) {
      return this.failure('文件链接指向当前仓库之外的位置，已拒绝在编辑器中打开。')
    }
    // A deleted file can still have an entry in the index or in the old diff;
    // only the real file on disk decides whether there is something to open.
    const initialStat = safeStat(this.statSync, realFile)
    const initialIdentity = this.fileIdentity(initialStat)
    if (!initialIdentity) {
      return this.failure('这个文件已从磁盘删除，无法在编辑器中打开。')
    }

    const state = await this.repository.state()
    if (!state?.ok) {
      return this.failure('无法读取当前工作区状态，请刷新后重试。')
    }
    if (state.path && path.resolve(state.path) !== path.resolve(repositoryRoot)) {
      return this.failure('仓库在打开文件前发生了变化，请重试。')
    }

    let line = await this.reliableLine(request, state)
    if (this.repository.cwd !== repositoryRoot) {
      return this.failure('仓库在打开文件前发生了变化，请重试。')
    }
    // The symlink target can be retargeted while the diff is being read. A
    // changed target is refused rather than silently opening another file.
    const currentReal = this.realPath(fullPath)
    if (!currentReal) {
      return this.failure('这个文件在打开前已被删除，无法在编辑器中打开。')
    }
    if (currentReal !== realFile) {
      return this.failure('文件链接在打开前发生了变化，已拒绝在编辑器中打开。')
    }
    const currentStat = safeStat(this.statSync, currentReal)
    const currentIdentity = this.fileIdentity(currentStat)
    if (!currentIdentity) {
      return this.failure('这个文件在打开前已被删除，无法在编辑器中打开。')
    }
    // A save between the snapshot read and the launch invalidates the line but
    // not the file itself: keep the open action, drop only the exact line.
    if (line.line !== null && !this.sameFileIdentity(initialIdentity, currentIdentity)) {
      line = { line: null, reason: '文件在打开前发生了变化，已改为打开当前文件。' }
    }

    const configured = this.editor()
    let resolved = this.inspect(configured)
    let fallbackReason = ''
    if (resolved.ok === false) {
      fallbackReason = `${resolved.reason} 已改用系统默认程序打开文件。`
      resolved = this.inspect({ kind: 'system', path: '' })
    }
    if (resolved.ok === false) {
      return this.failure(fallbackReason || resolved.reason)
    }

    let exactLine = resolved.supportsLine ? line.line : null
    let launched
    if (resolved.kind === 'system') {
      // The system default is Electron's real file-association path, not a
      // spawned explorer/open/xdg-open process.
      launched = await this.openWithSystem(currentReal)
    } else {
      launched = await this.launch(
        resolved.command,
        editorArguments(resolved.kind, currentReal, exactLine),
        repositoryRoot,
      )
    }
    if (launched.ok === false && resolved.kind !== 'system') {
      fallbackReason = `无法启动${resolved.label}，已改用系统默认程序打开文件。`
      const system = this.inspect({ kind: 'system', path: '' })
      exactLine = null
      if (system.ok === false) {
        return this.failure(fallbackReason)
      }
      resolved = system
      launched = await this.openWithSystem(currentReal)
    }
    if (launched.ok === false) {
      const reason = [fallbackReason, launched.reason].filter(Boolean).join(' ')
      return this.failure(reason || '无法启动编辑器。')
    }

    return {
      ok: true,
      reason: '',
      path: request.path,
      editor: resolved.kind,
      editorLabel: resolved.label,
      line: exactLine,
      lineExact: exactLine !== null,
      lineReason: line.reason,
      fallback: Boolean(fallbackReason),
      fallbackReason,
    }
  }

  /**
   * @param {{ size: number, mtimeMs: number, ctimeMs: number, ino: number }} a
   * @param {{ size: number, mtimeMs: number, ctimeMs: number, ino: number }} b
   * @returns {boolean}
   */
  sameFileIdentity(a, b) {
    return a.size === b.size
      && a.mtimeMs === b.mtimeMs
      && a.ctimeMs === b.ctimeMs
      && a.ino === b.ino
  }

  /** @param {string} reason */
  failure(reason) {
    return {
      ok: false,
      reason,
      path: '',
      editor: this.store.value.editor.kind,
      editorLabel: editorLabel(this.store.value.editor.kind),
      line: null,
      lineExact: false,
      lineReason: '',
      fallback: false,
      fallbackReason: '',
    }
  }
}

module.exports = {
  DEFAULT_EDITOR,
  EDITOR_LABELS,
  EditorService,
  editorArguments,
  editorLabel,
  findIdea,
  findVscode,
  isInsideRepository,
  isRepositoryRelativePath,
  normalizeEditorOpenRequest,
  resolveEditorProgram,
  supportsLineJump,
  validateCustomProgram,
}
