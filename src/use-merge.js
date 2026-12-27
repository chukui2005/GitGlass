import { useEffect, useRef, useState } from "react";
import {
  conflictStageNotice,
  mergeAbortNotice,
  mergeContinueNotice,
  mergeNotice,
  mergetoolNotice,
} from "./user-notices.js";

// 合并与冲突域：发起合并、读取未合并索引、继续 / 中止，以及调用用户配置的合并工具。
//
// 两件事在这里始终分开：
//   - 「有没有冲突」来自主进程读取的真实索引（repo:conflicts），与谁制造冲突无关；
//   - 「是否正在合并」来自 MERGE_HEAD，只有它为真时「继续」与「中止」才可用。
// 计划仍然只住在一个槽位里（mergeTask / abortTask / mergetoolTask），Esc 与「返回」各只有
// 一条路径，执行时回传主进程下发的 operationId。

const MERGE_ERROR = "无法预览这次合并，请查看命令账本。";
const ABORT_ERROR = "无法预览这次中止，请查看命令账本。";
const MERGETOOL_ERROR = "无法预览合并工具，请查看命令账本。";

const KIND_LABELS = { local: "分支", remote: "远程跟踪", tag: "标签" };

/** @param {unknown} value */
const asText = (value) => (typeof value === "string" ? value : "");

/** 空冲突视图：没有打开仓库、读取失败或尚未读取时都用它。 */
const EMPTY_CONFLICTS = Object.freeze({
  status: "idle",
  repoPath: null,
  files: [],
  unmergedCount: 0,
  mergeInProgress: false,
  mergeHead: "",
  operation: null,
  recovery: null,
  truncated: false,
  availability: { continue: false, abort: false, mergetool: false },
  reason: "",
});

/**
 * @typedef {object} MergeTask
 * @property {Array<{ full: string, short: string, kind: string, commit: string }>} targets
 * @property {boolean} refsTruncated
 * @property {string} refsReason
 * @property {string} ref
 * @property {any} plan
 * @property {boolean} blocked
 * @property {string} reason
 * @property {any} preview
 */

/**
 * @typedef {object} UseMergeOptions
 * @property {any} gitglass preload 暴露的桥；测试里换成假桥。
 * @property {string | null} repo
 * @property {string} branch 当前分支（用于排除「合并到自己」）。
 * @property {boolean} loading
 * @property {(value: boolean) => void} setLoading
 * @property {(cycle?: string) => Promise<void>} refreshLedger
 * @property {() => Promise<unknown>} refreshAll
 * @property {(notice: { type: string, text: string }) => void} setNotice
 * @property {(tab?: "user" | "background") => void} presetLedger
 * @property {(operationId: string | null) => void} setFocusedOperationId
 * @property {(file: { path: string, area: string }) => unknown} [onSelectFile]
 */

/**
 * 合并与冲突领域状态。
 * @param {UseMergeOptions} options
 */
