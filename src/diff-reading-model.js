// Renderer-side names for the diff reading contract owned by
// `electron/preferences-store.cjs`. The main process is authoritative; these
// constants only label the choices and provide a safe preview while IPC is in
// flight. The defaults reproduce the display that existed before this group:
// 12px code, no wrapping and the browser's 8-column tabs.
export const DIFF_READING_DEFAULTS = Object.freeze({ fontSize: 12, wrap: false, tabSize: 8 });

export const FONT_SIZE_OPTIONS = Object.freeze([
  { value: 11, label: "11 px" },
  { value: 12, label: "12 px" },
  { value: 13, label: "13 px" },
  { value: 14, label: "14 px" },
  { value: 16, label: "16 px" },
]);

export const WRAP_OPTIONS = Object.freeze([
  { value: false, label: "不换行" },
  { value: true, label: "自动换行" },
]);

export const TAB_SIZE_OPTIONS = Object.freeze([
  { value: 2, label: "2" },
  { value: 4, label: "4" },
  { value: 8, label: "8" },
]);

const FONT_SIZES = new Set(FONT_SIZE_OPTIONS.map((option) => option.value));
const TAB_SIZES = new Set(TAB_SIZE_OPTIONS.map((option) => option.value));

export function isDiffReading(value) {
  return Boolean(value)
    && typeof value === "object"
    && !Array.isArray(value)
    && FONT_SIZES.has(value.fontSize)
    && typeof value.wrap === "boolean"
    && TAB_SIZES.has(value.tabSize);
}

/** Read a defensive copy for rendering; invalid snapshots use the shipped defaults. */
export function diffReadingOr(value, fallback = DIFF_READING_DEFAULTS) {
  return isDiffReading(value)
    ? { fontSize: value.fontSize, wrap: value.wrap, tabSize: value.tabSize }
    : { ...fallback };
}

export function isDefaultDiffReading(diffReading) {
  return diffReading?.fontSize === DIFF_READING_DEFAULTS.fontSize
    && diffReading?.wrap === DIFF_READING_DEFAULTS.wrap
    && diffReading?.tabSize === DIFF_READING_DEFAULTS.tabSize;
}
