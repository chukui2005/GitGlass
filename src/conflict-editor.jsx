import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, CaretLeft, CaretRight, GitMerge } from "@phosphor-icons/react";
import { hasConflictMarkers, selectedText } from "../electron/conflict-text.mjs";
import { WorkspaceDialog } from "./workspace-tabs.jsx";
import { useI18n } from "./i18n.js";
import "./conflict-editor.css";

const labels = { ours: "已保留当前", theirs: "已保留传入", both: "已保留两侧", manual: "手动编辑" };

function Version({ title, id, text, onChoose, selected, left }) {
  const { t } = useI18n();
  return (
    <section className="merge-version" data-picked={selected} aria-label={title}>
      <header><strong>{title}</strong><code title={id}>{id?.slice(0, 8)}</code></header>
      {text ? <pre tabIndex={0} dir="ltr">{text}</pre> : <p className="merge-empty">{t("此侧为空")}</p>}
      <footer>
        <button type="button" className="secondary-action" aria-pressed={selected} onClick={onChoose}>
          {!left && <ArrowLeft size={14} />}{t(left ? "保留当前" : "保留传入")}{left && <ArrowRight size={14} />}
        </button>
      </footer>
    </section>
  );
}

function BlockEditor({ view, index, choice, onChoose, undo }) {
  const { t } = useI18n();
  const block = view.blocks[index];
  const rebasing = view.operation === "rebase";
  const text = selectedText(block, choice) ?? "";
  const kind = choice?.kind;
  const select = kind => onChoose({ kind });
  return (
    <div className="merge-body">
      {block.before && <pre className="merge-context" dir="ltr">{block.before.replace(/\r?\n$/, "")}</pre>}
      <div className="merge-columns">
        <Version left title={t(rebasing ? "当前 · 已变基" : "当前版本")} id={view.ours} text={block.ours}
          selected={kind === "ours" || kind === "both"} onChoose={() => select("ours")} />
        <section className="merge-version merge-result">
          <header>
            <strong>{t("合并结果")}</strong>
            <span className={choice ? "good" : "warn"}>{t(labels[kind] || "待处理")}</span>
          </header>
          <textarea dir="ltr" spellCheck={false} autoComplete="off" aria-label={t("编辑此块的合并结果")}
            placeholder={t("选择一侧，或直接在这里输入结果")} value={text.replaceAll("\r\n", "\n")}
            onChange={event => onChoose({ kind: "manual", text: event.target.value })} />
          <footer>
            <button type="button" className="secondary-action" aria-pressed={kind === "both"}
              title={t("当前内容在前，传入内容在后")} onClick={() => select("both")}>{t("保留两侧")}</button>
            <button type="button" className="text-action" onClick={() => onChoose({ kind: "manual", text: "" })}>{t("留空")}</button>
            <button type="button" className="text-action" disabled={!choice} onClick={undo}>{t("撤回选择")}</button>
          </footer>
        </section>
        <Version title={t(rebasing ? "传入 · 正在重放" : "传入版本")} id={view.theirs} text={block.theirs}
          selected={kind === "theirs" || kind === "both"} onChoose={() => select("theirs")} />
      </div>
      {block.after && <pre className="merge-context" dir="ltr">{block.after}</pre>}
      {block.ancestor !== null && <details className="merge-ancestor">
        <summary>{t("共同祖先")}</summary><pre dir="ltr" tabIndex={0}>{block.ancestor || t("此侧为空")}</pre>
      </details>}
    </div>
  );
}

function BlockNav({ view, choices, index, onSelect }) {
  const { t } = useI18n();
  const total = choices.length;
  const done = choices.filter(Boolean).length;
  const pending = choices.findIndex((choice, i) => !choice && i > index);
  return (
    <div className="merge-navigation">
      <button type="button" className="icon-button" aria-label={t("上一冲突块")} disabled={!index}
        onClick={() => onSelect(index - 1)}><CaretLeft size={15} /></button>
      <select aria-label={t("选择冲突块")} value={index} onChange={event => onSelect(Number(event.target.value))}>
        {view.blocks.map((block, i) => <option key={i} value={i}>
          {t("第 {index} 块 · 第 {line} 行", { index: i + 1, line: block.line })} · {t(labels[choices[i]?.kind] || "待处理")}
        </option>)}
      </select>
      <button type="button" className="icon-button" aria-label={t("下一冲突块")} disabled={index === total - 1}
        onClick={() => onSelect(index + 1)}><CaretRight size={15} /></button>
      <button type="button" className="text-action" disabled={done === total}
        onClick={() => onSelect(pending < 0 ? choices.findIndex(value => !value) : pending)}>{t("下一处待处理")}</button>
      <span role="status">{t("已处理 {done} / {total}", { done, total })}</span>
      <progress aria-label={t("处理进度")} value={done} max={total} />
    </div>
  );
}

