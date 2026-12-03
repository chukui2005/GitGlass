import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  LANGUAGE_DEFAULTS,
  effectiveLanguageFor,
  isLanguage,
  languageOr,
} from "./language-model.js";
import { setActiveLanguage, translate } from "./i18n.js";

const INITIAL_STATE = {
  language: { ...LANGUAGE_DEFAULTS },
  effectiveLanguage: "zh-CN",
  systemLanguage: "zh-CN",
  ready: false,
  saving: false,
  error: "",
};

function snapshotFrom(value) {
  const language = languageOr(value?.language);
  const systemLanguage = value?.systemLanguage === "en-US" ? "en-US" : "zh-CN";
  return {
    language,
    systemLanguage,
    effectiveLanguage: value?.effectiveLanguage === "en-US" || value?.effectiveLanguage === "zh-CN"
      ? value.effectiveLanguage
      : effectiveLanguageFor(language, systemLanguage),
  };
}

/**
 * Owns the renderer-side interface language. The saved locale is previewed
 * immediately, then either settles on the main-process snapshot or rolls back
 * to the last saved locale when the write fails. Drafts, the selected diff,
 * repository state and raw Git output live in other state and are untouched.
 *
 * @param {any} gitglass preload bridge (tests inject a fake one)
 */
export function useLanguage(gitglass) {
  const [state, setState] = useState(INITIAL_STATE);
  const savedRef = useRef(snapshotFrom(INITIAL_STATE));
  const requestRef = useRef(0);
  const savingRef = useRef(false);

  useEffect(() => {
    let disposed = false;
    let receivedPush = false;
    // Older test probes may not expose the language bridge yet. Degrade to
    // Simplified Chinese instead of crashing the workbench.
    const subscribe = typeof gitglass?.onLanguageChanged === "function"
      ? gitglass.onLanguageChanged.bind(gitglass)
      : null;
    const unsubscribe = subscribe
      ? subscribe((value) => {
          if (!isLanguage(value?.language)) return;
          const snapshot = snapshotFrom(value);
          receivedPush = true;
          // While a local write is pending, its invoke response is authoritative.
          if (savingRef.current) return;
          savedRef.current = snapshot;
          setState({ ...snapshot, ready: true, saving: false, error: "" });
        })
      : () => {};
    const read = typeof gitglass?.getLanguage === "function"
      ? gitglass.getLanguage.bind(gitglass)
      : null;
    if (!read) {
      setState((current) => ({ ...current, ready: true }));
    } else {
      const readRequest = requestRef.current;
      Promise.resolve(read()).then((value) => {
        if (disposed || !value?.ok || receivedPush || savingRef.current || requestRef.current !== readRequest) return;
        const snapshot = snapshotFrom(value);
        savedRef.current = snapshot;
        setState({ ...snapshot, ready: true, saving: false, error: "" });
      }).catch(() => {
        if (!disposed && !savingRef.current && requestRef.current === readRequest) {
          setState((current) => ({
            ...current,
            ready: true,
            error: "无法读取语言设置，将使用简体中文。",
          }));
        }
      });
    }
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [gitglass]);

  // Set the module-level language before children render. This keeps pure
  // helpers (relative time, ledger labels, diff metadata) in step without
  // threading a translator through every call site.
  setActiveLanguage(state.effectiveLanguage);
  useEffect(() => {
    document.documentElement.lang = state.effectiveLanguage;
    document.documentElement.dir = "ltr";
  }, [state.effectiveLanguage]);

  const update = useCallback(async (next) => {
    if (!isLanguage(next) || savingRef.current) return { ok: false };
    if (typeof gitglass?.setLanguage !== "function") {
      setState((current) => ({
        ...current,
        error: "当前环境不支持保存语言设置。",
      }));
      return { ok: false };
    }
    const previous = savedRef.current;
    const request = ++requestRef.current;
    savingRef.current = true;
    setState((current) => ({
      ...current,
      language: { ...next },
      effectiveLanguage: effectiveLanguageFor(next, current.systemLanguage),
      saving: true,
      error: "",
    }));
    try {
      const result = await gitglass.setLanguage({ ...next });
      if (request !== requestRef.current) return { ok: false };
      if (result?.ok && isLanguage(result.language)) {
        const snapshot = snapshotFrom(result);
        savedRef.current = snapshot;
        setState({ ...snapshot, ready: true, saving: false, error: "" });
        return { ok: true };
      }
      setState({
        ...previous,
        ready: true,
        saving: false,
        error: result?.reason || "无法保存语言设置，请稍后重试。",
      });
      return { ok: false };
    } catch {
      if (request === requestRef.current) {
        setState({
          ...previous,
          ready: true,
          saving: false,
          error: "无法保存语言设置，请稍后重试。",
        });
      }
      return { ok: false };
    } finally {
      if (request === requestRef.current) savingRef.current = false;
    }
  }, [gitglass]);

  const reset = useCallback(() => update(LANGUAGE_DEFAULTS), [update]);
  const t = useMemo(
    () => (source, params) => translate(state.effectiveLanguage, source, params),
    [state.effectiveLanguage],
  );

  return {
    language: state.language,
    effectiveLanguage: state.effectiveLanguage,
    systemLanguage: state.systemLanguage,
    ready: state.ready,
    saving: state.saving,
    error: state.error,
    update,
    reset,
    t,
  };
}
