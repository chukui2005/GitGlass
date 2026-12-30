import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { GithubLogo, CheckCircle, Clock, WarningCircle, X } from "@phosphor-icons/react";
import { githubProblem, githubState } from "./github-labels.js";
import { useI18n } from "./i18n.js";

export function watchAfterRead(watch, owner, result, shown = false) {
  if (!watch || watch.finished || watch.session !== owner.session) return watch;
  if (watch.id !== owner.id && result.reason !== "limit") return watch;
  if (result.ok && result.run?.state !== "completed") return watch;
  return shown ? null : { ...watch, finished: true, conclusion: result.run?.conclusion, reason: result.reason };
}

function watchStatus(watch, t) {
  if (!watch) return { label: t("GitHub 协作"), Icon: GithubLogo };
  if (!watch.finished) return { label: t("正在跟踪 {name}", watch), Icon: Clock };
  if (watch.reason) return { label: t(githubProblem(watch.reason)), Icon: WarningCircle };
  if (watch.conclusion === "success") return { label: t("运行成功"), Icon: CheckCircle };
  const message = watch.conclusion ? githubState(watch.conclusion) : "运行结束，请查看结果。";
  return { label: t(message), Icon: WarningCircle };
}

export default function GitHubLauncher({ api, watch, onWatch, disabled, onOpen, dialogOpen }) {
  const { t } = useI18n();
  const trigger = useRef(null);
  useEffect(() => {
    if (!watch || watch.finished) return;
    let stopped = false;
    let timer;
    const poll = async () => {
      const result = await api.readGitHub(watch.session, { view: "run", id: watch.id, summary: true })
        .catch(() => ({ ok: false, reason: "network" }));
      if (stopped) return;
      const next = watchAfterRead(watch, watch, result);
      if (next === watch) timer = setTimeout(poll, watch.interval);
      else onWatch(next);
    };
    timer = setTimeout(poll, watch.interval);
    return () => { stopped = true; clearTimeout(timer); };
  }, [watch, api, onWatch]);

  const { label, Icon } = watchStatus(watch, t);
  return (
    <>
      <button ref={trigger} type="button" className="github-trigger" aria-label={t("GitHub 协作")} title={label}
        aria-haspopup="dialog" disabled={disabled} onClick={() => onOpen(trigger.current)}>
        <Icon size={17} aria-hidden="true" />
      </button>
      {watch?.finished && !dialogOpen && createPortal(
        <aside className="github-alert" role="status">
          <Icon size={18} aria-hidden="true" />
          <button type="button" onClick={() => onOpen(trigger.current)} disabled={disabled}>
            <strong>{label}</strong>
            <bdi>{watch.name} #{watch.number}</bdi>
          </button>
          <button type="button" className="icon-button" onClick={() => onWatch(null)} aria-label={t("关闭提示")}>
            <X size={16} />
          </button>
        </aside>, document.body)}
    </>
  );
}
