import { useCallback, useEffect, useRef, useState } from "react";
import {
  EDITOR_DEFAULTS,
  editorOr,
  editorSupportsLineJump,
  isEditor,
  isEditorKind,
} from "./editor-model.js";

/**
 * @type {{
 *   editor: { kind: string, path: string },
 *   availability: any,
 *   ready: boolean,
 *   saving: boolean,
 *   choosing: boolean,
 *   error: string,
 * }}
 */
const INITIAL_STATE = {
  editor: { ...EDITOR_DEFAULTS },
  availability: null,
  ready: false,
  saving: false,
  choosing: false,
  error: "",
};

function snapshotFrom(value) {
  return {
    editor: editorOr(value?.editor),
    availability: value?.availability && typeof value.availability === "object"
      ? value.availability
      : null,
  };
}

/**
 * Owns renderer-side editor preference state. The main process validates and
 * persists the complete `editor` group; every choice previews immediately and
 * rolls back to the last saved group when the write fails.
 *
 * @param {any} gitglass preload bridge (tests inject a fake one).
 */
export function useEditor(gitglass) {
  const [state, setState] = useState(INITIAL_STATE);
  const savedRef = useRef(snapshotFrom(INITIAL_STATE));
  const requestRef = useRef(0);
  const savingRef = useRef(false);
  const choosingRef = useRef(false);

  useEffect(() => {
    let disposed = false;
    const read = typeof gitglass?.getEditor === "function"
      ? gitglass.getEditor.bind(gitglass)
      : null;
    if (!read) {
      setState((current) => ({ ...current, ready: true }));
      return () => { disposed = true; };
    }
    Promise.resolve(read()).then((value) => {
      if (disposed || savingRef.current) return;
      if (value?.ok === false) {
        setState((current) => ({
          ...current,
          ready: true,
          error: value?.reason || "无法读取编辑器设置，将使用系统默认程序。",
        }));
        return;
      }
      const snapshot = snapshotFrom(value);
      savedRef.current = snapshot;
      setState({ ...snapshot, ready: true, saving: false, choosing: false, error: "" });
    }).catch(() => {
      if (!disposed) {
        setState((current) => ({
          ...current,
          ready: true,
          error: "无法读取编辑器设置，将使用系统默认程序。",
        }));
      }
    });
    return () => { disposed = true; };
  }, [gitglass]);

  const update = useCallback(async (next) => {
    if (!isEditor(next) || savingRef.current) return { ok: false };
    if (typeof gitglass?.setEditor !== "function") {
      setState((current) => ({
        ...current,
        error: "当前环境不支持保存编辑器设置。",
      }));
      return { ok: false };
    }
    const previous = savedRef.current;
    const request = ++requestRef.current;
    savingRef.current = true;
    setState((current) => ({
      ...current,
      editor: { ...next },
      saving: true,
      error: "",
    }));
    try {
      const result = await gitglass.setEditor({ ...next });
      if (request !== requestRef.current) return { ok: false };
      if (result?.ok && isEditor(result.editor)) {
        const snapshot = snapshotFrom(result);
        savedRef.current = snapshot;
        setState({ ...snapshot, ready: true, saving: false, choosing: false, error: "" });
        return { ok: true };
      }
      setState({
        ...previous,
        ready: true,
        saving: false,
        choosing: false,
        error: result?.reason || "无法保存编辑器设置，请稍后重试。",
      });
      return { ok: false };
    } catch {
      if (request === requestRef.current) {
        setState({
          ...previous,
          ready: true,
          saving: false,
          choosing: false,
          error: "无法保存编辑器设置，请稍后重试。",
        });
      }
      return { ok: false };
    } finally {
      if (request === requestRef.current) savingRef.current = false;
    }
  }, [gitglass]);

  const chooseProgram = useCallback(async () => {
    if (choosingRef.current || savingRef.current) return { ok: false };
    if (typeof gitglass?.chooseEditorProgram !== "function") {
      setState((current) => ({
        ...current,
        error: "当前环境不支持选择编辑器程序。",
      }));
      return { ok: false };
    }
    choosingRef.current = true;
    setState((current) => ({ ...current, choosing: true, error: "" }));
    try {
      const result = await gitglass.chooseEditorProgram();
      if (result?.canceled) return { ok: false, canceled: true };
      if (!result?.ok || typeof result.path !== "string" || !result.path) {
        setState((current) => ({
          ...current,
          choosing: false,
          error: result?.reason || "所选程序不可用，请重新选择。",
        }));
        return { ok: false };
      }
      // Persist the chosen absolute path as part of the complete custom group.
      const saved = await update({ kind: "custom", path: result.path });
      return saved;
    } catch {
      setState((current) => ({
        ...current,
        choosing: false,
        error: "无法选择编辑器程序，请稍后重试。",
      }));
      return { ok: false };
    } finally {
      choosingRef.current = false;
      setState((current) => ({ ...current, choosing: false }));
    }
  }, [gitglass, update]);

  const changeKind = useCallback(async (kind) => {
    if (!isEditorKind(kind)) return { ok: false };
    if (kind === "custom") {
      if (state.editor.kind === "custom" && state.editor.path) {
        return update({ kind: "custom", path: state.editor.path });
      }
      return chooseProgram();
    }
    return update({ kind, path: "" });
  }, [chooseProgram, state.editor.kind, state.editor.path, update]);

  const reset = useCallback(() => update(EDITOR_DEFAULTS), [update]);

  return {
    editor: state.editor,
    availability: state.availability,
    ready: state.ready,
    saving: state.saving,
    choosing: state.choosing,
    error: state.error,
    supportsLine: editorSupportsLineJump(state.editor.kind),
    update,
    chooseProgram,
    changeKind,
    reset,
  };
}
