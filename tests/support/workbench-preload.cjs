// 工作台验收探针的 preload：用**真实 git 命令**实现 window.gitglass 的同一份形状，
// 让真实窗口加载 dist/ 时可以对着一个临时仓库完整走「选文件 → 看差异 → 暂存 → 提交」。
//
// 只用于 tests/support 的探针窗口，不进入产品构建；产品 preload 仍然只走 IPC。
const { contextBridge } = require('electron')
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const { parseStatus, parseBranches, parseCommits, parseCommitDetail, parseReflog, parseNumstat, parseNameStatusZ } = require('../../electron/git-parsers.cjs')
const { REF_ARGV, parseRefs, buildHead } = require('../../electron/git-refs.cjs')
const { hunkDiffArgs, hunkApplyArgs, hunkRange, diffSnapshot, parsePatchHunks, buildHunkPatch, locateHunk, lineSupportReason } = require('../../electron/patch-hunks.cjs')

const repository = process.env.GITGLASS_WORKBENCH_REPO || ''
const records = []
let sequence = 0

function runGit(args, input) {
  const startedAt = new Date().toISOString()
  let outcome
  try {
    const stdout = execFileSync('git', ['-C', repository, ...args], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      input,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '1' },
    })
    outcome = { ok: true, exitCode: 0, stdout, stderr: '' }
  } catch (error) {
    outcome = {
      ok: false,
      exitCode: typeof error.status === 'number' ? error.status : 1,
      stdout: String(error.stdout || ''),
      stderr: String(error.stderr || error.message || ''),
    }
  }
  return { ...outcome, startedAt, endedAt: new Date().toISOString() }
}

// 每次调用都留一条账本记录：探针里的「用户操作 / 系统读取」都是真的跑过的命令。
function execute(args, intent, source = 'background', input) {
  sequence += 1
  const result = runGit(args, input)
  const record = {
    id: `probe-${sequence}`,
    source,
    intent,
    displayCommand: `git ${args.join(' ')}`,
    command: `git ${args.join(' ')}`,
    argv: args,
    cwd: repository,
    ok: result.ok,
    exitCode: result.exitCode,
    startedAt: result.startedAt,
    endedAt: result.endedAt,
    stdout: result.stdout,
    stderr: result.stderr,
    operationId: source === 'user' ? `op-${sequence}` : null,
  }
  records.unshift(record)
  if (records.length > 300) records.pop()
  return { result, record, execution: { ok: result.ok, argv: ['git', ...args], exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, operationId: record.operationId } }
}

function repositoryState() {
  const branch = execute(['branch', '--show-current'], 'Read current branch')
  const status = execute(['status', '--porcelain=v1', '-z', '--untracked-files=all'], 'Read working tree status')
  return {
    ok: true,
    path: repository,
    branch: branch.result.stdout.trim() || 'main',
    files: parseStatus(status.result.stdout),
    operation: null,
  }
}

const readHeadOid = () => {
  const { result } = execute(['rev-parse', '--verify', '--quiet', 'HEAD'], 'Read HEAD for staged diff')
  return result.ok ? result.stdout.trim() : ''
}

