// Real Electron preload for the interactive-rebase window probe.
//
// It reuses the production GitCommandService / RepositoryService / MergeService /
// InteractiveRebaseService, so the renderer exercises the same service code the
// main process registers behind `rebase:prepare` / `rebase:execute`. The only
// difference from the product preload is the transport: these are direct calls
// instead of IPC. The repository is fixed by `GITGLASS_REBASE_REPOSITORY` so a
// restarted window reopens the same worktree.
const { contextBridge } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')
const { MergeService } = require('../../electron/merge-service.cjs')
const { InteractiveRebaseService } = require('../../electron/interactive-rebase-service.cjs')

const repository = process.env.GITGLASS_REBASE_REPOSITORY || ''
const commands = new GitCommandService({
  // In a renderer preload the timer globals are window-bound; passing them as
  // unbound method values would throw "Illegal invocation".
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (timer) => clearTimeout(timer),
})
const service = new RepositoryService(commands, () => repository)
const mergeService = new MergeService(service)
const rebaseService = new InteractiveRebaseService(service, mergeService)
const changedListeners = new Set()

function notifyChanged(reason = 'refs') {
  for (const listener of changedListeners) {
    try {
      listener({ reason })
    } catch {}
  }
}

const idleUpdate = {
  supported: false,
  currentVersion: '0.0.0-probe',
  channel: 'beta',
  automatic: false,
  phase: 'idle',
  latestVersion: null,
  error: '',
  notes: '',
}

