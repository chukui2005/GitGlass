import { useCallback, useEffect, useRef, useState } from "react";

// Stash 域：条目列表（查看）、保存与应用两条「先预览、再执行」的流程。
//
// 渲染层只持有业务参数——说明、是否包含未跟踪文件、条目身份、是否恢复暂存状态——
// 与主进程返回的计划。执行时回传计划里的 operationId，argv 与工作目录始终留在主进程。
// 预览是一次性的：改过任一输入就丢掉计划，重新预览后才能确认。

const SAVE_ERROR = "无法预览这次 Stash 保存，请查看命令账本。";
const APPLY_ERROR = "无法预览这次 Stash 应用，请查看命令账本。";
const LIST_ERROR = "无法读取 Stash 列表，请查看命令账本。";
const SAVE_FAILED = "保存 Stash 未完成，请查看命令账本中的诊断信息。";
const APPLY_FAILED = "应用 Stash 未完成，请查看命令账本中的诊断信息。";
const CONFLICT = "应用时发生冲突：请先处理列出的文件。";

/** @param {unknown} value */
const asText = (value) => (typeof value === "string" ? value : "");

/**
 * @typedef {object} StashEntry
 * @property {string} id 完整提交 ID（身份）
 * @property {string} selector 展示用序号，例如 `stash@{0}`
 * @property {string} time 严格 ISO 时间
 * @property {string} message Git 记录的说明
 * @property {boolean} untracked 是否带未跟踪内容
 */

/**
 * @typedef {object} StashTask
 * @property {"save" | "apply"} kind
 * @property {string} [message] 保存说明
 * @property {boolean} [includeUntracked] 保存选项
 * @property {string} [id] 应用的条目身份
 * @property {boolean} [restoreIndex] 应用选项
 * @property {any} [plan] 主进程下发的计划（不是账本记录）
 * @property {boolean} blocked
 * @property {string} reason
 * @property {any} [preview] prepare 的完整返回（仓库、分支、将保存的改动、条目信息）
 * @property {{ paths: string[], reason: string } | null} [conflict] 真实冲突文件
 */

/**
 * @typedef {object} StashHookOptions
 * @property {any} gitglass preload 暴露的桥；测试里换成假桥。
 * @property {string | null} repo 当前仓库路径
 * @property {boolean} loading
 * @property {(value: boolean) => void} setLoading
 * @property {(cycle?: string) => Promise<void>} refreshLedger
 * @property {() => Promise<unknown>} refreshAll 执行成功后整体刷新
 * @property {(notice: { type: string, text: string }) => void} setNotice
 * @property {(tab?: "user" | "background") => void} presetLedger
 * @property {(operationId: string | null) => void} setFocusedOperationId
 */

