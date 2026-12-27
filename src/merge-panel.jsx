import { CheckCircle, GitMerge, PencilSimple, WarningCircle, Wrench } from "@phosphor-icons/react";
import { basename } from "./file-labels.js";
import { t } from "./i18n.js";

// 合并与冲突的展示组件：只接收 props，不发 IPC。
//
// 三处界面：
//   1. MergeTaskContext —— 右栏的计划面（选目标引用 → 预览命令 → 确认合并）；
//   2. ConflictPanel   —— 左栏的冲突视图，索引里一有未合并项就出现（与谁制造的冲突无关），
//                         合并、遴选和变基由各自的 Git 标记决定恢复入口；
//   3. MergeAbortContext / MergetoolContext —— 中止与合并工具的确认面。

const KIND_LABELS = { local: "分支", remote: "远程跟踪", tag: "标签" };

const targetLabel = (target) => `${t(KIND_LABELS[target.kind] || "引用")} ${target.short}`;

export function MergeTaskContext({ task, branch, loading, onRef, onPrepare, onConfirm, onCancel }) {
  const preview = task.preview || null;
  return (
    <section className="inspector-flow merge-plan">
      <div className="inspector-heading">
        <span>{t("合并")}</span>
        <h2>{branch ? t("合并到 {branch}", { branch }) : t("合并分支")}</h2>
      </div>
      <p className="inspector-copy">
        <strong>{t("这一步不会执行任何命令。")}</strong>
        {t("确认后才会运行下方「计划执行」里的 Git 命令。")}
      </p>
      {task.targets.length ? (
        <div className="field-block">
          <label htmlFor="merge-target">{t("待合并的引用")}</label>
          <select
            id="merge-target"
            name="merge-target"
            value={task.ref}
            onChange={(event) => onRef(event.target.value)}
            disabled={loading}
          >
            <option value="">{t("选择分支、远程跟踪分支或标签")}</option>
            {task.targets.map((target) => (
              <option key={target.full} value={target.full} title={target.full}>
                {targetLabel(target)}
              </option>
            ))}
          </select>
        </div>
      ) : (
        <p className="merge-empty">{t("当前仓库没有可合并的分支或标签。")}</p>
      )}
      {task.refsTruncated && <p className="merge-note">{t("引用列表已截断，仅显示部分分支与标签。")}</p>}
      {task.refsReason && (
        <p className="merge-note danger" role="alert">
          {t(task.refsReason)}
        </p>
      )}
      {preview && (
        <dl className="file-facts">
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
          <div>
            <dt>{t("待合并")}</dt>
            <dd>
              <code title={preview.ref}>{preview.ref}</code>
            </dd>
          </div>
          <div>
            <dt>{t("目标提交")}</dt>
            <dd>
              <code title={preview.target}>{preview.targetShort}</code>
            </dd>
          </div>
        </dl>
      )}
      {task.reason && (
        <p className="inspector-message danger" role="alert">
          {t(task.reason)}
        </p>
      )}
      {task.plan ? (
        <>
          <div className="planned-command">
            <span>{t("计划执行（尚未运行）")}</span>
            <code>{task.plan.displayCommand}</code>
          </div>
          <button type="button" className="primary-action" onClick={onConfirm} disabled={loading}>
            {t("确认合并")}
          </button>
          <button type="button" className="text-action" onClick={onPrepare} disabled={loading}>
            {t("重新预览")}
          </button>
        </>
      ) : (
        <button type="button" className="primary-action" onClick={onPrepare} disabled={loading || !task.ref}>
          {t("预览合并")}
        </button>
      )}
      <button type="button" className="text-action" onClick={onCancel}>
        {t("返回")}
      </button>
    </section>
  );
}

export function MergeAbortContext({ task, loading, onConfirm, onCancel }) {
  const preview = task.preview || null;
  return (
    <section className="inspector-flow merge-abort">
      <div className="inspector-heading">
        <span>{t("中止合并")}</span>
        <h2>{t("确认中止这次合并")}</h2>
      </div>
      {task.blocked ? (
        <div className="inspector-message danger">
          <WarningCircle size={19} />
          <div>
            <strong>{t(task.reason)}</strong>
            <p>{t("GitGlass 不会用其他命令替代中止。")}</p>
          </div>
        </div>
      ) : (
        <>
          <p className="inspector-copy">
            {t("将放弃这次合并，工作区回到合并前的")} <code>{preview?.headShort || "—"}</code>
            {t("；冲突文件里的手动修改不会保留。")}
          </p>
          {preview && (
            <dl className="file-facts">
              <div>
                <dt>{t("当前分支")}</dt>
                <dd>
                  <code>{preview.branch}</code>
                </dd>
              </div>
              <div>
                <dt>{t("合并前提交")}</dt>
                <dd>
                  <code title={preview.head}>{preview.headShort}</code>
                </dd>
              </div>
              <div>
                <dt>{t("待合并提交")}</dt>
                <dd>
                  <code title={preview.mergeHead}>{preview.mergeHeadShort}</code>
                </dd>
              </div>
              <div>
                <dt>{t("未解决文件")}</dt>
                <dd>{preview.unmergedCount}</dd>
              </div>
            </dl>
          )}
          <div className="planned-command">
            <span>{t("计划执行（尚未运行）")}</span>
            <code>{task.plan.displayCommand}</code>
          </div>
          <button type="button" className="primary-action danger-action" onClick={onConfirm} disabled={loading}>
            {t("确认中止合并")}
          </button>
        </>
      )}
      <button type="button" className="text-action" onClick={onCancel}>
        {t("返回")}
      </button>
    </section>
  );
}

