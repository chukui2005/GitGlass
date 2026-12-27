// 面向普通用户的操作反馈只描述结果和下一步。Git 的原始 stderr、argv 与退出码
// 只在命令账本的技术详情中呈现，不能从这里透传到通知。
export const GENERIC_GIT_FAILURE = "Git 操作未完成，请查看命令账本中的诊断信息。";

const REJECTION_PREFIX = "本地校验拒绝，未执行 Git 命令。";
// 前缀与应用生成的原因分开翻译：模板只带 {reason}，渲染时把 reason 作为参数
// 单独 translate，避免先把中文拼死导致英文界面只剩前缀是英文。
const LOCAL_REJECTION_TEMPLATE = `${REJECTION_PREFIX}{reason}`;
function localRejectionNotice(reason, fallback = "请刷新工作区后重试。") {
  return {
    type: "error",
    text: LOCAL_REJECTION_TEMPLATE,
    params: { reason: String(reason || "").trim() || fallback },
    translateParams: ["reason"],
  };
}

export function operationNotice(action, result) {
  const execution = result?.execution;
  if (execution?.ok) {
    if (result.commit) return { type: "success", text: `已创建提交 ${result.commit}。` };
    if (action === "stageSelected") {
      return { type: "success", text: `已暂存所选 ${Math.max(execution.argv.length - 3, 0)} 个文件。` };
    }
    const success = {
      stage: "已暂存文件。",
      unstage: "已取消暂存文件。",
      stageAll: "已暂存全部改动。",
      unstageAll: "已取消全部暂存。",
      commit: "已创建提交。",
    };
    return { type: "success", text: success[action] || "操作已完成。" };
  }
  if (execution?.rejected) {
    return localRejectionNotice(execution.userMessage);
  }
  if (action === "stageSelected") {
    return { type: "error", text: "暂存未全部完成，请查看命令账本与当前文件状态。" };
  }
  return { type: "error", text: GENERIC_GIT_FAILURE };
}

export function executionNotice(successText, execution) {
  return execution?.ok
    ? { type: "success", text: successText }
    : { type: "error", text: GENERIC_GIT_FAILURE };
}

// 按块操作的反馈：本地校验拒绝与真实 Git 失败都只说结果和下一步，
// 原始 argv / stderr 仍只出现在命令账本里。
export function hunkOperationNotice(direction, result) {
  const success = direction === "unstage" ? "已取消暂存此块。" : "已暂存此块。";
  if (result?.execution?.ok) return { type: "success", text: success };
  const reason = String(result?.reason || "").trim();
  if (result?.record?.rejected) return localRejectionNotice(reason);
  return { type: "error", text: reason || GENERIC_GIT_FAILURE };
}

// 按行操作（暂存 / 取消暂存）：成功时说明实际改动索引的行数；本地拒绝与真实
// Git 失败同样只说结果和下一步，原始 argv / stderr 仍只出现在命令账本里。
// 方向来自主进程的返回，渲染层不自己推断。
export function hunkLineOperationNotice(result) {
  const unstage = result?.direction === "unstage";
  if (result?.execution?.ok) {
    const count = result?.selectedLines
    if (count === 1) return { type: "success", text: unstage ? "已取消暂存所选 1 行。" : "已暂存所选 1 行。" };
    if (Number.isSafeInteger(count) && count > 1) {
      // 保留模板与参数，渲染时按当前界面语言翻译；不要先把数量拼进中文再查表。
      return { type: "success", text: unstage ? "已取消暂存所选 {count} 行。" : "已暂存所选 {count} 行。", params: { count } };
    }
    return { type: "success", text: unstage ? "已取消暂存所选行。" : "已暂存所选行。" };
  }
  const reason = String(result?.reason || "").trim();
  if (result?.record?.rejected) return localRejectionNotice(reason);
  return { type: "error", text: reason || GENERIC_GIT_FAILURE };
}

const OPERATION_LABELS = {
  merge: "合并",
  rebase: "变基",
  "cherry-pick": "遴选提交",
  revert: "回滚提交",
};

