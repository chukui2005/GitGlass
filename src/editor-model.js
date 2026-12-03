// Renderer-side names for the editor contract owned by
// `electron/preferences-store.cjs` / `electron/editor-service.cjs`. The main
// process is authoritative; these constants only label choices and keep the
// settings dialog usable while IPC is in flight.
export const EDITOR_DEFAULTS = Object.freeze({ kind: "system", path: "" });

export const EDITOR_OPTIONS = Object.freeze([
  { value: "system", label: "系统默认" },
  { value: "vscode", label: "VS Code" },
  { value: "idea", label: "IntelliJ IDEA" },
  { value: "custom", label: "手选程序" },
]);

const EDITOR_VALUES = new Set(EDITOR_OPTIONS.map((option) => option.value));

export function isEditorKind(value) {
  return EDITOR_VALUES.has(value);
}

export function isEditor(value) {
  return Boolean(value)
    && typeof value === "object"
    && !Array.isArray(value)
    && isEditorKind(value.kind)
    && typeof value.path === "string"
    && (value.kind === "custom" ? value.path.length > 0 : value.path === "");
}

/** Read a defensive copy for rendering; invalid snapshots use the system default. */
export function editorOr(value, fallback = EDITOR_DEFAULTS) {
  return isEditor(value) ? { kind: value.kind, path: value.path } : { ...fallback };
}

export function isDefaultEditor(editor) {
  return editor?.kind === EDITOR_DEFAULTS.kind && editor?.path === EDITOR_DEFAULTS.path;
}

export function editorChoiceLabel(value) {
  return EDITOR_OPTIONS.find((option) => option.value === value)?.label || EDITOR_OPTIONS[0].label;
}

/** Whether the configured built-in editor accepts a line target. */
export function editorSupportsLineJump(kind) {
  return kind === "vscode" || kind === "idea";
}

/** A compact, user-facing availability note for the settings dialog. */
export function editorAvailabilityText(editor, availability) {
  if (!availability || typeof availability !== "object") return "";
  const key = editor?.kind;
  if (!key) return "";
  const entry = availability[key];
  if (!entry || entry.available !== false) return "";
  return entry.reason || "未检测到所选编辑器，打开文件时会改用系统默认程序。";
}
