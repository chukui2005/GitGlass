import { useCallback, useEffect, useRef, useState } from "react";
import {
  DIFF_READING_DEFAULTS,
  diffReadingOr,
  isDiffReading,
} from "./diff-reading-model.js";

const INITIAL_STATE = {
  diffReading: { ...DIFF_READING_DEFAULTS },
  ready: false,
  // 首次读取失败：Diff 用默认值显示，但不允许以默认值为基础写回未知的已保存配置。
  readFailed: false,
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
  // 回调里要读到最新的就绪状态：`update` 只在 gitglass 变化时重建，
  // 用 state 会一直读到首次渲染的 false。
  const readyRef = useRef(false);

  useEffect(() => {
    let disposed = false;
    // Older Electron test probes and test-only preloads may not expose the new
    // diff reading methods yet. Degrade to the shipped defaults instead of
    // crashing the whole workbench.
    const read = typeof gitglass?.getDiffReading === "function"
      ? gitglass.getDiffReading.bind(gitglass)
      : null;
    if (!read) {
      // 老探针 / 老 preload 没有这组通道：没有可覆盖的已保存值，直接按默认值放行。
      readyRef.current = true;
      setState((current) => ({ ...current, ready: true }));
      return () => { disposed = true; };
    }
    const readRequest = requestRef.current;
    Promise.resolve(read()).then((value) => {
      if (disposed || savingRef.current || requestRef.current !== readRequest) return;
      if (!value?.ok) {
        // 主进程明确返回失败：照默认值显示，但不把默认值当作已保存值。
        readyRef.current = false;
        setState((current) => ({
          ...current,
          ready: false,
          readFailed: true,
          error: "无法读取 Diff 阅读设置，将使用默认值。",
        }));
        return;
      }
      const snapshot = snapshotFrom(value);
      savedRef.current = snapshot;
      readyRef.current = true;
      setState({ ...snapshot, ready: true, readFailed: false, saving: false, error: "" });
    }).catch(() => {
      if (!disposed && !savingRef.current && requestRef.current === readRequest) {
        readyRef.current = false;
        setState((current) => ({
          ...current,
          ready: false,
          readFailed: true,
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
    // 首次读取还没成功时不能写：渲染层手里只有默认值，写回去会把用户已保存的
    // 换行与 Tab 宽度一起覆盖掉。读取失败同样保持锁定，直到用户重新打开设置。
    if (!readyRef.current) return { ok: false };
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
    readFailed: state.readFailed,
    saving: state.saving,
    error: state.error,
    update,
    reset,
  };
}