export default function ConflictEditor({ api, path, onClose, onWrite }) {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState(null);
  const [choices, setChoices] = useState([]);
  const [index, setIndex] = useState(0);
  const [plan, setPlan] = useState(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);
  const [confirm, setConfirm] = useState("");
  const [copied, setCopied] = useState("");
  const navigation = useRef(null);
  const review = useRef(null);
  const dirty = choices.some(Boolean);
  const markerIndex = choices.findIndex(item => item?.kind === "manual" && hasConflictMarkers(item.text));
  const ready = choices.length > 0 && choices.every(Boolean) && markerIndex < 0;

  useEffect(() => {
    let active = true;
    const failed = { ok: false, reason: "无法打开冲突文件，请刷新后再试。" };
    api.readConflict({ path }).then(result => {
      if (!active) return;
      if (result?.ok && result.blocks?.length) {
        setChoices(result.blocks.map(() => null));
        setView(result);
      } else setProblem(result || failed);
    }, () => { if (active) setProblem(failed); });
    return () => { active = false; };
  }, [api, path, attempt]);

  useEffect(() => {
    if (plan) review.current?.focus();
    else if (view) navigation.current?.querySelector("select")?.focus();
  }, [plan, view]);

  function cancelPlan() {
    if (plan) api.cancelConflict(plan.operationId).catch(() => {});
    setPlan(null);
    setCopied("");
  }
  function leave(action, confirmed = false) {
    if (busy) return;
    if (dirty && !confirmed) { setConfirm(action); return; }
    cancelPlan();
    if (action === "close") { onClose(); return; }
    setConfirm("");
    setIndex(0);
    setView(null);
    setProblem(null);
    setChoices([]);
    setAttempt(value => value + 1);
  }
  function goBack() {
    if (confirm) setConfirm("");
    else if (plan) cancelPlan();
    else leave("close");
  }
  function choose(choice) {
    setChoices(current => current.map((item, i) => index === i ? choice : item));
    setProblem(null);
  }
  async function prepare() {
    if (busy || !ready) return;
    setBusy(true);
    try {
      const result = await api.prepareConflict({ path, snapshot: view.snapshot, choices });
      if (!result?.ok) { setProblem(result || { reason: "无法核对结果，请重新读取冲突。" }); return; }
      setProblem(null);
      setPlan(result.plan);
    } catch { setProblem({ reason: "无法核对结果，请重新读取冲突。" }); }
    finally { setBusy(false); }
  }
  async function write() {
    if (!plan || busy || problem) return;
    setBusy(true);
    try {
      const result = await api.writeConflict(plan.operationId);
      if (!result?.ok) setProblem(result || { reason: "请检查文件后重新读取冲突。" });
      if (result) await onWrite(result);
    } catch { setProblem({ reason: "无法确认写入状态，请检查文件后刷新。" }); }
    finally { setBusy(false); }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(plan.text);
      setCopied("已复制");
    } catch { setCopied("复制失败，请手动选中内容。"); }
  }

  return (
    <WorkspaceDialog title={t(plan ? "预览合并结果" : "编辑冲突")} busy={busy}
      className="conflict-editor" onClose={() => leave("close")} onBack={goBack}
      tools={<code className="merge-target" title={path} dir="auto">{path}</code>}>
      {view && !plan && <div className="merge-edit" ref={navigation} inert={busy || Boolean(confirm)}>
        <BlockNav view={view} choices={choices} index={index} onSelect={setIndex} />
        <BlockEditor key={index} view={view} choice={choices[index]} index={index}
          onChoose={choose} undo={() => choose(null)} />
      </div>}
      {plan && <>
        <div className="merge-navigation">
          <strong>{t("完整文件")}</strong>
          <code>UTF-8 · {plan.bytes.toLocaleString()} B</code>
          <span role="status">{copied && t(copied)}</span>
          <button type="button" className="text-action" onClick={copy}>{t("复制结果")}</button>
        </div>
        <pre className="merge-preview" ref={review} tabIndex={0} dir="ltr"
          aria-label={t("完整合并结果")}>{plan.text || <em>{t("结果为空，写入会清空文件。")}</em>}</pre>
      </>}
      {!view && !problem && <p className="merge-loading" role="status">{t("正在读取冲突版本…")}</p>}
      {problem && <div className="merge-problem" role="alert">
        <p>{t(problem.reason)}</p>
        {problem.backup && <code dir="auto">{problem.backup}</code>}
        {!view && <p>{t("可在外部编辑器或合并工具中解决，返回工作台后刷新。")}</p>}
      </div>}
      {confirm ? (
        <div className="workspace-dialog-actions">
          <p role="alert">{t("未写入的编辑将丢失。")}</p>
          <button type="button" className="secondary-action" autoFocus onClick={() => setConfirm("")}>{t("继续编辑")}</button>
          <button type="button" className="primary-action danger-action" onClick={() => leave(confirm, true)}>
            {t(confirm === "close" ? "放弃编辑" : "放弃并重新读取")}
          </button>
        </div>
      ) : (
        <div className="workspace-dialog-actions">
          {view && (markerIndex >= 0
            ? <button type="button" className="text-action warn" onClick={() => setIndex(markerIndex)}>
                {t("第 {index} 块仍有冲突标记", { index: markerIndex + 1 })}
              </button>
            : <p>{t("仅写入工作区，核对后再单独暂存。")}</p>)}
          {problem && <button type="button" className="secondary-action" onClick={() => leave("reload")}>{t("重新读取冲突")}</button>}
          <button type="button" className="secondary-action" disabled={busy} onClick={goBack}>{t(plan ? "返回编辑" : "关闭")}</button>
          {view && (plan ? (
            <button type="button" className="primary-action" disabled={busy || Boolean(problem)} onClick={write}>{t("写入工作区")}</button>
          ) : (
            <button type="button" className="primary-action" disabled={busy || !ready} onClick={prepare}>
              <GitMerge size={15} />{t("预览合并结果")}
            </button>
          ))}
        </div>
      )}
    </WorkspaceDialog>
  );
}
