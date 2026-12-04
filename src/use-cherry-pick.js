import { useCallback, useEffect, useRef, useState } from "react";
import { cherryPickNotice } from "./user-notices.js";

// 遴选单个提交（cherry-pick）的渲染层状态。
//
// 和合并一样，这里只保存「预览 → 确认」两步的计划槽位：prepare 返回的
// operationId 是执行时唯一能证明「用户看过同一份计划」的标识；命令与 argv
// 全部留在主进程。切换仓库、关闭面板或重新预览都会让旧计划失效。

const PREPARE_ERROR = "无法预览这次遴选，请查看命令账本。";

/**
 * @typedef {object} CherryPickTask
 * @property {string} commit 完整提交 ID
 * @property {string} shortHash
 * @property {string} subject
 * @property {any} plan
 * @property {boolean} blocked
 * @property {string} reason
 * @property {string} [reasonCode]
 * @property {any} [reasonParams]
 * @property {any} preview
 */

/**
 * @typedef {object} UseCherryPickOptions
 * @property {any} gitglass preload 暴露的桥；测试里换成假桥。
 * @property {string | null} repo
 * @property {boolean} loading
 * @property {(value: boolean) => void} setLoading
 * @property {(cycle?: string) => Promise<void>} refreshLedger
 * @property {() => Promise<unknown>} refreshAll
 * @property {(notice: { type: string, text: string, pinned?: boolean, unconfirmed?: boolean, reasonCode?: string, reasonParams?: any }) => void} setNotice
 * @property {(tab?: "user" | "background") => void} presetLedger
 * @property {(operationId: string | null) => void} setFocusedOperationId
 * @property {() => void} [onNeedsWorkspace] 冲突或停在遴选状态时切回工作区，
 *   让已有冲突面板与状态横幅可见。
 */

/**
 * @param {UseCherryPickOptions} options
 */