/** @param {StashHookOptions} options */
export function useStash({
  gitglass,
  repo,
  loading,
  setLoading,
  refreshLedger,
  refreshAll,
  setNotice,
  presetLedger,
  setFocusedOperationId,
}) {
  const [entries, setEntries] = useState(/** @type {StashEntry[]} */ ([]));
  const [listReason, setListReason] = useState("");
  const [truncated, setTruncated] = useState(false);
  // 选中的条目身份：完整提交 ID。序号会随外部增删移动，不能当选择键。
  const [selectedId, setSelectedId] = useState("");
  const [task, setTask] = useState(/** @type {StashTask | null} */ (null));
  const repoRef = useRef(repo);
  const listSequence = useRef(0);

  /** 读取列表：迟到的响应（更晚的请求已发出、或仓库已经切换）必须丢弃。 */
  const refresh = useCallback(async (repositoryPath) => {
    // 刷新流程会把「本次刷新的仓库」传进来：首屏第一轮刷新时，repo 状态还没落到
    // 这个 hook 的 ref 上。点击刷新按钮时参数是事件对象，只认字符串。
    const repository = typeof repositoryPath === "string" && repositoryPath ? repositoryPath : repoRef.current;
    if (!repository) {
      setEntries([]);
      setTruncated(false);
      setListReason("");
      return;
    }
    const sequence = ++listSequence.current;
    try {
      const result = await gitglass.listStashes();
      if (sequence !== listSequence.current) return;
      const next = Array.isArray(result?.entries) ? result.entries : [];
      setEntries(next);
      setTruncated(result?.truncated === true);
      setListReason(result?.ok === false ? asText(result.reason) || LIST_ERROR : asText(result?.reason));
      // 条目被外部删除后，选中态与待应用的计划都不该继续指向它。
      setSelectedId((current) => (next.some((entry) => entry.id === current) ? current : ""));
    } catch {
      if (sequence !== listSequence.current) return;
      setEntries([]);
      setTruncated(false);
      setListReason(LIST_ERROR);
    }
  }, [gitglass]);

  // 仓库切换：列表清空，任何已打开的计划都作废（主进程也会按仓库复核一次）。
  // 只有「从一个仓库换到另一个仓库」才让在飞的读取失效；首屏 null → 仓库那一次不算，
  // 否则它刚发出的读取会被立刻丢掉。
  const previousRepo = useRef(repo);
  useEffect(() => {
    repoRef.current = repo;
    const previous = previousRepo.current;
    previousRepo.current = repo;
    if (!repo) {
      listSequence.current += 1;
      setEntries([]);
      setTruncated(false);
      setListReason("");
      setSelectedId("");
      setTask(null);
      return;
    }
    if (previous && previous !== repo) {
      listSequence.current += 1;
      setEntries([]);
      setTruncated(false);
      setListReason("");
      setSelectedId("");
    }
  }, [repo]);

  // 计划属于它预览时的那个仓库：切库后立即收起，避免把旧仓库的计划点出去。
  const taskRepo = asText(task?.preview?.repo);
  useEffect(() => {
    if (taskRepo && repo && taskRepo !== repo) setTask(null);
  }, [repo, taskRepo]);

  const select = useCallback((entry) => {
    setSelectedId(asText(entry?.id));
  }, []);

  const cancel = useCallback(() => {
    setTask(null);
  }, []);

  // ---------------------------------------------------------------- 保存

  const openSave = useCallback(() => {
    if (!repo || loading) return;
    setTask({ kind: "save", message: "", includeUntracked: false, plan: null, blocked: false, reason: "", preview: null });
  }, [repo, loading]);

  const updateSaveForm = useCallback((field, value) => {
    setTask((current) =>
      current && current.kind === "save"
        ? {
            ...current,
            [field]: field === "includeUntracked" ? value === true : asText(value),
            // 输入一改，之前的计划就不再对应界面上的内容。
            plan: null,
            blocked: false,
            reason: "",
            preview: null,
          }
        : current,
    );
  }, []);

  async function prepareSave() {
    const current = task;
    if (!current || current.kind !== "save" || loading) return;
    setLoading(true);
    try {
      const result = await gitglass.prepareStashSave({
        message: current.message || "",
        includeUntracked: current.includeUntracked === true,
      });
      await refreshLedger();
      setTask((active) =>
        active && active.kind === "save"
          ? {
              ...active,
              plan: result?.plan || null,
              blocked: result?.ok !== true,
              reason: result?.ok === true ? "" : asText(result?.reason) || SAVE_ERROR,
              preview: result || null,
            }
          : active,
      );
    } catch {
      setTask((active) => (active && active.kind === "save" ? { ...active, plan: null, blocked: true, reason: SAVE_ERROR } : active));
    } finally {
      setLoading(false);
    }
  }

  async function confirmSave() {
    const current = task;
    if (!current || current.kind !== "save" || !current.plan || loading) return;
    setLoading(true);
    presetLedger("user");
    try {
      const result = await gitglass.executeStashSave(
        { message: current.message || "", includeUntracked: current.includeUntracked === true },
        current.plan.operationId,
      );
      setFocusedOperationId(result?.execution?.operationId || current.plan.operationId || null);
      if (result?.ok) {
        const saved = asText(result?.message) || current.message || "";
        setNotice({ type: "success", text: saved ? `已保存 Stash：${saved}` : "已保存 Stash。" });
        setTask(null);
      } else {
        const reason = asText(result?.reason) || SAVE_FAILED;
        setNotice({ type: "error", text: reason });
        // 计划已用掉：失败后必须重新预览，界面上不留一份还能再点的计划。
        setTask((active) => (active && active.kind === "save" ? { ...active, plan: null, blocked: true, reason } : active));
      }
      await refreshAll();
    } finally {
      setLoading(false);
    }
  }

  // ---------------------------------------------------------------- 应用

  async function prepareApplyTask(id, restoreIndex) {
    if (!repo || loading) return;
    setLoading(true);
    try {
      const result = await gitglass.prepareStashApply({ id, restoreIndex });
      await refreshLedger();
      setTask((active) =>
        active && active.kind === "apply" && active.id === id
          ? {
              ...active,
              restoreIndex,
              plan: result?.plan || null,
              blocked: result?.ok !== true,
              reason: result?.ok === true ? "" : asText(result?.reason) || APPLY_ERROR,
              preview: result || null,
              conflict: null,
            }
          : active,
      );
      if (Array.isArray(result?.entries) && result.entries.length) setEntries(result.entries);
    } catch {
      setTask((active) => (active && active.kind === "apply" ? { ...active, plan: null, blocked: true, reason: APPLY_ERROR } : active));
    } finally {
      setLoading(false);
    }
  }

  /** 「应用…」：先给出真实命令的预览，应用本身不需要其他输入。 */
  async function openApply(entry) {
    if (!repo || loading || !entry?.id) return;
    setSelectedId(entry.id);
    setTask({ kind: "apply", id: entry.id, restoreIndex: false, plan: null, blocked: false, reason: "", preview: null, conflict: null });
    await prepareApplyTask(entry.id, false);
  }

  /** 「恢复暂存状态」是选项，会改变 argv：改了就重新预览。 */
  async function setRestoreIndex(next) {
    const current = task;
    if (!current || current.kind !== "apply" || loading) return;
    const restoreIndex = next === true;
    if (current.restoreIndex === restoreIndex && current.plan) return;
    setTask({ ...current, restoreIndex, plan: null, blocked: false, reason: "", conflict: null });
    await prepareApplyTask(current.id || "", restoreIndex);
  }

  async function reprepareApply() {
    const current = task;
    if (!current || current.kind !== "apply" || loading) return;
    await prepareApplyTask(current.id || "", current.restoreIndex === true);
  }

  async function confirmApply() {
    const current = task;
    if (!current || current.kind !== "apply" || !current.plan || loading) return;
    setLoading(true);
    presetLedger("user");
    try {
      const result = await gitglass.executeStashApply(
        { id: current.id, restoreIndex: current.restoreIndex === true },
        current.plan.operationId,
      );
      setFocusedOperationId(result?.execution?.operationId || current.plan.operationId || null);
      const conflictedPaths = Array.isArray(result?.conflictedPaths) ? result.conflictedPaths : [];
      if (result?.conflicted) {
        // 冲突不是「失败」而是需要用户决策的状态：面板保留真实冲突文件清单，
        // 条目仍然可读（apply 保留 Stash）。解决冲突的界面由合并那条线统一负责。
        const reason = asText(result?.reason) || CONFLICT;
        setNotice({ type: "error", text: reason });
        setTask((active) =>
          active && active.kind === "apply"
            ? { ...active, plan: null, blocked: true, reason, conflict: { paths: conflictedPaths, reason } }
            : active,
        );
      } else if (result?.ok) {
        setNotice({ type: "success", text: "已应用 Stash，条目仍然保留。" });
        setTask(null);
      } else {
        const reason = asText(result?.reason) || APPLY_FAILED;
        setNotice({ type: "error", text: reason });
        setTask((active) => (active && active.kind === "apply" ? { ...active, plan: null, blocked: true, reason } : active));
      }
      await refreshAll();
    } finally {
      setLoading(false);
    }
  }

  return {
    entries,
    listReason,
    truncated,
    selectedId,
    select,
    task,
    cancel,
    refresh,
    openSave,
    updateSaveForm,
    prepareSave,
    confirmSave,
    openApply,
    setRestoreIndex,
    reprepareApply,
    confirmApply,
  };
}
