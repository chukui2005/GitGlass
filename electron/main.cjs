const { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, safeStorage, screen, shell } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const { RepositoryContext } = require('./repository-context.cjs')
const { WorktreeService } = require('./worktree-service.cjs')
const { predictionBranches, predictMerge } = require('./merge-prediction.cjs')
const { assetInspection } = require('./repository-assets.cjs')
const { IsolatedBisection } = require('./isolated-bisection.cjs')
const { keyOf } = require('./worktree-inventory.cjs')
const { WorkspaceSession } = require('./workspace-session.cjs')
const { DraftProtection } = require('./draft-protection.cjs')
const { guardWorkspaceExit } = require('./workspace-exit.cjs')
const { CommandLedger, GitCommandService } = require('./git-command-service.cjs')
const { RepositoryService, isPath, resolveGitDirectory } = require('./repository-service.cjs')
const { RepositoryWatcher } = require('./repository-watcher.cjs')
const { OperationGate } = require('./operation-gate.cjs')
const { UpdateStore } = require('./update-store.cjs')
const { UpdateRecovery } = require('./update-recovery.cjs')
const { UpdateService, pendingUpdateState } = require('./update-service.cjs')
const { createWindowsUpdater } = require('./windows-updater.cjs')
const { RecentRepositories, describeRecent } = require('./recent-repositories.cjs')
const { MAX_REPOSITORY_PATH } = require('./repository-opener.cjs')
const { normalizeCloneRequest, prepareClone, executeClone } = require('./repository-cloner.cjs')
// v0.6.11：Stash 与「合并 / 冲突」各自一个模块，主进程只做接线。
const { StashService } = require('./stash-service.cjs')
const { MergeService } = require('./merge-service.cjs')
const { ConflictService } = require('./conflict-service.cjs')
const { BranchComparison } = require('./branch-comparison.cjs')
const { CheckpointService } = require('./checkpoint-service.cjs')
const { searchHistoryCode } = require('./history-code-search.cjs')
const { compareImages } = require('./image-comparison.cjs')
const { workspaceDiff } = require('./untracked-preview.cjs')
const { HistoryRestore } = require('./history-restore.cjs')
const { GitHubService } = require('./github-service.cjs')
// 遴选单个提交（cherry-pick）：只接受完整提交 ID 与已预览的 operationId，
// 固定 argv 与执行前复核都在服务里。
const { CherryPickService } = require('./cherry-pick-service.cjs')
// 撤销单个提交（revert）：同一套预览、门禁、账本与冲突读取；合并方向不同。
const { RevertService } = require('./revert-service.cjs')
// 交互式变基（首版）：只接受基点提交 ID、调整后的提交顺序与 pick/fixup 枚举，
// todo 与序列编辑器全部由主进程按预览过的计划生成。
const { InteractiveRebaseService } = require('./interactive-rebase-service.cjs')
// v0.6.12：应用偏好在独立 store 里，外观服务负责 nativeTheme 与标题栏 overlay，
// 语言服务负责系统回退与界面语言的持久化。
const { PreferencesStore } = require('./preferences-store.cjs')
const { AppearanceService, applyWindowAppearance, titleBarOverlay, windowThemeColors } = require('./appearance-service.cjs')
// v0.6.12：编辑器选择与打开是独立 IPC 边界（editor:*），argv 由主进程固定构造。
const { EditorService } = require('./editor-service.cjs')
const { LanguageService } = require('./language-service.cjs')
// Diff 阅读偏好（字号 / 自动换行 / Tab 宽度）是显示层偏好：独立 IPC 边界
// （diff-reading:*），只读写 preferences.json 的这一组，不参与任何 Git 写入。
const { DiffReadingService } = require('./diff-reading-service.cjs')
const { WindowStateStore, resolveLaunchBounds, trackWindowBounds } = require('./window-state.cjs')
// 启动探针（scripts/report-startup.mjs 用）：GITGLASS_STARTUP_PROBE 未设置时是空函数，
// 下面的 startupProbe() 调用在正常运行与打包产物里都不产生任何副作用。
const { createStartupProbe } = require('./startup-probe.cjs')
const startupProbe = createStartupProbe()

// Git commands that write the repository get a silent window in the watcher so
// GitGlass does not report its own writes back to the renderer as an external
// change.
const WATCH_SILENCE_MS = 1500
// Reads such as `repo:state` run `git status`, which may rewrite .git/index. The
// index events of our own command are never an external change, but HEAD/ref
// events still are, so reads silence only `index` instead of everything.
const WATCH_INDEX_SILENCE_MS = 1000
const REPOSITORY_WRITE_CHANNELS = new Set([
  'history:restore:execute', 'checkpoint:execute',
  'worktree:execute', 'bisection:execute',
  'git:operate',
  'hunk:apply',
  'hunk:apply-lines',
  'hunk:unstage-lines',
  'remote:execute',
  'branch:execute',
  'safety:discard:execute',
  'safety:branch-delete:execute',
  'recovery:rescue:execute',
  // 远程与上游：写 git 配置、创建本地分支、首次推送都会改仓库（推送还改远端）。
  'remote:config:execute',
  'remote:branch:execute',
  'remote:first-push:execute',
  // Clone writes a new folder next to (never inside) the open repository. It is
  // still a user write: silence the watcher so a target inside the open worktree
  // cannot report the clone back as an external change.
  'repo:clone:execute',
  // Stash：保存会清空工作区与索引，应用会写回文件、索引或产生冲突。
  'stash:save:execute',
  'stash:apply:execute',
  // 合并与冲突（v0.6.11 PR 2）：合并、继续（写合并提交）、中止（回退工作区与索引）与
  // 合并工具都会写当前仓库。
  'merge:execute',
  'merge:continue',
  'merge:abort:execute',
  'merge:mergetool:execute',
  'conflict:execute',
  'recovery:execute',
  // 遴选单个提交：cherry-pick 会写工作区、索引并创建新提交；冲突时还会留下
  // CHERRY_PICK_HEAD。
  'cherry-pick:execute',
  // 撤销单个提交：revert 同样写工作区、索引并创建新提交；冲突时留下 REVERT_HEAD。
  'revert:execute',
  // 交互式变基：会真正改写提交、写工作区与索引；冲突时留下 rebase-merge / REBASE_HEAD。
  'rebase:execute',
])

