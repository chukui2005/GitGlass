import { t } from "./i18n.js";

/**
 * 把主进程返回的结构化路径问题（权限、上级符号链接、上级不是目录等）
 * 生成为当前界面语言的完整原因。实际路径、文件名与错误码原样保留。
 *
 * @param {{ reason?: string, reasonCode?: string, reasonParams?: { issues?: Array<Record<string, unknown>> } } | null | undefined} task
 * @returns {string}
 */
export function cherryPickReasonText(task) {
  const code = task?.reasonCode;
  const issues = Array.isArray(task?.reasonParams?.issues) ? task.reasonParams.issues : [];
  if ((code === "ignored-path-unreadable" || code === "target-path-unreadable") && issues.length) {
    const details = issues.map(pathIssueText).join(t("；"));
    return code === "ignored-path-unreadable"
      ? t("无法可靠读取被忽略文件或符号链接的状态：{details}。请检查文件权限后重试。", { details })
      : t("无法可靠读取目标路径的状态：{details}。请检查文件权限后重试。", { details });
  }
  return t(task?.reason || "无法预览这次遴选，请查看命令账本。");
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