export function operationInProgressNotice(kind) {
  if (!kind) return null;
  // 保留未提供操作面板时的命令指引。复合状态不能猜测某一种恢复命令。
  if (kind === "ambiguous") {
    return { type: "error", text: "检测到多个操作标记。请在终端运行 git status 核对现场，暂不执行恢复操作。" };
  }
  if (kind === "merge") {
    return { type: "error", text: "仓库正在进行合并；请在冲突面板解决冲突后继续或中止。" };
  }
  if (kind === "rebase") {
    return {
      type: "error",
      text: "仓库正在进行变基操作。请在冲突面板解决并暂存冲突文件后，于终端运行 git rebase --continue 继续；需要跳过这个提交时运行 git rebase --skip；放弃则运行 git rebase --abort。",
    };
  }
  // `git am` 与 `git rebase --apply` 共用 rebase-apply 目录，但恢复命令不同：
  // 主进程用 rebase-apply/applying 区分，这里给出对应的 git am 命令。
  if (kind === "am") {
    return {
      type: "error",
      text: "仓库正在进行 git am 应用补丁。请在冲突面板解决并暂存冲突文件后，于终端运行 git am --continue 继续；需要跳过这个补丁时运行 git am --skip；放弃则运行 git am --abort。",
    };
  }
  if (kind === "cherry-pick") {
    return {
      type: "error",
      text: "仓库正在进行遴选提交操作。请在冲突面板解决冲突后，于终端运行 git cherry-pick --continue 继续；没有可应用的变更时运行 git cherry-pick --skip；放弃则运行 git cherry-pick --abort。",
    };
  }
  if (kind === "revert") {
    return {
      type: "error",
      text: "仓库正在进行回滚提交操作。请在冲突面板解决冲突后，于终端运行 git revert --continue 继续；需要跳过这次回滚时运行 git revert --skip；放弃则运行 git revert --abort。",
    };
  }
  const label = OPERATION_LABELS[kind] || "Git";
  return {
    type: "error",
    text: `仓库正在进行${label}操作。请在终端完成或中止（git ${kind} --abort）后再继续。`,
  };
}

export function operationFinishedNotice() {
  return { type: "success", text: "仓库已回到正常状态。" };
}

/** 合并、继续与中止：成功只说结果，冲突指向冲突面板，失败指向命令账本。 */
export function mergeNotice(result) {
  if (result?.execution?.rejected) return { type: "error", text: `${REJECTION_PREFIX}${result?.execution?.userMessage || "请重新预览后重试。"}` };
  const success = {
    "up-to-date": "已是最新，没有需要合并的内容。",
    "fast-forward": "已快进合并。",
    merged: "已创建合并提交。",
  };
  const text = success[result?.outcome];
  if (text) return { type: "success", text };
  if (result?.outcome === "conflict") {
    return { type: "error", text: "合并产生了冲突；请在冲突面板解决后继续。" };
  }
  return { type: "error", text: String(result?.reason || "").trim() || GENERIC_GIT_FAILURE };
}

export function mergeContinueNotice(result) {
  if (result?.execution?.rejected) return { type: "error", text: `${REJECTION_PREFIX}${result?.execution?.userMessage || "请先解决全部冲突。"}` };
  if (result?.ok) return { type: "success", text: "已完成合并提交。" };
  return { type: "error", text: String(result?.reason || "").trim() || GENERIC_GIT_FAILURE };
}

export function mergeAbortNotice(result) {
  if (result?.execution?.rejected) return { type: "error", text: `${REJECTION_PREFIX}${result?.execution?.userMessage || "请刷新后重试。"}` };
  if (result?.ok) return { type: "success", text: "已中止合并，工作区回到合并前。" };
  return { type: "error", text: String(result?.reason || "").trim() || GENERIC_GIT_FAILURE };
}

export function mergetoolNotice(result) {
  if (result?.execution?.rejected) return { type: "error", text: `${REJECTION_PREFIX}${result?.execution?.userMessage || "请重新预览后重试。"}` };
  if (result?.ok) return { type: "success", text: "合并工具已处理这个文件。" };
  return { type: "error", text: String(result?.reason || "").trim() || GENERIC_GIT_FAILURE };
}

/**
 * 带结构化原因的通知把 reasonCode / reasonParams 一起留住。顶部横幅渲染时和
 * 计划面共用 cherryPickReasonText()，因此路径、祖先路径和错误码原样保留，
 * 应用生成的原因则跟随当前界面语言；本地拒绝和账本语义不变。
 *
 * @param {{ type: string, text: string }} notice
 * @param {any} result
 */
function withCherryPickReason(notice, result) {
  if (!result?.reasonCode) return notice;
  return { ...notice, reasonCode: result.reasonCode, reasonParams: result.reasonParams || null };
}

/**
 * 遴选的反馈按 Git 的真实结局分开：成功（真的创建了新提交）、冲突（索引里有
 * 未合并项）、空提交（Git 停在遴选状态，需要 --skip）与普通失败。
 * 任何结局都不把 Git 的原始 stderr 透传到通知里，诊断只留在命令账本。
 */
