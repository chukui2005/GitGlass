import { useWorkspaceSession } from "./use-workspace-session.js";
import { RepositoryPicker, RepositoryTabs, useRepositoryTabs } from "./workspace-tabs.jsx";
import { BranchMenu, SyncButtons } from "./branch-menu.jsx";
import GitHubLauncher from "./github-watch.jsx";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  CaretDown,
  ArrowCounterClockwise,
  ArrowSquareOut,
  ArrowsDownUp,
  ArrowsLeftRight,
  BookmarkSimple,
  CheckCircle,
  CloudArrowDown,
  Copy,
  File,
  FolderOpen,
  GearSix,
  GitBranch,
  GitCommit,
  GitMerge,
  GitFork,
  ImageSquare,
  ListNumbers,
  MagnifyingGlass,
  Trash,
  Stethoscope,
  WarningCircle,
} from "@phosphor-icons/react";
import {
  countBySource,
  filterLedgerRecords,
  groupBackgroundRecords,
  ledgerGlanceRecord,
  refreshedRecords,
} from "./workbench-ledger.js";
import {
  binaryDiffPattern,
  changeKindLetter,
  changeOf,
  fullLocalTime,
  relativeTime,
} from "./history-search.js";
import { basename, fileLabel, stageSelectionKey } from "./file-labels.js";
import { displayGitCommand } from "./command-display.js";
import { fileArgs } from "../electron/file-args.mjs";
import { BrandMark } from "./brand-mark.jsx";
import { RecentRepositoriesMenu } from "./recent-repositories-menu.jsx";
import { GENERIC_GIT_FAILURE, editorOpenNotice, hunkLineOperationNotice, hunkOperationNotice, operationFinishedNotice, operationInProgressNotice, operationNotice } from "./user-notices.js";
import { AUTO_DISMISS_MS, createNoticeTimer, isUnconfirmedNotice, noticeTimerKey, syncNoticeTimer } from "./notice-lifecycle.js";
import { cherryPickReasonText } from "./cherry-pick-reason.js";
import { revertReasonText } from "./revert-reason.js";
import { moveRebaseEntry, rebaseReasonText, toggleRebaseFixup } from "./rebase-plan-model.js";
import { canStartRepositoryContextOperation, resolveRepositoryRefresh } from "./repository-refresh.js";
import { QUIET_WINDOW_BYPASS_REASONS, shouldRefreshOnChange } from "./auto-refresh.js";
import { isBlockingContextOpen, resolveShortcut, shortcutLabel } from "./shortcut-policy.js";
import { commandAvailability } from "./command-palette-model.js";
import "./styles.css";
import "./workspace.css";
import "./file-paging.css";
import { useAppUpdates, UpdateButton, UpdateDialog } from "./app-updates.jsx";
import { useHistoryReview } from "./use-history-review.js";
import { branchName, useSafetyPlans } from "./use-safety-plans.js";
import { useRemoteOverview } from "./use-remote-overview.js";
import { useCloneRepository } from "./use-clone-repository.js";
import { useMerge } from "./use-merge.js";
import { useOperationRecovery } from "./use-operation-recovery.js";
import { useCherryPick } from "./use-cherry-pick.js";
import { useRevert } from "./use-revert.js";
import { useRebase } from "./use-rebase.js";
import { usePanelResize } from "./use-panel-resize.js";
import { useStash } from "./use-stash.js";
import { StashApplyContext, StashSaveContext, StashSection } from "./stash-panel.jsx";
import { deferredDialog } from "./deferred-dialog.jsx";
import { useAppearance } from "./use-appearance.js";
import { useDiffReading } from "./use-diff-reading.js";
import { useEditor } from "./use-editor.js";
import { useLanguage } from "./use-language.js";
import { I18nProvider, t } from "./i18n.js";
import { ConflictPanel, MergeAbortContext, MergeTaskContext, MergetoolContext } from "./merge-panel.jsx";
import { CherryPickContext } from "./cherry-pick-panel.jsx";
import { RevertContext } from "./revert-panel.jsx";
import { RebaseContext } from "./rebase-panel.jsx";
import { HistoryGraphNotice, HistoryRefs } from "./history-graph.jsx";
import {
  BatchStageToolbar,
  BranchContext,
  CommitInspector,
  CommitRow,
  CommandLedger,
  CommandPalette,
  CopyButton,
  DiffContent,
  FileInspector,
  FileSection,
  HistoryBlame,
  HistoryFilters,
  HistoryResult,
  HistorySearch,
  NoRepositoryGuide,
  PanelSplitter,
  PathBreadcrumb,
  RecoveryContext,
  RemotePlanContext,
  RemoteTaskContext,
  SafetyContext,
  SidebarRemote,
  WorkspaceEmptyState,
  isDarwin,
  titleFor,
} from "./workbench-ui.jsx";

function restoreFocus(previous, fallback) {
  if (previous?.isConnected && !previous.matches(":disabled")) previous.focus();
  if (!previous || previous === document.body || document.activeElement !== previous) fallback?.focus();
}

// 命令面板条目：纯函数，输入是这次渲染的可用性与动作，输出 CommandPalette 要的数组。
// 刻意不做 useMemo：每个 run 都闭包住最新的动作，依赖每帧都会变，
// memo 只会白算一次，还会让 exhaustive-deps 需要一份永远不完整的依赖表。
function buildPaletteCommands({
  availability,
  hasRepository = false,
  loading = false,
  ledgerOpen,
  selected,
  commandShortcut,
  ledgerShortcut,
  historySearchShortcut,
  watcherActive = true,
  actions,
}) {
  // Stash 保存是仓库级动作：没有仓库、或正在执行其他操作时都不可用。
  const stashSave = !hasRepository
    ? { available: false, reason: t("请先打开仓库。") }
    : loading
      ? { available: false, reason: t("正在执行其他操作。") }
      : { available: true, reason: "" };
  return [
    { id: "open-repository", label: t("打开仓库"), shortcut: commandShortcut, keywords: "打开 文件夹 仓库 open folder repository", ...availability.openRepository, run: actions.chooseRepo },
    { id: "clone-repository", label: t("克隆仓库"), keywords: "克隆 地址 远程 下载 仓库 clone remote", ...availability.cloneRepository, run: actions.openClone },
    { id: "stash-save", label: t("保存 Stash"), keywords: "stash 搁置改动 暂存 暂存区 保存 save", ...stashSave, run: actions.openStashSave },
    // ⟳ 常驻按钮已降级（0.6.5 验收反馈 #21）：自动刷新正常时没有手动入口，
    // watcher 不可用时才在面板里提供手动重读；label 写明「不联网」以区别「获取」。
    ...(watcherActive
      ? []
      : [{ id: "refresh", label: t("重新读取本地状态（不联网）"), keywords: "刷新 状态 手动 refresh state", ...availability.refresh, run: actions.refreshFromUser }]),
    { id: "workspace", label: t("前往工作区"), keywords: "工作区 文件 workspace", ...availability.workspace, run: () => actions.setHistoryMode(false) },
    { id: "history", label: t("前往历史审查"), keywords: "历史 提交 history commits", ...availability.history, run: () => actions.setHistoryMode(true) },
    { id: "ledger", label: t(ledgerOpen ? "收起命令账本" : "展开命令账本"), shortcut: ledgerShortcut, keywords: "账本 命令 ledger command", ...availability.ledger, run: () => actions.setLedgerOpen((value) => !value) },
    { id: "history-search", label: t("聚焦历史搜索"), shortcut: historySearchShortcut, keywords: "历史 搜索 history search", ...availability.historySearch, run: actions.focusHistorySearch },
    // 外观设置不依赖仓库，也不等 Git 操作：打开对话框只是本地偏好读写。
    { id: "settings", opensDialog: true, label: t("设置"), keywords: "设置 外观 主题 强调色 语言 Diff 字号 自动换行 Tab preferences language editor", available: true, reason: "", run: actions.openSettings },
    { id: "open-editor", label: t("在编辑器中打开当前文件"), keywords: "编辑器 打开 VS Code IDEA 文件 editor open", available: Boolean(selected) && !loading, reason: selected ? "" : t("请先选择一个文件。"), run: actions.openEditor },
    { id: "stage-selected", label: t("暂存当前选中文件"), keywords: "暂存 文件 stage file", ...availability.stageSelected, run: () => selected?.area === "unstaged" && actions.operate("stage", { path: selected.path }) },
    // 合并与冲突：入口与顶栏一致，可用性由 App 用真实事实（仓库 / 加载中 / 未合并索引）给出。
    { id: "merge-branch", label: t("合并分支"), keywords: "合并 分支 标签 merge branch tag", ...availability.mergeBranch, run: actions.startMerge },
    { id: "conflicts", label: t("处理冲突文件"), keywords: "冲突 解决 未合并 conflict resolve unmerged", ...availability.conflicts, run: actions.openConflicts },
  ];
}

const BranchComparison = deferredDialog(() => import("./branch-comparison.jsx").then(module => module.default));
const ImageComparison = deferredDialog(() => import("./image-comparison.jsx").then(module => module.default));
const GitHubDialog = deferredDialog(() => import("./github-dialog.jsx").then(module => module.default));
const HistoryCodeSearch = deferredDialog(() => import("./history-code-search.jsx").then(module => module.default));
const HistoryRestore = deferredDialog(() => import("./history-restore.jsx").then(module => module.default));

const imagePath = path => /\.(?:png|jpe?g)$/i.test(path);
const RecoveryDialog = deferredDialog(() => import("./recovery-dialog.jsx").then(module => module.default));
const CheckpointDialog = deferredDialog(() => import("./checkpoint-dialog.jsx").then(module => module.default));
const ConflictEditor = deferredDialog(() => import("./conflict-editor.jsx").then(module => module.default));
const DiagnosticsDialog = deferredDialog(() => import("./diagnostics-dialog.jsx").then(module => module.default));
const WorktreeDialog = deferredDialog(() => import("./worktree-dialog.jsx").then(module => module.default));
const SettingsDialog = deferredDialog(() => import("./settings-dialog.jsx").then(module => module.SettingsDialog));
const CloneRepositoryDialog = deferredDialog(() => import("./clone-repository-dialog.jsx").then(module => module.CloneRepositoryDialog));

// Exported so tests/support/render-app.mjs can mount the real workbench.
export function App() {
  const language = useLanguage(window.gitglass);
  const appearance = useAppearance(window.gitglass);
  const editor = useEditor(window.gitglass);
  // Diff 阅读偏好只写根节点上的三个 CSS 值：工作区两段 Diff、历史文件 Diff 与
  // 提交比较共用同一套 Diff 组件，因此一次写入就同时生效。
  const diffReading = useDiffReading(window.gitglass);
  const session = useWorkspaceSession(window.gitglass);
  const updates = useAppUpdates(session.gitglass);
  if (session.loadFailed) {
    return (
      <main className="workspace-load-error" role="alert">
        <p>{t("无法载入仓库标签，请重试。")}</p>
        <button type="button" className="secondary-button" onClick={session.retry}>{t("重试")}</button>
      </main>
    );
  }
  if (!session.workspace) return null;
  return (
    <Workbench key={session.workspace.generation} session={session}
      updates={updates} language={language} appearance={appearance} editor={editor} diffReading={diffReading} />
  );
}

