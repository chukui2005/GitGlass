import { githubProblem } from './github-labels.js'
import { githubActions } from './github-actions.js'
import { getActiveLanguage, t } from './i18n.js'

// User-facing labels. Git commands, paths and SHAs stay verbatim; these map the
// internal English intents to the wording shown in the ledger UI. The English
// UI reuses the internal intent text (it is already human-readable) and only
// translates the fallback labels.
const intentText = {
  'Check GitHub remote': '核对 GitHub 远程',
  'Confirm GitHub action': '确认 GitHub 操作',
  'Create pull request': githubActions.create,
  'Merge pull request': githubActions.merge,
  'Rerun failed jobs': githubActions.rerun,
  'Search code changes': '搜索代码变更',
  'Read task checkpoint': '核对任务检查点',
  'Resolve image comparison': '核对图片版本',
  'Read image blob': '读取图片内容',
  'Read file restore source': '读取历史文件内容',
  'Check file restore target': '核对恢复目标',
  'Hold HEAD for file restore': '恢复文件前锁定当前提交',
  'Restore file from history': '从历史恢复文件',
  'Read conflict HEAD': '核对冲突所在提交',
  'Read conflict stages': '核对冲突索引',
  'Check conflict attributes': '核对冲突文件属性',
  'Read conflict side': '读取冲突版本',
  'Write conflict result': '写入冲突处理结果',
  'Resolve branch comparison tips': '核对分支比较端点',
  'Count branch-only commits': '统计分支独有提交',
  'List branch comparison files': '列出分支差异文件',
  'Read branch comparison patch': '读取分支文件差异',
  'Verify recovery commits': '核对恢复涉及的提交',
  'Verify original rebase branch': '核对变基前分支',
  'Read recovery changes': '读取待恢复的改动',
  'Verify recovery index': '核对恢复前的索引',
  'Recheck recovery HEAD': '再次核对恢复起点',
  'Check local paths before replay': '核对重放前的本地路径',
  'List recovery reset paths': '列出中止时恢复的路径',
  'List pending replay paths': '列出后续提交涉及的路径',
  'Verify recovery conflicts': '核对恢复后的冲突',
  'Verify recovery result': '核对恢复结果',
  'Validate operation recovery': '校验恢复操作',
  'Continue cherry-pick': '继续遴选',
  'Skip cherry-pick': '跳过遴选',
  'Abort cherry-pick': '中止遴选',
  'Continue rebase': '继续变基',
  'Skip rebase': '跳过当前变基提交',
  'Abort rebase': '中止变基',
  'Start interactive rebase': '开始交互式变基',
  'Revert commit': '撤销提交',
  'Read merge prediction HEAD': '读取待检提交',
  'Read merge prediction branches': '读取待检分支',
  'Check merge ancestry': '查找共同祖先',
  'Locate merge objects': '定位本地对象',
  'Create temporary merge object store': '准备临时合并目录',
  'Predict merge conflicts': '预估合并冲突',
  'Inspect local Git LFS files': '检查本地大文件',
  'Read indexed submodules': '读取子模块索引',
  'Read checked out submodule commit': '核对子模块提交',
  'Check submodule changes': '检查子模块改动',
  'Resolve bisection commit': '核对二分提交',
  'Check bisection range': '核对排查范围',
  'Rank remaining bisection commits': '计算二分候选',
  'Read bisection commit subject': '读取排查提交摘要',
  'Inspect bisection checkout': '检查候选文件',
  'Create bisection worktree': '创建隔离工作树',
  'Switch bisection commit': '切换待测提交',
  'Record bisection result': '记录二分结果',
  'Remove bisection worktree': '移除隔离工作树',
  'Finish bisection': '结束二分排查',
  'Review bisection': '核对二分排查',
  'List worktrees': '读取工作树清单',
  'Verify worktree location': '核实工作树位置',
  'Read worktree branches': '读取工作树分支',
  'Check worktree branch name': '检查工作树分支名',
  'Verify worktree branch': '核实工作树分支',
  'Verify worktree start': '核实工作树起点',
  'Create worktree and branch': '新建分支和工作树',
  'Check out branch in worktree': '在新工作树中检出分支',
  'Verify worktree HEAD': '核实工作树 HEAD',
  'Verify worktree commit': '核实工作树提交',
  'Check worktree index': '检查工作树索引',
  'Check worktree attributes': '检查工作树文件属性',
  'Verify worktree file contents': '核实工作树文件内容',
  'Check worktree for local data': '检查工作树本地改动',
  'Manage worktrees': '管理工作树',
  'Lock worktree': '锁定工作树',
  'Unlock worktree': '解锁工作树',
  'Remove worktree': '移除工作树',
  'Resolve repository root': '定位仓库根目录',
  'Read created commit hash': '读取新提交哈希',
  'Read current branch': '读取当前分支',
  'Read working tree status': '读取工作区状态',
  'Read staged overview': '读取暂存总览',
  'Check untracked file for preview': '核对未跟踪文件',
  'Read file diff': '读取文件差异',
  'Read index entry mode': '核对索引文件类型',
  'Read HEAD for staged diff': '核对已暂存差异的基准提交',
  'Read hunk patch': '读取块补丁',
  'Read diff': '读取文件差异',
  'Stage file': '暂存文件',
  'Unstage file': '取消暂存文件',
  'Stage diff hunk': '暂存此块',
  'Unstage diff hunk': '取消暂存此块',
  'Stage diff lines': '暂存所选行',
  'Unstage diff lines': '取消暂存所选行',
  'Apply line patch to temporary index': '校验临时索引',
  'Read index entries': '读取索引条目',
  'Read index blob': '读取索引内容',
  'Resolve Git index path': '定位 Git 索引',
  'Read object format': '读取对象格式',
  'Rebuild temporary index cache': '重建临时索引缓存',
  'Stage all changes': '暂存全部改动',
  'Stage selected files': '暂存所选文件',
  'Unstage all changes': '取消全部暂存',
  'Create commit': '创建提交',
  'Read local branches': '读取本地分支',
  'Read recent commits': '读取提交历史',
  'Read Git refs': '读取 Git 引用',
  'Read HEAD reference': '读取 HEAD 引用',
  'Read HEAD commit': '读取 HEAD 提交',
  'List remotes for default branch aliases': '读取远程默认分支别名',
  'Read remote default branch': '读取远程默认分支',
  'Resolve remote default branch target': '解析远程默认分支目标',
  'Read commit by ID': '按提交 ID 读取',
  'Validate history query': '校验历史筛选条件',
  'Verify tracked history query file': '校验历史筛选文件',
  'Query commit history': '查询提交历史',
  'Verify history commit': '校验提交存在',
  'Verify tracked history file': '校验文件是否被跟踪',
  'Read commit detail and statistics': '读取提交详情',
  'Read commit changed files': '读取提交改动文件',
  'Read commit diff': '读取提交差异',
  'Compare commits': '比较两次提交',
  'Read file history': '读取文件历史',
  'Read historical file diff': '读取文件历史差异',
  'Verify historical file': '校验历史文件版本',
  'Read historical file header': '读取历史文件内容',
  'Read file blame': '读取逐行历史',
  'List remotes': '读取远程列表',
  'Read branch upstream': '读取分支上游',
  'Read remote URL': '读取远程地址',
  'Read ahead and behind counts': '读取领先与落后计数',
  'Fetch remote': '获取远程更新',
  'Push branch safely': '安全推送分支',
  'Pull with fast-forward only': '仅快进式拉取',
  'Validate branch name': '校验分支名',
  'Validate branch name for deletion': '校验待删除分支名',
  'Create and switch branch': '创建并切换分支',
  'Switch branch': '切换分支',
  'Check fast-forward safety': '检查快进安全性',
  'Check tracked file for discard': '检查丢弃文件是否被跟踪',
  'Read discard diff summary': '读取丢弃差异摘要',
  'Discard unstaged file changes': '丢弃未暂存改动',
  'Check local branch exists': '检查本地分支是否存在',
  'Check branch merged into current HEAD': '检查分支是否已合并',
  'Delete merged local branch': '删除已合并分支',
  'Read recovery reflog': '读取恢复记录',
  'Validate rescue branch name': '校验救援分支名',
  'Verify rescue commit': '验证救援提交',
  'Check rescue branch does not exist': '检查救援分支是否已存在',
  'Create reflog rescue branch': '创建救援分支',
  // v0.6.11 PR 1：Stash
  'List stashes': '读取 Stash 列表',
  'Save stash': '保存 Stash',
  'Apply stash': '应用 Stash',
  'Read unmerged paths': '读取未合并项',
  'Check HEAD for stash': '检查是否有提交',
  // v0.6.11 PR 2：合并与冲突
  'Read unmerged index': '读取未合并索引',
  'Read merge target ref': '读取待合并引用',
  'Validate merge target ref': '校验待合并引用',
  'Read HEAD for merge': '读取合并起点',
  'Read HEAD for abort': '读取中止前提交',
  'Read HEAD after merge': '读取合并后提交',
  'Read merge commit parents': '读取合并提交父提交',
  'Merge branch': '合并分支',
  'Continue merge': '继续合并',
  'Abort merge': '中止合并',
  'Run merge tool': '运行合并工具',
  // 遴选单个提交（cherry-pick）
  'Read HEAD for cherry-pick': '读取遴选起点',
  'Read cherry-pick target commit': '读取遴选目标提交',
  'Read cherry-pick commit metadata': '读取遴选提交信息',
  'Read cherry-pick commit files': '读取遴选提交改动文件',
  'Check ignored files for cherry-pick': '检查遴选会覆盖的被忽略文件',
  'Simulate cherry-pick target tree': '计算遴选的实际目标路径',
  'Read cherry-pick target paths': '读取遴选的实际目标路径',
  'Check cherry-pick commit in branch history': '检查提交是否已在当前分支历史',
  'Read HEAD after cherry-pick': '读取遴选后的提交',
  'Read cherry-pick commit parents': '读取遴选提交父提交',
  'Cherry-pick commit': '遴选提交',
}

