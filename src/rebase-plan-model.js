import { t } from "./i18n.js";

// 交互式变基计划（首版）的纯逻辑：只处理「顺序」与 `pick` / `fixup` 两种操作。
//
// 这里不发 IPC、不读 Git：渲染层能表达的只有完整提交 ID 与操作枚举，顺序调整完成后
// 仍要送主进程按真实范围重新校验，最终计划、todo 与命令都由主进程决定。

/**
 * 计划的稳定标识：同一份顺序与操作组合才是同一份计划。
 * @param {Array<{ commit: string, action: string }>} order
 * @returns {string}
 */
export function rebaseOrderKey(order) {
  return (Array.isArray(order) ? order : []).map((entry) => `${entry?.action}:${entry?.commit}`).join("|");
}

/**
 * 上移 / 下移一条提交。越界时返回 null（界面不应提供这个动作）。
 *
 * 下移第一条 pick 会把后面的 fixup 顶到第一位——那条 fixup 就再没有「上一条」可以
 * 合入。这种调整在本地就拒绝，不把必然被主进程退回的计划发出去。
 *
 * @param {Array<{ commit: string, action: string }>} order
 * @param {number} index
 * @param {number} delta -1 上移，1 下移
 * @returns {Array<{ commit: string, action: string }> | null}
 */
export function moveRebaseEntry(order, index, delta) {
  const list = Array.isArray(order) ? order : [];
  if (!Number.isInteger(index) || !Number.isInteger(delta)) return null;
  const target = index + delta;
  if (index < 0 || index >= list.length || target < 0 || target >= list.length) return null;
  const next = list.slice();
  const [entry] = next.splice(index, 1);
  next.splice(target, 0, entry);
  // 移动之后第一位必须是 pick：fixup 只能合入它前面的一条提交。
  if (next[0]?.action !== "pick") return null;
  return next;
}

/**
 * 在 `pick` 与 `fixup` 之间切换一条提交。第一条没有「上一条」可以合入，因此不提供
 * fixup：返回 null，界面也不显示这个入口。
 * @param {Array<{ commit: string, action: string }>} order
 * @param {number} index
 * @returns {Array<{ commit: string, action: string }> | null}
 */
export function toggleRebaseFixup(order, index) {
  const list = Array.isArray(order) ? order : [];
  if (!Number.isInteger(index) || index <= 0 || index >= list.length) return null;
  const next = list.slice();
  next[index] = { ...next[index], action: next[index].action === "fixup" ? "pick" : "fixup" };
  if (next[0]?.action !== "pick") return null;
  return next;
}

/**
 * 计划是否真的改变了历史：原样保留且没有 fixup 的计划不会改写任何提交。
 * @param {Array<{ commit: string, action: string }>} order
 * @param {Array<{ commit: string, action: string }>} naturalOrder
 * @returns {boolean}
 */
export function rebasePlanChanged(order, naturalOrder) {
  return rebaseOrderKey(order) !== rebaseOrderKey(naturalOrder);
}

/**
 * 主进程返回的结构化原因按当前界面语言显示。
 *
 * 路径类原因带 `reasonCode` 与 `reasonParams`：路径、祖先路径与错误码逐字保留，
 * 只有外层说明跟随界面语言（与遴选 / 撤销共用同一套格式化约定）。
 *
 * @param {{ reason?: string, reasonCode?: string, reasonParams?: any } | null | undefined} task
 * @returns {string}
 */
export function rebaseReasonText(task) {
  const code = task?.reasonCode;
  const paths = Array.isArray(task?.reasonParams?.paths)
    ? task.reasonParams.paths.map((entry) => String(entry))
    : [];
  if (code === "ignored-path-collision" && paths.length) {
    return t("变基会覆盖或删除被忽略的本地文件或符号链接：{paths}。GitGlass 不会覆盖它们；请先备份或移除后再试。", {
      paths: paths.join("、"),
    });
  }
  const issues = Array.isArray(task?.reasonParams?.issues) ? task.reasonParams.issues : [];
  if ((code === "ignored-path-unreadable" || code === "target-path-unreadable") && issues.length) {
    const details = issues.map(pathIssueText).join("；");
    return code === "ignored-path-unreadable"
      ? t("无法可靠读取被忽略文件或符号链接的状态：{details}。请检查文件权限后重试。", { details })
      : t("无法可靠读取目标路径的状态：{details}。请检查文件权限后重试。", { details });
  }
  return t(task?.reason || "无法预览这次变基，请查看命令账本。");
}

/**
 * 单个路径问题的当前语言描述。
 * @param {Record<string, unknown>} issue
 * @returns {string}
 */
export function pathIssueText(issue) {
  if (issue?.cause === "symlink-parent") {
    return t("路径 {path} 的上级 {ancestor} 是符号链接", {
      path: String(issue.path ?? ""),
      ancestor: String(issue.ancestor ?? ""),
    });
  }
  if (issue?.cause === "not-directory") {
    return t("路径 {path} 的上级 {ancestor} 不是目录", {
      path: String(issue.path ?? ""),
      ancestor: String(issue.ancestor ?? ""),
    });
  }
  if (issue?.cause === "invalid-path") {
    return t("路径 {path} 不是仓库相对路径", { path: String(issue.path ?? "") });
  }
  return t("路径 {path} 无法读取（错误码 {code}）", {
    path: String(issue?.path ?? ""),
    code: String(issue?.code ?? "UNKNOWN"),
  });
}