let mainWindow
let workspace
const checkpoints = new Map()
let context
let recentRepositories = null
let watcher = null
// Whether fs.watch actually watches the open repository. It fails silently on
// network drives and restricted filesystems, and the renderer needs to know
// because then automatic refresh never happens (issue #21).
let watcherActive = false
const primaryInstance = app.requestSingleInstanceLock()
if (!primaryInstance) app.quit()
app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
})
const operationGate = new OperationGate()
// Update service state. Constructing it needs `require('electron-updater')` plus an
// NsisUpdater instance (~35-48 ms measured), so it happens only after the window has
// started loading instead of before `new BrowserWindow()`: window creation no longer
// waits for update plumbing (measured 34-38 ms earlier; first paint is unchanged, see
// docs/size-and-performance.md 3.1). Requests that arrive earlier queue on
// `updatesReady`, and `update:state` answers with pendingUpdateState() until then.
let updates
/** @type {Promise<any> | null} */
let updatesReady = null
let quitting = false
let updateStore
let updateRecovery
let preferencesStore
let appearanceService
let languageService
let diffReadingService
const UPDATES_NOT_STARTED = '更新服务正在准备，请稍候。'

function assertMainFrame(event) {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
    throw new Error('无效的应用请求。')
  }
}

function stopWatching() {
  watcher?.close()
  watcher = null
}

function setWatcherStatus(active) {
  if (!active) context?.invalidateInitialRead()
  if (watcherActive === active) return
  watcherActive = active
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('watcher:changed', { active })
}

// Started whenever repoPath changes (startup restore and every openRepository()
// success) and stopped on window close, quit and repository switch, so a watcher
// never outlives the repository it points at.
function startWatching(repositoryPath) {
  stopWatching()
  if (!repositoryPath) return setWatcherStatus(false)
  const gitDirectory = resolveGitDirectory(repositoryPath)
  if (!gitDirectory) return setWatcherStatus(false)
  watcher = new RepositoryWatcher({ onError: () => setWatcherStatus(false) })
  // watch() returns false when no directory could be watched at all (sync
  // failure); async handle deaths arrive through onError above.
  const started = watcher.watch(gitDirectory, ({ reason }) => {
    context.invalidateInitialRead()
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('repo:changed', { reason })
  })
  setWatcherStatus(started)
}

const EXCLUSIVE_CHANNELS = new Set([
  'history:restore:preview', 'bisection:prepare',
  'github:connect', 'github:disconnect', 'github:prepare', 'github:execute', 'github:open',
  'checkpoint:start', 'checkpoint:end', 'checkpoint:inspect', 'checkpoint:prepare', 'checkpoint:cancel',
  'worktree:open', 'worktree:choose-parent',
  ...REPOSITORY_WRITE_CHANNELS, 'repo:choose', 'repo:open', 'workspace:close', 'workspace:restore', 'editor:open',
])

function handleScoped(channel, handler) {
  ipcMain.handle(channel, (event, generation, ...args) => {
    assertMainFrame(event)
    return operationGate.run(() => context.run(generation, EXCLUSIVE_CHANNELS.has(channel), scope => handler(scope, ...args)))
  })
}

function handleRepository(channel, handler) {
  handleScoped(channel, async (scope, ...args) => {
    // Retain this watcher. A late read from A must never silence events on B.
    const currentWatcher = watcher
    const writing = REPOSITORY_WRITE_CHANNELS.has(channel)
    if (writing) context.invalidateInitialRead()
    const silence = () => {
      if (writing) currentWatcher?.notifyIgnored(WATCH_SILENCE_MS)
      else currentWatcher?.notifyIgnored(WATCH_INDEX_SILENCE_MS, { reasons: ['index'] })
    }
    silence()
    try {
      return await handler(scope, ...args)
    } finally {
      if (currentWatcher === watcher) silence()
    }
  })
}

function handleUpdate(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    assertMainFrame(event)
    return handler(...args)
  })
}

// Update requests must not touch the service before it exists. `update:state` answers
// with the placeholder so the renderer always gets a complete state; every other action
// queues on `updatesReady` (or fails fast when the service was never started).
function runUpdate(action) {
  return async (...args) => {
    if (!updatesReady) throw new Error(UPDATES_NOT_STARTED)
    const service = await updatesReady
    return action(service, ...args)
  }
}

function broadcastUpdateState(state) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const next = state ?? updates?.getState()
  if (next) mainWindow.webContents.send('update:changed', next)
}

// Appearance changes are pushed as one small safe snapshot. The renderer never
// receives nativeTheme, paths or BrowserWindow handles.
function broadcastAppearance(snapshot) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send('appearance:changed', snapshot)
}

