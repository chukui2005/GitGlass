const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn: spawnProcess, spawnSync } = require('node:child_process')
const { EventEmitter } = require('node:events')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')
const { EditorService } = require('../../electron/editor-service.cjs')
const { DEFAULT_EDITOR } = require('../../electron/preferences-store.cjs')

// v0.6.12 编辑器验收：真实 Git 生成 Diff/状态，受控程序记录它实际收到的 argv 与 cwd。
// 程序从不经过 shell，所以中文和空格路径必须保持一个 argv 项。
//
// VS Code / IDEA 的 `--goto` / `--line` 不能拿复制的 node.exe 验证（node 会把它们
// 当成自己的选项并直接失败）。这里在 Windows 上用 .NET Framework 自带的 csc.exe
// 编译一个只记录 argv/cwd 的最小 .exe；csc 不可用或编译失败时用例带原因跳过，
// 绝不把模拟 spawn 当成真实启动。
const CONTROLLED_SOURCE = `using System;
using System.IO;
using System.Text;

internal static class Program
{
    private static int Main(string[] args)
    {
        string target = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "capture.txt");
        StringBuilder text = new StringBuilder(Environment.CurrentDirectory);
        foreach (string argument in args)
        {
            text.Append('\\n').Append(argument);
        }
        File.WriteAllText(target, text.ToString(), new UTF8Encoding(false));
        return 0;
    }
}
`

let workspace
let controlledProgram = null
let controlledExit = null
let controlledSkipReason = ''
const toolchainDirectories = []

afterEach(async () => {
  // A failed assertion may skip readControlledCapture. Windows holds the working
  // directory open until the controlled editor exits, even after capture.txt exists.
  if (controlledExit) await controlledExit
  controlledExit = null
  if (workspace) fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  workspace = null
})

afterAll(() => {
  while (toolchainDirectories.length) {
    fs.rmSync(toolchainDirectories.pop(), { force: true, recursive: true, maxRetries: 5, retryDelay: 100 })
  }
})

