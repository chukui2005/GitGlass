// Renderer-side names for the language contract owned by
// `electron/preferences-store.cjs`. The main process is authoritative; these
// constants only label choices and provide a safe preview while IPC is in flight.
export const LANGUAGE_DEFAULTS = Object.freeze({ locale: "zh-CN" });

// `label` is the language's own name, so it stays readable in either UI. The
// "follow system" option is translated at render time.
export const LANGUAGE_OPTIONS = Object.freeze([
  { value: "zh-CN", label: "简体中文" },
  { value: "en-US", label: "English" },
  { value: "system", label: "跟随系统" },
]);

const LANGUAGE_VALUES = new Set(LANGUAGE_OPTIONS.map((option) => option.value));

export function isLanguage(value) {
  return Boolean(value)
    && typeof value === "object"
    && !Array.isArray(value)
    && LANGUAGE_VALUES.has(value.locale);
}

/** Read a defensive copy for rendering; invalid snapshots use the zh-CN default. */
export function languageOr(value, fallback = LANGUAGE_DEFAULTS) {
  return isLanguage(value) ? { locale: value.locale } : { ...fallback };
}

export function isDefaultLanguage(language) {
  return language?.locale === LANGUAGE_DEFAULTS.locale;
}

/** Preview only: the main process resolves the real system locale. */
export function effectiveLanguageFor(language, systemLanguage) {
  if (language?.locale === "zh-CN" || language?.locale === "en-US") return language.locale;
  return systemLanguage === "en-US" ? "en-US" : "zh-CN";
}
