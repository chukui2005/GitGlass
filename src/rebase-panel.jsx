import { ArrowsDownUp, WarningCircle } from "@phosphor-icons/react";
import { t } from "./i18n.js";
import { rebaseReasonText } from "./rebase-plan-model.js";

// 交互式变基（首版）的右栏计划面：只接收 props，不发 IPC。
//
// 界面只做四件事：
//   1. 说清基点、当前分支、原 HEAD、将改写的提交与改写后保留的提交；
//   2. 展示**主进程校验过的**调整后顺序与每条 fixup 的目标；
//   3. 说明风险（提交 ID 会变、冲突时停在变基状态、首版只能去终端继续或中止）；
//   4. 让用户在明确点击「确认改写」后才执行。预览被阻止时只显示主进程给出的原因
//      和「重新预览」，不提供任何绕过检查的入口。
//
// 一次**调整**被主进程拒绝时（例如下移第一条会让 fixup 排到第一位），面板保留上一份
// 有效草稿继续显示，并把拒绝原因放在计划面上方，用户可以接着编辑。
export function RebaseContext({ task, loading, preparing, onMove, onToggleFixup, onPrepare, onConfirm, onCancel }) {
  const preview = task.preview || null;
  const blocked = task.blocked === true || !preview || !task.plan;
  const busy = loading || preparing === true;
  const entries = Array.isArray(preview?.commits) ? preview.commits : [];
  const noop = preview?.noop === true;
  const adjustment = task.adjustment || null;
  const title = preview?.branch
    ? t("在 {branch} 上改写 {count} 个提交", { branch: preview.branch, count: preview.rewritten })
    : t("交互式变基");
  return (
    <section className="inspector-flow rebase-plan" aria-labelledby="rebase-title">
      <div className="inspector-heading">
        <span>{t("交互式变基")}</span>
        <h2 id="rebase-title">{title}</h2>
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
              <strong>{rebaseReasonText(task)}</strong>
              <p>{t("GitGlass 不会自动 stash、清理或覆盖工作区内容。")}</p>
            </div>
          </div>
          <dl className="file-facts">
            <div>
              <dt>{t("基点")}</dt>
              <dd>
                <code title={task.base}>{task.baseShort}</code>
                <span className="selection-subject" title={task.baseSubject}>{task.baseSubject}</span>
              </dd>
            </div>
          </dl>
          <button type="button" className="secondary-action" onClick={() => onPrepare()} disabled={busy} autoFocus>
            {t("重新预览")}
          </button>
        </>
      ) : (
        <>
          {adjustment && (
            <div className="inspector-message rebase-adjustment" role="alert">
              <WarningCircle size={19} aria-hidden="true" />
              <div>
                <strong>{rebaseReasonText(adjustment)}</strong>
                <p>{t("已保留上一次有效的顺序，可以继续调整。")}</p>
              </div>
            </div>
          )}
          <dl className="file-facts">
            <div>
              <dt>{t("基点")}</dt>
              <dd>
                <code title={preview.base}>{preview.baseShort}</code>
                <span className="selection-subject" title={preview.baseSubject}>{preview.baseSubject}</span>
              </dd>
            </div>
            <div>
              <dt>{t("当前分支")}</dt>
              <dd>
                <code>{preview.branch}</code>
              </dd>
            </div>
            <div>
              <dt>{t("原 HEAD")}</dt>
              <dd>
                <code title={preview.head}>{preview.headShort}</code>
              </dd>
            </div>
            <div>
              <dt>{t("将改写的提交")}</dt>
              <dd>{preview.rewritten === 1 ? t("1 个提交") : t("{count} 个提交", { count: preview.rewritten })}</dd>
            </div>
            <div>
              <dt>{t("改写后保留")}</dt>
              <dd>{preview.resulting === 1 ? t("1 个提交") : t("{count} 个提交", { count: preview.resulting })}</dd>
            </div>
          </dl>
          <section className="rebase-order" aria-label={t("调整后的顺序")}>
            <span className="section-label">{t("调整后的顺序")}</span>
            <ol className="rebase-entries">
              {entries.map((entry, index) => {
                const fixup = entry.action === "fixup";
                const target = entry.fixupTarget?.shortHash || "";
                return (
                  <li className={fixup ? "rebase-entry fixup" : "rebase-entry"} key={entry.commit}>
                    <div className="rebase-entry-body">
                      <div className="rebase-entry-head">
                        <span className="rebase-index" aria-hidden="true">{index + 1}</span>
                        <code title={entry.commit}>{entry.shortHash}</code>
                        <span className="rebase-entry-subject" title={entry.subject}>{entry.subject}</span>
                      </div>
                      <span className="rebase-entry-note">
                        {fixup
                          ? target
                            ? t("fixup：合入 {hash}（保留它的说明）", { hash: target })
                            : t("fixup：合入上一条提交")
                          : t("保留此提交")}
                      </span>
                    </div>
                    <div className="rebase-entry-actions">
                      <button
                        type="button"
                        onClick={() => onMove(index, -1)}
                        disabled={busy || index === 0}
                        aria-label={t("上移提交 {hash}", { hash: entry.shortHash })}
                        title={t("上移提交 {hash}", { hash: entry.shortHash })}
                      >
                        {t("上移")}
                      </button>
                      <button
                        type="button"
                        onClick={() => onMove(index, 1)}
                        disabled={busy || index === entries.length - 1}
                        aria-label={t("下移提交 {hash}", { hash: entry.shortHash })}
                        title={t("下移提交 {hash}", { hash: entry.shortHash })}
                      >
                        {t("下移")}
                      </button>
                      <button
                        type="button"
                        onClick={() => onToggleFixup(index)}
                        disabled={busy || index === 0}
                        aria-pressed={fixup}
                        aria-label={fixup
                          ? t("把提交 {hash} 改回保留", { hash: entry.shortHash })
                          : t("把提交 {hash} 改为 fixup", { hash: entry.shortHash })}
                        title={fixup
                          ? t("把提交 {hash} 改回保留", { hash: entry.shortHash })
                          : t("把提交 {hash} 改为 fixup", { hash: entry.shortHash })}
                      >
                        {fixup ? t("改回保留") : t("改为 fixup")}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ol>
          </section>
          <div className="planned-command">
            <span>{t("将写入 Git 的 todo")}</span>
            <pre className="rebase-todo">{preview.todo}</pre>
          </div>
          <div className="planned-command">
            <span>{t("计划执行（尚未运行）")}</span>
            <code>{task.plan.displayCommand}</code>
          </div>
          <p className="inspector-copy">
            {t("改写会替换这些提交的 ID；原 HEAD 仍可通过 git reflog 找回。")}
          </p>
          <p className="inspector-copy">
            {t("如果发生冲突，Git 会停在变基状态并保留真实冲突文件；首版不提供在应用内继续或中止，请在终端运行 git rebase --continue 或 git rebase --abort。")}
          </p>
          {noop && (
            <p className="inspector-hint" role="status">
              <WarningCircle size={15} aria-hidden="true" />
              {t("计划没有任何变化：请先调整顺序或把一条提交设为 fixup。")}
            </p>
          )}
          <button type="button" className="primary-action" onClick={onConfirm} disabled={busy || noop} autoFocus>
            <ArrowsDownUp size={15} aria-hidden="true" />
            {t("确认改写")}
          </button>
          <button type="button" className="text-action" onClick={() => onPrepare()} disabled={busy}>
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
