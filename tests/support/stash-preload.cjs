// Real Electron preload for the v0.6.11 Stash window probe.
//
// It reuses the production GitCommandService / RepositoryService / StashService
// so the renderer drives the same validation, argv construction and ledger the
// app uses. Only the transport is test-local: the repository path is fixed by
// GITGLASS_STASH_ROOT, and one extra method lets the harness report an external
// Git change the way the real watcher would.
const { contextBridge } = require('electron')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')
const { StashService } = require('../../electron/stash-service.cjs')
const { MergeService } = require('../../electron/merge-service.cjs')

const repository = process.env.GITGLASS_STASH_ROOT || ''
const commands = new GitCommandService({
  // In a renderer preload the timer globals are window-bound; passing them as
  // unbound method values would throw "Illegal invocation".
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (timer) => clearTimeout(timer),
})
const service = new RepositoryService(commands, () => repository)
const stash = new StashService(service, commands)
const merge = new MergeService(service)
const changedListeners = new Set()

function stateOrEmpty() {
  if (!repository) return { ok: false, path: '', branch: '', files: [], operation: null, records: [] }
  return service.state()
}

function notifyChanged(reason = 'refs') {
  for (const listener of changedListeners) {
    try {
      listener({ reason })
    } catch {}
  }
}

async function executeOperation(action, payload = {}) {
  let execution
  if (action === 'stage') execution = await service.stage(payload.path)
  else if (action === 'unstage') execution = await service.unstage(payload.path)
  else if (action === 'stageAll') execution = await service.stageAll()
  else if (action === 'stageSelected') execution = await service.stageSelected(payload.paths)
  else if (action === 'unstageAll') execution = await service.unstageAll()
  else if (action === 'commit') execution = await service.commit(payload.message)
  else execution = service.invalid('Unknown operation', 'Invalid Git operation or input.')
  return { execution, state: await stateOrEmpty() }
}

