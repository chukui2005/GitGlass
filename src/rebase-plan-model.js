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
 * 主进程返回的阻止原因按当前界面语言显示；原因本身是静态中文（数据类原因由
 * i18n 的 PATTERNS 保留原始路径 / 引用名）。
 * @param {{ reason?: string } | null | undefined} task
 * @returns {string}
 */
export function rebaseReasonText(task) {
  return t(task?.reason || "无法预览这次变基，请查看命令账本。");
}
