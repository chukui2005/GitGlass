import { useEffect, useRef, useState } from "react";

const unavailable = "无法预览恢复操作。请先刷新并核对当前状态。";
const uncertain = "已请求 Git 执行，但无法确认最终状态。请先刷新并检查命令账本，避免重复操作。";

export function useOperationRecovery({ api, repo, merge, loading, setLoading, refreshAll, refreshLedger, setNotice, setFocusedOperationId, onComplete }) {
  const [task, setTask] = useState(/** @type {any} */ (null));
  const active = useRef(null);
  const opener = useRef(null);
  const live = merge.conflicts.repoPath === repo ? merge.conflicts.recovery : null;
  useEffect(() => {
    if (task && task.repo !== repo) {
      active.current = null;
      setTask(null);
    }
    if (task || loading || !opener.current) return;
    const button = opener.current;
    opener.current = null;
    if (button.isConnected && !button.disabled) button.focus();
    else {
      const target = document.querySelector(".conflict-panel button:not(:disabled), .file-row.selected button")
        || document.querySelector('.view-tab[aria-pressed="true"]');
      if (target instanceof HTMLElement) target.focus();
    }
  }, [repo, loading, task]);

  async function preview(action, trigger) {
    if (loading || active.current || !live?.availability?.[action]) return;
    const ticket = { kind: live.kind, action, repo, pending: true };
    active.current = ticket;
    opener.current = trigger;
    setTask(ticket);
    try {
      const result = await api.prepareRecovery({ kind: ticket.kind, action });
      if (active.current !== ticket) {
        if (result?.plan) await api.cancelRecovery(result.plan.operationId);
        return;
      }
      setTask({ ...ticket, pending: false, plan: result?.plan, reason: result?.ok ? "" : result?.reason || unavailable });
    } catch {
      if (active.current === ticket) setTask({ ...ticket, pending: false, reason: unavailable });
    }
  }

  function close() {
    if (loading) return;
    active.current = null;
    if (task?.plan) api.cancelRecovery(task.plan.operationId).catch(() => {});
    setTask(null);
    refreshLedger().catch(() => {});
  }

  async function confirm() {
    if (loading || !active.current || !task?.plan || task.repo !== repo) return;
    active.current = null;
    setLoading(true);
    try {
      const response = await api.executeRecovery(task.plan.operationId);
      if (response?.ok) onComplete();
      setFocusedOperationId(response?.execution?.operationId || response?.record?.operationId || task.plan.operationId);
      await refreshAll();
      const feedback = { type: response?.ok ? "success" : "error", text: response?.reason || uncertain };
      if (response?.ok) setNotice(feedback);
      else if (response?.outcome === "unconfirmed" || !response) setNotice({ ...feedback, unconfirmed: true });
      else {
        setNotice(feedback);
        merge.reportConflict(feedback);
      }
    } catch {
      setNotice({ type: "error", text: uncertain, unconfirmed: true });
      await refreshAll().catch(() => {});
    } finally {
      setTask(null);
      setLoading(false);
    }
  }

  return { live, task: task?.repo === repo ? task : null, preview, close, confirm };
}
