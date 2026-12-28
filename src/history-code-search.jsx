import { useState } from "react";
import { ArrowSquareOut, GitCommit, MagnifyingGlass } from "@phosphor-icons/react";
import { useI18n } from "./i18n.js";
import { WorkspaceDialog } from "./workspace-tabs.jsx";
import "./history-code-search.css";

function CodeLine({ text, query }) {
  const offset = text.indexOf(query);
  if (offset < 0) return <code>{text}</code>;
  return <code>{text.slice(0, offset)}<mark>{query}</mark>{text.slice(offset + query.length)}</code>;
}

function Matches({ hits, query, onOpen }) {
  const { t } = useI18n();
  return (
    <div className="code-search-results" role="region" aria-label={t("代码搜索结果")} tabIndex={0}>
      {hits.map((hit, index) => {
        const previous = hits[index - 1];
        const first = hit.hash !== previous?.hash;
        const short = hit.hash.slice(0, 9);
        return (
          <div key={index}>
            {first && (
              <button type="button" className="code-search-commit" onClick={() => onOpen(hit.hash)}
                title={t("打开提交 {hash}", { hash: hit.hash })}>
                <GitCommit size={16} /><code>{short}</code><bdi>{hit.subject}</bdi>
                <ArrowSquareOut size={15} aria-label={t("打开提交 {hash}", { hash: short })} />
              </button>
            )}
            {(first || previous.path !== hit.path) && <bdi className="code-search-path">{hit.path}</bdi>}
            <div className="code-search-line" data-change={hit.change}>
              <span aria-label={t(hit.change === "+" ? "新增第 {line} 行" : "删除第 {line} 行", { line: hit.line })}>
                {hit.line} {hit.change}
              </span>
              <CodeLine text={hit.text} query={query} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

const unavailable = "无法读取代码变更，请检查本地提交历史后重试。";

export default function HistoryCodeSearch({ api, initialPath = "", onOpen, onClose }) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [path, setPath] = useState(initialPath);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  async function submit(event) {
    event.preventDefault();
    if (!query.trim() || busy) return;
    setBusy(true);
    setResult(null);
    try {
      setResult(await api.searchHistoryCode({ query, path }));
    } catch {
      setResult({ ok: false, reason: unavailable });
    } finally {
      setBusy(false);
    }
  }

  return (
    <WorkspaceDialog title={t("搜索代码变更")} className="history-code-search" onClose={onClose}>
      <form onSubmit={submit} autoComplete="off">
        <label>
          {t("代码片段")}
          <input data-initial-focus readOnly={busy} value={query} spellCheck={false}
            placeholder={t("输入一行代码中的文字")} maxLength={256}
            onChange={event => { setQuery(event.target.value); setResult(null); }} />
        </label>
        <label>
          {t("文件或目录（可选）")}
          <input readOnly={busy} value={path} spellCheck={false} maxLength={1024}
            placeholder="src/main.jsx" onChange={event => { setPath(event.target.value); setResult(null); }} />
        </label>
        <button type="submit" className="primary-button" disabled={busy || !query.trim()}>
          <MagnifyingGlass size={15} />{t("搜索增删行")}
        </button>
      </form>
      <div className="code-search-status" role="status">
        {busy ? t("正在搜索代码变更…") : result?.ok ? (
          <>
            <span>{t("已检查 {scanned} 个提交，找到 {count} 条匹配。", { scanned: result.scanned, count: result.hits.length })}</span>
            {result.truncated
              ? <strong>{t("结果不完整，已达到搜索上限或跳过过长的行。请缩小路径范围。")}</strong>
              : !result.hits.length && <span>{t("增删行中没有匹配的代码。")}</span>}
          </>
        ) : (
          <>
            <span>{t("在当前分支的增删行中查找原文，区分大小写。")}</span>
            <span>{t("最多检查最近 500 个非合并提交，显示前 200 条匹配。")}</span>
          </>
        )}
      </div>
      {result && !result.ok && <p role="alert">{t(result.reason || unavailable)}</p>}
      {!!result?.hits?.length && <Matches hits={result.hits} query={query} onOpen={onOpen} />}
    </WorkspaceDialog>
  );
}
