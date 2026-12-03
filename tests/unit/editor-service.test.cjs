const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const {
  EditorService,
  editorArguments,
  findIdea,
  findVscode,
  normalizeEditorOpenRequest,
  resolveEditorProgram,
  supportsLineJump,
  validateCustomProgram,
} = require('../../electron/editor-service.cjs')
const { DEFAULT_EDITOR, parseEditorUpdate } = require('../../electron/preferences-store.cjs')

const SNAPSHOT = 'a'.repeat(64)
const directories = []
function temporaryDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-editor-'))
  directories.push(directory)
  return directory
}
afterEach(() => {
  while (directories.length) fs.rmSync(directories.pop(), { force: true, recursive: true })
})

function write(directory, name, content = 'x\n') {
  const target = path.join(directory, name)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
  return target
}

function fakeSpawn({ failCommands = [] } = {}) {
  const calls = []
  const spawnImpl = (command, argv, options) => {
    calls.push({ command, argv, options })
    const child = new EventEmitter()
    child.unref = vi.fn()
    queueMicrotask(() => {
      if (failCommands.includes(command)) child.emit('error', new Error('spawn failed'))
      else child.emit('spawn')
    })
    return child
  }
  return { calls, spawnImpl }
}

function fakeStore(editor = { ...DEFAULT_EDITOR }) {
  const store = {
    value: { editor: { ...editor } },
    saveEditor: vi.fn((next) => {
      const parsed = parseEditorUpdate(next)
      if (parsed.ok === false) throw new Error(parsed.reason)
      store.value.editor = parsed.editor
      return parsed.editor
    }),
  }
  return store
}

function serviceFor({
  root,
  files = [],
  diff = null,
  editor = { ...DEFAULT_EDITOR },
  executables = {},
  spawnOptions = {},
  openPath = vi.fn(async () => ''),
  realpathSync = fs.realpathSync,
}) {
  const store = fakeStore(editor)
  const diffCalls = []
  const repository = {
    cwd: root,
    state: vi.fn(async () => ({ ok: true, path: root, files })),
    diff: vi.fn(async (file) => {
      diffCalls.push(file)
      return typeof diff === 'function' ? diff(file) : diff
    }),
  }
  const spawn = fakeSpawn(spawnOptions)
  const service = new EditorService({
    store,
    repository,
    platform: process.platform,
    env: process.env,
    spawnImpl: spawn.spawnImpl,
    realpathSync,
    openPath,
    executables,
  })
  return { service, store, repository, diffCalls, openPath, ...spawn }
}

const modified = (filePath, area = 'unstaged') => ({ path: filePath, oldPath: null, status: 'modified', area })
const diffFor = (overrides = {}) => ({
  ok: true,
  snapshot: SNAPSHOT,
  hunkSupport: { ok: true, hunks: [{ index: 0, newStart: 5, newLines: 3 }] },
  ...overrides,
})

