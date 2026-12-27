import { useEffect, useRef, useState } from "react";
import { ArrowClockwise, GitBranch, GitCommit, LockSimple, LockSimpleOpen, Plus, Trash } from "@phosphor-icons/react";
import { WorkspaceDialog } from "./workspace-tabs.jsx";
import { WorktreeForm, WorktreeReview } from "./worktree-form.jsx";
import { createForm, removeBlock, worktreeRequest } from "./worktree-model.js";
import { t } from "./i18n.js";
import "./worktree.css";

const TITLES = {
  lock: "锁定工作树", unlock: "解锁工作树", remove: "移除工作树",
  create: "新建工作树", checkout: "新建工作树",
};
const SUCCEEDED = {
  lock: "已锁定工作树。", unlock: "已解锁工作树。", remove: "已移除工作树，本地分支已保留。",
  create: "已创建工作树和本地分支。", checkout: "已在新工作树中检出分支。",
};
const RELOAD = "无法读取工作树。请检查命令账本后刷新清单。";
const UNCERTAIN = "无法确认工作树操作结果。请先检查目录和命令账本，避免重复执行。";

function recoveryHint(tree) {
  if (tree.prunable) return t("Git 标记此登记可清理。请先核对原目录，确认是否已移动。");
  if (tree.unavailableReason === "offline") return t("请重新连接磁盘或恢复目录访问权限，再复查。");
  return t("目录与仓库的关联未通过验证。请用 Git 核对并修复关联，再复查。");
}

function WorktreeEntry({ tree, selected, busy, open, preview, start, recheck }) {
  const { branch, head, current, main, bare, locked, available, path } = tree;
  const name = branch || path;
  const blocked = removeBlock(tree);
  const lockLabel = locked ? t("解锁工作树 {name}", { name }) : t("锁定工作树 {name}", { name });
  const removeLabel = t("移除工作树 {name}", { name });
  return (
    <li className="worktree-entry" data-selected={selected} aria-current={current || undefined}>
      <div className="worktree-description">
        <div className="worktree-name">
          {tree.detached ? <GitCommit size={16} /> : <GitBranch size={16} />}
          <strong><bdi>{branch || (bare ? t("裸仓库") : t("分离头"))}</bdi></strong>
          {!bare && <code title={head}>{/^0+$/.test(head) ? t("HEAD 尚无提交") : head.slice(0, 10)}</code>}
          {main && <span>{t("主工作树")}</span>}
          {current ? <b>{t("当前目录")}</b> : tree.open && <span>{t("标签已打开")}</span>}
          {locked && <span className="worktree-locked"><LockSimple size={13} />{t("已锁定")}</span>}
        </div>
        <bdi className="worktree-path">{path}</bdi>
        {tree.lockReason && <span>{t("锁定原因")} · <bdi>{tree.lockReason}</bdi></span>}
        {!available && !bare && (
          <span className="worktree-unavailable">
            <strong>{t("工作树目录不可用")}</strong> · {recoveryHint(tree)}
          </span>
        )}
        {tree.pruneReason && <bdi>{tree.pruneReason}</bdi>}
      </div>
      <div className="worktree-entry-actions">
        {!available && !bare && (
          <button type="button" className="secondary-button" disabled={busy} data-worktree-focus={selected || undefined}
            aria-label={t("复查工作树 {name}", { name })} onClick={() => recheck(path)}>
            <ArrowClockwise size={14} />{t("复查")}
          </button>
        )}
        {available && !current && (
          <button type="button" className="secondary-button" disabled={busy} data-worktree-focus={selected || undefined}
            aria-label={t("打开工作树 {name}", { name })} onClick={() => open(path)}>{t("打开")}</button>
        )}
        {available && !main && (
          <>
            <button type="button" className="icon-button" disabled={busy} title={lockLabel} aria-label={lockLabel}
              onClick={() => locked ? preview({ kind: "unlock", path }) : start({ kind: "lock", path, reason: "" })}>
              {locked ? <LockSimpleOpen size={16} /> : <LockSimple size={16} />}
            </button>
            <button type="button" className="icon-button worktree-remove" title={blocked ? t(blocked) : removeLabel}
              aria-label={removeLabel} aria-description={blocked ? t(blocked) : undefined} disabled={busy || Boolean(blocked)}
              onClick={() => preview({ kind: "remove", path })}>
              <Trash size={16} />
            </button>
          </>
        )}
      </div>
    </li>
  );
}