export function useCherryPick({
  gitglass,
  repo,
  loading,
  setLoading,
  refreshLedger,
  refreshAll,
  setNotice,
  presetLedger,
  setFocusedOperationId,
  onNeedsWorkspace,
}) {
  const [task, setTask] = useState(/** @type {CherryPickTask | null} */ (null));
  // 冲突 / 空提交是「仓库状态」，不是瞬时提示：状态横幅会自动收起，但用户需要
  // 在解决或放弃之前一直看到「Git 停在哪里、下一步运行什么命令」。这份文案由
  // App 在 state.operation === 'cherry-pick' 时优先展示，仓库恢复正常后清除。
  const [outcomeNotice, setOutcomeNotice] = useState(/** @type {{ type: string, text: string } | null} */ (null));
  // 预览序号：快速取消 / 重新预览 / 选择另一个提交时，迟到的 prepare 响应不能
  // 覆盖当前面板；切库时也要推进序号。
  const sequence = useRef(0);

  /** 切换仓库：旧仓库的计划与预览一起作废。 */
  useEffect(() => {
    sequence.current += 1;
    setTask(null);
    setOutcomeNotice(null);
  }, [repo]);

  function cancelCherryPick() {
    sequence.current += 1;
    setTask(null);
  }

  /** 仓库恢复正常后清掉「停在遴选状态」的常驻说明。 */
  const clearCherryOutcome = useCallback(() => setOutcomeNotice(null), []);

  /** 以当前任务里的提交重新生成计划（旧计划已在主进程取出或失效）。 */
  async function prepareCherryPick() {
    const commit = task?.commit;
    if (!repo || loading || !commit) return;
    const token = ++sequence.current;
    setLoading(true);
    try {
      const result = await gitglass.prepareCherryPick({ commit });
      await refreshLedger();
      if (token !== sequence.current) return;
      setTask((current) => {
        if (!current || current.commit !== commit) return current;
        return {
          ...current,
          plan: result?.plan || null,
          blocked: !result?.ok,
          reason: result?.ok ? "" : result?.reason || PREPARE_ERROR,
          reasonCode: result?.ok ? "" : result?.reasonCode || "",
          reasonParams: result?.ok ? null : result?.reasonParams || null,
          preview: result?.ok ? result.preview || null : null,
        };
      });
    } catch {
      if (token !== sequence.current) return;
      setTask((current) =>
        current && current.commit === commit
          ? { ...current, plan: null, blocked: true, reason: PREPARE_ERROR, reasonCode: "", reasonParams: null, preview: null }
          : current,
      );
    } finally {
      setLoading(false);
    }
  }

  /**
   * 从历史视图选择的一个提交开始：先预览，不执行任何 Git 命令。
   * @param {{ hash?: string, shortHash?: string, subject?: string } | null | undefined} commit
   */
  async function requestCherryPick(commit) {
    const hash = typeof commit?.hash === "string" ? commit.hash : "";
    if (!repo || loading || !hash) return;
    const token = ++sequence.current;
    setOutcomeNotice(null);
    setLoading(true);
    try {
      const result = await gitglass.prepareCherryPick({ commit: hash });
      await refreshLedger();
      if (token !== sequence.current) return;
      setTask({
        commit: hash,
        shortHash: typeof commit?.shortHash === "string" && commit.shortHash ? commit.shortHash : hash.slice(0, 7),
        subject: typeof commit?.subject === "string" ? commit.subject : "",
        plan: result?.plan || null,
        blocked: !result?.ok,
        reason: result?.ok ? "" : result?.reason || PREPARE_ERROR,
        reasonCode: result?.ok ? "" : result?.reasonCode || "",
        reasonParams: result?.ok ? null : result?.reasonParams || null,
        preview: result?.ok ? result.preview || null : null,
      });
    } catch {
      if (token !== sequence.current) return;
      setTask({
        commit: hash,
        shortHash: hash.slice(0, 7),
        subject: typeof commit?.subject === "string" ? commit.subject : "",
        plan: null,
        blocked: true,
        reason: PREPARE_ERROR,
        reasonCode: "",
        reasonParams: null,
        preview: null,
      });
    } finally {
      setLoading(false);
    }
  }

  /** 确认执行：只回传预览过的提交 ID 与 operationId。 */
  async function confirmCherryPick() {
    const current = task;
    if (!current?.plan || loading) return;
    setLoading(true);
    presetLedger();
    try {
      const result = await gitglass.executeCherryPick({ commit: current.commit }, current.plan.operationId);
      setFocusedOperationId(result?.execution?.operationId || current.plan.operationId || null);
      const notice = cherryPickNotice(result);
      const stoppedInGit = ["conflict", "empty", "stopped", "unconfirmed"].includes(result?.outcome);
      // 冲突、空提交与「已执行但结果无法确认」都是仓库状态：通知会被状态横幅盖住，
      // 因此同时放进常驻说明；state.operation 尚未刷新或读取失败时瞬时通知仍可见。
      if (stoppedInGit) setOutcomeNotice(notice);
      // 「已执行但结果无法确认」需要用户核对仓库；即使 state.operation 已消失，
      // 也把通知钉住，避免 6 秒后只剩一条普通成功/失败印象。
      if (result?.outcome === "unconfirmed") setNotice({ ...notice, pinned: true });
      else setNotice(notice);
      // 这些结局都需要用户在 GitGlass 里继续处理：切回工作区，冲突文件来自真实索引。
      if (stoppedInGit) {
        onNeedsWorkspace?.();
      }
      // Git 已经运行过（或预览已被消费）时计划不能复用；本地拒绝则保留面板，
      // 用户清理工作区后可以重新预览。
      if (result?.execution || result?.outcome === "conflict" || result?.outcome === "picked" || result?.outcome === "empty" || result?.outcome === "stopped" || result?.outcome === "unconfirmed" || result?.outcome === "no-change") {
        setTask(null);
      } else {
        setTask((value) =>
          value
            ? {
                ...value,
                plan: null,
                blocked: Boolean(result?.blocked),
                reason: String(result?.reason || "").trim() || PREPARE_ERROR,
                reasonCode: result?.reasonCode || "",
                reasonParams: result?.reasonParams || null,
                preview: null,
              }
            : value,
        );
      }
      await refreshAll();
    } finally {
      setLoading(false);
    }
  }

  return {
    cherryTask: task,
    setCherryTask: setTask,
    cherryOutcomeNotice: outcomeNotice,
    clearCherryOutcome,
    requestCherryPick,
    prepareCherryPick,
    confirmCherryPick,
    cancelCherryPick,
    resetCherryPick: cancelCherryPick,
  };
}
