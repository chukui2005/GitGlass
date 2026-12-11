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
 *   readFailed: boolean,
 *   saving: boolean,
 *   choosing: boolean,
 *   error: string,
 * }}
 */
const INITIAL_STATE = {
  editor: { ...EDITOR_DEFAULTS },
  availability: null,
  ready: false,
  // 文件存在但暂时读不到：界面按系统默认程序显示，但保存会被主进程拒绝，
  // 必须先重新读取真实值才能修改。
  readFailed: false,
  saving: false,
  choosing: false,
  error: "",
};

const READ_FAILED_MESSAGE = "无法读取编辑器设置，将使用系统默认程序。";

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
  // 回调里要读到最新的就绪状态：`update` 只在 gitglass 变化时重建。
  const readyRef = useRef(false);

  /**
   * One read from the main process, without touching state, so the mount
   * effect and the retry button agree on the outcome.
   */
  const readFromBridge = useCallback(async () => {
    const read = typeof gitglass?.getEditor === "function"
      ? gitglass.getEditor.bind(gitglass)
      : null;
    if (!read) return { ok: true, ...snapshotFrom(undefined) };
    try {
      const value = await read();
      if (value?.ok === false) {
        return {
          ok: false,
          reason: typeof value?.reason === "string" && value.reason ? value.reason : READ_FAILED_MESSAGE,
          ...snapshotFrom(value),
        };
      }
      return { ok: true, ...snapshotFrom(value) };
    } catch {
      return { ok: false, reason: READ_FAILED_MESSAGE };
    }
  }, [gitglass]);

  useEffect(() => {
    let disposed = false;
    readFromBridge().then((result) => {
      if (disposed || savingRef.current) return;
      if (!result.ok) {
        // 读不到真实配置：按系统默认程序显示，但控件保持锁定。
        readyRef.current = false;
        setState((current) => ({
          ...current,
          ready: false,
          readFailed: true,
          error: result.reason,
        }));
        return;
      }
      const snapshot = { editor: result.editor, availability: result.availability };
      savedRef.current = snapshot;
      readyRef.current = true;
      setState({ ...snapshot, ready: true, readFailed: false, saving: false, choosing: false, error: "" });
    });
    return () => { disposed = true; };
  }, [readFromBridge]);

  /**
   * Read the real editor choice again after a failed first read. On success the
   * saved program comes back and saving is allowed again.
   */
  const reload = useCallback(async () => {
    if (savingRef.current || choosingRef.current) return { ok: false };
    const request = ++requestRef.current;
    const result = await readFromBridge();
    if (request !== requestRef.current) return { ok: false };
    if (!result.ok) {
      readyRef.current = false;
      setState((current) => ({ ...current, ready: false, readFailed: true, error: result.reason }));
      return { ok: false };
    }
    const snapshot = { editor: result.editor, availability: result.availability };
    savedRef.current = snapshot;
    readyRef.current = true;
    setState({ ...snapshot, ready: true, readFailed: false, saving: false, choosing: false, error: "" });
    return { ok: true };
  }, [readFromBridge]);

  const update = useCallback(async (next) => {
    if (!isEditor(next) || savingRef.current) return { ok: false };
    // 读不到真实编辑器设置时不能写：手里只有系统默认，写回去会覆盖用户的选择。
    if (!readyRef.current) return { ok: false };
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
        readyRef.current = true;
        setState({ ...snapshot, ready: true, readFailed: false, saving: false, choosing: false, error: "" });
        return { ok: true };
      }
      // 保存被拒可能是原配置暂时读不到：重新读一次，保持/恢复锁定状态。
      const resync = await readFromBridge();
      if (request !== requestRef.current) return { ok: false };
      if (!resync.ok) {
        readyRef.current = false;
        setState((current) => ({
          ...current,
          ready: false,
          readFailed: true,
          saving: false,
          choosing: false,
          error: resync.reason,
        }));
        return { ok: false };
      }
      readyRef.current = true;
      setState({
        ...previous,
        ready: true,
        readFailed: false,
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
  }, [gitglass, readFromBridge]);

  const chooseProgram = useCallback(async () => {
    if (choosingRef.current || savingRef.current) return { ok: false };
    // 读不到真实配置时先重读，拿到真实值后再允许选择程序。
    if (!readyRef.current) return { ok: false };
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
    readFailed: state.readFailed,
    saving: state.saving,
    choosing: state.choosing,
    error: state.error,
    supportsLine: editorSupportsLineJump(state.editor.kind),
    update,
    chooseProgram,
    changeKind,
    reset,
    reload,
  };
}