export function MergetoolContext({ task, loading, onConfirm, onCancel }) {
  return (
    <section className="inspector-flow merge-tool">
      <div className="inspector-heading">
        <span>{t("合并工具")}</span>
        <h2>{t("用合并工具处理这个文件")}</h2>
      </div>
      {task.blocked ? (
        <div className="inspector-message danger">
          <WarningCircle size={19} />
          <div>
            <strong>{t(task.reason)}</strong>
            <p>{t("GitGlass 只会启动你已配置的合并工具。")}</p>
          </div>
        </div>
      ) : (
        <>
          <p className="inspector-copy">
            {t("将在你配置的合并工具里打开")} <code>{task.path}</code>{t("。工具返回后会重新核对索引。")}
          </p>
          <div className="planned-command">
            <span>{t("计划执行（尚未运行）")}</span>
            <code>{task.plan.displayCommand}</code>
          </div>
          <button type="button" className="primary-action" onClick={onConfirm} disabled={loading}>
            {t("启动合并工具")}
          </button>
        </>
      )}
      <button type="button" className="text-action" onClick={onCancel}>
        {t("返回")}
      </button>
    </section>
  );
}

// 与「Git 引用」列表一样的键盘模型：可用的冲突行都是按钮，上下 / Home / End 在列表内移动
// 焦点，不引入第二个 Tab 停靠点。
function moveConflictFocus(event) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const buttons = [...event.currentTarget.querySelectorAll("button.conflict-select:not(:disabled)")];
  if (!buttons.length) return;
  const current = buttons.indexOf(document.activeElement);
  let next = current;
  if (event.key === "Home") next = 0;
  else if (event.key === "End") next = buttons.length - 1;
  else if (event.key === "ArrowDown") next = current < 0 ? 0 : Math.min(buttons.length - 1, current + 1);
  else if (event.key === "ArrowUp") next = current <= 0 ? 0 : current - 1;
  event.preventDefault();
  buttons[next]?.focus();
}

/**
 * 冲突视图。只要索引里有未合并项就出现——stash apply 制造的冲突同样适用；
 * 「继续合并 / 中止合并」只在 MERGE_HEAD 存在时渲染。
 */
