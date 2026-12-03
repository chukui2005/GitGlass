// Stash 的展示组件：左栏条目列表、保存预览与应用预览。只接收 props，不发 IPC。
//
// 面板只保留三类信息：可以做的操作、当前真实状态、需要用户决策的提示。条目身份一律
// 显示为完整提交 ID（序号 `stash@{n}` 只是展示），应用预览把将要执行的命令原样摊开。
import { Archive, ArrowClockwise, ArrowUUpLeft, CircleNotch, WarningCircle } from "@phosphor-icons/react";
import { fullLocalTime, relativeTime } from "./history-search.js";
import { t } from "./i18n.js";

const AREA_LABELS = { staged: "已暂存", unstaged: "未暂存", untracked: "未跟踪" };

/**
 * @param {{ changes: Array<{ path: string, area: string }> }} props
 */
function ChangeList({ changes }) {
  if (!changes.length) return null;
  return (
    <ul className="stash-changes">
      {changes.map((entry) => (
        <li key={`${entry.area}:${entry.path}`}>
          <span className={`stash-area ${entry.area}`}>{t(AREA_LABELS[entry.area] || "改动")}</span>
          <code title={entry.path}>{entry.path}</code>
        </li>
      ))}
    </ul>
  );
}

/**
 * 左栏的 Stash 区块：刷新、保存入口与条目清单。
 * @param {object} props
 * @param {Array<{ id: string, selector: string, time: string, message: string, untracked: boolean }>} props.entries
 * @param {string} props.listReason
 * @param {boolean} props.truncated
 * @param {string} props.selectedId
 * @param {boolean} props.loading
 * @param {(entry: any) => void} props.onSelect
 * @param {(entry: any) => void} props.onApply
 * @param {() => void} props.onSave
 * @param {() => void} props.onRefresh
 */
