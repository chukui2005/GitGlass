// Compact application settings. The dialog only renders props; persistence,
// editor detection and native-theme resolution stay in the hooks / main process.
import { useEffect, useRef } from "react";
import { X } from "@phosphor-icons/react";
import {
  ACCENT_OPTIONS,
  THEME_OPTIONS,
  isDefaultAppearance,
} from "./appearance-model.js";
import {
  EDITOR_OPTIONS,
  editorAvailabilityText,
  isDefaultEditor,
} from "./editor-model.js";

/**
 * @param {object} props
 * @param {{ theme: string, accent: string }} props.appearance
 * @param {boolean} props.saving
 * @param {string} props.error
 * @param {(appearance: { theme: string, accent: string }) => void} props.onChange
 * @param {() => void} props.onReset
 * @param {{ kind: string, path: string }} props.editor
 * @param {Record<string, { available: boolean, reason: string }> | null} props.editorAvailability
 * @param {boolean} props.editorSaving
 * @param {boolean} props.editorChoosing
 * @param {string} props.editorError
 * @param {(kind: string) => void} props.onEditorKind
 * @param {() => void} props.onChooseEditorProgram
 * @param {() => void} props.onResetEditor
 * @param {() => void} props.onClose
 */
export function SettingsDialog({
  appearance,
  saving,
  error,
  onChange,
  onReset,
  editor,
  editorAvailability,
  editorSaving,
  editorChoosing,
  editorError,
  onEditorKind,
  onChooseEditorProgram,
  onResetEditor,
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
  const busy = saving || editorSaving || editorChoosing;
  const availabilityNote = editorAvailabilityText(editor, editorAvailability);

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
        <h2 id="settings-title">设置</h2>
        <button
          type="button"
          className="icon-button"
          ref={closeRef}
          aria-label="关闭设置"
          title="关闭（Esc）"
          onClick={onClose}
          autoFocus
        >
          <X size={17} />
        </button>
      </div>
      <div className="settings-body">
        <fieldset className="settings-group" aria-busy={saving}>
          <legend>外观</legend>
          <div className="settings-row">
            <span className="settings-label">主题</span>
            <div className="settings-choices">
              {THEME_OPTIONS.map((option) => (
                <label className="settings-choice" key={option.value}>
                  <input
                    type="radio"
                    name="appearance-theme"
                    value={option.value}
                    checked={appearance.theme === option.value}
                    disabled={saving}
                    onChange={() => choose("theme", option.value)}
                  />
                  <span>{option.label}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="settings-row">
            <span className="settings-label">强调色</span>
            <div className="settings-choices">
              {ACCENT_OPTIONS.map((option) => (
                <label className="settings-choice accent-choice" key={option.value}>
                  <input
                    type="radio"
                    name="appearance-accent"
                    value={option.value}
                    checked={appearance.accent === option.value}
                    disabled={saving}
                    onChange={() => choose("accent", option.value)}
                  />
                  <i className={`accent-dot ${option.value}`} aria-hidden="true" />
                  <span>{option.label}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="settings-group-actions">
            <button
              type="button"
              className="secondary-action"
              onClick={onReset}
              disabled={saving || isDefaultAppearance(appearance)}
            >
              恢复本组默认
            </button>
          </div>
        </fieldset>

        <fieldset className="settings-group" aria-busy={editorSaving || editorChoosing}>
          <legend>编辑器</legend>
          <div className="settings-row">
            <span className="settings-label">打开文件</span>
            <div className="settings-choices">
              {EDITOR_OPTIONS.map((option) => (
                <label className="settings-choice" key={option.value}>
                  <input
                    type="radio"
                    name="editor-kind"
                    value={option.value}
                    checked={editor.kind === option.value}
                    disabled={busy}
                    onChange={() => onEditorKind(option.value)}
                  />
                  <span>{option.label}</span>
                </label>
              ))}
            </div>
          </div>
          {editor.kind === "custom" && (
            <div className="settings-row">
              <span className="settings-label">程序</span>
              <div className="settings-program">
                <code title={editor.path}>{editor.path || "未选择程序"}</code>
                <button
                  type="button"
                  className="secondary-action"
                  onClick={onChooseEditorProgram}
                  disabled={busy}
                >
                  {editorChoosing ? "选择中…" : "选择程序…"}
                </button>
              </div>
            </div>
          )}
          {availabilityNote && <p className="settings-hint" role="status">{availabilityNote}</p>}
          <p className="settings-hint">
            系统默认与手选程序只打开文件；VS Code / IntelliJ IDEA 在 Diff 行仍可靠的映射时才跳转到该行。
          </p>
          <div className="settings-group-actions">
            <button
              type="button"
              className="secondary-action"
              onClick={onResetEditor}
              disabled={busy || isDefaultEditor(editor)}
            >
              恢复编辑器默认
            </button>
          </div>
        </fieldset>
        {error && <p className="settings-error" role="alert">{error}</p>}
        {editorError && <p className="settings-error" role="alert">{editorError}</p>}
      </div>
      <div className="settings-footer">
        <span>设置会立即保存。</span>
      </div>
    </dialog>
  );
}
