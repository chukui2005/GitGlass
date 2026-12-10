import { useCallback, useEffect, useRef, useState } from "react";
import {
  DIFF_READING_DEFAULTS,
  diffReadingOr,
  isDiffReading,
} from "./diff-reading-model.js";

const INITIAL_STATE = {
  diffReading: { ...DIFF_READING_DEFAULTS },
  ready: false,
  saving: false,
  error: "",
};

function snapshotFrom(value) {
  return { diffReading: diffReadingOr(value?.diffReading) };
}

/**
 * Owns renderer-side diff reading preferences (font size, line wrapping and tab
 * width). The three values only change how an existing diff is laid out: the
 * patch, the hunk locators and the per-line indexes are untouched, so staging by
 * hunk or line, copying text and jumping to an editor keep working unchanged.
 *
 * Changes preview immediately through the root CSS variables, then either settle
 * on the main-process snapshot or roll back to the last saved group.
 *
 * @param {any} gitglass preload bridge (tests inject a fake one).
 */
export function useDiffReading(gitglass) {
  const [state, setState] = useState(INITIAL_STATE);
  const savedRef = useRef(snapshotFrom(INITIAL_STATE));
  const requestRef = useRef(0);
  const savingRef = useRef(false);

  useEffect(() => {
    let disposed = false;
    // Older Electron test probes and test-only preloads may not expose the new
    // diff reading methods yet. Degrade to the shipped defaults instead of
    // crashing the whole workbench.
    const read = typeof gitglass?.getDiffReading === "function"
      ? gitglass.getDiffReading.bind(gitglass)
      : null;
    if (!read) {
      setState((current) => ({ ...current, ready: true }));
      return () => { disposed = true; };
    }
    const readRequest = requestRef.current;
    Promise.resolve(read()).then((value) => {
      if (disposed || !value?.ok || savingRef.current || requestRef.current !== readRequest) return;
      const snapshot = snapshotFrom(value);
      savedRef.current = snapshot;
      setState({ ...snapshot, ready: true, saving: false, error: "" });
    }).catch(() => {
      if (!disposed && !savingRef.current && requestRef.current === readRequest) {
        setState((current) => ({
          ...current,
          ready: true,
          error: "无法读取 Diff 阅读设置，将使用默认值。",
        }));
      }
    });
    return () => { disposed = true; };
  }, [gitglass]);

  // The diff surface reads these three root values in `src/styles.css`. Writing
  // them on the document root applies the change to every diff at once (the
  // workspace areas, the history file diff and the commit comparison) without
  // re-rendering a single row.
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--diff-font-size", `${state.diffReading.fontSize}px`);
    root.style.setProperty("--diff-tab-size", String(state.diffReading.tabSize));
    root.dataset.diffWrap = state.diffReading.wrap ? "true" : "false";
  }, [state.diffReading.fontSize, state.diffReading.tabSize, state.diffReading.wrap]);

  const update = useCallback(async (next) => {
    if (!isDiffReading(next) || savingRef.current) return { ok: false };
    if (typeof gitglass?.setDiffReading !== "function") {
      setState((current) => ({
        ...current,
        error: "当前环境不支持保存 Diff 阅读设置。",
      }));
      return { ok: false };
    }
    const previous = savedRef.current;
    const request = ++requestRef.current;
    savingRef.current = true;
    setState((current) => ({
      ...current,
      diffReading: { fontSize: next.fontSize, wrap: next.wrap, tabSize: next.tabSize },
      saving: true,
      error: "",
    }));
    try {
      const result = await gitglass.setDiffReading({ ...next });
      if (request !== requestRef.current) return { ok: false };
      if (result?.ok && isDiffReading(result.diffReading)) {
        const snapshot = snapshotFrom(result);
        savedRef.current = snapshot;
        setState({ ...snapshot, ready: true, saving: false, error: "" });
        return { ok: true };
      }
      setState({
        ...previous,
        ready: true,
        saving: false,
        error: result?.reason || "无法保存 Diff 阅读设置，请稍后重试。",
      });
      return { ok: false };
    } catch {
      if (request === requestRef.current) {
        setState({
          ...previous,
          ready: true,
          saving: false,
          error: "无法保存 Diff 阅读设置，请稍后重试。",
        });
      }
      return { ok: false };
    } finally {
      if (request === requestRef.current) savingRef.current = false;
    }
  }, [gitglass]);

  const reset = useCallback(() => update(DIFF_READING_DEFAULTS), [update]);

  return {
    diffReading: state.diffReading,
    ready: state.ready,
    saving: state.saving,
    error: state.error,
    update,
    reset,
  };
}