// 与产品同一条判断：索引模式 120000 是符号链接，按行入口不开放；整块入口照旧。
// 路径按字面处理，只接受这个路径自己的 stage 0 条目。
const indexMode = (filePath) => {
  const { result } = execute(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', filePath], 'Read index entry mode')
  for (const entry of result.stdout.split('\0')) {
    if (!entry) continue
    const tab = entry.indexOf('\t')
    if (tab <= 0 || entry.slice(tab + 1) !== filePath) continue
    const [mode, oid, stage] = entry.slice(0, tab).split(' ')
    if (!mode || !oid || stage !== '0') continue
    return mode
  }
  return ''
}

const fileDiff = (file) => {
  const area = file.area === 'staged' ? 'staged' : 'unstaged'
  const { result } = execute(hunkDiffArgs(area, file.path), 'Read file diff')
  const head = area === 'staged' ? readHeadOid() : ''
  const snapshot = diffSnapshot({ cwd: repository, area, filePath: file.path, raw: result.stdout, head })
  const parsed = parsePatchHunks(result.stdout)
  const mode = parsed.ok ? indexMode(file.path) : ''
  const typeReason = parsed.ok ? lineSupportReason(mode) : ''
  const lineSupport = !parsed.ok
    ? { ok: false, reason: parsed.reason }
    : typeReason
      ? { ok: false, reason: typeReason }
      : { ok: true, reason: '' }
  return {
    ...result,
    area,
    path: file.path,
    snapshot,
    hunkSupport: parsed.ok
      ? { ok: true, reason: '', hunks: parsed.hunks.map((hunk) => ({ index: hunk.index, range: hunkRange(hunk), oldStart: hunk.oldStart, oldLines: hunk.oldLines, newStart: hunk.newStart, newLines: hunk.newLines, contentHash: hunk.contentHash })) }
      : { ok: false, reason: parsed.reason, hunks: [] },
    lineSupport,
  }
}

// 与产品同一条路径：重读同一区域 → 校验快照与块标识 → 只把这一块写入索引。
function applyHunkLocator(direction, locator) {
  const area = direction === 'unstage' ? 'staged' : 'unstaged'
  const intent = direction === 'unstage' ? 'Unstage diff hunk' : 'Stage diff hunk'
  const reject = (reason) => ({ ok: false, direction, area, path: locator?.path || '', hunk: locator?.hunk || null, execution: null, record: null, state: repositoryState(), reason })
  const read = execute(hunkDiffArgs(area, locator?.path || ''), 'Read hunk patch')
  if (!read.result.ok) return reject('无法读取此文件的差异，请刷新工作区后重试；诊断信息已保留在命令账本。')
  const head = area === 'staged' ? readHeadOid() : ''
  if (diffSnapshot({ cwd: repository, area, filePath: locator.path, raw: read.result.stdout, head }) !== locator.snapshot) return reject('Diff 已过期：读取之后工作区或仓库发生了变化，请刷新后重试。')
  const parsed = parsePatchHunks(read.result.stdout)
  if (!parsed.ok) return reject(parsed.reason)
  const located = locateHunk(parsed, locator.hunk)
  if (!located.ok || !located.hunk) return reject(located.reason)
  const patch = buildHunkPatch(parsed, located.hunk.index)
  if (!patch) return reject('所选 Diff 块已不存在，请刷新后重试。')
  const applied = execute(hunkApplyArgs(direction), intent, 'user', patch)
  const range = hunkRange(located.hunk)
  return {
    ok: applied.result.ok,
    direction,
    area,
    path: locator.path,
    hunk: { index: located.hunk.index, range, oldStart: located.hunk.oldStart, oldLines: located.hunk.oldLines, newStart: located.hunk.newStart, newLines: located.hunk.newLines },
    execution: { ...applied.execution, target: locator.path, hunk: range },
    record: { ...applied.record, target: locator.path, hunk: range },
    state: repositoryState(),
    reason: applied.result.ok ? '' : direction === 'unstage' ? '这个 Diff 块无法取消暂存。请刷新后重试。' : '这个 Diff 块无法应用到索引。请刷新后重试。',
  }
}

// 按行暂存 / 按行取消暂存：探针不重复实现索引事务，而是直接使用产品主进程的
// RepositoryService。这样真实窗口验收走的仍是「临时索引校验 + index.lock 内
// 原子替换」的同一条路径，方向由调用的方法决定。
let lineStagingRepository = null
function fixtureRepository() {
  if (!lineStagingRepository) {
    const { GitCommandService } = require('../../electron/git-command-service.cjs')
    const { RepositoryService } = require('../../electron/repository-service.cjs')
    // 预加载脚本中的全局计时器绑定到窗口，不能作为命令服务的方法调用。
    const { setTimeout: setTimer, clearTimeout: clearTimer } = require('node:timers')
    const commands = new GitCommandService({ setTimer, clearTimer })
    lineStagingRepository = new RepositoryService(commands, () => repository)
  }
  return lineStagingRepository
}
async function applyHunkLinesLocator(locator, direction = 'stage') {
  const lineStagingRepository = fixtureRepository()
  const result = direction === 'unstage'
    ? await lineStagingRepository.unstageHunkLines(locator)
    : await lineStagingRepository.stageHunkLines(locator)
  if (result?.record) {
    records.unshift(result.record)
    if (records.length > 300) records.pop()
  }
  return result
}

const stagedOverview = () => {
  const status = execute(['status', '--porcelain=v1', '-z', '--untracked-files=all'], 'Read working tree status')
  const stagedFiles = parseStatus(status.result.stdout).filter((file) => file.area === 'staged')
  const totals = { files: 0, insertions: 0, deletions: 0, binary: 0, unavailable: 0 }
  if (!stagedFiles.length) return { ok: true, files: [], totals, reason: '' }
  const stats = execute(['diff', '--cached', '--numstat', '-z'], 'Read staged overview')
  const byPath = new Map(parseNumstat(stats.result.stdout).map((entry) => [entry.path, entry]))
  const files = stagedFiles.map((file) => {
    const stat = byPath.get(file.path) || null
    const binary = Boolean(stat?.binary)
    return {
      path: file.path,
      oldPath: file.oldPath || null,
      status: file.status,
      insertions: binary ? null : stat?.insertions ?? null,
      deletions: binary ? null : stat?.deletions ?? null,
      binary,
      statUnavailable: !binary && (!stat || !stats.result.ok),
    }
  })
  for (const file of files) {
    totals.files += 1
    totals.insertions += file.insertions ?? 0
    totals.deletions += file.deletions ?? 0
    if (file.binary) totals.binary += 1
    if (file.statUnavailable) totals.unavailable += 1
  }
  return { ok: stats.result.ok, files, totals, reason: stats.result.ok ? '' : '无法读取暂存统计。文件清单仍来自实际暂存区。' }
}

const refs = () => {
  const refRecord = execute(REF_ARGV, 'Read Git refs')
  const headRef = execute(['symbolic-ref', '-q', 'HEAD'], 'Read HEAD reference')
  const headCommit = execute(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], 'Read HEAD commit')
  const parsed = refRecord.result.ok ? parseRefs(refRecord.result.stdout) : []
  const head = buildHead({
    symbolicRef: headRef.result.ok ? headRef.result.stdout : '',
    headCommit: headCommit.result.ok ? headCommit.result.stdout : '',
    refs: parsed,
  })
  return {
    ok: refRecord.result.ok && (headRef.result.ok || headCommit.result.ok || head.unborn),
    refs: parsed,
    head,
    truncated: false,
    reason: refRecord.result.ok ? '' : '无法读取 Git 引用。',
  }
}

