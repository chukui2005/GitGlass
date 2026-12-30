// 工作台的展示组件：只接收 props，不做 IPC 调用，所以从 main.jsx 抽出来单独成文件。
// 结构与类名由真渲染测试（tests/ui/*.test.mjs）、Electron 探针（tests/support/*.cjs）和
// 样式契约（tests/ui/style-contracts.test.cjs）按 DOM 断言——改结构时同步更新这三处。
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowClockwise,
  CaretDown,
  CaretLeft,
  CaretRight,
  CheckCircle,
  CircleNotch,
  Copy,
  FolderOpen,
  GitCommit,
  MagnifyingGlass,
  Minus,
  Plus,
  TerminalWindow,
  Trash,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { fullLocalTime, isHeadCommit, relativeTime } from "./history-search.js";
import { CommitGraph } from "./history-graph.jsx";
import { presentDiff } from "./diff-presentation.js";
import { matchingCommands, matchingChanges, indexChanges, FILE_MATCH_PAGE } from "./command-palette-model.js";
import { basename, fileLabel, labelFiles, stageSelectionKey } from "./file-labels.js";
import { riskLabel } from "./plan-risk.js";
import { redactedLedgerSummary, formatLedgerOutput, glanceSummary, intentLabel, localFileWrite, recordDurationLabel, recordStatus, recordTypeLabel, recoveryCommand, recoveryGuide } from "./workbench-ledger.js";
import { shortcutLabel } from "./shortcut-policy.js";
import { getActiveLanguage, t, useI18n } from "./i18n.js";
import { stageLimits } from "../electron/file-args.mjs";

export const isDarwin = /Macintosh/.test(navigator.userAgent);
export const iconFor = { added: "+", modified: "M", deleted: "−", renamed: "R" };
export const titleFor = {
  added: "新增",
  modified: "修改",
  deleted: "删除",
  renamed: "重命名",
};
export const time = (value) =>
  value
    ? new Intl.DateTimeFormat(getActiveLanguage(), {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }).format(new Date(value))
    : "—";
// 路径展示与批量暂存寻址都收敛在 file-labels.js：主标签只放 basename，键一律是 area + path。
export { basename, stageSelectionKey };


