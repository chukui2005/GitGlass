const { contextBridge, ipcRenderer } = require('electron')

// A barrier for the main process on normal close. User input has already
// dispatched workspace:view in a layout effect. No draft travels in this reply.
ipcRenderer.on('workspace:drain', (_event, id) => ipcRenderer.send('workspace:drained', id))

// Each mounted workbench keeps its own generation. Do not read a mutable
// "current path" when dispatching an async continuation from an older tab.
function repositoryBridge(generation) {
  if (!Number.isSafeInteger(generation) || generation < 0) throw new TypeError('Invalid repository generation')
  const invoke = (channel, ...args) => ipcRenderer.invoke(channel, generation, ...args)
  return {
    installUpdate: (session) => invoke('update:install', session),
    getUpdateResume: () => invoke('update:resume'),
    consumeUpdateResume: (receipt) => invoke('update:resume-consumed', receipt),
    clearUpdateRecovery: () => invoke('update:clear-recovery'),
    rememberWorkspaceView: (view) => invoke('workspace:view', view),
    setWorkspaceRestore: (enabled) => invoke('workspace:restore', enabled),
    closeRepository: (root) => invoke('workspace:close', root),
    chooseRepository: () => invoke('repo:choose'),
    openRepository: (repositoryPath) => invoke('repo:open', repositoryPath),
    getCheckpoint: () => invoke('checkpoint:status'),
    startCheckpoint: title => invoke('checkpoint:start', title),
    endCheckpoint: id => invoke('checkpoint:end', id),
    inspectCheckpoint: id => invoke('checkpoint:inspect', id),
    releaseCheckpointReview: review => invoke('checkpoint:release', review),
    checkpointDetail: (review, file) => invoke('checkpoint:detail', review, file),
    prepareCheckpoint: (review, paths) => invoke('checkpoint:prepare', review, paths),
    cancelCheckpoint: id => invoke('checkpoint:cancel', id),
    stageCheckpoint: id => invoke('checkpoint:execute', id),
    predictionBranches: () => invoke('diagnostics:branches'),
    predictMerge: (input) => invoke('diagnostics:merge', input),
    inspectLfs: () => invoke('diagnostics:lfs'),
    inspectSubmodules: () => invoke('diagnostics:submodules'),
    bisectionStatus: () => invoke('bisection:status'),
    prepareBisection: (input) => invoke('bisection:prepare', input),
    executeBisection: (request) => invoke('bisection:execute', request),
    listWorktrees: () => invoke('worktree:list'),
    openWorktree: (root) => invoke('worktree:open', root),
    chooseWorktreeParent: () => invoke('worktree:choose-parent'),
    prepareWorktree: (input) => invoke('worktree:prepare', input),
    executeWorktree: (request) => invoke('worktree:execute', request),
    // 克隆只表达「地址、父目录、文件夹名」：协议、最终目录与 argv 都由主进程决定，
    // 先拿计划（尚未运行）再回传同一个 operationId 执行。
    chooseCloneTarget: () => invoke('repo:clone:choose-target'),
    prepareClone: (request) => invoke('repo:clone:prepare', request),
    executeClone: (request) => invoke('repo:clone:execute', request),
    getState: () => invoke('repo:state'),
    getStagedOverview: () => invoke('repo:staged-overview'),
    getDiff: (file) => invoke('repo:diff', file),
    operate: (action, payload) => invoke('git:operate', action, payload),
    // 只表达「哪个方向、哪个块」：文件路径、快照与块标识来自 getDiff 的返回，
    // 补丁与命令由主进程构造，渲染层无法指定。
    applyDiffHunk: (direction, locator) => invoke('hunk:apply', direction, locator),
    // 按行暂存只表达「文件、快照、块、块内行号」：补丁由主进程从当前真实 Diff 重建。
    applyDiffHunkLines: (locator) => invoke('hunk:apply-lines', locator),
    // 按行取消暂存：载荷形状相同，方向由这条通道本身决定（渲染层不能声明方向）。
    unstageDiffHunkLines: (locator) => invoke('hunk:unstage-lines', locator),
    getLedger: () => invoke('repo:ledger'),
    getBranches: () => invoke('repo:branches'),
    getCommits: () => invoke('repo:commits'),
    queryHistory: (filters) => invoke('history:query', filters),
    searchHistoryCode: (request) => invoke('history:code-search', request),
    getImageComparison: (request) => invoke('history:images', request),
    previewHistoryRestore: (sha, filePath) => invoke('history:restore:preview', sha, filePath),
    cancelHistoryRestore: (id) => invoke('history:restore:cancel', id),
    executeHistoryRestore: (id, selection) => invoke('history:restore:execute', id, selection),
    // References carry the full ref name and full commit id; the renderer only
    // sends the commit id back when it needs a commit outside the current list.
    getRefs: () => invoke('history:refs'),
    getCommit: (sha) => invoke('history:commit', sha),
    getCommitDetail: (sha) => invoke('history:detail', sha),
    getCommitDiff: (sha) => invoke('history:diff', sha),
    compareBranches: (base, target) => invoke('history:branches', base, target),
    getBranchDiff: (id, index) => invoke('history:branch-diff', id, index),
    compareCommits: (baseSha, targetSha) => invoke('history:compare', baseSha, targetSha),
    getFileHistory: (filePath) => invoke('history:file', filePath),
    getFileHistoryDiff: (sha, filePath) => invoke('history:file-diff', sha, filePath),
    // Blame is read-only and bound to one commit + path. The renderer only
    // receives parsed rows; the full file and raw porcelain stay in the main
    // process and are not retained in the command ledger.
    getCommitBlame: (sha, filePath) => invoke('history:blame', sha, filePath),
    prepareBranch: (branch, create) => invoke('branch:prepare', branch, create),
    executeBranch: (branch, create, operationId) => invoke('branch:execute', branch, create, operationId),
    getGitHubStatus: () => invoke('github:status'),
    connectGitHub: input => invoke('github:connect', input),
    disconnectGitHub: () => invoke('github:disconnect'),
    readGitHub: (session, input) => invoke('github:read', session, input),
    openGitHub: (session, input) => invoke('github:open', session, input),
    prepareGitHub: (session, input) => invoke('github:prepare', session, input),
    cancelGitHub: id => invoke('github:cancel', id),
    executeGitHub: (session, id) => invoke('github:execute', session, id),
    getRemoteOverview: () => invoke('remote:overview'),
    getRemoteBranches: () => invoke('remote:branches'),
    // 远程配置 / 检出远程跟踪分支 / 上游 / 首次推送：都只传业务参数（kind、名称、
    // 引用），argv 由主进程按预览过的计划构造，执行时回传同一个 operationId。
    prepareRemoteConfig: (kind, request) => invoke('remote:config:prepare', kind, request),
    executeRemoteConfig: (kind, request, operationId) => invoke('remote:config:execute', kind, request, operationId),
    prepareRemoteBranch: (kind, remoteBranch, localName) => invoke('remote:branch:prepare', kind, remoteBranch, localName),
    executeRemoteBranch: (kind, remoteBranch, localName, operationId) => invoke('remote:branch:execute', kind, remoteBranch, localName, operationId),
    prepareFirstPush: (request) => invoke('remote:first-push:prepare', request),
    executeFirstPush: (request, operationId) => invoke('remote:first-push:execute', request, operationId),
    prepareRemote: (kind) => invoke('remote:prepare', kind),
    executeRemote: (kind, operationId) => invoke('remote:execute', kind, operationId),
    prepareDiscard: (filePath) => invoke('safety:discard:prepare', filePath),
    executeDiscard: (filePath, operationId) => invoke('safety:discard:execute', filePath, operationId),
    prepareDeleteMergedBranch: (branch) => invoke('safety:branch-delete:prepare', branch),
    executeDeleteMergedBranch: (branch, operationId) => invoke('safety:branch-delete:execute', branch, operationId),
    getReflog: () => invoke('recovery:reflog'),
    prepareRescueBranch: (hash, branch) => invoke('recovery:rescue:prepare', hash, branch),
    executeRescueBranch: (hash, branch, operationId) => invoke('recovery:rescue:execute', hash, branch, operationId),
    // Stash（v0.6.11 PR 1）：只收发「说明 / 选项 / 条目 ID」与已预览的 operationId，
    // 命令、工作目录与 Git 选项都由主进程构造。
    listStashes: () => invoke('stash:list'),
    prepareStashSave: (request) => invoke('stash:save:prepare', request),
    executeStashSave: (request, operationId) => invoke('stash:save:execute', request, operationId),
    prepareStashApply: (request) => invoke('stash:apply:prepare', request),
    executeStashApply: (request, operationId) => invoke('stash:apply:execute', request, operationId),
    // 合并与冲突（v0.6.11 PR 2）：只传完整引用、仓库相对路径与已预览的 operationId。
    // repo:conflicts 只读：未合并索引与 MERGE_HEAD 是两个独立事实。
    getConflicts: () => invoke('repo:conflicts'),
    readConflict: request => invoke('conflict:read', request),
    prepareConflict: request => invoke('conflict:prepare', request),
    cancelConflict: id => invoke('conflict:cancel', id),
    writeConflict: id => invoke('conflict:execute', id),
    prepareRecovery: input => invoke('recovery:prepare', input),
    cancelRecovery: id => invoke('recovery:cancel', id),
    executeRecovery: id => invoke('recovery:execute', id),
    prepareMerge: (request) => invoke('merge:prepare', request),
    executeMerge: (request, operationId) => invoke('merge:execute', request, operationId),
    continueMerge: () => invoke('merge:continue'),
    prepareMergeAbort: () => invoke('merge:abort:prepare'),
    executeMergeAbort: (operationId) => invoke('merge:abort:execute', operationId),
    prepareMergetool: (request) => invoke('merge:mergetool:prepare', request),
    executeMergetool: (request, operationId) => invoke('merge:mergetool:execute', request, operationId),
    // 遴选单个提交（cherry-pick）：只传完整提交 ID 与已预览的 operationId。
    // 合并提交、批量遴选与提交信息修改不在首版范围，由主进程校验后拒绝。
    prepareCherryPick: (request) => invoke('cherry-pick:prepare', request),
    executeCherryPick: (request, operationId) => invoke('cherry-pick:execute', request, operationId),
    // 撤销单个提交（revert）：只传完整提交 ID 与已预览的 operationId。
    // 合并提交、批量撤销与提交信息修改不在首版范围，由主进程校验后拒绝。
    prepareRevert: (request) => invoke('revert:prepare', request),
    executeRevert: (request, operationId) => invoke('revert:execute', request, operationId),
    // 交互式变基（首版）：只传「保留哪个基点」与 `{ commit, action }` 顺序（pick / fixup）。
    // 范围、todo、序列编辑器与 argv 全部由主进程生成，执行时回传同一个 operationId。
    prepareRebase: (request) => invoke('rebase:prepare', request),
    executeRebase: (request, operationId) => invoke('rebase:execute', request, operationId),
    openInEditor: (request) => invoke('editor:open', request),
  }
}