// Language changes carry only safe locale strings: the persisted choice, the
// resolved language and the current system language.
function broadcastLanguage(snapshot) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send('language:changed', snapshot)
}

handleUpdate('update:state', () => (updates ? updates.getState() : pendingUpdateState(app.getVersion())))
handleUpdate('update:check', runUpdate((service) => service.check()))
handleUpdate('update:download', runUpdate((service) => service.download()))
handleUpdate('update:automatic', runUpdate((service, value) => service.setAutomatic(value)))
// install() acquires the update gate itself. Pin the draft to the originating
// workbench even if updatesReady resolved after a repository switch.
handleUpdate('update:install', runUpdate((service, generation, session) =>
  context.run(generation, false, () => service.install(session))))
handleRepository('update:resume', () => updateRecovery.offer(context.generation))
handleRepository('update:resume-consumed', (_scope, receipt) => ({
  ok: updateRecovery.consume(context.generation, receipt),
}))
handleRepository('update:clear-recovery', () => ({ ok: updateRecovery.clearProblem() }))

// Started only once the window has begun loading. `require('electron-updater')` plus the
// NsisUpdater instance costs 35-48 ms, and that used to sit between app.whenReady() and
// `new BrowserWindow()`, pushing window creation back by the same amount. initialize() is
// deliberately not awaited: `updatesReady` is what every update:* request queues on.
function startUpdateService() {
  if (updates || quitting || !updateStore) return
  const supported = app.isPackaged && process.platform === 'win32' && process.arch === 'x64' && fs.existsSync(path.join(process.resourcesPath, 'gitglass-installed'))
  const service = new UpdateService({
    updater: supported ? createWindowsUpdater({ NsisUpdater: require('electron-updater').NsisUpdater, app }) : null,
    store: updateStore,
    version: app.getVersion(),
    supported,
    reason: supported ? '' : !app.isPackaged ? '开发模式不检查更新。请使用 Windows 安装版体验应用内更新。' : '此版本暂不支持原地更新，请安装 Windows x64 安装版以启用应用内更新。',
    gate: operationGate,
    saveSession: (session) => updateRecovery.prepare(context.active.repository.cwd, session),
    clearSession: () => updateRecovery.rollback(),
  })
  updates = service
  // Registered before start(): initialize() can emit a 'ready' state while restoring a
  // cached download, and the renderer has to see it.
  service.on('state', broadcastUpdateState)
  // start() never rejects (it degrades to an unavailable state), so updatesReady cannot
  // leave an unhandled rejection behind; the catch is only a belt-and-braces guard.
  updatesReady = service.start()
    .catch(() => {})
    .then(() => {
      startupProbe('updates-ready')
      // initialize() only emits when it restores a cached download; otherwise the renderer
      // is still on pendingUpdateState(), so push the settled state once.
      broadcastUpdateState()
      return service
    })
}

const createEditor = (repository) => new EditorService({
  store: preferencesStore,
  repository,
  openPath: (filePath) => shell.openPath(filePath),
})

const ledger = new CommandLedger()
const draftProtection = new DraftProtection(safeStorage)
const bisections = new Map()
const isOpenTree = candidate => [...workspace.tabs.keys()].some(tab => keyOf(tab) === keyOf(candidate))
function createServices(root) {
  const commandService = new GitCommandService({ ledger, owner: root })
  const repository = new RepositoryService(commandService, () => root)
  const merge = new MergeService(repository)
  const github = new GitHubService(repository, url => shell.openExternal(url))
  return {
    repository, commandService, merge,
    conflict: new ConflictService(repository),
    comparison: new BranchComparison(repository),
    checkpoint: new CheckpointService(repository, checkpoints),
    historyRestore: new HistoryRestore(repository),
    github,
    dispose: () => github.disconnect(),
    worktrees: new WorktreeService(repository, isOpenTree),
    assets: assetInspection(repository),
    bisection: new IsolatedBisection(repository, isOpenTree, bisections),
    editorService: createEditor(repository),
    stash: new StashService(repository, commandService),
    cherryPick: new CherryPickService(repository, merge),
    revert: new RevertService(repository, merge),
    interactiveRebase: new InteractiveRebaseService(repository, merge),
  }
}

function workspaceSnapshot(includeDrafts = false) {
  return {
    ...workspace.snapshot(includeDrafts), generation: context.generation, updateProblem: updateRecovery.status,
    ...(context.active.checkpoint.point && { checkpointActive: true }),
  }
}

handleUpdate('workspace:get', () => ({
  ...workspaceSnapshot(true),
  opened: watcherActive ? context.takeInitialRead() : null,
}))
handleScoped('workspace:view', (_scope, view) => workspace.update(view))
handleScoped('workspace:restore', async (_scope, mode) => ({
  ok: await workspace.setEnabled(mode), workspace: workspaceSnapshot(),
}))

async function openRepository(candidate, requireRoot = false, validateRoot = null) {
  const result = await context.open(candidate, { requireRoot, validateRoot })
  return result.ok ? { ...result, workspace: workspaceSnapshot() } : result
}

// Closing a tab never runs a mutating Git command. Validate a successor before
// dropping the current tab so a missing directory cannot strand the user.
handleScoped('workspace:close', async (_scope, root) => {
  if (!workspace.tabs.has(root)) return { ok: false, message: '标签已关闭。' }
  // A failed handoff must leave an unconsumed restart draft intact.
  const beforeActivate = () => updateRecovery.acknowledge(root)
  let result = { ok: true }
  if (workspace.activePath === root) {
    result = await context.closeActive([...workspace.tabs.keys()], beforeActivate)
    if (!result.ok) return result
  } else updateRecovery.acknowledge(root)
  checkpoints.delete(root)
  workspace.forget(root)
  return { ...result, workspace: workspaceSnapshot() }
})

