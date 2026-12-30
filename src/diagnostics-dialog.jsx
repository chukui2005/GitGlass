import { useEffect, useRef, useState } from "react";
import { ArrowClockwise, ArrowLeft, CircleNotch, Folders, GitMerge, MagnifyingGlass } from "@phosphor-icons/react";
import { t, useI18n } from "./i18n.js";
import { WorkspaceDialog } from "./workspace-tabs.jsx";
import Bisection from "./diagnostics-bisection.jsx";
import "./diagnostics.css";

const panels = [
  ["merge", "合并预测", GitMerge],
  ["assets", "大文件与子模块", Folders],
  ["bisect", "二分排查", MagnifyingGlass],
];
const unavailable = "无法读取诊断数据，请重试。";

function useInspection(read) {
  const [attempt, setAttempt] = useState(0);
  const [data, setData] = useState(null);
  useEffect(() => {
    let active = true;
    read().catch(() => ({ ok: false, reason: unavailable })).then(result => {
      if (active) setData(result);
    });
    return () => { active = false; };
  }, [read, attempt]);
  return [data, () => { setData(null); setAttempt(n => n + 1); }];
}

function Inspection({ data, title, reload, pending = false, children }) {
  return (
    <section className="diagnostic-section" aria-busy={!data}>
      <div className="diagnostic-row">
        <h3>{t(title)}</h3>
        <button type="button" className="text-action" disabled={!data || pending} onClick={reload}>
          <ArrowClockwise size={14} />{t("刷新")}
        </button>
      </div>
      {!data ? <p role="status">{t("正在读取…")}</p>
        : !data.ok ? <p role="alert">{t(data.reason)}</p> : children}
    </section>
  );
}

const outcomes = {
  conflict: "预计存在冲突", clean: "未检测到冲突", forward: "可以快进", included: "当前提交已包含对方改动",
};

