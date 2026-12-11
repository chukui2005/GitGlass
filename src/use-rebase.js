import { useCallback, useEffect, useRef, useState } from "react";
import { rebaseNotice } from "./user-notices.js";

// 交互式变基（首版）的渲染层状态。
//
// 与遴选 / 撤销共用同一套「预览 → 确认」槽位：prepare 返回的 operationId 是执行时
// 唯一能证明用户看过同一份计划的标识，命令、todo 与序列编辑器全部留在主进程。
// 每次调整顺序或切换 fixup 都会重新预览：界面展示的永远是主进程按真实范围校验过的
// 计划，而不是渲染层自己算出来的顺序。切换仓库、关闭面板或重新预览都会让旧计划失效。

const PREPARE_ERROR = "无法预览这次变基，请查看命令账本。";

/**
 * @typedef {object} RebaseTask
 * @property {string} base 完整提交 ID
 * @property {string} baseShort
 * @property {string} baseSubject
 * @property {Array<{ commit: string, action: string }>} order 当前请求的顺序
 * @property {any} plan
 * @property {boolean} blocked
 * @property {string} reason
 * @property {string} [reasonCode]
 * @property {any} [reasonParams]
 * @property {any} preview
 */

/**
 * @param {object} options
 * @param {any} options.gitglass preload 暴露的桥；测试里换成假桥。
 * @param {string | null} options.repo
 * @param {boolean} options.loading
 * @param {(value: boolean) => void} options.setLoading
 * @param {(cycle?: string) => Promise<void>} options.refreshLedger
 * @param {() => Promise<unknown>} options.refreshAll
 * @param {(notice: any) => void} options.setNotice
 * @param {(tab?: "user" | "background") => void} options.presetLedger
 * @param {(operationId: string | null) => void} options.setFocusedOperationId
 * @param {() => void} [options.onNeedsWorkspace] 冲突或停在变基状态时切回工作区，
 *   让已有冲突面板与状态横幅可见。
 */