async function chooseRepository() {
  const choice = await dialog.showOpenDialog(mainWindow, { title: '打开本地 Git 仓库', properties: ['openDirectory'] })
  if (choice.canceled || !choice.filePaths[0]) return { canceled: true }
  return openRepository(choice.filePaths[0])
}

handleRepository('checkpoint:status', ({ checkpoint }) => checkpoint.status())
handleRepository('checkpoint:start', ({ checkpoint }, title) => checkpoint.start(title))
handleRepository('checkpoint:end', ({ checkpoint }, id) => checkpoint.end(id))
handleRepository('checkpoint:inspect', ({ checkpoint }, id) => checkpoint.inspect(id))
handleRepository('checkpoint:release', ({ checkpoint }, id) => checkpoint.release(id))
handleRepository('checkpoint:detail', ({ checkpoint }, id, file) => checkpoint.detail(id, file))
handleRepository('checkpoint:prepare', ({ checkpoint }, id, paths) => checkpoint.prepare(id, paths))
handleRepository('checkpoint:cancel', ({ checkpoint }, id) => checkpoint.cancel(id))
handleRepository('checkpoint:execute', ({ checkpoint }, id) => checkpoint.execute(id))

handleRepository('repo:choose', chooseRepository)
handleRepository('repo:open', (_scope, candidate) => openRepository(candidate, true))

handleRepository('diagnostics:branches', ({ repository }) => predictionBranches(repository))
handleRepository('diagnostics:merge', ({ repository }, input) => predictMerge(repository, input))
handleRepository('diagnostics:lfs', ({ assets }) => assets.inspectLfs())
handleRepository('diagnostics:submodules', ({ assets }) => assets.inspectSubmodules())
handleRepository('bisection:status', ({ bisection }) => bisection.status())
handleRepository('bisection:prepare', ({ bisection }, input) => bisection.prepare(input))
async function executeWorktreeChange(service, request) {
  const result = await service.execute(request)
  if (result.ok && result.removedPath) {
    const key = keyOf(result.removedPath)
    workspace.identities.delete(key)
    bisections.delete(key)
  }
  return result
}
handleRepository('bisection:execute', ({ bisection }, request) => executeWorktreeChange(bisection, request))
handleRepository('worktree:list', ({ worktrees }) => worktrees.list())
handleRepository('worktree:open', async ({ worktrees }, root) => {
  const result = await worktrees.resolveOpen(root)
  if (!result.ok) return result
  return openRepository(result.path, true, result.validateRoot)
})
handleRepository('worktree:choose-parent', async () => {
  const english = languageService.snapshot().effectiveLanguage === 'en-US'
  const choice = await dialog.showOpenDialog(mainWindow, {
    title: english ? 'Choose a parent folder for the worktree' : '选择工作树的父目录',
    buttonLabel: english ? 'Select folder' : '选择此文件夹',
    properties: ['openDirectory'],
  })
  if (choice.canceled || !choice.filePaths[0]) return { canceled: true }
  return { canceled: false, path: choice.filePaths[0] }
})
handleRepository('worktree:prepare', ({ worktrees }, input) => worktrees.prepare(input))
handleRepository('worktree:execute', ({ worktrees }, request) => executeWorktreeChange(worktrees, request))
// 克隆在两种状态下都可用，所以它的三个入口不依赖当前仓库：目录选择器只回传用户
// 选的父目录，计划和执行都由主进程校验后自己构造 argv、自己决定工作目录。
handleRepository('repo:clone:choose-target', async () => {
  const choice = await dialog.showOpenDialog(mainWindow, {
    title: '选择克隆的目标位置',
    buttonLabel: '选择此文件夹',
    properties: ['openDirectory', 'createDirectory'],
  })
  if (choice.canceled || !choice.filePaths[0]) return { canceled: true }
  return { canceled: false, path: choice.filePaths[0] }
})
handleRepository('repo:clone:prepare', ({ commandService }, input) => {
  const request = normalizeCloneRequest(input)
  if (!request.ok) return { ok: false, blocked: true, reason: request.reason, plan: null, target: null }
  return prepareClone({ source: request.source, parent: request.parent, name: request.name, commandService })
})
handleRepository('repo:clone:execute', async ({ commandService }, input) => {
  const request = normalizeCloneRequest(input, { allowOperationId: true })
  if (!request.ok) return { ok: false, blocked: true, reason: request.reason, plan: null, target: null, execution: null }
  const cloned = await executeClone({
    source: request.source,
    parent: request.parent,
    name: request.name,
    commandService,
    operationId: request.operationId,
  })
  if (!cloned.ok) return cloned
  // 克隆成功只说明目录里有了一个仓库：仍然走既有的打开流程（rev-parse 校验真实根目录、
  // 写入最近仓库）并让 watcher 跟着切换。
  const opened = await openRepository(cloned.target)
  if (!opened.ok) {
    return { ...cloned, ok: false, message: opened.message, reason: opened.message || '克隆已完成，但无法打开该仓库。' }
  }
  return { ...opened, target: cloned.target, plan: cloned.plan, execution: cloned.execution, openExecution: opened.execution }
})
// Listing and forgetting must work with no repository open, so these two do not
// take the operation gate.
handleUpdate('repo:recent', () => describeRecent(recentRepositories?.list() ?? []))
handleUpdate('repo:recent:forget', (candidate) => {
  if (typeof candidate !== 'string' || candidate.trim().length === 0 || candidate.length > MAX_REPOSITORY_PATH || candidate.includes('\0')) {
    throw new Error('仓库路径无效，无法从最近仓库移除。')
  }
  return describeRecent(recentRepositories?.forget(candidate) ?? [])
})
handleScoped('github:status', ({ github }) => github.status())
handleScoped('github:connect', ({ github }, input) => github.connect(input))
handleScoped('github:disconnect', ({ github }) => github.disconnect())
handleScoped('github:read', ({ github }, session, input) => github.read(session, input))
handleScoped('github:open', ({ github }, session, input) => github.open(session, input))
handleScoped('github:prepare', ({ github }, session, input) => github.prepare(session, input))
handleScoped('github:cancel', ({ github }, id) => github.cancel(id))
handleScoped('github:execute', ({ github }, session, id) => github.execute(session, id))