describe('editor argv and request validation', () => {
  it('uses fixed argv for every editor, with a line only for VS Code and IDEA', () => {
    const file = 'C:\\仓库 目录\\文件 名.js'
    expect(editorArguments('vscode', file, 12)).toEqual(['--goto', `${file}:12:1`])
    expect(editorArguments('vscode', file, null)).toEqual([file])
    expect(editorArguments('idea', file, 12)).toEqual(['--line', '12', file])
    expect(editorArguments('idea', file, null)).toEqual([file])
    expect(editorArguments('custom', file, 12)).toEqual([file])
    expect(editorArguments('system', file, 12)).toEqual([file])
    expect(supportsLineJump('vscode')).toBe(true)
    expect(supportsLineJump('idea')).toBe(true)
    expect(supportsLineJump('custom')).toBe(false)
    expect(supportsLineJump('system')).toBe(false)
  })

  it('accepts only the narrow open request shape', () => {
    expect(normalizeEditorOpenRequest({ area: 'unstaged', path: '目录/文件 名.js', line: 3, snapshot: SNAPSHOT })).toEqual({
      ok: true, area: 'unstaged', path: '目录/文件 名.js', line: 3, snapshot: SNAPSHOT,
    })
    expect(normalizeEditorOpenRequest({ area: 'staged', path: 'a.js', line: null })).toEqual({
      ok: true, area: 'staged', path: 'a.js', line: null, snapshot: '',
    })
    for (const input of [
      null,
      {},
      { area: 'index', path: 'a.js' },
      { area: 'unstaged', path: '../a.js' },
      { area: 'unstaged', path: 'C:\\a.js' },
      { area: 'unstaged', path: 'a.js', line: 0 },
      { area: 'unstaged', path: 'a.js', line: 1.5 },
      { area: 'unstaged', path: 'a.js', line: '3' },
      { area: 'unstaged', path: 'a.js', snapshot: 'not-a-snapshot' },
      { area: 'unstaged', path: 'a.js', argv: ['--wait'] },
    ]) {
      expect(normalizeEditorOpenRequest(input).ok, JSON.stringify(input)).toBe(false)
    }
  })

  it('rejects shell-script custom programs', () => {
    const root = temporaryDirectory()
    const exe = write(root, '编辑器.exe', '')
    const bat = write(root, '编辑器.bat', '')
    const context = { platform: 'win32', statSync: fs.statSync, existsSync: fs.existsSync }
    expect(validateCustomProgram(exe, context).ok).toBe(true)
    expect(validateCustomProgram(bat, context)).toMatchObject({ ok: false })
    expect(validateCustomProgram('relative.exe', context)).toMatchObject({ ok: false })
    expect(validateCustomProgram(path.join(root, 'missing.exe'), context)).toMatchObject({ ok: false })
  })

  it('finds VS Code and IntelliJ IDEA through PATH and IDEA_HOME without a shell', () => {
    const root = temporaryDirectory()
    const bin = path.join(root, '工具 目录')
    const code = write(root, path.join('工具 目录', 'Code.exe'), '')
    const ideaHome = path.join(root, 'Idea 安装 目录')
    const idea = write(root, path.join('Idea 安装 目录', 'bin', 'idea64.exe'), '')
    const context = {
      platform: 'win32',
      env: { PATH: bin, IDEA_HOME: ideaHome },
      statSync: fs.statSync,
      existsSync: fs.existsSync,
      readdirSync: fs.readdirSync,
    }
    expect(findVscode('win32', context.env, context)).toBe(code)
    expect(findIdea('win32', context.env, context)).toBe(idea)
  })
})

