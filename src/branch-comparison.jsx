import { useEffect, useMemo, useState } from "react";
import { ArrowRight, ArrowsLeftRight, ArrowClockwise, GitCommit } from "@phosphor-icons/react";
import { WorkspaceDialog } from "./workspace-tabs.jsx";
import { DiffContent } from "./workbench-ui.jsx";
import { useI18n } from "./i18n.js";
import "./branch-comparison.css";

const labels = { A: "新增", M: "修改", D: "删除", R: "重命名", T: "文件类型变化" };

function Endpoint({ title, value, groups, onChange, tip, first }) {
  const { t } = useI18n();
  return (
    <div className="branch-endpoint">
      <label>
        <strong>{title}</strong>
        <select aria-label={title} value={value} onChange={event => onChange(event.target.value)}
          data-initial-focus={first || undefined} title={value}>
          {!value && <option value="" disabled>{t("重新选择分支")}</option>}
          {groups.map(([name, rows]) => rows.length > 0 && (
            <optgroup key={name} label={t(name)}>
              {rows.map(ref => <option key={ref} value={ref}>{ref}</option>)}
            </optgroup>
          ))}
        </select>
      </label>
      <div>{tip && <>
        <GitCommit size={15} /><code title={tip.commit}>{tip.commit.slice(0, 10)}</code>
        <span>{t("独有提交 {count}", { count: tip.unique })}</span>
      </>}</div>
    </div>
  );
}

function BranchFile({ api, id, index, file }) {
  const { t } = useI18n();
  const [patch, setPatch] = useState(null);
  useEffect(() => {
    let current = true;
    api.getBranchDiff(id, index).then(result => {
      if (current) setPatch(result);
    }).catch(() => {
      if (current) setPatch({ ok: false, reason: "无法读取这份文件差异，请重新比较。" });
    });
    return () => { current = false; };
  }, [api, id, index]);
  return (
    <section className="branch-patch" aria-label={t("文件差异")}>
      <header>
        <span>{t(labels[file.status[0]] || "修改")}</span>
        {file.oldPath && <><code title={file.oldPath}>{file.oldPath}</code><ArrowRight size={14} /></>}
        <code title={file.path}>{file.path}</code>
      </header>
      {!patch ? <p role="status">{t("正在读取文件差异…")}</p>
        : !patch.ok ? <p role="alert">{t(patch.reason)}</p>
          : patch.binary ? <p role="status">{t("二进制文件差异")}</p>
            : <>
              {patch.truncated && <p role="status">{t("Diff 已截断，可在命令账本复制真实命令后在终端查看完整输出。")}</p>}
              <DiffContent diff={patch.diff} titlePath={file.oldPath ? undefined : file.path} />
            </>}
    </section>
  );
}

function Results({ api, view }) {
  const { t } = useI18n();
  const [index, setIndex] = useState(0);
  if (!view) return <p role="status">{t("正在比较分支…")}</p>;
  if (!view.ok) return <p role="alert">{t(view.reason || "无法比较分支，请检查本地提交是否完整后重试。")}</p>;
  if (!view.files.length) {
    return <p role="status">{t(view.base.commit === view.target.commit
      ? "两个分支指向同一提交，没有文件差异。" : "两个分支的文件内容相同。")}</p>;
  }

  function move(event) {
    const last = view.files.length - 1;
    const next = { ArrowUp: Math.max(0, index - 1), ArrowDown: Math.min(last, index + 1), Home: 0, End: last }[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    setIndex(next);
    event.currentTarget.querySelectorAll("button")[next]?.focus();
  }

  return (
    <div className="branch-results">
      <section className="branch-files">
        <header aria-live="polite">{t("变更文件 {count}", { count: view.files.length })}</header>
        <div onKeyDown={move} role="group" aria-label={t("变更文件")}>
          {view.files.map((file, row) => (
            <button type="button" key={row} aria-pressed={row === index} tabIndex={row === index ? 0 : -1}
              title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
              onClick={() => setIndex(row)}>
              <span data-status={file.status[0]}>{file.status[0]}</span>
              <bdi>{file.path}</bdi>
            </button>
          ))}
        </div>
      </section>
      <BranchFile key={index} api={api} id={view.id} file={view.files[index]} index={index} />
    </div>
  );
}

function Comparison({ api, groups, base, target, change }) {
  const { t } = useI18n();
  const [response, setResponse] = useState(null);
  const view = response?.base === base && response?.target === target ? response.result : null;
  useEffect(() => {
    if (!base || !target) return;
    let current = true;
    api.compareBranches(base, target).then(result => {
      if (current) setResponse({ base, target, result });
    }).catch(() => {
      if (current) setResponse({ base, target, result: { ok: false } });
    });
    return () => { current = false; };
  }, [api, base, target]);
  const swap = () => change([target, base]);
  return <>
    <div className="branch-endpoints">
      <Endpoint first title={t("基准分支")} value={base} groups={groups} tip={view?.base}
        onChange={next => next === target ? swap() : change([next, target])} />
      <button type="button" className="secondary-action" onClick={swap} disabled={!base || !target}
        aria-label={t("交换比较方向")} title={t("交换比较方向")}><ArrowsLeftRight size={18} /></button>
      <Endpoint title={t("对比分支")} value={target} groups={groups} tip={view?.target}
        onChange={next => next === base ? swap() : change([base, next])} />
    </div>
    {base && target ? <Results key={view?.id || "pending"} api={api} view={view} />
      : <p role="alert">{t("原分支已不可用，请重新选择分支。")}</p>}
  </>;
}

export default function BranchComparison({ api, refs, loading, truncated, reason, refresh, onClose }) {
  const { t } = useI18n();
  const [selection, change] = useState([]);
  const [local, remote] = useMemo(() => ["local", "remote"].map(kind =>
    refs.filter(entry => entry.kind === kind && entry.commit).map(entry => entry.fullName)), [refs]);
  const groups = [["本地分支", local], ["远程跟踪分支", remote]];
  const candidates = [...local, ...remote];
  const head = refs.find(entry => entry.head)?.fullName;
  const initial = candidates.includes(head) ? head : candidates[0];
  const selected = ref => candidates.includes(ref) ? ref : "";
  const base = selection.length ? selected(selection[0]) : initial;
  const target = selection.length ? selected(selection[1]) : candidates.find(ref => ref !== base);
  function reread() {
    // A deleted endpoint must be chosen again, even if a third branch exists.
    if (base && target) change([base, target]);
    refresh();
  }
  return (
    <WorkspaceDialog title={t("比较分支")} className="branch-comparison" onClose={onClose}
      tools={<button type="button" className="secondary-action" disabled={loading} onClick={reread}>
        <ArrowClockwise size={15} />{t("重新比较")}
      </button>}>
      {truncated && <p role="status">{t("引用列表已截断，仅显示部分分支与标签。")}</p>}
      {loading ? <p role="status">{t("正在读取分支…")}</p>
        : reason && candidates.length < 2 ? <p role="alert">{t(reason)}</p>
          : candidates.length < 2 ? <p role="status">{t("至少需要两个本地分支或远程跟踪分支。")}</p>
            : <Comparison api={api} groups={groups}
              base={base} target={target} change={change} />}
    </WorkspaceDialog>
  );
}
