import { FolderOpen, WarningCircle } from "@phosphor-icons/react";
import { t } from "./i18n.js";
import { worktreeRequest } from "./worktree-model.js";

const IMPACT = {
  create: "在新目录创建分支并检出起点提交。当前目录的改动和暂存区保持原样。",
  checkout: "在新目录检出已有本地分支。当前目录的改动和暂存区保持原样。",
  lock: "锁定后，Git 会保留离线工作树的登记，并阻止常规移动和移除。仍可编辑和提交文件。",
  unlock: "解锁后，Git 可以再次移动、移除工作树或清理失效登记。文件不会改变。",
  remove: "这会删除整个工作树目录和它的 Git 登记，保留本地分支。此操作无法撤销。",
};

const CONFIRM = {
  create: "确认新建工作树", checkout: "确认检出工作树",
  lock: "确认锁定", unlock: "确认解锁", remove: "确认移除工作树",
};

function Location({ value }) {
  return <bdi className="worktree-path">{value}</bdi>;
}

export function WorktreeForm({ form, data, busy, change, browse, preview, cancel }) {
  const { kind, parent } = form;
  const locking = kind === "lock";
  const creating = kind === "create";
  const input = worktreeRequest(form);
  const active = data.trees.find(tree => tree.current);
  const unborn = /^0+$/.test(active.head);
  const branches = data.branches.filter(item => !item.symbolic);
  const available = locking || (input.name && parent && input.branch && !(creating && input.base === "HEAD" && unborn));
  return (
    <form onSubmit={event => { event.preventDefault(); if (available && !busy) preview(form); }}>
      <fieldset disabled={busy} className="worktree-form">
        {locking ? (
          <>
            <Location value={form.path} />
            <label>
              {t("锁定原因（可选）")}
              <input data-worktree-focus value={form.reason} maxLength={200}
                placeholder={t("例如，外置硬盘暂时离线")} onChange={event => change({ reason: event.target.value })} />
            </label>
          </>
        ) : (
          <>
            <div className="worktree-modes" role="group" aria-label={t("工作树分支方式")}>
              <button type="button" aria-pressed={creating} onClick={() => change({ kind: "create" })}>{t("新建分支")}</button>
              <button type="button" aria-pressed={!creating} onClick={() => change({ kind: "checkout" })}>{t("检出已有分支")}</button>
            </div>
            {creating ? (
              <div className="worktree-fields">
                <label>
                  {t("新分支名称")}
                  <input data-worktree-focus autoComplete="off" spellCheck={false} value={form.newBranch}
                    placeholder="fix/login" maxLength={255} onChange={event => change({ newBranch: event.target.value })} />
                </label>
                <label>
                  {t("起点")}
                  <select value={form.base} onChange={event => change({ base: event.target.value })}>
                    <option value="HEAD" disabled={unborn}>
                      {unborn ? t("HEAD 尚无提交") : "HEAD · " + active.head.slice(0, 10)}
                    </option>
                    {branches.map(item => (
                      <option key={item.name} value={item.name}>{item.name + " · " + item.head.slice(0, 10)}</option>
                    ))}
                  </select>
                </label>
              </div>
            ) : (
              <label>
                {t("要检出的本地分支")}
                <select data-worktree-focus value={form.existing} onChange={event => change({ existing: event.target.value })}>
                  <option value="">{t("选择空闲分支")}</option>
                  {branches.map(item => (
                    <option key={item.name} value={item.name} disabled={item.occupied.length > 0}>
                      {item.name + " · " + (item.occupied.length ? t("已占用") : item.head.slice(0, 10))}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="worktree-parent">
              <label htmlFor="worktree-parent">{t("父目录")}</label>
              <input id="worktree-parent" autoComplete="off" spellCheck={false} value={parent}
                placeholder={t("选择或输入现有目录")} onChange={event => change({ parent: event.target.value })} />
              <button type="button" className="secondary-button" onClick={browse}><FolderOpen size={16} />{t("选择目录")}</button>
            </div>
            <label>
              {t("新文件夹名称")}
              <input autoComplete="off" spellCheck={false} maxLength={100} value={input.name}
                placeholder={t("使用新目录，不覆盖已有文件夹")} onChange={event => change({ name: event.target.value })} />
            </label>
            {creating && unborn && form.base === "HEAD" && <p role="status">{t("起点不可用，请先创建提交或选择已有的本地分支。")}</p>}
          </>
        )}
        <p className="worktree-hint">{t(IMPACT[kind])}</p>
      </fieldset>
      <div className="workspace-dialog-actions">
        <button type="button" className="secondary-button" disabled={busy} onClick={cancel}>{t("取消")}</button>
        <button type="submit" className="primary-button" disabled={busy || !available}>{t("预览命令")}</button>
      </div>
    </form>
  );
}

export function RemovalDraft({ draft }) {
  if (!draft) return null;
  return (
    <label>
      {t("移除后会清除该标签的提交草稿。要保留它，请先复制下方文字。")}
      <textarea readOnly spellCheck={false} value={draft} rows={2} />
    </label>
  );
}

export function WorktreeReview({ plan, draft, confirmation, setConfirmation, busy, confirm, cancel }) {
  const { kind, branch, path, base, head, lockReason } = plan;
  const removing = kind === "remove";
  return (
    <>
      <div className="worktree-review">
        <p className={removing ? "worktree-risk" : ""}>
          {removing && <WarningCircle size={18} />}{t(IMPACT[kind])}
        </p>
        <dl>
          <dt>{t("工作树目录")}</dt><dd><Location value={path} /></dd>
          <dt>{t("分支")}</dt><dd><bdi>{branch || t("分离头")}</bdi></dd>
          {kind === "create" && <><dt>{t("起点")}</dt><dd><bdi>{base}</bdi></dd></>}
          <dt>{t("提交")}</dt><dd>{/^0+$/.test(head) ? t("HEAD 尚无提交") : head}</dd>
          {lockReason && <><dt>{t("锁定原因")}</dt><dd><bdi>{lockReason}</bdi></dd></>}
        </dl>
        <div>
          <strong>{t("待执行命令")}</strong>
          <pre className="worktree-command" dir="ltr">{plan.displayCommand}</pre>
        </div>
        {removing && <RemovalDraft draft={draft} />}
        {removing && (
          <label>
            {t("输入分支名 {branch} 确认移除", { branch })}
            <input data-worktree-focus autoComplete="off" spellCheck={false}
              value={confirmation} disabled={busy} onChange={event => setConfirmation(event.target.value)} />
          </label>
        )}
      </div>
      <div className="workspace-dialog-actions">
        <button type="button" className="secondary-button" data-worktree-focus={!removing || undefined}
          disabled={busy} onClick={cancel}>{t("返回")}</button>
        <button type="button" className={removing ? "secondary-button danger-action" : "primary-button"}
          disabled={busy || (removing && confirmation !== branch)} onClick={confirm}>{t(CONFIRM[kind])}</button>
      </div>
    </>
  );
}