function Workbench({ session, updates, language, appearance, editor, diffReading }) {
  const { workspace, drafts, setDrafts, gitglass } = session;
  // Only the initial view for this activation is replayed. User actions after
  // mount must not be overwritten by subsequent session updates.
  const [initial] = useState(() => ({
    view: workspace.views.get(workspace.activePath) || {},
    draft: drafts.get(workspace.activePath) || "",
    startup: workspace.startup,
  }));
  const openingState = useRef(workspace.opened);
  const disposed = useRef(false);
  useEffect(() => {
    disposed.current = false;
    return () => { disposed.current = true; };
  }, []);
  // 三栏宽度：持久化、窗口变窄时夹紧、拖拽与键盘调整（纯计算在 panel-resize.js）。
  const {
    panelWidths,
    workspaceRef,
    getPanelLimits,
    startPanelResize,
    resetPanelWidth,
    resizePanelWithKeyboard,
  } = usePanelResize();
  const [repo, setRepo] = useState(workspace.activePath);
  // 最近打开仓库：[{ path, name, exists }]，由主进程在每次读取时重算 exists。
  const [recentRepositories, setRecentRepositories] = useState([]);
  const [state, setState] = useState(workspace.opened || { branch: "", files: [], ok: true });
  const [selected, setSelected] = useState(null);
  // 批量暂存勾选集合：Set<stageSelectionKey>，独立于右侧 Diff 选中状态；
  // 一律通过创建新的 Set 进行不可变更新。
  const [stageSelection, setStageSelection] = useState(() => new Set());
  const [diff, setDiff] = useState("");
  const [diffMessage, setDiffMessage] = useState("");
  const [diffReview, setDiffReview] = useState(null);
  // 按行暂存只在「未暂存文本 Diff 的某一个块」里选择行：
  // { path, area: 'unstaged', snapshot, hunkIndex, range, lines: Set<块体内行下标> }。
  // 它绑定读取时的快照；重新读取 Diff、切换文件或仓库都会清空，旧行号不会拿去改新索引。
  const [lineSelection, setLineSelection] = useState(null);
  // 提交前总览：{ status, repoPath, files, totals, reason }。repoPath 记录这份数据
  // 属于哪个仓库，切库后旧数据不会再被当成当前暂存区。
  const [stagedOverview, setStagedOverview] = useState({ status: "idle", repoPath: null, files: [], totals: null, reason: "" });
  // 总览是否展开由 App 持有：只有这样「收起后不再跟随刷新、重新展开才按需读取」才成立。
  const [stagedOverviewOpen, setStagedOverviewOpen] = useState(false);
  const message = drafts.get(repo) || "";
  const [receivedUpdate, setReceivedUpdate] = useState(null);
  const draftEdited = useRef(false);
  function setMessage(value) {
    draftEdited.current = true;
    setDrafts(previous => new Map(previous).set(repo, value));
  }
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState(workspace.openedNotice ? { type: "success", text: workspace.openedNotice } : null);
  useEffect(() => {
    const problem = workspace.error || workspace.updateProblem?.message;
    if (problem) setNotice({ type: "error", text: problem, pinned: true, sessionError: true });
    else setNotice(current => current?.sessionError ? null : current);
  }, [workspace.error, workspace.updateProblem]);
  // 悬停或聚焦在横幅内（含 × / 钉住按钮）时暂停自动收起，离开后重新计时。
  // 拆成两个标志，避免"鼠标离开但焦点还在横幅里"被误判成可以继续计时。
  const [noticeHovered, setNoticeHovered] = useState(false);
  const [noticeFocused, setNoticeFocused] = useState(false);
  const [branches, setBranches] = useState([]);
  const [worktrees, setWorktrees] = useState(null);
  const [conflictFile, setConflictFile] = useState(null);
  const conflictOpener = useRef(null);
  const [checkpointActive, setCheckpointActive] = useState(Boolean(workspace.checkpointActive));
  const [reviewTool, setReviewTool] = useState(null);
  const [watchedRun, setWatchedRun] = useState(null);
  const reviewOpener = useRef(null);
  const review = repo && reviewTool?.repo === repo ? reviewTool : null;
  const worktreeOpener = useRef(null);
  const [records, setRecords] = useState([]);
  const [ledgerFilter, setLedgerFilter] = useState(initial.view.ledgerFilter || "user");
  const [ledgerOpen, setLedgerOpen] = useState(Boolean(initial.view.ledgerOpen));
  const [palette, setPalette] = useState(null);
  const paletteOpen = palette !== null;
  const [revealArea, setRevealArea] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [editorOpening, setEditorOpening] = useState(false);
  const [focusedOperationId, setFocusedOperationId] = useState(null);
  const [newBranch, setNewBranch] = useState("");
  // watcher 可用性：fs.watch 在网络盘 / 受限文件系统上会静默失败，主进程把
  // watch() 的结果（与句柄异步死亡）推给渲染层；不可用时命令面板才提供手动
  // 刷新，并在打开仓库时提示一次（0.6.5 验收反馈 #21）。挂载时先乐观置 true。
  const [watcherActive, setWatcherActive] = useState(true);
  const refreshSequence = useRef(0);
  // Diff 读取的序号：快速切换文件时，先发出的读取不能覆盖后选中的文件。
  const diffSequence = useRef(0);
  // 暂存总览的读取序号与「当前仓库」快照：迟到的响应（更晚的请求已发出、
  // 或仓库已经切换）必须丢弃，否则旧仓库的文件会显示在新仓库里。
  const stagedOverviewSequence = useRef(0);
  const currentRepository = useRef(null);
  useEffect(() => {
    currentRepository.current = repo;
  }, [repo]);
  // 自动刷新（窗口重新聚焦 / 主进程看到 .git 变化）用的最新闭包与订阅状态：
  // 订阅只建立一次，所以 refreshAll 必须通过 ref 取用，不能闭包住首帧的仓库。
  const refreshAllRef = useRef(null);
  const automaticRefresh = useRef({
    loading: false,
    hasRepository: false,
    refreshing: false,
    worktreesOpen: false,
    pendingWorktreeChange: null,
    lastRefreshAt: Date.now(),
  });
  // Last merge/rebase/cherry-pick/revert state we already told the user about,
  // so a background refresh does not repeat the same banner every cycle.
  const operationNoticeRef = useRef(null);
  // 瞬时通知（成功/失败）的自动收起计时器。只创建一次，onExpire 里再把通知置空；
  // 「仓库处于合并/变基中」的状态横幅永远不进入这个计时器（见 notice-lifecycle.js）。
  const noticeTimerRef = useRef(null);
  // 当前横幅的通知身份（类型 + 文案）。切换钉住状态会创建新对象，但横幅
  // 内容没变，必须保留指针/焦点暂停；只有关闭或换成另一条通知才清掉。
  const noticeIdentityRef = useRef(null);
  if (!noticeTimerRef.current) {
    noticeTimerRef.current = createNoticeTimer({
      onExpire: () => setNotice((current) => (current && !current.pinned ? null : current)),
    });
  }
  const historyTabRef = useRef(null);
  const paletteTriggerRef = useRef(null);
  const paletteReturnFocusRef = useRef(null);
  const settingsTriggerRef = useRef(null);
  const settingsReturnFocusRef = useRef(null);
  // 历史审查领域的状态与动作都在 hook 里；这里保留原有变量名，JSX 不用改。
  const {
    historyMode,
    setHistoryMode,
    historySelected,
    historyDetail,
    historyResult,
    historyFile,
    historyBlame,
    historyCompare,
    historyDraft,
    historyApplied,
    commits,
    commitsReason,
    historyFiltersDirty,
    historySearchRef,
    refs,
    refsHead,
    refsReason,
    refsTruncated,
    refsLoading,
    refNotice,
    historyGraph,
    historyGraphRows,
    graphAvailable,
    selectedOutsideList,
    detailSubject,
    detailAuthor,
    detailEmail,
    detailTime,
    historyTitle,
    historySubtitle,
    historyNotice,
    updateDraft,
    applySelectedFile,
    applyHistoryFilters,
    beginQuery,
    applyQueryResultIfCurrent,
    selectHistoryCommit,
    selectHistoryRef,
    refreshHistoryRefs,
    viewBlameCommit,
    viewParentCommit,
    readHistoryDiff,
    openCommitFileDiff,
    openFileEntryDiff,
    openFileHistory,
    openFileBlame,
    pinCompare,
    swapCompare,
    readCompare,
    clearCompare,
    dismissResult,
    handleEscape,
    resetAll: resetHistoryState,
  } = useHistoryReview({
    restored: initial.view,
    gitglass,
    repo,
    loading,
    setLoading,
    refreshLedger,
  });
  // 计划类操作只预设账本筛选，不再自动弹出（0.6.6-beta 验收反馈：任何操作都不要
  // 直接弹账本）。用户按 J 或顶栏按钮打开时，直接落在对应的筛选上。
  const presetLedger = (tab) => {
    if (tab) setLedgerFilter(tab);
  };
  // 计划类操作（撤销 / 删除分支 / 救援分支 / 切换分支）与恢复中心。
  const {
    safetyPlan,
    setSafetyPlan,
    branchPlan,
    setBranchPlan,
    recoveryOpen,
    setRecoveryOpen,
    reflogEntries,
    reflogReason,
    acknowledgement,
    setAcknowledgement,
    requestSwitch,
    confirmBranch,
    requestDiscard,
    requestDeleteMergedBranch,
    openRecovery,
    requestRescue,
    confirmSafety,
  } = useSafetyPlans({
    gitglass,
    branch: state.branch,
    loading,
    setLoading,
    refreshLedger,
    refreshAll,
    setNotice,
    presetLedger,
    setFocusedOperationId,
  });
  // 远程域：overview 与 fetch / push / pull 的计划。
  const {
    remote,
    remoteBranches,
    applyOverview,
    applyRemoteBranches,
    remotePlan,
    setRemotePlan,
    fetch: fetchRemote,
    lastFetch,
    push: pushRemote,
    pull: pullRemote,
    confirmRemote,
    remoteTask,
    setRemoteTask,
    openRemoteConfig,
    updateRemoteForm,
    updateRemoteLocalName,
    confirmRemoteConfig,
    requestCheckoutRemote,
    requestSetUpstream,
    requestFirstPush,
    confirmRemoteTask,
    reprepareRemoteTask,
  } = useRemoteOverview({
    gitglass,
    repo,
    loading,
    setLoading,
    refreshLedger,
    refreshAll,
    setNotice,
    presetLedger,
    setFocusedOperationId,
  });
  // 克隆仓库：与「打开仓库」并列的第二种入口。成功后复用同一个
  // applyOpenedRepository，所以最近仓库、watcher、历史/勾选清理不会出现第二份逻辑。
  const clone = useCloneRepository({
    gitglass,
    loading,
    setLoading,
    setNotice,
    onOpened: applyOpenedRepository,
  });
  // Stash：查看、保存与应用。两条写入都是「先预览、再确认」，计划留在主进程。
  const stash = useStash({
    gitglass,
    repo,
    loading,
    setLoading,
    refreshLedger,
    refreshAll,
    setNotice,
    presetLedger,
    setFocusedOperationId,
  });
  // 合并与冲突：发起合并的计划、未合并索引里的冲突文件、继续 / 中止与合并工具。
  // 冲突视图只认真实索引，是否正在合并只认 MERGE_HEAD（见 src/use-merge.js）。
  const merge = useMerge({
    gitglass,
    repo,
    branch: state.branch,
    loading,
    setLoading,
    refreshLedger,
    refreshAll,
    setNotice,
    presetLedger,
    setFocusedOperationId,
    onSelectFile: loadDiff,
  });
  const recovery = useOperationRecovery({
    api: gitglass, repo, merge, loading, setLoading, refreshAll, refreshLedger, setNotice, setFocusedOperationId,
    // A verified result identifies whether Git finished, skipped or aborted.
    onComplete: () => { operationNoticeRef.current = null; },
  });
  const recoveryOnly = Boolean(recovery.live && !merge.conflicts.unmergedCount);
  const conflictEntry = Boolean(merge.conflicts.unmergedCount || recovery.live);
  // 遴选单个提交：从历史视图选中普通提交后进入「预览 → 确认」。
  // 冲突或空提交会切回工作区，让已有冲突面板与状态横幅继续接手。
  const cherry = useCherryPick({
    gitglass,
    repo,
    loading,
    setLoading,
    refreshLedger,
    refreshAll,
    setNotice,
    presetLedger,
    setFocusedOperationId,
    onNeedsWorkspace: () => setHistoryMode(false),
  });
  // 撤销单个提交：从历史视图选中普通提交后进入「预览 → 确认」。
  // 冲突会切回工作区，让已有冲突面板与状态横幅继续接手。
  const revert = useRevert({
    gitglass,
    repo,
    loading,
    setLoading,
    refreshLedger,
    refreshAll,
    setNotice,
    presetLedger,
    setFocusedOperationId,
    onNeedsWorkspace: () => setHistoryMode(false),
  });
  // 交互式变基（首版）：从历史视图选一个保留的基点，预览它之后的连续线性提交。
  // 顺序与 fixup 每次调整都重新交给主进程校验；冲突时切回工作区，让已有冲突面板
  // 与「停在变基状态」横幅接手（首版不在应用内继续或中止）。
  const rebase = useRebase({
    gitglass,
    repo,
    loading,
    setLoading,
    refreshLedger,
    refreshAll,
    setNotice,
    presetLedger,
    setFocusedOperationId,
    onNeedsWorkspace: () => setHistoryMode(false),
  });
  const staged = useMemo(
    () => state.files.filter((file) => file.area === "staged"),
    [state.files],
  );
  const unstaged = useMemo(
    () => state.files.filter((file) => file.area === "unstaged" && file.status !== "conflicted"),
    [state.files],
  );
  // 勾选集合只包含仍存在于未暂存区的文件（刷新 / 暂存成功 / 切换仓库后自动对齐）。
  const checkedForStaging = useMemo(
    () =>
      unstaged.filter((file) =>
        stageSelection.has(stageSelectionKey(file.area, file.path)),
      ),
    [unstaged, stageSelection],
  );
  const checkedCount = checkedForStaging.length;
  // 批量操作后若还留有勾选，保留工具条直到用户清空或处理完。
  // 限定到当前区域与路径，旧补丁不能用于新文件，未跟踪预览不提供写入标识。
  const reviewed = diffReview && diffReview.path === selected?.path && diffReview.area === selected.area ? diffReview : null;
  const diffHunks = reviewed?.kind === "patch" ? reviewed : null;
  const previewingNew = reviewed?.kind === "untracked";
  const canDiscard = selected?.status !== "added" || reviewed?.kind === "patch";
  const openEditorTitle = t("在{editor}中打开当前文件", { editor: editor.availability?.[editor.editor.kind]?.label || t("编辑器") });
  const selectedConflict = selected && (selected.status === "conflicted" || merge.conflicts.files.some(file => file.path === selected.path));
  const commitPaused = Boolean(state.operation || merge.conflicts.unmergedCount || state.files.some(file => file.status === "conflicted"));
  const showBatch = unstaged.length > 1 || checkedCount > 0;
  const ledgerCounts = useMemo(() => countBySource(records), [records]);
  const visibleRecords = useMemo(
    () => filterLedgerRecords(records, ledgerFilter, focusedOperationId),
    [records, ledgerFilter, focusedOperationId],
  );
  const ledgerGroups = useMemo(
    () => groupBackgroundRecords(visibleRecords),
    [visibleRecords],
  );
  // CommandLedger 是 memo 的：这几个回调必须保持稳定引用，否则每次 App 重渲染都会
  // 让整列（最多 300 条）记录跟着重渲染。行为与内联箭头函数完全一致。
  const toggleLedger = useCallback(() => setLedgerOpen((value) => !value), []);
  const changeLedgerFilter = useCallback((tab) => {
    setLedgerFilter(tab);
    setFocusedOperationId(null);
  }, []);
  // 收起态摘要：与展开面板的筛选状态无关——有用户操作就显示最近一条，没有才回退系统读取。
  const glanceRecord = useMemo(() => ledgerGlanceRecord(records), [records]);
  // 点摘要展开账本，并切到这条记录对应的来源；用户操作还要定位到它自己的 operationId。
  const openLedgerAt = useCallback(() => {
    setLedgerOpen(true);
    if (!glanceRecord) return;
    setLedgerFilter(glanceRecord.source === "background" ? "background" : "user");
    setFocusedOperationId(glanceRecord.source === "user" ? glanceRecord.operationId || null : null);
  }, [glanceRecord]);
  // 命令预览跟随动作：当前文件可暂存时用**账本同一套参数格式化**拼出 `git add -- …`，
  // 含空格或引号的路径因此与账本里的记录逐字一致（例如 `git add -- "guide for project.md"`）。
  // 已暂存文件的取消暂存取决于仓库是否有 HEAD（无 HEAD 时是另一条命令），现有状态无法确定参数，
  // 所以预览只在能确定的场景出现（交接稿：界面应避免猜测）。
  const stagePreview =
    selected && selected.area === "unstaged"
      ? displayGitCommand(fileArgs(["add"], [selected.path]))
      : "";
  const commitPreview =
    !commitPaused && staged.length > 0 && message.trim()
      ? displayGitCommand(["commit", "-m", message.trim()])
      : "";
  // This guard belongs to one mounted workbench (one repository generation).
  // Keep only the newest HEAD/refs signal while reviewing worktrees. Index and
  // focus events must not arm a trailing read: git status itself can touch index.
  const triggerAutomaticRefresh = useCallback(async (reason = "") => {
    const guard = automaticRefresh.current;
    if (disposed.current) return;
    if (guard.worktreesOpen && QUIET_WINDOW_BYPASS_REASONS.has(reason)) {
      guard.pendingWorktreeChange = { reason };
    }
    do {
      if (disposed.current || !shouldRefreshOnChange({ ...guard, reason })) return;
      guard.pendingWorktreeChange = null;
      guard.refreshing = true;
      try {
        await refreshAllRef.current?.();
      } catch {
        // A future watcher event or window focus will retry silently.
      } finally {
        guard.refreshing = false;
        guard.lastRefreshAt = Date.now();
      }
      // A dialog may have opened and closed during the in-flight read.
    } while (guard.pendingWorktreeChange);
  }, []);
  useLayoutEffect(() => {
    refreshAllRef.current = refreshAll;
    const guard = automaticRefresh.current;
    guard.worktreesOpen = Boolean(worktrees);
    guard.loading = loading || Boolean(worktrees || conflictFile || review || recovery.task);
    guard.hasRepository = Boolean(repo);
    if (guard.pendingWorktreeChange && !guard.loading) triggerAutomaticRefresh();
  });
  // A restart after an update may fall back to another root. Keep the draft
  // under the path recorded by the updater, including when that tab is offline.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const resume = await gitglass.getUpdateResume().catch(() => {
        if (!cancelled) setNotice({ type: "error", text: "无法恢复更新前的草稿，原记录已保留。请重启后重试。" });
        return null;
      });
      if (cancelled) return;
      const initialState = openingState.current;
      openingState.current = null;
      const result = await refreshAllRef.current?.(initial.view.selected, {
        initialState, selectedCommit: initial.view.commit,
      });
      if (cancelled || !resume || !result?.ok) return;
      const path = resume.repoPath || result.state.path;
      if (!path || path !== result.state.path || typeof resume.commitMessage !== "string") return;
      // The normal preload already delivered the draft with the initial
      // workspace. Older bridges may supply it only in this response.
      if (!draftEdited.current && !initial.draft) {
        setDrafts(previous => previous.get(path) ? previous : new Map(previous).set(path, resume.commitMessage));
        setHistoryMode(resume.historyMode === true);
      }
      setReceivedUpdate({ ...resume, repoPath: path });
    })().catch(() => {
      if (!cancelled) setNotice({ type: "error", text: "无法恢复工作区，请重新打开仓库。" });
    });
    return () => { cancelled = true; };
  }, [gitglass, initial, setDrafts, setHistoryMode]);

  // Acknowledge only after a render of the original draft in its own
  // workbench. A late reply cannot erase a newer edit or a fallback copy.
  useEffect(() => {
    if (!receivedUpdate || receivedUpdate.repoPath !== repo) return;
    setReceivedUpdate(null);
    if (receivedUpdate.commitMessage !== message && receivedUpdate.commitMessage !== initial.draft) return;
    const failed = () => {
      if (!disposed.current) setNotice({ type: "error", text: "无法确认草稿恢复，更新记录已保留。请备份草稿后重启。" });
    };
    gitglass.consumeUpdateResume(receivedUpdate.receipt).then(result => {
      if (result?.ok === false) failed();
    }).catch(failed);
  }, [receivedUpdate, gitglass, initial, message, repo]);

  useLayoutEffect(() => {
    if (!repo || !gitglass.rememberWorkspaceView) return;
    gitglass.rememberWorkspaceView({ commitMessage: message, historyMode }).catch(() => {
      if (!disposed.current) setNotice({ type: "error", text: "无法保存当前标签的草稿。" });
    });
  }, [repo, message, historyMode, gitglass]);
  useEffect(() => {
    gitglass.getRecentRepositories?.().then((list) => {
      if (!disposed.current) setRecentRepositories(Array.isArray(list) ? list : []);
    }).catch(() => { /* Opening a repository still works without the recent list. */ });
  }, [gitglass]);
  // 窗口重新获得焦点、或主进程在 .git 上看到变化（终端里 commit / 切换分支）
  // 时静默刷新。工作树管理器里的 HEAD / refs 变化在关闭后补读一次；
  // 其他忙碌状态不发起新读取，index 和窗口聚焦仍遵守静默窗。
  useEffect(() => {
    const onRepositoryChanged = (payload) => {
      triggerAutomaticRefresh(payload?.reason || "");
    };
    // 聚焦事件必须显式传空串，否则 FocusEvent 会被当成 reason 传进策略函数。
    const onWindowFocus = () => {
      triggerAutomaticRefresh("");
    };
    const unsubscribe = gitglass.onRepositoryChanged?.(onRepositoryChanged);
    window.addEventListener("focus", onWindowFocus);
    return () => {
      if (typeof unsubscribe === "function") unsubscribe();
      window.removeEventListener("focus", onWindowFocus);
    };
  }, [gitglass, triggerAutomaticRefresh]);
  // watcher 状态：挂载时读一次 + 订阅推送。不可用时只提示一次（同一段失败不
  // 重复打扰），恢复可用后重新武装；没有打开仓库时不提示（没有东西可刷新）。
  useEffect(() => {
    let disposed = false;
    gitglass.getWatcherState?.()
      .then((status) => {
        if (!disposed) setWatcherActive(status?.active !== false);
      })
      .catch(() => { /* 查询失败保持乐观值，下一次推送会纠正。 */ });
    const unsubscribe = gitglass.onWatcherChanged?.((payload) => setWatcherActive(payload?.active !== false));
    return () => {
      disposed = true;
      if (typeof unsubscribe === "function") unsubscribe();
    };
  }, [gitglass]);
  const watcherNoticeArmed = useRef(true);
  useEffect(() => {
    if (watcherActive) {
      watcherNoticeArmed.current = true;
      return;
    }
    if (!repo || !watcherNoticeArmed.current) return;
    watcherNoticeArmed.current = false;
    setNotice({ type: "error", text: "自动刷新不可用（无法监视仓库变化），请从命令面板手动刷新。" });
  }, [watcherActive, repo]);
  // 刷新、暂存成功、切换仓库后：把勾选集合与当前未暂存列表重新对齐，
  // 移除已不存在于未暂存区的幽灵选择。
  useEffect(() => {
    setStageSelection((previous) => {
      if (!previous.size) return previous;
      const valid = new Set(
        unstaged.map((file) => stageSelectionKey(file.area, file.path)),
      );
      let changed = false;
      const next = new Set();
      for (const key of previous) {
        if (valid.has(key)) next.add(key);
        else changed = true;
      }
      return changed ? next : previous;
    });
  }, [unstaged]);
  function toggleStageSelection(file) {
    setStageSelection((previous) => {
      const key = stageSelectionKey(file.area, file.path);
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }
  function selectUnstagedFiles(files) {
    setStageSelection(previous => {
      const next = new Set(previous);
      for (const file of files) next.add(stageSelectionKey(file.area, file.path));
      return next;
    });
  }
  function clearStageSelection() {
    setStageSelection(new Set());
  }
  async function applyState(next, preference, cycle) {
    setState(next);
    // 偏好只在「这个文件仍然存在」时生效：暂存完最后一块后同一区域可能已经消失，
    // 此时回落到同一路径的另一区域，再回落到第一个文件。
    const preferred = preference
      ? next.files.find(
          (file) => file.path === preference.path && file.area === preference.area,
        ) ||
        next.files.find((file) => file.path === preference.path) ||
        null
      : null;
    const nextFile = preferred || next.files[0] || null;
    setSelected(nextFile);
    if (nextFile) await loadDiff(nextFile, cycle);
    else {
      setDiff("");
      setDiffMessage("");
      setDiffReview(null);
    }
  }
  async function refreshLedger(cycle) {
    if (disposed.current) return;
    const next = await gitglass.getLedger();
    if (disposed.current) return;
    setRecords(previous => refreshedRecords(previous, next, cycle));
  }
  function clearStaleRepositoryState(failure) {
    setRepo(null);
    setState(failure.state);
    setSelected(null);
    setPalette(null);
    setRevealArea(null);
    setDiff("");
    setDiffMessage("");
    setDiffReview(null);
    setLineSelection(null);
    setStagedOverview({ status: "idle", repoPath: null, files: [], totals: null, reason: "" });
    setStagedOverviewOpen(false);
    setStageSelection(new Set());
    // 合并计划与冲突视图属于上一个仓库：切库/失效时一起作废。
    merge.resetMerge();
    setReviewTool(null);
    setConflictFile(null);
    cherry.resetCherryPick();
    revert.resetRevert();
    rebase.resetRebase();
    setBranches([]);
    resetHistoryState();
    applyOverview(null);
  }
  async function runRefresh(preference, options) {
    const sequence = ++refreshSequence.current;
    const cycle = `refresh-${Date.now()}-${sequence}`;
    const next = options?.initialState ?? await gitglass.getState();
    // A newer refresh started while this one was in flight: its result would be
    // stale, so drop it instead of letting an older snapshot win.
    if (disposed.current || sequence !== refreshSequence.current) return { ok: false, stale: true };
    const resolved = resolveRepositoryRefresh(repo, next, options);
    if (!resolved.ok) {
      clearStaleRepositoryState(resolved);
      if (resolved.notify) {
        setLedgerOpen(true);
        setLedgerFilter("background");
        setNotice({ type: "error", text: resolved.message });
      }
      await refreshLedger(cycle);
      return resolved;
    }
    setRepo(next.path || repo);
    await applyState(next, preference === undefined ? selected : preference, cycle);
    if (disposed.current || sequence !== refreshSequence.current) return { ok: false, stale: true };
    const queryToken = beginQuery();
    const [branchResult, commitResult, remoteResult, remoteBranchResult] = await Promise.all([
      gitglass.getBranches(),
      historyApplied ? gitglass.queryHistory(historyApplied) : gitglass.getCommits(),
      gitglass.getRemoteOverview(),
      // 远程跟踪分支与 overview 一起读：侧栏的检出入口永远来自 Git 的实际引用。
      gitglass.getRemoteBranches ? gitglass.getRemoteBranches() : Promise.resolve({ branches: [] }),
      // 冲突视图与整体刷新同源：外部 Git 变化、操作成功、切库都会重读真实索引。
      merge.refreshConflicts({ repoPath: next.path || repo }),
    ]);
    if (disposed.current || sequence !== refreshSequence.current) return { ok: false, stale: true };
    setBranches(branchResult.branches || []);
    const applied = applyQueryResultIfCurrent(queryToken, commitResult);
    if (applied && options?.selectedCommit && historyMode) {
      const match = commitResult.commits?.find((entry) => entry.hash === options.selectedCommit);
      if (match) await selectHistoryCommit(match);
    }
    applyOverview(remoteResult && { ...remoteResult, state: { branch: next.branch } });
    applyRemoteBranches(remoteBranchResult?.branches || []);
    // Stash 列表跟随每次刷新：外部保存 / 删除条目后，序号与内容都以 Git 为准。
    await stash.refresh(next.path || repo);
    // External Git changes refresh the history list through this path; the refs
    // sidebar must follow the same signal. The hook's sequence guard drops a
    // response from a repository switch that happened while this read was live.
    if (historyMode) await refreshHistoryRefs();
    await refreshLedger(cycle);
    // 所有刷新（操作成功后、外部 Git 变化、切库）都经过这里：展开着的暂存总览必须
    // 跟着实际暂存区更新；收起（或从未展开）时保持按需读取，不多发后台命令。
    if (stagedOverviewOpen) {
      await refreshStagedOverview({ silent: true, repoPath: next.path || repo });
    }
    const branchesComplete = [branchResult, remoteBranchResult].every(
      result => result?.record?.ok !== false && !result?.record?.outputTruncated,
    );
    return { ...resolved, branchesComplete };
  }
  // 所有刷新（启动、手动、切换仓库、操作成功后、自动刷新）都经这里：结束时
  // 记录时间戳，作为自动刷新 1 秒静默窗的起点。
  async function refreshAll(preference, options) {
    try {
      return await runRefresh(preference, options);
    } finally {
      automaticRefresh.current.lastRefreshAt = Date.now();
    }
  }
  async function refreshFromUser() {
    if (!canStartRepositoryContextOperation(loading)) return;
    setLoading(true);
    try {
      await refreshAll();
    } finally {
      setLoading(false);
    }
  }
  async function loadDiff(file, cycle) {
    const sequence = ++diffSequence.current;
    setSelected(file);
    setDiff("");
    setDiffReview(null);
    setLineSelection(null);
    setDiffMessage("正在读取文件差异…");
    const result = await gitglass.getDiff(file);
    // 读取期间用户又选了别的文件：这份结果属于旧文件，绝不能覆盖当前视图。
    if (sequence !== diffSequence.current) {
      if (!cycle) await refreshLedger();
      return;
    }
    if (result.previewMessage) {
      setDiffMessage(result.previewMessage);
    } else if (!result.ok) {
      setDiffMessage("无法读取此文件的差异。请刷新工作区后重试；诊断信息已保留在命令账本。");
    } else if (binaryDiffPattern.test(result.stdout || "")) {
      setDiffMessage("这是二进制文件，Git 无法显示文本差异。请在命令账本查看诊断信息。");
    } else if (result.outputTruncated) {
      setDiff(result.stdout || "");
      setDiffMessage("Diff 已截断，可在命令账本复制真实命令后在终端查看完整输出。");
    } else if (!result.stdout) {
      setDiffMessage("没有可显示的文本差异。文件状态可能已变化，请刷新工作区后重试。");
    } else {
      setDiff(result.stdout);
      setDiffMessage("");
    }
    // 只有读取成功、且主进程下发了块清单时才允许按块操作；按行入口另有
    // lineSupport（符号链接等普通文件以外的类型在界面上直接不提供）。
    setDiffReview(
      result.ok && result.snapshot
        ? {
            kind: "patch",
            area: result.area || file.area,
            path: result.path || file.path,
            snapshot: result.snapshot,
            support: result.hunkSupport || { ok: false, reason: "", hunks: [] },
            lineSupport: result.lineSupport || { ok: false, reason: result.hunkSupport?.reason || "" },
          }
        : result.untracked ? { kind: "untracked", area: file.area, path: file.path } : null,
    );
    // A complete refresh already fetches the ledger once all reads settle.
    if (!cycle || !result.ok) await refreshLedger(cycle);
  }
  // 在编辑器中打开当前文件。行号只在「这份 Diff 就是当前选中的区域」时随请求发出；
  // 主进程仍会重新读取 Diff 并校验快照/行范围，不可靠时自动降级为打开文件。
  async function openSelectedInEditor(line = null) {
    if (!selected || editorOpening) return;
    const open = gitglass?.openInEditor;
    if (typeof open !== "function") {
      setNotice({ type: "error", text: "当前环境不支持在编辑器中打开文件。" });
      return;
    }
    const request = {
      area: selected.area,
      path: selected.path,
      line: Number.isSafeInteger(line) ? line : null,
    };
    if (Number.isSafeInteger(line) && diffHunks) {
      request.snapshot = diffHunks.snapshot;
    }
    setEditorOpening(true);
    try {
      setNotice(editorOpenNotice(await open(request)));
    } catch {
      setNotice({ type: "error", text: "无法在编辑器中打开这个文件。" });
    } finally {
      setEditorOpening(false);
    }
  }
  // 历史 Diff 打开的是**当前工作区文件**，不是历史 blob。历史行号不能证明
  // 仍对应当前磁盘，所以这里故意不带行号（也不伪造当前快照），只打开文件；
  // 文件已删除/越界时由主进程返回原因。
  async function openHistoryInEditor() {
    if (!historyResult?.path || editorOpening) return;
    const open = gitglass?.openInEditor;
    if (typeof open !== "function") {
      setNotice({ type: "error", text: "当前环境不支持在编辑器中打开文件。" });
      return;
    }
    setEditorOpening(true);
    try {
      setNotice(editorOpenNotice(await open({ area: "unstaged", path: historyResult.path, line: null })));
    } catch {
      setNotice({ type: "error", text: "无法在编辑器中打开这个文件。" });
    } finally {
      setEditorOpening(false);
    }
  }
  // 按块暂存 / 取消暂存：只把下发的标识回传主进程，补丁由主进程重建。
  // 成功后保留当前文件（优先同一区域），并让界面按 Git 的真实结果刷新。
  async function applyHunkSelection(direction, hunk) {
    if (!repo || loading || !diffHunks?.support?.ok || !hunk) return;
    setLoading(true);
    try {
      const result = await gitglass.applyDiffHunk(direction, {
        path: diffHunks.path,
        snapshot: diffHunks.snapshot,
        hunk,
      });
      setFocusedOperationId(
        result?.execution?.operationId || result?.record?.operationId || null,
      );
      setNotice(hunkOperationNotice(direction, result));
      // refreshAll 会按真实状态刷新工作区，并顺带刷新展开着的暂存总览。
      await refreshAll(selected);
    } finally {
      setLoading(false);
    }
  }
  // 按行选择：暂存与取消暂存共用同一套界面，一次只在一个 Diff 块里选择。
  // 行号是块体内的下标，进入选择时绑定当前快照与区域；重新读取 Diff、切文件
  // 或切库都会清空，旧行号不会拿去改新的索引内容。
  function beginLineSelection(hunkIndex) {
    if (!repo || loading || !diffHunks?.support?.ok) return;
    const locator = diffHunks.support.hunks?.[hunkIndex];
    if (!locator) return;
    setLineSelection({
      path: diffHunks.path,
      area: diffHunks.area,
      snapshot: diffHunks.snapshot,
      hunkIndex,
      range: locator.range,
      lines: new Set(),
    });
  }
  function toggleLineSelection(hunkIndex, line) {
    if (!Number.isSafeInteger(line)) return;
    setLineSelection((current) => {
      // 旧快照 / 别的块 / 别的文件 / 别的区域的选择不能混进这次请求。
      if (!current) return current;
      if (current.hunkIndex !== hunkIndex) return current;
      if (!diffHunks || current.path !== diffHunks.path) return current;
      if (current.area !== diffHunks.area || current.snapshot !== diffHunks.snapshot) return current;
      const next = new Set(current.lines);
      if (next.has(line)) next.delete(line);
      else next.add(line);
      return { ...current, lines: next };
    });
  }
  function cancelLineSelection() {
    setLineSelection(null);
  }
  async function applyLineSelection() {
    if (!repo || loading || !diffHunks?.support?.ok) return;
    const selection = lineSelection;
    if (!selection || !selection.lines.size) return;
    if (selection.path !== diffHunks.path || selection.area !== diffHunks.area || selection.snapshot !== diffHunks.snapshot) return;
    const locator = diffHunks.support.hunks?.[selection.hunkIndex];
    if (!locator) return;
    // 方向由选择的区域决定：已暂存区域调用取消暂存通道，未暂存区域调用暂存通道。
    // 两条通道的载荷形状相同，渲染层不能自己声明方向。
    const unstage = selection.area === "staged";
    const bridge = unstage ? gitglass?.unstageDiffHunkLines : gitglass?.applyDiffHunkLines;
    if (typeof bridge !== "function") {
      setNotice({ type: "error", text: "当前环境不支持按行操作。" });
      return;
    }
    setLoading(true);
    try {
      const result = await bridge({
        path: diffHunks.path,
        snapshot: diffHunks.snapshot,
        hunk: locator,
        lines: [...selection.lines].sort((left, right) => left - right),
      });
      setFocusedOperationId(
        result?.execution?.operationId || result?.record?.operationId || null,
      );
      setNotice(hunkLineOperationNotice(result));
      // 刷新会重新读取 Diff，旧行选择随之失效；失败时也以真实状态回到可继续操作的状态。
      await refreshAll(selected);
    } finally {
      setLoading(false);
    }
  }
  async function refreshStagedOverview(options = {}) {
    const requestedRepo = options.repoPath ?? repo;
    const sequence = ++stagedOverviewSequence.current;
    setStagedOverview((current) => ({ ...current, status: "loading" }));
    try {
      const overview = await gitglass.getStagedOverview();
      // 迟到的响应：已经有更新的读取发起，或仓库在读取期间被切换。
      if (sequence !== stagedOverviewSequence.current) return;
      if (currentRepository.current !== requestedRepo) return;
      setStagedOverview({
        status: overview?.ok === false ? "error" : "ready",
        repoPath: requestedRepo,
        files: Array.isArray(overview?.files) ? overview.files : [],
        totals: overview?.totals || null,
        reason: overview?.reason || "",
      });
    } catch {
      if (sequence !== stagedOverviewSequence.current) return;
      if (currentRepository.current !== requestedRepo) return;
      setStagedOverview({ status: "error", repoPath: requestedRepo, files: [], totals: null, reason: "无法读取暂存总览。" });
      if (!options.silent) setNotice({ type: "error", text: GENERIC_GIT_FAILURE });
    }
  }
  async function forgetRecentRepository(candidate, options = {}) {
    try {
      const list = await gitglass.forgetRecentRepository(candidate);
      setRecentRepositories(Array.isArray(list) ? list : []);
      if (!options.silent) {
        setNotice({ type: "success", text: `已从最近仓库移除：${candidate}` });
      }
    } catch {
      if (!options.silent) {
        setNotice({ type: "error", text: "无法从最近仓库移除该路径。" });
      }
    }
  }
  function currentView() {
    return {
      path: repo || workspace.activePath, branch: state.branch, unavailable: !repo || !state.ok,
      changes: repo && state.ok && state.path === repo ? state.files.length : null,
      selected: selected && { path: selected.path, area: selected.area },
      historyMode, historyDraft, historyApplied, commit: historySelected?.hash,
      ledgerFilter, ledgerOpen,
    };
  }

  // Only a validated target may replace the active subtree. This also drops
  // pending plans, old diff locators, cached details and batch selections.
  async function applyOpenedRepository(result) {
    const opened = resolveRepositoryRefresh(repo, result.state, { notifyOnFailure: true });
    if (!opened.ok) {
      setNotice({ type: "error", text: opened.message });
      await refreshLedger();
      return { ok: false, message: opened.message };
    }
    if (!disposed.current) session.activate(result, currentView());
    return opened;
  }
  async function chooseRepo() {
    if (!canStartRepositoryContextOperation(loading)) return;
    setLoading(true);
    try {
      const result = await gitglass.chooseRepository();
      if (result.canceled) return;
      if (!result.ok) {
        setLedgerOpen(true);
        setLedgerFilter("background");
        setNotice({ type: "error", text: result.message || GENERIC_GIT_FAILURE });
        await refreshLedger();
        return;
      }
      await applyOpenedRepository(result);
    } catch {
      setLedgerOpen(true);
      setLedgerFilter("background");
      setNotice({ type: "error", text: GENERIC_GIT_FAILURE });
      await refreshLedger();
    } finally {
      setLoading(false);
    }
  }
  async function openRecentRepository(item, { fromTab = false } = {}) {
    if (!item?.path || !canStartRepositoryContextOperation(loading)) return;
    setLoading(true);
    try {
      const result = await gitglass.openRepository(item.path);
      if (!result?.ok) {
        if (fromTab) return { ok: false, message: result?.message || GENERIC_GIT_FAILURE };
        setLedgerOpen(true);
        setLedgerFilter("background");
        setNotice({ type: "error", text: result?.message || GENERIC_GIT_FAILURE });
        await refreshLedger();
        // 路径已在磁盘上消失：给出中文原因并把它从最近列表移除，而不是静默失败。
        if (result?.missing || item.exists === false) {
          await forgetRecentRepository(item.path, { silent: true });
        }
        return;
      }
      return await applyOpenedRepository(result);
    } catch {
      if (fromTab) return { ok: false, message: GENERIC_GIT_FAILURE };
      setLedgerOpen(true);
      setLedgerFilter("background");
      setNotice({ type: "error", text: GENERIC_GIT_FAILURE });
      await refreshLedger();
    } finally {
      setLoading(false);
    }
  }
  async function operate(action, payload = {}) {
    if (!repo || loading) return;
    setLoading(true);
    // 0.6.6-beta 验收反馈：操作不再自动弹出命令账本；成功与否由通知横幅表达，
    // 收起态的账本摘要行（最近：xx）仍然可见，需要细节时用户自己展开。
    let completed = false;
    try {
      const result = await gitglass.operate(action, payload);
      completed = Boolean(result.execution?.ok);
      setFocusedOperationId(result.execution?.operationId || null);
      setNotice(operationNotice(action, result));
      if (action === "commit" && result.commit && result.execution?.ok !== false) {
        setDrafts(previous => {
          // Git 运行期间仍允许编辑，提交成功也不能清掉刚写的下一条说明。
          if (previous.get(repo) !== payload.message) return previous;
          const next = new Map(previous);
          next.delete(repo);
          return next;
        });
      }
      await refreshAll();
    } catch {
      setNotice({
        type: "error",
        text: completed
          ? "操作已完成，但刷新失败。请核对工作区状态，避免重复执行。"
          : "无法确认操作结果，请先核对工作区状态和命令账本。",
      });
    } finally {
      setLoading(false);
    }
  }
  const tabs = useRepositoryTabs({
    session, loading, setLoading, setNotice, current: currentView(), openPath: openRecentRepository,
  });
  const showStrip = tabs.tabs.length > 1;
  const worktreesAvailable = Boolean(repo && gitglass.listWorktrees);
  function showWorktrees(branch = "") {
    if (loading || !worktreesAvailable) return;
    const trigger = document.activeElement;
    worktreeOpener.current = trigger?.closest(".branch-menu")?.querySelector("summary")
      || (paletteOpen ? paletteTriggerRef.current : trigger);
    tabs.dismiss();
    setWorktrees({ branch });
  }
  useEffect(() => {
    if (worktrees || !worktreeOpener.current) return;
    const trigger = worktreeOpener.current;
    worktreeOpener.current = null;
    if (trigger.isConnected && !trigger.disabled && trigger !== document.body) trigger.focus();
    else document.querySelector(".repository-switcher")?.focus();
  }, [worktrees]);
  useEffect(() => {
    if (reviewTool && reviewTool.repo !== repo) setReviewTool(null);
    if (review || !reviewOpener.current) return;
    const trigger = reviewOpener.current;
    reviewOpener.current = null;
    if (trigger.isConnected && !trigger.disabled) trigger.focus();
  }, [review, reviewTool, repo]);
  function openReview(opener, kind, request = null) {
    reviewOpener.current = opener;
    setReviewTool({ repo, kind, request });
  }
  function closeReview() {
    setReviewTool(null);
    refreshLedger().catch(() => {});
  }
  function historyFileTool(path, sha, oldPath, restoreHash, compact = false) {
    const image = imagePath(path);
    if (image ? !gitglass.getImageComparison : !gitglass.previewHistoryRestore || !restoreHash) return null;
    const label = image ? t("对比图片") : restoreHash === sha ? t("恢复文件") : t("恢复删除前版本");
    const request = image ? { area: "commit", sha, path, oldPath } : { sha: restoreHash, path };
    return (
      <button type="button" className={compact ? "icon-button" : "secondary-action"} disabled={loading}
        aria-haspopup="dialog" title={label} aria-label={compact ? label + " · " + path : label}
        onClick={event => openReview(event.currentTarget, image ? "image" : "restore", request)}>
        {image ? <ImageSquare size={15} aria-hidden="true" /> : <ArrowCounterClockwise size={15} aria-hidden="true" />}
        {!compact && label}
      </button>
    );
  }
  async function afterRestore(result) {
    setReviewTool(null);
    setFocusedOperationId(result.record?.operationId || null);
    setLoading(true);
    setHistoryMode(false);
    setNotice({ type: "success", text: "已恢复到工作区，暂存区未改变。" });
    try {
      await refreshAll({ path: result.path, area: "unstaged" });
    } catch {
      setNotice({ type: "error", pinned: true, text: "文件已恢复，但工作区刷新失败。请手动刷新。" });
    } finally { setLoading(false); }
  }
  async function afterCheckpoint(result) {
    reviewOpener.current = null;
    setReviewTool(null);
    setHistoryMode(false);
    setWorkspaceFocus({ repo, target: "commit" });
    setLoading(true);
    try {
      const refreshed = await refreshAll();
      if (!refreshed?.ok) throw new Error();
      setNotice(result.canContinue
        ? { type: "success", text: "已暂存所选文件。核对后提交，再回到任务审阅处理下一组。" }
        : { type: "error", pinned: true, text: "已暂存文件，但无法核对提交范围。请检查暂存区并重新建立检查点。" });
    } catch {
      setNotice({ type: "error", pinned: true, text: "已暂存文件，但工作区刷新失败。请手动刷新。" });
    } finally { setLoading(false); }
  }
  function editConflict(file, trigger) {
    conflictOpener.current = trigger;
    setConflictFile(file);
  }
  useEffect(() => {
    if (loading || conflictFile || !conflictOpener.current) return;
    const trigger = conflictOpener.current;
    conflictOpener.current = null;
    if (trigger.isConnected && !trigger.disabled) trigger.focus();
    else document.querySelector(".conflict-panel button:not(:disabled)")?.focus();
  }, [loading, conflictFile]);
  async function refreshAfterWorktree(execution, removedPath, worktreesChanged = true) {
    if (removedPath) {
      session.forgetRemoved(removedPath);
      await forgetRecentRepository(removedPath, { silent: true });
    }
    if (execution) setFocusedOperationId(execution.operationId);
    const guard = automaticRefresh.current;
    if (execution && !execution.rejected && (worktreesChanged || guard.pendingWorktreeChange)) {
      const pending = guard.pendingWorktreeChange;
      const refreshed = await refreshAll(selected);
      // This read already covered older events, not ones received during it.
      const complete = refreshed?.ok && refreshed.branchesComplete;
      if (complete && guard.pendingWorktreeChange === pending) guard.pendingWorktreeChange = null;
      return Boolean(complete);
    }
    await refreshLedger();
    return true;
  }
  function closeWorktrees(ledger = false) {
    setWorktrees(null);
    if (ledger) {
      setLedgerOpen(true);
      setLedgerFilter("all");
    }
    refreshLedger().catch(() => {});
  }
  useEffect(() => {
    if (initial.startup) return;
    const target = document.querySelector('.repository-tabs [aria-selected="true"]')
      || document.querySelector('.repository-switcher') || document.querySelector('.open-repository > .secondary-button');
    target?.focus();
  }, [initial]);
  const shortcutPlatform = navigator.userAgent;
  const commandShortcut = shortcutLabel("K", shortcutPlatform);
  const findShortcut = shortcutLabel("P", shortcutPlatform);
  const historySearchShortcut = shortcutLabel("F", shortcutPlatform);
  const ledgerShortcut = shortcutLabel("J", shortcutPlatform);
  // 合并的三份确认面（计划 / 中止 / 合并工具）与会话级弹窗同类：打开时阻断页面快捷键。
  const mergeContextOpen = Boolean(merge.mergeTask || merge.abortTask || merge.mergetoolTask);
  const modalOpen = Boolean(tabs.dialog || worktrees || conflictFile || review || recovery.task) || isBlockingContextOpen({
    paletteOpen,
    settingsOpen,
    safetyPlan,
    branchPlan,
    remotePlan,
    // 远程配置 / 检出 / 上游 / 首次推送共用同一个任务槽位：有任务就算模态上下文。
    remoteTask,
    recoveryOpen,
    cloneOpen: clone.open,
  }) || Boolean(stash.task) || mergeContextOpen || Boolean(cherry.cherryTask) || Boolean(revert.revertTask) || Boolean(rebase.rebaseTask);
  const blockingContextOpen = modalOpen || updates.open;
  // A merge/rebase in progress is state, not a transient message: keep it
  // visible until the user resolves it, even if a notice is dismissed.
  const operationBanner = state?.operation ? operationInProgressNotice(state.operation) : null;
  const recoveryBanner = recovery.live && recovery.live.kind === state?.operation
    ? { type: "error", text: state.operation === "rebase"
      ? "变基已暂停。请在工作区核对当前提交和可用的恢复操作。"
      : "遴选已暂停。请在工作区核对当前提交和可用的恢复操作。" }
    : null;
  // 遴选停在 Git 里时优先显示这次遴选的具体结局：空提交要 --skip、冲突要
  // --continue 或 --abort。仓库恢复正常后（state.operation 变空）再清除。
  // 未确认结果必须优先显示 pinned 的瞬时通知（带关闭/固定控件），不能被
  // 常驻 outcome 横幅遮住；冲突/停在操作中仍显示 outcome 横幅。
  const cherryOperationBanner =
    state?.operation === "cherry-pick" && cherry.cherryOutcomeNotice && !cherry.cherryOutcomeNotice.unconfirmed
      ? cherry.cherryOutcomeNotice
      : null;
  const revertOperationBanner =
    state?.operation === "revert" && revert.revertOutcomeNotice && !revert.revertOutcomeNotice.unconfirmed
      ? revert.revertOutcomeNotice
      : null;
  // 变基停在 Git 里时优先显示这次变基的具体结局：冲突要 --continue / --abort，
  // 空提交要 --skip。仓库恢复正常后（state.operation 变空）再清除。
  const rebaseOperationBanner =
    state?.operation === "rebase" && rebase.rebaseOutcomeNotice && !rebase.rebaseOutcomeNotice.unconfirmed
      ? rebase.rebaseOutcomeNotice
      : null;
  // 未确认结果需要用户核对，优先级高于“仓库正在进行某个操作”的常驻横幅；
  // 否则冲突/回滚状态会遮住带关闭与固定控件的提醒。
  const workspaceBanner = notice?.unconfirmed
    ? notice
    : recoveryBanner || cherryOperationBanner || revertOperationBanner || rebaseOperationBanner || operationBanner || notice;
  // 动态原因必须在渲染时按当前界面语言生成，不能把主进程返回的中文兜底文案
  // 直接塞进通知；路径、祖先路径和错误码由对应的 reason 格式化器原样保留。
  // 应用生成的参数（例如本地拒绝原因）先单独翻译，再交给前缀模板插值。
  const workspaceBannerParams = workspaceBanner?.params ? { ...workspaceBanner.params } : {};
  for (const key of workspaceBanner?.translateParams || []) {
    if (typeof workspaceBannerParams[key] === "string") {
      workspaceBannerParams[key] = t(workspaceBannerParams[key]);
    }
  }
  // 带结构化原因的通知（路径保护等）由各自领域的格式化函数生成当前语言文案：
  // 遴选 / 撤销 / 变基共用同一套「外层翻译、路径逐字保留」的约定。
  const workspaceBannerText = workspaceBanner
    ? workspaceBanner.reasonCode
      ? workspaceBanner.reasonFamily === "revert"
        ? revertReasonText(workspaceBanner)
        : workspaceBanner.reasonFamily === "rebase"
          ? rebaseReasonText(workspaceBanner)
          : cherryPickReasonText(workspaceBanner)
      : t(workspaceBanner.text, workspaceBannerParams)
    : "";
  const clearCherryOutcome = cherry.clearCherryOutcome;
  const clearRevertOutcome = revert.clearRevertOutcome;
  const clearRebaseOutcome = rebase.clearRebaseOutcome;
  const noticeWaiting = noticeHovered || noticeFocused;
  // 横幅被 ×、自动收起或被另一条通知替换时不会有对应的 mouseleave，暂停标志
  // 必须归零；但“钉住/取消钉住”只是同一个横幅换了 pinned 属性，不能清掉
  // 指针/焦点暂停，否则用户还在横幅里就会开始倒计时。
  useEffect(() => {
    const identity = noticeTimerKey(notice);
    if (identity === noticeIdentityRef.current) return;
    noticeIdentityRef.current = identity;
    setNoticeHovered(false);
    setNoticeFocused(false);
  }, [notice]);
  // 瞬时通知出现（或被新内容替换）就开始计时；文案变化会重新计满整段时间。
  // 依赖只放 notice 对象和 state.operation 原始值，并在 effect 里就地推出
  // operationBanner：`workspaceBanner` 那个对象每次渲染都是新的，放进依赖会
  // 让计时器被无限重启，6 秒永远走不完。
  useEffect(() => {
    syncNoticeTimer(noticeTimerRef.current, {
      notice,
      operationBanner: state?.operation ? operationInProgressNotice(state.operation) : null,
    });
  }, [notice, state?.operation]);
  // 悬停/聚焦暂停；离开后重新计满整段时间，所以不会"鼠标一离开就消失"。
  useEffect(() => {
    if (noticeWaiting) noticeTimerRef.current.pause();
    else noticeTimerRef.current.resume();
  }, [noticeWaiting, notice, state?.operation]);
  useEffect(() => () => noticeTimerRef.current.cancel(), []);
  // Announce the end of a merge/rebase/cherry-pick once, after the banner disappears.
  // 未确认的遴选结果优先于这条普通结束提示：用户完成 / 跳过 / 中止后 operation
  // 会变空，但提醒必须留到用户核对后主动点 ×，不能被「仓库已回到正常状态」
  // 静默覆盖。其他 merge / rebase / revert 的结束提示仍按原逻辑出现。
  useEffect(() => {
    const operation = state?.operation ?? null;
    if (operation) {
      operationNoticeRef.current = operation;
      return;
    }
    clearCherryOutcome();
    clearRevertOutcome();
    clearRebaseOutcome();
    if (operationNoticeRef.current) {
      operationNoticeRef.current = null;
      setNotice((current) => (isUnconfirmedNotice(current) ? current : operationFinishedNotice()));
    }
  }, [state?.operation, clearCherryOutcome, clearRevertOutcome, clearRebaseOutcome]);
  // 关闭提交后，模态已卸载，顶栏按钮也已恢复可用。
  // 直接恢复焦点，让被遮挡或最小化的窗口也能保留键盘位置。
  useEffect(() => {
    const previous = settingsReturnFocusRef.current;
    if (settingsOpen || !previous) return;
    settingsReturnFocusRef.current = null;
    restoreFocus(previous, settingsTriggerRef.current);
  }, [settingsOpen]);
  function openCommandPalette(trigger = document.activeElement, mode = "commands") {
    const source = trigger instanceof HTMLElement ? trigger : paletteTriggerRef.current;
    paletteReturnFocusRef.current = source?.closest("details")?.querySelector("summary") || source;
    setPalette(mode);
  }
  function revealChange({ file: entry }) {
    if (loading) return;
    const file = state.files.find(item => item.area === entry.area && item.path === entry.path);
    if (!file) return;
    setPalette(null);
    setHistoryMode(false);
    if (file.status === "conflicted") {
      setWorkspaceFocus({ repo, target: "conflict", path: file.path });
    } else setRevealArea(file.area);
    loadDiff(file);
  }
  function closeCommandPalette() {
    setPalette(null);
    const previous = paletteReturnFocusRef.current;
    requestAnimationFrame(() => restoreFocus(previous, paletteTriggerRef.current));
  }
  // 设置是原生模态：打开时记录来源控件，关闭后回到它；从命令面板进入时来源
  // 是顶栏命令按钮，因为面板本身会先卸载。
  function openSettings(trigger = document.activeElement) {
    settingsReturnFocusRef.current = trigger instanceof HTMLElement ? trigger : settingsTriggerRef.current;
    setSettingsOpen(true);
  }
  function closeSettings() {
    setSettingsOpen(false);
  }
  // 「处理冲突文件」：切回工作区并把焦点交给第一个冲突文件，键盘用户一步到位。
  const [workspaceFocus, setWorkspaceFocus] = useState(null);
  const openConflicts = useCallback(() => {
    setHistoryMode(false);
    setWorkspaceFocus({ repo, target: "conflict" });
  }, [repo, setHistoryMode]);
  // A refresh can finish between frames. Wait for the actual workspace
  // controls to mount and become enabled before moving keyboard focus.
  useEffect(() => {
    if (!workspaceFocus || loading || historyMode || modalOpen) return;
    setWorkspaceFocus(null);
    if (workspaceFocus.repo !== repo) return;
    if (workspaceFocus.target === "commit") {
      document.getElementById("commit-message")?.focus();
      return;
    }
    if (workspaceFocus.path) {
      const button = workspaceRef.current?.querySelector(".conflict-row.selected .conflict-select:not(:disabled)");
      (button?.title === workspaceFocus.path ? button : workspaceRef.current)?.focus();
      return;
    }
    const target = document.querySelector(".conflict-panel .conflict-select:not(:disabled)")
      || document.querySelector(".operation-recovery button:not(:disabled)")
      || document.querySelector(".conflict-panel .conflict-actions button:not(:disabled)")
      || document.querySelector(".operation-recovery")
      || document.querySelector('.view-tab[aria-pressed="true"]');
    target?.focus();
  }, [workspaceFocus, repo, loading, historyMode, modalOpen, workspaceRef]);
  const reviewLedgerState = useCallback(async navigate => {
    if (automaticRefresh.current.loading || currentRepository.current !== repo) return;
    setLoading(true);
    try {
      await refreshAllRef.current?.();
      if (navigate && currentRepository.current === repo) {
        setLedgerOpen(false);
        openConflicts();
      }
    } catch {
      setNotice({ type: "error", text: "无法读取冲突状态，请刷新后重试。" });
    } finally {
      setLoading(false);
    }
  }, [repo, openConflicts]);
  const pendingMerge = merge.conflicts.mergeInProgress;
  const hasConflicts = merge.conflicts.unmergedCount > 0;
  const ledgerRecovery = useMemo(() => ({
    repo, active: conflictEntry || pendingMerge, conflicts: hasConflicts,
    review: reviewLedgerState,
  }), [repo, conflictEntry, pendingMerge, hasConflicts, reviewLedgerState]);
  // 计划取代右栏详情，返回后原来的按钮会重新挂载。
  const historyReturnTarget = useRef(null);
  const historyActionButtons = useRef({});
  function cancelHistoryPlan(name, cancel) {
    historyReturnTarget.current = historyMode ? name : null;
    cancel();
  }
  useEffect(() => {
    const name = historyReturnTarget.current;
    if (!name || loading) return;
    historyReturnTarget.current = null;
    const button = historyActionButtons.current[name];
    if (historyMode && button) {
      const actions = button.closest("details");
      if (actions) actions.open = true;
      button.focus();
    }
  }, [historyMode, loading, cherry.cherryTask, revert.revertTask, rebase.rebaseTask]);

  function escapeCurrentContext() {
    if (worktrees || conflictFile || review || recovery.task) return; // The native dialog owns Escape, including its busy state.
    if (tabs.dialog) { tabs.dismiss(); return; }
    if (settingsOpen) { closeSettings(); return; }
    if (stash.task) { stash.cancel(); return; }
    if (cherry.cherryTask) { cancelHistoryPlan("cherry", cherry.cancelCherryPick); return; }
    if (revert.revertTask) { cancelHistoryPlan("revert", revert.cancelRevert); return; }
    if (rebase.rebaseTask) { cancelHistoryPlan("rebase", rebase.cancelRebase); return; }
    if (safetyPlan) { setSafetyPlan(null); return; }
    if (branchPlan) { setBranchPlan(null); return; }
    if (remotePlan) { setRemotePlan(null); return; }
    if (remoteTask) { setRemoteTask(null); return; }
    // 合并计划 / 中止确认 / 合并工具确认：Esc 只关闭确认面，绝不发起 Git 命令。
    if (merge.cancelMergeContexts()) return;
    if (recoveryOpen) { setRecoveryOpen(false); return; }
    // 历史模式自己决定 Esc 的三段语义（关 Diff → 丢草稿 → 还原筛选 → 退出模式）。
    handleEscape();
  }
  // 全局快捷键。订阅每次渲染重建、不写依赖数组：处理器用到的函数（operate /
  // escapeCurrentContext / 打开面板）与状态都是本次渲染的最新闭包，比维护一份
  // 永远少一项的依赖表更可靠，也不会出现"旧闭包读到旧仓库"的问题。
  useEffect(() => {
    const onKeyDown = (event) => {
      const action = resolveShortcut(event, {
        paletteOpen,
        settingsOpen,
        hasRepository: Boolean(repo),
        blockingContextOpen,
        historyMode,
        loading,
        hasStaged: !commitPaused && staged.length > 0,
        hasMessage: Boolean(message.trim()),
      });
      if (!action) return;
      event.preventDefault();
      if (action === "next-tab") tabs.cycle(1);
      else if (action === "previous-tab") tabs.cycle(-1);
      else if (action === "close-tab") tabs.requestClose(repo || workspace.activePath);
      else if (action === "reopen-tab") tabs.reopen();
      else if (action === "find-change") openCommandPalette(document.activeElement, "files");
      else if (action === "open-palette") openCommandPalette(document.activeElement);
      else if (action === "close-palette") closeCommandPalette();
      else if (action === "focus-history-search") {
        historySearchRef.current?.focus();
        historySearchRef.current?.select();
      } else if (action === "toggle-ledger") setLedgerOpen((value) => !value);
      else if (action === "commit") operate("commit", { message });
      else if (action === "escape") escapeCurrentContext();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });
  // 命令面板的条目由纯函数生成：`run` 闭包住 App 里最新的动作，
  // 所以不放进 useMemo（放进去了依赖也每帧都变，白算一次）。
  const paletteCommands = buildPaletteCommands({
    availability: {
      ...commandAvailability({
        hasRepository: Boolean(repo),
        loading,
        historyMode,
        selectedArea: selectedConflict ? undefined : selected?.area,
      }),
      // 合并只依赖「有没有仓库」；冲突条目只在索引确实有未合并项时可用。
      mergeBranch: !repo
        ? { available: false, reason: t("请先打开仓库。") }
        : loading
          ? { available: false, reason: t("正在执行其他操作。") }
          : { available: true, reason: "" },
      conflicts: loading
        ? { available: false, reason: t("正在执行其他操作。") }
        : conflictEntry
          ? { available: true, reason: "" }
          : { available: false, reason: t("当前没有冲突文件。") },
    },
    hasRepository: Boolean(repo),
    loading,
    ledgerOpen,
    selected,
    watcherActive,
    commandShortcut,
    ledgerShortcut,
    historySearchShortcut,
    actions: {
      chooseRepo,
      openClone: clone.start,
      openStashSave: stash.openSave,
      refreshFromUser,
      setHistoryMode,
      setLedgerOpen,
      operate,
      startMerge: merge.startMerge,
      openConflicts,
      openSettings: () => openSettings(paletteTriggerRef.current),
      openEditor: () => openSelectedInEditor(),
      focusHistorySearch: () => {
        historySearchRef.current?.focus();
        historySearchRef.current?.select();
      },
    },
  });
  const githubAvailable = Boolean(repo && gitglass.getGitHubStatus);
  function openGitHub(opener) {
    openReview(opener, "github", watchedRun);
    if (watchedRun?.finished) setWatchedRun(null);
  }
  if (githubAvailable) {
    paletteCommands.push({
      id: "github", opensDialog: true, label: t("GitHub 协作"), keywords: "拉取请求 审查 工作流 发布 pull request pr ci release actions",
      available: !loading, reason: "", run: () => openGitHub(paletteTriggerRef.current),
    });
  }
  const checkpointAvailable = Boolean(repo && gitglass.getCheckpoint);
  const checkpointLabel = t(checkpointActive ? "审阅任务改动" : "任务检查点");
  if (checkpointAvailable) {
    paletteCommands.push({
      id: "checkpoint", opensDialog: true, label: checkpointLabel, keywords: "任务 检查点 AI 审阅 分组 提交 checkpoint review group",
      available: !loading, reason: "", run: () => openReview(paletteTriggerRef.current, "checkpoint"),
    });
  }
  if (repo) {
    paletteCommands.push({
      id: "find-change", opensDialog: true, label: t("查找改动文件"), keywords: "查找 路径 暂存 变更 search change file path",
      available: !loading, reason: "", shortcut: findShortcut,
      run: () => setPalette("files"),
    });
  }
  if (worktreesAvailable) {
    paletteCommands.push({
      id: "worktrees", opensDialog: true, label: t("管理工作树"), keywords: "新建 打开 工作树 分支 worktree branch checkout",
      available: !loading, reason: "", run: () => showWorktrees(),
    });
  }
  const diagnosticsAvailable = Boolean(repo && gitglass.predictionBranches);
  if (diagnosticsAvailable) {
    paletteCommands.push({
      id: "diagnostics", opensDialog: true, label: t("仓库诊断"), keywords: "合并 预测 冲突 二分 排查 大文件 子模块 diagnostics merge conflict bisect lfs submodules",
      available: !loading, reason: "", run: () => openReview(paletteTriggerRef.current, "diagnostics"),
    });
  }
  if (tabs.tabs.length) {
    paletteCommands.push({
      id: "workspace-tabs", opensDialog: true, label: t("切换仓库标签"), keywords: "仓库 标签 切换 repository tabs switch",
      available: !loading, reason: "", run: tabs.show,
    });
  }
  if (tabs.lastClosed) {
    paletteCommands.push({
      id: "reopen-tab", label: t("重新打开标签"), keywords: "恢复 仓库 标签 reopen tab",
      available: !loading, reason: "", shortcut: "Ctrl Shift T", run: tabs.reopen,
    });
  }
  function executePaletteCommand(command) {
    if (!command.available) return;
    // 对话框自己接管焦点，避免在过渡时把焦点抢回顶栏。
    if (command.opensDialog) setPalette(null);
    else closeCommandPalette();
    command.run();
  }
  const hunkActions = diffHunks
      ? {
          direction: diffHunks.area === "staged" ? "unstage" : "stage",
          hunks: diffHunks.support?.hunks || [],
          enabled: Boolean(diffHunks.support?.ok) && !loading,
          reason: diffHunks.support?.reason || "",
          onApply: applyHunkSelection,
        }
      : null;
  // 按行选择对两个区域都开放：未暂存区域表达「暂存所选行」，已暂存区域表达
  // 「取消暂存所选行」。两者都要求主进程确认过这个块可以按行操作，并且目标是
  // 普通文件（符号链接只保留整块/整文件入口）；选择必须来自当前 Diff 的快照。
  const lineActions =
    hunkActions && diffHunks?.support?.ok && diffHunks?.lineSupport?.ok
      ? {
          direction: diffHunks.area === "staged" ? "unstage" : "stage",
          selection:
            lineSelection &&
            lineSelection.path === diffHunks.path &&
            lineSelection.area === diffHunks.area &&
            lineSelection.snapshot === diffHunks.snapshot
              ? lineSelection
              : null,
          hunks: hunkActions.hunks,
          enabled: !loading,
          onBegin: beginLineSelection,
          onToggle: toggleLineSelection,
          onCancel: cancelLineSelection,
          onApply: applyLineSelection,
        }
      : null;
  const inspector = cherry.cherryTask ? (
    <CherryPickContext
      task={cherry.cherryTask}
      loading={loading}
      onPrepare={cherry.prepareCherryPick}
      onConfirm={cherry.confirmCherryPick}
      onCancel={() => cancelHistoryPlan("cherry", cherry.cancelCherryPick)}
    />
  ) : revert.revertTask ? (
    <RevertContext
      task={revert.revertTask}
      loading={loading}
      onPrepare={revert.prepareRevert}
      onConfirm={revert.confirmRevert}
      onCancel={() => cancelHistoryPlan("revert", revert.cancelRevert)}
    />
  ) : rebase.rebaseTask ? (
    <RebaseContext
      task={rebase.rebaseTask}
      loading={loading}
      preparing={rebase.rebasePreparing}
      onMove={(index, delta) => rebase.adjustRebase(moveRebaseEntry(rebase.rebaseTask?.order, index, delta))}
      onToggleFixup={(index) => rebase.adjustRebase(toggleRebaseFixup(rebase.rebaseTask?.order, index))}
      onPrepare={() => rebase.prepareRebase({ reload: true })}
      onConfirm={rebase.confirmRebase}
      onCancel={() => cancelHistoryPlan("rebase", rebase.cancelRebase)}
    />
  ) : safetyPlan ? (
    <SafetyContext
      plan={safetyPlan}
      acknowledgement={acknowledgement}
      onAcknowledgement={setAcknowledgement}
      loading={loading}
      onConfirm={confirmSafety}
      onCancel={() => setSafetyPlan(null)}
    />
  ) : branchPlan ? (
    <BranchContext
      plan={branchPlan}
      loading={loading}
      onConfirm={confirmBranch}
      onCancel={() => setBranchPlan(null)}
    />
  ) : remotePlan ? (
    <RemotePlanContext
      plan={remotePlan}
      loading={loading}
      onConfirm={confirmRemote}
      onCancel={() => setRemotePlan(null)}
    />
  ) : remoteTask ? (
    <RemoteTaskContext
      task={remoteTask}
      loading={loading}
      onField={updateRemoteForm}
      onLocalName={updateRemoteLocalName}
      onPrepare={reprepareRemoteTask}
      onConfirm={remoteTask.kind === "config" ? confirmRemoteConfig : confirmRemoteTask}
      onCancel={() => setRemoteTask(null)}
    />
  ) : merge.mergeTask ? (
    <MergeTaskContext
      task={merge.mergeTask}
      branch={state.branch}
      loading={loading}
      onRef={merge.selectMergeRef}
      onPrepare={merge.prepareMerge}
      onConfirm={merge.confirmMerge}
      onCancel={() => merge.setMergeTask(null)}
    />
  ) : merge.abortTask ? (
    <MergeAbortContext
      task={merge.abortTask}
      loading={loading}
      onConfirm={merge.confirmAbort}
      onCancel={() => merge.setAbortTask(null)}
    />
  ) : merge.mergetoolTask ? (
    <MergetoolContext
      task={merge.mergetoolTask}
      loading={loading}
      onConfirm={merge.confirmMergetool}
      onCancel={() => merge.setMergetoolTask(null)}
    />
  ) : recoveryOpen ? (
    <RecoveryContext
      entries={reflogEntries}
      reason={reflogReason}
      loading={loading}
      onRescue={requestRescue}
      onClose={() => setRecoveryOpen(false)}
    />
  ) : stash.task ? (
    stash.task.kind === "apply" ? (
      <StashApplyContext
        task={stash.task}
        loading={loading}
        onRestoreIndex={stash.setRestoreIndex}
        onPrepare={stash.reprepareApply}
        onConfirm={stash.confirmApply}
        onCancel={stash.cancel}
      />
    ) : (
      <StashSaveContext
        task={stash.task}
        loading={loading}
        onField={stash.updateSaveForm}
        onPrepare={stash.prepareSave}
        onConfirm={stash.confirmSave}
        onCancel={stash.cancel}
      />
    )
  ) : !repo ? (
    <NoRepositoryGuide loading={loading} onOpen={chooseRepo} onClone={clone.start} />
  ) : (
    <>
      {/* 右栏固定两段：上「当前文件」（只影响这一个文件），下「创建提交」（影响整个暂存区）。
          文件区与提交区之间只用一条细线分隔，动作预览各自跟随上下文。 */}
      {selected ? (
        selectedConflict ? (
          <section className="inspector-flow current-file">
            <div className="section-label"><h2>{t("冲突文件")}</h2></div>
            <h3 className="conflict-path" dir="auto">{selected.path}</h3>
            <p className="inspector-hint">{t("先核对两侧内容。写入结果后，标记已处理会暂存此文件。")}</p>
            {gitglass.readConflict && (
              <button type="button" className="primary-action" disabled={loading || merge.conflicts.truncated}
                aria-haspopup="dialog" onClick={event => editConflict(selected, event.currentTarget)}>{t("编辑冲突")}</button>
            )}
          </section>
        ) : <FileInspector
          file={selected}
          label={fileLabel(selected.path)}
          stagedCount={staged.length}
          loading={loading}
          preview={stagePreview}
          onStage={(file) =>
            operate(file.area === "staged" ? "unstage" : "stage", {
              path: file.path,
            })
          }
          onDiscard={canDiscard ? requestDiscard : null}
        />
      ) : (
        <section className="inspector-flow current-file current-file-empty">
          <div className="section-label">
            <h2>{t("当前文件")}</h2>
          </div>
          <p className="inspector-hint">{t("从左侧文件列表选择文件后，这里显示它的暂存与丢弃动作。")}</p>
        </section>
      )}
      <CommitInspector
        paused={commitPaused}
        staged={staged}
        unstaged={unstaged}
        message={message}
        loading={loading}
        onMessage={setMessage}
        onOperate={operate}
        preview={commitPreview}
        platform={shortcutPlatform}
        overview={stagedOverview}
        currentRepo={repo}
        overviewOpen={stagedOverviewOpen}
        onToggleOverview={(next) => {
          setStagedOverviewOpen(next);
          // 展开时按需读取一次；收起后不再跟随刷新。
          if (next) refreshStagedOverview({ repoPath: repo });
        }}
        onOpenStagedFile={(file) => loadDiff({ path: file.path, area: "staged" })}
      />
    </>
  );
  return (
    <I18nProvider language={language.effectiveLanguage}>
    <main
      className={`app-shell ${ledgerOpen ? "ledger-open" : "ledger-closed"} ${isDarwin ? "platform-darwin" : ""} ${workspaceBanner ? "has-banner" : ""} ${showStrip ? "has-tabs" : ""}`}
    >
      <a className="skip-link" href="#workspace-main">
        {t("跳至主工作区")}
      </a>
      {/* 顶栏三组：左「品牌 / 仓库 / 分支 / 改动」，中「工作区 / 历史审查」，右动作区。
          当前视图用蓝色下划线与 aria-pressed 同时表达；1240px 以下先把文字标签折成图标。 */}
      <header className="topbar">
        <div className="topbar-group topbar-left">
          <div className="brand">
            <BrandMark size={20} />
            <h1>GitGlass</h1>
            <span className="topbar-divider" aria-hidden="true" />
            {tabs.tabs.length || tabs.lastClosed ? (
              <button type="button" className="repository-switcher" disabled={loading || blockingContextOpen}
                onClick={tabs.show} aria-label={t("切换仓库标签")} aria-haspopup="dialog"
                title={[repo, t("切换仓库标签")].filter(Boolean).join("\n")}>
                <strong title={repo || ""}>{repo ? basename(repo) : t("未打开仓库")}</strong>
                <CaretDown size={12} />
              </button>
            ) : <strong>{t("未打开仓库")}</strong>}
          </div>
          <div className="top-state">
            {repo && (
              <BranchMenu key={repo} branch={state.branch} onAction={() => setHistoryMode(false)}>
                <section className="branch-list">
                  <div className="section-label">
                    <span>{t("本地分支")}</span>
                    <b>{branches.length}</b>
                    {worktreesAvailable && (
                      <button type="button" className="worktree-launch" data-worktrees disabled={loading || blockingContextOpen}
                        aria-haspopup="dialog" onClick={() => showWorktrees()}>
                        <GitFork size={14} />{t("管理工作树")}
                      </button>
                    )}
                  </div>
                  {branches.map((branch) => {
                    const current =
                      branchName(branch) === state.branch || branch.current;
                    return (
                      <div className="branch-item" key={branchName(branch)}>
                        <button
                          type="button"
                          className={`branch-row ${current ? "current" : ""}`}
                          data-worktrees={branch.occupied || undefined}
                          title={branch.occupied ? t("在工作树中查看 {branch}", { branch: branchName(branch) }) : undefined}
                          onClick={() => branch.occupied ? showWorktrees(branchName(branch)) : requestSwitch(branch)}
                          disabled={loading || (branch.occupied && (!worktreesAvailable || blockingContextOpen))}
                        >
                          <GitBranch size={14} />
                          <code title={branchName(branch)}>{branchName(branch)}</code>
                          {current && <span>{t("当前")}</span>}
                          {branch.occupied && <span>{t("在其他工作树")}</span>}
                        </button>
                        {!current && !branch.occupied && (
                          <button
                            type="button"
                            className="branch-delete"
                            aria-label={t("删除已合并分支 {branch}", { branch: branchName(branch) })}
                            title={t("删除已合并分支")}
                            onClick={() =>
                              requestDeleteMergedBranch(branchName(branch))
                            }
                            disabled={loading}
                          >
                            <Trash size={14} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                  <div className="branch-create">
                    <input
                      name="branch-name"
                      autoComplete="off"
                      value={newBranch}
                      onChange={(event) => setNewBranch(event.target.value)}
                      placeholder={t("新分支名称")}
                      aria-label={t("新分支名称")}
                    />
                    <button
                      type="button"
                      className="secondary-action"
                      disabled={!newBranch.trim() || loading}
                      onClick={() => requestSwitch(newBranch, true)}
                    >
                      {t("创建")}
                    </button>
                  </div>
                </section>
                <section className="merge-entry" aria-label={t("合并")}>
                  <div className="section-label">
                    <span>{t("合并")}</span>
                  </div>
                  <button
                    type="button"
                    className="secondary-action merge-action"
                    aria-label={t("合并分支")}
                    title={t("合并分支（先查看计划，不会立即执行）")}
                    disabled={loading}
                    onClick={merge.startMerge}
                  >
                    <GitMerge size={15} aria-hidden="true" />
                    {t("合并分支")}
                  </button>
                </section>
                <SidebarRemote
                  remote={remote}
                  branches={remoteBranches}
                  loading={loading}
                  onAddRemote={() => openRemoteConfig("add")}
                  onEditRemote={(entry) => openRemoteConfig("set-url", entry)}
                  onCheckout={(entry) => requestCheckoutRemote(entry.full)}
                  onSetUpstream={(entry) => requestSetUpstream(entry.full)}
                  onFirstPush={requestFirstPush}
                />
              </BranchMenu>
            )}
            <SyncButtons
              hasRepo={Boolean(repo)}
              remote={remote}
              dirty={state.files.length > 0}
              loading={loading}
              lastFetch={lastFetch}
              onFetch={fetchRemote}
              onPush={remote?.upstream ? pushRemote : requestFirstPush}
              onPull={pullRemote}
              onAction={() => setHistoryMode(false)}
            >
              {githubAvailable && (
                <GitHubLauncher api={gitglass} watch={watchedRun} onWatch={setWatchedRun}
                  disabled={loading || blockingContextOpen} onOpen={openGitHub} dialogOpen={modalOpen} />
              )}
            </SyncButtons>
            <span className={`top-changes ${state.files.length ? "dirty" : "clean"}`}>
              {repo
                ? state.files.length
                  ? state.files.length === 1 ? t("1 个改动") : t("{count} 个改动", { count: state.files.length })
                  : t("工作区干净")
                : t("等待仓库")}
            </span>
          </div>
        </div>
        <nav className="view-switch" aria-label={t("视图")}>
          <button
            type="button"
            className="view-tab"
            onClick={() => setHistoryMode(false)}
            aria-label={t("工作区")}
            title={t("工作区")}
            aria-pressed={!historyMode}
          >
            <File size={15} aria-hidden="true" />
            <span className="view-tab-label">{t("工作区")}</span>
          </button>
          <button
            type="button"
            className="view-tab"
            ref={historyTabRef}
            onClick={() => setHistoryMode(true)}
            aria-label={t("历史审查")}
            title={t("历史审查")}
            aria-pressed={historyMode}
          >
            <GitCommit size={15} aria-hidden="true" />
            <span className="view-tab-label">{t("历史审查")}</span>
          </button>
        </nav>
        <div className="topbar-group top-actions">
          <UpdateButton updates={updates} disabled={modalOpen} />
          {diagnosticsAvailable && (
            <button type="button" className="icon-button" data-diagnostics aria-label={t("仓库诊断")} title={t("仓库诊断")}
              aria-haspopup="dialog" disabled={loading || blockingContextOpen} onClick={event => openReview(event.currentTarget, "diagnostics")}>
              <Stethoscope size={17} />
            </button>
          )}
          <button
            type="button"
            className="icon-button settings-trigger"
            ref={settingsTriggerRef}
            aria-label={t("设置")}
            title={t("设置")}
            aria-haspopup="dialog"
            disabled={blockingContextOpen}
            onClick={(event) => openSettings(event.currentTarget)}
          >
            <GearSix size={16} />
          </button>
          <button
            type="button"
            className="toolbar-button command-trigger"
            ref={paletteTriggerRef}
            onClick={(event) => openCommandPalette(event.currentTarget)}
            aria-label={t("命令面板")}
            title={t("命令面板（{shortcut}）", { shortcut: commandShortcut })}
            aria-haspopup="dialog"
            aria-keyshortcuts={isDarwin ? "Meta+K" : "Control+K"}
            disabled={loading || blockingContextOpen}
          >
            <MagnifyingGlass size={15} />
            <span className="top-action-label">{t("命令")}</span>
            <kbd aria-hidden="true">{commandShortcut}</kbd>
          </button>
          <button
            type="button"
            className="toolbar-button"
            aria-label={t("恢复")}
            title={t("恢复")}
            disabled={!repo || loading}
            onClick={openRecovery}
          >
            <ArrowCounterClockwise size={15} />
            <span className="top-action-label">{t("恢复")}</span>
          </button>
          {conflictEntry && (
            <button
              type="button"
              className="toolbar-button conflict-entry"
              aria-label={t(recoveryOnly ? "查看待处理操作" : "处理冲突文件")}
              title={t(recoveryOnly ? "查看待处理操作" : "查看并解决冲突文件")}
              disabled={loading}
              onClick={openConflicts}
            >
              <WarningCircle size={15} />
              <span className="top-action-label">{t(recoveryOnly ? "待恢复" : "冲突")}</span>
            </button>
          )}
          <span className="topbar-divider" aria-hidden="true" />
          <div className="open-repository">
            <button type="button" className="secondary-button" onClick={chooseRepo} aria-label={t("打开仓库")} title={t("打开仓库")} disabled={loading || blockingContextOpen}>
              <FolderOpen size={15} />
              <span className="top-action-label">{t("打开仓库")}</span>
            </button>
            <RecentRepositoriesMenu
              repositories={recentRepositories}
              currentPath={repo}
              disabled={loading || blockingContextOpen}
              onOpen={openRecentRepository}
              onForget={forgetRecentRepository}
            />
          </div>
          {/* 「克隆仓库」与「打开仓库」是同一组入口：首屏、顶栏与命令面板都指向它。 */}
          <button
            type="button"
            className="secondary-button"
            onClick={clone.start}
            aria-label={t("克隆仓库")}
            title={t("从远程地址克隆仓库")}
            disabled={loading || blockingContextOpen}
          >
            <CloudArrowDown size={15} />
            <span className="top-action-label">{t("克隆")}</span>
          </button>
        </div>
      </header>
      {showStrip && (
        <RepositoryTabs manager={tabs} disabled={loading || blockingContextOpen} onOpen={chooseRepo}>
          {worktreesAvailable && (
            <button type="button" className="worktree-launch" disabled={loading || blockingContextOpen}
              onClick={() => showWorktrees()} aria-haspopup="dialog" title={t("管理工作树")}>
              <GitFork size={15} />{t("工作树")}
            </button>
          )}
        </RepositoryTabs>
      )}
      {workspaceBanner && (
        <div
          className={`app-notice ${workspaceBanner.type}`}
          role="status"
          aria-live="polite"
          onMouseEnter={() => setNoticeHovered(true)}
          onMouseLeave={() => setNoticeHovered(false)}
          onFocus={() => setNoticeFocused(true)}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setNoticeFocused(false);
          }}
        >
          {workspaceBanner.type === "success" ? (
            <CheckCircle size={15} weight="fill" />
          ) : (
            <WarningCircle size={15} weight="fill" />
          )}
          <span>{workspaceBannerText}</span>
          {(!operationBanner || isUnconfirmedNotice(notice)) && (
            <>
              <button
                type="button"
                className="app-notice-pin"
                aria-pressed={Boolean(notice?.pinned)}
                title={notice?.pinned ? t("取消钉住：恢复自动收起") : t("钉住提示：不再自动收起（默认 {seconds} 秒后收起）", { seconds: AUTO_DISMISS_MS / 1000 })}
                onClick={() => setNotice((current) => (current ? { ...current, pinned: !current.pinned } : current))}
              >
                {notice?.pinned ? t("已钉住") : t("钉住")}
              </button>
              <button type="button" className="app-notice-dismiss" onClick={() => setNotice(null)} aria-label={t("关闭提示")}>×</button>
            </>
          )}
        </div>
      )}
      {historyMode ? <div ref={workspaceRef} id="workspace-main" className="workspace history-workspace" style={{ "--left-panel-width": `${panelWidths.left}px`, "--right-panel-width": `${panelWidths.right}px` }} tabIndex="-1">
        <aside className="status-panel">
          <div className="panel-heading history-branch-heading">
            <h2>{t("历史审查")}</h2>
            {gitglass.compareBranches && (
              <button type="button" aria-haspopup="dialog" className="secondary-action" disabled={!repo || loading}
                onClick={event => openReview(event.currentTarget, "branches")}>
                <ArrowsLeftRight size={15} />{t("比较分支")}
              </button>
            )}
          </div>
          <HistoryFilters
            draft={historyDraft}
            branches={branches}
            currentBranch={state.branch}
            selectedFile={selected}
            loading={loading}
            dirty={historyFiltersDirty}
            applied={Boolean(historyApplied)}
            onChange={(field, value) => updateDraft(field, value)}
            onApply={() => applyHistoryFilters()}
            onReset={() => applyHistoryFilters(undefined, true)}
            onUseSelected={() => applySelectedFile(selected)}
          />
          <HistoryRefs
            head={refsHead}
            refs={refs}
            reason={refsReason}
            loading={refsLoading}
            truncated={refsTruncated}
            notice={refNotice}
            activeHash={historySelected?.hash || ""}
            onSelect={selectHistoryRef}
          />
          <section className="branch-list compare-panel">
            <div className="section-label"><span>{t("双提交比较")}</span></div>
            <p className="selection-line">
              {t("基准")} {historyCompare.base ? (
                <>
                  <code>{historyCompare.base.shortHash}</code>
                  <span className="selection-subject" title={historyCompare.base.subject}>{historyCompare.base.subject}</span>
                </>
              ) : t("未选择")}
            </p>
            <p className="selection-line">
              {t("对比")} {historyCompare.target ? (
                <>
                  <code>{historyCompare.target.shortHash}</code>
                  <span className="selection-subject" title={historyCompare.target.subject}>{historyCompare.target.subject}</span>
                </>
              ) : t("未选择")}
            </p>
            {historyCompare.base && historyCompare.target && (
              <>
                <p className="compare-direction">
                  {t("比较方向：")}<code>{historyCompare.base.shortHash}</code> → <code>{historyCompare.target.shortHash}</code>{t("（基准 → 对比）")}
                </p>
                <div className="compare-actions">
                  <button
                    type="button"
                    className="secondary-action"
                    aria-label={t("交换基准提交与对比提交")}
                    title={t("交换基准提交与对比提交")}
                    onClick={swapCompare}
                  >
                    <ArrowsLeftRight size={14} aria-hidden="true" />
                    {t("交换")}
                  </button>
                  <button type="button" className="secondary-action" onClick={readCompare} disabled={loading}>
                    {t("读取比较")}
                  </button>
                </div>
              </>
            )}
            {(historyCompare.base || historyCompare.target) && (
              <button
                type="button"
                className="text-action"
                aria-label={t("清除比较选择")}
                title={t("清除比较选择")}
                onClick={() => { clearCompare(); historySearchRef.current?.focus(); }}
              >
                {t("清除比较选择")}
              </button>
            )}
          </section>
        </aside>
        <PanelSplitter side="left" value={panelWidths.left} limits={getPanelLimits("left")} onPointerDown={startPanelResize} onDoubleClick={resetPanelWidth} onKeyDown={resizePanelWithKeyboard} />
        <section className="main-panel">
          <div className="main-toolbar">
            <div>
              <h2>{t(historyTitle)}</h2>
              {/* 副标题已由 hook 只翻译模板；路径、提交标题与 SHA 原样显示。 */}
              <span title={historySubtitle}>{historySubtitle}</span>
            </div>
            {historyResult?.sourceHash && historyFileTool(historyResult.path, historyResult.sourceHash, historyResult.oldPath, historyResult.restoreHash)}
            {historyResult?.path && (
              <button
                type="button"
                className="secondary-action"
                aria-label={t("在编辑器中打开当前文件")}
                title={openEditorTitle}
                onClick={openHistoryInEditor}
                disabled={editorOpening}
              >
                <ArrowSquareOut size={14} aria-hidden="true" />
                {t("打开")}
              </button>
            )}
            {(historyResult?.record || historyBlame?.record) && (
              <button
                type="button"
                className="icon-button"
                aria-label={t("复制真实 Git 命令")}
                title={t("复制真实 Git 命令")}
                onClick={() => navigator.clipboard?.writeText((historyResult?.record || historyBlame?.record)?.displayCommand || "")}
              >
                <Copy size={15} aria-hidden="true" />
              </button>
            )}
            {(historyResult || historyBlame) && (
              <button
                type="button"
                className="secondary-action"
                aria-label={historyBlame ? t("返回提交详情") : t("返回提交列表")}
                title={historyBlame ? t("返回提交详情") : t("返回提交列表")}
                onClick={dismissResult}
              >
                {historyBlame ? t("返回提交详情") : t("返回列表")}
              </button>
            )}
          </div>
          <div className="main-content"><div className="history-notice" role="status" aria-live="polite">{t(historyNotice)}</div>
            <div className="history-view">
              {historyResult ? (
                <HistoryResult result={historyResult} onBack={dismissResult} />
              ) : historyBlame ? (
                <HistoryBlame blame={historyBlame} onSelectCommit={viewBlameCommit} onBack={dismissResult} />
              ) : (
                <div className="history-browser">
                  {!historyFile && (
                    <>
                      <HistorySearch
                        value={historyDraft.keyword}
                        onSearchCode={repo && gitglass.searchHistoryCode ? event => openReview(event.currentTarget, "code") : null}
                        onChange={(keyword) => updateDraft("keyword", keyword)}
                        onSubmit={() => applyHistoryFilters()}
                        inputRef={historySearchRef}
                        total={commits.length}
                        shortcut={historySearchShortcut}
                        loading={loading}
                      />
                      {historyApplied && <p className="history-filter-summary" aria-live="polite">{t("已应用：")}{historyApplied.keyword && <code>{t("关键词：")}{historyApplied.keyword}</code>}{historyApplied.author && <code>{t("作者：")}{historyApplied.author}</code>}{historyApplied.branch && <code>{t("分支：")}{historyApplied.branch}</code>}{historyApplied.filePath && <code>{t("文件：")}{historyApplied.filePath}</code>}</p>}
                    </>
                  )}
                  <div className="commit-list">
                    {!historyFile && (
                      <HistoryGraphNotice
                        graph={historyGraph}
                        available={graphAvailable}
                        fileFiltered={Boolean(historyApplied?.filePath)}
                        loading={loading}
                      />
                    )}
                    {selectedOutsideList && !historyFile && (
                      <div className="history-selection-note" role="status">
                        {t("当前选中的提交不在本页 {count} 条历史中；右侧详情来自按完整 ID 的只读读取。", { count: commits.length })}
                      </div>
                    )}
                    {!repo ? (
                      <div className="history-empty"><p>{t("打开仓库后可查看提交历史。")}</p></div>
                    ) : loading && !commits.length && !historyFile ? (
                      <div className="history-empty"><p>{t("正在读取提交历史…")}</p></div>
                    ) : historyFile ? (
                      (historyFile.entries || []).length ? (
                        historyFile.entries.map((entry) => (
                          <CommitRow
                            key={entry.hash}
                            commit={entry}
                            selected={false}
                            onSelect={() => openFileEntryDiff(entry)}
                            busy={loading}
                          />
                        ))
                      ) : (
                        <div className="history-empty">
                          <p>{t("此文件没有可读取的历史提交。")}</p>
                          {historyFile.reason && <span>{t(historyFile.reason)}</span>}
                        </div>
                      )
                    ) : !commits.length && historyApplied ? (
                      <div className="history-empty">
                        <MagnifyingGlass size={22} aria-hidden="true" />
                        <p role="status">{t(commitsReason || "当前筛选条件下没有匹配的提交。")}</p>
                        <span>{t("可以调整条件后再次应用，或重置筛选查看最近提交。")}</span>
                        <button type="button" className="secondary-action" onClick={() => applyHistoryFilters(undefined, true)} disabled={loading}>
                          {t("重置筛选")}
                        </button>
                      </div>
                    ) : commitsReason ? (
                      <div className="history-empty"><p>{t(commitsReason)}</p></div>
                    ) : (
                      commits.map((commit) => (
                        <CommitRow
                          key={commit.hash}
                          commit={commit}
                          graph={graphAvailable ? historyGraphRows.get(commit.hash) : null}
                          selected={historySelected?.hash === commit.hash}
                          compareRole={
                            historyCompare.base?.hash === commit.hash
                              ? "base"
                              : historyCompare.target?.hash === commit.hash
                                ? "target"
                                : null
                          }
                          onSelect={() => selectHistoryCommit(commit)}
                          onCompare={() => pinCompare(commit)}
                          // Once a commit/ref is selected, another row click is a
                          // navigation intent: it must be able to cancel a slow
                          // detail or Diff read instead of being disabled by it.
                          busy={loading && !historySelected}
                        />
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>
        <PanelSplitter side="right" value={panelWidths.right} limits={getPanelLimits("right")} onPointerDown={startPanelResize} onDoubleClick={resetPanelWidth} onKeyDown={resizePanelWithKeyboard} />
        <aside className="context-panel">
          {cherry.cherryTask ? (
            <CherryPickContext
              task={cherry.cherryTask}
              loading={loading}
              onPrepare={cherry.prepareCherryPick}
              onConfirm={cherry.confirmCherryPick}
              onCancel={() => cancelHistoryPlan("cherry", cherry.cancelCherryPick)}
            />
          ) : revert.revertTask ? (
            <RevertContext
              task={revert.revertTask}
              loading={loading}
              onPrepare={revert.prepareRevert}
              onConfirm={revert.confirmRevert}
              onCancel={() => cancelHistoryPlan("revert", revert.cancelRevert)}
            />
          ) : rebase.rebaseTask ? (
            <RebaseContext
              task={rebase.rebaseTask}
              loading={loading}
              preparing={rebase.rebasePreparing}
              onMove={(index, delta) => rebase.adjustRebase(moveRebaseEntry(rebase.rebaseTask?.order, index, delta))}
              onToggleFixup={(index) => rebase.adjustRebase(toggleRebaseFixup(rebase.rebaseTask?.order, index))}
              onPrepare={() => rebase.prepareRebase({ reload: true })}
              onConfirm={rebase.confirmRebase}
              onCancel={() => cancelHistoryPlan("rebase", rebase.cancelRebase)}
            />
          ) : historyFile ? (
            <div className="inspector-flow">
              <div className="inspector-heading"><span>{t("文件历史")}</span><h2 title={historyFile.path}>{historyFile.path}</h2></div>
              <button type="button" className="text-action" onClick={dismissResult}>
                {t("返回提交详情")}
              </button>
            </div>
          ) : historySelected ? (
            <div className="inspector-flow commit-inspector" key={historySelected.hash}>
              <div className="commit-overview">
                <h2 title={detailSubject}>{detailSubject}</h2>
                <div className="commit-byline">
                  <span title={detailAuthor}>{detailAuthor || "—"}</span>
                  <time title={fullLocalTime(detailTime)}>{relativeTime(detailTime)}</time>
                </div>
              </div>
              <div className="commit-identifiers">
                <code title={historySelected.hash}>{historySelected.shortHash}</code>
                <CopyButton value={historySelected.hash} label={t("复制完整 SHA")} />
              </div>
              <details className="commit-info">
                <summary>{t("提交详情")}<CaretDown size={13} aria-hidden="true" /></summary>
                <dl className="file-facts">
                  <div>
                    <dt>{t("完整 SHA")}</dt>
                    <dd>
                      <code title={historySelected.hash}>{historySelected.hash}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>{t("父提交")}</dt>
                    <dd className="parent-list">
                      {historySelected.parents?.length ? (
                        historySelected.parents.map((parent) => (
                          <button
                            type="button"
                            className="parent-link"
                            key={parent}
                            title={t("查看父提交 {hash}", { hash: parent })}
                            aria-label={t("查看父提交 {hash}", { hash: parent })}
                            onClick={() => viewParentCommit(parent)}
                          >
                            <code>{parent.slice(0, 7)}</code>
                          </button>
                        ))
                      ) : (
                        <span className="initial-commit">{t("初始提交（没有父提交）")}</span>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("作者")}</dt>
                    <dd title={detailAuthor}>{detailAuthor || "—"}</dd>
                  </div>
                  <div>
                    <dt>{t("邮箱")}</dt>
                    <dd title={detailEmail}>{detailEmail || "—"}</dd>
                  </div>
                  <div>
                    <dt>{t("时间")}</dt>
                    <dd className="commit-time">
                      <span className="full-time" title={fullLocalTime(detailTime)}>{fullLocalTime(detailTime)}</span>
                    </dd>
                  </div>
                </dl>
                <div className="commit-message-block">
                  <span className="section-label">{t("完整提交说明")}</span>
                  <pre className="commit-message">{historyDetail?.message || detailSubject}</pre>
                </div>
              </details>
              <div className="commit-tools">
                <button type="button" className="secondary-button" onClick={readHistoryDiff} disabled={loading}>
                  {t("查看完整 Diff")}
                </button>
                <details className="commit-more">
                  <summary>{t("更多操作")}<CaretDown size={13} aria-hidden="true" /></summary>
                  <button
                    type="button"
                    className="text-action"
                    ref={node => { historyActionButtons.current.cherry = node; }}
                    onClick={() => cherry.requestCherryPick(historySelected)}
                    disabled={loading}
                    title={t("把这个提交遴选到当前分支（先预览，不会立即执行）")}
                  >
                    <GitCommit size={15} aria-hidden="true" />
                    {t("遴选此提交")}
                  </button>
                  <button
                    type="button"
                    className="text-action"
                    ref={node => { historyActionButtons.current.revert = node; }}
                    onClick={() => revert.requestRevert(historySelected)}
                    disabled={loading}
                    title={t("撤销这个提交在当前分支上的变更（先预览，不会立即执行）")}
                  >
                    <ArrowCounterClockwise size={15} aria-hidden="true" />
                    {t("撤销此提交")}
                  </button>
                  <button
                    type="button"
                    className="text-action"
                    ref={node => { historyActionButtons.current.rebase = node; }}
                    onClick={() => rebase.requestRebase(historySelected)}
                    disabled={loading}
                    title={t("改写所选基点之后的提交（先预览，不会立即执行）")}
                  >
                    <ArrowsDownUp size={15} aria-hidden="true" />
                    {t("交互式变基")}
                  </button>
                </details>
              </div>
              <section className="history-files">
                <div className="commit-stats" role="group" aria-label={t("变更统计")}>
                  <h3>{historyDetail?.filesChanged == null ? t("改动文件")
                    : historyDetail.filesChanged === 1 ? t("变更文件 1") : t("变更文件 {count}", { count: historyDetail.filesChanged })}</h3>
                  {historyDetail?.insertions != null && (
                    <span className="stat-chip added" title={t("新增 +{count}", { count: historyDetail.insertions })}>+{historyDetail.insertions}</span>
                  )}
                  {historyDetail?.deletions != null && (
                    <span className="stat-chip deleted" title={t("删除 −{count}", { count: historyDetail.deletions })}>−{historyDetail.deletions}</span>
                  )}
                </div>
                {historyDetail?.changedFiles?.length ? (
                  historyDetail.changedFiles.map((file) => {
                    const kind = changeOf(file.status);
                    return (
                      <div className="history-file-row" key={`${file.status}-${file.path}`}>
                        <button
                          type="button"
                          className="history-file"
                          title={t("查看 {path} 在此提交中的 Diff", { path: file.path })}
                          onClick={() => openCommitFileDiff(file)}
                          disabled={loading}
                        >
                          <span className={`file-kind-tag ${kind}`} title={t(titleFor[kind])}>
                            {changeKindLetter[kind]} <span className="visually-hidden">{t(titleFor[kind])}</span>
                          </span>
                          <code>{file.path}</code>
                        </button>
                        <div className="history-file-actions">
                          {historyFileTool(file.path, historySelected.hash, file.oldPath,
                            kind === "deleted" ? historySelected.parents?.[0] : historySelected.hash, true)}
                          <button
                            type="button"
                            className="icon-button"
                            aria-label={t("查看 {path} 的文件历史", { path: file.path })}
                            title={t("查看 {path} 的文件历史", { path: file.path })}
                            onClick={() => openFileHistory(file.path)}
                            disabled={loading}
                          >
                            <GitCommit size={14} aria-hidden="true" />
                          </button>
                          {/* 逐行历史是导航入口：读取中再点别的文件会取消旧视图，
                              所以这里不随 loading 禁用。 */}
                          <button
                            type="button"
                            className="icon-button"
                            aria-label={t("查看 {path} 在提交 {hash} 中的逐行历史", { path: file.path, hash: historySelected.shortHash })}
                            title={t("查看 {path} 在提交 {hash} 中的逐行历史", { path: file.path, hash: historySelected.shortHash })}
                            onClick={() => openFileBlame(historySelected, file.path)}
                          >
                            <ListNumbers size={14} aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <p className="inspector-copy">{loading
                    ? t("正在读取改动文件…")
                    : historyDetail?.changedFilesTruncated
                      ? t("改动文件列表已截断，未显示不完整的路径。")
                      : t("没有读取到改动文件。")}</p>
                )}
              </section>
            </div>
          ) : (
            <div className="inspector-flow history-selection-hint">
              <h2>{t("选择一个提交")}</h2>
            </div>
          )}
        </aside>
      </div> : <div ref={workspaceRef} id="workspace-main" className="workspace" style={{ "--left-panel-width": `${panelWidths.left}px`, "--right-panel-width": `${panelWidths.right}px` }} tabIndex="-1">
        <aside className="status-panel">
          <div className="panel-heading change-heading">
            <h2>{t("工作区")}</h2>
            {repo && <button type="button" className="text-action change-finder" disabled={loading || blockingContextOpen}
              aria-label={t("查找改动文件")} aria-keyshortcuts={isDarwin ? "Meta+P" : "Control+P"} aria-haspopup="dialog"
              title={t("查找改动文件（{shortcut}）", { shortcut: findShortcut })}
              onClick={event => openCommandPalette(event.currentTarget, "files")}>
              <MagnifyingGlass size={15} aria-hidden="true" /><span>{t("查找")}</span>
              <kbd aria-hidden="true">{findShortcut}</kbd>
            </button>}
            {checkpointAvailable && (
              <button type="button" className="text-action checkpoint-launch" data-active={checkpointActive || undefined}
                aria-label={checkpointLabel} title={checkpointLabel}
                disabled={loading || blockingContextOpen} aria-haspopup="dialog" onClick={event => openReview(event.currentTarget, "checkpoint")}>
                <BookmarkSimple weight={checkpointActive ? "fill" : "regular"} size={15} />
                <span>{checkpointLabel}</span>
              </button>
            )}
          </div>
          {repo ? (
            <>
              {/* 索引里有未合并项时它排在最前：冲突要先处理，其余列表照旧。 */}
              <ConflictPanel
                conflicts={merge.conflicts}
                message={merge.conflictMessage}
                selectedPath={selected?.path || ""}
                loading={loading}
                onSelect={merge.selectConflict}
                onResolve={merge.resolveConflict}
                onEdit={gitglass.readConflict ? editConflict : null}
                onRecover={gitglass.prepareRecovery ? recovery.preview : null}
                onMergetool={merge.requestMergetool}
                onContinue={merge.continueMerge}
                onAbort={merge.requestAbort}
              />
              {state.files.length > 0 && <>
                <FileSection
                  title={t("未暂存改动")}
                  files={unstaged}
                  reveal={revealArea === "unstaged"} onRevealed={() => setRevealArea(null)}
                  emptyText={t("没有未暂存的改动。")}
                  selected={selected}
                  onSelect={loadDiff}
                  onStage={(file) => operate("stage", { path: file.path })}
                  toolbar={showBatch && ((visibleFiles, paged) => (
                    <BatchStageToolbar
                      paged={paged}
                      total={visibleFiles.length}
                      checked={checkedForStaging}
                      loading={loading}
                      onSelectAll={() => selectUnstagedFiles(visibleFiles)}
                      onClear={clearStageSelection}
                      onStageSelected={() =>
                        operate("stageSelected", {
                          paths: checkedForStaging.map((file) => file.path),
                        })
                      }
                    />
                  ))}
                  checkable={showBatch}
                  isChecked={(file) =>
                    stageSelection.has(stageSelectionKey(file.area, file.path))
                  }
                  onToggleCheck={toggleStageSelection}
                  busy={loading}
                />
                <FileSection
                  title={t("已暂存改动")}
                  files={staged}
                  reveal={revealArea === "staged"} onRevealed={() => setRevealArea(null)}
                  emptyText={t("没有已暂存的改动。")}
                  selected={selected}
                  onSelect={loadDiff}
                  onStage={(file) => operate("unstage", { path: file.path })}
                  busy={loading}
                />
              </>}
              {!state.files.length && (
                <div className="clean-state">
                  <CheckCircle size={17} weight="fill" />
                  {t("工作区干净，没有待暂存的改动。")}
                </div>
              )}
              <details className="stash-drawer" key={repo}>
                <summary><CaretDown size={13} />{t("搁置改动")} <b>{stash.entries.length}</b></summary>
                <p>{t("把未完成的改动临时保存到本地，稍后再应用。")}</p>
                <StashSection
                  entries={stash.entries}
                  listReason={stash.listReason}
                  truncated={stash.truncated}
                  selectedId={stash.selectedId}
                  loading={loading}
                  onSelect={stash.select}
                  onApply={stash.openApply}
                  onSave={stash.openSave}
                  onRefresh={stash.refresh}
                />
              </details>
            </>
          ) : (
            <div className="empty-repo">
              <FolderOpen size={24} />
              <p>{t("打开本地 Git 仓库")}</p>
              <span>{t("查看改动、历史与真实命令记录。")}</span>
              <button
                type="button"
                className="primary-button"
                onClick={chooseRepo}
                disabled={loading}
              >
                {t("打开仓库")}
              </button>
              <button
                type="button"
                className="secondary-action"
                onClick={clone.start}
                disabled={loading}
              >
                <CloudArrowDown size={15} />
                {t("克隆仓库")}
              </button>
            </div>
          )}
        </aside>
        <PanelSplitter side="left" value={panelWidths.left} limits={getPanelLimits("left")} onPointerDown={startPanelResize} onDoubleClick={resetPanelWidth} onKeyDown={resizePanelWithKeyboard} />
        <section className="main-panel">
          {/* 中央只保留一条标题：面包屑承载路径，右侧是「未暂存 / 已暂存差异」与文件状态。
              「文件差异」作为可访问标题保留给读屏，不再重复显示在视觉层。 */}
          <div className="main-toolbar diff-title">
            <h2 className="visually-hidden">{t("文件差异")}</h2>
            {selected ? (
              <>
                <PathBreadcrumb path={selected.path} className="diff-title-path" />
                <div className="diff-title-meta">
                  <span className={selected.area === "staged" ? "staged-diff-label" : ""}>
                    {selectedConflict ? t("冲突差异") : previewingNew ? t("未跟踪文件预览") : selected.area === "staged" ? t("已暂存差异") : t("未暂存差异")}
                  </span>
                  <span className={`file-kind ${selected.status}`}>
                    {selectedConflict ? t("未合并") : t(titleFor[selected.status])}
                  </span>
                </div>
                {!selectedConflict && imagePath(selected.path) && gitglass.getImageComparison && (
                  <button type="button" className="secondary-action diff-open-button" aria-haspopup="dialog"
                    title={t("对比图片")} disabled={loading}
                    onClick={event => openReview(event.currentTarget, "image", {
                      path: selected.path, area: selected.area, oldPath: selected.oldPath,
                    })}>
                    <ImageSquare size={15} aria-hidden="true" />{t("对比图片")}
                  </button>
                )}
                <button
                  type="button"
                  className="secondary-action diff-open-button"
                  onClick={() => openSelectedInEditor()}
                  disabled={editorOpening}
                  title={openEditorTitle}
                  aria-label={t("在编辑器中打开当前文件")}
                >
                  <ArrowSquareOut size={14} aria-hidden="true" />
                  {t("打开")}
                </button>
              </>
            ) : (
              <span className="diff-title-empty">{t("未选择文件")}</span>
            )}
          </div>
          {selected ? (
            <div className="diff-view">
              {diffMessage ? (
                <div className="diff-empty" role="status" aria-live="polite">
                  <p>{t(diffMessage)}</p>
                </div>
              ) : (
                <DiffContent diff={diff} titlePath={selected.path} hunkActions={hunkActions} lineActions={lineActions} onOpenLine={editor.supportsLine && !previewingNew ? openSelectedInEditor : null} />
              )}
            </div>
          ) : (
            <WorkspaceEmptyState hasRepo={Boolean(repo)} hasChanges={staged.length + unstaged.length > 0}
              onHistory={() => {
                setHistoryMode(true);
                historyTabRef.current?.focus();
              }} />
          )}
        </section>
        <PanelSplitter side="right" value={panelWidths.right} limits={getPanelLimits("right")} onPointerDown={startPanelResize} onDoubleClick={resetPanelWidth} onKeyDown={resizePanelWithKeyboard} />
        <aside className="context-panel">{inspector}</aside>
      </div>}
      <CommandLedger
        recovery={ledgerRecovery}
        recoveryDisabled={loading || modalOpen}
        open={ledgerOpen}
        onToggle={toggleLedger}
        onOpen={openLedgerAt}
        latestRecord={glanceRecord}
        filter={ledgerFilter}
        onFilter={changeLedgerFilter}
        counts={ledgerCounts}
        totalRecords={records.length}
        groups={ledgerGroups}
        shortcut={ledgerShortcut}
      />
      {updates.open && (
        <UpdateDialog
          updates={updates}
          blockedReason={loading ? "Git 操作尚未完成，请完成后再更新。" : modalOpen ? "请先完成或关闭当前操作。" : ""}
          hasDraft={Boolean(message)}
          problem={workspace.updateProblem}
          clearRecovery={session.clearUpdateRecovery}
          draftWarning={[...drafts].some(([path, draft]) => draft && path !== repo && (workspace.mode !== "protected" || !workspace.paths.includes(path)))}
          onInstall={() => updates.install({ commitMessage: message, historyMode })}
        />
      )}
      {paletteOpen && (
        <CommandPalette key={palette}
          files={palette === "files" ? state.files : null}
          commands={paletteCommands}
          platform={shortcutPlatform}
          onClose={closeCommandPalette}
          onExecute={palette === "files" ? revealChange : executePaletteCommand}
        />
      )}
      {settingsOpen && (
        <SettingsDialog
          session={gitglass.setWorkspaceRestore ? session : null}
          language={language.language}
          languageReady={language.ready}
          onLanguageRetry={language.reload}
          appearance={appearance.appearance}
          appearanceReady={appearance.ready}
          onAppearanceRetry={appearance.reload}
          saving={appearance.saving}
          languageSaving={language.saving}
          error={appearance.error}
          languageError={language.error}
          onLanguageChange={language.update}
          onChange={appearance.update}
          onLanguageReset={language.reset}
          onReset={appearance.reset}
          editor={editor.editor}
          editorAvailability={editor.availability}
          editorSaving={editor.saving}
          editorChoosing={editor.choosing}
          editorReady={editor.ready}
          onEditorRetry={editor.reload}
          editorError={editor.error}
          onEditorKind={editor.changeKind}
          onChooseEditorProgram={editor.chooseProgram}
          onResetEditor={editor.reset}
          diffReading={diffReading.diffReading}
          diffReadingSaving={diffReading.saving}
          diffReadingReady={diffReading.ready}
          diffReadingError={diffReading.error}
          onDiffReadingChange={diffReading.update}
          onDiffReadingReset={diffReading.reset}
          onDiffReadingRetry={diffReading.reload}
          onClose={closeSettings}
        />
      )}
      {tabs.dialog && (
        <RepositoryPicker manager={tabs} onOpen={chooseRepo}>
          {worktreesAvailable && (
            <button type="button" className="secondary-button" onClick={() => showWorktrees()} aria-haspopup="dialog">
              <GitFork size={15} />{t("管理工作树")}
            </button>
          )}
        </RepositoryPicker>
      )}
      {recovery.task && (
        <RecoveryDialog task={recovery.task} busy={loading} onClose={recovery.close} onConfirm={recovery.confirm} />
      )}
      {review?.kind === "github" && (
        <GitHubDialog api={gitglass} initialRun={review.request} watch={watchedRun} onWatch={setWatchedRun} onClose={closeReview} />
      )}
      {review?.kind === "checkpoint" && (
        <CheckpointDialog api={gitglass} branch={state.branch} onClose={closeReview}
          onActive={setCheckpointActive} onStaged={afterCheckpoint} />
      )}
      {review?.kind === "diagnostics" && (
        <DiagnosticsDialog api={gitglass} commits={commits} drafts={drafts} onClose={closeReview} onRefresh={refreshAfterWorktree} />
      )}
      {review?.kind === "code" && (
        <HistoryCodeSearch api={gitglass} initialPath={historyApplied?.filePath || ""} onClose={closeReview}
          onOpen={hash => {
            closeReview();
            selectHistoryRef({ commit: hash, shortName: hash.slice(0, 7), fullName: hash, status: "" }, { code: true });
          }} />
      )}
      {review?.kind === "image" && (
        <ImageComparison api={gitglass} request={review.request} onClose={closeReview} />
      )}
      {review?.kind === "restore" && (
        <HistoryRestore api={gitglass} request={review.request} onClose={closeReview} onRestored={afterRestore} />
      )}
      {review?.kind === "branches" && (
        <BranchComparison key={repo} api={gitglass} refs={refs} loading={refsLoading}
          truncated={refsTruncated} reason={refsReason} refresh={refreshHistoryRefs}
          onClose={closeReview} />
      )}
      {conflictFile && (
        <ConflictEditor key={conflictFile.path} api={gitglass} path={conflictFile.path}
          onClose={() => {
            setConflictFile(null);
            refreshLedger().catch(() => {});
          }}
          onWrite={async result => {
            setFocusedOperationId(result.record?.operationId || null);
            if (result.ok) {
              conflictOpener.current = conflictOpener.current?.closest(".conflict-row")?.querySelector(".conflict-resolve")
                || conflictOpener.current;
              merge.reportConflict({ type: "success", text: "结果已写入工作区。核对后点击「标记已处理」暂存文件。" });
              setConflictFile(null);
              setLoading(true);
              try { await refreshAll({ path: result.path, area: "unstaged" }); }
              finally { setLoading(false); }
            } else await refreshLedger();
          }} />
      )}
      {worktrees && (
        <WorktreeDialog api={gitglass} branch={worktrees.branch} drafts={drafts} onOpen={applyOpenedRepository}
          onRefresh={refreshAfterWorktree} onClose={closeWorktrees} />
      )}
      {clone.open && (
        <CloneRepositoryDialog
          draft={clone.draft}
          planned={clone.planned}
          error={clone.error}
          running={clone.running}
          loading={loading}
          onField={clone.updateField}
          onChooseTarget={clone.chooseTarget}
          onPrepare={clone.prepare}
          onConfirm={clone.confirm}
          onClose={clone.close}
        />
      )}
    </main>
    </I18nProvider>
  );
}

// 生产环境里 index.html 一定有 #root；import 时的守卫只是让测试可以直接 import
// 本模块（挂载到自己的容器里），不会顺带渲染一个真实应用的第二个实例。
const rootElement = document.getElementById("root");
if (rootElement) createRoot(rootElement).render(<App />);