export function cherryPickNotice(result) {
  const execution = result?.execution;
  if (execution?.rejected) {
    return withCherryPickReason({
      type: "error",
      text: `${REJECTION_PREFIX}${execution.userMessage || "请重新预览后重试。"}`,
    }, result);
  }
  if (result?.outcome === "picked") {
    return {
      type: "success",
      text: result.headShort ? `已遴选提交 ${result.headShort}。` : "已遴选提交。",
    };
  }
  if (result?.outcome === "conflict") {
    return {
      type: "error",
      text: "遴选产生了冲突；解决并暂存全部冲突文件后，在终端运行 git cherry-pick --continue 继续，或运行 git cherry-pick --abort 放弃。",
    };
  }
  if (result?.outcome === "empty") {
    return {
      type: "error",
      text: "这个提交没有可应用的变更；Git 已停在遴选状态，请运行 git cherry-pick --skip 结束这次遴选，或运行 git cherry-pick --abort 放弃。",
    };
  }
  if (result?.outcome === "stopped") {
    return {
      type: "error",
      text: "Git 停在遴选状态；请在终端运行 git cherry-pick --continue 完成，或运行 git cherry-pick --abort 放弃。",
    };
  }
  if (result?.outcome === "no-change") {
    return { type: "error", text: "没有可应用的变更。" };
  }
  if (result?.outcome === "unconfirmed") {
    return {
      type: "error",
      text: String(result?.reason || "").trim() || "遴选已执行，但无法完整读取当前状态，请刷新后检查当前分支、HEAD、工作区与冲突状态。",
      // 结果不可确认是一个需要用户核对的持久提醒，不能被普通的操作结束提示替换。
      unconfirmed: true,
    };
  }
  return withCherryPickReason(
    { type: "error", text: String(result?.reason || "").trim() || GENERIC_GIT_FAILURE },
    result,
  );
}

/**
 * 撤销的反馈按 Git 的真实结局分开：成功（真的创建了新撤销提交）、冲突、
 * 空结果（Git 没有创建提交，也没有留下回滚状态）、停在回滚状态与普通失败。
 * 任何结局都不把 Git 的原始 stderr 透传到通知里，诊断只留在命令账本。
 */
export function revertNotice(result) {
  const execution = result?.execution;
  const withReason = (notice) =>
    result?.reasonCode
      ? { ...notice, reasonCode: result.reasonCode, reasonParams: result.reasonParams || null, reasonFamily: "revert" }
      : notice;
  if (execution?.rejected || result?.record?.rejected) {
    return withReason({
      type: "error",
      text: `${REJECTION_PREFIX}${execution?.userMessage || result?.record?.userMessage || result?.reason || "请重新预览后重试。"}`,
    });
  }
  if (result?.outcome === "reverted") {
    return {
      type: "success",
      text: result.headShort ? `已创建撤销提交 ${result.headShort}。` : "已创建撤销提交。",
    };
  }
  if (result?.outcome === "conflict") {
    return {
      type: "error",
      text: "撤销产生了冲突；解决并暂存全部冲突文件后，在终端运行 git revert --continue 继续，或运行 git revert --abort 放弃。",
    };
  }
  if (result?.outcome === "empty") {
    return {
      type: "error",
      text: "这次撤销没有产生变更，Git 没有创建提交，也没有停在回滚状态。请刷新后检查当前分支、HEAD 与工作区；无需运行 git revert --skip。",
    };
  }
  if (result?.outcome === "stopped") {
    return {
      type: "error",
      text: "Git 停在回滚提交状态；请在终端运行 git revert --continue 完成，或运行 git revert --abort 放弃。",
    };
  }
  if (result?.outcome === "no-change") {
    return { type: "error", text: "没有创建新的撤销提交。" };
  }
  if (result?.outcome === "unconfirmed") {
    return {
      type: "error",
      text: String(result?.reason || "").trim() || "撤销已执行，但无法完整读取当前状态，结果无法确认。请刷新后检查当前分支、HEAD、工作区与冲突状态。",
      // 结果不可确认是一个需要用户核对的持久提醒，不能被普通的操作结束提示替换。
      unconfirmed: true,
    };
  }
  return withReason(
    { type: "error", text: String(result?.reason || "").trim() || GENERIC_GIT_FAILURE },
  );
}

