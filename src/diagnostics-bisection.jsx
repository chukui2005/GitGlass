import { useEffect, useRef, useState } from "react";
import { Copy, FolderOpen } from "@phosphor-icons/react";
import { t } from "./i18n.js";
import { RemovalDraft } from "./worktree-form.jsx";

const labels = { good: "正常", bad: "异常", skip: "跳过" };
const actions = { start: "开始排查", mark: "确认判断", keep: "结束排查", remove: "确认移除" };
const failed = "无法确认排查进度。请核对命令账本和工作树，再重新打开诊断。";

const stepFocus = { className: "bisect-focus", tabIndex: -1 };

function Commit({ commit }) {
  return <div className="bisect-commit"><code title={commit.oid}>{commit.oid.slice(0, 12)}</code><bdi>{commit.subject}</bdi></div>;
}

function RangeSummary({ range, preview = false }) {
  if (range.current) return (
    <>
      <p>{t("剩余 {remaining} / {initial} 个候选", range)}</p>
      {preview ? <h4>{t("下一次测试")}</h4> : <h3 {...stepFocus}>{t("当前待测提交")}</h3>}
      <Commit commit={range.current} />
    </>
  );
  if (range.firstBad) return (
    <><h3 {...stepFocus}>{t("首个异常提交")}</h3><Commit commit={range.firstBad} /></>
  );
  return (
    <>
      <h3 {...stepFocus}>{t("仍有 {count} 个可疑提交", { count: range.suspects.length })}</h3>
      <p>{t("跳过的提交可能包含问题，暂时无法唯一定位。")}</p>
      <ul>{range.suspects.map(oid => <li key={oid}><code>{oid}</code></li>)}</ul>
    </>
  );
}

function Start({ input, setInput, commits, choose, prepare, disabled }) {
  const field = key => ({
    value: input[key], onChange: event => setInput({ ...input, [key]: event.target.value }),
    autoComplete: "off", spellCheck: false, required: true,
  });
  return (
    <form onSubmit={event => { event.preventDefault(); prepare(input); }}>
      <h3 {...stepFocus}>{t("从哪次提交开始出现问题？")}</h3>
      <p>{t("从历史列表选择，或输入至少 7 位的提交号。GitGlass 会选取中间版本，供你在单独的目录里测试。")}</p>
      <fieldset disabled={disabled} className="bisect-fields">
        <datalist id="bisect-commits">
          {commits.map(commit => <option key={commit.hash} value={commit.hash}>{commit.subject}</option>)}
        </datalist>
        <label>{t("已知正常")}<input {...field("good")} list="bisect-commits" maxLength={64} placeholder={t("输入提交号")} /></label>
        <label>{t("已知异常")}<input {...field("bad")} list="bisect-commits" maxLength={64} /></label>
        <div className="bisect-folder">
          <label htmlFor="bisect-parent">{t("仓库外的父目录")}</label>
          <div className="diagnostic-row">
            <input id="bisect-parent" value={input.parent} readOnly placeholder={t("选择新工作树的位置")} />
            <button type="button" className="secondary-action" onClick={choose}><FolderOpen size={16} />{t("选择目录")}</button>
          </div>
        </div>
        <label>{t("新目录名")}<input {...field("name")} maxLength={120} /></label>
      </fieldset>
      <p>{t("排查进度仅在本次运行中保留。退出应用会留下隔离工作树，你可以在工作树列表中找到它。")}</p>
      <div className="diagnostic-actions"><button type="submit" disabled={disabled} className="primary-button">{t("预览排查范围")}</button></div>
    </form>
  );
}

function Preview({ plan, session, draft, execute, cancel, busy }) {
  const [confirmation, setConfirmation] = useState("");
  const { range, kind, verdict, path, command } = plan;
  return (
    <form onSubmit={event => { event.preventDefault(); execute(confirmation); }}>
      <h3 {...stepFocus}>{t(actions[kind])}</h3>
      {verdict && <p>{t("将 {hash} 标为{verdict}", { hash: session.range.current.oid.slice(0, 12), verdict: t(labels[verdict]) })}</p>}
      {range && <p>{t("正常起点 {good}，异常起点 {bad}。", {
        good: range.good.slice(0, 10), bad: range.originalBad.slice(0, 10),
      })}</p>}
      {range && <RangeSummary range={range} preview />}
      {path && <><h4>{t("隔离工作树")}</h4><code className="bisect-path">{path}</code></>}
      {command && <><h4>{t("将执行的命令")}</h4><pre>{command}</pre></>}
      {kind === "keep" && <p>{t(path ? "仅结束排查并保留目录，之后请自行管理这个工作树。" : "结束本次排查，清除判断记录。")}</p>}
      {kind === "remove" && <>
        <RemovalDraft draft={draft} />
        <label>{t("这将移除隔离目录并结束排查。请输入目录名 {name} 确认。", { name: plan.confirmation })}
          <input value={confirmation} autoComplete="off" disabled={busy} onChange={event => setConfirmation(event.target.value)} />
        </label>
      </>}
      <div className="diagnostic-actions">
        <button type="button" className="secondary-action" onClick={cancel} disabled={busy}>{t("返回")}</button>
        <button type="submit" className="primary-button" disabled={busy || (kind === "remove" && confirmation !== plan.confirmation)}>
          {t(actions[kind])}
        </button>
      </div>
    </form>
  );
}

