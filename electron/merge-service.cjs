// 合并与冲突（v0.6.11 PR 2）。
//
// 两条互相独立的事实贯穿这个模块：
//   1. 「有没有冲突」只看 Git 的真实索引（`git ls-files -u -z`）。stash apply 也可能
//      制造索引冲突，此时没有 MERGE_HEAD，冲突照样要能看、能解决。
//   2. 「是不是正在合并」只看 git 目录里的 MERGE_HEAD 标记。只有它为真时，「继续合并」
//      与「中止合并」才可用。
// 渲染层只能传完整引用（refs/heads/…、refs/remotes/…、refs/tags/…）、仓库相对路径与
// 已经预览过的 operationId；argv 全部由这里构造，执行前重新读取真实状态。
const fs = require('node:fs')
const path = require('node:path')
const { resolveGitDirectory, isRepositoryRelativePath } = require('./repository-service.cjs')
const { OperationRecovery } = require('./operation-recovery.cjs')

// 合并工具是人手动操作的窗口：给它一段专用的宽裕时限，而不是本地命令的 60 秒。
const MERGETOOL_TIMEOUT_MS = 30 * 60_000
// 只接受完整引用；短名可能同时是分支与标签，无法唯一指向一个对象。
const MERGE_REF_PREFIXES = ['refs/heads/', 'refs/remotes/', 'refs/tags/']
// eslint-disable-next-line no-control-regex -- 拒绝控制字符正是这里的职责
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/
// ref 规则里非法、且不会作为普通文件名字符出现的部分（`--branch` 之外的完整引用）。
const INVALID_REF_CHARACTERS = /[\s~^:?*[\]\\]/
const SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

const MERGE_INTENT = 'Merge branch'
const CONTINUE_INTENT = 'Continue merge'
const ABORT_INTENT = 'Abort merge'
const MERGETOOL_INTENT = 'Run merge tool'

// 固定 argv：合并从不启动编辑器（--no-edit），也从不接受渲染层传来的参数。
// `git merge --continue` 不接受任何附加参数（`--no-edit` 会被 Git 拒绝），而它本身会打开
// 编辑器，所以「继续」复用 Git 自己的合并提交信息：MERGE_HEAD 存在时 `git commit --no-edit`
// 会原样使用 .git/MERGE_MSG。`--cleanup=strip` 是 `--no-edit` 的必要补充：不加它 Git 按
// `cleanup=whitespace` 处理，会把 MERGE_MSG 里的 `# Conflicts:` 注释行写进提交说明。
const CONTINUE_ARGV = ['commit', '--no-edit', '--cleanup=strip']
const ABORT_ARGV = ['merge', '--abort']

/**
 * 合并的固定 argv。两个参数各有理由：
 *
 * - `--no-edit`：合并从不启动编辑器。
 * - `--no-overwrite-ignore`：Git 默认是 `--overwrite-ignore`，快进合并会**静默覆盖**工作区里
 *   被忽略的同名文件（`git status` 看不见它，所以「工作区干净」也挡不住）。那是一个用户从未
 *   提交、GitGlass 也从未展示过的文件，却被一次合并无声替换。加上这个开关后 Git 会拒绝并
 *   保持 HEAD 与文件不变，真实 Git 回归在 `tests/integration/merge.integration.test.cjs` 里
 *   用一对相同的仓库对比证明开关确实起作用。
 *
 * @param {string} ref 完整引用（`refs/heads/…` / `refs/remotes/…` / `refs/tags/…`）
 * @returns {string[]}
 */
function mergeArgv(ref) { return ['merge', '--no-edit', '--no-overwrite-ignore', '--', ref] }
function mergetoolArgv(filePath) { return ['mergetool', '--no-prompt', '--', filePath] }

/**
 * 完整引用的结构校验（Git 的 `check-ref-format` 仍是最终权威）。
 * @param {unknown} value
 * @returns {boolean}
 */
