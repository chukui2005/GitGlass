import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowClockwise, ArrowLeft, ArrowSquareOut, GitBranch } from "@phosphor-icons/react";
import { useI18n } from "./i18n.js";
import { WorkspaceDialog } from "./workspace-tabs.jsx";
import { GitHubPreview, GitHubRows, PullDetail, RunDetail } from "./github-details.jsx";
import { githubProblem } from "./github-labels.js";
import { watchAfterRead } from "./github-watch.jsx";
import "./github.css";

const first = { view: "pulls" };
const views = { pulls: "审查", runs: "工作流", releases: "发布记录" };
const results = { create: "PR 已创建。", merge: "PR 已合并。", rerun: "已请求重跑，请刷新查看进度。" };

function Connect({ remotes, onConnect, reload }) {
  const { t } = useI18n();
  const initial = remotes.find(row => row.remote === "origin") || remotes[0];
  function submit(event) {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem("token");
    const token = field.value.trim();
    field.value = "";
    const remote = remotes.find(row => row.remote === event.currentTarget.elements.namedItem("remote").value);
    if (remote) onConnect({ ...remote, token });
  }
  return (
    <form className="gh-detail gh-form" onSubmit={submit} autoComplete="off">
      <h3>{t("连接当前仓库")}</h3>
      {!initial ? (
        <>
          <p>{t("未找到 GitHub.com 远程。请在分支菜单中添加 HTTPS 或 SSH 远程。")}</p>
          <button type="button" className="secondary-action" onClick={reload}>{t("重新检测")}</button>
        </>
      ) : (
        <>
          <label>{t("远程仓库")}
            <select name="remote" defaultValue={initial.remote}>
              {remotes.map(row => <option value={row.remote} key={row.remote}>{row.remote} {row.slug}</option>)}
            </select>
          </label>
          <label>{t("个人访问令牌（可选）")}
            <input type="password" name="token" autoComplete="off" spellCheck={false} maxLength={512} />
          </label>
          <p>{t("留空可浏览公开仓库。令牌仅用于当前工作台，断开或切换仓库后清除。")}</p>
          <p>{t("按需授予此仓库的内容、拉取请求和 Actions 权限。写入需单独确认。")}</p>
          <button type="submit" className="primary-button">{t("连接 GitHub")}</button>
        </>
      )}
    </form>
  );
}

function Compose({ branch, value, update, onPlan }) {
  const { t } = useI18n();
  const change = event => {
    const { name, type, checked, value: text } = event.target;
    update({ ...value, [name]: type === "checkbox" ? checked : text });
  };
  return (
    <form className="gh-detail gh-form" onSubmit={event => { event.preventDefault(); onPlan(value); }}>
      <h3>{t("创建 PR")}</h3>
      <div className="gh-branch"><GitBranch size={16} />{t("来源分支")} <bdi>{branch}</bdi></div>
      <label>{t("目标分支")}<input name="base" value={value.base} onChange={change} required maxLength={255} /></label>
      {value.base === branch && <p>{t(githubProblem("branch"))}</p>}
      <label>{t("PR 标题")}<input name="title" value={value.title} onChange={change} required maxLength={256} /></label>
      <label>{t("PR 说明")}<textarea name="body" value={value.body} onChange={change} rows={4} maxLength={20000} /></label>
      <label className="gh-line"><input name="draft" type="checkbox" checked={value.draft} onChange={change} />
        {t("创建为草稿")}</label>
      <button type="submit" className="primary-button"
        disabled={!value.base.trim() || value.base === branch || !value.title.trim()}>{t("预览 PR")}</button>
    </form>
  );
}

