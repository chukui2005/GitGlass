import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowCounterClockwise, Check, FolderOpen, GitBranch, List, MagnifyingGlass, PencilSimple, Plus, X } from "@phosphor-icons/react";
import { t, useI18n } from "./i18n.js";
import { cyclePath, tabLabels, workspacePaths } from "./workspace-model.js";

export function useRepositoryTabs({ session, current, loading, setLoading, setNotice, openPath }) {
  const { workspace, drafts, gitglass } = session;
  const [dialog, setDialog] = useState(null);
  const opener = useRef(null);
  function present(next) {
    if (!dialog) opener.current = document.activeElement;
    setDialog(next);
  }
  useEffect(() => {
    if (dialog || !opener.current || loading) return;
    const trigger = opener.current;
    opener.current = null;
    if (document.querySelector("dialog[open]")) return;
    if (trigger.isConnected && !trigger.disabled && trigger !== document.body) trigger.focus();
    else document.querySelector('.repository-tabs [aria-selected="true"], .repository-switcher')?.focus();
  }, [dialog, loading]);
  const paths = useMemo(() => workspacePaths(workspace.paths, current.path), [workspace.paths, current.path]);
  const labels = useMemo(() => tabLabels(paths), [paths]);
  const tabs = paths.map((path) => {
    const selected = path === current.path;
    const view = selected ? current : workspace.views.get(path);
    return {
      path, selected, label: labels.get(path), branch: view?.branch,
      changes: view?.changes, hasDraft: Boolean(drafts.get(path)),
    };
  });
  const lastClosed = workspace.closed[0];
  const dismiss = () => setDialog(null);

  async function select(path) {
    if (loading || !path) return;
    if (path === current.path && !current.unavailable) { dismiss(); return; }
    if (!dialog) opener.current = document.activeElement;
    if (dialog?.type !== "recover") dismiss();
    const result = await openPath({ path }, { fromTab: true });
    if (result?.ok === false) {
      setDialog({ type: "recover", path, message: result.message });
    } else dismiss();
  }

  async function closeTab(path) {
    if (loading || !path) return;
    dismiss();
    setLoading(true);
    try {
      const result = await gitglass.closeRepository(path);
      if (!result?.ok) {
        setNotice({ type: "error", text: result?.message || "无法关闭标签，请先切换到其他仓库。" });
        return;
      }
      session.activate(result, current, path);
    } catch {
      setNotice({ type: "error", text: "无法关闭标签，请先切换到其他仓库。" });
    } finally {
      setLoading(false);
    }
  }

  function requestClose(path) {
    if (!path || loading) return;
    if (drafts.get(path)) present({ type: "close", path });
    else closeTab(path);
  }

  return {
    tabs, dialog, lastClosed, select, dismiss, closeTab, requestClose, loading,
    recoveryDraft: dialog?.type === "recover" ? drafts.get(dialog.path) : null,
    show: () => present({ type: "list" }),
    reopen: () => select(lastClosed),
    cycle: (direction) => select(cyclePath(paths, current.path, direction)),
  };
}

function tabDescription(tab) {
  const details = [tab.path, tab.branch];
  if (tab.changes != null) {
    const changes = tab.changes ? t("{count} 个改动", { count: tab.changes }) : t("工作区干净");
    details.push(tab.selected ? changes : t("上次读取为{status}", { status: changes }));
  }
  if (tab.hasDraft) details.push(t("有提交草稿"));
  return details.filter(Boolean).join("\n");
}

function TabStatus({ tab }) {
  return (
    <>
      {tab.branch && <span className="repository-tab-branch"><GitBranch size={13} /><bdi>{tab.branch}</bdi></span>}
      {tab.changes > 0 && <span className="repository-tab-count">{tab.changes}</span>}
      {tab.hasDraft && <PencilSimple className="repository-tab-draft" aria-label={t("有提交草稿")} size={13} />}
    </>
  );
}

const RepositoryTab = memo(function RepositoryTab({ actions, index, focusable, disabled, ...tab }) {
  const { t } = useI18n();
  const description = tabDescription(tab);
  const closeLabel = t("关闭标签 {name}", { name: tab.label });
  return (
    <div className="repository-tab-item" data-active={tab.selected}>
      <button
        type="button" role="tab" disabled={disabled}
        aria-controls="workspace-main" aria-selected={tab.selected}
        title={description} aria-label={tab.label} aria-description={description}
        tabIndex={focusable ? 0 : -1}
        onKeyDown={event => actions.current.navigate(event, index)}
        onClick={() => actions.current.select(tab.path)}
      >
        <strong><bdi>{tab.label}</bdi></strong>
        <TabStatus tab={tab} />
      </button>
      <button
        type="button" className="tab-close" tabIndex={-1} disabled={disabled}
        title={closeLabel} aria-label={closeLabel}
        onClick={() => actions.current.requestClose(tab.path)}
      ><X size={13} /></button>
    </div>
  );
});

