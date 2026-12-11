import { useCallback, useEffect, useRef, useState } from "react";
import {
  APPEARANCE_DEFAULTS,
  appearanceOr,
  effectiveThemeFor,
  isAppearance,
} from "./appearance-model.js";

const INITIAL_STATE = {
  appearance: { ...APPEARANCE_DEFAULTS },
  effectiveTheme: "light",
  systemTheme: "light",
  ready: false,
  // 文件存在但暂时读不到：界面按默认外观显示，但保存会被主进程拒绝，
  // 必须先重新读取真实值才能修改。
  readFailed: false,
  saving: false,
  error: "",
};

const READ_FAILED_MESSAGE = "无法读取外观设置，将使用默认外观。";

function snapshotFrom(value) {
  const appearance = appearanceOr(value?.appearance);
  const systemTheme = value?.systemTheme === "dark" ? "dark" : "light";
  return {
    appearance,
    systemTheme,
    effectiveTheme: value?.effectiveTheme === "dark" || value?.effectiveTheme === "light"
      ? value.effectiveTheme
      : effectiveThemeFor(appearance, systemTheme),
  };
}

/**
 * Owns renderer-side appearance state and writes complete appearance groups
 * through the narrow preload bridge. Changes preview immediately, then either
 * settle on the main process snapshot or roll back to the last saved one.
 *
 * @param {any} gitglass preload bridge (tests inject a fake one).
 */
export function useAppearance(gitglass) {
  const [state, setState] = useState(INITIAL_STATE);
  const savedRef = useRef(snapshotFrom(INITIAL_STATE));
  const requestRef = useRef(0);
  const savingRef = useRef(false);
  // 回调里要读到最新的就绪状态：`update` 只在 gitglass 变化时重建。
  const readyRef = useRef(false);

  useEffect(() => {
    let disposed = false;
    let receivedPush = false;
    // Older Electron test probes and test-only preloads may not expose the new
    // appearance methods yet. Degrade to the default light/blue appearance
    // instead of crashing the whole workbench.
    const subscribe = typeof gitglass?.onAppearanceChanged === "function"
      ? gitglass.onAppearanceChanged.bind(gitglass)
      : null;
    const unsubscribe = subscribe
      ? subscribe((value) => {
          if (!isAppearance(value?.appearance)) return;
          const snapshot = snapshotFrom(value);
          receivedPush = true;
          // While a local write is pending, its invoke response is authoritative.
          if (savingRef.current) return;
          // A push must never unlock a group the main process still refuses to
          // save: while the appearance group is stale, only `read()` may refresh
          // it (that is what confirms the group). Keep the lock and the retry
          // entry, and keep showing the current values.
          if (!readyRef.current) return;
          savedRef.current = snapshot;
          setState({ ...snapshot, ready: true, readFailed: false, saving: false, error: "" });
        })
      : () => {};
    const read = typeof gitglass?.getAppearance === "function"
      ? gitglass.getAppearance.bind(gitglass)
      : null;
    if (!read) {
      readyRef.current = true;
      setState((current) => ({ ...current, ready: true }));
    } else {
      Promise.resolve(read()).then((value) => {
        if (disposed || receivedPush || savingRef.current) return;
        if (!value?.ok) {
          // 读不到真实配置：按默认外观显示，但控件保持锁定，避免把默认值写回。
          readyRef.current = false;
          setState((current) => ({
            ...current,
            ready: false,
            readFailed: true,
            error: typeof value?.reason === "string" && value.reason ? value.reason : READ_FAILED_MESSAGE,
          }));
          return;
        }
        const snapshot = snapshotFrom(value);
        savedRef.current = snapshot;
        readyRef.current = true;
        setState({ ...snapshot, ready: true, readFailed: false, saving: false, error: "" });
      }).catch(() => {
        if (!disposed) {
          readyRef.current = false;
          setState((current) => ({
            ...current,
            ready: false,
            readFailed: true,
            error: READ_FAILED_MESSAGE,
          }));
        }
      });
    }
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [gitglass]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = state.effectiveTheme;
    root.dataset.accent = state.appearance.accent;
  }, [state.effectiveTheme, state.appearance.accent]);

  /**
   * Read the real appearance again after a failed first read. On success the
   * preview switches to the saved theme/accent and saving is allowed again.
   */
  const reload = useCallback(async () => {
    if (typeof gitglass?.getAppearance !== "function" || savingRef.current) return { ok: false };
    const request = ++requestRef.current;
    try {
      const value = await gitglass.getAppearance();
      if (request !== requestRef.current) return { ok: false };
      if (!value?.ok) {
        readyRef.current = false;
        setState((current) => ({
          ...current,
          ready: false,
          readFailed: true,
          error: typeof value?.reason === "string" && value.reason ? value.reason : READ_FAILED_MESSAGE,
        }));
        return { ok: false };
      }
      const snapshot = snapshotFrom(value);
      savedRef.current = snapshot;
      readyRef.current = true;
      setState({ ...snapshot, ready: true, readFailed: false, saving: false, error: "" });
      return { ok: true };
    } catch {
      if (request === requestRef.current) {
        readyRef.current = false;
        setState((current) => ({ ...current, ready: false, readFailed: true, error: READ_FAILED_MESSAGE }));
      }
      return { ok: false };
    }
  }, [gitglass]);

  const update = useCallback(async (next) => {
    if (!isAppearance(next) || savingRef.current) return { ok: false };
    // 读不到真实外观时不能写：手里只有默认值，写回去会覆盖用户已保存的主题。
    if (!readyRef.current) return { ok: false };
    if (typeof gitglass?.setAppearance !== "function") {
      setState((current) => ({
        ...current,
        error: "当前环境不支持保存外观设置。",
      }));
      return { ok: false };
    }
    const previous = savedRef.current;
    const request = ++requestRef.current;
    savingRef.current = true;
    setState((current) => ({
      ...current,
      appearance: { ...next },
      effectiveTheme: effectiveThemeFor(next, current.systemTheme),
      saving: true,
      error: "",
    }));
    try {
      const result = await gitglass.setAppearance({ ...next });
      if (request !== requestRef.current) return { ok: false };
      if (result?.ok && isAppearance(result.appearance)) {
        const snapshot = snapshotFrom(result);
        savedRef.current = snapshot;
        setState({ ...snapshot, ready: true, saving: false, error: "" });
        return { ok: true };
      }
      setState({
        ...previous,
        ready: true,
        saving: false,
        error: result?.reason || "无法保存外观设置，请稍后重试。",
      });
      return { ok: false };
    } catch {
      if (request === requestRef.current) {
        setState({
          ...previous,
          ready: true,
          saving: false,
          error: "无法保存外观设置，请稍后重试。",
        });
      }
      return { ok: false };
    } finally {
      if (request === requestRef.current) savingRef.current = false;
    }
  }, [gitglass]);

  const reset = useCallback(() => update(APPEARANCE_DEFAULTS), [update]);

  return {
    appearance: state.appearance,
    effectiveTheme: state.effectiveTheme,
    systemTheme: state.systemTheme,
    ready: state.ready,
    readFailed: state.readFailed,
    saving: state.saving,
    error: state.error,
    update,
    reset,
    reload,
  };
}