export function intentLabel(record) {
  const known = record?.intent && Object.prototype.hasOwnProperty.call(intentText, record.intent)
  if (getActiveLanguage() === 'en-US' && known) return record.intent
  const mapped = known ? intentText[record.intent] : ''
  return mapped || t(record?.source === 'background' ? '系统读取' : '用户执行')
}

// 账本“命令结果”的展示层格式化。Git 的结构化格式（如 --pretty=format:%B%x1e%an%x1f%ae）
// 用 0x1e 记录分隔符和 0x1f 单元分隔符分隔字段，直接渲染会变成不可读的方框。
// 这里只在展示时转换；命令记录中的原始 stdout 仍原样保留，审计不受影响。
export function formatLedgerOutput(value) {
  if (typeof value !== 'string' || !value) return ''
  // Matching control characters is this function's whole job; the rule exists to
  // stop them appearing in ordinary patterns, so it is disabled for the block.
  /* eslint-disable no-control-regex */
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\u001e/g, '\n') // 记录分隔符 → 换行
    .replace(/\u0000/g, '\n') // -z 输出中的 NUL 分隔 → 换行
    .replace(/\u001f/g, ' · ') // 单元分隔符 → 可读分隔符
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001d\u007f]/g, '') // 其余控制字符
    .replace(/\ufffd/g, '') // 无效 UTF-8 解码出的替代方框
    .replace(/\n{3,}/g, '\n\n')
    // 只裁掉首尾空行；porcelain 状态码前导空格是有意义的数据，不能 trim 掉。
    .replace(/^\n+|\n+$/g, '')
  /* eslint-enable no-control-regex */
}