const idleUpdate = {
  supported: false,
  currentVersion: '0.6.11-probe',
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

  onRepositoryChanged: (callback) => {
    if (typeof callback !== 'function') return () => {}
    changedListeners.add(callback)
    return () => changedListeners.delete(callback)
  },
  getWatcherState: async () => ({ active: true }),
  onWatcherChanged: () => () => {},

  getState: async () => stateOrEmpty(),
  getStagedOverview: async () => (repository ? service.stagedOverview() : { ok: false, files: [], totals: null, reason: '没有打开的仓库。' }),
  getDiff: async (file) => service.diff(file),
  applyDiffHunk: async (direction, locator) => (direction === 'stage' ? service.stageHunk(locator) : service.unstageHunk(locator)),
  getLedger: async () => commands.history(),
  operate: executeOperation,

  getBranches: async () => (repository ? service.branches() : { branches: [] }),
  getCommits: async () => (repository ? service.commits() : { commits: [], reason: '没有打开的仓库。' }),
  queryHistory: async (filters) => (repository ? service.queryHistory(filters) : { ok: false, commits: [], reason: '没有打开的仓库。' }),
  getRefs: async () => (repository ? service.refs() : { ok: false, refs: [], head: null, reason: '没有打开的仓库。' }),
  getCommit: async (sha) => service.commitBySha(sha),
  getCommitDetail: async (sha) => service.commitDetail(sha),
  getCommitDiff: async (sha) => service.commitDiff(sha),
  compareCommits: async (base, target) => service.compareCommits(base, target),
  getFileHistory: async (filePath) => service.fileHistory(filePath),
  getFileHistoryDiff: async (sha, filePath) => service.fileCommitDiff(sha, filePath),

  prepareBranch: async (branch, create) => service.prepareSwitch(branch, Boolean(create)),
  executeBranch: async (branch, create, operationId) => service.executeSwitch(branch, Boolean(create), operationId),
  getRemoteOverview: async () => (repository ? service.remoteOverview() : { ok: false, remotes: [], details: [], remote: null, upstream: null, ahead: 0, behind: 0 }),
  getRemoteBranches: async () => (repository ? service.remoteBranches() : { branches: [] }),
  prepareRemote: async (kind) => service.prepareRemote(kind),
  executeRemote: async (kind, operationId) => service.executeRemote(kind, operationId),
  prepareRemoteConfig: async (kind, request) => service.prepareRemoteConfig(kind, request),
  executeRemoteConfig: async (kind, request, operationId) => service.executeRemoteConfig(kind, request, operationId),
  prepareRemoteBranch: async (kind, remoteBranch, localName) =>
    kind === 'set-upstream' ? service.prepareSetUpstream(remoteBranch) : service.prepareCheckoutRemote(remoteBranch, localName),
  executeRemoteBranch: async (kind, remoteBranch, localName, operationId) =>
    kind === 'set-upstream' ? service.executeSetUpstream(remoteBranch, operationId) : service.executeCheckoutRemote(remoteBranch, localName, operationId),
  prepareFirstPush: async (request) => service.prepareFirstPush(request),
  executeFirstPush: async (request, operationId) => service.executeFirstPush(request, operationId),

  prepareDiscard: async (filePath) => service.prepareDiscard(filePath),
  executeDiscard: async (filePath, operationId) => service.executeDiscard(filePath, operationId),
  prepareDeleteMergedBranch: async (branch) => service.prepareDeleteMergedBranch(branch),
  executeDeleteMergedBranch: async (branch, operationId) => service.executeDeleteMergedBranch(branch, operationId),
  getReflog: async () => service.reflog(),
  prepareRescueBranch: async (hash, branch) => service.prepareRescueBranch(hash, branch),
  executeRescueBranch: async (hash, branch, operationId) => service.executeRescueBranch(hash, branch, operationId),

  // Stash: the renderer only sends intent-level fields and the reviewed operation id.
  listStashes: async () => stash.list(),
  prepareStashSave: async (request) => stash.prepareSave(request),
  executeStashSave: async (request, operationId) => stash.executeSave(request, operationId),
  prepareStashApply: async (request) => stash.prepareApply(request),
  executeStashApply: async (request, operationId) => stash.executeApply(request, operationId),

  // 合并与冲突（0.6.11 PR 2）：这个探针只驱动 Stash 那条线，但工作台里已经同时存在
  // 合并入口与冲突视图。假桥必须与生产 preload 同形，否则冲突视图会渲染成
  // 「无法读取未合并项」这种看似产品缺陷的测试自造现象。
  getConflicts: async () => merge.conflicts(),
  prepareMerge: async (request) => merge.prepareMerge(request),
  executeMerge: async (request, operationId) => merge.executeMerge(request, operationId),
  continueMerge: async () => merge.continueMerge(),
  prepareMergeAbort: async () => merge.prepareAbort(),
  executeMergeAbort: async (operationId) => merge.executeAbort(operationId),
  prepareMergetool: async (request) => merge.prepareMergetool(request),
  executeMergetool: async (request, operationId) => merge.executeMergetool(request, operationId),

  chooseRepository: async () => ({ canceled: true }),
  openRepository: async () => ({ ok: false, message: '联调探针固定在临时仓库上。' }),
  getRecentRepositories: async () => [],
  forgetRecentRepository: async () => [],
  chooseCloneTarget: async () => ({ canceled: true }),
  prepareClone: async () => ({ ok: false, blocked: true, reason: '联调探针不执行克隆。', plan: null, target: null }),
  executeClone: async () => ({ ok: false, blocked: true, reason: '联调探针不执行克隆。', plan: null, target: null, execution: null }),

  // Test-only signal so the probe can report a file written by the harness the
  // way the production watcher would.
  __notifyRepositoryChanged: async (reason) => {
    notifyChanged(reason)
    return { ok: true }
  },
})