handleRepository('repo:state', ({ repository }) => repository.state())
handleRepository('repo:staged-overview', ({ repository }) => repository.stagedOverview())
// Cheap local read (no gate): the renderer polls this once on mount and then
// follows the watcher:changed pushes to know whether automatic refresh lives.
handleUpdate('watcher:state', () => ({ active: watcherActive }))
handleRepository('repo:diff', ({ repository }, file) => workspaceDiff(repository, file))
handleRepository('repo:ledger', ({ commandService }) => commandService.history())
handleRepository('repo:branches', ({ repository }) => repository.branches())
handleRepository('repo:commits', ({ repository }) => repository.commits())
handleRepository('history:query', ({ repository }, filters) => repository.queryHistory(filters))
handleRepository('history:code-search', ({ repository }, request) => searchHistoryCode(repository, request))
handleRepository('history:images', ({ repository }, request) => compareImages(repository, request))
handleRepository('history:restore:preview', ({ historyRestore }, sha, filePath) => historyRestore.preview(sha, filePath))
handleRepository('history:restore:cancel', ({ historyRestore }, id) => historyRestore.cancel(id))
handleRepository('history:restore:execute', ({ historyRestore }, id, selection) => historyRestore.execute(id, selection))
handleRepository('history:refs', ({ repository }) => repository.refs())
handleRepository('history:commit', ({ repository }, sha) => repository.commitBySha(sha))
handleRepository('history:detail', ({ repository }, sha) => repository.commitDetail(sha))
handleRepository('history:diff', ({ repository }, sha) => repository.commitDiff(sha))
handleRepository('history:branches', ({ comparison }, base, target) => comparison.compare(base, target))
handleRepository('history:branch-diff', ({ comparison }, id, index) => comparison.file(id, index))
handleRepository('history:compare', ({ repository }, baseSha, targetSha) => repository.compareCommits(baseSha, targetSha))
handleRepository('history:file', ({ repository }, filePath) => repository.fileHistory(filePath))
handleRepository('history:file-diff', ({ repository }, sha, filePath) => repository.fileCommitDiff(sha, filePath))
handleRepository('history:blame', ({ repository }, sha, filePath) => repository.fileBlame(sha, filePath))
handleRepository('branch:prepare', ({ repository }, branch, create) => repository.prepareSwitch(branch, Boolean(create)))
handleRepository('branch:execute', ({ repository }, branch, create, operationId) => repository.executeSwitch(branch, Boolean(create), operationId))
handleRepository('remote:overview', ({ repository }) => repository.remoteSummary())
handleRepository('remote:branches', ({ repository }) => repository.remoteBranches())
// 远程配置、远程跟踪分支的检出/上游、首次推送：一条 prepare 一条 execute，
// 每个 kind 只对应一条固定命令，argv 全部由主进程构造。
handleRepository('remote:config:prepare', ({ repository }, kind, request) => repository.prepareRemoteConfig(kind, request))
handleRepository('remote:config:execute', ({ repository }, kind, request, operationId) => repository.executeRemoteConfig(kind, request, operationId))
handleRepository('remote:branch:prepare', ({ repository }, kind, remoteBranch, localName) =>
  kind === 'set-upstream' ? repository.prepareSetUpstream(remoteBranch) : repository.prepareCheckoutRemote(remoteBranch, localName))
handleRepository('remote:branch:execute', ({ repository }, kind, remoteBranch, localName, operationId) =>
  kind === 'set-upstream' ? repository.executeSetUpstream(remoteBranch, operationId) : repository.executeCheckoutRemote(remoteBranch, localName, operationId))