export function recordTypeLabel(source) {
  return t(source === 'background' ? '系统读取' : '用户执行')
}

const recoveryCommands = new Set([
  'Continue cherry-pick', 'Skip cherry-pick', 'Abort cherry-pick',
  'Continue rebase', 'Skip rebase', 'Abort rebase',
])
const recoveryIntents = new Set([
  ...recoveryCommands, 'Validate operation recovery', 'Write conflict result',
  'Merge branch', 'Continue merge', 'Abort merge', 'Run merge tool', 'Apply stash',
  'Cherry-pick commit', 'Start interactive rebase', 'Revert commit',
])

export const recoveryCommand = record => recoveryCommands.has(record.intent)
export const localFileWrite = record => record.intent === 'Write conflict result' || record.intent === 'Restore file from history'

// Records explain previous attempts. Only the current worktree may provide
// a destination, and navigation carries no arguments from the old command.
export function recoveryGuide(record, context) {
  if (!context?.repo || record.source !== 'user' || record.cwd !== context.repo) return null
  if (!recoveryIntents.has(record.intent) && !(context.active && record.intent === 'Stage file')) return null
  if (!context.active) return {
    navigate: false, label: '刷新工作区状态',
    text: '这是历史记录。刷新工作区可核对当前操作和索引。',
  }
  return {
    navigate: true, label: context.conflicts ? '查看当前冲突' : '查看待处理操作',
    text: context.conflicts ? '当前工作树仍有冲突。核对文件并暂存解决结果。'
      : '当前工作树有待处理操作。请回到工作区核对最新状态。',
  }
}