/** Compile the controlled program once, or record the concrete limitation. */
function buildControlledProgram() {
  if (process.platform !== 'win32') {
    controlledSkipReason = '仅 Windows 可执行程序测试；当前平台不是 win32。'
    return
  }
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  const compilers = [
    path.join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(root, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ]
  const compiler = compilers.find((candidate) => fs.existsSync(candidate))
  if (!compiler) {
    controlledSkipReason = '未找到 .NET Framework 4.x 的 csc.exe，无法在测试中构造受控 .exe。'
    return
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-editor-controlled-'))
  toolchainDirectories.push(directory)
  const source = path.join(directory, 'controlled.cs')
  const program = path.join(directory, 'controlled.exe')
  fs.writeFileSync(source, CONTROLLED_SOURCE, 'utf8')
  // Fixed argv, shell disabled: the test harness compiles a helper, it does not
  // run a command line.
  // `stdio: 'ignore'` keeps the compile free of captured pipes; the exit status
  // is all this fixture needs and the test never depends on compiler output.
  const compiled = spawnSync(compiler, ['/nologo', '/target:exe', `/out:${program}`, source], {
    cwd: directory,
    shell: false,
    windowsHide: true,
    stdio: 'ignore',
  })
  if (compiled.status !== 0 || !fs.existsSync(program)) {
    controlledSkipReason = `csc.exe 编译受控程序失败（退出码 ${compiled.status ?? 'null'}）。`
    return
  }
  controlledProgram = program
}

// `csc.exe` is a cold-start .NET Framework compiler: on a loaded Windows CI
// runner a single compile can take well over the 10 s default hook timeout
// (issue #102). The budget is only about how long the harness may wait for the
// toolchain; a compile that actually fails still records its concrete reason
// through `controlledSkipReason` and each dependent case skips with it.
const CONTROLLED_COMPILE_TIMEOUT_MS = 60_000

beforeAll(() => {
  buildControlledProgram()
}, CONTROLLED_COMPILE_TIMEOUT_MS)

function tempWorkspace() {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-editor-integration-'))
  return workspace
}

const runGit = (cwd, argv) => new GitCommandService().run({ argv, intent: 'Fixture', source: 'background', cwd })
async function git(cwd, argv) {
  const record = await runGit(cwd, argv)
  expect(record.ok, `${argv.join(' ')}: ${record.stderr}`).toBe(true)
  return record.stdout
}
const write = (root, relative, content) => {
  const target = path.join(root, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, 'utf8')
  return target
}

async function setup() {
  const root = tempWorkspace()
  for (const argv of [
    ['init', '-b', 'main'],
    ['config', 'user.name', 'Editor Fixture'],
    ['config', 'user.email', 'editor@test.local'],
    ['config', 'core.autocrlf', 'false'],
    ['config', 'commit.gpgsign', 'false'],
  ]) await git(root, argv)
  return root
}

function fakeSpawn() {
  const calls = []
  const spawnImpl = (command, argv, options) => {
    calls.push({ command, argv, options })
    const child = new EventEmitter()
    child.unref = vi.fn()
    queueMicrotask(() => child.emit('spawn'))
    return child
  }
  return { calls, spawnImpl }
}

function spawnControlledEditor(command, argv, options) {
  const child = spawnProcess(command, argv, { ...options, timeout: 10_000 })
  controlledExit = new Promise((resolve) => child.once('close', resolve))
  return child
}

function serviceFor({ root, editor, executables = {}, spawnImpl = null, realSpawn = false }) {
  const store = { value: { editor: { ...(editor || DEFAULT_EDITOR) } }, saveEditor: (next) => { store.value.editor = next; return next } }
  const repository = new RepositoryService(new GitCommandService(), () => root)
  const spawn = spawnImpl
    ? { calls: [], spawnImpl }
    : realSpawn
      ? { calls: [], spawnImpl: spawnControlledEditor }
      : fakeSpawn()
  const openPath = vi.fn(async () => '')
  const service = new EditorService({
    store,
    repository,
    platform: process.platform,
    env: process.env,
    spawnImpl: spawn.spawnImpl,
    openPath,
    executables,
  })
  return { service, calls: spawn.calls, openPath, repository }
}

/**
 * Copy the controlled executable under the requested file name. The program
 * writes `capture.txt` next to itself, so every test gets its own install
 * directory and captures never collide.
 *
 * @param {string} root
 * @param {string} name
 * @returns {string}
 */
function installControlledEditor(root, name) {
  const directory = path.join(root, '受控 编辑器 安装')
  fs.mkdirSync(directory, { recursive: true })
  const target = path.join(directory, name)
  fs.copyFileSync(controlledProgram, target)
  return target
}

/**
 * The program writes the working directory on the first line and one argument
 * per following line, so an argument that itself contains spaces or newlines
 * cannot be confused with two arguments.
 *
 * @param {string} program
 * @returns {Promise<{ cwd: string, argv: string[] }>}
 */
async function readControlledCapture(program) {
  expect(await controlledExit).toBe(0)
  const capture = path.join(path.dirname(program), 'capture.txt')
  const [cwd, ...argv] = fs.readFileSync(capture, 'utf8').split(/\r?\n/)
  return { cwd, argv }
}

/**
 * Windows may report the same directory in several textual forms — an 8.3 short
 * name (`C:\Users\RUNNER~1\…`) versus the long name (`C:\Users\runneradmin\…`),
 * mixed case, or a trailing separator — so compare OS-resolved paths instead of
 * raw strings (CI #102). Both sides go through the same normalization, so they
 * agree whichever form the OS returns; Windows paths are case-insensitive,
 * hence the lower-cased comparison.
 *
 * @param {string} directory
 * @returns {string}
 */
function resolvedDirectory(directory) {
  const resolved = fs.realpathSync.native(path.resolve(directory))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * @param {string} actual
 * @param {string} expected
 */
function expectSameDirectory(actual, expected) {
  expect(resolvedDirectory(actual)).toBe(resolvedDirectory(expected))
}

/**
 * A real executable test that reports the concrete limitation as a skip instead
 * of silently passing when the toolchain is unavailable.
 *
 * @param {string} name
 * @param {() => Promise<void>} body
 */
function controlledEditorTest(name, body) {
  it(name, async (context) => {
    if (!controlledProgram) {
      // Report the concrete reason instead of silently passing with a mock.
      context.skip(controlledSkipReason)
      return
    }
    await body()
  })
}

describe('v0.6.12 editor open (real Git)', () => {
  it('jumps to the real diff line for a Chinese path with spaces', async () => {
    const root = await setup()
    const relative = '目录 名/文章 一.txt'
    const file = write(root, relative, 'line 1\nline 2\nline 3\nline 4\nline 5\n')
    await git(root, ['add', '--', relative])
    await git(root, ['commit', '-q', '-m', 'chore: seed'])
    write(root, relative, 'line 1\nline 2\nline 3 changed\nline 4\nline 5\n')

    const { service, calls, repository } = serviceFor({
      root,
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: path.join(root, 'fake-code.exe') },
    })
    const diff = await repository.diff({ area: 'unstaged', path: relative })
    expect(diff.ok).toBe(true)
    expect(diff.hunkSupport.ok).toBe(true)

    const result = await service.open({ area: 'unstaged', path: relative, line: 3, snapshot: diff.snapshot })

    expect(result).toMatchObject({ ok: true, editor: 'vscode', line: 3, lineExact: true })
    expect(calls).toHaveLength(1)
    expect(calls[0].command).toBe(path.join(root, 'fake-code.exe'))
    expect(calls[0].argv).toEqual(['--goto', `${file}:3:1`])
    expect(calls[0].options).toMatchObject({ cwd: root, shell: false })
  })

  it('opens the file at no line when the same file is both staged and unstaged', async () => {
    const root = await setup()
    const relative = 'both.txt'
    const file = write(root, relative, 'one\ntwo\nthree\nfour\nfive\n')
    await git(root, ['add', '--', relative])
    await git(root, ['commit', '-q', '-m', 'chore: seed'])
    write(root, relative, 'one\ntwo\nthree staged\nfour\nfive\n')
    await git(root, ['add', '--', relative])
    write(root, relative, 'one\ntwo\nthree staged\nfour\nfive unstaged\n')

    const { service, calls, repository } = serviceFor({
      root,
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: path.join(root, 'fake-code.exe') },
    })
    const staged = await repository.diff({ area: 'staged', path: relative })
    const unstaged = await repository.diff({ area: 'unstaged', path: relative })
    expect(staged.ok && unstaged.ok).toBe(true)

    const stagedResult = await service.open({ area: 'staged', path: relative, line: 3, snapshot: staged.snapshot })
    expect(stagedResult).toMatchObject({ ok: true, line: null, lineExact: false })
    expect(stagedResult.lineReason).toContain('未暂存改动')
    expect(calls[0].argv).toEqual([file])

    const unstagedResult = await service.open({ area: 'unstaged', path: relative, line: 5, snapshot: unstaged.snapshot })
    expect(unstagedResult).toMatchObject({ ok: true, line: 5, lineExact: true })
    expect(calls[1].argv).toEqual(['--goto', `${file}:5:1`])
  })

  it('degrades to the current file when the retained diff snapshot is stale', async () => {
    const root = await setup()
    const relative = 'stale.txt'
    const file = write(root, relative, 'a\nb\nc\nd\ne\n')
    await git(root, ['add', '--', relative])
    await git(root, ['commit', '-q', '-m', 'chore: seed'])
    write(root, relative, 'a\nb\nc changed\nd\ne\n')

    const { service, calls, repository } = serviceFor({
      root,
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: path.join(root, 'fake-code.exe') },
    })
    const first = await repository.diff({ area: 'unstaged', path: relative })
    // The user keeps editing after the UI read the diff: the old snapshot must
    // never drive a line jump.
    write(root, relative, 'a\nb\nc changed\nd\ne changed again\n')

    const result = await service.open({ area: 'unstaged', path: relative, line: 3, snapshot: first.snapshot })
    expect(result).toMatchObject({ ok: true, line: null, lineExact: false })
    expect(result.lineReason).toContain('已过期')
    expect(calls[0].argv).toEqual([file])
  })

  it('refuses a deleted file without starting a program', async () => {
    const root = await setup()
    const relative = '已删除 文件.txt'
    write(root, relative, 'gone\n')
    await git(root, ['add', '--', relative])
    await git(root, ['commit', '-q', '-m', 'chore: seed'])
    fs.rmSync(path.join(root, relative))

    const { service, calls } = serviceFor({
      root,
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: path.join(root, 'fake-code.exe') },
    })
    const result = await service.open({ area: 'unstaged', path: relative, line: null })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('删除')
    expect(calls).toHaveLength(0)
  })

  it('falls back to the system opener when the configured program is missing', async () => {
    const root = await setup()
    const relative = 'fallback.txt'
    const file = write(root, relative, 'a\n')
    await git(root, ['add', '--', relative])
    await git(root, ['commit', '-q', '-m', 'chore: seed'])
    write(root, relative, 'b\n')

    const { service, calls, openPath } = serviceFor({
      root,
      editor: { kind: 'custom', path: path.join(root, '已失效 程序.exe') },
    })
    const result = await service.open({ area: 'unstaged', path: relative, line: null })

    expect(result).toMatchObject({ ok: true, editor: 'system', fallback: true })
    expect(result.fallbackReason).toContain('系统默认程序')
    expect(calls).toHaveLength(0)
    expect(openPath).toHaveBeenCalledWith(fs.realpathSync(file))
  })

  it('refuses a junction or symlink that escapes the repository', async () => {
    const root = await setup()
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-editor-outside-'))
    try {
      write(outside, 'secret.txt', 'outside\n')
      fs.symlinkSync(outside, path.join(root, '外链 目录'), process.platform === 'win32' ? 'junction' : 'dir')
      const { service, calls, openPath } = serviceFor({
        root,
        editor: { kind: 'vscode', path: '' },
        executables: { vscode: path.join(root, 'fake-code.exe') },
      })
      const result = await service.open({ area: 'unstaged', path: '外链 目录/secret.txt', line: null })
      expect(result).toMatchObject({ ok: false })
      expect(result.reason).toContain('仓库之外')
      expect(calls).toHaveLength(0)
      expect(openPath).not.toHaveBeenCalled()
    } finally {
      try { fs.rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* best-effort test cleanup */ }
    }
  })

  controlledEditorTest('passes a Chinese path with spaces as one argv item to a real custom program', async () => {
    const root = await setup()
    const program = installControlledEditor(root, '编辑器 程序.exe')
    const relative = '源 文件/文章 一.txt'
    const file = write(root, relative, 'one\ntwo\n')
    await git(root, ['add', '--', relative])
    await git(root, ['commit', '-q', '-m', 'chore: controlled editor'])

    const { service } = serviceFor({
      root,
      editor: { kind: 'custom', path: program },
      realSpawn: true,
    })
    const result = await service.open({ area: 'unstaged', path: relative, line: null })

    expect(result).toMatchObject({ ok: true, editor: 'custom' })
    const observed = await readControlledCapture(program)
    // The service launches the realpath target, so compare the resolved file.
    expect(observed.argv).toEqual([fs.realpathSync(file)])
    expectSameDirectory(observed.cwd, root)
  })

  controlledEditorTest('passes the fixed VS Code --goto line argument to a real program', async () => {
    const root = await setup()
    const program = installControlledEditor(root, 'Code.exe')
    const relative = '目录 名/文章 一.txt'
    const file = write(root, relative, 'line 1\nline 2\nline 3\nline 4\nline 5\n')
    await git(root, ['add', '--', relative])
    await git(root, ['commit', '-q', '-m', 'chore: seed'])
    write(root, relative, 'line 1\nline 2\nline 3 changed\nline 4\nline 5\n')

    const { service, repository } = serviceFor({
      root,
      editor: { kind: 'vscode', path: '' },
      executables: { vscode: program },
      realSpawn: true,
    })
    const diff = await repository.diff({ area: 'unstaged', path: relative })
    expect(diff.ok).toBe(true)
    const result = await service.open({ area: 'unstaged', path: relative, line: 3, snapshot: diff.snapshot })

    expect(result).toMatchObject({ ok: true, editor: 'vscode', line: 3, lineExact: true })
    const observed = await readControlledCapture(program)
    // One argv item for --goto, one for "<absolute path>:3:1": the path itself
    // is never split or shell-escaped.
    expect(observed.argv).toEqual(['--goto', `${fs.realpathSync(file)}:3:1`])
    expectSameDirectory(observed.cwd, root)
  })

  controlledEditorTest('passes the fixed IntelliJ IDEA --line argument to a real program', async () => {
    const root = await setup()
    const program = installControlledEditor(root, 'idea64.exe')
    const relative = 'IDEA 目录/中文 文件.txt'
    const file = write(root, relative, 'line 1\nline 2\nline 3\nline 4\nline 5\n')
    await git(root, ['add', '--', relative])
    await git(root, ['commit', '-q', '-m', 'chore: seed'])
    write(root, relative, 'line 1\nline 2 changed\nline 3\nline 4\nline 5\n')

    const { service, repository } = serviceFor({
      root,
      editor: { kind: 'idea', path: '' },
      executables: { idea: program },
      realSpawn: true,
    })
    const diff = await repository.diff({ area: 'unstaged', path: relative })
    expect(diff.ok).toBe(true)
    const result = await service.open({ area: 'unstaged', path: relative, line: 2, snapshot: diff.snapshot })

    expect(result).toMatchObject({ ok: true, editor: 'idea', line: 2, lineExact: true })
    const observed = await readControlledCapture(program)
    expect(observed.argv).toEqual(['--line', '2', fs.realpathSync(file)])
    expectSameDirectory(observed.cwd, root)
  })
})

// Regression for CI #102: the captured cwd was the 8.3 short form
// (`C:\Users\RUNNER~1\…`) while the fixture root was the long form
// (`C:\Users\runneradmin\…`) — the same directory, so the comparison must
// resolve both sides instead of comparing strings.
describe('v0.6.12 editor cwd comparison', () => {
  it('matches one directory across spellings but never two different ones', async () => {
    const root = await setup()
    const nested = path.join(root, 'nested')
    fs.mkdirSync(nested)

    expectSameDirectory(root, root)
    expectSameDirectory(`${root}${path.sep}`, root)
    expectSameDirectory(resolvedDirectory(root), root)
    // Windows paths are case-insensitive; the resolved comparison follows.
    if (process.platform === 'win32') expectSameDirectory(root.toUpperCase(), root)
    // Resolving must not become a tautology: a different directory still fails.
    expect(() => expectSameDirectory(root, nested)).toThrow()
  })
})