function Running({ session, prepare, disabled }) {
  const [copied, setCopied] = useState("");
  const { range, path, revision, checkout } = session;
  const { current, history } = range;
  async function copy() {
    try { await navigator.clipboard.writeText(path); setCopied("已复制目录路径"); }
    catch { setCopied("无法复制，请选中上方路径手动复制。"); }
  }
  return (
    <>
      <RangeSummary range={range} />
      {path && (
        <div className="bisect-location">
          {!current && <p>{t("检出版本")} <code title={checkout}>{checkout.slice(0, 12)}</code></p>}
          <code className="bisect-path">{path}</code>
          <button type="button" onClick={copy} className="text-action"><Copy size={14} />{t("复制目录路径")}</button>
          {copied && <span role="status">{t(copied)}</span>}
        </div>
      )}
      {current && (
        <>
          <p>{t("在上面的隔离目录里测试，再标记结果。切换前请移走测试产物，包括忽略的文件。")}</p>
          <div className="diagnostic-actions verdicts">
            {Object.keys(labels).map(verdict =>
              <button type="button" key={verdict} className="secondary-action" disabled={disabled} data-verdict={verdict}
                onClick={() => prepare({ kind: "mark", revision, verdict })}>{t(labels[verdict])}</button>)}
          </div>
        </>
      )}
      {history.length > 0 && (
        <details open className="bisect-history">
          <summary>{t("判断记录（{count}）", { count: history.length })}</summary>
          <ol>{history.map(item => <li key={item.oid}><span>{t(labels[item.verdict])}</span><Commit commit={item} /></li>)}</ol>
        </details>
      )}
      <div className="diagnostic-actions">
        <button type="button" disabled={disabled} className="secondary-action" onClick={() => prepare({ kind: "keep", revision })}>
          {t(path ? "保留目录并结束" : "结束排查")}
        </button>
        {path && <button type="button" disabled={disabled} className="secondary-action" onClick={() => prepare({ kind: "remove", revision })}>
          {t("移除目录并结束")}
        </button>}
      </div>
    </>
  );
}

export default function Bisection({ api, commits = [], draft, onRefresh, busy, setBusy, plan, setPlan }) {
  const [session, setSession] = useState(undefined);
  const [input, setInput] = useState({ kind: "start", good: "", bad: "HEAD", parent: "", name: "gitglass-bisect" });
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState("");
  const body = useRef(null);
  const focusAfter = useRef(false);
  useEffect(() => {
    let active = true;
    api.bisectionStatus().then(value => { if (active) setSession(value); }).catch(() => {
      if (active) setError({ reason: failed });
    });
    return () => { active = false; };
  }, [api]);
  useEffect(() => {
    if (busy || !focusAfter.current) return;
    const target = body.current?.querySelector(".bisect-focus");
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "start" });
    focusAfter.current = Boolean(plan);
  }, [busy, plan]);
  async function run(action) {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice("");
    try { await action(); }
    catch { setPlan(null); setError({ reason: failed, path: plan?.path }); }
    finally { setBusy(false); }
  }
  const choose = () => run(async () => {
    const result = await api.chooseWorktreeParent();
    if (!result.canceled) setInput({ ...input, parent: result.path });
  });
  const prepare = data => run(async () => {
    focusAfter.current = true;
    const result = await api.prepareBisection(data);
    if (result.ok) setPlan(result.plan);
    else setError(result);
  });
  const execute = confirmation => run(async () => {
    const request = { operationId: plan.operationId };
    if (plan.kind === "remove") request.confirmation = confirmation;
    const result = await api.executeBisection(request);
    setPlan(null);
    if (result.ok) {
      setSession(result.session);
      if (!result.session) setNotice(result.removedPath ? "排查已结束，隔离工作树已移除。" : "排查已结束。");
    } else {
      setError(result);
      setSession(await api.bisectionStatus());
    }
    if (result.execution) {
      let refreshed = false;
      try { refreshed = await onRefresh(result.execution, result.removedPath, result.worktreesChanged); }
      catch { /* The operation result is still known. */ }
      if (result.ok && !refreshed) setError({ reason: "工作树操作已完成，但工作台刷新失败。请检查仓库状态，避免重复执行。" });
    }
  });
  function content() {
    if (plan) return <Preview {...{ plan, session, draft, busy, execute }} cancel={() => setPlan(null)} />;
    if (session) return <Running session={session} prepare={prepare} disabled={busy} />;
    if (session === null) return <Start {...{ input, setInput, commits, choose, prepare }} disabled={busy} />;
    return !error && <p role="status" {...stepFocus}>{t("正在读取…")}</p>;
  }
  return (
    <section className="diagnostic-section" ref={body} aria-busy={busy}>
      {error && <p role="alert" {...stepFocus}>{t(error.reason)}{error.path && <code className="bisect-path">{error.path}</code>}</p>}
      {notice && <p role="status" {...stepFocus}>{t(notice)}</p>}
      {content()}
    </section>
  );
}
