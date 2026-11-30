import { CheckCircle, GitMerge, WarningCircle, Wrench } from "@phosphor-icons/react";
import { basename } from "./file-labels.js";

// 合并与冲突的展示组件：只接收 props，不发 IPC。
//
// 三处界面：
//   1. MergeTaskContext —— 右栏的计划面（选目标引用 → 预览命令 → 确认合并）；
//   2. ConflictPanel   —— 左栏的冲突视图，索引里一有未合并项就出现（与谁制造的冲突无关），
//                         「继续 / 中止」只在真正存在合并状态时出现；
//   3. MergeAbortContext / MergetoolContext —— 中止与合并工具的确认面。

const KIND_LABELS = { local: "分支", remote: "远程跟踪", tag: "标签" };

const targetLabel = (target) => `${KIND_LABELS[target.kind] || "引用"} ${target.short}`;

export function MergeTaskContext({ task, branch, loading, onRef, onPrepare, onConfirm, onCancel }) {
  const preview = task.preview || null;
  return (
    <section className="inspector-flow merge-plan">
      <div className="inspector-heading">
        <span>合并</span>
        <h2>{branch ? `合并到 ${branch}` : "合并分支"}</h2>
      </div>
      <p className="inspector-copy">
        <strong>这一步不会执行任何命令。</strong>
        确认后才会运行下方「计划执行」里的 Git 命令。
      </p>
      {task.targets.length ? (
        <div className="field-block">
          <label htmlFor="merge-target">待合并的引用</label>
          <select
            id="merge-target"
            name="merge-target"
            value={task.ref}
            onChange={(event) => onRef(event.target.value)}
            disabled={loading}
          >
            <option value="">选择分支、远程跟踪分支或标签</option>
            {task.targets.map((target) => (
              <option key={target.full} value={target.full} title={target.full}>
                {targetLabel(target)}
              </option>
            ))}
          </select>
        </div>
      ) : (
        <p className="merge-empty">当前仓库没有可合并的分支或标签。</p>
      )}
      {task.refsTruncated && <p className="merge-note">引用列表已截断，仅显示部分分支与标签。</p>}
      {task.refsReason && (
        <p className="merge-note danger" role="alert">
          {task.refsReason}
        </p>
      )}
      {preview && (
        <dl className="file-facts">
          <div>
            <dt>当前分支</dt>
            <dd>
              <code>{preview.branch}</code>
            </dd>
          </div>
          <div>
            <dt>当前提交</dt>
            <dd>
              <code title={preview.head}>{preview.headShort}</code>
            </dd>
          </div>
          <div>
            <dt>待合并</dt>
            <dd>
              <code title={preview.ref}>{preview.ref}</code>
            </dd>
          </div>
          <div>
            <dt>目标提交</dt>
            <dd>
              <code title={preview.target}>{preview.targetShort}</code>
            </dd>
          </div>
        </dl>
      )}
      {task.reason && (
        <p className="inspector-message danger" role="alert">
          {task.reason}
        </p>
      )}
      {task.plan ? (
        <>
          <div className="planned-command">
            <span>计划执行（尚未运行）</span>
            <code>{task.plan.displayCommand}</code>
          </div>
          <button type="button" className="primary-action" onClick={onConfirm} disabled={loading}>
            确认合并
          </button>
          <button type="button" className="text-action" onClick={onPrepare} disabled={loading}>
            重新预览
          </button>
        </>
      ) : (
        <button type="button" className="primary-action" onClick={onPrepare} disabled={loading || !task.ref}>
          预览合并
        </button>
      )}
      <button type="button" className="text-action" onClick={onCancel}>
        返回
      </button>
    </section>
  );
}

export function MergeAbortContext({ task, loading, onConfirm, onCancel }) {
  const preview = task.preview || null;
  return (
    <section className="inspector-flow merge-abort">
      <div className="inspector-heading">
        <span>中止合并</span>
        <h2>确认中止这次合并</h2>
      </div>
      {task.blocked ? (
        <div className="inspector-message danger">
          <WarningCircle size={19} />
          <div>
            <strong>{task.reason}</strong>
            <p>GitGlass 不会用其他命令替代中止。</p>
          </div>
        </div>
      ) : (
        <>
          <p className="inspector-copy">
            将放弃这次合并，工作区回到合并前的 <code>{preview?.headShort || "—"}</code>
            ；冲突文件里的手动修改不会保留。
          </p>
          {preview && (
            <dl className="file-facts">
              <div>
                <dt>当前分支</dt>
                <dd>
                  <code>{preview.branch}</code>
                </dd>
              </div>
              <div>
                <dt>合并前提交</dt>
                <dd>
                  <code title={preview.head}>{preview.headShort}</code>
                </dd>
              </div>
              <div>
                <dt>待合并提交</dt>
                <dd>
                  <code title={preview.mergeHead}>{preview.mergeHeadShort}</code>
                </dd>
              </div>
              <div>
                <dt>未解决文件</dt>
                <dd>{preview.unmergedCount}</dd>
              </div>
            </dl>
          )}
          <div className="planned-command">
            <span>计划执行（尚未运行）</span>
            <code>{task.plan.displayCommand}</code>
          </div>
          <button type="button" className="primary-action danger-action" onClick={onConfirm} disabled={loading}>
            确认中止合并
          </button>
        </>
      )}
      <button type="button" className="text-action" onClick={onCancel}>
        返回
      </button>
    </section>
  );
}

