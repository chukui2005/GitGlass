import { createContext, createElement, useContext, useMemo } from "react";

// Chinese labels are the keys. Load translations only for an English view
// and keep translation synchronous once the language becomes active.
let MESSAGES = Object.create(null);
/** @type {Array<[RegExp, string]>} */
let PATTERNS = [];
let englishLoaded = false;

export async function loadLanguageCatalog(language) {
  if (language !== "en-US" || englishLoaded) return true;
  try {
    const english = await import("./english-messages.js");
    MESSAGES = english.MESSAGES;
    PATTERNS = english.PATTERNS;
    englishLoaded = true;
    return true;
  } catch {
    return false;
  }
}

/** @type {'zh-CN' | 'en-US'} */
let activeLanguage = "zh-CN";

/** @param {string} language */
export function setActiveLanguage(language) {
  activeLanguage = language === "en-US" ? "en-US" : "zh-CN";
}

/** @returns {'zh-CN' | 'en-US'} */
export function getActiveLanguage() {
  return activeLanguage;
}

/** @param {string} value */
export function hasChinese(value) {
  return /[\u3400-\u9fff]/.test(value);
}

/** @param {string} value @param {Record<string, unknown>} [params] */
export function interpolate(value, params = {}) {
  return value.replace(/\{(\w+)\}/g, (match, key) => (
    Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match
  ));
}

/**
 * Translate one UI string. Chinese is the source language and the dictionary
 * key. Unknown strings (including raw Git output, paths and drafts) are
 * returned verbatim, so data can never be mistaken for a label.
 *
 * @param {'zh-CN' | 'en-US'} language
 * @param {string} source
 * @param {Record<string, unknown>} [params]
 */
export function translate(language, source, params = {}) {
  const text = typeof source === "string" ? source : String(source ?? "");
  if (language !== "en-US" || !hasChinese(text)) return interpolate(text, params);
  const exact = MESSAGES[text];
  if (exact) return interpolate(exact, params);
  for (const [pattern, replacement] of PATTERNS) {
    if (pattern.test(text)) return text.replace(pattern, replacement);
  }
  // Strings carrying placeholders are looked up after interpolation too, so
  // `t("已打开仓库：{path}", ...)` works as well as a fully built string.
  const interpolated = interpolate(text, params);
  if (interpolated !== text) {
    const match = MESSAGES[interpolated];
    if (match) return match;
    for (const [pattern, replacement] of PATTERNS) {
      if (pattern.test(interpolated)) return interpolated.replace(pattern, replacement);
    }
  }
  return interpolated;
}

/**
 * Module-level translator used by pure helpers and by components that re-render
 * with App. `setActiveLanguage` is called by useLanguage before children render.
 *
 * @param {string} source
 * @param {Record<string, unknown>} [params]
 */
export function t(source, params) {
  return translate(activeLanguage, source, params);
}

/** @param {'zh-CN' | 'en-US'} language */
export function createTranslator(language) {
  return (source, params) => translate(language, source, params);
}

export const I18nContext = createContext({ language: "zh-CN", t });

/** Subscribe a component (including memoized ones) to language changes. */
export function useI18n() {
  return useContext(I18nContext);
}

/**
 * @param {{ language: 'zh-CN' | 'en-US', children: import('react').ReactNode }} props
 */
export function I18nProvider({ language, children }) {
  const value = useMemo(() => ({
    language,
    t: (source, params) => translate(language, source, params),
  }), [language]);
  return createElement(I18nContext.Provider, { value }, children);
}

export { MESSAGES };