describe('EditorService.open', () => {
  it('jumps to the exact new-side line only when the diff snapshot and worktree still match', async () => {
    const root = temporaryDirectory()
    const file = write(root, path.join('目录 名', '文 件.js'), 'a\nb\nc\n')
    const relative = path.relative(root, file)
    const code = path.join(root, 'Code.exe')
    write(root, 'Code.exe', '')
    const { service, calls } = serviceFor({
      root,
      files: [modified(relative)],
      diff: diffFor(),
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: code },
    })

    const result = await service.open({ area: 'unstaged', path: relative, line: 6, snapshot: SNAPSHOT })

    expect(result).toMatchObject({ ok: true, editor: 'vscode', line: 6, lineExact: true, fallback: false })
    expect(calls).toHaveLength(1)
    expect(calls[0].command).toBe(code)
    expect(calls[0].argv).toEqual(['--goto', `${file}:6:1`])
    expect(calls[0].options).toMatchObject({ cwd: root, shell: false, windowsHide: true })
  })

  it('opens the current file instead of guessing when the diff is stale or the line moved', async () => {
    const root = temporaryDirectory()
    const file = write(root, 'a.js', 'a\n')
    const code = path.join(root, 'Code.exe')
    write(root, 'Code.exe', '')
    const stale = serviceFor({
      root,
      files: [modified('a.js')],
      diff: diffFor({ snapshot: 'b'.repeat(64) }),
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: code },
    })
    const staleResult = await stale.service.open({ area: 'unstaged', path: 'a.js', line: 6, snapshot: SNAPSHOT })
    expect(staleResult).toMatchObject({ ok: true, line: null, lineExact: false })
    expect(staleResult.lineReason).toContain('已过期')
    expect(stale.calls[0].argv).toEqual([file])

    const missingHunk = serviceFor({
      root,
      files: [modified('a.js')],
      diff: diffFor({ hunkSupport: { ok: true, hunks: [{ newStart: 1, newLines: 2 }] } }),
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: code },
    })
    const missingResult = await missingHunk.service.open({ area: 'unstaged', path: 'a.js', line: 90, snapshot: SNAPSHOT })
    expect(missingResult).toMatchObject({ ok: true, line: null, lineExact: false })
    expect(missingResult.lineReason).toContain('已不在当前 Diff')
    expect(missingHunk.calls[0].argv).toEqual([file])
  })

  it('still maps a new file from its text hunk headers when hunk staging is unavailable', async () => {
    const root = temporaryDirectory()
    const file = write(root, '新增 文件.js', 'one\ntwo\n')
    const code = path.join(root, 'Code.exe')
    write(root, 'Code.exe', '')
    const { service, calls } = serviceFor({
      root,
      files: [{ path: '新增 文件.js', oldPath: null, status: 'added', area: 'unstaged' }],
      diff: diffFor({
        hunkSupport: { ok: false, reason: '新增文件不支持按块操作。', hunks: [] },
        stdout: 'diff --git a/新增 文件.js b/新增 文件.js\nnew file mode 100644\n--- /dev/null\n+++ b/新增 文件.js\n@@ -0,0 +1,2 @@\n+one\n+two\n',
      }),
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: code },
    })
    const result = await service.open({ area: 'unstaged', path: '新增 文件.js', line: 2, snapshot: SNAPSHOT })
    expect(result).toMatchObject({ ok: true, line: 2, lineExact: true })
    expect(calls[0].argv).toEqual(['--goto', `${file}:2:1`])
  })

  it('opens the file when a line is supplied without the Diff snapshot used to prove it', async () => {
    const root = temporaryDirectory()
    const file = write(root, 'a.js', 'a\n')
    const code = path.join(root, 'Code.exe')
    write(root, 'Code.exe', '')
    const { service, calls, diffCalls } = serviceFor({
      root,
      files: [modified('a.js')],
      diff: diffFor(),
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: code },
    })
    const result = await service.open({ area: 'unstaged', path: 'a.js', line: 6 })
    expect(result).toMatchObject({ ok: true, line: null, lineExact: false })
    expect(result.lineReason).toContain('无法确认')
    expect(diffCalls).toHaveLength(0)
    expect(calls[0].argv).toEqual([file])
  })

  it('does not map a staged diff while the same file also has unstaged changes', async () => {
    const root = temporaryDirectory()
    const file = write(root, 'a.js', 'a\n')
    const code = path.join(root, 'Code.exe')
    write(root, 'Code.exe', '')
    const both = serviceFor({
      root,
      files: [modified('a.js', 'staged'), modified('a.js', 'unstaged')],
      diff: diffFor(),
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: code },
    })
    const result = await both.service.open({ area: 'staged', path: 'a.js', line: 6, snapshot: SNAPSHOT })
    expect(result).toMatchObject({ ok: true, line: null, lineExact: false })
    expect(result.lineReason).toContain('未暂存改动')
    expect(both.calls[0].argv).toEqual([file])

    const stagedOnly = serviceFor({
      root,
      files: [modified('a.js', 'staged')],
      diff: diffFor(),
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: code },
    })
    const exact = await stagedOnly.service.open({ area: 'staged', path: 'a.js', line: 6, snapshot: SNAPSHOT })
    expect(exact).toMatchObject({ ok: true, line: 6, lineExact: true })
    expect(stagedOnly.calls[0].argv).toEqual(['--goto', `${file}:6:1`])
  })

  it('never jumps with an editor that only receives a path', async () => {
    const root = temporaryDirectory()
    const file = write(root, 'a.js', 'a\n')
    const editor = write(root, '编辑器.exe', '')
    const { service, calls, diffCalls } = serviceFor({
      root,
      files: [modified('a.js')],
      diff: diffFor(),
      editor: { kind: 'custom', path: editor },
    })
    const result = await service.open({ area: 'unstaged', path: 'a.js', line: 6, snapshot: SNAPSHOT })
    expect(result).toMatchObject({ ok: true, editor: 'custom', line: null, lineExact: false })
    expect(result.lineReason).toContain('不支持')
    expect(diffCalls).toHaveLength(0)
    expect(calls[0].argv).toEqual([file])
  })

  it('refuses a deleted file before starting any program', async () => {
    const root = temporaryDirectory()
    const code = path.join(root, 'Code.exe')
    write(root, 'Code.exe', '')
    const { service, calls } = serviceFor({
      root,
      files: [{ path: 'gone 文件.js', oldPath: null, status: 'deleted', area: 'unstaged' }],
      diff: diffFor(),
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: code },
    })
    const result = await service.open({ area: 'unstaged', path: 'gone 文件.js', line: null })
    expect(result).toMatchObject({ ok: false })
    expect(result.reason).toContain('删除')
    expect(calls).toHaveLength(0)
  })

  it('refuses a repository symlink or junction whose real target is outside the worktree', async () => {
    const root = temporaryDirectory()
    const outside = temporaryDirectory()
    write(outside, 'secret.txt', 'outside\n')
    const link = path.join(root, '外链')
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    const { service, calls, openPath } = serviceFor({
      root,
      files: [modified('外链/secret.txt')],
    })
    const result = await service.open({ area: 'unstaged', path: '外链/secret.txt', line: null })
    expect(result).toMatchObject({ ok: false })
    expect(result.reason).toContain('仓库之外')
    expect(calls).toHaveLength(0)
    expect(openPath).not.toHaveBeenCalled()
  })

  it('refuses to launch after the repository switches while the diff is being read', async () => {
    const root = temporaryDirectory()
    write(root, 'a.js', 'a\n')
    const code = path.join(root, 'Code.exe')
    write(root, 'Code.exe', '')
    const setup = serviceFor({
      root,
      files: [modified('a.js')],
      diff: diffFor(),
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: code },
    })
    setup.repository.diff = vi.fn(async () => {
      setup.repository.cwd = path.join(root, '另一个 仓库')
      return diffFor()
    })

    const result = await setup.service.open({ area: 'unstaged', path: 'a.js', line: 6, snapshot: SNAPSHOT })
    expect(result).toMatchObject({ ok: false })
    expect(result.reason).toContain('仓库在打开文件前发生了变化')
    expect(setup.calls).toHaveLength(0)
  })

  it('drops the exact line but still opens the file when it changes during the diff read', async () => {
    const root = temporaryDirectory()
    const file = write(root, 'a.js', 'a\n')
    const code = path.join(root, 'Code.exe')
    write(root, 'Code.exe', '')
    const setup = serviceFor({
      root,
      files: [modified('a.js')],
      diff: diffFor(),
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: code },
    })
    setup.repository.diff = vi.fn(async () => {
      fs.writeFileSync(file, 'changed while opening\n')
      return diffFor()
    })

    const result = await setup.service.open({ area: 'unstaged', path: 'a.js', line: 6, snapshot: SNAPSHOT })
    expect(result).toMatchObject({ ok: true, line: null, lineExact: false })
    expect(result.lineReason).toContain('文件在打开前发生了变化')
    expect(setup.calls).toHaveLength(1)
    expect(setup.calls[0].argv).toEqual([file])
  })

  it('refuses a file deleted while the diff is being read', async () => {
    const root = temporaryDirectory()
    const file = write(root, 'a.js', 'a\n')
    const code = path.join(root, 'Code.exe')
    write(root, 'Code.exe', '')
    const setup = serviceFor({
      root,
      files: [modified('a.js')],
      diff: diffFor(),
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: code },
    })
    setup.repository.diff = vi.fn(async () => {
      fs.rmSync(file)
      return diffFor()
    })

    const result = await setup.service.open({ area: 'unstaged', path: 'a.js', line: 6, snapshot: SNAPSHOT })
    expect(result).toMatchObject({ ok: false })
    expect(result.reason).toContain('删除')
    expect(setup.calls).toHaveLength(0)
  })

  it('opens the file through shell.openPath when the custom program is gone', async () => {
    const root = temporaryDirectory()
    const file = write(root, 'a.js', 'a\n')
    const missing = path.join(root, '已卸载 编辑器.exe')
    const { service, calls, openPath } = serviceFor({
      root,
      files: [modified('a.js')],
      diff: diffFor(),
      editor: { kind: 'custom', path: missing },
    })
    const result = await service.open({ area: 'unstaged', path: 'a.js', line: 6, snapshot: SNAPSHOT })
    expect(result).toMatchObject({ ok: true, editor: 'system', fallback: true, line: null, lineExact: false })
    expect(result.fallbackReason).toContain('系统默认程序')
    // The system default never spawns explorer.exe/open/xdg-open.
    expect(calls).toHaveLength(0)
    expect(openPath).toHaveBeenCalledWith(file)
  })

  it('falls back to shell.openPath when the configured program fails to start', async () => {
    const root = temporaryDirectory()
    const file = write(root, 'a.js', 'a\n')
    const code = path.join(root, 'Code.exe')
    write(root, 'Code.exe', '')
    const { service, calls, openPath } = serviceFor({
      root,
      files: [modified('a.js')],
      diff: diffFor(),
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: code },
      spawnOptions: { failCommands: [code] },
    })
    const result = await service.open({ area: 'unstaged', path: 'a.js', line: 6, snapshot: SNAPSHOT })
    expect(result).toMatchObject({ ok: true, editor: 'system', fallback: true, line: null })
    expect(calls).toHaveLength(1)
    expect(openPath).toHaveBeenCalledWith(file)
  })

  it('surfaces the real shell.openPath association error instead of spawning an opener', async () => {
    const root = temporaryDirectory()
    write(root, 'a.js', 'a\n')
    const { service, calls, openPath } = serviceFor({
      root,
      files: [modified('a.js')],
      openPath: vi.fn(async () => 'No application is associated with the specified file for this operation.'),
    })
    const result = await service.open({ area: 'unstaged', path: 'a.js', line: null })
    expect(result).toMatchObject({ ok: false })
    expect(result.reason).toContain('系统默认程序无法打开文件')
    expect(result.reason).toContain('No application is associated')
    expect(calls).toHaveLength(0)
    expect(openPath).toHaveBeenCalledTimes(1)
  })

  it('uses shell.openPath for the system default and returns success for an empty error string', async () => {
    const root = temporaryDirectory()
    const file = write(root, 'a.js', 'a\n')
    const { service, calls, openPath } = serviceFor({
      root,
      files: [modified('a.js')],
      openPath: vi.fn(async () => ''),
    })
    const result = await service.open({ area: 'unstaged', path: 'a.js', line: null })
    expect(result).toMatchObject({ ok: true, editor: 'system', line: null, lineExact: false })
    expect(calls).toHaveLength(0)
    expect(openPath).toHaveBeenCalledWith(file)
  })

  it('reports preferred editors that are not installed and keeps the system choice available', () => {
    const root = temporaryDirectory()
    const { service } = serviceFor({ root })
    const resolved = resolveEditorProgram(
      { kind: 'vscode', path: '' },
      { platform: 'win32', env: { PATH: '', SystemRoot: 'C:\\Windows' }, statSync: fs.statSync, existsSync: fs.existsSync, readdirSync: fs.readdirSync, executables: {} },
    )
    expect(resolved).toMatchObject({ ok: false })
    expect(resolved.reason).toContain('VS Code')
    expect(service.availability().system.available).toBe(true)
    expect(service.availability().custom.available).toBe(false)
  })

  it('rejects an invalid editor group and keeps the previous group when the write fails', () => {
    const root = temporaryDirectory()
    const { service, store } = serviceFor({ root, editor: { kind: 'idea', path: '' } })

    expect(service.update({ kind: 'custom', path: 'relative.exe' })).toMatchObject({ ok: false })
    expect(service.update({ kind: 'system', path: 'C:\\stale\\editor.exe' })).toMatchObject({ ok: false })
    expect(store.value.editor).toEqual({ kind: 'idea', path: '' })

    store.saveEditor = vi.fn(() => { throw Object.assign(new Error('access denied'), { code: 'EACCES' }) })
    expect(service.update({ kind: 'system', path: '' })).toMatchObject({
      ok: false,
      reason: '无法保存编辑器设置，请检查用户数据目录的写入权限后重试。',
    })
    expect(store.value.editor).toEqual({ kind: 'idea', path: '' })
  })
})