handleRepository('remote:first-push:prepare', ({ repository }, request) => repository.prepareFirstPush(request))
handleRepository('remote:first-push:execute', ({ repository }, request, operationId) => repository.executeFirstPush(request, operationId))
handleRepository('remote:prepare', ({ repository }, kind) => repository.prepareRemote(kind))
handleRepository('remote:execute', ({ repository }, kind, operationId) => repository.executeRemote(kind, operationId))
handleRepository('safety:discard:prepare', ({ repository }, filePath) => repository.prepareDiscard(filePath))
handleRepository('safety:discard:execute', ({ repository }, filePath, operationId) => repository.executeDiscard(filePath, operationId))
handleRepository('safety:branch-delete:prepare', ({ repository }, branch) => repository.prepareDeleteMergedBranch(branch))
handleRepository('safety:branch-delete:execute', ({ repository }, branch, operationId) => repository.executeDeleteMergedBranch(branch, operationId))
handleRepository('recovery:reflog', ({ repository }) => repository.reflog())
handleRepository('recovery:rescue:prepare', ({ repository }, hash, branch) => repository.prepareRescueBranch(hash, branch))
handleRepository('recovery:rescue:execute', ({ repository }, hash, branch, operationId) => repository.executeRescueBranch(hash, branch, operationId))
// ---------------------------------------------------------------- Stash（v0.6.11 PR 1）
// 渲染层只说「保存什么」或「应用哪一条」：argv、工作目录和 Git 选项全部由 stash 服务
// 构造，写入时按 operationId 取回预览时记下的命令并复核仓库、分支与条目，旧计划失效。
handleRepository('stash:list', ({ stash }) => stash.list())
handleRepository('stash:save:prepare', ({ stash }, request) => stash.prepareSave(request))
handleRepository('stash:save:execute', ({ stash }, request, operationId) => stash.executeSave(request, operationId))
handleRepository('stash:apply:prepare', ({ stash }, request) => stash.prepareApply(request))
handleRepository('stash:apply:execute', ({ stash }, request, operationId) => stash.executeApply(request, operationId))
// ------------------------------------------------- 合并与冲突（v0.6.11 PR 2）
// 渲染层只发「合并哪个完整引用」「哪个冲突文件」以及已预览的 operationId；argv 全部由
// MergeService 构造。repo:conflicts 是只读入口：它把「真实索引里的未合并文件」和
// 「MERGE_HEAD 是否让合并正在进行」分成两个事实返回，所以 stash apply 造成的冲突
// 同样能看、能解决，但不会凭空多出「继续合并 / 中止合并」。
handleRepository('repo:conflicts', ({ merge }) => merge.conflicts())
handleRepository('conflict:read', ({ conflict }, input) => conflict.read(input))
handleRepository('conflict:prepare', ({ conflict }, input) => conflict.prepare(input))
handleRepository('conflict:cancel', ({ conflict }, id) => conflict.cancel(id))
handleRepository('conflict:execute', ({ conflict }, id) => conflict.execute(id))
handleRepository('recovery:prepare', ({ merge }, input) => merge.recovery.prepare(input))
handleRepository('recovery:cancel', ({ merge }, id) => merge.recovery.cancel(id))
handleRepository('recovery:execute', ({ merge }, id) => merge.recovery.execute(id))
handleRepository('merge:prepare', ({ merge }, request) => merge.prepareMerge(request))
handleRepository('merge:execute', ({ merge }, request, operationId) => merge.executeMerge(request, operationId))
handleRepository('merge:continue', ({ merge }) => merge.continueMerge())
handleRepository('merge:abort:prepare', ({ merge }) => merge.prepareAbort())
handleRepository('merge:abort:execute', ({ merge }, operationId) => merge.executeAbort(operationId))
handleRepository('merge:mergetool:prepare', ({ merge }, request) => merge.prepareMergetool(request))
handleRepository('merge:mergetool:execute', ({ merge }, request, operationId) => merge.executeMergetool(request, operationId))
// ------------------------------------------------- 遴选单个提交（cherry-pick）
// 渲染层只传「哪一个完整提交」与已预览的 operationId；合并提交、批量与提交信息
// 修改不在首版范围。冲突读取复用 MergeService：冲突列表仍只来自真实索引。
handleRepository('cherry-pick:prepare', ({ cherryPick }, request) => cherryPick.prepareCherryPick(request))
handleRepository('cherry-pick:execute', ({ cherryPick }, request, operationId) => cherryPick.executeCherryPick(request, operationId))
// 撤销单个提交：入口只传完整提交 ID 与 operationId；合并提交、批量与提交信息
// 修改不在首版范围。冲突读取仍复用 MergeService。
handleRepository('revert:prepare', ({ revert }, request) => revert.prepareRevert(request))
handleRepository('revert:execute', ({ revert }, request, operationId) => revert.executeRevert(request, operationId))
// 交互式变基（首版）：渲染层只传「保留哪个基点」与调整后的 `{ commit, action }` 顺序；
// 范围、todo、序列编辑器与 argv 都由主进程从真实 Git 结果生成。冲突时 Git 自己的
// rebase 状态保留在磁盘上，冲突列表仍只来自真实索引（repo:conflicts）。
handleRepository('rebase:prepare', ({ interactiveRebase }, request) => interactiveRebase.prepareRebase(request))
handleRepository('rebase:execute', ({ interactiveRebase }, request, operationId) => interactiveRebase.executeRebase(request, operationId))
// 按块操作只有一个入口：方向 + 界面读取时下发的块标识。渲染层不能提供
// 命令、补丁或仓库路径；主进程重新读取真实 Diff 后自行构造补丁。
handleRepository('hunk:apply', ({ repository }, direction, locator) => {
  if (direction === 'stage') return repository.stageHunk(locator)
  if (direction === 'unstage') return repository.unstageHunk(locator)
  return Promise.resolve({ ok: false, direction: '', area: '', path: '', hunk: null, execution: null, record: null, state: null, reason: '不支持的 Diff 块操作。' })
})
// 按行暂存 / 按行取消暂存（两条独立通道，方向不由渲染层声明）：接收文件、快照、
// 块与块内行号，主进程重读真实 Diff 后自行构造部分补丁。取消暂存的方向基准是
// HEAD，语义与暂存相反，因此单独注册而不是让载荷里的字段决定方向。
handleRepository('hunk:apply-lines', ({ repository }, locator) => repository.stageHunkLines(locator))
handleRepository('hunk:unstage-lines', ({ repository }, locator) => repository.unstageHunkLines(locator))
handleRepository('git:operate', async ({ repository }, action, payload = {}) => {
  let execution
  if (action === 'stage') execution = await repository.stage(payload.path)
  else if (action === 'unstage') execution = await repository.unstage(payload.path)
  else if (action === 'stageAll') execution = await repository.stageAll()
  else if (action === 'stageSelected') execution = await repository.stageSelected(payload.paths)
  else if (action === 'unstageAll') execution = await repository.unstageAll()
  else if (action === 'commit') execution = await repository.commit(payload.message)
  else execution = repository.invalid('Unknown operation', 'Invalid Git operation or input.')
  let commit = null
  if (action === 'commit' && execution.ok) {
    const hash = await repository.run(['rev-parse', '--short', 'HEAD'], 'Read created commit hash')
    if (hash.ok) commit = hash.stdout.trim()
  }
  return { execution, state: await repository.state(), commit }
})