function isFullMergeRef(value) {
  if (typeof value !== 'string' || !value || value.length > 1024) return false
  if (CONTROL_CHARACTERS.test(value)) return false
  if (INVALID_REF_CHARACTERS.test(value)) return false
  if (value.includes('..') || value.includes('@{') || value.includes('//')) return false
  if (value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock')) return false
  const prefix = MERGE_REF_PREFIXES.find((candidate) => value.startsWith(candidate))
  if (!prefix) return false
  const rest = value.slice(prefix.length)
  if (!rest) return false
  return rest.split('/').every((segment) => segment.length > 0 && !segment.startsWith('.') && !segment.endsWith('.lock'))
}

/** @param {unknown} value */
function isCommitId(value) {
  return typeof value === 'string' && SHA_PATTERN.test(value)
}

/**
 * 从「哪几个 stage 有记录」推出 Git 的冲突代码。
 *
 * 1 = 共同祖先（base），2 = 当前分支（ours），3 = 待合并的一方（theirs）。重命名冲突会把
 * stage 2 / stage 3 记在新路径下，所以同一个逻辑冲突会表现为「旧路径只有 stage 1 + 两个
 * 只有单侧 stage 的新路径」。表与 `git status` 的 DD/AU/UD/UA/DU/AA/UU 完全一致。
 *
 * @param {{ 1?: string, 2?: string, 3?: string } | null | undefined} stages
 * @returns {string}
 */
function conflictCode(stages) {
  const has = (stage) => Boolean(stages && stages[stage])
  if (has(1)) return has(2) ? (has(3) ? 'UU' : 'UD') : (has(3) ? 'DU' : 'DD')
  if (has(2)) return has(3) ? 'AA' : 'AU'
  if (has(3)) return 'UA'
  return ''
}

const CONFLICT_LABELS = {
  DD: '双方都删除',
  AU: '我们新增',
  UD: '他们删除',
  UA: '他们新增',
  DU: '我们删除',
  AA: '双方都新增',
  UU: '双方都修改',
}

/**
 * 解析 `git ls-files -u -z`。
 *
 * 每条记录是 `<mode> SP <object> SP <stage> TAB <path> NUL`；`-z` 让路径逐字节原样出现，
 * 因此路径里的空格、引号与中文都不会被转义。同一路径最多三条记录（stage 1/2/3）。
 * 解析不出来的记录直接跳过，绝不编造一个文件名。
 *
 * @param {unknown} raw
 * @returns {{ files: Array<{ path: string, code: string, label: string, stages: Record<string, string> }>, count: number }}
 */
function parseUnmergedIndex(raw) {
  /** @type {Map<string, Record<string, string>>} */
  const byPath = new Map()
  for (const record of String(raw ?? '').split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    if (tab <= 0) continue
    const meta = record.slice(0, tab)
    const filePath = record.slice(tab + 1)
    if (!filePath || CONTROL_CHARACTERS.test(filePath)) continue
    const parts = meta.split(' ')
    if (parts.length !== 3) continue
    const [mode, object, stage] = parts
    if (!/^[0-7]{6}$/.test(mode) || !isCommitId(object) || !/^[123]$/.test(stage)) continue
    const stages = byPath.get(filePath) || {}
    stages[stage] = object.toLowerCase()
    byPath.set(filePath, stages)
  }
  const files = [...byPath.entries()]
    // 码位顺序而不是 localeCompare：列表顺序不能随 ICU / 系统语言变化。
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([filePath, stages]) => {
      const code = conflictCode(stages)
      return { path: filePath, code, label: CONFLICT_LABELS[code] || '未合并', stages }
    })
  return { files, count: files.length }
}

/**
 * 合并请求只表达「合并哪个完整引用」。
 * @param {unknown} input
 * @returns {{ ok: boolean, reason: string, ref: string }}
 */
function normalizeMergeRequest(input) {
  const invalid = (reason) => ({ ok: false, reason, ref: '' })
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid('缺少待合并的引用，请重新选择后再预览。')
  const candidate = /** @type {{ ref?: unknown }} */ (input)
  if (Object.keys(candidate).some((key) => key !== 'ref')) return invalid('合并请求包含不支持的内容，请重新选择后再预览。')
  const ref = candidate.ref
  if (typeof ref === 'string' && (ref.length > 1024 || CONTROL_CHARACTERS.test(ref))) return invalid('待合并的引用无效，请重新选择后再预览。')
  if (!isFullMergeRef(ref)) return invalid('待合并的引用必须是完整引用（refs/heads/…、refs/remotes/… 或 refs/tags/…）。')
  return { ok: true, reason: '', ref: /** @type {string} */ (ref) }
}

/**
 * 合并工具请求只表达「当前仓库里哪一个冲突文件」。
 * @param {unknown} input
 * @returns {{ ok: boolean, reason: string, path: string }}
 */
function normalizeMergetoolRequest(input) {
  const invalid = (reason) => ({ ok: false, reason, path: '' })
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid('缺少要处理的冲突文件，请重新选择后再预览。')
  const candidate = /** @type {{ path?: unknown }} */ (input)
  if (Object.keys(candidate).some((key) => key !== 'path')) return invalid('合并工具请求包含不支持的内容，请重新选择后再预览。')
  if (!isRepositoryRelativePath(candidate.path)) return invalid('文件路径必须是当前仓库中的相对路径。')
  return { ok: true, reason: '', path: /** @type {string} */ (candidate.path) }
}

