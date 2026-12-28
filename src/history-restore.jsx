import { useEffect, useRef, useState } from "react";
import { WorkspaceDialog } from "./workspace-tabs.jsx";
import { useI18n } from "./i18n.js";
import "./history-restore.css";

function TextSide({ label, text }) {
  const { t } = useI18n();
  return (
    <div className="restore-side">
      <span>{label}</span>
      {text ? (
        <pre dir="ltr">{text}{!text.endsWith("\n") && <small>{t("末尾没有换行")}</small>}</pre>
      ) : <em>{t("无内容")}</em>}
    </div>
  );
}

export default function HistoryRestore({ api, request, onClose, onRestored }) {
  const { t } = useI18n();
  const { sha, path } = request;
  const [attempt, setAttempt] = useState(0);
  const [plan, setPlan] = useState(null);
  const [problem, setProblem] = useState(null);
  const [selected, setSelected] = useState([]);
  const [confirming, setConfirming] = useState(false);
  const [writing, setWriting] = useState(false);
  const running = useRef(false);
  const back = useRef(null);

  useEffect(() => {
    let stale = false;
    let id;
    function cancel() {
      if (id && !running.current) api.cancelHistoryRestore(id).catch(() => {});
    }
    // Skip the disposed StrictMode mount. A late response must release only its own plan.
    Promise.resolve().then(async () => {
      if (stale) return;
      const result = await api.previewHistoryRestore(sha, path);
      id = result.plan?.operationId;
      if (stale) { cancel(); return; }
      if (!result.ok) { setProblem(result); return; }
      setPlan(result.plan);
      setSelected(result.plan.blocks.map(block => block.index));
    }).catch(() => {
      if (!stale) setProblem({ reason: "无法获取恢复预览，请重试。" });
    });
    return () => { stale = true; cancel(); };
  }, [api, sha, path, attempt]);

  useEffect(() => {
    if (confirming) back.current?.focus();
  }, [confirming]);

  const all = plan && selected.length === plan.blocks.length;
  function toggle(index) {
    setSelected(previous => previous.includes(index)
      ? previous.filter(value => value !== index)
      : [...previous, index]);
  }
  async function execute() {
    if (running.current || !confirming || !selected.length) return;
    running.current = true;
    setWriting(true);
    let result;
    try {
      result = await api.executeHistoryRestore(plan.operationId, all ? "all" : selected);
    } catch {
      result = { uncertain: true, reason: "未能确认写入结果，请先核对工作区文件。" };
    }
    if (result.ok) {
      await onRestored(result);
      return;
    }
    running.current = false;
    setWriting(false);
    setConfirming(false);
    setPlan(null);
    setProblem(result);
  }

  return (
    <WorkspaceDialog title={t("从历史恢复文件")} className="history-restore" busy={writing}
      onClose={onClose} onBack={confirming ? () => setConfirming(false) : onClose}>
      <div className="restore-summary">
        <div><code title={sha}>{sha.slice(0, 10)}</code><bdi title={path}>{path}</bdi></div>
        <p>{!plan ? t("仅恢复到工作区，不自动暂存。") : !plan.exists
          ? t("将在原路径创建文件，暂存区保持不变。")
          : plan.staged ? t("文件有已暂存改动。恢复只替换工作区内容，已暂存版本保持不变。")
          : t("仅替换工作区中选中的部分，不自动暂存。")}</p>
      </div>
      {problem ? (
        <div className="restore-feedback" role="alert">
          {t(problem.reason)}
          {problem.backup && <code>{problem.backup}</code>}
        </div>
      ) : plan ? (
        <>
          <div className="restore-selection">
            {plan.exists && plan.blocks.length > 1 &&
              <button type="button" className="text-action" disabled={confirming}
                onClick={() => setSelected(all ? [] : plan.blocks.map(block => block.index))}>
                {all ? t("清空选择") : t("选择全部")}
              </button>}
            <span aria-live="polite">{t("已选 {count} / {total} 块", { count: selected.length, total: plan.blocks.length })}</span>
          </div>
          <div className="restore-blocks" tabIndex={0} role="region" aria-label={t("恢复预览")}>
            {plan.blocks.map(block => (
              <section key={block.index} className="restore-block" data-selected={selected.includes(block.index)}>
                <label>
                  <input type="checkbox" checked={selected.includes(block.index)} disabled={confirming || !plan.exists}
                    aria-label={t("恢复第 {number} 块", { number: block.index + 1 })}
                    onChange={() => toggle(block.index)} />
                  <code>{block.header}</code>
                </label>
                <div className="restore-columns">
                  <TextSide label={t("当前工作区")} text={block.before} />
                  <TextSide label={t("历史版本")} text={block.after} />
                </div>
              </section>
            ))}
          </div>
        </>
      ) : <div className="restore-feedback" role="status">{t("正在读取恢复预览…")}</div>}
      <div className="workspace-dialog-actions">
        {confirming && <p role="status">{!plan.exists ? t("确认创建该文件？")
          : all ? t("确认替换工作区中的整份文件？")
          : t("确认替换工作区中的 {count} 个改动块？", { count: selected.length })}</p>}
        <button type="button" className="secondary-button" ref={back} disabled={writing} data-initial-focus
          onClick={confirming ? () => setConfirming(false) : onClose}>
          {confirming ? t("返回预览") : t("取消")}
        </button>
        {problem && !problem.uncertain && (
          <button type="button" className="primary-button" onClick={() => {
            setProblem(null);
            setAttempt(previous => previous + 1);
          }}>{t("重新预览")}</button>
        )}
        {plan && (confirming ? (
          <button type="button" key="confirm" className="primary-button" disabled={writing} onClick={execute}>
            {writing ? t("正在恢复文件…") : t("确认恢复")}
          </button>
        ) : (
          <button type="button" key="review" className="primary-button" disabled={!selected.length}
            onClick={() => setConfirming(true)}>{all ? t("恢复整份文件") : t("恢复所选块")}</button>
        ))}
      </div>
    </WorkspaceDialog>
  );
}