export function useMerge({
  gitglass,
  repo,
  branch,
  loading,
  setLoading,
  refreshLedger,
  refreshAll,
  setNotice,
  presetLedger,
  setFocusedOperationId,
  onSelectFile,
}) {
  const [conflicts, setConflicts] = useState(/** @type {any} */ (EMPTY_CONFLICTS));
  // 合并进行中时顶栏横幅显示的是「仓库正在进行合并」，瞬时通知会被它盖住；冲突相关的
  // 反馈因此落在冲突视图里（同一个短句，只在面板可见时出现一次）。
  const [conflictMessage, setConflictMessage] = useState(/** @type {{ type: string, text: string } | null} */ (null));
  const [mergeTask, setMergeTask] = useState(/** @type {MergeTask | null} */ (null));
  const [abortTask, setAbortTask] = useState(/** @type {any} */ (null));
  const [mergetoolTask, setMergetoolTask] = useState(/** @type {any} */ (null));
  // 冲突读取的序号 + 发起读取时的仓库：迟到的响应不能覆盖新状态，也不能跨仓库。
  const conflictSequence = useRef(0);
  const currentRepository = useRef(/** @type {string | null} */ (null));
  useEffect(() => {
    currentRepository.current = repo;
  }, [repo]);

  /**
   * 读取真实索引与合并状态。整体刷新（启动、操作后、外部 Git 变化、切库）都会调用它，
   * 所以冲突面板永远来自 Git 的实际状态。
   * @param {{ repoPath?: string | null }} [options]
   */
  async function refreshConflicts(options = {}) {
    const requestedRepo = options.repoPath ?? repo;
    const sequence = ++conflictSequence.current;
    if (!requestedRepo) {
      setConflicts(EMPTY_CONFLICTS);
      return;
    }
    try {
      const view = await gitglass.getConflicts?.();
      // 迟到的响应：已经有更新的读取发起，或仓库已经切换（切库时 resetMerge 会推进序号，
      // 这里再用「已知的当前仓库」兜一道）。
      if (sequence !== conflictSequence.current) return;
      if (currentRepository.current && currentRepository.current !== requestedRepo) return;
      if (!view) {
        setConflicts({ ...EMPTY_CONFLICTS, status: "error", repoPath: requestedRepo, reason: "无法读取冲突状态，请刷新后重试。" });
        return;
      }
      const files = Array.isArray(view.files) ? view.files : [];
      // 冲突视图不再有任何内容时，上一条短句也一起清掉，避免它留给下一次冲突。
      if (!files.length && view.mergeInProgress !== true && !view.recovery) setConflictMessage(null);
      setConflicts({
        status: view.ok === false ? "error" : "ready",
        repoPath: requestedRepo,
        files,
        unmergedCount: Number.isSafeInteger(view.unmergedCount) ? view.unmergedCount : 0,
        mergeInProgress: view.mergeInProgress === true,
        mergeHead: asText(view.mergeHead),
        operation: view.operation || null,
        recovery: view.recovery || null,
        truncated: view.truncated === true,
        availability: {
          continue: view.availability?.continue === true,
          abort: view.availability?.abort === true,
          mergetool: view.availability?.mergetool === true,
        },
        reason: asText(view.reason),
      });
    } catch {
      if (sequence !== conflictSequence.current) return;
      if (currentRepository.current && currentRepository.current !== requestedRepo) return;
      setConflicts({ ...EMPTY_CONFLICTS, status: "error", repoPath: requestedRepo, reason: "无法读取冲突状态，请刷新后重试。" });
    }
  }

  /** 切库 / 仓库失效时调用：冲突视图与三份计划一起作废。 */
  function resetMerge() {
    conflictSequence.current += 1;
    setConflicts(EMPTY_CONFLICTS);
    setConflictMessage(null);
    setMergeTask(null);
    setAbortTask(null);
    setMergetoolTask(null);
  }

  /**
   * 冲突相关的反馈：面板可见时写进面板（顶栏横幅此时显示的是合并进行中），
   * 否则走常规通知横幅。两边都只出现一次同一句话。
   * @param {{ type: string, text: string }} notice
   */
  function reportConflict(notice) {
    const panelVisible = conflicts.mergeInProgress === true || conflicts.files.length > 0 || conflicts.recovery;
    if (panelVisible) setConflictMessage(notice);
    else setNotice(notice);
  }

  /** 关闭任何打开着的合并确认面；返回是否真的关掉了，供 Esc 判断。 */
  function cancelMergeContexts() {
    if (!mergeTask && !abortTask && !mergetoolTask) return false;
    setMergeTask(null);
    setAbortTask(null);
    setMergetoolTask(null);
    return true;
  }

  // ---------------------------------------------------------------- 发起合并

  /** 「合并」入口：只读取引用，不生成计划、不执行命令。 */
  async function startMerge() {
    if (!repo || loading) return;
    setLoading(true);
    try {
      const refs = await gitglass.getRefs?.();
      const rows = Array.isArray(refs?.refs) ? refs.refs : [];
      const currentRef = branch ? `refs/heads/${branch}` : "";
      const targets = rows
        .filter((entry) => entry?.commit && (entry.kind === "local" || entry.kind === "remote" || entry.kind === "tag"))
        .filter((entry) => entry.fullName !== currentRef)
        .map((entry) => ({
          full: asText(entry.fullName),
          short: asText(entry.shortName),
          kind: KIND_LABELS[entry.kind] ? entry.kind : "local",
          commit: asText(entry.commit),
        }))
        .filter((entry) => entry.full);
      setMergeTask({
        targets,
        refsTruncated: refs?.truncated === true,
        refsReason: refs?.ok === false ? asText(refs?.reason) || "无法读取分支与标签，请刷新后重试。" : "",
        ref: "",
        plan: null,
        blocked: false,
        reason: "",
        preview: null,
      });
      await refreshLedger();
    } catch {
      setMergeTask({ targets: [], refsTruncated: false, refsReason: MERGE_ERROR, ref: "", plan: null, blocked: false, reason: "", preview: null });
    } finally {
      setLoading(false);
    }
  }

  /** 换目标即作废旧计划：界面上的选择和已预览的命令必须始终一致。 */
  function selectMergeRef(ref) {
    setMergeTask((task) => (task ? { ...task, ref: asText(ref), plan: null, blocked: false, reason: "", preview: null } : task));
  }

  async function prepareMerge() {
    const task = mergeTask;
    if (!task || loading || !task.ref) return;
    setLoading(true);
    try {
      const result = await gitglass.prepareMerge({ ref: task.ref });
      await refreshLedger();
      setMergeTask((current) =>
        current && current.ref === task.ref
          ? {
              ...current,
              plan: result?.plan || null,
              blocked: !result?.ok,
              reason: result?.ok ? "" : asText(result?.reason) || MERGE_ERROR,
              preview: result?.ok ? result.preview || null : null,
            }
          : current,
      );
    } catch {
      setMergeTask((current) => (current ? { ...current, plan: null, blocked: true, reason: MERGE_ERROR } : current));
    } finally {
      setLoading(false);
    }
  }

  async function confirmMerge() {
    const task = mergeTask;
    if (!task?.plan || loading) return;
    setLoading(true);
    presetLedger();
    try {
      const result = await gitglass.executeMerge({ ref: task.ref }, task.plan.operationId);
      setFocusedOperationId(result?.execution?.operationId || task.plan.operationId || null);
      // 冲突结局交给冲突视图；其余结局（已是最新 / 快进 / 合并提交）走常规横幅。
      if (result?.outcome === "conflict") setConflictMessage(mergeNotice(result));
      else reportConflict(mergeNotice(result));
      // 冲突已经交给冲突面板；其余失败保留计划并说明原因，让用户重新预览。
      if (result?.ok || result?.outcome === "conflict") setMergeTask(null);
      else setMergeTask((current) => (current ? { ...current, plan: null, blocked: Boolean(result?.blocked), reason: asText(result?.reason) || MERGE_ERROR } : current));
      await refreshAll();
    } finally {
      setLoading(false);
    }
  }

  // ---------------------------------------------------------------- 冲突文件

  /** 选中一个冲突文件：中间的 Diff 由 App 的统一读取负责。 */
  function selectConflict(file) {
    if (!file?.path) return;
    onSelectFile?.({ path: file.path, area: "unstaged" });
  }

  /** 标记已处理走现有的暂存逻辑（`git add -- <path>`），是否解决由 Git 索引决定。 */
  async function resolveConflict(file) {
    if (!repo || loading || !file?.path) return;
    setLoading(true);
    try {
      const result = await gitglass.operate("stage", { path: file.path });
      setFocusedOperationId(result?.execution?.operationId || null);
      reportConflict(conflictStageNotice(result));
      await refreshAll();
    } catch {
      reportConflict({ type: "error", text: "无法标记这个文件，请查看命令账本。" });
    } finally {
      setLoading(false);
    }
  }

  async function requestMergetool(file) {
    if (!repo || loading || !file?.path) return;
    setLoading(true);
    try {
      const result = await gitglass.prepareMergetool({ path: file.path });
      await refreshLedger();
      setMergetoolTask({
        path: file.path,
        plan: result?.plan || null,
        blocked: !result?.ok,
        reason: result?.ok ? "" : asText(result?.reason) || MERGETOOL_ERROR,
      });
    } catch {
      setMergetoolTask({ path: file.path, plan: null, blocked: true, reason: MERGETOOL_ERROR });
    } finally {
      setLoading(false);
    }
  }

  async function confirmMergetool() {
    const task = mergetoolTask;
    if (!task?.plan || loading) return;
    setLoading(true);
    presetLedger();
    try {
      const result = await gitglass.executeMergetool({ path: task.path }, task.plan.operationId);
      setFocusedOperationId(result?.execution?.operationId || task.plan.operationId || null);
      reportConflict(mergetoolNotice(result));
      setMergetoolTask(null);
      await refreshAll();
    } finally {
      setLoading(false);
    }
  }

  // ---------------------------------------------------------------- 继续与中止

  /** 「继续合并」：主进程会重新核对 MERGE_HEAD 与未合并索引，因此这里只有确认。 */
  async function continueMerge() {
    if (!repo || loading) return;
    setLoading(true);
    presetLedger();
    try {
      const result = await gitglass.continueMerge();
      setFocusedOperationId(result?.execution?.operationId || null);
      reportConflict(mergeContinueNotice(result));
      await refreshAll();
    } catch {
      reportConflict({ type: "error", text: "继续合并没有完成，请查看命令账本中的诊断信息。" });
    } finally {
      setLoading(false);
    }
  }

  async function requestAbort() {
    if (!repo || loading) return;
    setLoading(true);
    try {
      const result = await gitglass.prepareMergeAbort();
      await refreshLedger();
      setAbortTask({
        plan: result?.plan || null,
        preview: result?.preview || null,
        blocked: !result?.ok,
        reason: result?.ok ? "" : asText(result?.reason) || ABORT_ERROR,
      });
    } catch {
      setAbortTask({ plan: null, preview: null, blocked: true, reason: ABORT_ERROR });
    } finally {
      setLoading(false);
    }
  }

  async function confirmAbort() {
    const task = abortTask;
    if (!task?.plan || loading) return;
    setLoading(true);
    presetLedger();
    try {
      const result = await gitglass.executeMergeAbort(task.plan.operationId);
      setFocusedOperationId(result?.execution?.operationId || task.plan.operationId || null);
      reportConflict(mergeAbortNotice(result));
      setAbortTask(null);
      await refreshAll();
    } finally {
      setLoading(false);
    }
  }

  return {
    conflicts,
    conflictMessage,
    refreshConflicts,
    resetMerge,
    mergeTask,
    setMergeTask,
    startMerge,
    selectMergeRef,
    prepareMerge,
    confirmMerge,
    abortTask,
    setAbortTask,
    requestAbort,
    confirmAbort,
    mergetoolTask,
    setMergetoolTask,
    requestMergetool,
    confirmMergetool,
    selectConflict,
    resolveConflict,
    reportConflict,
    continueMerge,
    cancelMergeContexts,
  };
}
