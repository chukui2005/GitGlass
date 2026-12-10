const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('gitglass', {
  getUpdateState: () => ipcRenderer.invoke('update:state'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  setAutomaticUpdates: (value) => ipcRenderer.invoke('update:automatic', value),
  installUpdate: (session) => ipcRenderer.invoke('update:install', session),
  getUpdateResume: () => ipcRenderer.invoke('update:resume'),
  consumeUpdateResume: () => ipcRenderer.invoke('update:resume-consumed'),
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
  chooseRepository: () => ipcRenderer.invoke('repo:choose'),
  openRepository: (repositoryPath) => ipcRenderer.invoke('repo:open', repositoryPath),
  getRecentRepositories: () => ipcRenderer.invoke('repo:recent'),
  forgetRecentRepository: (repositoryPath) => ipcRenderer.invoke('repo:recent:forget', repositoryPath),
  // 克隆只表达「地址、父目录、文件夹名」：协议、最终目录与 argv 都由主进程决定，
  // 先拿计划（尚未运行）再回传同一个 operationId 执行。
  chooseCloneTarget: () => ipcRenderer.invoke('repo:clone:choose-target'),
  prepareClone: (request) => ipcRenderer.invoke('repo:clone:prepare', request),
  executeClone: (request) => ipcRenderer.invoke('repo:clone:execute', request),
  getState: () => ipcRenderer.invoke('repo:state'),
  getStagedOverview: () => ipcRenderer.invoke('repo:staged-overview'),
  getDiff: (file) => ipcRenderer.invoke('repo:diff', file),
  operate: (action, payload) => ipcRenderer.invoke('git:operate', action, payload),
  // 只表达「哪个方向、哪个块」：文件路径、快照与块标识来自 getDiff 的返回，
  // 补丁与命令由主进程构造，渲染层无法指定。
  applyDiffHunk: (direction, locator) => ipcRenderer.invoke('hunk:apply', direction, locator),
  // 按行暂存只表达「文件、快照、块、块内行号」：补丁由主进程从当前真实 Diff 重建。
  applyDiffHunkLines: (locator) => ipcRenderer.invoke('hunk:apply-lines', locator),
  // 按行取消暂存：载荷形状相同，方向由这条通道本身决定（渲染层不能声明方向）。
  unstageDiffHunkLines: (locator) => ipcRenderer.invoke('hunk:unstage-lines', locator),
  getLedger: () => ipcRenderer.invoke('repo:ledger'),
  getBranches: () => ipcRenderer.invoke('repo:branches'),
  getCommits: () => ipcRenderer.invoke('repo:commits'),
  queryHistory: (filters) => ipcRenderer.invoke('history:query', filters),
  // References carry the full ref name and full commit id; the renderer only
  // sends the commit id back when it needs a commit outside the current list.
  getRefs: () => ipcRenderer.invoke('history:refs'),
  getCommit: (sha) => ipcRenderer.invoke('history:commit', sha),
  getCommitDetail: (sha) => ipcRenderer.invoke('history:detail', sha),
  getCommitDiff: (sha) => ipcRenderer.invoke('history:diff', sha),
  compareCommits: (baseSha, targetSha) => ipcRenderer.invoke('history:compare', baseSha, targetSha),
  getFileHistory: (filePath) => ipcRenderer.invoke('history:file', filePath),
  getFileHistoryDiff: (sha, filePath) => ipcRenderer.invoke('history:file-diff', sha, filePath),
  // Blame is read-only and bound to one commit + path. The renderer only
  // receives parsed rows; the full file and raw porcelain stay in the main
  // process and are not retained in the command ledger.
  getCommitBlame: (sha, filePath) => ipcRenderer.invoke('history:blame', sha, filePath),
  prepareBranch: (branch, create) => ipcRenderer.invoke('branch:prepare', branch, create),
  executeBranch: (branch, create, operationId) => ipcRenderer.invoke('branch:execute', branch, create, operationId),
  getRemoteOverview: () => ipcRenderer.invoke('remote:overview'),
  getRemoteBranches: () => ipcRenderer.invoke('remote:branches'),
  // 远程配置 / 检出远程跟踪分支 / 上游 / 首次推送：都只传业务参数（kind、名称、
  // 引用），argv 由主进程按预览过的计划构造，执行时回传同一个 operationId。
  prepareRemoteConfig: (kind, request) => ipcRenderer.invoke('remote:config:prepare', kind, request),
  executeRemoteConfig: (kind, request, operationId) => ipcRenderer.invoke('remote:config:execute', kind, request, operationId),
  prepareRemoteBranch: (kind, remoteBranch, localName) => ipcRenderer.invoke('remote:branch:prepare', kind, remoteBranch, localName),
  executeRemoteBranch: (kind, remoteBranch, localName, operationId) => ipcRenderer.invoke('remote:branch:execute', kind, remoteBranch, localName, operationId),
  prepareFirstPush: (request) => ipcRenderer.invoke('remote:first-push:prepare', request),
  executeFirstPush: (request, operationId) => ipcRenderer.invoke('remote:first-push:execute', request, operationId),
  prepareRemote: (kind) => ipcRenderer.invoke('remote:prepare', kind),
  executeRemote: (kind, operationId) => ipcRenderer.invoke('remote:execute', kind, operationId),
  prepareDiscard: (filePath) => ipcRenderer.invoke('safety:discard:prepare', filePath),
  executeDiscard: (filePath, operationId) => ipcRenderer.invoke('safety:discard:execute', filePath, operationId),
  prepareDeleteMergedBranch: (branch) => ipcRenderer.invoke('safety:branch-delete:prepare', branch),
  executeDeleteMergedBranch: (branch, operationId) => ipcRenderer.invoke('safety:branch-delete:execute', branch, operationId),
  getReflog: () => ipcRenderer.invoke('recovery:reflog'),
  prepareRescueBranch: (hash, branch) => ipcRenderer.invoke('recovery:rescue:prepare', hash, branch),
  executeRescueBranch: (hash, branch, operationId) => ipcRenderer.invoke('recovery:rescue:execute', hash, branch, operationId),
  // Stash（v0.6.11 PR 1）：只收发「说明 / 选项 / 条目 ID」与已预览的 operationId，
  // 命令、工作目录与 Git 选项都由主进程构造。
  listStashes: () => ipcRenderer.invoke('stash:list'),
  prepareStashSave: (request) => ipcRenderer.invoke('stash:save:prepare', request),
  executeStashSave: (request, operationId) => ipcRenderer.invoke('stash:save:execute', request, operationId),
  prepareStashApply: (request) => ipcRenderer.invoke('stash:apply:prepare', request),
  executeStashApply: (request, operationId) => ipcRenderer.invoke('stash:apply:execute', request, operationId),
  // 合并与冲突（v0.6.11 PR 2）：只传完整引用、仓库相对路径与已预览的 operationId。
  // repo:conflicts 只读：未合并索引与 MERGE_HEAD 是两个独立事实。
  getConflicts: () => ipcRenderer.invoke('repo:conflicts'),
  prepareMerge: (request) => ipcRenderer.invoke('merge:prepare', request),
  executeMerge: (request, operationId) => ipcRenderer.invoke('merge:execute', request, operationId),
  continueMerge: () => ipcRenderer.invoke('merge:continue'),
  prepareMergeAbort: () => ipcRenderer.invoke('merge:abort:prepare'),
  executeMergeAbort: (operationId) => ipcRenderer.invoke('merge:abort:execute', operationId),
  prepareMergetool: (request) => ipcRenderer.invoke('merge:mergetool:prepare', request),
  executeMergetool: (request, operationId) => ipcRenderer.invoke('merge:mergetool:execute', request, operationId),
  // 遴选单个提交（cherry-pick）：只传完整提交 ID 与已预览的 operationId。
  // 合并提交、批量遴选与提交信息修改不在首版范围，由主进程校验后拒绝。
  prepareCherryPick: (request) => ipcRenderer.invoke('cherry-pick:prepare', request),
  executeCherryPick: (request, operationId) => ipcRenderer.invoke('cherry-pick:execute', request, operationId),
  // 撤销单个提交（revert）：只传完整提交 ID 与已预览的 operationId。
  // 合并提交、批量撤销与提交信息修改不在首版范围，由主进程校验后拒绝。
  prepareRevert: (request) => ipcRenderer.invoke('revert:prepare', request),
  executeRevert: (request, operationId) => ipcRenderer.invoke('revert:execute', request, operationId),
  // 交互式变基（首版）：只传「保留哪个基点」与 `{ commit, action }` 顺序（pick / fixup）。
  // 范围、todo、序列编辑器与 argv 全部由主进程生成，执行时回传同一个 operationId。
  prepareRebase: (request) => ipcRenderer.invoke('rebase:prepare', request),
  executeRebase: (request, operationId) => ipcRenderer.invoke('rebase:execute', request, operationId),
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
  openInEditor: (request) => ipcRenderer.invoke('editor:open', request),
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
