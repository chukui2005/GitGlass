// Real Electron preload for the v0.6.11 merge/conflict window probe.
//
// It deliberately reuses the production GitCommandService / RepositoryService /
// MergeService instead of reimplementing Git semantics: the renderer sees the
// same `window.gitglass` shape as the real preload, while this file only bridges
// the calls to the merged main-process services. The repository is fixed by
// `GITGLASS_MERGE_REPOSITORY` so a restarted window reopens the same worktree.
const { contextBridge } = require('electron')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')
const { MergeService } = require('../../electron/merge-service.cjs')
const { StashService } = require('../../electron/stash-service.cjs')

const repository = process.env.GITGLASS_MERGE_REPOSITORY || ''
const commands = new GitCommandService({
  // In a renderer preload the timer globals are window-bound; passing them as
  // unbound method values would throw "Illegal invocation".
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (timer) => clearTimeout(timer),
})
const service = new RepositoryService(commands, () => repository)
const mergeService = new MergeService(service)
const stashService = new StashService(service, commands)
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
  getRemoteOverview: async () =>
    repository ? service.remoteOverview() : { ok: false, remotes: [], details: [], remote: null, upstream: null, ahead: 0, behind: 0 },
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

  // 合并与冲突：与生产 preload 同名同参数，全部交给 MergeService。
  getConflicts: async () => mergeService.conflicts(),
  prepareMerge: async (request) => mergeService.prepareMerge(request),
  executeMerge: async (request, operationId) => mergeService.executeMerge(request, operationId),
  continueMerge: async () => mergeService.continueMerge(),
  prepareMergeAbort: async () => mergeService.prepareAbort(),
  executeMergeAbort: async (operationId) => mergeService.executeAbort(operationId),
  prepareMergetool: async (request) => mergeService.prepareMergetool(request),
  executeMergetool: async (request, operationId) => mergeService.executeMergetool(request, operationId),

  // Stash（0.6.11 PR 1）：这个探针只驱动合并那条线，但工作台里已经同时存在 Stash 区块。
  // 假桥必须与生产 preload 同形，否则区块会渲染成「无法读取 Stash 列表」这种
  // 看似产品缺陷的测试自造现象。这里如实转给同一条读取/预览/执行路径。
  listStashes: async () => stashService.list(),
  prepareStashSave: async (request) => stashService.prepareSave(request),
  executeStashSave: async (request, operationId) => stashService.executeSave(request, operationId),
  prepareStashApply: async (request) => stashService.prepareApply(request),
  executeStashApply: async (request, operationId) => stashService.executeApply(request, operationId),

  chooseRepository: async () => ({ canceled: true }),
  openRepository: async () => ({ ok: false, message: '探针固定在合并验收仓库上。' }),
  getRecentRepositories: async () => [],
  forgetRecentRepository: async () => [],
  chooseCloneTarget: async () => ({ canceled: true }),
  prepareClone: async () => ({ ok: false, blocked: true, reason: '探针不支持克隆。', plan: null, target: null }),
  executeClone: async () => ({ ok: false, blocked: true, reason: '探针不支持克隆。', plan: null, target: null, execution: null }),
  operate: executeOperation,

  // Test-only signal so the probe can tell the renderer about a file written by
  // the harness, exactly like the production watcher would.
  __notifyRepositoryChanged: async (reason) => {
    notifyChanged(reason)
    return { ok: true }
  },
})
