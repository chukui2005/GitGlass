import { vi } from 'vitest'

// 渲染层用的 `window.gitglass` 假桥。
//
// `electron/preload.cjs` 在真实窗口里用 `contextBridge` 暴露一组方法；这里用普通
// JS 对象复刻同一份**形状**（不是同一份实现），让 `<App />` 的首屏 effect 能跑完：
// 更新状态订阅、仓库状态、分支、提交、远程概览、账本、最近仓库。
//
// 默认值刻意选“空仓库 + 一切成功”：用例只想验证某个区块时就只覆盖那一支，
// 不用把整张 IPC 表抄一遍。返回值必须与 `electron/repository-service.cjs` /
// `electron/main.cjs` 保持一致，否则真渲染出来的是测试自己编的世界。
//
// 与 `tests/support/update-ui-preload.cjs` 的关系：那份是给 Electron 探针注入的
// preload 脚本，这份是给 jsdom 测试用的对象，两者各自独立。

// 未开始检查更新时的状态（`useAppUpdates` 的初始值之外的第一份真实数据）。
export const IDLE_UPDATE_STATE = Object.freeze({
  supported: false,
  currentVersion: '0.0.0-test',
  channel: 'beta',
  automatic: true,
  phase: 'idle',
  latestVersion: null,
  error: '',
  notes: '',
})

// 订阅类方法的返回值为“取消订阅”函数。
const unsubscribe = () => () => {}

/**
 * 生成一份 `window.gitglass` 假桥。
 * @param {Record<string, unknown>} [overrides] 需要覆盖的方法或返回值。
 * @returns {Record<string, import('vitest').Mock>} 假桥（值都是 `vi.fn`，可断言调用）。
 */