function MergePrediction({ api }) {
  const [data, reload] = useInspection(api.predictionBranches);
  const [selected, setSelected] = useState("");
  const [result, setResult] = useState(null);
  const pending = result?.pending === true;
  const branches = data?.branches || [];
  const branch = branches.find(item => item.ref === selected) || branches.find(item => item.oid !== data?.head) || branches[0];
  async function inspect(event) {
    event.preventDefault();
    if (pending || !branch) return;
    setResult({ pending: true });
    try { setResult(await api.predictMerge({ ...branch, head: data.head })); }
    catch { setResult({ ok: false, reason: unavailable }); }
  }
  return (
    <Inspection data={data} pending={pending} title="将哪个分支合入当前提交？" reload={() => { setResult(null); reload(); }}>
      {branch ? (
        <form onSubmit={inspect}>
          <div className="prediction-pair">
            <label>{t("当前提交")}<code title={data.head}>HEAD · {data.head.slice(0, 10)}</code></label>
            <ArrowLeft size={17} aria-hidden />
            <label>{t("待合入分支")}
              <select aria-label={t("待合入分支")} disabled={pending} value={branch.ref}
                onChange={event => { setSelected(event.target.value); setResult(null); }}>
                {branches.map(item => <option key={item.ref} value={item.ref}>
                  {item.ref.replace(/^refs\/heads\//, "").replace(/^refs\/remotes\//, "")} · {item.oid.slice(0, 10)}
                </option>)}
              </select>
            </label>
            <button className="primary-button" type="submit" disabled={pending}>{t(pending ? "正在预测…" : "预测合并")}</button>
          </div>
        </form>
      ) : <p>{t("没有可供比较的本地或远程跟踪分支。")}</p>}
      <p>{t("只使用本地已有的提交和 Git 默认合并策略。未提交改动、自定义合并驱动和远程新提交可能影响实际结果。")}</p>
      {result?.ok ? (
        <div className="prediction-result" role="status">
          <h3 data-risk={result.outcome === "conflict"}>{t(outcomes[result.outcome])}</h3>
          <p><bdi>{result.ref}</bdi> · <code title={result.oid}>{result.oid.slice(0, 10)}</code> → <code title={result.head}>{result.head.slice(0, 10)}</code></p>
          {result.paths.length > 0 && <ul>{result.paths.map((name, index) =>
            <li key={index}><bdi>{name}</bdi></li>)}</ul>}
          {result.outcome === "conflict" && <p>{t("合并前请先核对双方改动。Git 可能无法列出每一处冲突。")}</p>}
        </div>
      ) : result?.reason && <p role="alert">{t(result.reason)}</p>}
    </Inspection>
  );
}

const moduleStates = {
  unknown: "无法核实", unmerged: "索引未合并", uninitialized: "尚未初始化", different: "提交不一致", matched: "提交一致",
};
const indexLabels = ["索引版本", "共同祖先", "当前版本", "传入版本"];

function Revision({ label, oid }) {
  return <small>{t(label)} <code title={oid}>{oid.slice(0, 10)}</code></small>;
}

function ModuleEntry({ file }) {
  return (
    <>
      <strong><bdi>{file.path}</bdi></strong>
      <span data-risk={file.state !== "matched" || file.dirty}>
        {file.stages && !file.actual && <>{t("索引未合并")} · </>}
        {t(moduleStates[file.state])}{file.dirty && t(" · 有本地改动")}
      </span>
      {file.expected && <Revision label={indexLabels[0]} oid={file.expected} />}
      {file.stages?.map(({ stage, oid }) => <Revision key={stage} label={indexLabels[stage]} oid={oid} />)}
      {file.actual && <Revision label="检出版本" oid={file.actual} />}
    </>
  );
}

function LfsEntry({ file }) {
  return (
    <>
      <strong><bdi>{file.path}</bdi></strong>
      <span data-risk={file.checkout !== true}>
        {t(file.checkout === null ? "检出状态未知" : file.checkout ? "已检出文件" : "仅有指针或文件缺失")}
      </span>
      <small>{t(file.downloaded === null ? "对象状态未知" : file.downloaded ? "本地已有对象" : "本地缺少对象")} · {file.size.toLocaleString()} B</small>
    </>
  );
}

function Assets({ read, title, empty, Entry }) {
  const [data, reload] = useInspection(read);
  const [limit, setLimit] = useState(30);
  return (
    <Inspection data={data} title={title} reload={() => { setLimit(30); reload(); }}>
      {data?.files?.length ? (
        <>
          <ul className="asset-files">
            {data.files.slice(0, limit).map((file, index) => <li key={index}><Entry file={file} /></li>)}
          </ul>
          {data.files.length > limit && <button type="button" className="text-action" onClick={() => setLimit(limit + 30)}>
            {t("显示更多（还剩 {count} 项）", { count: data.files.length - limit })}
          </button>}
        </>
      ) : <p>{t(empty)}</p>}
    </Inspection>
  );
}

export default function DiagnosticsDialog({ api, commits, drafts, onClose, onRefresh }) {
  useI18n();
  const [page, setPage] = useState("merge");
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState(null);
  const refs = useRef([]);
  function switchTab(event, index) {
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: panels.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const tab = refs.current[(next + panels.length) % panels.length];
    tab.focus();
    tab.click();
  }
  return (
    <WorkspaceDialog className="diagnostics" title={t("仓库诊断")} onClose={onClose}
      busy={busy} onBack={plan ? () => setPlan(null) : onClose}>
      <div className="diagnostic-tabs" role="tablist" aria-label={t("仓库诊断")}>
        {panels.map(([id, label, Icon], index) => (
          <button type="button" key={id} role="tab" id={"tab-" + id} data-initial-focus={index === 0 || undefined}
            ref={node => { refs.current[index] = node; }} aria-selected={page === id} aria-controls={"diagnostic-" + id}
            tabIndex={page === id ? 0 : -1} disabled={busy || Boolean(plan)}
            onKeyDown={event => switchTab(event, index)} onClick={() => setPage(id)}>
            <Icon size={16} aria-hidden />{t(label)}
          </button>
        ))}
      </div>
      {panels.map(([id]) => (
        <div key={id} className="diagnostic-panel" role="tabpanel" aria-labelledby={"tab-" + id}
          id={"diagnostic-" + id} hidden={page !== id}>
          {page === id && id === "merge" && <MergePrediction api={api} />}
          {page === id && id === "assets" && (
            <>
              <p>{t("仅检查本机，不下载文件或初始化子模块。")}</p>
              <Assets read={api.inspectLfs} title="Git LFS 大文件" empty="没有发现 Git LFS 文件。" Entry={LfsEntry} />
              <Assets read={api.inspectSubmodules} title="子模块" empty="索引中没有子模块。" Entry={ModuleEntry} />
            </>
          )}
          {page === id && id === "bisect" && <Bisection {...{ api, commits, onRefresh, busy, setBusy, plan, setPlan }}
            draft={plan?.kind === "remove" ? drafts.get(plan.path) : null} />}
        </div>
      ))}
      {busy && <div className="diagnostic-busy" role="status"><CircleNotch size={16} />{t("正在核实排查状态…")}</div>}
    </WorkspaceDialog>
  );
}