const commitById = (hash) => {
  const verified = execute(['rev-parse', '--verify', `${hash}^{commit}`], 'Verify history commit')
  if (!verified.result.ok) return { ok: false, commit: null, reason: '提交不存在或不是有效提交。' }
  const shown = execute(['show', '-s', '--no-show-signature', '--no-ext-diff', '--date=iso-strict', '--pretty=format:%H%x1f%h%x1f%P%x1f%s%x1f%an%x1f%ae%x1f%aI%x1f%D', verified.result.stdout.trim()], 'Read commit by ID')
  const commit = shown.result.ok ? parseCommits(shown.result.stdout)[0] || null : null
  return { ok: Boolean(commit), commit, reason: commit ? '' : '无法按提交 ID 读取该提交。' }
}

const updateState = {
  supported: false,
  currentVersion: '0.7.0-probe',
  channel: 'beta',
  automatic: true,
  phase: 'idle',
  latestVersion: null,
  error: '',
  notes: '',
}

// Diff 阅读偏好（设置 → 外观）在探针里就是一个小 JSON 文件：重新加载页面等于
// 一次「重启后恢复」，因为 preload 会重新读同一个文件。
const diffPreferencesFile = process.env.GITGLASS_DIFF_PREFERENCES_FILE || ''
const DEFAULT_DIFF_READING = { fontSize: 12, wrap: false, tabSize: 8 }