export function createGitglassStub(overrides = {}) {
  const idleUpdateState = async () => ({ ...IDLE_UPDATE_STATE })
  const unsupported = async () => ({ plan: null, reason: '假桥未配置此项计划。' })
  const stub = {
    // 更新服务（src/app-updates.jsx）
    getUpdateState: vi.fn(idleUpdateState),
    onUpdateState: vi.fn(unsubscribe),
    getUpdateResume: vi.fn(async () => null),
    consumeUpdateResume: vi.fn(async () => undefined),
    checkForUpdates: vi.fn(idleUpdateState),
    downloadUpdate: vi.fn(idleUpdateState),
    setAutomaticUpdates: vi.fn(idleUpdateState),
    installUpdate: vi.fn(async () => ({ ok: true })),

    // 界面语言（v0.6.12）：默认简体中文，写回时按同一份最小 schema 回显。
    getLanguage: vi.fn(async () => ({
      ok: true,
      language: { locale: 'zh-CN' },
      effectiveLanguage: 'zh-CN',
      systemLanguage: 'zh-CN',
    })),
    onLanguageChanged: vi.fn(unsubscribe),
    setLanguage: vi.fn(async (language) => {
      const locale = language?.locale === 'en-US' || language?.locale === 'system' ? language.locale : 'zh-CN'
      return {
        ok: true,
        language: { locale },
        effectiveLanguage: locale === 'system' ? 'zh-CN' : locale,
        systemLanguage: 'zh-CN',
      }
    }),

    // 外观偏好（v0.6.12）：默认浅色/蓝色，写回时按同一份最小 schema 回显。
    getAppearance: vi.fn(async () => ({
      ok: true,
      appearance: { theme: 'light', accent: 'blue' },
      effectiveTheme: 'light',
      systemTheme: 'light',
    })),
    onAppearanceChanged: vi.fn(unsubscribe),
    setAppearance: vi.fn(async (appearance) => ({
      ok: true,
      appearance: { theme: appearance?.theme === 'dark' ? 'dark' : appearance?.theme === 'system' ? 'system' : 'light', accent: appearance?.accent || 'blue' },
      effectiveTheme: appearance?.theme === 'dark' ? 'dark' : 'light',
      systemTheme: 'light',
    })),

    // Diff 阅读偏好（设置 → 外观）：默认 12px / 不换行 / 8 列 Tab，写回时按同一份
    // 最小 schema 回显。没有推送通道：设置对话框是唯一写入方。
    getDiffReading: vi.fn(async () => ({
      ok: true,
      diffReading: { fontSize: 12, wrap: false, tabSize: 8 },
    })),
    setDiffReading: vi.fn(async (diffReading) => ({
      ok: true,
      diffReading: {
        fontSize: [11, 12, 13, 14, 16].includes(diffReading?.fontSize) ? diffReading.fontSize : 12,
        wrap: diffReading?.wrap === true,
        tabSize: [2, 4, 8].includes(diffReading?.tabSize) ? diffReading.tabSize : 8,
      },
    })),

    // 编辑器偏好（v0.6.12）：默认系统程序，检测结果与真服务同形。
    getEditor: vi.fn(async () => ({
      ok: true,
      editor: { kind: 'system', path: '' },
      availability: {
        system: { available: true, path: 'shell.openPath', reason: '', lineJump: false, label: '系统默认程序' },
        vscode: { available: true, path: 'C:/VSCode/Code.exe', reason: '', lineJump: true, label: 'VS Code' },
        idea: { available: true, path: 'C:/IDEA/bin/idea64.exe', reason: '', lineJump: true, label: 'IntelliJ IDEA' },
        custom: { available: false, path: '', reason: '尚未选择程序。', lineJump: false, label: '手选程序' },
      },
    })),
    setEditor: vi.fn(async (editor) => ({
      ok: true,
      editor: { kind: editor?.kind || 'system', path: editor?.kind === 'custom' ? editor?.path || '' : '' },
      availability: null,
    })),
    chooseEditorProgram: vi.fn(async () => ({ canceled: true })),
    openInEditor: vi.fn(async (request) => ({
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
    })),

    // 仓库状态与账本
    getState: vi.fn(async () => ({ ok: false, path: '', branch: '', files: [] })),
    getLedger: vi.fn(async () => []),
    onRepositoryChanged: vi.fn(unsubscribe),
    // watcher 可用性（fs.watch 在网络盘等场景会静默失败；默认乐观可用）
    getWatcherState: vi.fn(async () => ({ active: true })),
    onWatcherChanged: vi.fn(unsubscribe),

    // 工作区
    getBranches: vi.fn(async () => ({ branches: [] })),
    getDiff: vi.fn(async () => ({ ok: true, stdout: '' })),
    getStagedOverview: vi.fn(async () => ({
      ok: true,
      files: [],
      totals: { files: 0, insertions: 0, deletions: 0, binary: 0, unavailable: 0 },
      reason: '',
    })),
    applyDiffHunk: vi.fn(async () => ({ ok: true, execution: { ok: true }, state: { files: [] }, reason: '' })),
    applyDiffHunkLines: vi.fn(async () => ({ ok: true, execution: { ok: true }, selectedLines: 1, state: { files: [] }, reason: '' })),
    unstageDiffHunkLines: vi.fn(async () => ({ ok: true, direction: 'unstage', execution: { ok: true }, selectedLines: 1, state: { files: [] }, reason: '' })),
    getRecentRepositories: vi.fn(async () => []),
    forgetRecentRepository: vi.fn(async () => []),
    chooseRepository: vi.fn(async () => ({ canceled: true })),
    openRepository: vi.fn(async () => ({ ok: false, message: '假桥未配置 openRepository。' })),
    // 克隆仓库（v0.6.10 PR 1）：默认「什么都没配」，用例只覆盖自己关心的那一支。
    chooseCloneTarget: vi.fn(async () => ({ canceled: true })),
    prepareClone: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置克隆计划。', plan: null, target: null })),
    executeClone: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置克隆执行。', plan: null, target: null, execution: null })),

    // 历史审查
    getCommits: vi.fn(async () => ({ commits: [] })),
    queryHistory: vi.fn(async () => ({ commits: [] })),
    getRefs: vi.fn(async () => ({
      ok: true,
      head: { fullName: 'HEAD', shortName: 'HEAD', commit: '', detached: false, unborn: true, status: '当前分支还没有提交。' },
      refs: [],
      truncated: false,
      reason: '',
    })),
    getCommit: vi.fn(async () => ({ ok: false, commit: null, reason: '假桥未配置 getCommit。' })),
    getCommitDetail: vi.fn(async () => ({ ok: true, changedFiles: [] })),
    getCommitDiff: vi.fn(async () => ({ ok: true, diff: '' })),
    compareCommits: vi.fn(async () => ({ ok: true, diff: '' })),
    getFileHistory: vi.fn(async () => ({ ok: true, entries: [] })),
    getFileHistoryDiff: vi.fn(async () => ({ ok: true, diff: '' })),
    getCommitBlame: vi.fn(async () => ({ ok: false, reason: '假桥未配置 getCommitBlame。', lines: [] })),

    // 远程与恢复
    getRemoteOverview: vi.fn(async () => ({ ok: true, remotes: [], remote: null, upstream: null, ahead: 0, behind: 0 })),
    getReflog: vi.fn(async () => ({ entries: [] })),

    // 远程与上游（v0.6.10 PR 2）：默认“什么都没配”，用例只覆盖自己关心的那一支。
    getRemoteBranches: vi.fn(async () => ({ branches: [] })),
    prepareRemoteConfig: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置远程配置计划。', plan: null })),
    executeRemoteConfig: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置远程配置执行。', execution: null })),
    prepareRemoteBranch: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置远程分支计划。', plan: null })),
    executeRemoteBranch: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置远程分支执行。', execution: null })),
    prepareFirstPush: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置首次推送计划。', plan: null })),
    executeFirstPush: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置首次推送执行。', execution: null })),

    // “计划 → 执行”两步操作
    operate: vi.fn(async () => ({ execution: { ok: true }, state: { files: [] } })),
    prepareBranch: vi.fn(unsupported),
    executeBranch: vi.fn(async () => ({ execution: { ok: true } })),
    prepareRemote: vi.fn(unsupported),
    executeRemote: vi.fn(async () => ({ execution: { ok: true } })),
    prepareDiscard: vi.fn(unsupported),
    executeDiscard: vi.fn(async () => ({ execution: { ok: true } })),
    prepareDeleteMergedBranch: vi.fn(unsupported),
    executeDeleteMergedBranch: vi.fn(async () => ({ execution: { ok: true } })),
    prepareRescueBranch: vi.fn(unsupported),
    executeRescueBranch: vi.fn(async () => ({ execution: { ok: true } })),

    // Stash（v0.6.11 PR 1）：默认「没有条目、没有计划」，用例只覆盖自己关心的那一支。
    listStashes: vi.fn(async () => ({ ok: true, entries: [], truncated: false, reason: '', record: null })),
    prepareStashSave: vi.fn(async () => ({
      ok: false,
      blocked: true,
      reason: '假桥未配置 Stash 保存计划。',
      plan: null,
      changes: { tracked: [], untracked: [], included: [] },
    })),
    executeStashSave: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置 Stash 保存执行。', execution: null, entries: [] })),
    prepareStashApply: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置 Stash 应用计划。', plan: null, entries: [] })),
    executeStashApply: vi.fn(async () => ({
      ok: false,
      blocked: true,
      reason: '假桥未配置 Stash 应用执行。',
      execution: null,
      entries: [],
      conflicted: false,
      conflictedPaths: [],
    })),
    // 合并与冲突（v0.6.11 PR 2）：默认「没有冲突、什么都没配」，用例只覆盖自己关心的那一支。
    // repo:conflicts 只读，未合并索引与 MERGE_HEAD 是两个独立事实。
    getConflicts: vi.fn(async () => ({
      ok: true,
      files: [],
      unmergedCount: 0,
      mergeInProgress: false,
      mergeHead: '',
      operation: null,
      truncated: false,
      availability: { continue: false, abort: false, mergetool: false },
      reason: '',
    })),
    prepareMerge: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置合并计划。', plan: null, preview: null })),
    executeMerge: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置合并执行。', outcome: 'failed', execution: null, state: null, conflicts: null })),
    continueMerge: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置继续合并。', execution: null, state: null, conflicts: null })),
    prepareMergeAbort: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置中止计划。', plan: null, preview: null })),
    executeMergeAbort: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置中止执行。', execution: null, state: null, conflicts: null })),
    prepareMergetool: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置合并工具计划。', plan: null, path: '' })),
    executeMergetool: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置合并工具执行。', execution: null, path: '', stillConflicted: false, state: null, conflicts: null })),
    // 遴选单个提交（cherry-pick）：默认「什么都没配」，用例只覆盖自己关心的那一支。
    prepareCherryPick: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置遴选计划。', plan: null, preview: null })),
    executeCherryPick: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置遴选执行。', outcome: 'failed', execution: null, state: null, conflicts: null, head: '', headShort: '' })),
    // 撤销单个提交（revert）：默认「什么都没配」，用例只覆盖自己关心的那一支。
    prepareRevert: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置撤销计划。', plan: null, preview: null })),
    executeRevert: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置撤销执行。', outcome: 'failed', execution: null, state: null, conflicts: null, head: '', headShort: '' })),
    // 交互式变基（首版）：默认「什么都没配」，用例只覆盖自己关心的那一支。
    prepareRebase: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置变基计划。', plan: null, preview: null })),
    executeRebase: vi.fn(async () => ({ ok: false, blocked: true, reason: '假桥未配置变基执行。', outcome: 'failed', execution: null, state: null, conflicts: null, head: '', headShort: '' })),
  }
  return Object.assign(stub, overrides)
}