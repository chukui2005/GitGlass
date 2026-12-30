import { useCallback, useEffect, useRef, useState } from "react";
import { WorkspaceDialog } from "./workspace-tabs.jsx";
import { useI18n } from "./i18n.js";
import { togglePaths } from "./checkpoint-groups.js";
import { checkpointProblem } from "./checkpoint-labels.js";
import CheckpointReview from "./checkpoint-review.jsx";
import "./checkpoint.css";

function NewCheckpoint({ branch, start, onClose }) {
  const { t } = useI18n();
  return (
    <form onSubmit={event => {
      event.preventDefault();
      start(event.currentTarget.elements.title.value);
    }}>
      <div className="checkpoint-intro">
        <h3>{t("记录任务开始前的工作区")}</h3>
        <p>{t("在编辑代码或交给 AI 之前建立检查点。完成后可查看这段时间的变化，按组准备提交。")}</p>
        <label htmlFor="checkpoint-title">{t("任务名（可选）")}</label>
        <input id="checkpoint-title" name="title" data-entry maxLength={80} autoComplete="off"
          placeholder={t("例如，调整搜索栏的键盘操作")} />
        <p><bdi>{branch}</bdi> · {t("保存在本机内存，关闭仓库标签或退出时清除。")}</p>
        <p>{t("不改动文件或暂存区，不上传内容。检查点只供比较，不能用来恢复文件。")}</p>
      </div>
      <div className="workspace-dialog-actions">
        <button className="secondary-action" type="button" onClick={onClose}>{t("取消")}</button>
        <button className="primary-button" type="submit">{t("创建检查点")}</button>
      </div>
    </form>
  );
}

function Summary({ point }) {
  const { t, language } = useI18n();
  const time = new Date(point.created).toLocaleString(language, { dateStyle: "short", timeStyle: "short" });
  return (
    <div className="checkpoint-summary">
      <strong><bdi>{point.title || t("任务检查点")}</bdi></strong>
      <span><bdi>{point.branch}</bdi> · <code>{point.head.slice(0, 8)}</code></span>
      <span>{time}</span>
      <span>{t("原有改动 {count} 个", { count: point.previous })}</span>
      {point.limited > 0 && <span>{t("其中 {count} 个仅列出路径", { count: point.limited })}</span>}
      {point.completed > 0 && <span>{t("已接续 {count} 次提交", { count: point.completed })}</span>}
    </div>
  );
}

function Confirmation({ plan, onBack, onConfirm }) {
  const { t } = useI18n();
  return (
    <>
      <div className="checkpoint-intro">
        {plan ? (
          <>
            <h3>{t("暂存所选的 {count} 个文件", { count: plan.paths.length })}</h3>
            <p>{t("确认后回到提交区。请检查已暂存内容并填写提交说明。")}</p>
            <pre dir="ltr">{plan.displayCommand}</pre>
            <ul>{plan.paths.map(path => <li key={path}><bdi dir="ltr">{path}</bdi></li>)}</ul>
          </>
        ) : (
          <>
            <h3>{t("结束这个检查点？")}</h3>
            <p>{t("内存中的比较起点将被清除。工作区、暂存区和提交草稿会保留。")}</p>
          </>
        )}
      </div>
      <div className="workspace-dialog-actions">
        <button type="button" className="secondary-action" data-entry onClick={onBack}>{t("返回")}</button>
        <button type="button" className={plan ? "primary-button" : "secondary-action"} onClick={onConfirm}>
          {t(plan ? "确认暂存" : "确认结束")}
        </button>
      </div>
    </>
  );
}