export function PanelSplitter({ side, value, limits, onPointerDown, onDoubleClick, onKeyDown }) {
  const label = side === "left" ? t("调整工作区边栏宽度") : t("调整文件详情面板宽度");
  return (
    <div
      className={`panel-splitter panel-splitter-${side}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={limits.min}
      aria-valuemax={limits.max}
      aria-valuenow={value}
      tabIndex="0"
      onPointerDown={(event) => onPointerDown(side, event)}
      onDoubleClick={() => onDoubleClick(side)}
      onKeyDown={(event) => onKeyDown(side, event)}
    />
  );
}

export function DiffLine({ row, action, lineToggle = null, active = false, activeRef = null, rowIndex = null, onOpenLine = null }) {
  // 文件头只有一行面包屑（路径，或重命名时的「旧 → 新」），不再有行号槽与标签列。
  if (row.type === "file") {
    return (
      <div className="diff-line file">
        <code>{row.content}</code>
      </div>
    );
  }
  // 新文件行号是唯一可安全映射到磁盘的行号；删除行没有新行号，不提供行跳转。
  // 鼠标入口是「双击新文件行号」而不是单击代码行：单击要留给选取文本与阅读，
  // 行本身也不是可聚焦控件，所以大 Diff 不会多出成千上万个 Tab 停点。
  const openable = Boolean(onOpenLine && row.newLine);
  return (
    <div
      className={`diff-line ${row.type}${active ? " active" : ""}${openable ? " openable" : ""}${lineToggle?.pressed ? " selected-line" : ""}`}
      ref={active ? activeRef : null}
      data-diff-row={rowIndex === null ? undefined : rowIndex}
      aria-current={active ? "true" : undefined}
    >
      <span className="diff-line-number" aria-label={row.oldLine ? t("原文件第 {line} 行", { line: row.oldLine }) : undefined}>{row.oldLine || ""}</span>
      <span
        className={`diff-line-number${openable ? " open-target" : ""}`}
        aria-label={row.newLine ? t("新文件第 {line} 行", { line: row.newLine }) : undefined}
        title={openable ? t("双击在编辑器中打开第 {line} 行", { line: row.newLine }) : undefined}
        onDoubleClick={openable ? () => onOpenLine(row.newLine) : undefined}
      >
        {row.newLine || ""}
      </span>
      {lineToggle ? (
        // 按行选择把「+ / −」标记本身变成开关：仍然是四列网格的第三列，
        // 不新增 Tab 停点以外的结构，也不把整行变成按钮影响选取文本。
        <button
          type="button"
          className="diff-marker diff-marker-toggle"
          aria-pressed={lineToggle.pressed}
          aria-label={lineToggle.label}
          title={lineToggle.title}
          disabled={lineToggle.disabled}
          onClick={lineToggle.onToggle}
        >
          {row.marker}
        </button>
      ) : (
        <span className="diff-marker" aria-hidden="true">{row.marker || ""}</span>
      )}
      {action}
      {row.label && <span className="diff-label">{row.label}</span>}
      <code>{row.content}</code>
    </div>
  );
}

// 块头行的操作入口。块清单只带「序号 + 行号范围 + 内容摘要」，所以按钮按块的
// 出现顺序（稳定的块位置）关联，可访问名称用范围文本，既唯一又不含块头里的函数上下文。
function hunkActionFor(hunkActions, hunkIndex) {
  if (!hunkActions) return null;
  const locator = hunkActions.hunks[hunkIndex];
  if (!locator) return null;
  const label = t(hunkActions.direction === "unstage" ? "取消暂存此块" : "暂存此块");
  const range = locator.range || t("第 {count} 块", { count: hunkIndex + 1 });
  return (
    <button
      type="button"
      className="diff-hunk-action"
      aria-label={t(hunkActions.direction === "unstage" ? "取消暂存此块：{range}" : "暂存此块：{range}", { range })}
      title={hunkActions.enabled ? t(hunkActions.direction === "unstage" ? "取消暂存此块（{range}）" : "暂存此块（{range}）", { range }) : t(hunkActions.reason) || ""}
      disabled={!hunkActions.enabled}
      onClick={() => hunkActions.onApply(hunkActions.direction, locator)}
    >
      {label}
    </button>
  );
}

// 块头的按行选择入口与工具条。和「暂存此块」放在同一个网格单元里，块头行仍然
// 只有四个网格子项，不改变现有 Diff 行结构。选择状态用 aria-pressed 表达；
// 工具条里的行数与暂存入口使用可访问名称，键盘 Tab 可以逐个到达。
function hunkLineActionFor(lineActions, hunkIndex, range) {
  if (!lineActions) return null;
  const locator = lineActions.hunks[hunkIndex];
  if (!locator) return null;
  const selection = lineActions.selection?.hunkIndex === hunkIndex ? lineActions.selection : null;
  if (!selection) {
    return (
      <button
        type="button"
        className="diff-hunk-action"
        aria-label={t("按行选择此块：{range}", { range })}
        title={lineActions.enabled ? t("按行选择此块（{range}）", { range }) : ""}
        disabled={!lineActions.enabled}
        onClick={() => lineActions.onBegin(hunkIndex)}
      >
        {t("按行选择")}
      </button>
    );
  }
  const unstage = lineActions.direction === "unstage";
  const count = selection.lines?.size || 0;
  // 中文与英文都要在 1 行时读得通顺：单数使用单独的文案，不做字符串拼接。
  const countLabel = count === 1 ? t("已选 1 行") : t("已选 {count} 行", { count });
  const applyLabel = count === 1
    ? t(unstage ? "取消暂存所选 1 行" : "暂存所选 1 行")
    : t(unstage ? "取消暂存所选 {count} 行" : "暂存所选 {count} 行", { count });
  const applyTitle = count === 1
    ? t(unstage ? "取消暂存所选的 1 行" : "暂存所选的 1 行")
    : t(unstage ? "取消暂存所选的 {count} 行" : "暂存所选的 {count} 行", { count });
  return (
    <span
      className="diff-line-selection"
      role="group"
      aria-label={t("按行选择此块：{range}", { range })}
      title={t(unstage ? "按行选择新增或删除行，再取消暂存所选内容" : "按行选择新增或删除行，再暂存所选内容")}
    >
      <span className="diff-line-selection-count" role="status" aria-live="polite">
        {countLabel}
      </span>
      <button
        type="button"
        className="diff-hunk-action"
        aria-label={applyLabel}
        title={applyTitle}
        disabled={!count || !lineActions.enabled}
        onClick={() => lineActions.onApply()}
      >
        {t(unstage ? "取消暂存所选行" : "暂存所选行")}
      </button>
      <button
        type="button"
        className="diff-hunk-action"
        aria-label={t("取消按行选择")}
        title={t("取消按行选择")}
        onClick={() => lineActions.onCancel()}
      >
        {t("取消选择")}
      </button>
    </span>
  );
}

// 长补丁分段延迟布局。保留所有文本节点，允许连续选择、查找与键盘跳转。
// 仅组合固定行高的代码行，块头、元数据以及超长行始终参与宽度计算。
function groupDiffRows(rows) {
  const blocks = [];
  let hunkIndex = -1;
  rows.forEach((row, index) => {
    // Git 块序号与显示分组无关。超长行和 64 行分界都不能重置按行暂存的定位。
    if (row.type === "hunk") hunkIndex += 1;
    const grouped = rows.length >= 500 && row.hunkLine != null && row.content.length <= 160;
    const previous = blocks.at(-1);
    if (grouped && previous?.grouped && previous.rows.length < 64) {
      previous.rows.push(row);
    } else {
      blocks.push({ start: index, hunkIndex, grouped, rows: [row] });
    }
  });
  return blocks;
}

// 以显示分组为单位复用行节点。光标移动只更新它离开和进入的分组。
const DiffBlock = memo(function DiffBlock({ block, activeRow, activeRef, onOpenLine, hunkActions, lineActions }) {
  const { start, hunkIndex, grouped, rows } = block;
  function renderRow(row, offset) {
    const index = start + offset;
    let action = null;
    if (row.type === "hunk") {
      const range = lineActions?.hunks?.[hunkIndex]?.range || t("第 {count} 块", { count: hunkIndex + 1 });
      const hunkButton = hunkActionFor(hunkActions, hunkIndex);
      const lineButton = hunkLineActionFor(lineActions, hunkIndex, range);
      action = hunkButton || lineButton ? (
        <div className="diff-hunk-actions">
          {hunkButton}
          {lineButton}
        </div>
      ) : null;
    }
    let lineToggle = null;
    if (lineActions?.selection?.hunkIndex === hunkIndex &&
        (row.type === "plus" || row.type === "minus") && Number.isSafeInteger(row.hunkLine)) {
      const pressed = lineActions.selection.lines.has(row.hunkLine);
      const added = row.type === "plus";
      const line = added ? row.newLine : row.oldLine;
      const label = pressed
        ? t(added ? "取消选择新增行：新文件第 {line} 行" : "取消选择删除行：原文件第 {line} 行", { line })
        : t(added ? "选择新增行：新文件第 {line} 行" : "选择删除行：原文件第 {line} 行", { line });
      lineToggle = {
        pressed,
        label,
        title: label,
        disabled: !lineActions.enabled,
        onToggle: () => lineActions.onToggle(hunkIndex, row.hunkLine),
      };
    }
    return (
      <DiffLine
        key={index}
        row={row}
        action={action}
        lineToggle={lineToggle}
        active={activeRow === index}
        activeRef={activeRef}
        rowIndex={index}
        onOpenLine={onOpenLine ? (line) => onOpenLine(index, line) : null}
      />
    );
  }
  if (!grouped) return renderRow(rows[0], 0);
  return (
    <div className="diff-block" style={{ "--block-lines": rows.length }}>
      {rows.map(renderRow)}
    </div>
  );
});

export function DiffContent({ diff, titlePath, hunkActions = null, lineActions = null, onOpenLine = null }) {
  // 块头与元信息行的文案由 presentDiff 按当前界面语言生成，所以语言切换必须重算
  // 这些行；否则英文界面会留着上一轮的中文块头（行号与代码文本不受影响）。
  const { t: translate } = useI18n();
  // 工作区单文件视图：标题里已经有路径，patch 的同一行文件头不再重复（重命名与多文件仍保留）。
  const rows = useMemo(
    () => presentDiff(diff, titlePath ? { dropFileHeaderFor: titlePath, translate } : { translate }),
    [diff, titlePath, translate],
  );
  const blocks = useMemo(() => groupDiffRows(rows), [rows]);
  // 键盘光标：整块 Diff 只有一个 Tab 停点，方向键在「有新文件行号」的行之间移动，
  // Enter 打开当前行。避免给每一行都放一个不可见的按钮，把大 Diff 变成几千个停点。
  const [activeRow, setActiveRow] = useState(-1);
  const activeRef = useRef(null);
  // 主组件每次渲染都会重建编辑器回调。复用行时，双击仍必须使用最新一次提交的回调。
  const openLineRef = useRef(onOpenLine);
  useLayoutEffect(() => { openLineRef.current = onOpenLine; }, [onOpenLine]);
  const openLine = useCallback((index, line) => {
    setActiveRow(index);
    openLineRef.current?.(line);
  }, []);
  const openableRows = useMemo(
    () => rows.reduce((indexes, row, index) => {
      if (row.newLine) indexes.push(index);
      return indexes;
    }, []),
    [rows],
  );
  const keyboard = Boolean(onOpenLine) && openableRows.length > 0;
  // 按行选择时即使没有编辑器行跳转，也要接住 Esc：取消选择不能只靠鼠标。
  const lineSelectionActive = Boolean(lineActions?.selection);
  const keyboardEnabled = keyboard || lineSelectionActive;
  // 切换文件 / Diff 后旧的选中行不再属于当前文档。这里只绑定「补丁 + 文件」：
  // 语言切换会重算块头文案（rows 是新数组），但行数、行号与下标都没变，
  // 清掉高亮会让键盘用户丢失位置，Enter 也跳不回原行。
  useEffect(() => {
    setActiveRow(-1);
  }, [diff, titlePath]);
  useEffect(() => {
    activeRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [activeRow]);
  const activeLine = activeRow >= 0 ? rows[activeRow]?.newLine ?? null : null;

  function moveActive(step, { absolute = false } = {}) {
    if (!openableRows.length) return;
    const position = openableRows.indexOf(activeRow);
    let next;
    if (absolute) {
      // Home（step < 0）到第一行，End（step > 0）到最后一行。
      next = step < 0 ? 0 : openableRows.length - 1;
    } else if (position === -1) {
      next = step > 0 ? 0 : openableRows.length - 1;
    } else {
      next = Math.min(openableRows.length - 1, Math.max(0, position + step));
    }
    setActiveRow(openableRows[next]);
  }

  function handleKeyDown(event) {
    // Esc 取消按行选择：入口可能在一个子按钮里触发，冒泡到容器时也要生效。
    if (lineSelectionActive && event.key === "Escape") {
      event.preventDefault();
      lineActions.onCancel();
      return;
    }
    if (!keyboard) return;
    // 容器是唯一的导航焦点；子按钮（例如块头「暂存此块」、行标记开关）的
    // Enter/空格必须由按钮自己处理，冒泡到这里时不能抢走，也不能打开编辑器。
    if (event.target !== event.currentTarget) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "PageDown" || event.key === "PageUp") {
      event.preventDefault();
      moveActive(event.key === "PageDown" ? 10 : -10);
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      moveActive(event.key === "Home" ? -1 : 1, { absolute: true });
    } else if (event.key === "Enter" && activeLine) {
      event.preventDefault();
      onOpenLine(activeLine);
    } else if (event.key === "Escape" && activeRow >= 0) {
      event.preventDefault();
      setActiveRow(-1);
    }
  }

  return (
    <div
      className={`diff-content${keyboard ? " keyboard-open" : ""}`}
      tabIndex={keyboard ? 0 : undefined}
      role={keyboard ? "group" : undefined}
      aria-label={keyboard ? t("文件差异；用上下方向键选择行，按 Enter 在编辑器中打开") : undefined}
      onKeyDown={keyboardEnabled ? handleKeyDown : undefined}
    >
      <div className="diff-rows">
        {blocks.map((block) => {
          const header = block.rows[0].type === "hunk";
          const selecting = lineActions?.selection?.hunkIndex === block.hunkIndex;
          return (
            <DiffBlock
              key={block.start}
              block={block}
              activeRow={activeRow >= block.start && activeRow < block.start + block.rows.length ? activeRow : -1}
              activeRef={activeRef}
              onOpenLine={onOpenLine ? openLine : null}
              hunkActions={header ? hunkActions : null}
              lineActions={header || selecting ? lineActions : null}
            />
          );
        })}
      </div>
      {keyboard && (
        <p className="visually-hidden" role="status" aria-live="polite">
          {activeLine
            ? t("已选择新文件第 {line} 行，按 Enter 在编辑器中打开。", { line: activeLine })
            : t("用上下方向键选择行，按 Enter 在编辑器中打开。")}
        </p>
      )}
    </div>
  );
}
// 输出面板只在展开的记录里出现，但 stdout/stderr 单条最大 64 KiB：格式化结果按 body 记忆，
// 这样父级重渲染或点「复制」都不会把整段文本重新扫一遍。
export const Output = memo(function Output({ title, body, danger, warning }) {
  useI18n();
  const [copied, setCopied] = useState(false);
  // 展示层格式化：控制字符转成可读文本，复制的内容与看到的内容一致。
  const text = useMemo(() => formatLedgerOutput(body), [body]);
  async function copy() {
    await navigator.clipboard?.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }
  return (
    <div className="output">
      <div
        className={`output-heading ${danger ? "danger" : ""} ${warning ? "warning" : ""}`}
      >
        <span>{title}</span>
        <button type="button" onClick={copy} aria-label={t("复制 {title}", { title })}>
          {copied ? t("已复制") : t("复制")}
        </button>
      </div>
      <pre>{text}</pre>
    </div>
  );
});
export function FileRow({
  file,
  label,
  selected,
  onSelect,
  onStage,
  checkable,
  checked,
  onToggleCheck,
  busy,
}) {
  const stageLabel =
    file.area === "staged" ? t("取消暂存 {path}", { path: file.path }) : t("暂存 {path}", { path: file.path });
  const shown = label || { name: basename(file.path), dir: "", title: file.path };
  return (
    <div className={`file-row ${selected ? "selected" : ""}`}>
      {checkable && (
        <input
          type="checkbox"
          className="stage-check"
          checked={checked}
          onChange={() => onToggleCheck(file)}
          aria-label={t("选择暂存 {path}", { path: file.path })}
          title={t("选择暂存 {path}", { path: file.path })}
          disabled={busy}
        />
      )}
      <button
        type="button"
        className="file-select"
        aria-current={selected || undefined}
        aria-label={t("选择文件 {path}", { path: file.path })}
        title={file.path}
        onClick={() => onSelect(file)}
      >
        <span className="file-name">{shown.name}</span>
        {shown.dir && (
          <span className="file-dir" title={shown.dir}>
            {shown.dir}
          </span>
        )}
        <span className={`status ${file.status}`} aria-hidden="true">
          {iconFor[file.status]}
        </span>
      </button>
      <button
        type="button"
        className="row-action"
        aria-label={stageLabel}
        title={stageLabel}
        disabled={busy}
        onClick={() => onStage(file)}
      >
        {file.area === "staged" ? <Minus size={14} /> : <Plus size={14} />}
      </button>
    </div>
  );
}
const FILE_PAGE_SIZE = 100;

export function FileSection({
  title,
  files,
  selected,
  onSelect,
  onStage,
  toolbar,
  checkable,
  isChecked,
  onToggleCheck,
  busy,
  emptyText,
  reveal = false,
  onRevealed,
}) {
  // 同名文件按需补父目录尾段；分组内比较，跨分组（未暂存 / 已暂存）各自独立。
  const paged = files.length > FILE_PAGE_SIZE;
  const [filter, setFilter] = useState("");
  const [browsing, setBrowsing] = useState(null);
  const search = useRef(null);
  const section = useRef(null);
  const rows = useMemo(() => {
    const labels = labelFiles(files);
    return files.map((file, index) => ({ file, label: labels[index], index }));
  }, [files]);
  const query = paged ? filter.replace(/\\/g, "/").toLowerCase() : "";
  const matches = useMemo(() => !query ? rows : rows.filter(({ file }) =>
    file.path.toLowerCase().includes(query)), [query, rows]);
  const selectedPath = files[0]?.area === selected?.area ? selected?.path : null;
  const selectedIndex = useMemo(() => paged && selectedPath
    ? matches.findIndex(({ file }) => file.path === selectedPath) : -1, [matches, paged, selectedPath]);
  const last = Math.max(0, Math.ceil(matches.length / FILE_PAGE_SIZE) - 1);
  // Follow the reviewed file on tab restore and refresh. Explicit browsing
  // takes precedence until another file is opened or the search is cleared.
  const manual = !reveal && browsing && browsing.anchor === selectedPath;
  const page = manual ? Math.min(browsing.page, last) : Math.floor(Math.max(0, selectedIndex) / FILE_PAGE_SIZE);
  const start = page * FILE_PAGE_SIZE;
  const visible = paged ? matches.slice(start, start + FILE_PAGE_SIZE) : rows;
  useEffect(() => {
    if (!paged && filter) setFilter("");
    if (browsing && (!paged || !manual)) setBrowsing(null);
    else if (manual && browsing.page > last) setBrowsing({ anchor: selectedPath, page: last });
  }, [browsing, filter, last, manual, paged, selectedPath]);
  useEffect(() => {
    if (selectedIndex >= 0 && !manual) {
      const row = section.current?.querySelector(".file-row.selected");
      if (!row?.contains(document.activeElement)) row?.scrollIntoView?.({ block: "nearest" });
    }
  }, [selectedIndex, selectedPath, manual]);

  useLayoutEffect(() => {
    if (!reveal) return;
    if (query && selectedIndex === -1) {
      setFilter("");
      return;
    }
    const row = section.current?.querySelector(".file-row.selected .file-select");
    row?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: "nearest" });
    onRevealed();
  }, [reveal, query, selectedIndex, onRevealed]);

  function changeFilter(value) {
    setFilter(value);
    setBrowsing(value ? { anchor: selectedPath, page: 0 } : null);
    section.current?.scrollIntoView?.({ block: "start" });
  }
  function turnPage(offset) {
    if (page + offset < 0 || page + offset > last) return;
    setBrowsing({ anchor: selectedPath, page: page + offset });
    section.current?.scrollIntoView?.({ block: "start" });
  }
  return (
    <section className="file-section" ref={section}>
      <div className="section-label">
        <span>{title}</span>
        <b>{files.length}</b>
      </div>
      {paged && (
        <div className="file-paging" onKeyDown={event => {
          if (event.isComposing || (event.key !== "PageDown" && event.key !== "PageUp")) return;
          event.preventDefault();
          turnPage(event.key === "PageDown" ? 1 : -1);
        }}>
          <div className="file-query">
            <MagnifyingGlass size={14} />
            <input ref={search} type="search" autoComplete="off" spellCheck={false} value={filter}
              aria-label={t("按路径筛选{section}", { section: title })} placeholder={t("按路径筛选")}
              onChange={event => changeFilter(event.target.value)} />
            {filter && <button className="icon-button" type="button" aria-label={t("清除路径筛选")}
              onClick={() => { changeFilter(""); search.current?.focus(); }}><X size={13} /></button>}
          </div>
          <div className="file-pages">
            <button className="icon-button" type="button" aria-label={t("{section}上一页", { section: title })}
              aria-disabled={!page} onClick={() => turnPage(-1)}><CaretLeft size={14} /></button>
            <span role="status">{matches.length ? start + 1 : 0}–{start + visible.length} / {matches.length}</span>
            <button className="icon-button" type="button" aria-label={t("{section}下一页", { section: title })}
              aria-disabled={page === last} onClick={() => turnPage(1)}><CaretRight size={14} /></button>
          </div>
        </div>
      )}
      {toolbar && toolbar(visible.map(row => row.file), paged)}
      {visible.length ? visible.map(({ file, label, index }) => (
        <FileRow
          key={`${file.area}-${file.path}-${index}`}
          file={file}
          label={label}
          selected={
            selected?.area === file.area && selected?.path === file.path
          }
          onSelect={file => { setBrowsing(null); onSelect(file); }}
          onStage={onStage}
          checkable={checkable}
          checked={checkable && isChecked(file)}
          onToggleCheck={onToggleCheck}
          busy={busy}
        />
      )) : <p className="section-empty">{query ? t("没有匹配的文件。") : emptyText || t("此区域没有文件。")}</p>}
    </section>
  );
}

// 未暂存区的批量选择工具栏：压到两行以内。
// 未选中时是「全选 / 暂存所选（禁用）」+ 一行可见原因；选中后第二行换成数量与清除入口。
export function BatchStageToolbar({ total, checked, paged, loading, onSelectAll, onClear, onStageSelected }) {
  const count = checked.length;
  const selected = count > 0;
  const limit = count > stageLimits.maxPaths
    ? t("单次最多暂存 {count} 个文件，请减少选择。", { count: stageLimits.maxPaths })
    : checked.reduce((sum, file) => sum + file.path.length, 0) > stageLimits.maxTotalChars
      ? t("所选路径总长度超过 {count} 个字符，请减少选择。", { count: stageLimits.maxTotalChars })
      : "";
  const stageTitle = limit || (loading
    ? t("正在执行其他操作…")
    : selected
      ? count === 1 ? t("将暂存所选 1 个文件") : t("将暂存所选 {count} 个文件", { count })
      : t("先勾选要暂存的文件"));
  return (
    <div className="batch-toolbar">
      <div className="batch-tools-row">
        <button
          type="button"
          className="batch-tool"
          title={paged ? t("选中本页的 {count} 个文件，保留其他页的选择", { count: total }) : undefined}
          onClick={onSelectAll}
          disabled={!total || loading}
        >
          {paged ? t("选中本页") : t("全选")}
        </button>
        <button
          type="button"
          className="batch-stage"
          onClick={onStageSelected}
          disabled={!selected || loading || Boolean(limit)}
          title={stageTitle}
        >
          {selected ? count === 1 ? t("暂存所选 1 个") : t("暂存所选 {count} 个", { count }) : t("暂存所选")}
        </button>
      </div>
      {selected ? (
        <div className="batch-stage-row">
          <span className="batch-count" aria-live="polite">
            {t("已选择 {count} 个", { count })}
          </span>
          <button
            type="button"
            className="text-action batch-clear"
            onClick={onClear}
            disabled={loading}
          >
            {t("清除")}
          </button>
        </div>
      ) : (
        // 禁用原因用可见文字表达，不依赖 disabled 按钮无法触发的 title。
        <p className="batch-hint">{t("先勾选要暂存的文件")}</p>
      )}
      {limit && <p className="batch-limit" role="status">{limit}</p>}
    </div>
  );
}

// 一条命令记录：展开态由组件自己的 state 管，详情只在展开时才挂进 DOM。
// Opening a modal only affects the review buttons. Keep that flag out of
// the memoized list and its records, even if a record is expanded.
const RecoveryDisabled = createContext(false);

function LedgerGuidance({ guide, review }) {
  const disabled = useContext(RecoveryDisabled);
  const { t: translate } = useI18n();
  return (
    <div className="ledger-guidance">
      <span>{translate(guide.text)}</span>
      <button type="button" className="secondary-action" disabled={disabled}
        onClick={() => review(guide.navigate)}>{translate(guide.label)}</button>
    </div>
  );
}

function StatusIcon({ tone, size }) {
  const Icon = tone === "good" ? CheckCircle : WarningCircle;
  return <span className={tone}><Icon size={size} weight="fill" aria-hidden="true" /></span>;
}

// 这里用 memo 守住「列表级重渲染」——账本上限 300 条，而 App 会因为自动刷新、
// 提示条、命令面板等无关状态频繁重渲染；记录对象身份由 reuseUnchangedRecords 保证稳定，
// 所以没变的那一条不会被重新渲染（展开一条也只影响它自己）。
export const LedgerEntry = memo(function LedgerEntry({ record, recovery = null }) {
  useI18n();
  const [expanded, setExpanded] = useState(record.source === "user");
  const [copyStatus, setCopyStatus] = useState("");
  const copyTimer = useRef(null);
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  // displayNote 是应用生成的说明，必须随界面语言翻译；真实 Git 命令、路径和
  // 原始诊断仍使用 displayCommand/command/stderr 原样显示。
  const note = record.displayNote ? t(record.displayNote) : "";
  const local = localFileWrite(record);
  const github = record.provider === "github";
  const hasCommand = !local && !github && !record.rejected;
  const command = note || (record.rejected ? t("本地校验拒绝，未执行 Git 命令")
    : record.displayCommand || record.command || t("等待执行结果"));
  const commandLabel = record.rejected ? "本地校验" : github ? "GitHub 请求"
    : local ? "本地文件操作" : note ? "索引事务说明" : "实际执行命令";
  const guide = expanded ? recoveryGuide(record, recovery) : null;
  const { tone, label, hint } = recordStatus(record);
  const failure = tone === "bad";
  const warning = tone === "warn";
  const duration = recordDurationLabel(record);
  async function copy(kind) {
    try {
      await navigator.clipboard.writeText(kind === "summary" ? redactedLedgerSummary(record) : command);
      setCopyStatus(kind);
    } catch {
      setCopyStatus("error");
    }
    clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopyStatus(""), 1800);
  }
  return (
    <article
      className={`ledger-entry ${failure ? "failure" : ""} ${record.source === "background" ? "background" : ""}`}
    >
      {/* 两行结构：第一行意图 + 等宽命令（单行省略，title 提供全文），第二行结果 · 退出码 · 耗时/时间 · 来源。 */}
      <button
        type="button"
        className="ledger-summary"
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
      >
        <StatusIcon tone={tone} size={15} />
        <span className="ledger-entry-main">
          <span className="ledger-entry-line">
            <span className="ledger-intent">{intentLabel(record)}</span>
            <code className="ledger-command" title={command}>
              {command}
            </code>
          </span>
          <span className="ledger-entry-meta">
            <span className={tone}>
              {label}
            </span>
            <span className="ledger-sep" aria-hidden="true">
              ·
            </span>
            <span>{t("退出码 {code}", { code: record.exitCode ?? "—" })}</span>
            {duration && (
              <>
                <span className="ledger-sep" aria-hidden="true">
                  ·
                </span>
                <span>{t("耗时 {duration}", { duration })}</span>
              </>
            )}
            <span className="ledger-sep" aria-hidden="true">
              ·
            </span>
            <time dateTime={record.startedAt || undefined}>
              {time(record.startedAt)}
            </time>
            <span className="ledger-sep" aria-hidden="true">
              ·
            </span>
            <span>{recordTypeLabel(record.source)}</span>
          </span>
        </span>
        <CaretDown size={14} className={expanded ? "open" : ""} />
      </button>
      {expanded && (
        <div className="ledger-details">
          <dl className="ledger-facts">
            <div>
              <dt>{t("操作")}</dt>
              <dd>{intentLabel(record)}</dd>
            </div>
            {/* 按块操作的 argv 里没有文件名：目标文件与块范围随记录单独下发，只在这里展示。 */}
            {record.target && (
              <div>
                <dt>{t(github ? "GitHub 目标" : recoveryCommand(record) ? "目标提交" : "目标文件")}</dt>
                <dd>
                  <code>{record.target}</code>
                </dd>
              </div>
            )}
            {record.hunk && (
              <div>
                <dt>{t("块范围")}</dt>
                <dd>
                  <code>{record.hunk}</code>
                </dd>
              </div>
            )}
            <div>
              <dt>{t("类型")}</dt>
              <dd>{recordTypeLabel(record.source)}</dd>
            </div>
            <div>
              <dt>{t("工作目录")}</dt>
              <dd>
                <code>{record.cwd || "—"}</code>
              </dd>
            </div>
            <div>
              <dt>{t("状态")}</dt>
              <dd className={tone}>
                {label}
              </dd>
            </div>
          </dl>
          {hint && <p className="inspector-message">{hint}</p>}
          {guide && <LedgerGuidance guide={guide} review={recovery.review} />}
          <div className="command-copy">
            <span>{t(commandLabel)}</span>
            <code>{command}</code>
            {hasCommand && <button type="button" onClick={() => copy("command")} aria-label={note ? t("复制事务说明") : t("复制完整命令")}>
              <Copy size={13} />
              {copyStatus === "command" ? t("已复制") : t("复制")}
            </button>}
            <button type="button" onClick={() => copy("summary")} aria-label={t("复制脱敏摘要")}
              title={t("只复制命令类型、来源、状态、退出码和耗时，不含参数、路径和输出。")}>
              {copyStatus === "summary" ? t("已复制") : t("复制脱敏摘要")}
            </button>
          </div>
          {copyStatus === "error" && <p className="inspector-message" role="alert">{t("无法写入剪贴板，请重试。")}</p>}
          {(record.stdout || record.stderr) && (
            <div className="output-grid">
              {record.stdout && <Output title={t("命令结果")} body={record.stdout} />}
              {record.stderr && (
                <Output
                  title={t("诊断信息")}
                  body={local || record.rejected ? t(record.stderr) : record.stderr}
                  danger={failure}
                  warning={warning}
                />
              )}
            </div>
          )}
          <details className="tech-details">
            <summary>{t("技术详情")}</summary>
            {record.operationId && (
              <div className="tech-row"><span>{t("操作标识")}</span><code>{record.operationId}</code></div>
            )}
            <div className="tech-row">
              <span>argv</span>
              <code>{JSON.stringify(record.argv || [])}</code>
            </div>
            <div className="tech-row">
              <span>{t("退出代码")}</span>
              <b className={tone}>
                {record.exitCode ?? "—"}
              </b>
            </div>
            {hasCommand && <div className="tech-row">
              <span>{t("原始输出")}</span>
              <code>
                {record.outputRetained === false ? t("为保护文件内容，仅保留命令和结果状态。")
                  : t("“命令结果”已把记录分隔符与控制字符转换为可读文本；命令记录中仍保留原始 stdout，用于审计和复制真实命令。")}
              </code>
            </div>}
          </details>
        </div>
      )}
    </article>
  );
});
// 刷新分组同样 memo：分组的 `records` 数组由 groupBackgroundRecords 的 useMemo 保持身份，
// 无关状态重渲染时整组（含组内记录）直接跳过。
export const RefreshGroup = memo(function RefreshGroup({ group }) {
  useI18n();
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="ledger-refresh-group">
      <button
        type="button"
        className="ledger-refresh-summary"
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
      >
        <ArrowClockwise size={14} />
        <span>{t("刷新工作区 · {count} 条读取", { count: group.records.length })}</span>
        <CaretDown size={14} className={expanded ? "open" : ""} />
      </button>
      {expanded && (
        <div className="ledger-refresh-records">
          {group.records.map((record, index) => (
            <LedgerEntry
              key={record.id || `${group.id}-${index}`}
              record={record}
            />
          ))}
        </div>
      )}
    </section>
  );
});
// 工作区中间栏在「没有选中文件」时的空态。历史审查有自己的可交互提交行，
// 这里绝不能退化成一列点不动的提交记录（0.6.5 验收反馈 #20）。
export function WorkspaceEmptyState({ hasRepo = true, hasChanges = false, onHistory }) {
  if (!hasRepo) {
    return (
      <div className="workspace-empty workspace-empty-first-run" role="status" aria-live="polite">
        <FolderOpen size={28} />
        <p>{t("还没有打开仓库")}</p>
        <span>{t("从左侧或顶栏打开本地 Git 仓库开始使用；也可以克隆远程仓库。")}</span>
      </div>
    );
  }
  if (!hasChanges) {
    return (
      <div className="workspace-empty">
        <CheckCircle size={28} aria-hidden="true" />
        <p role="status">{t("工作区没有未提交的改动")}</p>
        <button type="button" className="text-action" onClick={onHistory}>{t("查看提交历史")}</button>
      </div>
    );
  }
  return (
    <div className="workspace-empty" role="status" aria-live="polite">
      <GitCommit size={28} />
      <p>{t("未选择要查看的文件")}</p>
      <span>{t("从左侧文件列表选择文件查看差异。")}</span>
    </div>
  );
}

export function PlannedContext({
  plan,
  onCancel,
  onConfirm,
  loading,
  tone = "normal",
  children,
  action,
}) {
  return (
    <section className="inspector-flow">
      <div className="inspector-heading">
        <span>{t("计划操作")}</span>
        <h2>{plan.blocked ? t("操作被阻断") : action}</h2>
      </div>
      {plan.blocked ? (
        <div className="inspector-message danger">
          <WarningCircle size={19} />
          <div>
            <strong>{t(plan.reason)}</strong>
            <p>{t("GitGlass 不会使用危险选项绕过此限制。")}</p>
          </div>
        </div>
      ) : (
        <>
          {riskLabel(tone) && <div className={`risk-label ${tone}`}>{riskLabel(tone)}</div>}
          {children}
          <div className="planned-command">
            <span>{t("计划执行（尚未运行）")}</span>
            <code>{plan.displayCommand}</code>
          </div>
          <button
            type="button"
            className={`primary-action ${tone === "high" ? "danger-action" : tone === "caution" ? "caution-action" : ""}`}
            disabled={loading || plan.confirmDisabled}
            onClick={onConfirm}
          >
            {loading ? <CircleNotch size={17} className="spin" /> : null}
            {action}
          </button>
        </>
      )}
      <button type="button" className="text-action" onClick={onCancel}>
        {t("返回")}
      </button>
    </section>
  );
}
export function BranchContext({ plan, onCancel, onConfirm, loading }) {
  return (
    <PlannedContext
      plan={plan}
      onCancel={onCancel}
      onConfirm={onConfirm}
      loading={loading}
      action={plan.create ? t("确认创建分支") : t("确认切换分支")}
    >
      <p className="inspector-copy">
        {plan.create ? t("将创建并切换到") : t("将切换到")} <code>{plan.name}</code>
        {t("。工作区干净；此操作会更新 HEAD 和当前检出文件。")}
      </p>
    </PlannedContext>
  );
}
export function RemotePlanContext({ plan, onCancel, onConfirm, loading }) {
  const labels = { fetch: t("确认获取远程更新"), push: t("确认推送"), pull: t("确认拉取") };
  const details =
    plan.kind === "push" ? (
      <>
        {t("将把")} <code>{plan.overview.state.branch}</code> {t("推送至")}{" "}
        <code>
          {plan.remote}/{plan.overview.upstream.branch}
        </code>
        {t("；不会使用")} <code>--force</code>。
      </>
    ) : plan.kind === "pull" ? (
      <>{t("将仅以快进方式同步；不会自动合并、变基、暂存或丢弃文件。")}</>
    ) : (
      <>
        {t("将读取")} <code>{plan.remote}</code> {t("的远程引用；不会修改工作区文件。")}
      </>
    );
  return (
    <PlannedContext
      plan={plan}
      onCancel={onCancel}
      onConfirm={onConfirm}
      loading={loading}
      action={labels[plan.kind]}
    >
      <p className="inspector-copy">
        <strong>{t("这一步不会执行任何命令。")}</strong>
        {t("确认后才会运行下方「计划执行」里的 Git 命令。")}
      </p>
      <p className="inspector-copy">{details}</p>
    </PlannedContext>
  );
}
// 远程配置 / 检出远程跟踪分支 / 设置上游 / 首次推送：一个组件覆盖四种任务，
// 因为它们的形态一致——先填必要信息，再预览命令，最后确认执行。
export function RemoteTaskContext({ task, loading, onField, onLocalName, onPrepare, onConfirm, onCancel }) {
  if (task.kind === "config") {
    const adding = task.mode === "add";
    const preview = task.preview || {};
    return (
      <section className="inspector-flow">
        <div className="inspector-heading">
          <span>{t("远程配置")}</span>
          <h2>{adding ? t("添加远程仓库") : t("编辑远程地址")}</h2>
        </div>
        <p className="inspector-copy">
          <strong>{t("这一步不会执行任何命令。")}</strong>
          {t("先预览真实命令，确认后才会写入 Git 配置。")}
        </p>
        <div className="field-block">
          <label htmlFor="remote-name">{t("远程名称")}</label>
          <input
            id="remote-name"
            name="remote-name"
            value={task.form.name}
            onChange={(event) => onField("name", event.target.value)}
            placeholder="origin"
            autoComplete="off"
            spellCheck={false}
            disabled={loading}
          />
        </div>
        <div className="field-block">
          <label htmlFor="remote-url">{t("仓库地址")}</label>
          <input
            id="remote-url"
            name="remote-url"
            value={task.form.url}
            onChange={(event) => onField("url", event.target.value)}
            placeholder="https://host/owner/repo.git 或 git@host:owner/repo.git"
            autoComplete="off"
            spellCheck={false}
            disabled={loading}
          />
        </div>
        {preview.previousUrl && (
          <p className="inspector-copy">{t("当前地址：")}<code>{preview.previousUrl}</code></p>
        )}
        {task.reason && (
          <p className="inspector-message danger" role="alert">
            {t(task.reason)}
          </p>
        )}
        <RemoteTaskPlan task={task} confirmLabel={adding ? t("确认添加远程") : t("确认更新地址")} loading={loading} onConfirm={onConfirm} onPrepare={onPrepare} />
        <button type="button" className="text-action" onClick={onCancel}>
          {t("返回")}
        </button>
      </section>
    );
  }

  const checkout = task.kind === "checkout";
  const firstPush = task.kind === "first-push";
  const preview = task.preview || {};
  const title = checkout ? t("检出远程跟踪分支") : task.kind === "set-upstream" ? t("设置上游分支") : t("首次推送并设置上游");
  const confirmLabel = checkout ? t("确认检出并跟踪") : task.kind === "set-upstream" ? t("确认设置上游") : t("确认首次推送并设置上游");
  return (
    <section className="inspector-flow">
      <div className="inspector-heading">
        <span>{firstPush ? t("推送与上游") : t("分支与上游")}</span>
        <h2>{title}</h2>
      </div>
      <p className="inspector-copy">
        <strong>{t("这一步不会执行任何命令。")}</strong>
        {t("确认后才会运行下方「计划执行」里的 Git 命令。")}
      </p>
      {checkout && (
        <>
          <p className="inspector-copy">
            {t("远程跟踪分支")} <code>{preview.remoteBranchShort || task.remoteBranch}</code>
          </p>
          <div className="field-block">
            <label htmlFor="checkout-local">{t("本地分支名")}</label>
            <input
              id="checkout-local"
              name="checkout-local"
              value={task.localName}
              onChange={(event) => onLocalName(event.target.value)}
              placeholder={preview.branch || t("本地分支名")}
              autoComplete="off"
              spellCheck={false}
              disabled={loading}
            />
          </div>
        </>
      )}
      {task.kind === "set-upstream" && (
        <p className="inspector-copy">
          {t("将把当前分支")} <code>{preview.branch || "—"}</code> {t("的上游设为")} <code>{preview.remoteBranch || task.remoteBranch}</code>
          {t("。不会修改工作区文件。")}
        </p>
      )}
      {firstPush && (
        <dl className="file-facts">
          <div>
            <dt>{t("本地分支")}</dt>
            <dd><code>{preview.branch || "—"}</code></dd>
          </div>
          <div>
            <dt>{t("推送目标")}</dt>
            <dd><code>{preview.remote || "—"}</code></dd>
          </div>
          <div>
            <dt>{t("目标引用")}</dt>
            <dd><code>{preview.targetRef || "—"}</code></dd>
          </div>
          <div>
            <dt>{t("推送地址")}</dt>
            <dd title={(preview.pushUrls || []).join('\n')}>
              {(preview.pushUrls || []).length
                ? (preview.pushUrls || []).map((url) => <code key={url}>{url}</code>)
                : preview.remoteUrl || "—"}
            </dd>
          </div>
        </dl>
      )}
      {task.reason && (
        <p className="inspector-message danger" role="alert">
          {t(task.reason)}
        </p>
      )}
      <RemoteTaskPlan task={task} confirmLabel={confirmLabel} loading={loading} onConfirm={onConfirm} onPrepare={onPrepare} />
      <button type="button" className="text-action" onClick={onCancel}>
        {t("返回")}
      </button>
    </section>
  );
}

function RemoteTaskPlan({ task, confirmLabel, loading, onConfirm, onPrepare }) {
  if (!task.plan) {
    return (
      <button type="button" className="primary-action" onClick={onPrepare} disabled={loading}>
        {t("预览命令")}
      </button>
    );
  }
  return (
    <>
      <div className="planned-command">
        <span>{t("计划执行（尚未运行）")}</span>
        <code>{task.plan.displayCommand}</code>
      </div>
      <button type="button" className="primary-action" onClick={onConfirm} disabled={loading}>
        {confirmLabel}
      </button>
      <button type="button" className="text-action" onClick={onPrepare} disabled={loading}>
        {t("重新预览")}
      </button>
    </>
  );
}

export function SafetyContext({
  plan,
  acknowledgement,
  onAcknowledgement,
  onCancel,
  onConfirm,
  loading,
}) {
  const file = basename(plan.path);
  const discard = plan.kind === "discard";
  const action = discard
    ? t("确认丢弃 {file} 的改动", { file })
    : plan.kind === "delete-merged-branch"
      ? t("删除已合并分支 {branch}", { branch: plan.branch })
      : t("创建救援分支");
  const tone = discard
    ? "high"
    : plan.kind === "delete-merged-branch"
      ? "caution"
      : "safe";
  const ready = !discard || acknowledgement === file;
  return (
    <PlannedContext
      plan={{ ...plan, confirmDisabled: !ready }}
      onCancel={onCancel}
      onConfirm={onConfirm}
      loading={loading}
      tone={tone}
      action={action}
    >
      {discard ? (
        <>
          <p className="inspector-copy">
            {t("受影响文件：")}<code>{plan.path}</code>
          </p>
          <p className="inspector-copy">
            {t("GitGlass 无法保证恢复未暂存内容；请先确认 Diff。")}
          </p>
          <pre className="risk-diff">{plan.diff}</pre>
          <label className="message-label" htmlFor="discard-file-name">
            {t("输入文件名以继续")}
          </label>
          <input
            id="discard-file-name"
            name="discard-file-name"
            autoComplete="off"
            value={acknowledgement}
            onChange={(event) => onAcknowledgement(event.target.value)}
            placeholder={file}
          />
        </>
      ) : plan.kind === "delete-merged-branch" ? (
        <p className="inspector-copy">
          {t("将删除已合并的本地分支")} <code>{plan.branch}</code>{t("。删除后仍可通过")}
          {t("reflog 尝试恢复；建议先创建救援分支。")}
        </p>
      ) : (
        <>
          <p className="inspector-copy">
            {t("救援分支只保存一个可回到的提交点，不会移动当前分支或改写历史。")}
          </p>
          <dl className="file-facts">
            <div>
              <dt>{t("目标提交")}</dt>
              <dd>
                <code>{plan.hash}</code>
              </dd>
            </div>
            <div>
              <dt>{t("救援分支")}</dt>
              <dd>
                <code>{plan.branch}</code>
              </dd>
            </div>
          </dl>
        </>
      )}
    </PlannedContext>
  );
}
// Keep the filename visible even when a deeply nested folder path must be abbreviated.
export function PathBreadcrumb({ path, className = "" }) {
  const { dir, name } = fileLabel(path);
  return (
    <span className={`path-breadcrumb ${className}`.trim()} title={path}>
      {dir && (
        <>
          <span className="path-dir"><bdi>{dir}</bdi></span>
          <span className="path-separator" aria-hidden="true">/</span>
        </>
      )}
      <span className="path-name"><bdi>{name}</bdi></span>
    </span>
  );
}

// 右栏「当前文件」区：文件名、所属区域、暂存 / 取消暂存与丢弃改动。
// 只保留动作所需的信息——「已在中央显示差异」这类重复说明不在这里出现。
// 主按钮权重由调用方决定：暂存区为空时它才是页面上唯一的实心动作。
export function FileInspector({ file, label, stagedCount, loading, onStage, onDiscard, preview }) {
  const isStaged = file.area === "staged";
  const stageLabel = isStaged ? t("取消暂存") : t("暂存文件");
  const shown = label || { name: basename(file.path), dir: "", title: file.path };
  return (
    <section className="inspector-flow current-file" aria-labelledby="current-file-heading">
      <div className="section-label">
        <h2 id="current-file-heading">{t("当前文件")}</h2>
        <b>{isStaged ? t("已暂存") : t("未暂存")}</b>
      </div>
      <h3 className="current-file-name" title={file.path}>
        <span className="current-file-name-text">{shown.name}</span>
        <span className={`status ${file.status}`} aria-hidden="true">
          {iconFor[file.status]}
        </span>
      </h3>
      <p className="current-file-path" title={file.path}>
        {shown.dir || t("仓库根目录")}
        <span aria-hidden="true"> · </span>
        {t(titleFor[file.status])}
      </p>
      <div className="current-file-actions">
        <button
          type="button"
          className={stagedCount > 0 ? "secondary-action" : "primary-action"}
          disabled={loading}
          onClick={() => onStage(file)}
        >
          {isStaged ? <Minus size={15} /> : <Plus size={15} />}
          {stageLabel}
        </button>
        {!isStaged && onDiscard && (
          <button
            type="button"
            className="text-action danger-text"
            disabled={loading}
            onClick={() => onDiscard(file.path)}
          >
            <Trash size={14} />
            {t("丢弃改动")}
          </button>
        )}
      </div>
      {!isStaged && preview && (
        <div className="command-preview">
          <span>{t("暂存命令预览")}</span>
          <code>{preview}</code>
        </div>
      )}
    </section>
  );
}
// 没有打开仓库时，右栏不渲染一整套禁用的提交表单，只留一块引导：
// 说明这里将来会出现什么，并复用顶栏/空状态同一个目录选择入口（主按钮仍只有左栏那一个）。
// 「克隆仓库」是第二种起步方式，与「打开仓库」并列但权重更低。
export function NoRepositoryGuide({ loading, onOpen, onClone }) {
  return (
    <section className="inspector-flow repository-guide">
      <div className="inspector-heading">
        <span>{t("开始使用")}</span>
        <h2>{t("还没有打开仓库")}</h2>
      </div>
      <p className="inspector-copy">
        {t("打开一个本地 Git 仓库后，这里会显示当前文件的暂存动作、暂存状态与提交命令预览。")}
      </p>
      <div className="repository-guide-actions">
        <button
          type="button"
          className="secondary-button"
          onClick={onOpen}
          disabled={loading}
        >
          <FolderOpen size={15} />
          {t("打开仓库")}
        </button>
        {onClone && (
          <button
            type="button"
            className="secondary-action"
            onClick={onClone}
            disabled={loading}
          >
            {t("克隆仓库")}
          </button>
        )}
      </div>
    </section>
  );
}
// 右栏「创建提交」区：标题、已暂存数量、说明、紧凑的批量操作、提交按钮与必要的状态提示。
// 「提交 N 个文件」直接来自已暂存数量；禁用原因用可见文字说明，不靠 hover 才出现的 title。
export function CommitInspector({
  paused = false,
  staged,
  unstaged,
  message,
  loading,
  onMessage,
  onOperate,
  preview,
  platform,
  overview,
  currentRepo,
  overviewOpen,
  onToggleOverview,
  onOpenStagedFile,
}) {
  const ready = !paused && staged.length > 0 && Boolean(message.trim());
  const commitHint = paused ? t("请先处理当前 Git 操作或未合并文件。") : !staged.length
    ? t("先暂存要提交的文件")
    : !message.trim()
      ? t("填写提交说明后即可提交")
      : t("{shortcut} 提交", { shortcut: shortcutLabel("Enter", platform) });
  return (
    <section className="inspector-flow commit-panel">
      <div className="section-label">
        <h2>{t("创建提交")}</h2>
        <b>{staged.length === 1 ? t("已暂存 1 个文件") : t("已暂存 {count} 个文件", { count: staged.length })}</b>
      </div>
      <label className="message-label" htmlFor="commit-message">
        {t("提交说明")}
      </label>
      <textarea
        id="commit-message"
        name="commit-message"
        autoComplete="off"
        value={message}
        onChange={(event) => onMessage(event.target.value)}
        placeholder={t("说明此次改动…")}
        maxLength={4096}
      />
      {!paused && (unstaged.length > 1 || staged.length > 0) && (
        <div className="commit-batch">
          {unstaged.length > 1 && (
            <button type="button" className="text-action" disabled={loading} onClick={() => onOperate("stageAll")}>
              {t("暂存全部")}
            </button>
          )}
          {staged.length > 0 && (
            <button type="button" className="text-action" disabled={loading} onClick={() => onOperate("unstageAll")}>
              {t("取消全部暂存")}
            </button>
          )}
        </div>
      )}
      <button
        type="button"
        className="primary-action commit-submit"
        aria-describedby="commit-hint"
        disabled={!ready || loading}
        onClick={() => onOperate("commit", { message })}
        title={t("{shortcut} 提交", { shortcut: shortcutLabel("Enter", platform) })}
        aria-keyshortcuts={isDarwin ? "Meta+Enter" : "Control+Enter"}
      >
        {staged.length === 1 ? t("提交 1 个文件") : staged.length ? t("提交 {count} 个文件", { count: staged.length }) : t("提交")}
      </button>
      <p id="commit-hint" className="inspector-hint">{commitHint}</p>
      {ready && preview && (
        <div className="command-preview">
          <span>{t("提交命令预览")}</span>
          <code>{preview}</code>
        </div>
      )}
      {/* 暂存总览留在「创建提交」区里：右栏仍然只有「当前文件」与「创建提交」两段。 */}
      <StagedOverview
        overview={overview}
        currentRepo={currentRepo}
        stagedCount={staged.length}
        loading={loading}
        open={overviewOpen}
        onToggle={onToggleOverview}
        onOpenFile={onOpenStagedFile}
      />
    </section>
  );
}
// 提交前总览：清单与统计都来自实际暂存区（文件来自 git status，增删行数来自
// git diff --cached --numstat）。点一行就把中间栏切到那个文件的「已暂存差异」。
// 它嵌在「创建提交」区里，右栏保持两段结构。展开状态由 App 持有：收起之后不再
// 跟随刷新，重新展开时才按需读取。只有与当前仓库一致的数据才展示。
export function StagedOverview({ overview, currentRepo, stagedCount, loading, open, onToggle, onOpenFile }) {
  const belongsToCurrentRepo = !overview?.repoPath || overview.repoPath === currentRepo;
  const status = belongsToCurrentRepo ? overview?.status || "idle" : "loading";
  const files = belongsToCurrentRepo && Array.isArray(overview?.files) ? overview.files : [];
  const totals = belongsToCurrentRepo ? overview?.totals || null : null;
  const showTotals = open && totals && status === "ready" && (totals.files > 0);
  return (
    <div className="staged-overview">
      <button
        type="button"
        className="secondary-action staged-overview-toggle"
        aria-expanded={open}
        aria-controls="staged-overview-list"
        disabled={loading}
        onClick={() => onToggle(!open)}
      >
        {open ? t("收起暂存总览") : t("查看暂存总览")}
      </button>
      {open && (
        <div id="staged-overview-list" className="staged-overview-body">
          {showTotals && (
            <p className="staged-overview-totals" aria-label={t("暂存统计")}>
              <span className="stat-chip">{totals.files === 1 ? t("文件 1") : t("文件 {count}", { count: totals.files })}</span>
              <span className="stat-chip added">{t("新增 +{count}", { count: totals.insertions })}</span>
              <span className="stat-chip deleted">{t("删除 −{count}", { count: totals.deletions })}</span>
              {totals.binary > 0 && <span className="stat-chip">{t("{count} 个二进制", { count: totals.binary })}</span>}
              {totals.unavailable > 0 && (
                <span className="stat-chip">{t("{count} 个统计不可用", { count: totals.unavailable })}</span>
              )}
            </p>
          )}
          {status === "loading" ? (
            <p className="inspector-copy">{t("正在读取暂存总览…")}</p>
          ) : files.length ? (
            <ul className="staged-overview-files">
              {files.map((file) => (
                <li key={file.path}>
                  <button
                    type="button"
                    className="staged-overview-file"
                    aria-label={t("查看已暂存文件 {path} 的差异", { path: file.path })}
                    title={file.path}
                    disabled={loading}
                    onClick={() => onOpenFile(file)}
                  >
                    <span className={`status ${file.status}`} aria-hidden="true">
                      {iconFor[file.status]}
                    </span>
                    <code>{file.path}</code>
                    <span className="staged-overview-stat">
                      {file.binary
                        ? t("二进制")
                        : file.statUnavailable
                          ? t("统计不可用")
                          : `+${file.insertions ?? 0} −${file.deletions ?? 0}`}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="inspector-copy">
              {status === "error"
                ? t(overview.reason || "无法读取暂存总览。")
                : stagedCount
                  ? t("暂存总览将在展开后按实际暂存区读取。")
                  : t("还没有已暂存的文件。")}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
export function RecoveryContext({ entries, reason, loading, onRescue, onClose }) {
  return (
    <section className="inspector-flow recovery-context">
      <div className="inspector-heading">
        <span>{t("恢复中心")}</span>
        <h2>{t("恢复记录中的救援分支")}</h2>
      </div>
      <p className="inspector-copy">
        {t("救援分支只保存一个可回到的提交点，不会移动当前分支或改写历史。")}
      </p>
      {reason && (
        <div className="inspector-message danger">
          <WarningCircle size={18} />
          <span>{t(reason)}</span>
        </div>
      )}
      <div className="reflog-list">
        {entries.map((entry) => (
          <button
            type="button"
            className="reflog-row"
            key={`${entry.hash}-${entry.selector}`}
            disabled={loading}
            onClick={() => onRescue(entry)}
          >
            <code>{entry.shortHash}</code>
            <span>{entry.occurredAt || entry.action}</span>
            <strong>{entry.subject || entry.action}</strong>
          </button>
        ))}
        {!entries.length && !reason && (
          <p className="inspector-copy">{t("没有可用的恢复记录。")}</p>
        )}
      </div>
      <button type="button" className="text-action" onClick={onClose}>
        {t("返回")}
      </button>
    </section>
  );
}
export function SidebarRemote({
  remote,
  branches = [],
  loading,
  onAddRemote,
  onEditRemote,
  onCheckout,
  onSetUpstream,
  onFirstPush,
}) {
  if (!remote) return null;
  const remotes = remote.details?.length ? remote.details : (remote.remotes || []).map((name) => ({ name, url: "" }));
  return (
    <section className="remote-summary">
      <div className="section-label">
        <span>{t("远程")}</span>
        <span className="remote-label-actions">
          <button
            type="button"
            aria-label={t("添加远程仓库")}
            title={t("添加远程仓库（先预览，不会立即执行）")}
            onClick={onAddRemote}
            disabled={loading}
          >
            ＋
          </button>
        </span>
      </div>
      {!remote.remotes?.length ? (
        <>
          <p>{t(remote.reason)}</p>
          <span>{t(remote.suggestion)}</span>
        </>
      ) : (
        <>
          <ul className="remote-list">
            {remotes.map((entry) => (
              <li key={entry.name} className="remote-row">
                <code title={entry.name}>{entry.name}</code>
                <span title={entry.url}>{entry.url || "—"}</span>
                <button
                  type="button"
                  className="text-action"
                  aria-label={t("编辑远程 {name} 的地址", { name: entry.name })}
                  title={t("编辑远程地址（先预览）")}
                  onClick={() => onEditRemote(entry)}
                  disabled={loading}
                >
                  {t("编辑地址")}
                </button>
              </li>
            ))}
          </ul>
          {remote.upstream ? (
            <>
              <div className="remote-status">
                <span>{remote.upstream.ref}</span>
                <b className={remote.ahead > 0 ? "ahead" : ""}>↑ {remote.ahead}</b>
                <b className={remote.behind > 0 ? "behind" : ""}>↓ {remote.behind}</b>
              </div>
            </>
          ) : (
            <>
              <p>{t("当前分支尚未配置上游分支。")}</p>
              <button type="button" className="secondary-action" onClick={onFirstPush} disabled={loading}>
                {t("首次推送并设置上游")}
              </button>
            </>
          )}
          {branches.length > 0 && (
            <div className="remote-branches">
              <div className="section-label">
                <span>{t("远程跟踪分支")}</span>
                <b>{branches.length}</b>
              </div>
              {branches.map((entry) => (
                <div className="remote-branch-row" key={entry.full}>
                  <code title={entry.full}>{entry.short}</code>
                  <span>{entry.hash}</span>
                  <button
                    type="button"
                    className="text-action"
                    aria-label={t("检出远程分支 {name}", { name: entry.short })}
                    title={t("检出为本地跟踪分支（先预览）")}
                    onClick={() => onCheckout(entry)}
                    disabled={loading}
                  >
                    {t("检出")}
                  </button>
                  <button
                    type="button"
                    className="text-action"
                    aria-label={t("把 {name} 设为当前分支上游", { name: entry.short })}
                    title={t("设置当前分支的上游（先预览）")}
                    onClick={() => onSetUpstream(entry)}
                    disabled={loading || !remote.state?.branch}
                  >
                    {t("设为上游")}
                  </button>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function HistorySearch({ value, onChange, onSubmit, inputRef, total, shortcut, loading, onSearchCode }) {
  return (
    <div className="history-search">
      <MagnifyingGlass size={14} aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        name="history-search"
        autoComplete="off"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); onSubmit(); } }}
        placeholder={t("搜索提交信息、作者、邮箱或 SHA（{shortcut}）", { shortcut })}
        aria-label={t("搜索提交历史")}
        aria-keyshortcuts={isDarwin ? "Meta+F" : "Control+F"}
      />
      {value && (
        <button
          type="button"
          className="icon-button"
          aria-label={t("清除搜索")}
          title={t("清除搜索（Esc）")}
          onClick={() => onChange("")}
        >
          <X size={14} />
        </button>
      )}
      <span className="search-count" aria-live="polite">
        {loading ? t("正在查询…") : total === 1 ? t("共 1 个提交") : t("共 {count} 个提交", { count: total })}
      </span>
      {onSearchCode && (
        <button type="button" className="secondary-action code-search-trigger" aria-haspopup="dialog"
          title={t("搜索代码变更")} disabled={loading} onClick={onSearchCode}>
          {t("搜索代码变更")}
        </button>
      )}
    </div>
  );
}

export function HistoryFilters({ draft, branches, currentBranch, selectedFile, loading, dirty, applied, onChange, onApply, onReset, onUseSelected }) {
  const canUseSelected = Boolean(selectedFile && selectedFile.status !== "added");
  const count = [draft.author, draft.filePath].filter(Boolean).length;
  return <section className="branch-list history-filters" aria-label={t("历史筛选条件")}>
    <label><span className="section-label">{t("搜索范围")}</span>
      <select name="history-branch" value={draft.branch} onChange={(event) => onChange("branch", event.target.value)} disabled={loading}>
        <option value="">{currentBranch ? t("当前分支（{branch}）", { branch: currentBranch }) : t("当前分支")}</option>
        {branches.filter((branch) => !branch.current).map((branch) => <option key={branch.name} value={branch.name}>{branch.name}</option>)}
      </select>
    </label>
    <details className="advanced-filters">
      <summary>
        <CaretDown size={13} aria-hidden="true" />
        {t("高级筛选")}
        {count > 0 && <b>{count}</b>}
      </summary>
      <div onKeyDown={event => {
        if (event.target instanceof HTMLInputElement && event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          onApply();
        }
      }}>
        <label>{t("作者")}
          <input name="history-author" autoComplete="off" value={draft.author} onChange={(event) => onChange("author", event.target.value)} placeholder={t("作者名或邮箱")} disabled={loading} />
        </label>
        <label>{t("文件路径")}
          <input name="history-file-path" autoComplete="off" value={draft.filePath} onChange={(event) => onChange("filePath", event.target.value)} placeholder={t("当前已跟踪文件")} disabled={loading} />
        </label>
        {canUseSelected && <button type="button" className="text-action" disabled={loading} onClick={onUseSelected}>{t("使用当前选中文件")}</button>}
      </div>
    </details>
    {(dirty || applied) && (
      <div className="filter-actions">
        <button type="button" className="secondary-button" disabled={loading || !dirty} onClick={onApply}>{t("应用筛选")}</button>
        <button type="button" className="secondary-action" disabled={loading} onClick={onReset}>{t("重置")}</button>
      </div>
    )}
  </section>
}

export function CommitRow({ commit, selected, compareRole, graph = null, onSelect, onCompare, busy = false }) {
  const compareLabel = compareRole === "base"
    ? t("取消基准提交 {hash} 并清除比较", { hash: commit.shortHash })
    : compareRole === "target"
      ? t("取消对比提交 {hash}", { hash: commit.shortHash })
      : t("将提交 {hash} 加入双提交比较", { hash: commit.shortHash });
  function moveRowFocus(event) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const list = event.currentTarget.closest(".commit-list");
    if (!list) return;
    const buttons = [...list.querySelectorAll("button.commit-select:not(:disabled)")];
    if (!buttons.length) return;
    const current = buttons.indexOf(event.currentTarget);
    let next = current;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = buttons.length - 1;
    else if (event.key === "ArrowDown") next = current < 0 ? 0 : Math.min(buttons.length - 1, current + 1);
    else if (event.key === "ArrowUp") next = current <= 0 ? 0 : current - 1;
    event.preventDefault();
    buttons[next]?.focus();
  }
  return (
    <div className={`history-row ${selected ? "selected" : ""}`}>
      <button
        type="button"
        className={`commit-select ${graph ? "has-graph" : ""}`}
        aria-label={t("查看提交 {subject}", { subject: commit.subject })}
        title={commit.subject}
        onClick={onSelect}
        onKeyDown={moveRowFocus}
        disabled={busy}
      >
        {graph ? (
          <CommitGraph row={graph} selected={selected} />
        ) : (
          <span className="graph-line" aria-hidden="true">
            <i />
          </span>
        )}
        <span className="commit-main">
          <strong className="commit-title">{commit.subject}</strong>
          <span className="commit-meta">
            <span title={commit.author}>{commit.author || "—"}</span>
            <span aria-hidden="true">·</span>
            <span title={fullLocalTime(commit.authoredAt)}>
              {relativeTime(commit.authoredAt)}
            </span>
            <span aria-hidden="true">·</span>
            <code title={commit.hash}>{commit.shortHash}</code>
            {isHeadCommit(commit) && (
              <b className="head-badge" title={t("当前 HEAD 所在提交")}>
                HEAD
              </b>
            )}
            {commit.parents?.length > 1 && (
              <b className="merge-badge" title={t("合并提交，{count} 个父提交", { count: commit.parents.length })}>
                {t("合并 {count}", { count: commit.parents.length })}
              </b>
            )}
            {graph?.boundaryParents?.length > 0 && (
              <b
                className="graph-boundary-badge"
                title={t("父提交 {list} 不在当前读取范围内", { list: graph.boundaryParents.join(", ") })}
              >
                {t("边界")}
              </b>
            )}
            {graph?.omittedEdges?.length > 0 && (
              <b
                className="graph-boundary-badge omitted"
                title={t("泳道达到上限，以下父连接未绘制：{list}", { list: graph.omittedEdges.join(", ") })}
              >
                {t("省略 {count}", { count: graph.omittedEdges.length })}
              </b>
            )}
            {compareRole === "base" && <b className="compare-badge base">{t("基准")}</b>}
            {compareRole === "target" && <b className="compare-badge target">{t("对比")}</b>}
          </span>
        </span>
      </button>
      {onCompare && (
        <button
          type="button"
          className="compare-pin"
          aria-label={compareLabel}
          title={compareLabel}
          onClick={onCompare}
          disabled={busy}
        >
          {compareRole ? t("取消") : t("比较")}
        </button>
      )}
    </div>
  );
}

export function HistoryDiff({ diff, emptyText }) {
  if (!diff || !diff.trim())
    return (
      <div className="history-empty">
        <p>{emptyText || t("没有可显示的文本 Diff。")}</p>
      </div>
    );
  return (
    <DiffContent diff={diff} />
  );
}

/**
 * 逐行历史：一行一个文件行，归属提交可点，作者、时间与代码原样显示。
 * 进入前由主进程确认「提交 + 路径」并完成二进制/大小检查，这里不再发请求。
 */
export function HistoryBlame({ blame, onSelectCommit, onBack }) {
  if (!blame) return null;
  const reason = blame.reason || "";
  if (blame.status === "loading")
    return (
      <div className="history-blame-state" role="status" aria-live="polite">
        <p>{t("正在读取逐行历史…")}</p>
        <p>{t("读取期间可以返回；迟到的结果不会覆盖当前视图。")}</p>
        {onBack && (
          <button type="button" className="secondary-action" onClick={onBack}>
            {t("取消并返回提交详情")}
          </button>
        )}
      </div>
    );
  if (blame.status === "error" || blame.status === "binary" || blame.status === "tooLarge")
    return (
      <div className="history-failure" role="alert">
        <WarningCircle size={22} weight="fill" aria-hidden="true" />
        <strong>
          {blame.status === "binary"
            ? t("这是二进制文件")
            : blame.status === "tooLarge"
              ? t("文件超过逐行历史读取上限")
              : t("无法读取逐行历史")}
        </strong>
        <p>{t(reason || "Git 命令执行失败。")}</p>
        {blame.status === "tooLarge" && blame.limit && (
          <p>
            {t("首版上限：{lines} 行、{bytes} KiB。", {
              lines: blame.limit.lines,
              bytes: Math.round(blame.limit.bytes / 1024),
            })}
          </p>
        )}
        {blame.status === "tooLarge" && Number.isFinite(blame.lineCount) && blame.lineCount > 0 && (
          <p>{t("当前文件约 {count} 行。", { count: blame.lineCount })}</p>
        )}
        <p>{t("逐行历史是只读读取，不会修改工作区、索引或 HEAD。")}</p>
        {onBack && (
          <button type="button" className="secondary-action" onClick={onBack}>
            {t("返回提交详情")}
          </button>
        )}
      </div>
    );
  const rows = Array.isArray(blame.lines) ? blame.lines : [];
  if (!rows.length)
    return (
      <div className="history-empty">
        <p>{t("此文件在该提交中为空。")}</p>
        {onBack && (
          <button type="button" className="secondary-action" onClick={onBack}>
            {t("返回提交详情")}
          </button>
        )}
      </div>
    );
  return (
    <div className="history-blame" role="region" aria-label={t("逐行历史内容")}>
      <table className="blame-table">
        <caption>{t("按行显示所选提交中该文件版本的提交、作者、时间与代码。")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("行")}</th>
            <th scope="col">{t("提交")}</th>
            <th scope="col">{t("作者")}</th>
            <th scope="col">{t("时间")}</th>
            <th scope="col">{t("代码")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.line}>
              <td className="blame-number">{row.line}</td>
              <td className="blame-commit">
                <button
                  type="button"
                  className="parent-link"
                  aria-label={t("查看逐行归属提交 {hash}", { hash: row.shortHash })}
                  title={row.summary || row.hash}
                  onClick={() => onSelectCommit(row.hash)}
                >
                  <code>{row.shortHash}</code>
                </button>
              </td>
              <td className="blame-author">
                <span title={row.authorEmail || row.author || ""}>{row.author || "—"}</span>
              </td>
              <td className="blame-time">
                <time dateTime={row.authoredAt || undefined} title={fullLocalTime(row.authoredAt)}>
                  {relativeTime(row.authoredAt)}
                </time>
              </td>
              <td className="blame-code">
                <code>{row.content}</code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function HistoryResult({ result, onBack }) {
  if (result.ok === false)
    return (
      <div className="history-failure" role="alert">
        <WarningCircle size={22} weight="fill" aria-hidden="true" />
        <strong>
          {result.kind === "compare" ? t("无法比较这两个提交") : t("无法读取 Diff")}
        </strong>
        <p>{t(result.reason || "Git 命令执行失败。")}</p>
        {result.suggestion && <p>{t(result.suggestion)}</p>}
        <p>{t("失败详情已作为系统读取记录在命令账本中。")}</p>
        {onBack && (
          <button type="button" className="secondary-action" onClick={onBack}>
            {t("返回提交列表")}
          </button>
        )}
      </div>
    );
  const emptyText =
    result.kind === "compare"
      ? t("这两个提交之间没有可显示的文本差异。")
      : result.kind === "file"
        ? t("此文件在该提交中没有可显示的文本 Diff。")
        : t("此提交没有可显示的文本 Diff。");
  return <HistoryDiff diff={result.diff} emptyText={emptyText} />;
}

export function CopyButton({ value, label }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    await navigator.clipboard?.writeText(value || "");
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }
  return (
    <button
      type="button"
      className="icon-button"
      aria-label={label}
      title={label}
      onClick={copy}
    >
      {copied ? (
        <CheckCircle size={14} weight="fill" aria-hidden="true" />
      ) : (
        <Copy size={14} aria-hidden="true" />
      )}
    </button>
  );
}

export function CommandPalette({ commands = [], platform, onClose, onExecute, files = null }) {
  const locating = files !== null;
  const [page, setPage] = useState(0);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(() => locating ? 0 : commands.findIndex((command) => command.available));
  const inputRef = useRef(null);
  const dialogRef = useRef(null);
  const listRef = useRef(null);
  const entries = useMemo(() => files ? indexChanges(files) : null, [files]);
  const matches = useMemo(() => entries ? matchingChanges(entries, query) : [], [entries, query]);
  const lastPage = Math.max(0, Math.ceil(matches.length / FILE_MATCH_PAGE) - 1);
  const start = Math.min(page, lastPage) * FILE_MATCH_PAGE;
  const filtered = useMemo(() => {
    if (!locating) return matchingCommands(commands, query);
    return matches.slice(start, start + FILE_MATCH_PAGE);
  }, [commands, query, matches, start, locating]);
  const active = filtered[activeIndex];
  function turnPage(delta) {
    setPage(Math.max(0, Math.min(lastPage, page + delta)));
    setActiveIndex(0);
    inputRef.current?.focus();
  }
  const availableIndexes = useMemo(
    () => filtered.reduce((indexes, command, index) => {
      if (command.available) indexes.push(index);
      return indexes;
    }, []),
    [filtered],
  );
  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  useEffect(() => {
    setActiveIndex((index) => {
      if (index >= 0 && index < filtered.length && filtered[index]?.available) return index;
      return filtered.findIndex((command) => command.available);
    });
  }, [filtered]);
  // 键盘移动或筛选后，把当前选中项滚回可视列表，避免选中行落在列表下方。
  useEffect(() => {
    const list = listRef.current;
    const active = list?.querySelector?.(".palette-command.active");
    if (!list || !active) return;
    if (typeof active.scrollIntoView === "function") {
      active.scrollIntoView({ block: "nearest", inline: "nearest" });
      return;
    }
    const listRect = list.getBoundingClientRect();
    const activeRect = active.getBoundingClientRect();
    if (activeRect.top < listRect.top) list.scrollTop -= listRect.top - activeRect.top;
    else if (activeRect.bottom > listRect.bottom) list.scrollTop += activeRect.bottom - listRect.bottom;
  }, [activeIndex, filtered]);
  function execute(command) {
    if (!command?.available) return;
    onExecute(command);
  }
  function moveActive(step) {
    if (!availableIndexes.length) return;
    const position = availableIndexes.indexOf(activeIndex);
    if (position === -1) {
      setActiveIndex(step > 0 ? availableIndexes[0] : availableIndexes[availableIndexes.length - 1]);
      return;
    }
    const next = (position + step + availableIndexes.length) % availableIndexes.length;
    setActiveIndex(availableIndexes[next]);
  }
  function onKeyDown(event) {
    // IME candidates own arrows, Enter and Escape while composing.
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (locating && (event.key === "PageUp" || event.key === "PageDown")) {
      event.preventDefault();
      turnPage(event.key === "PageUp" ? -1 : 1);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!filtered.length || !availableIndexes.length) return;
      inputRef.current?.focus();
      moveActive(event.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      // Tab moves between real buttons, while the search field runs the selected command.
      if (event.target instanceof HTMLButtonElement) {
        event.target.click();
        return;
      }
      execute(active);
      return;
    }
    if (event.key === "Tab") {
      const focusable = [...(dialogRef.current?.querySelectorAll(':is(input, button):not(:disabled):not([tabindex="-1"])') || [])];
      if (!focusable.length) return;
      const current = focusable.indexOf(document.activeElement);
      const next = event.shiftKey ? (current <= 0 ? focusable.length - 1 : current - 1) : (current === focusable.length - 1 ? 0 : current + 1);
      event.preventDefault();
      focusable[next].focus();
    }
  }
  return (
    <div className="palette-backdrop" role="presentation">
      <section
        className="command-palette"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="command-palette-title"
        onKeyDown={onKeyDown}
      >
        <div className="palette-heading">
          <div>
            <span>{t(locating ? "工作区" : "快捷操作")}</span>
            <h2 id="command-palette-title">{t(locating ? "查找改动文件" : "命令面板")}</h2>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label={t(locating ? "关闭文件查找" : "关闭命令面板")} title={t("关闭（Esc）")}>
            <X size={16} />
          </button>
        </div>
        <div className="palette-search">
          <MagnifyingGlass size={17} aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => { setQuery(event.target.value); setPage(0); setActiveIndex(locating ? 0 : -1); }}
            placeholder={t(locating ? "输入文件名或路径片段…" : "搜索操作…")}
            aria-label={t(locating ? "搜索改动路径" : "搜索命令")}
            aria-controls="palette-options"
            aria-autocomplete="list"
            aria-activedescendant={active?.available ? "palette-option-" + activeIndex : undefined}
            spellCheck={false}
            name="command-search"
            autoComplete="off"
          />
          <kbd>{shortcutLabel(locating ? "P" : "K", platform)}</kbd>
        </div>
        {locating && (
          <div className="palette-count">
            <span role="status">{matches.length ? t("第 {first}–{last} 项，共 {total} 项", {
              first: start + 1, last: start + filtered.length, total: matches.length,
            }) : t("没有匹配的改动。请调整文件名或路径。")}</span>
            {lastPage > 0 && <>
              <button type="button" className="text-action" disabled={!start} onClick={() => turnPage(-1)}>{t("上一页")}</button>
              <button type="button" className="text-action" disabled={page >= lastPage} onClick={() => turnPage(1)}>{t("下一页")}</button>
            </>}
          </div>
        )}
        <div className="palette-list" id="palette-options" ref={listRef} role="listbox" aria-label={t(locating ? "匹配的改动" : "可用命令")}>
          {filtered.length ? filtered.map((command, index) => (
            <button
              type="button"
              role="option"
              tabIndex={-1}
              aria-posinset={locating ? start + index + 1 : undefined}
              aria-setsize={locating ? matches.length : undefined}
              key={command.id}
              id={"palette-option-" + index}
              className={`palette-command ${command.available && index === activeIndex ? "active" : ""}`}
              aria-selected={command.available && index === activeIndex}
              disabled={!command.available}
              onFocus={() => setActiveIndex(index)}
              onMouseMove={command.available ? () => setActiveIndex(index) : undefined}
              onClick={() => execute(command)}
            >
              {command.file && <span className={`status ${command.file.status}`} aria-hidden="true">
                {iconFor[command.file.status] || "!"}
              </span>}
              <span className="palette-command-main">
                <strong><bdi>{command.label}</bdi></strong>
                {command.file && <small className="palette-path" title={command.file.path}>
                  <bdi>{command.file.oldPath ? command.file.oldPath + " → " + command.file.path
                    : command.file.path === command.label ? t("仓库根目录") : command.file.path}</bdi>
                </small>}
                {!command.available && <small>{command.reason}</small>}
              </span>
              {command.file && <span className="palette-file-area">
                {t(command.file.area === "staged" ? "已暂存" : "未暂存")} · {t(titleFor[command.file.status] || "冲突")}
              </span>}
              {command.shortcut && <kbd>{command.shortcut}</kbd>}
            </button>
          )) : !locating && <p className="palette-empty" role="status">{t("没有匹配的操作。")}</p>}
        </div>
        {/* U+3000 keeps the full-width gap between the three shortcuts. */}
        <p className="palette-hint">{t(locating ? "↑↓ 选择　Enter 查看　PgUp/PgDn 翻页　Esc 关闭" : "↑↓ 选择　Enter 执行　Esc 关闭")}</p>
      </section>
    </div>
  );
}

/**
 * 底部命令账本：收起时给人话摘要（最近一条的意图 + 状态 + 时间），展开后是带筛选的
 * 记录列表。真实的 Git 命令与 argv 只在展开后的记录详情里。
 * @param {object} props
 * @param {boolean} props.open
 * @param {() => void} props.onToggle
 * @param {() => void} props.onOpen 收起态点摘要行时展开
 * @param {object | null} props.latestRecord
 * @param {"user" | "background" | "all"} props.filter
 * @param {(filter: "user" | "background" | "all") => void} props.onFilter
 * @param {{ user: number, background: number }} props.counts
 * @param {number} props.totalRecords
 * @param {object[]} props.groups
 * @param {string} props.shortcut
 */
export function CommandLedger({ recoveryDisabled = false, ...props }) {
  return (
    <RecoveryDisabled.Provider value={recoveryDisabled}>
      <LedgerPanel {...props} />
    </RecoveryDisabled.Provider>
  );
}

// 账本整块 memo：`groups` / `counts` 在 main.jsx 里已经 useMemo，回调也改成稳定引用，
// 于是自动刷新、提示条、命令面板这类无关状态变化不会再重渲染整列记录。
const LedgerPanel = memo(function LedgerPanel({
  recovery = null,
  open,
  onToggle,
  onOpen,
  latestRecord,
  filter,
  onFilter,
  counts,
  totalRecords,
  groups,
  shortcut,
}) {
  useI18n();
  const source = recordTypeLabel(latestRecord?.source);
  const intent = intentLabel(latestRecord);
  const status = recordStatus(latestRecord);
  return (
    <section className="command-ledger" aria-label={t("命令账本")}>
      <div className="ledger-bar">
        <button
          type="button"
          className="ledger-title"
          onClick={onToggle}
          aria-expanded={open}
          aria-keyshortcuts={isDarwin ? "Meta+J" : "Control+J"}
          title={t("{shortcut} 展开或收起命令账本", { shortcut })}
        >
          <TerminalWindow size={16} />
          <span>{t("命令账本")}</span>
          <CaretDown size={14} className={open ? "open" : ""} />
        </button>
        {!open && (
          <button
            type="button"
            className="ledger-glance"
            onClick={onOpen}
            title={latestRecord ? glanceSummary(latestRecord) : undefined}
          >
            {latestRecord ? (
              <>
                <StatusIcon tone={status.tone} size={14} />
                {/* 来源先出现：摘要可能是用户操作，也可能是回退的系统读取。 */}
                {source !== intent && <span className="ledger-glance-source">{source}</span>}
                <span className="ledger-glance-text">{intent}</span>
                <span className="ledger-glance-status">
                  · {status.label}
                </span>
                <time>{time(latestRecord.startedAt)}</time>
              </>
            ) : (
              <span className="ledger-glance-text">{t("尚无命令记录")}</span>
            )}
          </button>
        )}
        {open && (
          <div className="ledger-filter">
            {[
              ["user", t("用户操作 {count}", { count: counts.user })],
              ["background", t("系统读取 {count}", { count: counts.background })],
              ["all", t("全部 {count}", { count: totalRecords })],
            ].map(([id, label]) => {
              const pressed = filter === id;
              return (
                <button key={id} type="button" className={pressed ? "active" : ""}
                  aria-pressed={pressed} onClick={() => onFilter(id)}>
                  {label}
                </button>
              );
            })}
          </div>
        )}
      </div>
      <div className="ledger-body">
        {open && (
          <>
            <p className="ledger-note">
              {t("账本记录实际 Git 命令、本地文件写入和未执行的校验拒绝。后台读取用于同步状态。")}
            </p>
            <div className="ledger-list">
              {groups.length ? (
                groups.map((group, index) =>
                  group.type === "refresh" ? (
                    <RefreshGroup key={group.id} group={group} />
                  ) : (
                    <LedgerEntry
                      key={group.record.id || index}
                      record={group.record}
                      recovery={group.record.source === "user" ? recovery : null}
                    />
                  ),
                )
              ) : (
                <div className="ledger-empty">
                  <TerminalWindow size={20} />
                  {totalRecords ? t("没有符合筛选条件的命令") : t("尚无命令记录")}
                  {totalRecords > 0 && filter !== "all" && (
                    <button type="button" className="text-action" onClick={() => onFilter("all")}>
                      {t("查看全部 {count} 条记录", { count: totalRecords })}
                    </button>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
});