/**
 * 「继续 / 中止 / 合并工具」是否可用。索引读不出来时一律不可用：宁可让用户刷新，
 * 也不用一份不完整的索引去决定能不能写仓库。
 *
 * @param {{ mergeInProgress?: unknown, unmergedCount?: unknown, readable?: unknown }} [facts]
 * @returns {{ continue: boolean, abort: boolean, mergetool: boolean }}
 */
function mergeAvailability(facts = {}) {
  const readable = facts.readable === true
  const merging = facts.mergeInProgress === true
  const unmerged = typeof facts.unmergedCount === 'number' && Number.isSafeInteger(facts.unmergedCount) ? facts.unmergedCount : 0
  return {
    continue: readable && merging && unmerged === 0,
    abort: readable && merging,
    mergetool: readable && unmerged > 0,
  }
}

const PREVIEW_EXPIRED = '这份预览已过期，请重新预览后再执行。'

/**
 * 预览是否仍然成立：仓库、分支、HEAD、引用与目标提交都必须与预览时一致，工作区
 * 必须仍然干净，且不能有别的 Git 操作插进来。
 *
 * @param {{ repo?: string, branch?: string, head?: string, ref?: string, target?: string } | null | undefined} snapshot
 * @param {{ repo?: string, branch?: string, head?: string, ref?: string, target?: string, clean?: boolean, operation?: string | null } | null | undefined} current
 * @returns {string} 空字符串表示仍然成立，否则是中文原因。
 */
function describeStaleMerge(snapshot, current) {
  if (!snapshot || !current) return PREVIEW_EXPIRED
  if (snapshot.repo !== current.repo) return '预览后切换了仓库，请重新预览这次合并。'
  if (snapshot.ref !== current.ref) return '待合并的引用与预览时不一致，请重新预览这次合并。'
  if (current.operation) return '仓库在预览后进入了其他 Git 操作，请先完成或中止后重新预览。'
  if (current.clean !== true) return '工作区在预览后出现了改动，请先处理后再重新预览。'
  if (snapshot.branch !== current.branch) return '当前分支在预览后发生了变化，请重新预览这次合并。'
  if (snapshot.head !== current.head) return '当前分支的提交在预览后发生了变化，请重新预览这次合并。'
  if (snapshot.target !== current.target) return '待合并的引用在预览后移动了，请重新预览这次合并。'
  return ''
}

/**
 * 中止的预览是否仍然成立：仓库、分支、HEAD 与 MERGE_HEAD 四项都必须与预览时一致。
 *
 * 四项缺一不可。只看「现在还在合并」是不够的：两个克隆可以同时停在同一个合并目标上，
 * 分支名、HEAD 与 MERGE_HEAD 都可能一模一样，而 `git merge --abort` 作用的是**当前打开的
 * 仓库**。不核对仓库路径，在 A 里预览、切到 B 再确认，就会把 B 的合并中止掉。
 *
 * @param {{ repo?: string, branch?: string, head?: string, mergeHead?: string } | null | undefined} snapshot
 * @param {{ repo?: string, branch?: string, head?: string, mergeHead?: string } | null | undefined} current
 * @returns {string} 空字符串表示仍然成立，否则是中文原因。
 */
function describeStaleAbort(snapshot, current) {
  if (!snapshot || !current) return PREVIEW_EXPIRED
  if (snapshot.repo !== current.repo) return '预览后切换了仓库，请重新预览这次中止。'
  if (snapshot.branch !== current.branch) return '当前分支在预览后发生了变化，请重新预览这次中止。'
  if (snapshot.head !== current.head) return '当前分支的提交在预览后发生了变化，请重新预览这次中止。'
  if (snapshot.mergeHead !== current.mergeHead) return '这次合并的状态在预览后发生了变化，请重新预览中止。'
  return ''
}

/**
 * 由执行前后的真实状态判断这次合并的结局：冲突、失败、已是最新、快进、合并提交。
 * @param {{ before?: string, after?: string, parents?: string[], conflicted?: boolean, ok?: boolean }} facts
 * @returns {'conflict' | 'failed' | 'up-to-date' | 'fast-forward' | 'merged'}
 */
function classifyOutcome(facts = {}) {
  if (facts.conflicted) return 'conflict'
  if (facts.ok !== true) return 'failed'
  if (!facts.after || facts.after === facts.before) return 'up-to-date'
  if ((facts.parents || []).length > 1) return 'merged'
  return 'fast-forward'
}

const OUTCOME_REASONS = {
  conflict: '合并产生了冲突；请在冲突面板逐个解决后继续。',
  failed: '合并没有完成，请查看命令账本中的诊断信息。',
  'up-to-date': '',
  'fast-forward': '',
  merged: '',
}

class MergeService {
  /** @param {any} repository */
  constructor(repository) {
    this.repository = repository
    this.recovery = new OperationRecovery(repository)
  }

  get cwd() { return this.repository.cwd }
  get commands() { return this.repository.commands }

