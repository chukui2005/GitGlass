import { basename, stageSelectionKey } from "./file-labels.js";
import { t } from "./i18n.js";

function enabled() {
  return { available: true, reason: "" };
}

function disabled(reason) {
  return { available: false, reason: t(reason) };
}

// This model deliberately describes availability only. Command handlers stay in
// the renderer, so the palette can never become an arbitrary command executor.
export function commandAvailability({ hasRepository, loading, historyMode, selectedArea }) {
  const busy = disabled("正在执行其他操作。");
  const needsRepository = disabled("请先打开仓库。");
  if (loading) {
    return {
      openRepository: busy,
      cloneRepository: busy,
      refresh: busy,
      workspace: busy,
      history: busy,
      ledger: busy,
      historySearch: busy,
      stageSelected: busy,
    };
  }
  return {
    openRepository: enabled(),
    // 克隆可以从没有仓库的状态启动，所以它只受「正在执行其他操作」限制。
    cloneRepository: enabled(),
    refresh: !hasRepository ? needsRepository : enabled(),
    workspace: enabled(),
    history: hasRepository ? enabled() : needsRepository,
    ledger: enabled(),
    historySearch: historyMode ? enabled() : disabled("仅在历史审查中可用。"),
    stageSelected: !hasRepository
      ? needsRepository
      : selectedArea === "unstaged"
        ? enabled()
        : disabled("请先选择一个未暂存文件。"),
  };
}

const normalize = value => value.replace(/\\/g, "/").toLowerCase();

function terms(query) {
  return normalize(query).trim().split(/\s+/).filter(Boolean);
}

export function matchingCommands(commands, query) {
  const words = terms(query);
  if (!words.length) return commands;
  return commands.filter(command => {
    const text = normalize([command.label, command.keywords, command.shortcut].join(" "));
    return words.every(word => text.includes(word));
  });
}

export const FILE_MATCH_PAGE = 60;

// Built only while the picker is open. Keep both areas when the path is
// identical. The old name is searchable but never becomes an action target.
export function indexChanges(files) {
  return files.map(file => {
    const name = basename(file.path);
    const location = normalize(file.path);
    return {
      id: stageSelectionKey(file.area, file.path), file, label: name, available: true,
      filename: normalize(name), location,
      pathText: file.oldPath ? location + "\n" + normalize(file.oldPath) : location,
    };
  });
}

export function matchingChanges(entries, query) {
  const words = terms(query);
  if (!words.length) return entries;
  const exact = normalize(query.trim());
  const groups = [[], [], [], []];
  for (const item of entries) {
    if (!words.every(word => item.pathText.includes(word))) continue;
    let rank = 3;
    if (item.location === exact) rank = 0;
    else if (item.filename === exact) rank = 1;
    else if (words.some(word => item.filename.startsWith(word))) rank = 2;
    groups[rank].push(item);
  }
  return groups.flat();
}