/**
 * 交互式变基的反馈按 Git 的真实结局分开：成功（已核对改写后的顺序与说明）、冲突、
 * 停在变基状态（需要 --continue / --skip）、没有产生改写与普通失败。
 * 任何结局都不把 Git 的原始 stderr 透传到通知里，诊断只留在命令账本。
 */
export function rebaseNotice(result) {
  const execution = result?.execution;
  // 结构化原因（路径保护等）跟通知一起留在渲染层：顶部横幅与计划面共用同一个
  // 格式化函数，因此英文界面下外层说明会翻译，而路径逐字保留。
  const withReason = (notice) =>
    result?.reasonCode
      ? { ...notice, reasonCode: result.reasonCode, reasonParams: result.reasonParams || null, reasonFamily: "rebase" }
      : notice;
  if (execution?.rejected || result?.record?.rejected) {
    return withReason({
      type: "error",
      text: `${REJECTION_PREFIX}${execution?.userMessage || result?.record?.userMessage || result?.reason || "请重新预览后重试。"}`,
    });
  }
  if (result?.outcome === "rebased") {
    const count = result?.verification?.expected?.length;
    if (Number.isSafeInteger(count) && count > 0) {
      return {
        type: "success",
        text: count === 1 ? "已按计划改写 1 个提交。" : "已按计划改写 {count} 个提交。",
        params: count === 1 ? undefined : { count },
      };
    }
    return { type: "success", text: "已按计划改写提交。" };
  }
  if (result?.outcome === "conflict") {
    return {
      type: "error",
      text: "变基产生了冲突；Git 已停在变基状态并保留真实冲突文件。请在冲突面板解决并暂存冲突文件后，在终端运行 git rebase --continue 继续，或运行 git rebase --abort 放弃。",
    };
  }
  if (result?.outcome === "stopped") {
    return {
      type: "error",
      text: "Git 停在变基状态；请在终端运行 git rebase --continue 完成，或运行 git rebase --skip 跳过这个提交，或运行 git rebase --abort 放弃。",
    };
  }
  if (result?.outcome === "unchanged") {
    return { type: "error", text: "顺序与操作和原历史一致，Git 没有改写任何提交。" };
  }
  // 序列编辑器在 Git 接手后拒绝了这次改写：仓库没有改动，用户需要重新预览。
  if (result?.outcome === "refused") {
    return {
      type: "error",
      text: String(result?.reason || "").trim() || "Git 开始改写前发现分支或提交清单已经变化，已放弃这次变基；仓库未改动。请重新预览。",
    };
  }
  if (result?.outcome === "unconfirmed") {
    return {
      type: "error",
      text: String(result?.reason || "").trim() || "变基已执行，但无法完整读取当前状态，请刷新后检查当前分支、HEAD、工作区与冲突状态。",
      // 结果不可确认是一个需要用户核对的持久提醒，不能被普通的操作结束提示替换。
      unconfirmed: true,
    };
  }
  return withReason({ type: "error", text: String(result?.reason || "").trim() || GENERIC_GIT_FAILURE });
}

/** 「标记已处理」复用暂存逻辑，所以反馈也按暂存结果说。 */
export function conflictStageNotice(result) {
  const execution = result?.execution;
  if (execution?.ok) return { type: "success", text: "已标记为已处理。" };
  if (execution?.rejected) return { type: "error", text: `${REJECTION_PREFIX}${execution.userMessage || "请刷新工作区后重试。"}` };
  return { type: "error", text: "这个文件仍未标记为已处理，请查看命令账本中的诊断信息。" };
}

const EDITOR_NAMES = {
  system: "系统默认程序",
  vscode: "VS Code",
  idea: "IntelliJ IDEA",
  custom: "手选程序",
};

/**
 * Editor launches are not Git commands, but their feedback follows the same
 * rule: say what happened and what to do next. A successful fallback is still a
 * success, with the reason attached so a missing program is never silent.
 */
export function editorOpenNotice(result) {
  if (!result?.ok) {
    return {
      type: "error",
      text: String(result?.reason || "").trim() || "无法在编辑器中打开这个文件。",
    };
  }
  const name = EDITOR_NAMES[result.editor] || EDITOR_NAMES.system;
  if (result.lineExact && Number.isSafeInteger(result.line)) {
    return { type: "success", text: `已在 ${name} 中打开第 ${result.line} 行。` };
  }
  const reasons = [result.lineReason, result.fallbackReason].map((reason) => String(reason || "").trim()).filter(Boolean);
  const suffix = reasons.length ? `（${reasons.join(" ")}）` : "";
  return { type: "success", text: `已在 ${name} 中打开文件${suffix}。` };
}