if (primaryInstance) app.whenReady().then(async () => {
  startupProbe('whenReady')
  // Windows gives every window a native menu bar (File/Edit/View/Window) by
  // default. GitGlass ships its own UI, so remove it only there and keep the
  // native window controls intact.
  if (process.platform === 'win32') Menu.setApplicationMenu(null)
  recentRepositories = new RecentRepositories(path.join(app.getPath('userData'), 'recent-repos.json'))
  updateStore = new UpdateStore(path.join(app.getPath('userData'), 'updates.json'))
  preferencesStore = new PreferencesStore(path.join(app.getPath('userData'), 'preferences.json'))
  appearanceService = new AppearanceService({
    store: preferencesStore,
    nativeTheme,
    onChange: (snapshot) => {
      applyWindowAppearance(mainWindow, snapshot.effectiveTheme)
      broadcastAppearance(snapshot)
    },
  })
  appearanceService.start()
  languageService = new LanguageService({
    store: preferencesStore,
    // `getPreferredSystemLanguages()` reflects the OS language list, which is
    // more useful than Chromium's per-process locale. `getLocale()` is the
    // fallback on platforms where the preferred list is empty.
    getSystemLocale: () => (typeof app.getPreferredSystemLanguages === 'function' ? app.getPreferredSystemLanguages()?.[0] : '') || app.getLocale(),
    onChange: (snapshot) => broadcastLanguage(snapshot),
  })
  // Preferences are local-only and not repository work, so they do not take the
  // operation gate. They still pass the main-frame assertion like every other
  // renderer request.
  ipcMain.handle('appearance:get', (event) => {
    assertMainFrame(event)
    return appearanceService.read()
  })
  ipcMain.handle('appearance:set', (event, input) => {
    assertMainFrame(event)
    return appearanceService.update(input)
  })
  // 编辑器偏好与外观偏好、语言偏好是三组独立的 IPC。渲染层只能提交完整
  // editor 组、通过原生文件对话框选择程序，或请求打开「哪个区域 / 哪个文件 /
  // 哪一行」；它无法传入可执行路径、argv 或工作目录给打开动作。
  const editorService = createEditor(null)
  ipcMain.handle('editor:get', (event) => {
    assertMainFrame(event)
    return editorService.read()
  })
  ipcMain.handle('editor:set', (event, input) => {
    assertMainFrame(event)
    return editorService.update(input)
  })
  ipcMain.handle('editor:choose', async (event) => {
    assertMainFrame(event)
    const choice = await dialog.showOpenDialog(mainWindow, {
      title: '选择编辑器程序',
      buttonLabel: '选择程序',
      properties: ['openFile'],
      filters: process.platform === 'win32'
        ? [{ name: '可执行程序', extensions: ['exe', 'com'] }]
        : [],
    })
    if (choice.canceled || !choice.filePaths[0]) return { canceled: true }
    const selected = choice.filePaths[0]
    const checked = editorService.inspectProgram(selected)
    return { canceled: false, path: selected, ok: checked.ok, reason: checked.ok === false ? checked.reason : '' }
  })
  handleRepository('editor:open', ({ editorService }, request) => editorService.open(request))
  // Language is a separate group with its own channels so a failed language
  // write can never be mistaken for an appearance or editor write (and vice versa).
  ipcMain.handle('language:get', (event) => {
    assertMainFrame(event)
    return languageService.read()
  })
  ipcMain.handle('language:set', (event, input) => {
    assertMainFrame(event)
    return languageService.update(input)
  })
  // Diff 阅读偏好同样是独立的一组：字号、自动换行与 Tab 宽度只改变阅读排版，
  // 不参与补丁构造、块定位或行选择，所以它既不经过操作门禁也不写命令账本。
  diffReadingService = new DiffReadingService({ store: preferencesStore })
  ipcMain.handle('diff-reading:get', (event) => {
    assertMainFrame(event)
    return diffReadingService.read()
  })
  ipcMain.handle('diff-reading:set', (event, input) => {
    assertMainFrame(event)
    return diffReadingService.update(input)
  })
  // `system` is resolved once at startup from Electron's preferred system
  // languages. There is no cross-platform locale-change event we can rely on,
  // so the app does not pretend to follow a live OS language switch.
  // Window bounds live next to the other userData stores; `screen` is safe
  // here because the whole block runs inside app.whenReady().
  const windowState = new WindowStateStore(path.join(app.getPath('userData'), 'window-state.json'))
  workspace = await WorkspaceSession.open(path.join(app.getPath('userData'), 'workspace-session.json'), (error) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('workspace:error', error)
  }, draftProtection)
  updateRecovery = new UpdateRecovery(updateStore, workspace, draftProtection)
  await updateRecovery.load()
  context = new RepositoryContext({
    createServices,
    identities: workspace.identities,
    remember: (root) => recentRepositories.remember(root),
    onActivate: (root) => {
      workspace.activate(root)
      startWatching(root)
    },
  })
  const explicit = process.env.GITGLASS_REPOSITORY ? path.resolve(process.env.GITGLASS_REPOSITORY) : null
  const candidates = workspace.launchCandidates({
    explicit, resume: workspace.pendingUpdatePath, recent: recentRepositories.list(),
  })
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue
    const opened = await context.open(candidate, { requireRoot: candidate !== explicit, remember: false, startup: true })
    if (opened.ok) break
  }
  if (!context.active.repository.cwd) workspace.activePath = null
  // Windows: the 48px renderer top bar doubles as the title bar while the
  // system keeps drawing native minimize/maximize/close through the Window
  // Controls Overlay (Snap Layouts included). macOS keeps its traffic lights.
  const launchTheme = appearanceService.effectiveTheme()
  /** @type {import('electron').BrowserWindowConstructorOptions} */
  const titleBarOptions = process.platform === 'win32'
    ? { titleBarStyle: 'hidden', titleBarOverlay: titleBarOverlay(launchTheme) }
    : { titleBarStyle: 'hiddenInset' }
  const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon-256.png'
  // Launch bounds come from userData/window-state.json when they still fit a
  // display; otherwise the window falls back to a work-area-relative default
  // size, centered (issue #19: the old fixed 1500×940 overflowed 1366×768
  // laptops and user resizes were forgotten on every launch).
  const launchBounds = resolveLaunchBounds(windowState.value, {
    primaryWorkArea: screen.getPrimaryDisplay().workArea,
    workAreas: screen.getAllDisplays().map((display) => display.workArea),
    minWidth: 1024,
    minHeight: 680,
  })
  mainWindow = new BrowserWindow({ ...launchBounds, minWidth: 1024, minHeight: 680, backgroundColor: windowThemeColors(launchTheme).background, icon: path.join(__dirname, '..', 'public', iconFile), ...titleBarOptions, webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } })
  applyWindowAppearance(mainWindow, launchTheme)
  const quitAfterLastWindow = guardWorkspaceExit({
    window: mainWindow, app, dialog, ipcMain, workspace,
    english: () => languageService.snapshot().effectiveLanguage === 'en-US',
  })
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') void quitAfterLastWindow() })
  trackWindowBounds(mainWindow, windowState)
  startupProbe('window-created')
  // ready-to-show 是 BrowserWindow 的事件（不是 webContents 的）；did-finish-load 更稳定，
  // 两者都记，脚本优先用 ready-to-show，缺失时退到 did-finish-load。
  if (process.env.GITGLASS_STARTUP_PROBE) {
    const markRendered = (mark) => () => startupProbe(mark, { memory: app.getAppMetrics().map((metric) => ({ type: metric.type, workingSetKb: metric.memory.workingSetSize })) })
    mainWindow.once('ready-to-show', markRendered('ready-to-show'))
    mainWindow.webContents.once('did-finish-load', async () => {
      markRendered('did-finish-load')()
      // 外壳冒烟测试（tests/ui/electron-shell.test.cjs）需要只能在真实打包产物上验证的
      // 事实：exe 名（不是 electron.exe）、打包版本、无原生菜单、自绘标题栏，以及渲染层
      // 自己确认的 Window Controls Overlay 可见性。任何失败都写进探针文件——静默吞掉
      // 会让冒烟测试只留下一个 60s 超时（第一次实现就踩过：getTitleBarStyle 不存在）。
      try {
        const overlayVisible = await mainWindow.webContents.executeJavaScript('navigator.windowControlsOverlay ? navigator.windowControlsOverlay.visible : null')
        startupProbe('shell-facts', {
          shell: {
            version: app.getVersion(),
            isPackaged: app.isPackaged,
            exeName: path.basename(app.getPath('exe')),
            hasApplicationMenu: Menu.getApplicationMenu() !== null,
            titleBarStyle: titleBarOptions.titleBarStyle,
            overlayVisible,
          },
        })
      } catch (error) {
        startupProbe('shell-facts-error', { error: String((error && error.message) || error) })
      }
    })
  }
  mainWindow.on('closed', () => stopWatching())
  const devUrl = process.env.VITE_DEV_SERVER_URL
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault())
  // The update service starts after the page has begun loading (loadFile resolves at
  // did-finish-load, rejects on did-fail-load): either way nothing may leave update:*
  // requests queued forever.
  const pageLoaded = devUrl ? mainWindow.loadURL(devUrl) : mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'))
  pageLoaded.then(startUpdateService, startUpdateService)
  // 兜底：万一页面既不成功也不失败地卡住，10 秒后照样把更新服务拉起来，
  // 否则 update:* 请求会一直停在「正在准备更新服务」。
  setTimeout(startUpdateService, 10_000).unref()
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) mainWindow.show() })
})
app.on('will-quit', () => { quitting = true; updates?.dispose(); appearanceService?.dispose(); stopWatching() })

module.exports = {
  get commandService() { return context?.active.commandService },
  get repository() { return context?.active.repository },
  isPath,
}
