import { GitCommit, WarningCircle } from "@phosphor-icons/react";
import { t } from "./i18n.js";
import { cherryPickReasonText } from "./cherry-pick-reason.js";

// 遴选单个提交的右栏计划面：只接收 props，不发 IPC。
//
// 界面只做三件事：
//   1. 说明源提交、当前目标分支、即将执行的固定命令；
//   2. 说明主要风险（新提交、冲突时停在遴选状态、已在历史中的提交可能为空）；
//   3. 让用户在明确点击「确认遴选」后才执行。预览被本地校验阻止时，只显示
//      主进程给出的原因和「重新预览」，不提供任何绕过检查的入口。
export function CherryPickContext({ task, loading, onPrepare, onConfirm, onCancel }) {
  const preview = task.preview || null;
  const blocked = task.blocked === true || !preview || !task.plan;
  const title = preview?.branch
    ? t("将提交遴选到 {branch}", { branch: preview.branch })
    : t("遴选到当前分支");
  return (
    <section className="inspector-flow cherry-pick-plan" aria-labelledby="cherry-pick-title">
      <div className="inspector-heading">
        <span>{t("遴选提交")}</span>
        <h2 id="cherry-pick-title">{title}</h2>
      </div>
      <p className="inspector-copy">
        <strong>{t("这一步不会执行任何命令。")}</strong>
        {t("确认后才会运行下方「计划执行」里的 Git 命令。")}
      </p>
      {blocked ? (
        <>
          <div className="inspector-message" role="alert">
            <WarningCircle size={19} aria-hidden="true" />
            <div>
              <strong>{cherryPickReasonText(task)}</strong>
              <p>{t("GitGlass 不会自动 stash、清理或覆盖工作区内容。")}</p>
            </div>
          </div>
          <dl className="file-facts">
            <div>
              <dt>{t("源提交")}</dt>
              <dd>
                <code title={task.commit}>{task.shortHash}</code>
                <span className="selection-subject" title={task.subject}>{task.subject}</span>
              </dd>
            </div>
          </dl>
          <button type="button" className="secondary-action" onClick={onPrepare} disabled={loading}>
            {t("重新预览")}
          </button>
        </>
      ) : (
        <>
          <dl className="file-facts">
            <div>
              <dt>{t("源提交")}</dt>
              <dd>
                <code title={preview.commit}>{preview.commitShort}</code>
                <span className="selection-subject" title={preview.subject}>{preview.subject}</span>
              </dd>
            </div>
            <div>
              <dt>{t("作者")}</dt>
              <dd>{preview.author || "—"}</dd>
            </div>
            <div>
              <dt>{t("变更文件")}</dt>
              <dd>{preview.filesChanged === 1 ? t("1 个文件") : t("{count} 个文件", { count: preview.filesChanged })}</dd>
            </div>
            <div>
              <dt>{t("当前分支")}</dt>
              <dd>
                <code>{preview.branch}</code>
              </dd>
            </div>
            <div>
              <dt>{t("当前提交")}</dt>
              <dd>
                <code title={preview.head}>{preview.headShort}</code>
              </dd>
            </div>
          </dl>
          <p className="inspector-copy">
            {t("将在当前分支创建一个新提交，源提交与源分支保持不变。")}
          </p>
          <p className="inspector-copy">
            {t("遴选遇到冲突时，Git 会暂停。请在工作区解决并暂存文件，再预览继续、跳过或中止操作。")}
          </p>
          {preview.alreadyInHistory && (
            <p className="inspector-hint" role="status">
              <WarningCircle size={15} aria-hidden="true" />
              {t("当前分支已包含此提交。若没有可应用的改动，Git 会暂停。核对后可在工作区跳过（git cherry-pick --skip）。")}
            </p>
          )}
          <div className="planned-command">
            <span>{t("计划执行（尚未运行）")}</span>
            <code>{task.plan.displayCommand}</code>
          </div>
          <button type="button" className="primary-action" onClick={onConfirm} disabled={loading}>
            <GitCommit size={15} aria-hidden="true" />
            {t("确认遴选")}
          </button>
          <button type="button" className="text-action" onClick={onPrepare} disabled={loading}>
            {t("重新预览")}
          </button>
        </>
      )}
      <button type="button" className="text-action" onClick={onCancel}>
        {t("返回")}
      </button>
    </section>
  );
}