export function StashSection({ entries, listReason, truncated, selectedId, loading, onSelect, onApply, onSave, onRefresh }) {
  const list = Array.isArray(entries) ? entries : [];
  return (
    <section className="stash-panel" aria-labelledby="stash-heading">
      <div className="section-label">
        <span id="stash-heading">Stash</span>
        <span className="stash-actions">
          <button
            type="button"
            className="icon-button"
            aria-label={t("刷新 Stash 列表")}
            title={t("刷新 Stash 列表")}
            onClick={onRefresh}
            disabled={loading}
          >
            <ArrowClockwise size={14} />
          </button>
          <button
            type="button"
            className="text-action"
            aria-label={t("保存 Stash…")}
            title={t("把当前改动保存为一条 Stash（先预览，不会立即执行）")}
            onClick={onSave}
            disabled={loading}
          >
            <Archive size={14} aria-hidden="true" />
            {t("保存…")}
          </button>
        </span>
      </div>
      {list.length ? (
        <ul className="stash-list">
          {list.map((entry) => {
            const selected = entry.id === selectedId;
            return (
              <li className="stash-row" key={entry.id}>
                <button
                  type="button"
                  className={`stash-entry ${selected ? "selected" : ""}`}
                  aria-pressed={selected}
                  aria-label={t("Stash 条目 {selector}：{message}", { selector: entry.selector, message: entry.message })}
                  title={t("完整提交 ID：{id}\n{message}", { id: entry.id, message: entry.message })}
                  onClick={() => onSelect(entry)}
                >
                  <span className="stash-entry-head">
                    <code>{entry.selector}</code>
                    {entry.untracked && <em className="stash-badge">{t("含未跟踪")}</em>}
                    <time dateTime={entry.time} title={fullLocalTime(entry.time)}>
                      {relativeTime(entry.time)}
                    </time>
                  </span>
                  <span className="stash-message" title={entry.message}>
                    {entry.message}
                  </span>
                  <code className="stash-id" title={entry.id}>
                    {entry.id.slice(0, 7)}
                  </code>
                </button>
                <button
                  type="button"
                  className="text-action stash-apply"
                  aria-label={t("应用 {selector}", { selector: entry.selector })}
                  title={t("应用这条 Stash（保留条目，先预览）")}
                  onClick={() => onApply(entry)}
                  disabled={loading}
                >
                  {t("应用…")}
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="stash-empty">{t(listReason || "没有 Stash 条目。")}</p>
      )}
      {list.length > 0 && truncated && (
        <p className="stash-truncated" role="status">
          {t("仅显示部分 Stash 条目（读取被截断）。")}
        </p>
      )}
      {list.length > 0 && listReason && !truncated && (
        <p className="stash-error" role="status">
          {t(listReason)}
        </p>
      )}
    </section>
  );
}

/**
 * 保存预览：仓库、说明、将纳入的改动，先预览命令再确认。
 * @param {object} props
 * @param {any} props.task
 * @param {boolean} props.loading
 * @param {(field: "message" | "includeUntracked", value: any) => void} props.onField
 * @param {() => void} props.onPrepare
 * @param {() => void} props.onConfirm
 * @param {() => void} props.onCancel
 */
export function StashSaveContext({ task, loading, onField, onPrepare, onConfirm, onCancel }) {
  const preview = task?.preview || {};
  const changes = preview.changes || { tracked: [], untracked: [], included: [] };
  const message = typeof task?.message === "string" ? task.message : "";
  const includeUntracked = task?.includeUntracked === true;
  const excludedUntracked = !includeUntracked ? changes.untracked || [] : [];
  return (
    <section className="inspector-flow stash-context" aria-labelledby="stash-save-title">
      <div className="inspector-heading">
        <span>Stash</span>
        <h2 id="stash-save-title">{t("保存 Stash")}</h2>
      </div>
      <p className="inspector-copy">
        <strong>{t("这一步不会执行任何命令。")}</strong>
        {t("确认后才会运行下方「计划执行」里的 Git 命令。")}
      </p>
      <div className="field-block">
        <label htmlFor="stash-message">{t("Stash 说明")}</label>
        <input
          id="stash-message"
          name="stash-message"
          value={message}
          onChange={(event) => onField("message", event.target.value)}
          placeholder={t("例如：登录页草稿")}
          autoComplete="off"
          spellCheck={false}
          disabled={loading}
        />
      </div>
      <label className="stash-option" htmlFor="stash-include-untracked">
        <input
          id="stash-include-untracked"
          name="stash-include-untracked"
          type="checkbox"
          checked={includeUntracked}
          onChange={(event) => onField("includeUntracked", event.target.checked)}
          disabled={loading}
        />
        {t("包含未跟踪文件")}
      </label>
      {preview.ok === true && (
        <>
          <dl className="file-facts">
            <div>
              <dt>{t("仓库")}</dt>
              <dd>
                <code title={preview.repo}>{preview.repo}</code>
              </dd>
            </div>
            <div>
              <dt>{t("分支")}</dt>
              <dd>
                <code>{preview.branch || "—"}</code>
              </dd>
            </div>
          </dl>
          <div className="stash-included">
            <span className="section-label">{t("将纳入的改动")}</span>
            <ChangeList changes={changes.included || []} />
          </div>
          {excludedUntracked.length > 0 && (
            <p className="inspector-copy">{t("未跟踪文件不在本次保存范围内：")}</p>
          )}
          {excludedUntracked.length > 0 && <ChangeList changes={excludedUntracked} />}
        </>
      )}
      {task?.reason && (
        <p className="inspector-message danger" role="alert">
          {t(task.reason)}
        </p>
      )}
      {task?.plan ? (
        <>
          <div className="planned-command">
            <span>{t("计划执行（尚未运行）")}</span>
            <code>{task.plan.displayCommand}</code>
          </div>
          <button type="button" className="primary-action" onClick={onConfirm} disabled={loading}>
            {loading ? <CircleNotch size={17} className="spin" aria-hidden="true" /> : null}
            {t("确认保存 Stash")}
          </button>
          <button type="button" className="text-action" onClick={onPrepare} disabled={loading}>
            {t("重新预览")}
          </button>
        </>
      ) : (
        <button type="button" className="primary-action" onClick={onPrepare} disabled={loading || !message.trim()}>
          {t("预览保存")}
        </button>
      )}
      <button type="button" className="text-action" onClick={onCancel}>
        {t("返回")}
      </button>
    </section>
  );
}

/**
 * 应用预览：条目身份、真实命令与「恢复暂存状态」选项；冲突后列出真实冲突文件。
 * @param {object} props
 * @param {any} props.task
 * @param {boolean} props.loading
 * @param {(value: boolean) => void} props.onRestoreIndex
 * @param {() => void} props.onPrepare
 * @param {() => void} props.onConfirm
 * @param {() => void} props.onCancel
 */
export function StashApplyContext({ task, loading, onRestoreIndex, onPrepare, onConfirm, onCancel }) {
  const preview = task?.preview || {};
  const conflict = task?.conflict || null;
  const entryId = typeof task?.id === "string" ? task.id : "";
  return (
    <section className="inspector-flow stash-context" aria-labelledby="stash-apply-title">
      <div className="inspector-heading">
        <span>Stash</span>
        <h2 id="stash-apply-title">{t("应用 Stash")}</h2>
      </div>
      <p className="inspector-copy">
        <strong>{t("这一步不会执行任何命令。")}</strong>
        {t("确认后才会运行下方「计划执行」里的 Git 命令。")}
      </p>
      <dl className="file-facts">
        <div>
          <dt>{t("条目")}</dt>
          <dd>
            <code>{preview.selector || "—"}</code>
          </dd>
        </div>
        <div>
          <dt>{t("提交 ID")}</dt>
          <dd>
            <code title={entryId}>{entryId}</code>
          </dd>
        </div>
        <div>
          <dt>{t("说明")}</dt>
          <dd title={preview.message || ""}>{preview.message || "—"}</dd>
        </div>
        <div>
          <dt>{t("时间")}</dt>
          <dd>{fullLocalTime(preview.time) || "—"}</dd>
        </div>
        <div>
          <dt>{t("分支")}</dt>
          <dd>
            <code>{preview.branch || "—"}</code>
          </dd>
        </div>
      </dl>
      <label className="stash-option" htmlFor="stash-restore-index">
        <input
          id="stash-restore-index"
          name="stash-restore-index"
          type="checkbox"
          checked={task?.restoreIndex === true}
          onChange={(event) => onRestoreIndex(event.target.checked)}
          disabled={loading}
        />
        {t("恢复暂存状态")}
      </label>
      {conflict && (
        <div className="stash-conflict" role="status">
          <p>
            <WarningCircle size={15} aria-hidden="true" />
            {t(conflict.reason)}
          </p>
          <ul className="stash-conflict-files">
            {(conflict.paths || []).map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
          <span>{t("条目仍然保留，可再次应用。")}</span>
        </div>
      )}
      {task?.reason && !conflict && (
        <p className="inspector-message danger" role="alert">
          {t(task.reason)}
        </p>
      )}
      {task?.plan ? (
        <>
          <div className="planned-command">
            <span>{t("计划执行（尚未运行）")}</span>
            <code>{task.plan.displayCommand}</code>
          </div>
          <button type="button" className="primary-action" onClick={onConfirm} disabled={loading}>
            {loading ? <CircleNotch size={17} className="spin" aria-hidden="true" /> : null}
            {t("确认应用 Stash")}
          </button>
          <button type="button" className="text-action" onClick={onPrepare} disabled={loading}>
            {t("重新预览")}
          </button>
        </>
      ) : (
        <button type="button" className="primary-action" onClick={onPrepare} disabled={loading}>
          <ArrowUUpLeft size={15} aria-hidden="true" />
          {t("预览应用")}
        </button>
      )}
      <button type="button" className="text-action" onClick={onCancel}>
        {t("返回")}
      </button>
    </section>
  );
}