function RecoveryActions({ recovery, onRecover, loading }) {
  const { kind, commit, step, total, remaining, availability, reason } = recovery;
  const actions = kind === "rebase"
    ? { continue: "继续变基", skip: "跳过当前变基提交", abort: "中止变基" }
    : { continue: "继续遴选", skip: "跳过这次遴选", abort: "中止遴选" };
  return (
    <div className="operation-recovery" tabIndex={-1}>
      <div className="recovery-step">
        <strong>{t(kind === "rebase" ? "变基进行中" : "遴选进行中")}</strong>
        {commit && <code title={commit}>{commit.slice(0, 8)}</code>}
        {step && <span>{step} / {total}</span>}
      </div>
      {!step && remaining > 0 && <p className="conflict-hint">{t("后续还有 {count} 个提交", { count: remaining })}</p>}
      {reason && <p className="conflict-hint" role="status">{t(reason)}</p>}
      {onRecover && availability?.abort && (
        <div className="conflict-actions">
          {["continue", "skip", "abort"].map(action => (
            <button type="button" key={action} data-action={action} aria-haspopup="dialog"
              className={action === "continue" ? "secondary-action" : action === "abort" ? "text-action danger-text" : "text-action"}
              aria-label={t(actions[action])}
              title={t(availability[action] ? actions[action] : reason)}
              disabled={loading || !availability[action]}
              onClick={event => onRecover(action, event.currentTarget)}>
              {t(action === "continue" ? "继续" : action === "skip" ? "跳过" : "中止")}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function ConflictPanel({
  conflicts,
  message = null,
  selectedPath = "",
  loading,
  onSelect,
  onResolve,
  onEdit,
  onRecover,
  onMergetool,
  onContinue,
  onAbort,
}) {
  const files = Array.isArray(conflicts?.files) ? conflicts.files : [];
  const merging = conflicts?.mergeInProgress === true;
  const cherryPicking = conflicts?.operation === "cherry-pick";
  const reverting = conflicts?.operation === "revert";
  const rebasing = conflicts?.operation === "rebase";
  const applying = conflicts?.operation === "am";
  const recovery = conflicts?.recovery;
  if (!files.length && !merging && !conflicts?.reason && !recovery) return null;
  const availability = conflicts?.availability || {};
  const continueHint = !merging
    ? ""
    : files.length
      ? t("解决并暂存全部冲突后才能继续合并。")
      : t("冲突已全部解决，可以继续合并。");
  const mergeHint = merging || recovery || conflicts?.operation === "ambiguous"
    ? ""
    : files.length
      ? cherryPicking
        ? t("遴选提交产生了冲突。解决并暂存全部文件后，在终端运行 git cherry-pick --continue 继续，或运行 git cherry-pick --abort 放弃；应用重启后仍会识别这个状态。")
        : reverting
          ? t("回滚提交产生了冲突。解决并暂存全部文件后，在终端运行 git revert --continue 继续，或运行 git revert --abort 放弃；应用重启后仍会识别这个状态。")
          : rebasing
            ? t("交互式变基产生了冲突。解决并暂存全部文件后，在终端运行 git rebase --continue 继续，或运行 git rebase --abort 放弃；应用重启后仍会识别这个状态。")
            : applying
              ? t("补丁应用（git am）产生了冲突。解决并暂存全部文件后，在终端运行 git am --continue 继续，或运行 git am --abort 放弃；应用重启后仍会识别这个状态。")
              : t("这些冲突来自其他操作；解决并暂存后按原有流程提交。")
      : "";
  return (
    <section className="conflict-panel" aria-label={t(recovery ? "操作恢复" : "合并冲突")} onKeyDown={moveConflictFocus}>
      {recovery && <RecoveryActions recovery={recovery} onRecover={onRecover} loading={loading} />}
      <div className="section-label">
        <span>{t("冲突文件")}</span>
        {files.length ? <b>{files.length}</b> : null}
      </div>
      {files.length ? (
        files.map((file) => (
          <div className={`conflict-row ${selectedPath === file.path ? "selected" : ""}`} key={file.path}>
            <button
              type="button"
              className="conflict-select"
              aria-label={t("选择冲突文件 {path}", { path: file.path })}
              title={file.path}
              onClick={() => onSelect(file)}
            >
              <span className="file-name">{basename(file.path)}</span>
              <span className="conflict-code" title={t(file.label)}>
                {file.code}
              </span>
            </button>
            {onEdit && (
              <button type="button" className="conflict-edit text-action"
                disabled={loading || conflicts.truncated} aria-haspopup="dialog"
                aria-label={t("在三栏编辑器中解决 {path}", { path: file.path })}
                onClick={event => onEdit(file, event.currentTarget)}>
                <PencilSimple size={14} aria-hidden="true" />
                {t("编辑冲突")}
              </button>
            )}
            <button
              type="button"
              className="icon-button conflict-resolve"
              aria-label={t("标记 {path} 已处理", { path: file.path })}
              title={t("标记已处理（暂存此文件）")}
              onClick={() => onResolve(file)}
              disabled={loading}
            >
              <CheckCircle size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-button conflict-tool"
              aria-label={t("用合并工具解决 {path}", { path: file.path })}
              title={t("用已配置的合并工具打开（先预览）")}
              onClick={() => onMergetool(file)}
              disabled={loading}
            >
              <Wrench size={14} aria-hidden="true" />
            </button>
          </div>
        ))
      ) : (
        <p className="section-empty">{t("没有未合并的文件。")}</p>
      )}
      {message && (
        <p className={`conflict-message ${message.type === "success" ? "success" : "danger"}`} role="status" aria-live="polite">
          {t(message.text)}
        </p>
      )}
      {conflicts?.reason && (
        <p className="conflict-note danger" role="alert">
          {t(conflicts.reason)}
        </p>
      )}
      {merging && (
        <>
          {files.length === 0 && (
            <div className="conflict-resolved">
              <CheckCircle size={15} weight="fill" aria-hidden="true" />
              {t("冲突已全部解决。")}
            </div>
          )}
          <div className="conflict-actions">
            <button
              type="button"
              className="secondary-action"
              aria-label={t("继续合并（创建合并提交）")}
              title={continueHint}
              onClick={onContinue}
              disabled={loading || !availability.continue}
            >
              <GitMerge size={15} aria-hidden="true" />
              {t("继续合并")}
            </button>
            <button
              type="button"
              className="text-action danger-text"
              aria-label={t("中止合并")}
              title={t("放弃这次合并，回到合并前（先预览）")}
              onClick={onAbort}
              disabled={loading || !availability.abort}
            >
              {t("中止合并")}
            </button>
          </div>
          <p className="conflict-hint">{continueHint}</p>
        </>
      )}
      {mergeHint && <p className="conflict-hint">{mergeHint}</p>}
    </section>
  );
}