export function RepositoryTabs({ manager, disabled, onOpen, children }) {
  const list = useRef(null);
  // Stable handlers for inactive tabs must still see the latest views and drafts.
  const actions = useRef(null);
  useLayoutEffect(() => {
    actions.current = { navigate, select: manager.select, requestClose: manager.requestClose };
  });
  const selectedIndex = manager.tabs.findIndex(tab => tab.selected);
  useLayoutEffect(() => {
    const strip = list.current;
    const selected = strip?.querySelector('[aria-selected="true"]')?.parentElement;
    if (!selected) return;
    // A restored tab grows when its branch and change count arrive. Keep the
    // close button visible too, without interrupting arrow-key navigation.
    const reveal = () => {
      const focused = strip.querySelector('[role="tab"]:focus')?.parentElement;
      (focused || selected).scrollIntoView?.({ block: "nearest", inline: "nearest" });
    };
    reveal();
    if (!globalThis.ResizeObserver) return;
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    observer.observe(selected);
    return () => observer.disconnect();
  }, [selectedIndex, manager.tabs.length]);

  function navigate(event, index) {
    if (event.isComposing || disabled) return;
    const last = manager.tabs.length - 1;
    const next = {
      ArrowLeft: index === 0 ? last : index - 1,
      ArrowRight: index === last ? 0 : index + 1,
      Home: 0, End: last,
    }[event.key];
    if (event.key === "Delete") {
      event.preventDefault();
      manager.requestClose(manager.tabs[index].path);
    } else if (next != null) {
      event.preventDefault();
      list.current.querySelectorAll('[role="tab"]')[next]?.focus();
    }
  }

  return (
    <div className="repository-strip">
      <div className="repository-tabs" role="tablist" aria-label={t("仓库标签")} ref={list}>
        {manager.tabs.map((tab, index) => (
          <RepositoryTab key={tab.path} {...tab} index={index} actions={actions} disabled={disabled}
            focusable={tab.selected || (selectedIndex < 0 && index === 0)} />
        ))}
      </div>
      <button className="icon-button tab-add" type="button" disabled={disabled} onClick={onOpen}
        aria-label={t("在新标签中打开仓库")} title={t("在新标签中打开仓库")}><Plus size={16} /></button>
      <div className="tab-actions">
        {children}
        <button className="icon-button" type="button" disabled={disabled} onClick={manager.show}
          aria-haspopup="dialog" aria-label={t("查看所有标签")} title={t("查看所有标签")}><List size={17} /></button>
      </div>
    </div>
  );
}

export function WorkspaceDialog({ title, className = "", onClose, onBack, tools, busy = false, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal?.();
    dialog?.querySelector("[data-initial-focus]")?.focus();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  const dismiss = () => { if (!busy) onClose(); };
  const back = () => { if (!busy) (onBack || onClose)(); };
  return (
    <dialog
      ref={ref} className={"workspace-dialog " + className} aria-labelledby="workspace-dialog-title"
      onCancel={event => { event.preventDefault(); back(); }}
      onClick={event => { if (event.target === ref.current) dismiss(); }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          back();
        }
      }}
    >
      <div className="workspace-dialog-heading">
        <h2 id="workspace-dialog-title">{title}</h2>
        {tools}
        <button type="button" className="icon-button" disabled={busy}
          aria-label={t("关闭（Esc）")} title={t("关闭（Esc）")} onClick={dismiss}><X size={17} /></button>
      </div>
      {children}
    </dialog>
  );
}

