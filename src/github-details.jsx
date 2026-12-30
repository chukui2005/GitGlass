import { useState } from "react";
import { ArrowSquareOut, CaretRight, GitBranch, GitPullRequest, Package } from "@phosphor-icons/react";
import { useI18n } from "./i18n.js";
import { githubActions } from "./github-actions.js";
import { githubState } from "./github-labels.js";

function RunState({ run }) {
  const { t } = useI18n();
  const state = run.conclusion || run.state;
  return <span className="gh-state" data-state={state}>{t(githubState(state))}</span>;
}

function WorkflowRow({ run, onGo }) {
  return (
    <button type="button" className="gh-row" onClick={() => onGo({ view: "run", id: run.id })}>
      <RunState run={run} />
      <span><strong><bdi>{run.name}</bdi> #{run.number}</strong><small><bdi>{run.branch}</bdi> <code>{run.sha.slice(0, 9)}</code></small></span>
      <CaretRight size={15} aria-hidden="true" />
    </button>
  );
}

export function GitHubRows({ view, data, onGo, onOpen }) {
  const { t } = useI18n();
  const empty = { pulls: "没有开放的 PR。", runs: "尚无工作流运行。", releases: "尚无已发布的版本。" };
  if (!data.rows.length) return <p className="gh-hint">{t(data.more ? "本页没有可显示的记录，请到 GitHub 查看更多。" : empty[view])}</p>;
  return (
    <div className="gh-list">
      {data.rows.map(row => {
        if (view === "runs") return <WorkflowRow run={row} key={row.id} onGo={onGo} />;
        if (view === "pulls") return (
          <button key={row.number} type="button" className="gh-row"
            onClick={() => onGo({ view: "pull", id: row.number })}>
            <GitPullRequest size={18} aria-hidden="true" />
            <span><strong>#{row.number} <bdi>{row.title}</bdi></strong>
              <small><bdi>{row.head}</bdi> → <bdi>{row.base}</bdi> @{row.author}</small>
            </span>
            {row.draft ? <small>{t("草稿")}</small> : <CaretRight size={15} aria-hidden="true" />}
          </button>
        );
        return (
          <button key={row.id} type="button" className="gh-row"
            onClick={() => onOpen({ view: "release", tag: row.tag })}>
            <Package size={18} aria-hidden="true" />
            <span><strong><bdi>{row.title || row.tag}</bdi></strong><small>{row.tag} {row.date} {t("{count} 个附件", row)}</small></span>
            <small>{t(row.prerelease ? "预发布" : "正式版")} <ArrowSquareOut size={14} aria-hidden="true" /></small>
          </button>
        );
      })}
      {data.more && <p className="gh-hint">{t("仅显示最近 20 条，请到 GitHub 查看更多。")}</p>}
    </div>
  );
}

function BranchPair({ source, target, sha }) {
  return (
    <div className="gh-branch"><GitBranch size={16} aria-hidden="true" />
      <bdi>{source}</bdi>{target && <> → <bdi>{target}</bdi></>}<code title={sha}>{sha.slice(0, 10)}</code>
    </div>
  );
}

export function PullDetail({ data, session, onGo, onPlan }) {
  const { t } = useI18n();
  const { pr, checks, ready } = data;
  const [method, setMethod] = useState(session.mergeMethods[0]);
  return (
    <section className="gh-detail">
      <h3>#{pr.number} <bdi>{pr.title}</bdi></h3>
      <BranchPair source={pr.head} target={pr.base} sha={pr.sha} />
      <p>@{pr.author} {t("{commits} 次提交，{files} 个文件", pr)}</p>
      <div className="gh-line">
        <strong>{t(githubState(pr.state === "clean" && !ready ? "blocked" : pr.state))}</strong>
        {ready && method && (
          <>
            <select aria-label={t("合并方式")} value={method} onChange={event => setMethod(event.target.value)}>
              {session.mergeMethods.map(value => <option key={value} value={value}>{value}</option>)}
            </select>
            <button type="button" className="primary-button"
              onClick={() => onPlan({ kind: "merge", id: pr.number, method })}>{t("预览合并")}</button>
          </>
        )}
      </div>
      {pr.sameRepository === false ? <p>{t("仅支持合并同一仓库的分支，请在 GitHub 查看。")}</p>
        : pr.state === "clean" && !ready && <p>{t("工作流未全部通过或无法完整核对，请在 GitHub 查看。")}</p>}
      <h4>{t("此提交的工作流")}</h4>
      {checks ? <GitHubRows view="runs" data={checks} onGo={onGo} /> : <p>{t("没有工作流读取权限。")}</p>}
    </section>
  );
}

