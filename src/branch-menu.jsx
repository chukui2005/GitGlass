import { useEffect, useRef } from "react";
import { ArrowClockwise, ArrowDown, ArrowUp, CaretDown, GitBranch } from "@phosphor-icons/react";
import { t } from "./i18n.js";

export function BranchMenu({ branch, children, onAction }) {
  const menu = useRef(null);
  useEffect(() => {
    const el = menu.current;
    function dismiss(event) {
      if (!el.contains(event.target)) el.open = false;
    }
    function escape(event) {
      if (el.open && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        el.open = false;
        el.querySelector("summary").focus();
      }
    }
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, []);
  return (
    <details className="branch-menu" ref={menu} onToggle={event => {
      const el = event.currentTarget;
      if (el.open) el.style.setProperty("--branch-x", el.getBoundingClientRect().left + "px");
    }}>
      <summary className="top-branch" title={t("管理分支与远程仓库")} aria-label={t("管理分支与远程仓库")} aria-description={branch || undefined}>
        <GitBranch size={15} />
        <code title={branch || ""}><bdi>{branch || "—"}</bdi></code>
        <CaretDown size={12} />
      </summary>
      <div className="branch-popover" onClick={event => {
        if (!event.target.closest("button:enabled")) return;
        menu.current.open = false;
        if (!event.target.closest("[data-worktrees]")) onAction();
      }}>
        {children}
      </div>
    </details>
  );
}

export function SyncButtons({ hasRepo, lastFetch, onFetch, remote, dirty, loading, onPush, onPull, onAction, children }) {
  const shared = !hasRepo ? t("请先打开仓库。") : loading ? t("正在执行其他操作。")
    : !remote?.remotes?.length ? t("请先在分支菜单中添加远程仓库。") : "";
  const fetchTitle = shared || (lastFetch
    ? t("本次会话上次获取：{time}", { time: lastFetch.toLocaleString() })
    : t("获取远程更新（先查看计划，不会立即执行）"));
  const pushReason = shared || (remote.upstream && remote.ahead <= 0 ? t("没有待推送的提交。") : "");
  const pullReason = shared || (!remote.upstream ? t("当前分支尚未配置上游分支。")
    : dirty ? t("请先提交或搁置改动。")
    : remote.behind <= 0 ? t("没有待拉取的提交，可先获取远程更新。") : "");
  return (
    <div className="sync-buttons">
      <button type="button" disabled={!!shared} title={fetchTitle}
        aria-label={t("获取远程更新（先查看计划）")} onClick={() => { onAction(); onFetch(); }}>
        <ArrowClockwise size={15} />
        <span className="fetch-label">{t("获取")}</span>
        {lastFetch && <time dateTime={lastFetch.toISOString()}>{lastFetch.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}</time>}
      </button>
      {hasRepo && (
        <>
          <button type="button" disabled={!!pullReason} title={pullReason || t("拉取")}
            aria-label={t("拉取")} onClick={() => { onAction(); onPull(); }}>
            <ArrowDown size={15} />{t("拉取")}{remote?.behind > 0 && <b>{remote.behind}</b>}
          </button>
          <button type="button" disabled={!!pushReason} title={pushReason || t(remote?.upstream ? "推送" : "首次推送并设置上游")}
            aria-label={t("推送")} onClick={() => { onAction(); onPush(); }}>
            <ArrowUp size={15} />{t("推送")}{remote?.ahead > 0 && <b>{remote.ahead}</b>}
          </button>
        </>
      )}
      {children}
    </div>
  );
}