contextBridge.exposeInMainWorld('gitglass', {
  getUpdateState: async () => idleUpdate,
  checkForUpdates: async () => idleUpdate,
  downloadUpdate: async () => idleUpdate,
  setAutomaticUpdates: async () => idleUpdate,
  installUpdate: async () => ({ ok: false }),
  getUpdateResume: async () => null,
  consumeUpdateResume: async () => {},
  onUpdateState: () => () => {},
  getLanguage: async () => ({ ok: true, language: { locale: 'zh-CN' }, effectiveLanguage: 'zh-CN', systemLanguage: 'zh-CN' }),
  setLanguage: async () => ({ ok: true, language: { locale: 'zh-CN' }, effectiveLanguage: 'zh-CN', systemLanguage: 'zh-CN' }),
  onLanguageChanged: () => () => {},
  getAppearance: async () => ({ ok: true, appearance: { theme: 'light', accent: 'blue' }, effectiveTheme: 'light', systemTheme: 'light' }),
  setAppearance: async () => ({ ok: true, appearance: { theme: 'light', accent: 'blue' }, effectiveTheme: 'light', systemTheme: 'light' }),
  onAppearanceChanged: () => () => {},
  getEditor: async () => ({ ok: true, editor: { kind: 'system', path: '' }, availability: null }),
  setEditor: async () => ({ ok: true, editor: { kind: 'system', path: '' }, availability: null }),
  chooseEditorProgram: async () => ({ canceled: true }),
  openInEditor: async () => ({ ok: false, reason: '探针不打开编辑器。' }),
  // 探针没有真实 watcher，但也不能让「自动刷新不可用」的横幅盖住操作结果通知：
  // 那属于探针环境差异，不是产品行为。
  getWatcherState: async () => ({ active: true }),
  onWatcherChanged: () => () => {},
  onRepositoryChanged: (callback) => {
    if (typeof callback !== 'function') return () => {}
    changedListeners.add(callback)
    return () => changedListeners.delete(callback)
  },
  getRecentRepositories: async () => [],
  forgetRecentRepository: async () => [],
  chooseRepository: async () => ({ canceled: true }),
  openRepository: async () => ({ ok: false, message: '探针仓库固定。' }),
  chooseCloneTarget: async () => ({ canceled: true }),
  prepareClone: async () => ({ ok: false, blocked: true, reason: '探针不支持克隆。', plan: null, target: null }),
  executeClone: async () => ({ ok: false, blocked: true, reason: '探针不支持克隆。', plan: null, target: null, execution: null }),
  getState: async () => service.state(),
  getStagedOverview: async () => ({ ok: true, files: [], totals: { files: 0, insertions: 0, deletions: 0, binary: 0, unavailable: 0 }, reason: '' }),
  getDiff: async (file) => service.diff(file),
  operate: async (action, payload = {}) => {
    let execution
    if (action === 'stage') execution = await service.stage(payload.path)
    else if (action === 'unstage') execution = await service.unstage(payload.path)
    else if (action === 'stageAll') execution = await service.stageAll()
    else if (action === 'stageSelected') execution = await service.stageSelected(payload.paths)
    else if (action === 'unstageAll') execution = await service.unstageAll()
    else if (action === 'commit') execution = await service.commit(payload.message)
    else execution = service.invalid('Unknown operation', 'Invalid Git operation or input.')
    notifyChanged('index')
    return { execution, state: await service.state() }
  },
  applyDiffHunk: async () => ({ ok: false, reason: '探针不支持按块操作。', execution: null, state: null }),
  applyDiffHunkLines: async () => ({ ok: false, reason: '探针不支持按行操作。', execution: null, state: null }),
  unstageDiffHunkLines: async () => ({ ok: false, reason: '探针不支持按行操作。', execution: null, state: null }),
  getLedger: async () => commands.history(),
  getBranches: async () => service.branches(),
  getCommits: async () => service.commits(),
  queryHistory: async (filters) => service.queryHistory(filters),
  getRefs: async () => service.refs(),
  getCommit: async (sha) => service.commitBySha(sha),
  getCommitDetail: async (sha) => service.commitDetail(sha),
  getCommitDiff: async (sha) => service.commitDiff(sha),
  compareCommits: async (base, target) => service.compareCommits(base, target),
  getFileHistory: async (filePath) => service.fileHistory(filePath),
  getFileHistoryDiff: async (sha, filePath) => service.fileCommitDiff(sha, filePath),
  getCommitBlame: async (sha, filePath) => service.fileBlame(sha, filePath),
  prepareBranch: async (branch, create) => service.prepareSwitch(branch, Boolean(create)),
  executeBranch: async (branch, create, operationId) => service.executeSwitch(branch, Boolean(create), operationId),
  getRemoteOverview: async () => service.remoteOverview(),
  getRemoteBranches: async () => service.remoteBranches(),
  prepareRemoteConfig: async () => ({ ok: false, blocked: true, reason: '探针不支持远程配置。', plan: null }),
  executeRemoteConfig: async () => ({ ok: false, blocked: true, reason: '探针不支持远程配置。', execution: null }),
  prepareRemoteBranch: async () => ({ ok: false, blocked: true, reason: '探针不支持远程分支。', plan: null }),
  executeRemoteBranch: async () => ({ ok: false, blocked: true, reason: '探针不支持远程分支。', execution: null }),
  prepareFirstPush: async () => ({ ok: false, blocked: true, reason: '探针不支持推送。', plan: null }),
  executeFirstPush: async () => ({ ok: false, blocked: true, reason: '探针不支持推送。', execution: null }),
  prepareRemote: async () => ({ ok: false, blocked: true, reason: '探针不支持远程操作。', plan: null }),
  executeRemote: async () => ({ ok: false, blocked: true, reason: '探针不支持远程操作。', execution: null }),
  prepareDiscard: async () => ({ ok: false, blocked: true, reason: '探针不支持丢弃。', plan: null }),
  executeDiscard: async () => ({ ok: false, blocked: true, reason: '探针不支持丢弃。', execution: null }),
  prepareDeleteMergedBranch: async () => ({ ok: false, blocked: true, reason: '探针不支持删除分支。', plan: null }),
  executeDeleteMergedBranch: async () => ({ ok: false, blocked: true, reason: '探针不支持删除分支。', execution: null }),
  getReflog: async () => service.reflog(),
  prepareRescueBranch: async () => ({ ok: false, blocked: true, reason: '探针不支持救援分支。', plan: null }),
  executeRescueBranch: async () => ({ ok: false, blocked: true, reason: '探针不支持救援分支。', execution: null }),
  listStashes: async () => ({ ok: true, entries: [], truncated: false, reason: '', record: null }),
  prepareStashSave: async () => ({ ok: false, blocked: true, reason: '探针不支持 Stash。', plan: null, changes: { tracked: [], untracked: [], included: [] } }),
  executeStashSave: async () => ({ ok: false, blocked: true, reason: '探针不支持 Stash。', execution: null, entries: [] }),
  prepareStashApply: async () => ({ ok: false, blocked: true, reason: '探针不支持 Stash。', plan: null, entries: [] }),
  executeStashApply: async () => ({ ok: false, blocked: true, reason: '探针不支持 Stash。', execution: null, entries: [], conflicted: false, conflictedPaths: [] }),
  getConflicts: async () => mergeService.conflicts(),
  prepareRecovery: async input => mergeService.recovery.prepare(input),
  cancelRecovery: async id => mergeService.recovery.cancel(id),
  executeRecovery: async id => mergeService.recovery.execute(id),
  prepareMerge: async () => ({ ok: false, blocked: true, reason: '探针不支持合并。', plan: null, preview: null }),
  executeMerge: async () => ({ ok: false, blocked: true, reason: '探针不支持合并。', outcome: 'failed', execution: null, state: null, conflicts: null }),
  continueMerge: async () => ({ ok: false, blocked: true, reason: '探针不支持继续合并。', execution: null, state: null, conflicts: null }),
  prepareMergeAbort: async () => ({ ok: false, blocked: true, reason: '探针不支持中止合并。', plan: null, preview: null }),
  executeMergeAbort: async () => ({ ok: false, blocked: true, reason: '探针不支持中止合并。', execution: null, state: null, conflicts: null }),
  prepareMergetool: async () => ({ ok: false, blocked: true, reason: '探针不支持合并工具。', plan: null, path: '' }),
  executeMergetool: async () => ({ ok: false, blocked: true, reason: '探针不支持合并工具。', execution: null, path: '', stillConflicted: false, state: null, conflicts: null }),
  prepareCherryPick: async () => ({ ok: false, blocked: true, reason: '探针不支持遴选。', plan: null, preview: null }),
  executeCherryPick: async () => ({ ok: false, blocked: true, reason: '探针不支持遴选。', outcome: 'failed', execution: null, state: null, conflicts: null, head: '', headShort: '' }),
  prepareRevert: async () => ({ ok: false, blocked: true, reason: '探针不支持撤销。', plan: null, preview: null }),
  executeRevert: async () => ({ ok: false, blocked: true, reason: '探针不支持撤销。', outcome: 'failed', execution: null, state: null, conflicts: null, head: '', headShort: '' }),
  // 交互式变基：与主进程注册的两个通道完全对应，走同一份服务实现。
  prepareRebase: async (request) => rebaseService.prepareRebase(request),
  executeRebase: async (request, operationId) => {
    const result = await rebaseService.executeRebase(request, operationId)
    notifyChanged('refs')
    return result
  },
  // 探针专用：真实应用靠 .git 目录的 fs.watch 事件触发自动刷新。探针在窗口外用
  // 真实 Git 命令（例如 git rebase --abort）改变仓库时，用它投递同一个事件，
  // 否则界面会停在旧状态——那是探针环境差异，不是产品行为。
  _probeNotifyRepositoryChanged: (reason) => {
    notifyChanged(typeof reason === 'string' && reason ? reason : 'refs')
  },
  // 探针专用：在下次执行变基时、Git 进程真正启动之前，用窗口外的真实 Git 提交一个
  // late.txt。必须挂在命令服务的 spawn 上——服务自己的写前校验在这之前就结束了，
  // 只有这样才落进「校验通过之后、Git 启动之前」那个真实窗口。
  _probeInsertLateCommit: (repo) => {
    const originalExecute = commands.execute.bind(commands)
    let inserted = false
    commands.execute = async (request) => {
      if (!inserted && Array.isArray(request?.argv) && request.argv[0] === 'rebase') {
        inserted = true
        fs.writeFileSync(path.join(repo, 'late.txt'), 'LATE\n', 'utf8')
        execFileSync('git', ['-C', repo, 'add', 'late.txt'], { windowsHide: true })
        execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'feat: late commit'], { windowsHide: true })
      }
      return originalExecute(request)
    }
  },
})