export default function CheckpointDialog({ api, branch, onClose, onActive, onStaged }) {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState(null);
  const point = snapshot?.point;
  const review = snapshot?.reviewId ? snapshot : null;
  const [selected, setSelected] = useState(new Set());
  const [confirmation, setConfirmation] = useState(null);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(true);
  const commands = useRef(null);
  const active = useRef(false);
  const locked = useRef(false);
  const perform = useCallback(async work => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setProblem("");
    try {
      const result = await work();
      if (active.current && !result.ok) setProblem(checkpointProblem(result.reason));
    } catch {
      if (active.current) setProblem(checkpointProblem());
    } finally {
      locked.current = false;
      if (active.current) setBusy(false);
    }
  }, []);

  const load = useCallback(() => perform(async () => {
    setSnapshot(current => current?.point ? { point: current.point } : current);
    setSelected(new Set());
    const saved = await api.getCheckpoint();
    if (!active.current || !saved.ok) return saved;
    setSnapshot(saved);
    onActive(Boolean(saved.point));
    if (!saved.point) return saved;
    const next = await api.inspectCheckpoint(saved.point.id);
    if (next.ok && active.current) setSnapshot(next);
    return next;
  }), [api, perform, onActive]);

  useEffect(() => {
    active.current = true;
    load();
    return () => { active.current = false; };
  }, [load]);
  useEffect(() => {
    if (!busy) commands.current?.querySelector("[data-entry]")?.focus();
  }, [busy, confirmation]);
  useEffect(() => () => {
    if (review) api.releaseCheckpointReview(review.reviewId).catch(() => {});
  }, [api, review]);
  const plan = confirmation?.plan;
  useEffect(() => () => {
    if (plan) api.cancelCheckpoint(plan.operationId).catch(() => {});
  }, [api, plan]);

  function start(title) {
    perform(async () => {
      const result = await api.startCheckpoint(title);
      if (result.ok && active.current) {
        setSnapshot(result);
        onActive(true);
      }
      return result;
    });
  }
  function preview() {
    perform(async () => {
      const result = await api.prepareCheckpoint(review.reviewId, [...selected]);
      if (result.ok && active.current) setConfirmation(result);
      return result;
    });
  }
  function confirm() {
    perform(async () => {
      const result = await (plan ? api.stageCheckpoint(plan.operationId) : api.endCheckpoint(point.id));
      if (active.current) {
        setConfirmation(null);
        if (result.ok && plan) onStaged(result);
        if (result.ok && !plan) { onActive(false); onClose(); }
      }
      return result;
    });
  }

  const back = () => setConfirmation(null);
  const reviewing = review?.files.length > 0;
  const readOnly = Boolean(problem || busy || review?.staged || review?.detached);
  return (
    <WorkspaceDialog title={t(point ? "审阅任务改动" : "任务检查点")} busy={busy}
      className={"checkpoint" + (reviewing && !confirmation ? " checkpoint-wide" : "")}
      onClose={onClose} onBack={confirmation ? back : undefined}>
      <fieldset ref={commands} disabled={busy} aria-busy={busy}>
        {point && <Summary point={point} />}
        {busy && <p className="checkpoint-note" role="status">{t("正在核对检查点…")}</p>}
        {problem && (
          <div className="checkpoint-note" role="alert">
            <span>{t(problem)}</span>
            <button type="button" className="text-action" data-entry onClick={load}>{t("重新读取")}</button>
          </div>
        )}
        {confirmation ? <Confirmation plan={plan} onBack={back} onConfirm={confirm} />
          : !point ? point === null && <NewCheckpoint branch={branch} start={start} onClose={onClose} />
          : <>
            {!review && !busy && !problem && (
              <div className="checkpoint-intro" role="status">
                <h3>{t("检查点已创建")}</h3>
                <p>{t("现在可以继续工作。完成后从工作区打开“审阅任务改动”。")}</p>
              </div>
            )}
            {review && (
              <div className="checkpoint-note">
                <span>{t(review.staged ? checkpointProblem("staged") : review.detached
                  ? "当前处于分离 HEAD 状态，仅供审阅。"
                  : "分组根据路径和文件名建议。选择文件可跨组调整，不判断修改者。")}</span>
                <button type="button" className="text-action" onClick={load}>{t("刷新差异")}</button>
              </div>
            )}
            {review && <CheckpointReview key={review.reviewId} api={api} review={review} selected={selected}
              onSelect={paths => setSelected(value => togglePaths(value, paths))} readOnly={readOnly} />}
            <div className="workspace-dialog-actions">
              <button type="button" className="text-action" onClick={() => setConfirmation({})}>{t("结束检查点")}</button>
              {reviewing && <span aria-live="polite">{t("已选 {count} 个文件", { count: selected.size })}</span>}
              <button type="button" className="secondary-action" data-entry={!problem || undefined} onClick={onClose}>{t("返回工作区")}</button>
              {reviewing && <button type="button" className="primary-button" disabled={readOnly || !selected.size} onClick={preview}>
                {t("预览暂存")}
              </button>}
            </div>
          </>}
      </fieldset>
    </WorkspaceDialog>
  );
}
