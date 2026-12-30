import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { GithubLogo, CheckCircle, Clock, WarningCircle, X } from "@phosphor-icons/react";
import { githubProblem } from "./github-labels.js";
import { useI18n } from "./i18n.js";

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
      if (!result.ok || result.run.state === "completed") {
        onWatch({ ...watch, finished: true, conclusion: result.run?.conclusion, reason: result.reason });
      } else {
        timer = setTimeout(poll, watch.interval);
      }
    };
    timer = setTimeout(poll, watch.interval);
    return () => { stopped = true; clearTimeout(timer); };
  }, [watch, api, onWatch]);

  const success = watch?.conclusion === "success";
  const label = !watch ? t("GitHub 协作") : !watch.finished ? t("正在跟踪 {name}", watch)
    : watch.reason ? t(githubProblem(watch.reason))
    : success ? t("运行成功") : t("运行结束，请查看结果。");
  const Icon = !watch ? GithubLogo : !watch.finished ? Clock : success ? CheckCircle : WarningCircle;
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