function readDiffReading() {
  if (!diffPreferencesFile) return { ...DEFAULT_DIFF_READING }
  try {
    const saved = JSON.parse(fs.readFileSync(diffPreferencesFile, 'utf8'))
    return {
      fontSize: [11, 12, 13, 14, 16].includes(saved?.fontSize) ? saved.fontSize : 12,
      wrap: saved?.wrap === true,
      tabSize: [2, 4, 8].includes(saved?.tabSize) ? saved.tabSize : 8,
    }
  } catch {
    // 没有文件、文件损坏或字段异常都回落到默认值，和主进程 store 一致。
    return { ...DEFAULT_DIFF_READING }
  }
}

function writeDiffReading(value) {
  if (!diffPreferencesFile) return
  fs.writeFileSync(diffPreferencesFile, JSON.stringify({
    fontSize: value?.fontSize,
    wrap: value?.wrap,
    tabSize: value?.tabSize,
  }))
}

// 界面语言：探针只需要「切换后一直生效」，所以放在内存里。默认仍是简体中文，
// 现有探针断言的中文标签因此不受影响。
let languageState = { locale: 'zh-CN' }
// 编辑器打开请求：探针不启动真实程序，只记录最后一次请求供断言。
const editorRequests = []

function languageSnapshot() {
  const locale = languageState.locale
  return {
    language: { ...languageState },
    effectiveLanguage: locale === 'en-US' ? 'en-US' : 'zh-CN',
    systemLanguage: 'zh-CN',
  }
}

