const issues = {
  local: "远程地址不可用，请检查分支菜单中的远程设置。",
  auth: "令牌无效或已过期，请重新授权。",
  denied: "无权访问此操作，请核对仓库授权和令牌权限。",
  missing: "找不到目标或没有读取权限，请在 GitHub 核对。",
  stale: "目标已变化，请刷新后重新预览。",
  blocked: "当前状态不允许此操作，请刷新并核对检查结果。",
  expired: "预览已过期，请重新预览。",
  branch: "请切换到有提交的来源分支，并选择不同的目标分支。",
  push: "当前分支与远端不同，请先同步分支。",
  signIn: "请先使用有相应权限的令牌连接。",
  limit: "已达到 GitHub 请求限制，请稍后刷新。",
  network: "无法连接 GitHub，请检查网络后重试。",
  timeout: "GitHub 响应超时，请稍后刷新。",
  uncertain: "没有收到写入结果，请先在 GitHub 核对，避免重复操作。",
  invalid: "请求未通过校验，请核对分支、标题及现有 PR。",
  incomplete: "GitHub 返回的信息不完整，请在网页核对。",
  large: "响应过大，请在 GitHub 网页查看。",
  session: "仓库或连接已变化，请重新连接。",
};

export const githubProblem = code => issues[code] || "操作未完成，请重新打开 GitHub 协作。";

const states = {
  clean: "可合并", dirty: "存在冲突", blocked: "尚未满足合并要求", behind: "需要更新分支",
  unstable: "检查未全部通过", draft: "草稿", merged: "已合并", closed: "已关闭", has_hooks: "需要服务器检查",
  queued: "排队中", waiting: "等待批准", in_progress: "运行中", completed: "已完成", pending: "等待中",
  success: "成功", failure: "失败", cancelled: "已取消", skipped: "已跳过", timed_out: "已超时",
  neutral: "中性", action_required: "需要操作", startup_failure: "启动失败", stale: "状态已过期",
};

export const githubState = code => states[code] || "状态待确认";