  run(argv, intent, source = 'background', operationId, cwd = this.cwd) {
    return this.commands.run({ argv, intent, source, operationId, cwd })
  }
  plan(argv, intent, operationId) { return this.repository.plan(argv, intent, operationId) }

  /** MERGE_HEAD 是唯一能证明「合并正在进行」的事实；stash apply 的冲突没有它。 */
  readMergeHead(cwd = this.cwd) {
    const gitDirectory = resolveGitDirectory(cwd)
    if (!gitDirectory || this.repository.operationInProgress(cwd) === 'ambiguous') return { inProgress: false, commit: '' }
    try {
      const raw = fs.readFileSync(path.join(gitDirectory, 'MERGE_HEAD'), 'utf8')
      const commit = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] || ''
      return { inProgress: true, commit: isCommitId(commit) ? commit.toLowerCase() : '' }
    } catch {
      return { inProgress: false, commit: '' }
    }
  }

  /** 真实索引里的未合并文件。截断或失败都如实上报，调用方据此决定能不能写。 */
  async unmergedIndex(cwd = this.cwd) {
    const record = await this.run(['ls-files', '-u', '-z'], 'Read unmerged index', 'background', undefined, cwd)
    const truncated = record.outputTruncated === true
    const parsed = parseUnmergedIndex(record.stdout)
    return { ok: record.ok && !truncated, record, files: parsed.files, count: parsed.count, truncated }
  }

  /** 当前分支的提交；合并预览与执行前后都要用同一个读取。 */
  async readHead(intent = 'Read HEAD for merge', cwd = this.cwd) {
    const record = await this.run(['rev-parse', '--verify', '--quiet', 'HEAD'], intent, 'background', undefined, cwd)
    const commit = record.ok ? record.stdout.trim().toLowerCase() : ''
    const truncated = record.outputTruncated === true
    return { ok: record.ok && !truncated && isCommitId(commit), commit: isCommitId(commit) ? commit : '', truncated, record }
  }

  /** 完整引用解析到提交（附注标签会被 `^{commit}` 剥到提交）。 */
  async resolveRef(ref, intent = 'Read merge target ref', cwd = this.cwd) {
    const record = await this.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], intent, 'background', undefined, cwd)
    const commit = record.ok ? record.stdout.trim().toLowerCase() : ''
    const truncated = record.outputTruncated === true
    return { ok: record.ok && !truncated && isCommitId(commit), commit: isCommitId(commit) ? commit : '', truncated, record }
  }

  /**
   * 冲突视图的唯一读取：未合并索引 + 合并状态。
   * 与谁制造了冲突无关（合并、stash apply、外部终端都一样）。
   */
  async conflicts(cwd = this.cwd) {
    const merge = this.readMergeHead(cwd)
    const operation = this.repository.operationInProgress(cwd)
    const index = await this.unmergedIndex(cwd)
    const recovery = await this.recovery.describe(cwd, operation, index)
    const availability = mergeAvailability({ readable: index.ok, mergeInProgress: merge.inProgress, unmergedCount: index.count })
    const reason = index.ok
      ? ''
      : index.truncated
        ? '未合并的文件超出可读取上限（输出被截断），无法给出完整冲突列表。请减少冲突文件后刷新。'
        : '无法读取未合并的文件。请刷新后重试；诊断信息已保留在命令账本。'
    return {
      ok: index.ok,
      files: index.files,
      unmergedCount: index.count,
      truncated: index.truncated,
      operation,
      recovery,
      mergeInProgress: merge.inProgress,
      mergeHead: merge.commit,
      availability,
      reason,
      record: index.record,
    }
  }

  /** 预览合并：只校验与规划，绝不执行。 */
  async prepareMerge(input, operationId) {
    const request = normalizeMergeRequest(input)
    if (!request.ok) return { ok: false, blocked: true, reason: request.reason, plan: null, preview: null }
    const repo = this.cwd
    const ref = request.ref
    const validation = await this.run(['check-ref-format', ref], 'Validate merge target ref', 'background', undefined, repo)
    if (!validation.ok) return { ok: false, blocked: true, reason: '待合并的引用不符合 Git ref 规则。', plan: null, preview: null, validation }
    const state = await this.repository.state(repo)
    if (!state.ok || state.records?.some((record) => !record.ok || record.outputTruncated)) return { ok: false, blocked: true, reason: state.error || '无法完整读取当前工作区状态，请刷新后重试。', plan: null, preview: null, state }
    if (state.operation) {
      return { ok: false, blocked: true, reason: operationReason(state.operation), plan: null, preview: null, state }
    }
    if (state.branch === 'DETACHED HEAD') {
      return { ok: false, blocked: true, reason: '当前处于分离 HEAD 状态，请先切回本地分支再合并。', plan: null, preview: null, state }
    }
    if (state.files.length) {
      return { ok: false, blocked: true, reason: '工作区存在未提交的变更。请先提交或暂存后再合并。', plan: null, preview: null, state }
    }
    if (state.branch && ref === `refs/heads/${state.branch}`) {
      return { ok: false, blocked: true, reason: '不能把当前分支合并到它自己。', plan: null, preview: null, state }
    }
    const head = await this.readHead(undefined, repo)
    if (!head.ok) {
      return {
        ok: false,
        blocked: true,
        reason: head.truncated ? '当前分支的提交读取被截断，无法确认合并起点。请刷新后重试。' : '无法读取当前分支的提交，请确认仓库仍有提交后重试。',
        plan: null,
        preview: null,
        state,
      }
    }
    const target = await this.resolveRef(ref, undefined, repo)
    if (!target.ok) {
      return {
        ok: false,
        blocked: true,
        reason: target.truncated ? '待合并的引用读取被截断，无法确认目标提交。请刷新后重试。' : '无法解析待合并的引用；请确认它仍然存在且指向提交。',
        plan: null,
        preview: null,
        state,
      }
    }
    if (repo !== this.cwd) return { ok: false, blocked: true, reason: PREVIEW_EXPIRED, plan: null, preview: null }
    const argv = mergeArgv(ref)
    const plan = this.plan(argv, MERGE_INTENT, operationId)
    const snapshot = { repo, branch: state.branch, head: head.commit, ref, target: target.commit }
    this.repository.rememberPreview(plan.operationId, { family: 'merge', argv, intent: MERGE_INTENT, snapshot, ref })
    return {
      ok: true,
      blocked: false,
      reason: '',
      plan,
      preview: {
        ref,
        branch: state.branch,
        head: head.commit,
        headShort: head.commit.slice(0, 7),
        target: target.commit,
        targetShort: target.commit.slice(0, 7),
      },
      state,
    }
  }

  /** 执行预览过的合并：先按快照复核真实状态，再让 Git 完成真正的合并。 */
  async executeMerge(input, operationId) {
    const request = normalizeMergeRequest(input)
    if (!request.ok) {
      const record = this.rejectMerge(['merge'], request.reason)
      return { ok: false, blocked: true, reason: request.reason, outcome: 'failed', execution: null, record, state: null, conflicts: null }
    }
    const ref = request.ref
    const preview = this.repository.takePreview(operationId, 'merge')
    if (!preview) {
      return { ok: false, blocked: true, reason: PREVIEW_EXPIRED, outcome: 'failed', execution: null, state: null, conflicts: null }
    }
    if (preview.ref !== ref) {
      const reason = '这次合并的目标与预览时不一致，请重新预览。'
      return { ok: false, blocked: true, reason, outcome: 'failed', execution: null, record: this.rejectMerge(mergeArgv(ref), reason), state: null, conflicts: null }
    }
    const repo = preview.snapshot.repo
    if (repo !== this.cwd) {
      const reason = describeStaleMerge(preview.snapshot, { repo: this.cwd })
      return { ok: false, blocked: true, reason, outcome: 'failed', execution: null, record: this.rejectMerge(preview.argv, reason), state: null, conflicts: null }
    }
    const current = await this.currentState(ref, repo)
    if (current.failure) {
      return { ok: false, blocked: true, reason: current.failure, outcome: 'failed', execution: null, record: this.rejectMerge(preview.argv, current.failure), state: current.state, conflicts: null }
    }
    const stale = describeStaleMerge(preview.snapshot, { ...current, repo: this.cwd })
    if (stale) {
      return { ok: false, blocked: true, reason: stale, outcome: 'failed', execution: null, record: this.rejectMerge(preview.argv, stale), state: current.state || null, conflicts: null }
    }
    const execution = await this.run(preview.argv, preview.intent, 'user', preview.operationId ?? operationId, repo)
    return this.finishOutcome({ execution, before: preview.snapshot.head, repo })
  }

  /** 继续合并：只有 MERGE_HEAD 存在且未合并索引为空时才允许。 */
  async continueMerge() {
    const repo = this.cwd
    const merge = this.readMergeHead(repo)
    if (!merge.inProgress) {
      const reason = '当前没有进行中的合并，无法继续。'
      return { ok: false, blocked: true, reason, execution: null, record: this.rejectMerge(CONTINUE_ARGV, reason), state: await this.repository.state(), conflicts: await this.conflicts() }
    }
    const index = await this.unmergedIndex(repo)
    if (!index.ok) {
      const reason = index.truncated
        ? '未合并的文件超出可读取上限（输出被截断），无法确认冲突是否全部解决。请减少冲突文件后重试。'
        : '无法读取未合并的文件，请刷新后重试。'
      return { ok: false, blocked: true, reason, execution: null, record: this.rejectMerge(CONTINUE_ARGV, reason), state: await this.repository.state(), conflicts: await this.conflicts() }
    }
    if (index.count > 0) {
      const reason = '仍有未解决的冲突文件，请全部解决并暂存后再继续合并。'
      return { ok: false, blocked: true, reason, execution: null, record: this.rejectMerge(CONTINUE_ARGV, reason), state: await this.repository.state(), conflicts: await this.conflicts() }
    }
    if (repo !== this.cwd || this.readMergeHead(repo).commit !== merge.commit) {
      const reason = '仓库或合并状态已改变，请刷新后再继续合并。'
      return { ok: false, blocked: true, reason, execution: null, record: this.rejectMerge(CONTINUE_ARGV, reason), state: null, conflicts: null }
    }
    const execution = await this.run(CONTINUE_ARGV, CONTINUE_INTENT, 'user', undefined, repo)
    const state = await this.repository.state(repo)
    const conflicts = await this.conflicts(repo)
    if (!execution.ok) {
      return { ok: false, blocked: false, reason: '继续合并没有完成，请查看命令账本中的诊断信息。', execution, state, conflicts }
    }
    return { ok: true, blocked: false, reason: '', execution, state, conflicts }
  }

  /** 中止的预览：说清影响范围（会回到合并前的 HEAD 与文件状态）。 */
  async prepareAbort(operationId) {
    const repo = this.cwd
    const merge = this.readMergeHead(repo)
    if (!merge.inProgress) return { ok: false, blocked: true, reason: '当前没有进行中的合并，无需中止。', plan: null, preview: null }
    const current = await this.abortFacts(repo)
    const { state, failure } = current
    if (failure) return { ok: false, blocked: true, reason: failure, plan: null, preview: null, state }
    const index = await this.unmergedIndex(repo)
    if (!index.ok) {
      return {
        ok: false,
        blocked: true,
        reason: index.truncated ? '未合并的文件超出可读取上限（输出被截断），无法确认中止影响范围。请减少冲突文件后重试。' : '无法读取未合并的文件，请刷新后重试。',
        plan: null,
        preview: null,
        state,
      }
    }
    const snapshot = { repo, branch: current.branch, head: current.head, mergeHead: merge.commit }
    const reason = describeStaleAbort(snapshot, { ...current, repo: this.cwd })
    if (reason) return { ok: false, blocked: true, reason, plan: null, preview: null, state }
    const plan = this.plan(ABORT_ARGV, ABORT_INTENT, operationId)
    this.repository.rememberPreview(plan.operationId, { family: 'merge-abort', argv: ABORT_ARGV, intent: ABORT_INTENT, snapshot })
    return {
      ok: true,
      blocked: false,
      reason: '',
      plan,
      preview: {
        branch: snapshot.branch,
        head: snapshot.head,
        headShort: snapshot.head.slice(0, 7),
        mergeHead: merge.commit,
        mergeHeadShort: merge.commit.slice(0, 7),
        unmergedCount: index.count,
      },
      state,
    }
  }

  /**
   * 中止前要复核的四项事实：仓库、分支、HEAD 与 MERGE_HEAD。
   * `failure` 非空表示某一项读不出来（失败或被截断）——此时终止写入并说明原因。
   */
  async abortFacts(repo) {
    const state = await this.repository.state(repo)
    if (!state.ok || state.records?.some((record) => !record.ok || record.outputTruncated)) {
      return { failure: state.error || '无法完整读取当前工作区状态，请刷新后重试。', repo, state, branch: '', head: '', mergeHead: '' }
    }
    const head = await this.readHead('Read HEAD for abort', repo)
    if (!head.ok) {
      const failure = head.truncated ? '当前分支的提交读取被截断，无法确认中止范围。请重试。' : '无法读取当前分支的提交，请刷新后重试。'
      return { failure, repo, state, branch: state.branch, head: '', mergeHead: '' }
    }
    const mergeHead = this.readMergeHead(repo).commit
    const failure = mergeHead ? '' : '合并已结束或无法确认合并目标，请刷新后重试。'
    return { failure, repo, state, branch: state.branch, head: head.commit, mergeHead }
  }

  async rejectAbort(reason) {
    const record = this.rejectMerge(ABORT_ARGV, reason)
    return { ok: false, blocked: true, reason, execution: null, record, state: await this.repository.state(), conflicts: await this.conflicts() }
  }

  /** 中止合并：预览过的 argv 只有 `git merge --abort`，执行前复核仓库、分支、HEAD 与 MERGE_HEAD。 */
  async executeAbort(operationId) {
    const preview = this.repository.takePreview(operationId, 'merge-abort')
    if (!preview) {
      return { ok: false, blocked: true, reason: PREVIEW_EXPIRED, execution: null, state: null, conflicts: null }
    }
    const repo = preview.snapshot.repo
    if (repo !== this.cwd) return this.rejectAbort(describeStaleAbort(preview.snapshot, { repo: this.cwd }))
    if (!this.readMergeHead(repo).inProgress) return this.rejectAbort('合并已经结束，无需中止。')
    const current = await this.abortFacts(repo)
    // 切库可能发生在上面的 Git 读取期间。最后复核当前仓库，执行也固定到预览目录。
    const stale = describeStaleAbort(preview.snapshot, { ...current, repo: this.cwd })
    if (current.failure || stale) return this.rejectAbort(current.failure || stale)
    const execution = await this.run(preview.argv, preview.intent, 'user', operationId, repo)
    const state = await this.repository.state(repo)
    const conflicts = await this.conflicts(repo)
    return {
      ok: execution.ok,
      blocked: false,
      reason: execution.ok ? '' : '中止合并没有完成，请查看命令账本中的诊断信息。',
      execution,
      state,
      conflicts,
    }
  }

  /** 合并工具的预览：只允许明确选中的、当前索引里确实未合并的那一个文件。 */
  async prepareMergetool(input, operationId) {
    const request = normalizeMergetoolRequest(input)
    if (!request.ok) return { ok: false, blocked: true, reason: request.reason, plan: null, path: '', file: null }
    const repo = this.cwd
    const index = await this.unmergedIndex(repo)
    if (!index.ok) {
      return {
        ok: false,
        blocked: true,
        reason: index.truncated ? '未合并的文件超出可读取上限（输出被截断），无法确认这个文件是否仍有冲突。' : '无法读取未合并的文件，请刷新后重试。',
        plan: null,
        path: request.path,
        file: null,
      }
    }
    if (repo !== this.cwd) return { ok: false, blocked: true, reason: PREVIEW_EXPIRED, plan: null, path: request.path, file: null }
    const file = index.files.find((entry) => entry.path === request.path)
    if (!file) return { ok: false, blocked: true, reason: '该文件已不在冲突列表中，请刷新后重试。', plan: null, path: request.path, file: null }
    const argv = mergetoolArgv(request.path)
    const plan = this.plan(argv, MERGETOOL_INTENT, operationId)
    this.repository.rememberPreview(plan.operationId, { family: 'mergetool', argv, intent: MERGETOOL_INTENT, path: request.path, repo })
    return { ok: true, blocked: false, reason: '', plan, path: request.path, file }
  }

  /** 执行合并工具：工具返回后重新核对索引，冲突列表始终来自真实索引。 */
  async executeMergetool(input, operationId) {
    const request = normalizeMergetoolRequest(input)
    if (!request.ok) {
      return { ok: false, blocked: true, reason: request.reason, execution: null, path: '', stillConflicted: false, state: null, conflicts: null }
    }
    const preview = this.repository.takePreview(operationId, 'mergetool')
    if (!preview) {
      return { ok: false, blocked: true, reason: PREVIEW_EXPIRED, execution: null, path: request.path, stillConflicted: false, state: null, conflicts: null }
    }
    if (preview.path !== request.path || preview.repo !== this.cwd) {
      const reason = '这个文件与预览时不一致，请重新预览。'
      return { ok: false, blocked: true, reason, execution: null, path: request.path, stillConflicted: false, state: null, conflicts: null }
    }
    const repo = preview.repo
    const before = await this.unmergedIndex(repo)
    if (!before.ok) {
      const reason = '无法读取未合并的文件，请刷新后重试。'
      return { ok: false, blocked: true, reason, execution: null, record: this.rejectMerge(preview.argv, reason, request.path), path: request.path, stillConflicted: false, state: null, conflicts: null }
    }
    if (!before.files.some((entry) => entry.path === request.path)) {
      const reason = '该文件已不在冲突列表中，请刷新后重试。'
      return { ok: false, blocked: true, reason, execution: null, record: this.rejectMerge(preview.argv, reason, request.path), path: request.path, stillConflicted: false, state: null, conflicts: null }
    }
    if (repo !== this.cwd) return { ok: false, blocked: true, reason: PREVIEW_EXPIRED, execution: null, path: request.path, stillConflicted: false, state: null, conflicts: null }
    // 人要在工具里操作，给足时间；超时仍由命令服务如实记录（timedOut + 中文说明）。
    // stdin 立即关闭：`git mergetool` 在找不到工具或工具没改文件时会打印
    // 「Hit return to start merge resolution tool」/「Was the merge successful [y/n]?」并
    // 等待输入，主进程不能因此挂到超时。
    const execution = await this.commands.run({ argv: preview.argv, intent: preview.intent, source: 'user', operationId, timeoutMs: MERGETOOL_TIMEOUT_MS, input: '', cwd: repo })
    const conflicts = await this.conflicts(repo)
    const stillConflicted = conflicts.files.some((entry) => entry.path === request.path)
    const state = await this.repository.state(repo)
    const reason = !execution.ok
      ? '合并工具没有正常完成；可以手动解决后标记已处理，或确认已配置可用的合并工具。'
      : stillConflicted
        ? '合并工具已退出，但该文件仍有冲突，请再次处理或手动解决。'
        : ''
    return { ok: execution.ok && !stillConflicted, blocked: false, reason, execution, path: request.path, stillConflicted, state, conflicts }
  }

  /**
   * 执行前的真实状态复核数据。`failure` 非空表示这次复核本身读不到完整事实。
   * @param {string} ref
   * @param {string} repo
   * @returns {Promise<{ failure: string, state: any, repo: string, branch: string, head: string, ref: string, target: string, clean: boolean, operation: string | null }>}
   */
  async currentState(ref, repo) {
    const state = await this.repository.state(repo)
    if (!state.ok || state.records?.some((record) => !record.ok || record.outputTruncated)) {
      return { failure: state.error || '无法完整读取当前工作区状态，请刷新后重试。', state, repo, branch: '', head: '', ref, target: '', clean: false, operation: null }
    }
    const head = await this.readHead(undefined, repo)
    if (!head.ok) {
      const failure = head.truncated ? '当前分支的提交读取被截断，无法确认合并起点。' : '无法读取当前分支的提交，请刷新后重试。'
      return { failure, state, repo, branch: state.branch, head: '', ref, target: '', clean: state.files.length === 0, operation: state.operation }
    }
    const target = await this.resolveRef(ref, undefined, repo)
    return {
      failure: '',
      state,
      repo,
      branch: state.branch,
      head: head.commit,
      ref,
      target: target.commit,
      clean: state.files.length === 0,
      operation: state.operation,
    }
  }

  /** 执行后的统一收尾：重新读取 HEAD、未合并索引与分支状态，并给出真实结局。 */
  async finishOutcome({ execution, before, repo }) {
    const state = await this.repository.state(repo)
    const conflicts = await this.conflicts(repo)
    const head = await this.readHead('Read HEAD after merge', repo)
    let parents = []
    if (execution.ok && head.ok && head.commit !== before) {
      const parentsRecord = await this.run(['rev-list', '--parents', '-n', '1', 'HEAD'], 'Read merge commit parents', 'background', undefined, repo)
      const line = parentsRecord.ok ? parentsRecord.stdout.trim() : ''
      parents = line ? line.split(/\s+/).slice(1) : []
    }
    const outcome = classifyOutcome({ before, after: head.commit, parents, conflicted: conflicts.unmergedCount > 0, ok: execution.ok })
    return {
      ok: outcome === 'up-to-date' || outcome === 'fast-forward' || outcome === 'merged',
      blocked: false,
      outcome,
      reason: OUTCOME_REASONS[outcome] || '',
      execution,
      state,
      conflicts,
    }
  }

  /** 本地拒绝也进账本：同一条意图，明确「未执行 Git 命令」，绝不伪装成执行失败。 */
  rejectMerge(argv, reason, target = '') {
    return this.commands.recordRejection({
      argv: Array.isArray(argv) ? argv : [],
      intent: MERGE_INTENT,
      source: 'user',
      cwd: this.cwd,
      stderr: reason,
      userMessage: reason,
      target,
    })
  }
}

