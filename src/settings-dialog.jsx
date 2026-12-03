// Compact application settings. The dialog only renders props; persistence and
// native-theme resolution stay in `use-appearance.js` / the main process.
import { useEffect, useRef } from "react";
import { X } from "@phosphor-icons/react";
import {
  ACCENT_OPTIONS,
  THEME_OPTIONS,
  isDefaultAppearance,
} from "./appearance-model.js";
import { LANGUAGE_OPTIONS, isDefaultLanguage } from "./language-model.js";
import { t } from "./i18n.js";

/**
 * @param {object} props
 * @param {{ locale: string }} props.language
 * @param {{ theme: string, accent: string }} props.appearance
 * @param {boolean} props.saving
 * @param {boolean} props.languageSaving
 * @param {string} props.error
 * @param {string} props.languageError
 * @param {(language: { locale: string }) => void} props.onLanguageChange
 * @param {(appearance: { theme: string, accent: string }) => void} props.onChange
 * @param {() => void} props.onLanguageReset
 * @param {() => void} props.onReset
 * @param {() => void} props.onClose
 */
export function SettingsDialog({
  language,
  appearance,
  saving,
  languageSaving,
  error,
  languageError,
  onLanguageChange,
  onChange,
  onLanguageReset,
  onReset,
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
                    disabled={languageSaving}
                    onChange={() => onLanguageChange({ locale: option.value })}
                  />
                  <span>{option.value === "system" ? t("跟随系统") : option.label}</span>
                </label>
              ))}
            </div>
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
                    disabled={saving}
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
                    disabled={saving}
                    onChange={() => choose("accent", option.value)}
                  />
                  <i className={`accent-dot ${option.value}`} aria-hidden="true" />
                  <span>{t(option.label)}</span>
                </label>
              ))}
            </div>
          </div>
        </fieldset>
        {(languageError || error) && (
          <p className="settings-error" role="alert">{t(languageError || error)}</p>
        )}
      </div>
      <div className="settings-footer">
        <button
          type="button"
          className="secondary-action"
          onClick={onLanguageReset}
          disabled={languageSaving || isDefaultLanguage(language)}
        >
          {t("恢复语言默认")}
        </button>
        <button
          type="button"
          className="secondary-action"
          onClick={onReset}
          disabled={saving || isDefaultAppearance(appearance)}
        >
          {t("恢复本组默认")}
        </button>
      </div>
    </dialog>
  );
}
