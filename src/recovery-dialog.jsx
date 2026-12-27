import { GitCommit, WarningCircle } from "@phosphor-icons/react";
import { WorkspaceDialog } from "./workspace-tabs.jsx";
import { useI18n } from "./i18n.js";
import "./recovery-dialog.css";

const titles = {
  "cherry-pick": { continue: "继续遴选", skip: "跳过这次遴选", abort: "中止遴选" },
  rebase: { continue: "继续变基", skip: "跳过当前变基提交", abort: "中止变基" },
};

function FileList({ changes, upcoming, abort }) {
  const { t } = useI18n();
  const files = changes.map(file => [file.path, file.conflict ? "未合并"
    : file.staged && file.unstaged ? "部分暂存" : file.staged ? "已暂存" : "未暂存"]);
  return (
    <section className="recovery-files">
      <h3>{t("受影响的路径")}</h3>
      {!changes.length && <p>{t("当前没有已跟踪文件的改动。")}</p>}
      <ul>
        {files.map(([name, label]) => <li key={name}><span>{t(label)}</span><code>{name}</code></li>)}
        {upcoming.map(name => <li key={name}><span>{t(abort ? "恢复原版本" : "后续提交")}</span><code>{name}</code></li>)}
      </ul>
    </section>
  );
}

function Review({ plan }) {
  const { t } = useI18n();
  const { operation, action, changes, upcoming, start } = plan;
  const abort = action === "abort";
  const skip = action === "skip";
  return <>
    <div className="recovery-facts">
      <GitCommit size={18} />
      <strong>{t("待处理提交")}</strong>
      <code title={operation.commit}>{operation.commit.slice(0, 12)}</code>
      {operation.step && <span>{t("第 {step} 步，共 {total} 步", operation)}</span>}
    </div>
    <p className="recovery-path"><code dir="auto">{plan.cwd}</code></p>
    <div className={abort || skip ? "recovery-impact destructive" : "recovery-impact"}>
      {(abort || skip) && <WarningCircle size={18} weight="fill" />}
      <div>
        {abort ? <>
          <p>{t("这会放弃整次操作和本次解决冲突的改动。下列文件的暂存及工作区改动可能丢失。")}</p>
          <p>{t("恢复到")} <code>{operation.branch || "HEAD"}</code> · <code title={start}>{start.slice(0, 12)}</code></p>
        </> : skip ? (
          <p>{t("这会跳过当前提交，放弃本步已暂存的内容和冲突处理结果。未暂存的改动也可能丢失。")}</p>
        ) : <p>{t("Git 将使用已准备的提交说明，提交下列全部暂存内容。")}</p>}
        {!abort && operation.remaining > 0 && (
          <p>{t("Git 将接着处理余下的 {count} 个提交，遇到冲突时再次暂停。", { count: operation.remaining })}</p>
        )}
      </div>
    </div>
    <FileList changes={changes} upcoming={upcoming} abort={abort} />
  </>;
}

export default function RecoveryDialog({ task, busy, onClose, onConfirm }) {
  const { t } = useI18n();
  const { action, kind, pending, reason, plan } = task;
  const title = t(titles[kind][action]);
  const destructive = action !== "continue";
  return (
    <WorkspaceDialog title={title} className="recovery-dialog" busy={busy} onClose={onClose}>
      <div className="recovery-content">
        {pending && <p role="status">{t("正在核对提交、索引和工作区…")}</p>}
        {reason && <p role="alert">{t(reason)}</p>}
        {plan && <Review plan={plan} />}
      </div>
      {plan && <div className="recovery-command"><span>{t("计划执行")}</span><code>{plan.displayCommand}</code></div>}
      <div className="workspace-dialog-actions">
        <button type="button" className="secondary-button" onClick={onClose} disabled={busy} data-initial-focus>
          {t(reason ? "关闭" : "取消")}
        </button>
        {plan && (
          <button type="button" className={"primary-button" + (destructive ? " danger-action" : "")}
            onClick={onConfirm} disabled={busy || !!reason}>
            {busy ? t("执行中…") : t(action === "abort" ? "确认中止" : action === "skip" ? "确认跳过" : "确认继续")}
          </button>
        )}
      </div>
    </WorkspaceDialog>
  );
}
