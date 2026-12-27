// Compact application settings. The dialog only renders props; persistence,
// editor detection and native-theme resolution stay in the hooks / main process.
import { useEffect, useRef, useState } from "react";
import { X } from "@phosphor-icons/react";
import {
  ACCENT_OPTIONS,
  THEME_OPTIONS,
  isDefaultAppearance,
} from "./appearance-model.js";
import {
  FONT_SIZE_OPTIONS,
  TAB_SIZE_OPTIONS,
  WRAP_OPTIONS,
  isDefaultDiffReading,
} from "./diff-reading-model.js";
import {
  EDITOR_OPTIONS,
  editorAvailabilityText,
  isDefaultEditor,
} from "./editor-model.js";
import { LANGUAGE_OPTIONS, isDefaultLanguage } from "./language-model.js";
import { t } from "./i18n.js";

function WorkspaceRestoreSetting({ session }) {
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [retryMode, setRetryMode] = useState(null);
  const { enabled, mode, error, unreadable } = session.workspace;
  async function configure(next) {
    if (busy) return;
    setBusy(true);
    try {
      const saved = await session.configure(next);
      setRetryMode(saved ? null : next);
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  }
  return (
    <fieldset className="settings-group restore-session-field" aria-busy={busy}>
      <legend>{t("启动与恢复")}</legend>
      <label className="restore-session">
        <input type="checkbox" checked={enabled} disabled={busy || unreadable}
          aria-describedby="restore-help" onChange={event => configure(event.target.checked ? "tabs" : false)} />
        {t("启动时恢复仓库标签和视图")}
      </label>
      <p className="settings-hint" id="restore-help">
        {t("在本机保存打开的目录、顺序和视图。关闭后删除本地会话，保留当前窗口内容。")}
      </p>
      <label className="restore-drafts">
        <input type="checkbox" checked={mode === "protected"} disabled={busy || !enabled || unreadable}
          aria-describedby="draft-help" onChange={event => configure(event.target.checked ? "protected" : "tabs")} />
        {t("同时恢复受保护的提交草稿")}
      </label>
      <p className="settings-hint" id="draft-help">
        {t("先开启标签恢复。草稿由当前 Windows 账户保护，路径和视图仍可读。取消勾选会移除已保存的普通草稿。")}
      </p>
      {error && <p role="alert" className="settings-error">{t(error)}</p>}
      {unreadable && (
        <div className="settings-group-actions">
          {confirm ? (
            <>
              <button type="button" className="secondary-action" disabled={busy} onClick={() => setConfirm(false)}>{t("取消")}</button>
              <button type="button" className="secondary-action" disabled={busy} onClick={() => configure(false)}>{t("确认清除保存的草稿和标签")}</button>
            </>
          ) : (
            <button type="button" className="secondary-action" onClick={() => setConfirm(true)}>{t("清除无法读取的会话…")}</button>
          )}
        </div>
      )}
      {!unreadable && error && (enabled || retryMode !== null) && (
        <button type="button" className="secondary-action" disabled={busy} onClick={() => configure(retryMode ?? mode)}>{t("重试保存")}</button>
      )}
    </fieldset>
  );
}

/**
 * @param {object} props
 * @param {{ locale: string }} props.language
 * @param {boolean} props.languageReady
 * @param {() => void} props.onLanguageRetry
 * @param {{ theme: string, accent: string }} props.appearance
 * @param {boolean} props.appearanceReady
 * @param {() => void} props.onAppearanceRetry
 * @param {boolean} props.saving
 * @param {boolean} props.languageSaving
 * @param {string} props.error
 * @param {string} props.languageError
 * @param {(language: { locale: string }) => void} props.onLanguageChange
 * @param {(appearance: { theme: string, accent: string }) => void} props.onChange
 * @param {() => void} props.onLanguageReset
 * @param {() => void} props.onReset
 * @param {{ kind: string, path: string }} props.editor
 * @param {Record<string, { available: boolean, reason: string }> | null} props.editorAvailability
 * @param {boolean} props.editorSaving
 * @param {boolean} props.editorChoosing
 * @param {boolean} props.editorReady
 * @param {() => void} props.onEditorRetry
 * @param {string} props.editorError
 * @param {(kind: string) => void} props.onEditorKind
 * @param {() => void} props.onChooseEditorProgram
 * @param {() => void} props.onResetEditor
 * @param {{ fontSize: number, wrap: boolean, tabSize: number }} props.diffReading
 * @param {boolean} props.diffReadingSaving
 * @param {boolean} props.diffReadingReady
 * @param {string} props.diffReadingError
 * @param {(diffReading: { fontSize: number, wrap: boolean, tabSize: number }) => void} props.onDiffReadingChange
 * @param {() => void} props.onDiffReadingReset
 * @param {() => void} props.onDiffReadingRetry
 * @param {() => void} props.onClose
 */
export function SettingsDialog({
  session,
  language,
  languageReady = true,
  onLanguageRetry,
  appearance,
  appearanceReady = true,
  onAppearanceRetry,
  saving,
  languageSaving,
  error,
  languageError,
  onLanguageChange,
  onChange,
  onLanguageReset,
  onReset,
  editor,
  editorAvailability,
  editorSaving,
  editorChoosing,
  editorReady = true,
  onEditorRetry,
  editorError,
  onEditorKind,
  onChooseEditorProgram,
  onResetEditor,
  diffReading,
  diffReadingSaving,
  diffReadingReady = true,
  diffReadingError,
  onDiffReadingChange,
  onDiffReadingReset,
  onDiffReadingRetry,
  onClose,
}) {
  const ref = useRef(null);
  const closeRef = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal?.();
    closeRef.current?.focus?.();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);

  const choose = (field, value) => {
    onChange({ ...appearance, [field]: value });
  };
  // Diff 阅读偏好与主题同属「外观」，但单独保存、单独恢复：三项只改变 Diff 的
  // 阅读排版，改主题不会连带重置字号。
  const chooseDiffReading = (field, value) => {
    onDiffReadingChange({ ...diffReading, [field]: value });
  };
  const busy = saving || editorSaving || editorChoosing || diffReadingSaving;
  const availabilityNote = editorAvailabilityText(editor, editorAvailability);
  // 四组偏好各自独立保存；同一时刻只显示一条错误，编辑器优先、语言其次、
  // Diff 阅读再次，与「最后一次操作」一致，也避免多个 role=alert 抢读屏。
  const activeError = editorError || languageError || diffReadingError || error;

  return (
    <dialog
      ref={ref}
      className="settings-dialog"
      aria-labelledby="settings-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="settings-heading">
        <h2 id="settings-title">{t("设置")}</h2>
        <button
          type="button"
          className="icon-button"
          ref={closeRef}
          aria-label={t("关闭设置")}
          title={t("关闭（Esc）")}
          onClick={onClose}
          autoFocus
        >
          <X size={17} />
        </button>
      </div>
      <div className="settings-body">
        <fieldset className="settings-group" aria-busy={languageSaving}>
          <legend>{t("语言")}</legend>
          <div className="settings-row">
            <span className="settings-label">{t("界面语言")}</span>
            <div className="settings-choices">
              {LANGUAGE_OPTIONS.map((option) => (
                <label className="settings-choice" key={option.value}>
                  <input
                    type="radio"
                    name="settings-language"
                    value={option.value}
                    checked={language.locale === option.value}
                    disabled={languageSaving || !languageReady}
                    onChange={() => onLanguageChange({ locale: option.value })}
                  />
                  <span>{option.value === "system" ? t("跟随系统") : option.label}</span>
                </label>
              ))}
            </div>
          </div>
          {!languageReady && (
            <p className="settings-hint" role="status">
              {t("偏好配置暂时无法读取，语言设置已锁定；恢复可读后重新读取再修改。")}
            </p>
          )}
          <div className="settings-group-actions">
            <button
              type="button"
              className="secondary-action"
              onClick={onLanguageReset}
              disabled={languageSaving || !languageReady || isDefaultLanguage(language)}
            >
              {t("恢复语言默认")}
            </button>
            {!languageReady && (
              <button
                type="button"
                className="secondary-action"
                aria-label={t("重新读取语言设置")}
                title={t("重新读取语言设置")}
                onClick={onLanguageRetry}
                disabled={languageSaving}
              >
                {t("重新读取偏好")}
              </button>
            )}
          </div>
        </fieldset>
        <fieldset className="settings-group" aria-busy={saving}>
          <legend>{t("外观")}</legend>
          <div className="settings-row">
            <span className="settings-label">{t("主题")}</span>
            <div className="settings-choices">
              {THEME_OPTIONS.map((option) => (
                <label className="settings-choice" key={option.value}>
                  <input
                    type="radio"
                    name="appearance-theme"
                    value={option.value}
                    checked={appearance.theme === option.value}
                    disabled={saving || !appearanceReady}
                    onChange={() => choose("theme", option.value)}
                  />
                  <span>{t(option.label)}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="settings-row">
            <span className="settings-label">{t("强调色")}</span>
            <div className="settings-choices">
              {ACCENT_OPTIONS.map((option) => (
                <label className="settings-choice accent-choice" key={option.value}>
                  <input
                    type="radio"
                    name="appearance-accent"
                    value={option.value}
                    checked={appearance.accent === option.value}
                    disabled={saving || !appearanceReady}
                    onChange={() => choose("accent", option.value)}
                  />
                  <i className={`accent-dot ${option.value}`} aria-hidden="true" />
                  <span>{t(option.label)}</span>
                </label>
              ))}
            </div>
          </div>
          {!appearanceReady && (
            <p className="settings-hint" role="status">
              {t("偏好配置暂时无法读取，外观设置已锁定；恢复可读后重新读取再修改。")}
            </p>
          )}
          <div className="settings-group-actions">
            <button
              type="button"
              className="secondary-action"
              onClick={onReset}
              disabled={saving || !appearanceReady || isDefaultAppearance(appearance)}
            >
              {t("恢复主题默认")}
            </button>
            {!appearanceReady && (
              <button
                type="button"
                className="secondary-action"
                aria-label={t("重新读取外观设置")}
                title={t("重新读取外观设置")}
                onClick={onAppearanceRetry}
                disabled={saving}
              >
                {t("重新读取偏好")}
              </button>
            )}
          </div>
          {/* Diff 阅读偏好放在「外观」组内，但单独保存、单独恢复：它只改变 Diff 的
              阅读排版（字号、换行、Tab 宽度），不改主题，也不影响补丁与行选择。
              首次读取成功前三个控件与恢复按钮都禁用：渲染层手里只有默认值，
              此时写入会把用户已保存的换行与 Tab 宽度一起覆盖掉。 */}
          <div
            className="settings-subgroup"
            role="group"
            aria-labelledby="settings-diff-reading"
            aria-busy={diffReadingSaving}
          >
            <h3 className="settings-subheading" id="settings-diff-reading">{t("Diff 阅读")}</h3>
            <div className="settings-row">
              <label className="settings-label" htmlFor="diff-reading-font-size">{t("字号")}</label>
              <div className="settings-choices">
                <select
                  id="diff-reading-font-size"
                  className="settings-select"
                  value={diffReading.fontSize}
                  disabled={diffReadingSaving || !diffReadingReady}
                  onChange={(event) => chooseDiffReading("fontSize", Number(event.target.value))}
                >
                  {FONT_SIZE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="settings-row">
              <span className="settings-label">{t("自动换行")}</span>
              <div className="settings-choices" role="group" aria-label={t("自动换行")}>
                {WRAP_OPTIONS.map((option) => (
                  <label className="settings-choice" key={String(option.value)}>
                    <input
                      type="radio"
                      name="diff-reading-wrap"
                      value={String(option.value)}
                      checked={diffReading.wrap === option.value}
                      disabled={diffReadingSaving || !diffReadingReady}
                      onChange={() => chooseDiffReading("wrap", option.value)}
                    />
                    <span>{t(option.label)}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="settings-row">
              <label className="settings-label" htmlFor="diff-reading-tab-size">{t("Tab 宽度")}</label>
              <div className="settings-choices">
                <select
                  id="diff-reading-tab-size"
                  className="settings-select"
                  value={diffReading.tabSize}
                  disabled={diffReadingSaving || !diffReadingReady}
                  onChange={(event) => chooseDiffReading("tabSize", Number(event.target.value))}
                >
                  {TAB_SIZE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </select>
              </div>
            </div>
            <p className="settings-hint">
              {t("换行只改变排版；行号、按块或按行操作与复制内容仍按原始代码行处理。")}
            </p>
            {!diffReadingReady && (
              <p className="settings-hint" role="status">
                {t("偏好配置暂时无法读取，Diff 阅读设置已锁定；恢复可读后重新读取再修改。")}
              </p>
            )}
            <div className="settings-group-actions">
              <button
                type="button"
                className="secondary-action"
                onClick={onDiffReadingReset}
                disabled={diffReadingSaving || !diffReadingReady || isDefaultDiffReading(diffReading)}
              >
                {t("恢复 Diff 阅读默认")}
              </button>
              {!diffReadingReady && (
                <button
                  type="button"
                  className="secondary-action"
                  onClick={onDiffReadingRetry}
                  disabled={diffReadingSaving}
                >
                  {t("重新读取偏好")}
                </button>
              )}
            </div>
          </div>
        </fieldset>

        <fieldset className="settings-group" aria-busy={editorSaving || editorChoosing}>
          <legend>{t("编辑器")}</legend>
          <div className="settings-row">
            <span className="settings-label">{t("打开文件")}</span>
            <div className="settings-choices">
              {EDITOR_OPTIONS.map((option) => (
                <label className="settings-choice" key={option.value}>
                  <input
                    type="radio"
                    name="editor-kind"
                    value={option.value}
                    checked={editor.kind === option.value}
                    disabled={busy || !editorReady}
                    onChange={() => onEditorKind(option.value)}
                  />
                  <span>{t(option.label)}</span>
                </label>
              ))}
            </div>
          </div>
          {editor.kind === "custom" && (
            <div className="settings-row">
              <span className="settings-label">{t("程序")}</span>
              <div className="settings-program">
                <code title={editor.path}>{editor.path || t("未选择程序")}</code>
                <button
                  type="button"
                  className="secondary-action"
                  onClick={onChooseEditorProgram}
                  disabled={busy || !editorReady}
                >
                  {editorChoosing ? t("选择中…") : t("选择程序…")}
                </button>
              </div>
            </div>
          )}
          {availabilityNote && <p className="settings-hint" role="status">{t(availabilityNote)}</p>}
          <p className="settings-hint">
            {t("系统默认与手选程序仅打开文件。")}
          </p>
          {!editorReady && (
            <p className="settings-hint" role="status">
              {t("偏好配置暂时无法读取，编辑器设置已锁定；恢复可读后重新读取再修改。")}
            </p>
          )}
          <div className="settings-group-actions">
            <button
              type="button"
              className="secondary-action"
              onClick={onResetEditor}
              disabled={busy || !editorReady || isDefaultEditor(editor)}
            >
              {t("恢复编辑器默认")}
            </button>
            {!editorReady && (
              <button
                type="button"
                className="secondary-action"
                aria-label={t("重新读取编辑器设置")}
                title={t("重新读取编辑器设置")}
                onClick={onEditorRetry}
                disabled={busy}
              >
                {t("重新读取偏好")}
              </button>
            )}
          </div>
        </fieldset>
        {session && <WorkspaceRestoreSetting session={session} />}
        {activeError && (
          <p className="settings-error" role="alert">{t(activeError)}</p>
        )}
      </div>
    </dialog>
  );
}