function incompleteRead(record) {
  return !record.timedOut && (record.stoppedAtLimit ||
    (record.outputTruncated && (record.intent === 'Search code changes' || (record.intent === 'Query commit history' && record.ok))))
}

export function recordStatus(record) {
  if (!record) return { tone: 'good', label: t('尚无记录') }
  if (record.rejected) return { tone: 'bad', label: t('已拒绝') }
  if (record.uncertain) return {
    tone: 'warn', label: t('结果待核实'),
    hint: record.provider === 'github' ? t(githubProblem('uncertain')) : '',
  }
  if (incompleteRead(record)) return { tone: 'warn', label: t('结果不完整') }
  if (record.ok === false) return { tone: 'bad', label: t('失败') }
  if (record.stderr) return { tone: 'warn', label: t('警告') }
  return { tone: 'good', label: t('成功') }
}

export function recordStatusLabel(record) {
  return recordStatus(record).label
}

export function glanceSummary(record) {
  return record ? t('最近：{intent} · {status}', { intent: intentLabel(record), status: recordStatusLabel(record) }) : t('尚无命令记录')
}

// 收起态摘要独立于展开面板的筛选状态：只要有用户操作，折叠条就显示最近一条用户操作；
// 还没有用户操作时，才回退到最近的系统读取。否则「先切到系统读取 → 收起 → 暂存一个文件」
// 会让刚完成的暂存被后台读取顶掉（0.7 验收反馈）。
export function ledgerGlanceRecord(records) {
  const all = Array.isArray(records) ? records : []
  return all.find((record) => record?.source === 'user') || all[0] || null
}