export function MergetoolContext({ task, loading, onConfirm, onCancel }) {
  return (
    <section className="inspector-flow merge-tool">
      <div className="inspector-heading">
        <span>合并工具</span>
        <h2>用合并工具处理这个文件</h2>
      </div>
      {task.blocked ? (
        <div className="inspector-message danger">
          <WarningCircle size={19} />
          <div>
            <strong>{task.reason}</strong>
            <p>GitGlass 只会启动你已配置的合并工具。</p>
          </div>
        </div>
      ) : (
        <>
          <p className="inspector-copy">
            将在你配置的合并工具里打开 <code>{task.path}</code>。工具返回后会重新核对索引。
          </p>
          <div className="planned-command">
            <span>计划执行（尚未运行）</span>
            <code>{task.plan.displayCommand}</code>
          </div>
          <button type="button" className="primary-action" onClick={onConfirm} disabled={loading}>
            启动合并工具
          </button>
        </>
      )}
      <button type="button" className="text-action" onClick={onCancel}>
        返回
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
export function ConflictPanel({
  conflicts,
  message = null,
  selectedPath = "",
  loading,
  onSelect,
  onResolve,
  onMergetool,
  onContinue,
  onAbort,
}) {
  const files = Array.isArray(conflicts?.files) ? conflicts.files : [];
  const merging = conflicts?.mergeInProgress === true;
  if (!files.length && !merging && !conflicts?.reason) return null;
  const availability = conflicts?.availability || {};
  const continueHint = !merging
    ? ""
    : files.length
      ? "解决并暂存全部冲突后才能继续合并。"
      : "冲突已全部解决，可以继续合并。";
  const mergeHint = merging
    ? ""
    : files.length
      ? "这些冲突来自其他操作；解决并暂存后按原有流程提交。"
      : "";
  return (
    <section className="conflict-panel" aria-label="合并冲突" onKeyDown={moveConflictFocus}>
      <div className="section-label">
        <span>冲突文件</span>
        {files.length ? <b>{files.length}</b> : null}
      </div>
      {files.length ? (
        files.map((file) => (
          <div className={`conflict-row ${selectedPath === file.path ? "selected" : ""}`} key={file.path}>
            <button
              type="button"
              className="conflict-select"
              aria-label={`选择冲突文件 ${file.path}`}
              title={file.path}
              onClick={() => onSelect(file)}
            >
              <span className="file-name">{basename(file.path)}</span>
              <span className="conflict-code" title={file.label}>
                {file.code}
              </span>
            </button>
            <button
              type="button"
              className="icon-button conflict-resolve"
              aria-label={`标记 ${file.path} 已处理`}
              title="标记已处理（暂存此文件）"
              onClick={() => onResolve(file)}
              disabled={loading}
            >
              <CheckCircle size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-button conflict-tool"
              aria-label={`用合并工具解决 ${file.path}`}
              title="用已配置的合并工具打开（先预览）"
              onClick={() => onMergetool(file)}
              disabled={loading}
            >
              <Wrench size={14} aria-hidden="true" />
            </button>
          </div>
        ))
      ) : (
        <p className="section-empty">没有未合并的文件。</p>
      )}
      {message && (
        <p className={`conflict-message ${message.type === "success" ? "success" : "danger"}`} role="status" aria-live="polite">
          {message.text}
        </p>
      )}
      {conflicts?.reason && (
        <p className="conflict-note danger" role="alert">
          {conflicts.reason}
        </p>
      )}
      {merging && (
        <>
          {files.length === 0 && (
            <div className="conflict-resolved">
              <CheckCircle size={15} weight="fill" aria-hidden="true" />
              冲突已全部解决。
            </div>
          )}
          <div className="conflict-actions">
            <button
              type="button"
              className="secondary-action"
              aria-label="继续合并（创建合并提交）"
              title={continueHint}
              onClick={onContinue}
              disabled={loading || !availability.continue}
            >
              <GitMerge size={15} aria-hidden="true" />
              继续合并
            </button>
            <button
              type="button"
              className="text-action danger-text"
              aria-label="中止合并"
              title="放弃这次合并，回到合并前（先预览）"
              onClick={onAbort}
              disabled={loading || !availability.abort}
            >
              中止合并
            </button>
          </div>
          <p className="conflict-hint">{continueHint}</p>
        </>
      )}
      {mergeHint && <p className="conflict-hint">{mergeHint}</p>}
    </section>
  );
}