export default function WorktreeDialog({ api, branch, drafts, onOpen, onRefresh, onClose }) {
  const [data, setData] = useState(null);
  const [pending, setPending] = useState("list");
  const [form, setForm] = useState(null);
  const [plan, setPlan] = useState(null);
  const [confirmation, setConfirmation] = useState("");
  const [notice, setNotice] = useState(null);
  const [target, setTarget] = useState(null);
  const [revision, setRevision] = useState(0);
  const body = useRef(null);
  const running = useRef(false);
  const busy = Boolean(pending);
  const listing = !form && !plan;
  const title = (form || plan) ? TITLES[(plan || form).kind] : "工作树";
  const page = plan ? "review" : form ? "edit" : "list";
  const report = message => setNotice({ error: true, message });

  useEffect(() => {
    let alive = true;
    api.listWorktrees().then(result => {
      if (!alive) return;
      if (result.ok) setData(result);
      else setNotice({ error: true, message: result.reason || RELOAD });
    }).catch(() => {
      if (alive) setNotice({ error: true, message: RELOAD });
    }).finally(() => { if (alive) setPending(""); });
    return () => { alive = false; };
  }, [api, revision]);

  useEffect(() => {
    if (busy) return;
    const el = body.current.querySelector("[data-worktree-focus]")
      || body.current.querySelector(".worktree-entry-actions button:enabled")
      || body.current.closest("dialog")?.querySelector(".worktree-refresh");
    el?.focus();
  }, [page, busy, target]);

  function reload() {
    if (busy) return;
    setPending("list");
    setNotice(null);
    setData(null);
    setRevision(value => value + 1);
  }
  function recheck(path) {
    setTarget(path);
    reload();
  }
  function start(input) {
    setForm(input);
    setNotice(null);
  }
  function back() {
    if (busy) return;
    if (listing) { onClose(); return; }
    setNotice(null);
    setConfirmation("");
    if (plan) setPlan(null);
    else setForm(null);
  }
  async function run(kind, action) {
    if (running.current || busy) return;
    running.current = true;
    setPending(kind);
    setNotice(null);
    try { await action(); }
    catch {
      if (kind === "execute") {
        setPlan(null);
        setForm(null);
        setData(null);
        report(UNCERTAIN);
      } else report(kind === "browse" ? "无法打开目录选择器，请直接填写路径。" : RELOAD);
    } finally {
      setPending("");
      running.current = false;
    }
  }
  const preview = input => run("preview", async () => {
    const result = await api.prepareWorktree(worktreeRequest(input));
    if (!result.ok) { report(result.reason); return; }
    setConfirmation("");
    setPlan(result.plan);
  });
  const browse = () => run("browse", async () => {
    const choice = await api.chooseWorktreeParent();
    if (!choice.canceled) setForm(current => ({ ...current, parent: choice.path }));
  });
  const open = path => run("open", async () => {
    const result = await api.openWorktree(path);
    if (!result?.ok) { report(result?.reason || result?.message || RELOAD); return; }
    await onOpen(result);
  });
  const confirm = () => run("execute", async () => {
    const { operationId, kind, path } = plan;
    const request = kind === "remove" ? { operationId, confirmation } : { operationId };
    const result = await api.executeWorktree(request);
    setPlan(null);
    setForm(null);
    setConfirmation("");
    // A plan is single-use, even when Git or the connection failed. Never
    // offer the old action again from a potentially stale inventory.
    setData(result.inventory?.ok ? result.inventory : null);
    setTarget(kind === "remove" ? null : path);
    let refreshed = false;
    const removedPath = result.ok && kind === "remove" ? path : null;
    try { refreshed = await onRefresh(result.execution, removedPath); } catch { /* report the write and refresh separately */ }
    if (!result.ok) report(result.reason || UNCERTAIN);
    else if (!refreshed) report("工作树操作已完成，但工作台刷新失败。请检查仓库状态，避免重复执行。");
    else setNotice({ message: SUCCEEDED[kind] });
  });
  const tools = listing && (
    <div className="worktree-tools">
      <button type="button" className="icon-button worktree-refresh" aria-label={t("刷新工作树清单")}
        title={t("刷新工作树清单")} onClick={reload} disabled={busy}><ArrowClockwise size={17} /></button>
      <button type="button" className="primary-button" onClick={() => start(createForm(data.trees))}
        disabled={busy || !data}><Plus size={15} />{t("新建工作树")}</button>
    </div>
  );
  return (
    <WorkspaceDialog title={t(title)} tools={tools} className={"worktree-dialog " + (listing ? "listing" : "editing")}
      onClose={() => onClose()} busy={busy} onBack={back}>
      <div className="worktree-body" ref={body} aria-busy={busy}>
        {pending && <div className="worktree-message" role="status">
          {t(pending === "list" ? "正在读取工作树…" : pending === "execute" ? "正在执行工作树命令…" : "正在核实工作树…")}
        </div>}
        {!busy && notice && (
          <div className={"worktree-message " + (notice.error ? "failure" : "success")} role={notice.error ? "alert" : "status"}>
            <span>{t(notice.message)}</span>
            {notice.error && <button type="button" onClick={() => onClose(true)}>{t("查看命令账本")}</button>}
          </div>
        )}
        {listing && data && (
          <ul className="worktree-list" aria-label={t("已登记的工作树")}>
            {data.trees.map(tree => (
              <WorktreeEntry key={tree.path} tree={tree} busy={busy} open={open} preview={preview} start={start} recheck={recheck}
                selected={target ? tree.path === target : Boolean(branch && branch === tree.branch)} />
            ))}
          </ul>
        )}
        {!busy && listing && !data && (
          <div className="workspace-dialog-actions">
            <button className="secondary-button" data-worktree-focus type="button" onClick={reload}>{t("重新读取工作树")}</button>
          </div>
        )}
        {form && !plan && <WorktreeForm form={form} data={data} busy={busy} preview={preview} cancel={back}
          change={values => { setNotice(null); setForm(current => ({ ...current, ...values })); }} browse={browse} />}
        {plan && <WorktreeReview plan={plan} draft={drafts.get(plan.path)} busy={busy} confirm={confirm} cancel={back}
          confirmation={confirmation} setConfirmation={setConfirmation} />}
      </div>
    </WorkspaceDialog>
  );
}
