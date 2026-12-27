import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  LANGUAGE_DEFAULTS,
  effectiveLanguageFor,
  isLanguage,
  languageOr,
} from "./language-model.js";
import { loadLanguageCatalog, setActiveLanguage, translate } from "./i18n.js";

const INITIAL_STATE = {
  language: { ...LANGUAGE_DEFAULTS },
  effectiveLanguage: "zh-CN",
  systemLanguage: "zh-CN",
  ready: false,
  // 文件存在但暂时读不到：界面按默认语言显示，但保存会被主进程拒绝，
  // 必须先重新读取真实值才能修改。
  readFailed: false,
  saving: false,
  error: "",
};

const READ_FAILED_MESSAGE = "无法读取语言设置，将使用简体中文。";
const CATALOG_ERROR = "英文资源加载失败，请重试。 Couldn’t load English. Please try again.";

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
 * A temporarily unreadable preferences file keeps `ready` false: the default
 * locale is only a stand-in, so the settings surface must not write it back.
 *
 * @param {any} gitglass preload bridge (tests inject a fake one)
 */
export function useLanguage(gitglass) {
  const [state, setState] = useState(INITIAL_STATE);
  const savedRef = useRef(snapshotFrom(INITIAL_STATE));
  const requestRef = useRef(0);
  const savingRef = useRef(false);
  // 回调里要读到最新的就绪状态：`update` 只在 gitglass 变化时重建。
  const readyRef = useRef(false);

  /**
   * One read from the main process, without touching state, so the mount
   * effect, the retry button and the settings dialog all agree on the outcome.
   */
  const readFromBridge = useCallback(async () => {
    const read = typeof gitglass?.getLanguage === "function"
      ? gitglass.getLanguage.bind(gitglass)
      : null;
    // Older test probes may not expose the language bridge yet. Degrade to
    // Simplified Chinese instead of crashing the workbench.
    if (!read) return { ok: true, ...snapshotFrom(undefined) };
    try {
      const value = await read();
      if (value?.ok && isLanguage(value?.language)) {
        const snapshot = snapshotFrom(value);
        if (!await loadLanguageCatalog(snapshot.effectiveLanguage)) return { ok: false, reason: CATALOG_ERROR };
        return { ok: true, ...snapshot };
      }
      return {
        ok: false,
        reason: typeof value?.reason === "string" && value.reason ? value.reason : READ_FAILED_MESSAGE,
        ...snapshotFrom(value),
      };
    } catch {
      return { ok: false, reason: READ_FAILED_MESSAGE };
    }
  }, [gitglass]);

  useEffect(() => {
    let disposed = false;
    let receivedPush = false;
    const subscribe = typeof gitglass?.onLanguageChanged === "function"
      ? gitglass.onLanguageChanged.bind(gitglass)
      : null;
    const unsubscribe = subscribe
      ? subscribe(async (value) => {
          if (!isLanguage(value?.language)) return;
          const snapshot = snapshotFrom(value);
          receivedPush = true;
          // While a local write is pending, its invoke response is authoritative.
          if (savingRef.current) return;
          const request = ++requestRef.current;
          const loaded = await loadLanguageCatalog(snapshot.effectiveLanguage);
          if (disposed || request !== requestRef.current) return;
          if (!loaded) {
            readyRef.current = false;
            setState(current => ({ ...current, ready: false, readFailed: true, error: CATALOG_ERROR }));
            return;
          }
          savedRef.current = snapshot;
          readyRef.current = true;
          setState({ ...snapshot, ready: true, readFailed: false, saving: false, error: "" });
        })
      : () => {};
    const readRequest = requestRef.current;
    readFromBridge().then((result) => {
      if (disposed || receivedPush || savingRef.current || requestRef.current !== readRequest) return;
      if (!result.ok) {
        // 读不到真实配置：按默认语言显示，但控件保持锁定，避免把默认值写回。
        readyRef.current = false;
        setState((current) => ({
          ...current,
          ready: false,
          readFailed: true,
          error: result.reason,
        }));
        return;
      }
      const snapshot = {
        language: result.language,
        effectiveLanguage: result.effectiveLanguage,
        systemLanguage: result.systemLanguage,
      };
      savedRef.current = snapshot;
      readyRef.current = true;
      setState({ ...snapshot, ready: true, readFailed: false, saving: false, error: "" });
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [gitglass, readFromBridge]);

  // Set the module-level language before children render. This keeps pure
  // helpers (relative time, ledger labels, diff metadata) in step without
  // threading a translator through every call site.
  setActiveLanguage(state.effectiveLanguage);
  useEffect(() => {
    document.documentElement.lang = state.effectiveLanguage;
    document.documentElement.dir = "ltr";
  }, [state.effectiveLanguage]);

  /**
   * Read the real language again after a failed first read. On success the
   * interface switches to the saved locale and saving is allowed again.
   */
  const reload = useCallback(async () => {
    if (savingRef.current) return { ok: false };
    const request = ++requestRef.current;
    const result = await readFromBridge();
    if (request !== requestRef.current) return { ok: false };
    if (!result.ok) {
      readyRef.current = false;
      setState((current) => ({ ...current, ready: false, readFailed: true, error: result.reason }));
      return { ok: false };
    }
    const snapshot = {
      language: result.language,
      effectiveLanguage: result.effectiveLanguage,
      systemLanguage: result.systemLanguage,
    };
    savedRef.current = snapshot;
    readyRef.current = true;
    setState({ ...snapshot, ready: true, readFailed: false, saving: false, error: "" });
    return { ok: true };
  }, [readFromBridge]);

  const update = useCallback(async (next) => {
    if (!isLanguage(next) || savingRef.current) return { ok: false };
    // 读不到真实语言时不能写：手里只有默认值，写回去会覆盖用户已保存的选择。
    if (!readyRef.current) return { ok: false };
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
    setState(current => ({ ...current, saving: true, error: "" }));
    try {
      const effective = effectiveLanguageFor(next, previous.systemLanguage);
      const loaded = await loadLanguageCatalog(effective);
      if (request !== requestRef.current) return { ok: false };
      if (!loaded) {
        setState(current => ({ ...current, saving: false, error: CATALOG_ERROR }));
        return { ok: false };
      }
      setState(current => ({ ...current, language: { ...next }, effectiveLanguage: effective }));
      const result = await gitglass.setLanguage({ ...next });
      if (request !== requestRef.current) return { ok: false };
      if (result?.ok && isLanguage(result.language)) {
        const snapshot = snapshotFrom(result);
        // The system language can change during a write of "follow system".
        const ready = await loadLanguageCatalog(snapshot.effectiveLanguage);
        if (request !== requestRef.current) return { ok: false };
        if (!ready) {
          readyRef.current = false;
          setState({ ...previous, ready: false, readFailed: true, saving: false, error: CATALOG_ERROR });
          return { ok: false };
        }
        savedRef.current = snapshot;
        readyRef.current = true;
        setState({ ...snapshot, ready: true, readFailed: false, saving: false, error: "" });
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
  }, [gitglass, readFromBridge]);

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
    readFailed: state.readFailed,
    saving: state.saving,
    error: state.error,
    update,
    reset,
    reload,
    t,
  };
}