// 账本第二行的“耗时”：只从记录自身的 startedAt/endedAt 计算，读不到时间就返回空串，
// 由调用方退回显示时钟时间，绝不编造一个数字。
export function recordDurationLabel(record) {
  const started = Date.parse(record?.startedAt || '')
  const ended = Date.parse(record?.endedAt || '')
  if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started) return ''
  const milliseconds = ended - started
  if (milliseconds < 1000) return `${milliseconds}ms`
  const seconds = milliseconds / 1000
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}m${Math.round(seconds % 60)}s`
}

export function countBySource(records) {
  return {
    user: records.filter((record) => record.source === 'user').length,
    background: records.filter((record) => record.source === 'background').length,
  }
}

export function filterLedgerRecords(records, filter, focusedOperationId = null) {
  const byFilter = filter === 'all'
    ? records
    : records.filter((record) => record.source === filter)

  if (filter !== 'user' || !focusedOperationId) return byFilter

  const focused = byFilter.filter((record) => record.operationId === focusedOperationId)
  return focused.length ? focused : byFilter
}

export function groupBackgroundRecords(records) {
  const groups = []
  const byCycle = new Map()

  for (const record of records) {
    const cycleId = record.refreshCycleId
    if (!cycleId) {
      groups.push({ type: 'entry', record })
      continue
    }

    if (!byCycle.has(cycleId)) {
      const group = { type: 'refresh', id: cycleId, records: [] }
      byCycle.set(cycleId, group)
      groups.push(group)
    }
    byCycle.get(cycleId).records.push(record)
  }

  return groups
}

// 字段值比较：命令记录里只有字符串、数字、布尔与 argv 这类字符串数组。
function sameFieldValue(left, right) {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => item === right[index])
  }
  return false
}

function sameRecord(left, right) {
  const keys = Object.keys(right)
  if (keys.length !== Object.keys(left).length) return false
  return keys.every((key) => sameFieldValue(left[key], right[key]))
}

/**
 * 账本刷新时复用「内容没变」的记录对象。
 *
 * 每次 `getLedger()` 都会从 IPC 收到一整套新对象，但账本上限 300 条、一次刷新通常只多出
 * 一两条新记录：如果整列都换身份，`React.memo` 就救不了任何一条，300 条记录每次自动刷新
 * 都要全部重渲染。这里按 `id` 找回上一份对象，字段逐个比较，没变就复用旧对象。
 *
 * @param {Array<Record<string, unknown>> | null | undefined} previous 上一份记录
 * @param {Array<Record<string, unknown>>} next 新收到的记录
 * @returns {Array<Record<string, unknown>>} 尽量复用旧对象的新数组
 */
export function reuseUnchangedRecords(previous, next) {
  if (!Array.isArray(next)) return []
  if (!Array.isArray(previous) || !previous.length) return next
  const byId = new Map()
  for (const record of previous) {
    if (record?.id !== undefined) byId.set(record.id, record)
  }
  if (!byId.size) return next
  return next.map((record) => {
    const existing = byId.get(record?.id)
    return existing && sameRecord(existing, record) ? existing : record
  })
}


// Retain grouping only for records still in the bounded main-process ledger.
// A separate, ever-growing id map would outlive evicted records.
export function refreshedRecords(previous, next, cycle) {
  const cycles = new Map(previous.map(record => [record.id, record.refreshCycleId]))
  return reuseUnchangedRecords(previous, next.map(record => {
    const id = cycles.get(record.id) || (record.source === 'background' && cycle)
    return id ? { ...record, refreshCycleId: id } : record
  }))
}

// 只输出固定词表与数值。命令参数、意图、仓库路径、输出和异常文本均可能含私人数据。
const shareableVerbs = new Set([
  'add', 'apply', 'branch', 'checkout', 'cherry-pick', 'clone', 'commit', 'diff',
  'fetch', 'log', 'merge', 'pull', 'push', 'rebase', 'remote', 'restore', 'revert',
  'show', 'stash', 'status', 'switch', 'reset', 'rev-parse', 'reflog', 'worktree',
])

export function redactedLedgerSummary(record) {
  const args = Array.isArray(record.argv) ? record.argv : []
  const verb = args[0] === 'git' ? args[1] : args[0]
  const duration = recordDurationLabel(record)
  return [
    record.rejected ? t('本地校验') : localFileWrite(record) ? t('写入工作区文件')
      : record.provider === 'github' ? 'GitHub' : shareableVerbs.has(verb) ? 'git ' + verb : 'Git',
    recordTypeLabel(record.source),
    recordStatusLabel(record),
    Number.isSafeInteger(record.exitCode) && t('退出码 {code}', { code: record.exitCode }),
    duration && t('耗时 {duration}', { duration }),
  ].filter(Boolean).join(' · ')
}