function RecoveryDialog({ manager }) {
  const { dialog, loading, recoveryDraft } = manager;
  const draft = useRef(null);
  const retry = useRef(null);
  useEffect(() => {
    if (!loading) retry.current?.focus();
  }, [loading, dialog]);
  return (
    <WorkspaceDialog title={t("暂时无法打开仓库")} className="tab-recovery" busy={loading} onClose={manager.dismiss}>
      <div className="tab-confirm-body">
        <code dir="auto">{dialog.path}</code>
        <p role="alert">{t(dialog.message)}</p>
        <p>{t("恢复原目录后可重试。当前仓库和工作文件不会改变。")}</p>
        {recoveryDraft && <>
          <div className="recovery-draft-label">
            <label htmlFor="recovery-draft">{t("提交草稿（只读）")}</label>
            <button type="button" className="text-action" onClick={() => {
              draft.current.focus();
              draft.current.select();
            }}>{t("选中草稿")}</button>
          </div>
          <textarea id="recovery-draft" dir="auto" spellCheck={false} autoComplete="off"
            ref={draft} value={recoveryDraft} readOnly rows={5} />
          <p className="recovery-hint">{t("可手动复制草稿。草稿不会自动填入其他仓库。")}</p>
        </>}
      </div>
      <div className="workspace-dialog-actions">
        {manager.tabs.some(tab => tab.path === dialog.path) && (
          <button className="text-action recovery-close" type="button" disabled={loading}
            onClick={() => manager.requestClose(dialog.path)}>{t("关闭标签")}</button>
        )}
        <button className="secondary-button" type="button" disabled={loading} onClick={manager.dismiss}>{t("返回工作区")}</button>
        <button className="primary-button" type="button" disabled={loading} data-initial-focus ref={retry}
          onClick={() => manager.select(dialog.path)}>{loading ? t("正在重试…") : t("重试打开")}</button>
      </div>
    </WorkspaceDialog>
  );
}

export function RepositoryPicker({ manager, onOpen, children }) {
  const [search, setSearch] = useState("");
  const list = useRef(null);
  const query = search.trim().toLowerCase();
  const matches = manager.tabs.filter(tab => [tab.path, tab.branch].some(value => value?.toLowerCase().includes(query)));
  if (manager.dialog.type === "recover") return <RecoveryDialog manager={manager} />;
  if (manager.dialog.type === "close") {
    return (
      <WorkspaceDialog key="close" title={t("关闭有草稿的标签？")} onClose={manager.dismiss} className="tab-confirm">
        <div className="tab-confirm-body">
          <code>{manager.dialog.path}</code>
          <p>{t("本次使用期间可以重新打开标签取回草稿。退出应用后，已关闭标签的草稿将不会恢复。仓库文件和暂存内容不受影响。")}</p>
        </div>
        <div className="workspace-dialog-actions">
          <button className="secondary-button" type="button" data-initial-focus onClick={manager.dismiss}>{t("取消")}</button>
          <button className="primary-button" type="button" onClick={() => manager.closeTab(manager.dialog.path)}>{t("关闭标签")}</button>
        </div>
      </WorkspaceDialog>
    );
  }
  function navigate(event) {
    if (event.isComposing || !matches.length) return;
    const entries = [...list.current.querySelectorAll(".picker-select")];
    if (event.key === "Enter" && event.target.tagName === "INPUT") {
      event.preventDefault();
      manager.select(matches[0].path);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const at = entries.indexOf(event.target);
      const next = event.key === "ArrowDown" ? (at + 1) % entries.length : (at <= 0 ? entries.length - 1 : at - 1);
      entries[next].focus();
    }
  }
  return (
    <WorkspaceDialog title={t("仓库标签")} onClose={manager.dismiss} className="repository-picker">
      <div onKeyDown={navigate}>
        <label className="picker-search">
          <MagnifyingGlass size={16} />
          <input type="search" autoComplete="off" value={search} onChange={event => setSearch(event.target.value)}
            placeholder={t("搜索仓库、路径或分支")} aria-label={t("搜索仓库、路径或分支")} data-initial-focus />
        </label>
        <div className="picker-entries" ref={list}>
          {!matches.length && <p>{t("没有匹配的仓库标签。")}</p>}
          {matches.map(tab => (
            <div key={tab.path} className="picker-entry">
              <button type="button" className="picker-select" aria-current={tab.selected || undefined}
                title={tabDescription(tab)} onClick={() => manager.select(tab.path)}>
                <span className="picker-name">{tab.selected && <Check size={14} weight="bold" />}
                  <strong>{tab.label}</strong><TabStatus tab={tab} /></span>
                <bdi>{tab.path}</bdi>
              </button>
              <button type="button" className="icon-button" onClick={() => manager.requestClose(tab.path)}
                aria-label={t("关闭标签 {name}", { name: tab.label })} title={t("关闭标签")}><X size={15} /></button>
            </div>
          ))}
        </div>
      </div>
      <div className="workspace-dialog-actions">
        {manager.lastClosed && (
          <button type="button" className="secondary-button" title={manager.lastClosed} onClick={manager.reopen}>
            <ArrowCounterClockwise size={15} />{t("重新打开标签")}
          </button>
        )}
        {children}
        <button className="secondary-button" type="button" onClick={() => { manager.dismiss(); onOpen(); }}>
          <FolderOpen size={15} />{t("打开仓库")}
        </button>
      </div>
    </WorkspaceDialog>
  );
}