contextBridge.exposeInMainWorld('gitglass', {
  forRepository: (generation) => repositoryBridge(generation),
  getWorkspace: () => ipcRenderer.invoke('workspace:get'),
  onWorkspaceError: (callback) => {
    const listener = (_event, error) => callback(error)
    ipcRenderer.on('workspace:error', listener)
    return () => ipcRenderer.removeListener('workspace:error', listener)
  },
  getUpdateState: () => ipcRenderer.invoke('update:state'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  setAutomaticUpdates: (value) => ipcRenderer.invoke('update:automatic', value),
  onUpdateState: (callback) => {
    const listener = (_event, state) => callback(state)
    ipcRenderer.on('update:changed', listener)
    return () => ipcRenderer.removeListener('update:changed', listener)
  },
  // The main process watches the repository's .git directory. The renderer only
  // ever receives { reason } (a short Git-side label), never a path or handle.
  onRepositoryChanged: (callback) => {
    const listener = (_event, payload) => {
      if (typeof callback !== 'function') return
      callback({ reason: typeof payload?.reason === 'string' ? payload.reason : '' })
    }
    ipcRenderer.on('repo:changed', listener)
    return () => ipcRenderer.removeListener('repo:changed', listener)
  },
  // fs.watch can fail silently (network drives, restricted filesystems); the
  // renderer only ever receives { active }, never a path or handle.
  getWatcherState: () => ipcRenderer.invoke('watcher:state'),
  onWatcherChanged: (callback) => {
    const listener = (_event, payload) => {
      if (typeof callback !== 'function') return
      callback({ active: payload?.active === true })
    }
    ipcRenderer.on('watcher:changed', listener)
    return () => ipcRenderer.removeListener('watcher:changed', listener)
  },
  getRecentRepositories: () => ipcRenderer.invoke('repo:recent'),
  forgetRecentRepository: (repositoryPath) => ipcRenderer.invoke('repo:recent:forget', repositoryPath),
  // 外观偏好（v0.6.12）：只收发完整的外观组与安全字符串快照。路径、nativeTheme
  // 和窗口对象都留在主进程；写入失败由主进程返回 ok:false 及原因。
  getAppearance: () => ipcRenderer.invoke('appearance:get'),
  setAppearance: (appearance) => ipcRenderer.invoke('appearance:set', appearance),
  onAppearanceChanged: (callback) => {
    const listener = (_event, snapshot) => {
      if (typeof callback !== 'function' || !snapshot) return
      callback(snapshot)
    }
    ipcRenderer.on('appearance:changed', listener)
    return () => ipcRenderer.removeListener('appearance:changed', listener)
  },
  // 编辑器偏好（v0.6.12）：编辑器组独立于外观组与语言组。打开动作只传区域、
  // 仓库相对路径、可选的 Diff 行号与 getDiff 下发的快照；程序、argv 和工作目录
  // 都由主进程决定。
  getEditor: () => ipcRenderer.invoke('editor:get'),
  setEditor: (editor) => ipcRenderer.invoke('editor:set', editor),
  chooseEditorProgram: () => ipcRenderer.invoke('editor:choose'),
  // 界面语言（v0.6.12）：独立的读写通道，只传 `{ locale }` 与安全字符串快照。
  getLanguage: () => ipcRenderer.invoke('language:get'),
  setLanguage: (language) => ipcRenderer.invoke('language:set', language),
  onLanguageChanged: (callback) => {
    const listener = (_event, snapshot) => {
      if (typeof callback !== 'function' || !snapshot) return
      callback(snapshot)
    }
    ipcRenderer.on('language:changed', listener)
    return () => ipcRenderer.removeListener('language:changed', listener)
  },
  // Diff 阅读偏好（设置 → 外观）：只传完整的一组 `{ fontSize, wrap, tabSize }`。
  // 这组偏好只影响渲染层排版，没有推送通道：设置对话框是唯一写入方，
  // invoke 的返回值就是提交后的快照。
  getDiffReading: () => ipcRenderer.invoke('diff-reading:get'),
  setDiffReading: (diffReading) => ipcRenderer.invoke('diff-reading:set', diffReading),
})