contextBridge.exposeInMainWorld('gitglass', {
  getUpdateState: async () => updateState,
  onUpdateState: () => () => {},
  getUpdateResume: async () => null,
  consumeUpdateResume: async () => {},
  checkForUpdates: async () => updateState,
  downloadUpdate: async () => updateState,
  setAutomaticUpdates: async () => updateState,
  installUpdate: async () => ({ ok: false }),

  getState: async () => repositoryState(),
  getConflicts: async () => {
    const { MergeService } = require('../../electron/merge-service.cjs')
    return new MergeService(fixtureRepository()).conflicts()
  },
  // Diff 阅读偏好：探针窗口里的唯一写入方是设置对话框，没有推送通道。
  getDiffReading: async () => ({ ok: true, diffReading: readDiffReading() }),
  setDiffReading: async (diffReading) => {
    writeDiffReading(diffReading)
    return { ok: true, diffReading: readDiffReading() }
  },
  // 界面语言：切换后一直生效（同一份内存状态），没有推送通道。
  getLanguage: async () => ({ ok: true, ...languageSnapshot() }),
  setLanguage: async (language) => {
    const locale = language?.locale === 'en-US' || language?.locale === 'system' ? language.locale : 'zh-CN'
    languageState = { locale }
    return { ok: true, ...languageSnapshot() }
  },
  onLanguageChanged: () => () => {},
  // 探针专用：读回最近一次「在编辑器中打开」的请求。
  __editorRequests: () => editorRequests.slice(),
  // 编辑器：探针不启动真实程序，只记下请求，供「键盘定位后 Enter 跳到同一行」核对。
  getEditor: async () => ({
    ok: true,
    editor: { kind: 'vscode', path: '' },
    availability: {
      system: { available: true, path: 'shell.openPath', reason: '', lineJump: false, label: 'System default' },
      vscode: { available: true, path: 'C:/VSCode/Code.exe', reason: '', lineJump: true, label: 'VS Code' },
      idea: { available: false, path: '', reason: 'IntelliJ IDEA was not detected.', lineJump: true, label: 'IntelliJ IDEA' },
      custom: { available: false, path: '', reason: 'No program selected.', lineJump: false, label: 'Custom program' },
    },
  }),
  setEditor: async (editor) => ({ ok: true, editor: { kind: editor?.kind || 'vscode', path: editor?.kind === 'custom' ? editor?.path || '' : '' }, availability: null }),
  chooseEditorProgram: async () => ({ canceled: true }),
  openInEditor: async (request) => {
    editorRequests.push({ area: request?.area || '', path: request?.path || '', line: request?.line ?? null })
    return {
      ok: true,
      reason: '',
      path: request?.path || '',
      editor: 'vscode',
      editorLabel: 'VS Code',
      line: Number.isSafeInteger(request?.line) ? request.line : null,
      lineExact: Number.isSafeInteger(request?.line),
      lineReason: '',
      fallback: false,
      fallbackReason: '',
    }
  },
  getLedger: async () => records.slice(),
  onRepositoryChanged: () => () => {},
  getWatcherState: async () => ({ active: true }),
  onWatcherChanged: () => () => {},

  getRecentRepositories: async () => [],
  forgetRecentRepository: async () => [],
  chooseRepository: async () => ({ canceled: true }),
  openRepository: async () => ({ ok: false, message: '探针固定在一个临时仓库上。' }),

  getBranches: async () => {
    const branches = execute(['for-each-ref', '--format=%(refname:short)%00%(HEAD)%00%(objectname:short)', 'refs/heads'], 'Read local branches')
    return { branches: parseBranches(branches.result.stdout) }
  },
  getRemoteBranches: async () => {
    const branches = execute(['branch', '--remotes', '--format=%(refname)%00%(refname:short)%00%(objectname:short)'], 'Read remote-tracking branches')
    const list = branches.result.ok
      ? branches.result.stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [full, short, hash] = line.split('\0')
            const slash = String(short || '').indexOf('/')
            return { full, short, hash, remote: slash === -1 ? '' : short.slice(0, slash), branch: slash === -1 ? '' : short.slice(slash + 1) }
          })
          .filter((entry) => entry.full && entry.branch && entry.branch !== 'HEAD')
      : []
    return { branches: list, reason: '' }
  },
  prepareRemoteConfig: async () => ({ ok: false, blocked: true, reason: '探针未配置远程配置。', plan: null }),
  executeRemoteConfig: async () => ({ execution: null }),
  prepareRemoteBranch: async () => ({ ok: false, blocked: true, reason: '探针未配置远程分支操作。', plan: null }),
  executeRemoteBranch: async () => ({ execution: null }),
  prepareFirstPush: async () => ({ ok: false, blocked: true, reason: '探针未配置首次推送。', plan: null }),
  executeFirstPush: async () => ({ execution: null }),
  getDiff: async (file) => {
    const detail = fileDiff(file)
    return { ...detail, outputTruncated: false }
  },
  getStagedOverview: async () => stagedOverview(),
  applyDiffHunk: async (direction, locator) => applyHunkLocator(direction, locator),
  applyDiffHunkLines: async (locator) => applyHunkLinesLocator(locator, 'stage'),
  unstageDiffHunkLines: async (locator) => applyHunkLinesLocator(locator, 'unstage'),

  getCommits: async () => ({ commits: commits(), reason: '', limit: 80 }),
  queryHistory: async () => ({ commits: commits(), reason: '', limit: 200 }),
  getRefs: async () => refs(),
  getCommit: async (hash) => commitById(hash),
  getCommitDetail: async (hash) => {
    const detail = execute(['show', '--no-show-signature', '--no-ext-diff', '--format=%B%x1e%an%x1f%ae%x1f%aI', '--shortstat', hash], 'Read commit detail and statistics')
    if (!detail.result.ok) return { ok: false }
    const changed = execute(['show', '--no-show-signature', '--no-ext-diff', '--format=', '--name-status', '-z', hash], 'Read commit changed files')
    return {
      ok: true,
      hash,
      ...parseCommitDetail(detail.result.stdout),
      changedFiles: parseNameStatusZ(changed.result.stdout),
    }
  },
  getCommitDiff: async (hash) => {
    const { result } = execute(['show', '--no-ext-diff', '--format=', hash], 'Read commit diff')
    return { ok: result.ok, hash, diff: result.stdout, binary: false, truncated: false, reason: '' }
  },
  compareCommits: async (base, target) => {
    const { result } = execute(['diff', '--no-ext-diff', '--find-renames', base, target], 'Compare commits')
    return { ok: result.ok, base, target, diff: result.stdout, binary: false, truncated: false, reason: '' }
  },
  getFileHistory: async (filePath) => ({ ok: true, path: filePath, entries: [] }),
  getFileHistoryDiff: async (hash) => ({ ok: true, hash, diff: '', binary: false, truncated: false, reason: '' }),
  getCommitBlame: async (hash, filePath) => ({ ok: false, hash, path: filePath, lines: [], reason: '探针未配置逐行历史。' }),

  getRemoteOverview: async () => {
    const remotes = execute(['remote'], 'List remotes')
    return {
      ok: true,
      remotes: remotes.result.stdout.split('\n').filter(Boolean),
      remote: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      reason: '此仓库尚未配置远程仓库。',
      suggestion: '添加远程仓库后即可获取远程更新；为当前分支设置上游分支后可推送和拉取。',
    }
  },
  getReflog: async () => {
    const { result } = execute(['reflog', '--format=%H%x1f%h%x1f%gd%x1f%gs', '-n', '20'], 'Read recovery reflog')
    return { ok: result.ok, entries: parseReflog(result.stdout) }
  },

  operate: async (action, payload = {}) => {
    if (action === 'stage') return operation(execute(['add', '--', payload.path], 'Stage file', 'user'))
    if (action === 'unstage') return operation(execute(['restore', '--staged', '--', payload.path], 'Unstage file', 'user'))
    if (action === 'stageSelected') return operation(execute(['add', '--', ...(payload.paths || [])], 'Stage selected files', 'user'))
    if (action === 'stageAll') return operation(execute(['add', '-A'], 'Stage all changes', 'user'))
    if (action === 'unstageAll') return operation(execute(['restore', '--staged', '--', '.'], 'Unstage all changes', 'user'))
    if (action === 'commit') return operation(execute(['commit', '-m', payload.message], 'Create commit', 'user'))
    return { execution: { ok: false, stderr: `探针不支持 ${action}` } }
  },
  prepareDiscard: async (path) => {
    const detail = fileDiff({ path, area: 'unstaged' })
    return {
      ok: true,
      blocked: false,
      kind: 'discard',
      path,
      diff: detail.stdout,
      state: repositoryState(),
      plan: { operationId: 'op-discard', displayCommand: `git restore --worktree -- ${path}` },
    }
  },
  executeDiscard: async (path) => operation(execute(['restore', '--worktree', '--', path], 'Discard unstaged file changes', 'user')),
  prepareBranch: async (name, create) => ({
    ok: true,
    blocked: false,
    plan: { operationId: 'op-branch', displayCommand: create ? `git switch -c ${name}` : `git switch ${name}` },
  }),
  executeBranch: async (name, create) => operation(execute(create ? ['switch', '-c', name] : ['switch', name], create ? 'Create and switch branch' : 'Switch branch', 'user')),
  prepareRemote: async () => ({ ok: false, blocked: true, reason: '此仓库尚未配置远程仓库。', plan: null }),
  executeRemote: async () => ({ execution: { ok: false } }),
  prepareDeleteMergedBranch: async (branch) => ({
    ok: true,
    blocked: false,
    plan: { operationId: 'op-branch-delete', displayCommand: `git branch -d ${branch}` },
  }),
  executeDeleteMergedBranch: async (branch) => operation(execute(['branch', '-d', branch], 'Delete merged local branch', 'user')),
  prepareRescueBranch: async (hash, branch) => ({
    ok: true,
    blocked: false,
    plan: { operationId: 'op-rescue', displayCommand: `git branch ${branch} ${hash}` },
  }),
  executeRescueBranch: async (hash, branch) => operation(execute(['branch', branch, hash], 'Create reflog rescue branch', 'user')),
})

function commits() {
  const { result } = execute(['log', '--no-show-signature', '-n', '80', '--topo-order', '--date=iso-strict', '--format=%H%x1f%h%x1f%P%x1f%s%x1f%an%x1f%ae%x1f%aI%x1f%D'], 'Read recent commits')
  return result.ok ? parseCommits(result.stdout) : []
}

function operation(run) {
  return { execution: run.execution, state: repositoryState() }
}