export function RunDetail({ data, session, onOpen, onPlan, watch, onWatch }) {
  const { t } = useI18n();
  const { run, jobs = [] } = data;
  const watching = watch?.id === run.id && !watch.finished;
  return (
    <section className="gh-detail">
      <h3><bdi>{run.name}</bdi> #{run.number}</h3>
      <BranchPair source={run.branch} sha={run.sha} />
      <p><bdi>{run.title}</bdi></p>
      <div className="gh-line">
        <RunState run={run} />
        <small>{t("第 {attempt} 次运行", run)}</small>
        {run.state !== "completed" && (
          <button type="button" className="secondary-action" onClick={() => onWatch(watching ? null : {
            id: run.id, number: run.number, name: run.name, session: session.id,
            interval: session.login ? 60_000 : 180_000,
          })}>{t(watching ? "停止跟踪" : watch && !watch.finished ? "改为跟踪此运行" : "后台跟踪")}</button>
        )}
        {run.conclusion === "failure" && session.login && !data.jobsDenied && (
          <button type="button" className="primary-button"
            onClick={() => onPlan({ kind: "rerun", id: run.id })}>{t("预览重跑")}</button>
        )}
      </div>
      {watching && <p role="status">{t("关闭窗口后继续跟踪，切换仓库时停止。")}</p>}
      {(data.jobs || data.jobsDenied) && (
        <>
          <h4>{t("失败作业")}</h4>
          {!jobs.length && <p>{t(data.jobsDenied ? "无法读取作业，请在 GitHub 核对权限或运行记录。" : "未获取到失败步骤，请打开原始运行。")}</p>}
          {jobs.map(job => (
            <button type="button" className="gh-row" key={job.id} onClick={() => onOpen({ view: "job", id: run.id, job: job.id })}>
              <ArrowSquareOut size={16} /><span><strong>{job.name}</strong>{job.steps.map((step, i) => <small key={i}>{step}</small>)}</span>
            </button>
          ))}
          {data.more && <p>{t("只检查了前 100 个作业，请打开原始运行查看完整列表。")}</p>}
        </>
      )}
    </section>
  );
}

export function GitHubPreview({ plan, cancel, confirm }) {
  const { t } = useI18n();
  const label = t(githubActions[plan.kind]);
  return (
    <section className="gh-detail">
      <h3>{label} <bdi>{plan.slug}</bdi></h3>
      <p>{plan.kind === "merge" && "#" + plan.id + " "}<bdi>{plan.title}</bdi></p>
      {plan.kind === "rerun" && <small>#{plan.number} · {t("第 {attempt} 次运行", plan)}</small>}
      <BranchPair source={plan.branch} target={plan.base} sha={plan.sha} />
      {plan.baseSha && <small>{t("目标提交")} <code>{plan.baseSha.slice(0, 10)}</code></small>}
      {plan.draft && <strong>{t("草稿")}</strong>}
      {plan.body && <p className="gh-body">{plan.body}</p>}
      {plan.method && <p>{t("合并方式")} {plan.method}</p>}
      {plan.kind === "rerun" && <p>{t("将重跑失败作业及其依赖作业，可能消耗 Actions 用量。")}</p>}
      <p>{t("确认后将写入 GitHub。预览五分钟内有效。")}</p>
      <div className="gh-line">
        <button type="button" className="secondary-action" onClick={cancel}>{t("取消")}</button>
        <button type="button" className="primary-button" onClick={confirm}>{t("确认{action}", { action: label })}</button>
      </div>
    </section>
  );
}
