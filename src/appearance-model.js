// Renderer-side names for the appearance contract owned by
// `electron/preferences-store.cjs`. The main process is authoritative; these
// constants only label choices and provide a safe preview while IPC is in flight.
export const APPEARANCE_DEFAULTS = Object.freeze({ theme: "light", accent: "blue" });

export const THEME_OPTIONS = Object.freeze([
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
  { value: "system", label: "跟随系统" },
]);

export const ACCENT_OPTIONS = Object.freeze([
  { value: "blue", label: "蓝色" },
  { value: "teal", label: "青色" },
  { value: "violet", label: "紫色" },
]);

const THEME_VALUES = new Set(THEME_OPTIONS.map((option) => option.value));
const ACCENT_VALUES = new Set(ACCENT_OPTIONS.map((option) => option.value));

export function isAppearance(value) {
  return Boolean(value)
    && typeof value === "object"
    && !Array.isArray(value)
    && THEME_VALUES.has(value.theme)
    && ACCENT_VALUES.has(value.accent);
}

/** Read a defensive copy for rendering; invalid snapshots use the light/blue defaults. */
export function appearanceOr(value, fallback = APPEARANCE_DEFAULTS) {
  return isAppearance(value) ? { theme: value.theme, accent: value.accent } : { ...fallback };
}

export function effectiveThemeFor(appearance, systemTheme) {
  if (appearance?.theme === "dark") return "dark";
  if (appearance?.theme === "system") return systemTheme === "dark" ? "dark" : "light";
  return "light";
}

export function isDefaultAppearance(appearance) {
  return appearance?.theme === APPEARANCE_DEFAULTS.theme && appearance?.accent === APPEARANCE_DEFAULTS.accent;
}