export function useRebase({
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
  const [task, setTask] = useState(/** @type {RebaseTask | null} */ (null));
  // 冲突 / 停在变基状态是「仓库状态」，不是瞬时提示：横幅会自动收起，但用户需要在
  // 解决或放弃之前一直看到 Git 停在哪里、下一步运行什么命令。
  const [outcomeNotice, setOutcomeNotice] = useState(/** @type {any} */ (null));
  // 调整顺序时的重新预览：与全局 loading 分开，避免一次预览就禁用整个工作台。
  const [preparing, setPreparing] = useState(false);
  // 预览序号：快速调整 / 取消 / 换基点时，迟到的 prepare 响应不能覆盖当前面板。
  const sequence = useRef(0);

  /** 切换仓库：旧仓库的计划与预览一起作废。 */
  useEffect(() => {
    sequence.current += 1;
    setTask(null);
    setOutcomeNotice(null);
    setPreparing(false);
  }, [repo]);

  function cancelRebase() {
    sequence.current += 1;
    setTask(null);
  }

  /** 仓库恢复正常后清掉「停在变基状态」的常驻说明。 */
  const clearRebaseOutcome = useCallback(() => setOutcomeNotice(null), []);

  /**
   * 用当前任务里的基点重新生成计划。
   *
   * `reload` 为真（「重新预览」按钮）时**只送基点**：基点之后可能已经多出提交（例如
   * 序列编辑器刚因为新增提交拒绝了这次改写），继续沿用旧 order 会得到一份与真实范围
   * 不符的计划，甚至因为数量不一致而被拒。让主进程按当前真实范围重新读取，顺序回到
   * 自然顺序，用户在新的范围上重新调整。
   *
   * 主进程拒绝一次**调整**时，上一份有效草稿必须保留：面板继续显示上次校验过的顺序与
   * 计划，只把这次被拒的原因放在计划面里，用户可以接着编辑。只有初次预览失败才进入
   * 「被阻止」视图。
   *
   * @param {{ base: string, order?: Array<{ commit: string, action: string }>, reload?: boolean } | null} [current]
   */
  async function prepareRebase(current = null) {
    const base = current?.base || task?.base;
    const reload = current?.reload === true;
    const order = reload ? null : current?.order || task?.order;
    if (!repo || !base || loading) return;
    const token = ++sequence.current;
    setPreparing(true);
    try {
      // 没有可用顺序时只送基点：主进程按真实范围给出原始顺序（例如被阻止后的重新预览）。
      const request = Array.isArray(order) && order.length ? { base, order } : { base };
      const result = await gitglass.prepareRebase(request);
      await refreshLedger();
      if (token !== sequence.current) return;
      setTask((previous) => {
        if (!previous || previous.base !== base) return previous;
        if (!result?.ok) {
          const rejection = {
            reason: result?.reason || PREPARE_ERROR,
            reasonCode: result?.reasonCode || "",
            reasonParams: result?.reasonParams || null,
          };
          // 重新预览被阻止：旧草稿已经不对应当前范围，直接进入「被阻止」视图。
          if (reload || !previous.preview || !previous.plan) {
            return { ...previous, blocked: true, adjustment: null, plan: null, preview: null, order: [], reason: rejection.reason, reasonCode: rejection.reasonCode, reasonParams: rejection.reasonParams };
          }
          // 已有有效草稿：保留它，只记录这次调整被拒，用户可以接着编辑。
          return { ...previous, adjustment: rejection };
        }
        return {
          ...previous,
          adjustment: null,
          plan: result.plan || null,
          blocked: false,
          reason: "",
          reasonCode: "",
          reasonParams: null,
          preview: result.preview || null,
          // 主进程返回的顺序才是权威顺序（它可能修正了无效请求）。
          order: Array.isArray(result.preview?.commits)
            ? result.preview.commits.map((entry) => ({ commit: entry.commit, action: entry.action }))
            : previous.order,
        };
      });
    } catch {
      if (token !== sequence.current) return;
      setTask((previous) =>
        previous && previous.base === base
          ? reload
            ? { ...previous, blocked: true, adjustment: null, plan: null, preview: null, order: [], reason: PREPARE_ERROR, reasonCode: "", reasonParams: null }
            : { ...previous, adjustment: { reason: PREPARE_ERROR, reasonCode: "", reasonParams: null } }
          : previous,
      );
    } finally {
      if (token === sequence.current) setPreparing(false);
    }
  }

  /**
   * 从历史视图选择的一个提交作为基点：先预览，不执行任何 Git 命令。
   * @param {{ hash?: string, shortHash?: string, subject?: string } | null | undefined} commit
   */
  async function requestRebase(commit) {
    const hash = typeof commit?.hash === "string" ? commit.hash : "";
    if (!repo || loading || !hash) return;
    const token = ++sequence.current;
    setOutcomeNotice(null);
    setLoading(true);
    try {
      const result = await gitglass.prepareRebase({ base: hash });
      await refreshLedger();
      if (token !== sequence.current) return;
      const commits = Array.isArray(result?.preview?.commits) ? result.preview.commits : [];
      setTask({
        base: hash,
        baseShort: typeof commit?.shortHash === "string" && commit.shortHash ? commit.shortHash : hash.slice(0, 7),
        baseSubject: typeof commit?.subject === "string" ? commit.subject : "",
        order: commits.map((entry) => ({ commit: entry.commit, action: entry.action })),
        plan: result?.plan || null,
        blocked: !result?.ok,
        reason: result?.ok ? "" : result?.reason || PREPARE_ERROR,
        reasonCode: result?.ok ? "" : result?.reasonCode || "",
        reasonParams: result?.ok ? null : result?.reasonParams || null,
        preview: result?.ok ? result.preview || null : null,
        adjustment: null,
      });
    } catch {
      if (token !== sequence.current) return;
      setTask({
        base: hash,
        baseShort: typeof commit?.shortHash === "string" && commit.shortHash ? commit.shortHash : hash.slice(0, 7),
        baseSubject: typeof commit?.subject === "string" ? commit.subject : "",
        order: [],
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

  /**
   * 调整后的顺序：交给主进程按真实范围重新校验，只有校验通过才替换草稿。
   *
   * 这里**不**先把新顺序写进草稿：主进程拒绝时草稿必须仍是上一份有效顺序（连同它的
   * 计划与 todo），否则会出现「顺序已变、计划没变」的中间态，确认时送出的顺序与预览
   * 不一致。忙碌时直接忽略：界面按钮此时已禁用，这里再挡一次。
   * @param {Array<{ commit: string, action: string }>} order
   */
  async function adjustRebase(order) {
    if (!task || loading || !Array.isArray(order) || !order.length) return;
    await prepareRebase({ base: task.base, order });
  }

  /** 确认执行：回传基点、与预览一致的完整顺序与 operationId。 */
  async function confirmRebase() {
    const current = task;
    if (!current?.plan || loading) return;
    // 执行必须带上完整顺序：没有它就证明不了确认的是同一份计划，主进程会按本地拒绝处理。
    if (!Array.isArray(current.order) || !current.order.length) {
      setTask((value) =>
        value ? { ...value, adjustment: { reason: "缺少改写顺序，请重新预览后再执行。", reasonCode: "", reasonParams: null } } : value,
      );
      return;
    }
    setLoading(true);
    presetLedger();
    try {
      const result = await gitglass.executeRebase({ base: current.base, order: current.order }, current.plan.operationId);
      setFocusedOperationId(result?.execution?.operationId || current.plan.operationId || null);
      const notice = rebaseNotice(result);
      const stoppedInGit = ["conflict", "stopped", "unconfirmed"].includes(result?.outcome);
      // 冲突与「已执行但结果无法确认」是仓库状态：通知会被状态横幅盖住，
      // 因此同时放进常驻说明；state.operation 尚未刷新或读取失败时瞬时通知仍可见。
      if (stoppedInGit) setOutcomeNotice(notice);
      if (result?.outcome === "unconfirmed") setNotice({ ...notice, pinned: true });
      else setNotice(notice);
      // 这些结局都需要用户在 GitGlass 里继续处理：切回工作区，冲突文件来自真实索引。
      if (stoppedInGit) {
        onNeedsWorkspace?.();
      }
      // 真正改写了历史的结局才关闭面板；「序列编辑器拒绝」虽然也跑过 Git，但仓库一行
      // 都没变、预览已经消费，因此保留面板并清掉计划，让用户直接重新预览。
      const refused = result?.outcome === "refused";
      if (!refused && (result?.execution || ["conflict", "rebased", "stopped", "unconfirmed", "unchanged"].includes(result?.outcome))) {
        setTask(null);
      } else {
        setTask((value) =>
          value
            ? {
                ...value,
                plan: null,
                blocked: Boolean(result?.blocked) || refused,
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
    rebaseTask: task,
    setRebaseTask: setTask,
    rebaseOutcomeNotice: outcomeNotice,
    clearRebaseOutcome,
    rebasePreparing: preparing,
    requestRebase,
    prepareRebase,
    adjustRebase,
    confirmRebase,
    cancelRebase,
    resetRebase: cancelRebase,
  };
}