export default function GitHubDialog({ api, onClose, watch, onWatch, initialRun }) {
  const { t } = useI18n();
  const [connection, setConnection] = useState(null);
  const [route, setRoute] = useState(first);
  const [data, setData] = useState(null);
  const [compose, setCompose] = useState(null);
  const [plan, setPlan] = useState(null);
  const [busy, setBusy] = useState("read");
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const session = connection?.session;
  const viewingWatchedRun = route.view === "run" && route.id === watch?.id;
  const body = useRef(null);
  const latest = useRef({ sequence: 0 });

  const perform = useCallback(async (kind, request, apply, owner) => {
    const ticket = ++latest.current.sequence;
    setProblem("");
    setBusy(kind);
    const result = await request().catch(() => ({ ok: false, reason: kind === "write" ? "uncertain" : "network" }));
    const stale = ticket !== latest.current.sequence;
    // If the dialog closed, the launcher still needs to show the outcome.
    if (!result.ok && owner) onWatch(current => watchAfterRead(current, owner, result, !stale));
    if (stale) return;
    setBusy("");
    if (result.ok) apply(result);
    else {
      setProblem(githubProblem(result.reason));
      if (result.reason === "session") {
        setConnection(null);
        onWatch(null);
        setCompose(null);
      }
    }
  }, [onWatch]);

  const load = useCallback((target, current) => {
    setRoute(target);
    setData(null);
    perform("read", () => api.readGitHub(current.id, target), setData, {
      session: current.id, id: target.view === "run" ? target.id : null,
    });
  }, [api, perform]);

  const identify = useCallback(() => {
    perform("read", () => api.getGitHubStatus(), status => {
      setConnection(status);
      const resume = initialRun && initialRun.session === status.session?.id;
      if (status.expired || (initialRun && !resume)) {
        onWatch(null);
        setProblem(githubProblem("session"));
      }
      if (status.session) load(resume ? { view: "run", id: initialRun.id } : first, status.session);
    });
  }, [api, initialRun, load, onWatch, perform]);

  useEffect(() => {
    const active = latest.current;
    identify();
    return () => { active.sequence++; };
  }, [identify]);

  useEffect(() => {
    if (!watch || !viewingWatchedRun || !session || busy || plan) return;
    if (!watch.finished && data?.run?.state !== "completed") return;
    onWatch(null);
    if (problem || data?.run?.state === "completed") return;
    if (watch.reason) setProblem(githubProblem(watch.reason));
    else load(route, session);
  }, [data, load, route, watch, onWatch, session, busy, plan, problem, viewingWatchedRun]);

  useEffect(() => {
    if (busy || problem || !body.current) return;
    // Keep keyboard focus on a useful control instead of the whole scroll area.
    const target = body.current.querySelector('button:not(:disabled), select, input:not(:disabled)');
    if (target && !body.current.contains(document.activeElement)) target.focus({ preventScroll: true });
  }, [busy, compose, data, plan, problem]);

  function go(target) {
    setNotice("");
    load(target, session);
  }
  function openPage(target) {
    perform("read", () => api.openGitHub(session.id, target), () => {});
  }
  function disconnect() {
    perform("connect", () => api.disconnectGitHub(), () => {
      onWatch(null);
      setConnection(null);
      setData(null);
      setNotice("");
      identify();
    });
  }
  function connect(input) {
    perform("connect", () => api.connectGitHub(input), result => {
      setConnection(result);
      load(first, result.session);
    });
  }
  function preview(input) {
    setNotice("");
    perform("plan", () => api.prepareGitHub(session.id, input), result => {
      setPlan(result.plan);
    }, { session: session.id });
  }
  function cancel() {
    if (plan) api.cancelGitHub(plan.operationId).catch(() => {});
    setPlan(null);
  }
  function confirm() {
    setPlan(null);
    perform("write", () => api.executeGitHub(session.id, plan.operationId), result => {
      setNotice(results[plan.kind]);
      setCompose(null);
      load(result.target, session);
    }, { session: session.id });
  }
  const browsing = session && !plan && !compose;
  const detail = route.view === "run" || route.view === "pull";
  const back = () => {
    if (plan) cancel();
    else if (compose) { setCompose(null); setProblem(""); }
    else if (route.parent) go(route.parent);
    else if (detail) go(route.view === "pull" ? first : { view: "runs" });
    else onClose();
  };
  const onGo = next => go({ ...next, parent: route });
  const openRun = watch && !watch.finished && !viewingWatchedRun;
  return (
    <WorkspaceDialog title={t("GitHub 协作")} className="github-dialog" busy={!!busy && busy !== "read"}
      onClose={() => { cancel(); onClose(); }} onBack={back}>
      <fieldset aria-label={t("GitHub 协作")} disabled={!!busy} className="gh-content">
        {session && (
          <div className="gh-account">
            <strong><bdi>{session.slug}</bdi></strong>
            <span>{session.login ? "@" + session.login : t("公开只读")}</span>
            {browsing && (
              <button type="button" className="text-action" onClick={disconnect}>{t("断开连接")}</button>
            )}
          </div>
        )}
        {browsing && (
          <div className="gh-nav">
            {detail ? (
              <button type="button" className="text-action" onClick={back}><ArrowLeft size={15} />{t("返回")}</button>
            ) : Object.entries(views).map(([key, value]) => (
              <button key={key} type="button" aria-pressed={key === route.view} onClick={() => go({ view: key })}>{t(value)}</button>
            ))}
            <button type="button" className="icon-button" aria-label={t("刷新 GitHub")} onClick={() => go(route)}>
              <ArrowClockwise size={16} />
            </button>
            <button type="button" className="text-action" onClick={() => openPage(route)}>
              {t("在 GitHub 查看")} <ArrowSquareOut size={14} />
            </button>
          </div>
        )}
        {notice && <p role="status" className="gh-feedback">{t(notice)}</p>}
        {problem && <div className="gh-feedback" role="alert">{t(problem)}
          {!session && !connection && <button type="button" className="text-action" onClick={identify}>{t("重新检测")}</button>}
        </div>}
        {busy && <p className="gh-hint" role="status">{t(busy === "write" ? "正在提交请求…" : "正在读取…")}</p>}
        <div className="gh-scroll" ref={body}>
          {connection && !session && <Connect remotes={connection.remotes} onConnect={connect} reload={identify} />}
          {plan && <GitHubPreview plan={plan} cancel={cancel} confirm={confirm} />}
          {!plan && compose && <Compose branch={compose.branch} value={compose} update={setCompose} onPlan={preview} />}
          {browsing && data && (<>
              {route.view === "pulls" && (
                <div className="gh-controls">
                  <label><input type="checkbox" disabled={!data.branch} checked={Boolean(route.mine)}
                    onChange={event => go({ ...first, mine: event.target.checked })} />
                    {t("仅当前分支")} <bdi>{data.branch || t("分离头")}</bdi>
                  </label>
                  {session.login ? (
                    <button type="button" className="primary-button" disabled={!data.branch}
                      onClick={() => setCompose({ kind: "create", branch: data.branch, base: session.defaultBranch, title: "", body: "", draft: false })}>
                      {t("创建 PR")}
                    </button>
                  ) : <button type="button" className="text-action" onClick={disconnect}>{t("使用令牌连接")}</button>}
                </div>
              )}
              {route.view === "pull" && <PullDetail session={session} data={data} onGo={onGo} onPlan={preview} />}
              {route.view === "run" && <RunDetail session={session} data={data} onOpen={openPage} onPlan={preview} watch={watch} onWatch={onWatch} />}
              {!detail && <GitHubRows data={data} view={route.view} onGo={onGo} onOpen={openPage} />}
            </>)}
        </div>
        {browsing && openRun && (
          <button type="button" className="gh-tracking" onClick={() => onGo({ view: "run", id: watch.id })}>
            {t("正在跟踪 {name}", watch)} #{watch.number}
          </button>
        )}
      </fieldset>
    </WorkspaceDialog>
  );
}