function operationReason(kind) {
  if (kind === 'cherry-pick') return '遴选尚未结束。请先在工作区处理本次遴选，再进行合并。'
  if (kind === 'rebase') return '变基尚未结束。请先在工作区处理本次变基，再进行合并。'
  if (kind === 'merge') return '仓库正在进行合并。请先在冲突面板解决冲突后继续，或中止本次合并。'
  if (kind === 'am') return '正在应用补丁。请先在终端完成或中止 git am，再进行合并。'
  if (kind === 'revert') return '正在撤销提交。请先在终端完成或中止 git revert，再进行合并。'
  if (kind === 'ambiguous') return '检测到多个操作标记。请在终端运行 git status 核对现场，暂不执行恢复操作。'
  return '无法完整核实当前操作。请先在终端运行 git status，核对后再处理。'
}

module.exports = {
  MergeService,
  parseUnmergedIndex,
  conflictCode,
  isFullMergeRef,
  normalizeMergeRequest,
  normalizeMergetoolRequest,
  mergeAvailability,
  describeStaleMerge,
  describeStaleAbort,
  classifyOutcome,
  mergeArgv,
  mergetoolArgv,
  CONTINUE_ARGV,
  ABORT_ARGV,
  MERGETOOL_TIMEOUT_MS,
  PREVIEW_EXPIRED,
  CONFLICT_LABELS,
}
