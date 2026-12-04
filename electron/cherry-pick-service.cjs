// 遴选单个提交（cherry-pick）的首版。
//
// 这个模块只处理一种动作：把一个完整的、普通的（非合并）提交遴选到当前分支。
// 渲染层只能传「完整的提交 ID」与已经预览过的 operationId；argv、工作目录与
// Git 选项全部由这里构造，执行前重新读取真实仓库状态。
//
// 三条真实 Git 事实决定了这里的保守边界：
//   1. `git cherry-pick` 在产生空提交时**不是**退出 0，而是退出 1 并留下
//      CHERRY_PICK_HEAD；工作区与索引看起来都很干净。这必须报告为「没有可应用的
//      变更 + Git 停在遴选状态」，而不是普通失败，更不能误报成功。
//   2. 合并提交必须用 `-m` 指定主线，首版不提供这个选择，因此在预览阶段就拒绝。
//   3. Git 默认会静默覆盖与提交改动路径同名的**被忽略文件**（它们从不出现在
//      `git status` 里）。`git cherry-pick` 不接受 `--no-overwrite-ignore`，
//      所以这里在预览与执行前逐条检查提交会碰到的路径，发现被忽略的本地文件就
//      阻止执行，绝不替用户 stash、清理或覆盖。
const fs = require('node:fs')
const path = require('node:path')
const { MergeService } = require('./merge-service.cjs')
const { isRepositoryRelativePath } = require('./repository-service.cjs')

const CHERRY_PICK_INTENT = 'Cherry-pick commit'
const PREVIEW_EXPIRED = '这份预览已过期，请重新预览后再执行。'
// 提交 ID 可能是 SHA-1（40）或 SHA-256（64）仓库；两者都只接受完整值。
const SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
// eslint-disable-next-line no-control-regex -- 拒绝控制字符正是这里的职责
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/
// 提交改动文件列表的上限：超过时无法逐条确认被忽略文件的冲突，宁可阻止也不猜。
const MAX_AFFECTED_PATHS = 10_000
const CHERRY_PICK_READ_BYTES = 1024 * 1024

/**
 * 固定 argv：不启动编辑器，且用 `--` 把提交 ID 与选项分开。
 * `--no-edit` 是 cherry-pick 支持的选项（不是所有 Git 版本都支持 `-e` 的反面写法），
 * 它保证提交说明原样来自源提交，而不是打开编辑器。
 *
 * @param {string} commit 完整提交 ID
 * @returns {string[]}
 */
function cherryPickArgv(commit) {
  return ['cherry-pick', '--no-edit', '--', commit]
}

/** @param {unknown} value @returns {value is string} */
function isCommitId(value) {
  return typeof value === 'string' && SHA_PATTERN.test(value)
}

/**
 * 遴选请求只表达「遴选哪一个完整提交」。
 * @param {unknown} input
 * @returns {{ ok: boolean, reason: string, commit: string }}
 */
function normalizeCherryPickRequest(input) {
  const invalid = (reason) => ({ ok: false, reason, commit: '' })
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid('缺少待遴选的提交，请重新选择后再预览。')
  const candidate = /** @type {{ commit?: unknown }} */ (input)
  if (Object.keys(candidate).some((key) => key !== 'commit')) return invalid('遴选请求包含不支持的内容，请重新选择后再预览。')
  const commit = candidate.commit
  if (typeof commit === 'string' && (commit.length > 64 || CONTROL_CHARACTERS.test(commit))) return invalid('待遴选的提交无效，请重新选择后再预览。')
  if (!isCommitId(commit)) return invalid('待遴选的提交必须是完整的提交 ID。')
  return { ok: true, reason: '', commit: commit.toLowerCase() }
}

/**
 * 预览是否仍然成立：仓库、提交、分支、HEAD、工作区、索引与「没有其他 Git 操作」
 * 都必须与预览时一致。目标提交内容由提交 ID 固定，不需要比较内容摘要。
 *
 * @param {{ repo?: string, branch?: string, head?: string, commit?: string } | null | undefined} snapshot
 * @param {{ repo?: string, branch?: string, head?: string, commit?: string, clean?: boolean, operation?: string | null, ignoredCollisions?: string[] } | null | undefined} current
 * @returns {string} 空字符串表示仍然成立，否则是中文原因。
 */
function describeStaleCherryPick(snapshot, current) {
  if (!snapshot || !current) return PREVIEW_EXPIRED
  if (snapshot.repo !== current.repo) return '预览后切换了仓库，请重新预览这次遴选。'
  if (snapshot.commit !== current.commit) return '待遴选的提交与预览时不一致，请重新预览这次遴选。'
  if (current.operation) return '仓库在预览后进入了其他 Git 操作，请先完成或中止后重新预览。'
  if (current.clean !== true) return '工作区在预览后出现了改动，请先处理后再重新预览。'
  if (snapshot.branch !== current.branch) return '当前分支在预览后发生了变化，请重新预览这次遴选。'
  if (snapshot.head !== current.head) return '当前分支的提交在预览后发生了变化，请重新预览这次遴选。'
  if (current.ignoredCollisions?.length) {
    return `被忽略的本地文件或符号链接在预览后出现，遴选会覆盖它们：${current.ignoredCollisions.join('、')}。请先备份或移除后再重新预览。`
  }
  return ''
}

/**
 * 由执行后的真实状态判断结局。优先相信索引与 CHERRY_PICK_HEAD：
 * 有未合并项就是冲突；Git 停在遴选状态但没有未合并项时，最常见的原因是
 * 这次遴选变成空提交（Git 会留下 CHERRY_PICK_HEAD 并退出 1）。
 *
 * @param {{ ok?: boolean, before?: string, after?: string, parents?: string[], conflicted?: boolean, operation?: string | null, files?: number }} facts
 * @returns {'picked' | 'conflict' | 'empty' | 'stopped' | 'no-change' | 'failed'}
 */
function classifyCherryPickOutcome(facts = {}) {
  if (facts.conflicted) return 'conflict'
  const stopped = facts.operation === 'cherry-pick'
  if (stopped) {
    // 只有「HEAD 没动、索引与工作区都干净」才能确认是空提交；
    // 其他停在遴选状态的原因（钩子失败、部分解决等）如实归为 stopped。
    if (facts.ok !== true && facts.after === facts.before && facts.files === 0) return 'empty'
    return 'stopped'
  }
  if (facts.ok !== true) return 'failed'
  if (!facts.after || facts.after === facts.before) return 'no-change'
  if ((facts.parents || []).length !== 1 || facts.parents[0] !== facts.before) return 'failed'
  return 'picked'
}

const OUTCOME_REASONS = {
  picked: '',
  conflict: '遴选产生了冲突；请在冲突面板解决并暂存冲突文件，然后在终端运行 git cherry-pick --continue 继续，或运行 git cherry-pick --abort 放弃。',
  empty: '这个提交没有可应用的变更；Git 已停在遴选状态，请运行 git cherry-pick --skip 结束这次遴选，或运行 git cherry-pick --abort 放弃。',
  stopped: 'Git 停在遴选状态；请在终端完成（git cherry-pick --continue）或放弃（git cherry-pick --abort）后再继续。',
  'no-change': '没有可应用的变更。',
  failed: '遴选没有完成，请查看命令账本中的诊断信息。',
}

/**
 * 进行中的其他 Git 操作。合并可以在 GitGlass 的冲突面板里继续或中止，
 * 其余操作首版仍只提供终端恢复方式。
 *
 * @param {string} kind
 * @returns {string}
 */
function operationBlockReason(kind) {
  if (kind === 'merge') return '仓库正在进行合并。请先在冲突面板完成或中止合并后再遴选。'
  if (kind === 'cherry-pick') return '仓库正在进行遴选提交。请先在终端完成或中止后再试。'
  if (kind === 'rebase') return '仓库正在进行变基操作。请先在终端完成或中止后再遴选。'
  if (kind === 'revert') return '仓库正在进行回滚提交操作。请先在终端完成或中止后再遴选。'
  return '仓库正在进行其他 Git 操作。请先在终端完成或中止后再遴选。'
}

/**
 * `git diff-tree --name-only -z` 的输出是 NUL 分隔的仓库相对路径。
 * 路径可能包含空格、中文或引号，`-z` 保证它们逐字节原样出现。
 *
 * @param {string} raw
 * @returns {string[]}
 */
function parseNameOnly(raw) {
  return String(raw ?? '')
    .split('\0')
    .filter((entry) => entry.length > 0)
}

/**
 * 检查仓库相对路径上是否已有内容，包括悬空符号链接。
 *
 * `lstatSync` 不跟随链接：悬空链接会成功返回 `isSymbolicLink() === true`，
 * 而 `existsSync` 会把它当成不存在。除 ENOENT 外的错误（权限、路径组件不是
 * 目录等）都无法证明目标路径安全，返回错误让调用方保守阻止。
 *
 * @param {string} root
 * @param {string} entry
 * @returns {{ exists: boolean, error: { cause: string, path: string, ancestor?: string, code?: string } | null, isDirectory: boolean, isSymbolicLink: boolean }}
 */
function inspectPath(root, entry) {
  const target = path.join(root, entry)
  try {
    const stat = fs.lstatSync(target)
    return { exists: true, error: null, isDirectory: stat.isDirectory(), isSymbolicLink: stat.isSymbolicLink() }
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : ''
    if (code !== 'ENOENT') {
      return { exists: false, error: { cause: 'unreadable', path: entry, code: code || 'UNKNOWN' }, isDirectory: false, isSymbolicLink: false }
    }
  }
  // Windows 在「上级路径是文件」时也会返回 ENOENT（而不是 ENOTDIR）。
  // 因此不能直接把 ENOENT 当成「不存在」：逐级确认父路径确实是目录。
  const segments = String(entry).split(/[\\/]/).filter(Boolean)
  let current = root
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = path.join(current, segments[index])
    try {
      const stat = fs.lstatSync(current)
      // 上级路径是符号链接 / junction 时，无法确认 Git 最终写入的是仓库内还是
      // 链接目标；保守阻止，绝不沿着链接去覆盖仓库外的内容。
      if (stat.isSymbolicLink()) {
        return { exists: false, error: { cause: 'symlink-parent', path: entry, ancestor: segments.slice(0, index + 1).join('/') }, isDirectory: false, isSymbolicLink: false }
      }
      if (!stat.isDirectory()) {
        return { exists: false, error: { cause: 'not-directory', path: entry, ancestor: segments.slice(0, index + 1).join('/') }, isDirectory: false, isSymbolicLink: false }
      }
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : ''
      if (code === 'ENOENT') return { exists: false, error: null, isDirectory: false, isSymbolicLink: false }
      return { exists: false, error: { cause: 'unreadable', path: entry, code: code || 'UNKNOWN' }, isDirectory: false, isSymbolicLink: false }
    }
  }
  return { exists: false, error: null, isDirectory: false, isSymbolicLink: false }
}

/**
 * 中文兜底描述（用于服务响应、日志与测试）；渲染层在有 reasonCode 时会用
 * 结构化参数重新生成当前语言的文案，保证英文界面不会残留中文原因。
 *
 * @param {{ cause: string, path: string, ancestor?: string, code?: string }} issue
 * @returns {string}
 */
function formatPathIssue(issue) {
  if (issue.cause === 'symlink-parent') return `${issue.path}（上级路径 ${issue.ancestor} 是符号链接）`
  if (issue.cause === 'not-directory') return `${issue.path}（上级路径 ${issue.ancestor} 不是目录）`
  if (issue.cause === 'invalid-path') return `${issue.path}（不是仓库相对路径）`
  return `${issue.path}（${issue.code || 'UNKNOWN'}）`
}

class CherryPickService {
  /**
   * @param {any} repository
   * @param {any} [mergeService] 冲突/未合并索引读取复用合并模块，
   *   保证「冲突列表只来自真实索引」只有一份实现。
   */
  constructor(repository, mergeService = new MergeService(repository)) {
    this.repository = repository
    this.merge = mergeService
  }

  get cwd() { return this.repository.cwd }
  get commands() { return this.repository.commands }

  run(argv, intent, source = 'background', operationId, cwd = this.cwd) {
    return this.commands.run({ argv, intent, source, operationId, cwd })
  }

  plan(argv, intent, operationId) {
    return this.repository.plan(argv, intent, operationId)
  }

  /** 当前分支的提交；预览与执行前后都用同一个读取。 */
  async readHead(intent = 'Read HEAD for cherry-pick', cwd = this.cwd) {
    const record = await this.run(['rev-parse', '--verify', '--quiet', 'HEAD'], intent, 'background', undefined, cwd)
    const commit = record.ok ? record.stdout.trim().toLowerCase() : ''
    const truncated = record.outputTruncated === true
    return { ok: record.ok && !truncated && isCommitId(commit), commit: isCommitId(commit) ? commit : '', truncated, record }
  }

  /**
   * 读取待遴选提交的父提交、作者与标题。
   *
   * `rev-parse <id>^{commit}` 先把输入钉死到提交对象；随后 `show -s` 读取
   * 父提交、作者、时间与标题。提交 ID 固定后内容不可变，但对象可能被删除或
   * 被 replace，所以执行前仍会重新读取一次。
   */
  async readCommit(commit, intent = 'Read cherry-pick target commit', cwd = this.cwd) {
    const resolved = await this.run(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], intent, 'background', undefined, cwd)
    const resolvedCommit = resolved.ok ? resolved.stdout.trim().toLowerCase() : ''
    const truncated = resolved.outputTruncated === true
    if (!resolved.ok || truncated || !isCommitId(resolvedCommit)) {
      return { ok: false, reason: truncated ? '待遴选的提交读取被截断，无法确认提交类型。请刷新后重试。' : '无法解析待遴选的提交；请确认它仍然存在。', commit: '', parents: [], subject: '', author: '', authoredAt: '', record: resolved }
    }
    if (resolvedCommit !== commit.toLowerCase()) {
      return { ok: false, reason: '待遴选的提交解析结果与请求不一致，请刷新历史后重试。', commit: '', parents: [], subject: '', author: '', authoredAt: '', record: resolved }
    }
    // 提交标题是首行，作者名与 ISO 时间都不含换行；用换行分隔比自定义分隔符
    // 更不容易被提交说明里的控制字符干扰。读取结果沿用 GitCommandService 的
    // 凭据脱敏：与历史列表、提交详情保持同一套展示边界。
    const record = await this.run(
      ['show', '-s', '--format=%H%n%P%n%an%n%aI%n%s', resolvedCommit],
      'Read cherry-pick commit metadata',
      'background',
      undefined,
      cwd,
    )
    const stdout = record.stdout
    const lines = stdout.replace(/\r\n/g, '\n').split('\n')
    const [hash = '', parentsLine = '', author = '', authoredAt = '', ...subjectLines] = lines
    const subject = subjectLines.join('\n').replace(/\r?\n$/, '')
    const parents = parentsLine.trim() ? parentsLine.trim().split(/\s+/) : []
    if (!record.ok || record.outputTruncated === true || hash.trim().toLowerCase() !== resolvedCommit) {
      return { ok: false, reason: '无法完整读取待遴选的提交信息，请刷新后重试。', commit: '', parents: [], subject: '', author: '', authoredAt: '', record }
    }
    return {
      ok: true,
      reason: '',
      commit: resolvedCommit,
      parents,
      subject,
      author,
      authoredAt,
      record,
    }
  }

  /** 提交会碰到的路径；`--root` 让根提交也能列出全部文件。 */
  async readChangedPaths(commit, cwd = this.cwd) {
    const { record, stdout } = await this.commands.runCapturingOutput({
      argv: ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', commit],
      intent: 'Read cherry-pick commit files',
      source: 'background',
      cwd,
      maxOutputBytes: CHERRY_PICK_READ_BYTES,
    })
    const truncated = record.outputTruncated === true
    if (!record.ok || truncated) {
      return {
        ok: false,
        paths: [],
        truncated,
        reason: truncated ? '这个提交的改动文件超出可读取上限（输出被截断），无法确认遴选会覆盖哪些被忽略的本地文件。' : '无法读取待遴选提交的改动文件，请刷新后重试。',
        record,
      }
    }
    const paths = parseNameOnly(stdout)
    if (paths.length > MAX_AFFECTED_PATHS) {
      return {
        ok: false,
        paths: [],
        truncated: false,
        reason: '这个提交改动的文件过多，无法逐项确认是否覆盖被忽略的本地文件；请改用命令行完成这次遴选。',
        record,
      }
    }
    return { ok: true, paths, truncated: false, reason: '', record }
  }

  /**
   * 空树对象 ID。根提交没有父提交，用它作为 merge-tree 的基线；由 Git 自己
   * 生成，避免在 SHA-1 / SHA-256 仓库里硬编码不同的空树。
   */
  async emptyTree(cwd = this.cwd) {
    const { record, stdout } = await this.commands.runCapturingOutput({
      argv: ['mktree'],
      intent: 'Read empty tree for cherry-pick',
      source: 'background',
      cwd,
      input: '',
      maxOutputBytes: 4096,
    })
    const tree = record.ok && record.outputTruncated !== true ? stdout.trim().toLowerCase() : ''
    if (!isCommitId(tree)) {
      return { ok: false, tree: '', reason: '无法读取空树对象，无法安全计算根提交的目标路径。请刷新后重试。', record }
    }
    return { ok: true, tree, reason: '', record }
  }

  /**
   * 计算 cherry-pick 真正会写入/覆盖的仓库相对路径。
   *
   * 只检查源提交 diff-tree 的路径不够：`git cherry-pick` 使用合并策略，当前分支
   * 相对源提交父提交的目录重命名会被纳入考虑，源 diff 里的 `dir/new` 可能被写到
   * `newdir/new`。这里用
   * `git merge-tree --write-tree --merge-base <base> <HEAD> <commit>` 在**不碰
   * 工作区、索引和引用**的前提下算出合并结果树，再与 HEAD 的树比较得到实际
   * 目标路径；merge-tree 报告的冲突路径也并入集合。
   *
   * 冲突时 Git 还可能生成**替代路径**（例如文件 `foo` 与目录 `foo/` 冲突时的
   * `foo~<提交> (<标题>)`）。merge-tree 的结果树使用完整提交 ID，而实际
   * cherry-pick 使用缩写加标题；两者并不总是一致。首版不预测名称：只要
   * merge-tree 报冲突且结果中出现了源提交路径之外的路径，或明确报告
   * file/directory 冲突，就保守阻止执行。
   *
   * 根提交没有父提交，用空树作为基线；这样目录重命名/文件目录冲突的合并语义
   * 与普通提交一致，而不是直接退回源路径。
   *
   * @param {string} commit
   * @param {{ parents: string[] }} target
   * @param {string} headCommit 预览 / 复核时读到的 HEAD；用它而不是字面 `HEAD`
   *   计算目标路径，避免计算期间的 HEAD 移动让目标路径与快照不一致。
   * @param {string} [cwd]
   */
  async readTargetPaths(commit, target, headCommit, cwd = this.cwd) {
    const source = await this.readChangedPaths(commit, cwd)
    if (!source.ok) return { ...source, sourcePaths: [], conflicted: false, targetTree: '' }
    let base = target.parents[0]
    if (!base) {
      const empty = await this.emptyTree(cwd)
      if (!empty.ok) {
        return { ok: false, paths: [], sourcePaths: source.paths, truncated: false, reason: empty.reason, record: empty.record, conflicted: false, targetTree: '' }
      }
      base = empty.tree
    }
    const merge = await this.commands.runCapturingOutput({
      argv: ['merge-tree', '--write-tree', '-z', '--merge-base', base, headCommit, commit],
      intent: 'Simulate cherry-pick target tree',
      source: 'background',
      cwd,
      maxOutputBytes: CHERRY_PICK_READ_BYTES,
      // 冲突类型消息是判断 file/directory 替代路径的依据；固定 C locale，
      // 既避免解析本地化文本，也让不同 Git 版本使用同一套英文类型标记。
      env: { LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' },
    })
    const truncated = merge.record.outputTruncated === true
    const exitCode = merge.record.exitCode
    if (truncated || merge.record.timedOut || (exitCode !== 0 && exitCode !== 1)) {
      return {
        ok: false,
        paths: [],
        sourcePaths: source.paths,
        truncated,
        reason: truncated
          ? '遴选目标路径的计算超出可读取上限（输出被截断），无法确认会覆盖哪些被忽略的本地文件。'
          : '无法在不写入工作区的情况下计算遴选的实际目标路径；为保护现有内容，已阻止执行。请升级 Git 或改用命令行完成这次遴选。',
        record: merge.record,
        conflicted: false,
        targetTree: '',
      }
    }
    const fields = String(merge.stdout ?? '').split('\0')
    const targetTree = String(fields[0] ?? '').trim().toLowerCase()
    if (!isCommitId(targetTree)) {
      return {
        ok: false,
        paths: [],
        sourcePaths: source.paths,
        truncated: false,
        reason: '无法在不写入工作区的情况下计算遴选的实际目标路径；为保护现有内容，已阻止执行。请改用命令行完成这次遴选。',
        record: merge.record,
        conflicted: false,
        targetTree: '',
      }
    }
    const conflictPaths = []
    for (const field of fields.slice(1)) {
      const tab = field.indexOf('\t')
      if (tab <= 0) continue
      const entry = field.slice(tab + 1)
      if (entry) conflictPaths.push(entry)
    }
    const diff = await this.commands.runCapturingOutput({
      argv: ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', headCommit, targetTree],
      intent: 'Read cherry-pick target paths',
      source: 'background',
      cwd,
      maxOutputBytes: CHERRY_PICK_READ_BYTES,
    })
    if (!diff.record.ok || diff.record.outputTruncated === true) {
      return {
        ok: false,
        paths: [],
        sourcePaths: source.paths,
        truncated: diff.record.outputTruncated === true,
        reason: diff.record.outputTruncated === true
          ? '遴选目标路径的读取超出可读取上限（输出被截断），无法确认会覆盖哪些被忽略的本地文件。'
          : '无法读取遴选结果的目标路径，请刷新后重试。',
        record: diff.record,
        conflicted: exitCode === 1,
        targetTree,
      }
    }
    const resultEntries = [...conflictPaths, ...parseNameOnly(diff.stdout)]
    const sourceSet = new Set(source.paths)
    const generatedConflictPaths = exitCode === 1 ? resultEntries.filter((entry) => !sourceSet.has(entry)) : []
    const fileDirectoryConflict = String(merge.stdout ?? '').includes('CONFLICT (file/directory)')
    // 冲突时 Git 可能把源文件写到替代路径（file/directory 冲突是典型情况），
    // merge-tree 的替代名与真实 cherry-pick 的替代名可能不同；无法可靠预测时
    // 直接阻止，而不是猜一个名称。普通内容冲突的结果路径来自源提交路径，仍可继续。
    if (fileDirectoryConflict || generatedConflictPaths.length) {
      return {
        ok: false,
        paths: [],
        sourcePaths: source.paths,
        truncated: false,
        reason: fileDirectoryConflict
          ? 'Git 会为文件与目录的冲突生成替代路径；首版无法可靠预测所有实际写入路径。为保护现有内容，已阻止执行。请先处理目录冲突或改用命令行完成这次遴选。'
          : '遴选在冲突时会生成源提交之外的替代路径；首版无法可靠预测所有实际写入路径。为保护现有内容，已阻止执行。请先处理冲突或改用命令行完成这次遴选。',
        record: diff.record,
        conflicted: true,
        targetTree,
      }
    }
    // 源路径、merge-tree 的冲突路径与结果树相对 HEAD 的变更路径取并集：
    // 任何一处能指向被覆盖文件都要检查。源路径并集是保守兜底，宁可多拦一次。
    const seen = new Set()
    const paths = []
    for (const entry of [...source.paths, ...resultEntries]) {
      if (seen.has(entry)) continue
      seen.add(entry)
      paths.push(entry)
    }
    if (paths.length > MAX_AFFECTED_PATHS) {
      return {
        ok: false,
        paths: [],
        sourcePaths: source.paths,
        truncated: false,
        reason: '遴选涉及的目标路径过多，无法逐项确认是否覆盖被忽略的本地文件；请改用命令行完成这次遴选。',
        record: diff.record,
        conflicted: exitCode === 1,
        targetTree,
      }
    }
    return {
      ok: true,
      paths,
      sourcePaths: source.paths,
      truncated: false,
      reason: '',
      record: diff.record,
      conflicted: exitCode === 1,
      targetTree,
    }
  }

  /**
   * 找出提交会碰到、但当前工作区里是被忽略文件的路径。
   *
   * `git check-ignore --stdin -z` 只报告被忽略的路径（被跟踪的文件不会被报告），
   * 输入与输出都用 NUL 分隔，中文、空格与引号不会失真。退出码 1 表示没有匹配，
   * 是正常结果，不是失败。
   *
   * 使用 runCapturingOutput 读取脱敏前的路径：账本记录仍然脱敏，但用于文件系统
   * 检查的路径必须逐字原样，否则含 `://…@` 样式的文件名会被误判为不存在。
   *
   * 存在性检查用 `lstatSync` 而不是 `existsSync`：悬空符号链接的 `existsSync`
   * 为 false，但它同样会被 Git 覆盖。lstat 不跟随链接，能识别链接本身；除 ENOENT
   * 之外的任何读取失败都说明无法确认该路径的状态，必须保守阻止执行。
   */
  async findIgnoredCollisions(paths, cwd = this.cwd) {
    if (!paths.length) return { ok: true, collisions: [], reason: '', record: null }
    const { record, stdout } = await this.commands.runCapturingOutput({
      argv: ['check-ignore', '-z', '--stdin'],
      intent: 'Check ignored files for cherry-pick',
      source: 'background',
      cwd,
      input: `${paths.join('\0')}\0`,
      maxOutputBytes: CHERRY_PICK_READ_BYTES,
    })
    const truncated = record.outputTruncated === true
    if (truncated || record.timedOut || (!record.ok && record.exitCode !== 1)) {
      return {
        ok: false,
        collisions: [],
        reason: truncated ? '被忽略文件的检查超出可读取上限（输出被截断），无法确认遴选是否安全。' : '无法确认遴选会覆盖哪些被忽略的本地文件，请刷新后重试。',
        record,
      }
    }
    const collisions = []
    const issues = []
    for (const entry of parseNameOnly(stdout)) {
      if (!isRepositoryRelativePath(entry)) {
        issues.push({ cause: 'invalid-path', path: entry })
        continue
      }
      const inspected = inspectPath(cwd, entry)
      if (inspected.error) issues.push(inspected.error)
      else if (inspected.exists) collisions.push(entry)
    }
    if (issues.length) {
      return {
        ok: false,
        collisions: [],
        reason: `无法可靠读取被忽略文件或符号链接的状态：${issues.map(formatPathIssue).join('、')}。请检查文件权限后重试。`,
        reasonCode: 'ignored-path-unreadable',
        reasonParams: { issues },
        record,
      }
    }
    return { ok: true, collisions, reason: '', record }
  }

  /**
   * 目标路径如果已经是目录，检查目录内部（含嵌套目录）有没有被忽略的内容。
   *
   * 场景：源提交新增普通文件 `foo`，当前工作区已有目录 `foo/`，其中 `foo/cache`
   * 被 .gitignore 忽略而 `foo` 本身不匹配忽略规则。`git status` 是干净的，
   * 目标路径 `foo` 也不是「被忽略路径」，但 Git 会用文件替换目录，`foo/cache`
   * 会消失。`git ls-files --others --ignored --exclude-standard` 会递归列出
   * 这类未跟踪且被忽略的内容；任一读取失败或截断都保守阻止。
   */
  async findIgnoredDirectoryCollisions(paths, cwd = this.cwd) {
    const directories = []
    for (const entry of paths) {
      if (!isRepositoryRelativePath(entry)) {
        const issue = { cause: 'invalid-path', path: entry }
        return { ok: false, collisions: [], reason: `无法可靠读取目标路径的状态：${formatPathIssue(issue)}。请检查文件权限后重试。`, reasonCode: 'target-path-unreadable', reasonParams: { issues: [issue] }, record: null }
      }
      const inspected = inspectPath(cwd, entry)
      if (inspected.error) {
        return {
          ok: false,
          collisions: [],
          reason: `无法可靠读取目标路径的状态：${formatPathIssue(inspected.error)}。请检查文件权限后重试。`,
          reasonCode: 'target-path-unreadable',
          reasonParams: { issues: [inspected.error] },
          record: null,
        }
      }
      if (inspected.isDirectory) directories.push(entry)
    }
    if (!directories.length) return { ok: true, collisions: [], reason: '', record: null }
    const totalChars = directories.reduce((sum, entry) => sum + entry.length, 0)
    if (directories.length > 200 || totalChars > 8192) {
      return {
        ok: false,
        collisions: [],
        reason: '目标路径中的目录过多，无法逐项检查目录内被忽略的内容；请改用命令行完成这次遴选。',
        record: null,
      }
    }
    const { record, stdout } = await this.commands.runCapturingOutput({
      argv: ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...directories],
      intent: 'Read ignored contents under cherry-pick target directories',
      source: 'background',
      cwd,
      maxOutputBytes: CHERRY_PICK_READ_BYTES,
    })
    const truncated = record.outputTruncated === true
    if (!record.ok || truncated) {
      return {
        ok: false,
        collisions: [],
        reason: truncated
          ? '目标目录中被忽略的内容超出可读取上限（输出被截断），无法确认遴选是否安全。'
          : '无法读取目标目录中被忽略的内容，请检查目录权限后重试。',
        record,
      }
    }
    const collisions = []
    for (const entry of parseNameOnly(stdout)) {
      if (!isRepositoryRelativePath(entry)) {
        return { ok: false, collisions: [], reason: `目标目录中被忽略的路径不是仓库相对路径：${entry}`, record }
      }
      collisions.push(entry)
    }
    return { ok: true, collisions, reason: '', record }
  }

  /**
   * 目标路径本身被忽略、目标路径是目录且目录内有被忽略内容，两类检查合并。
   */
  async findProtectedCollisions(paths, cwd = this.cwd) {
    const ignored = await this.findIgnoredCollisions(paths, cwd)
    if (!ignored.ok) return ignored
    const directory = await this.findIgnoredDirectoryCollisions(paths, cwd)
    if (!directory.ok) return directory
    const seen = new Set()
    const collisions = []
    for (const entry of [...ignored.collisions, ...directory.collisions]) {
      if (seen.has(entry)) continue
      seen.add(entry)
      collisions.push(entry)
    }
    return { ok: true, collisions, reason: '', record: directory.record || ignored.record }
  }

  /** 真实索引里的未合并项数量。 */
  async unmerged(cwd = this.cwd) {
    const index = await this.merge.unmergedIndex(cwd)
    return { ok: index.ok, count: index.count, truncated: index.truncated, record: index.record }
  }

  /**
   * 预览遴选：只读取与校验，绝不执行。
   *
   * @param {unknown} input
   * @param {string} [operationId]
   */
  async prepareCherryPick(input, operationId) {
    const request = normalizeCherryPickRequest(input)
    if (!request.ok) return { ok: false, blocked: true, reason: request.reason, plan: null, preview: null }
    const repo = this.cwd
    const commit = request.commit
    const state = await this.repository.state(repo)
    if (!state.ok || state.records?.some((record) => !record.ok || record.outputTruncated)) {
      return { ok: false, blocked: true, reason: state.error || '无法完整读取当前工作区状态，请刷新后重试。', plan: null, preview: null, state }
    }
    if (state.operation) {
      return { ok: false, blocked: true, reason: operationBlockReason(state.operation), plan: null, preview: null, state }
    }
    if (state.branch === 'DETACHED HEAD') {
      return { ok: false, blocked: true, reason: '当前处于分离 HEAD 状态，请先切回本地分支再遴选。', plan: null, preview: null, state }
    }
    const index = await this.unmerged(repo)
    if (!index.ok) {
      return {
        ok: false,
        blocked: true,
        reason: index.truncated ? '未合并索引超出可读取上限（输出被截断），无法确认工作区状态。请减少冲突文件后重试。' : '无法读取未合并索引，请刷新后重试。',
        plan: null,
        preview: null,
        state,
      }
    }
    if (index.count > 0) {
      return { ok: false, blocked: true, reason: '索引中还有未解决的冲突文件，请先处理后再遴选。', plan: null, preview: null, state }
    }
    if (state.files.length) {
      return { ok: false, blocked: true, reason: '工作区存在未提交的变更。GitGlass 不会自动 stash、清理或覆盖它们；请先提交或移除这些改动后再遴选。', plan: null, preview: null, state }
    }
    const head = await this.readHead(undefined, repo)
    if (!head.ok) {
      return {
        ok: false,
        blocked: true,
        reason: head.truncated ? '当前分支的提交读取被截断，无法确认遴选起点。请刷新后重试。' : '无法读取当前分支的提交，请确认仓库仍有提交后重试。',
        plan: null,
        preview: null,
        state,
      }
    }
    const target = await this.readCommit(commit, undefined, repo)
    if (!target.ok) return { ok: false, blocked: true, reason: target.reason, plan: null, preview: null, state }
    if (target.parents.length > 1) {
      return { ok: false, blocked: true, reason: '不能遴选合并提交；首版只支持普通、非合并提交。', plan: null, preview: null, state, target }
    }
    const targets = await this.readTargetPaths(commit, target, head.commit, repo)
    if (!targets.ok) return { ok: false, blocked: true, reason: targets.reason, plan: null, preview: null, state }
    const ignored = await this.findProtectedCollisions(targets.paths, repo)
    if (!ignored.ok) {
      return {
        ok: false,
        blocked: true,
        reason: ignored.reason,
        reasonCode: ignored.reasonCode || '',
        reasonParams: ignored.reasonParams || null,
        plan: null,
        preview: null,
        state,
      }
    }
    if (ignored.collisions.length) {
      return {
        ok: false,
        blocked: true,
        reason: `遴选会覆盖被忽略的本地文件或符号链接：${ignored.collisions.join('、')}。GitGlass 不会覆盖它们；请先备份或移除后再试。`,
        plan: null,
        preview: null,
        state,
      }
    }
    // 已经在当前分支历史里的提交通常会产生空提交；仍然允许，因为后续提交可能
    // 撤回后又需要重新应用。预览只如实说明这个风险，由 Git 的真实结果决定结局。
    // 用 `merge-base` 而不是 `merge-base --is-ancestor`：后者在「不是祖先」时
    // 退出 1，账本会把一次正常的否定判断显示成「失败」。merge-base 总是退出 0，
    // 输出等于该提交时才说明它在当前分支历史里。
    const mergeBase = await this.run(['merge-base', commit, 'HEAD'], 'Check cherry-pick commit in branch history', 'background', undefined, repo)
    const alreadyInHistory = mergeBase.ok && mergeBase.stdout.trim().toLowerCase() === commit
    if (repo !== this.cwd) return { ok: false, blocked: true, reason: PREVIEW_EXPIRED, plan: null, preview: null }
    const argv = cherryPickArgv(commit)
    const plan = this.plan(argv, CHERRY_PICK_INTENT, operationId)
    const snapshot = { repo, branch: state.branch, head: head.commit, commit }
    this.repository.rememberPreview(plan.operationId, { family: 'cherry-pick', argv, intent: CHERRY_PICK_INTENT, snapshot, commit })
    return {
      ok: true,
      blocked: false,
      reason: '',
      plan,
      preview: {
        commit,
        commitShort: commit.slice(0, 7),
        subject: target.subject,
        author: target.author,
        authoredAt: target.authoredAt,
        parents: target.parents,
        branch: state.branch,
        head: head.commit,
        headShort: head.commit.slice(0, 7),
        alreadyInHistory,
        filesChanged: targets.sourcePaths.length,
      },
      state,
    }
  }

  /**
   * 执行前重新读取全部决定性事实。
   * `failure` 非空表示这次复核本身读不到完整事实；`ignoredCollisions` 非空表示
   * 预览后出现了会被覆盖的本地文件，两者都不能执行。
   *
   * @param {string} commit
   * @param {string} repo
   */
  async currentState(commit, repo) {
    const state = await this.repository.state(repo)
    if (!state.ok || state.records?.some((record) => !record.ok || record.outputTruncated)) {
      return { failure: state.error || '无法完整读取当前工作区状态，请刷新后重试。', state, repo, branch: '', head: '', commit: '', clean: false, operation: null, ignoredCollisions: [] }
    }
    const head = await this.readHead('Read HEAD for cherry-pick', repo)
    if (!head.ok) {
      const failure = head.truncated ? '当前分支的提交读取被截断，无法确认遴选起点。' : '无法读取当前分支的提交，请刷新后重试。'
      return { failure, state, repo, branch: state.branch, head: '', commit: '', clean: false, operation: state.operation, ignoredCollisions: [] }
    }
    const target = await this.readCommit(commit, 'Read cherry-pick target commit', repo)
    if (!target.ok) {
      return { failure: target.reason, state, repo, branch: state.branch, head: head.commit, commit: '', clean: false, operation: state.operation, ignoredCollisions: [] }
    }
    if (target.parents.length > 1) {
      return { failure: '不能遴选合并提交；首版只支持普通、非合并提交。', state, repo, branch: state.branch, head: head.commit, commit: target.commit, clean: false, operation: state.operation, ignoredCollisions: [] }
    }
    const index = await this.unmerged(repo)
    if (!index.ok) {
      const failure = index.truncated ? '未合并索引超出可读取上限（输出被截断），无法确认工作区状态。' : '无法读取未合并索引，请刷新后重试。'
      return { failure, state, repo, branch: state.branch, head: head.commit, commit: target.commit, clean: false, operation: state.operation, ignoredCollisions: [] }
    }
    const targets = await this.readTargetPaths(commit, target, head.commit, repo)
    if (!targets.ok) {
      return { failure: targets.reason, state, repo, branch: state.branch, head: head.commit, commit: target.commit, clean: false, operation: state.operation, ignoredCollisions: [] }
    }
    const ignored = await this.findProtectedCollisions(targets.paths, repo)
    if (!ignored.ok) {
      return {
        failure: ignored.reason,
        failureCode: ignored.reasonCode || '',
        failureParams: ignored.reasonParams || null,
        state,
        repo,
        branch: state.branch,
        head: head.commit,
        commit: target.commit,
        clean: false,
        operation: state.operation,
        ignoredCollisions: [],
      }
    }
    return {
      failure: '',
      state,
      repo,
      branch: state.branch,
      head: head.commit,
      commit: target.commit,
      clean: state.files.length === 0 && index.count === 0,
      unmergedCount: index.count,
      operation: state.operation,
      ignoredCollisions: ignored.collisions,
    }
  }

  /**
   * 执行预览过的遴选：先按快照复核，再让 Git 完成真正的 cherry-pick。
   *
   * @param {unknown} input
   * @param {string} [operationId]
   */
  async executeCherryPick(input, operationId) {
    const request = normalizeCherryPickRequest(input)
    if (!request.ok) {
      const record = this.rejectCherryPick(['cherry-pick'], request.reason)
      return { ok: false, blocked: true, reason: request.reason, outcome: 'failed', execution: null, record, state: null, conflicts: null, head: '', headShort: '' }
    }
    const commit = request.commit
    const preview = this.repository.takePreview(operationId, 'cherry-pick')
    if (!preview) {
      return { ok: false, blocked: true, reason: PREVIEW_EXPIRED, outcome: 'failed', execution: null, state: null, conflicts: null, head: '', headShort: '' }
    }
    if (preview.commit !== commit) {
      const reason = '这次遴选的目标与预览时不一致，请重新预览。'
      return { ok: false, blocked: true, reason, outcome: 'failed', execution: null, record: this.rejectCherryPick(cherryPickArgv(commit), reason), state: null, conflicts: null, head: '', headShort: '' }
    }
    const repo = preview.snapshot.repo
    if (repo !== this.cwd) {
      const reason = describeStaleCherryPick(preview.snapshot, { repo: this.cwd })
      return { ok: false, blocked: true, reason, outcome: 'failed', execution: null, record: this.rejectCherryPick(preview.argv, reason), state: null, conflicts: null, head: '', headShort: '' }
    }
    const current = await this.currentState(commit, repo)
    if (current.failure) {
      return {
        ok: false,
        blocked: true,
        reason: current.failure,
        reasonCode: current.failureCode || '',
        reasonParams: current.failureParams || null,
        outcome: 'failed',
        execution: null,
        record: this.rejectCherryPick(preview.argv, current.failure),
        state: current.state,
        conflicts: null,
        head: '',
        headShort: '',
      }
    }
    // 切库可能发生在上面这些异步读取期间；执行固定到预览时的目录，但当前仓库
    // 必须仍是它，否则拒绝。
    const stale = describeStaleCherryPick(preview.snapshot, { ...current, repo: this.cwd })
    if (stale) {
      return { ok: false, blocked: true, reason: stale, outcome: 'failed', execution: null, record: this.rejectCherryPick(preview.argv, stale), state: current.state || null, conflicts: null, head: '', headShort: '' }
    }
    const execution = await this.run(preview.argv, preview.intent, 'user', operationId, repo)
    return this.finishOutcome({ execution, before: preview.snapshot.head, repo })
  }

  /**
   * 执行后的统一收尾：重新读取 HEAD、未合并索引与工作区状态，并给出真实结局。
   * 任一决定性读取失败时都不报告成功——Git 退出 0 不等于可以确认结果。
   */
  async finishOutcome({ execution, before, repo }) {
    const state = await this.repository.state(repo)
    const conflicts = await this.merge.conflicts(repo)
    const head = await this.readHead('Read HEAD after cherry-pick', repo)
    // 工作区分支 / status 任一条读取失败或被截断，都无法确认 HEAD 之外的仓库状态；
    // 这与「未合并索引读不出」「HEAD 读不出」一样属于不可确认结果。
    const stateUnreadable = !state.ok || state.records?.some((record) => !record.ok || record.outputTruncated)
    const conflictsUnreadable = conflicts.ok !== true || conflicts.truncated === true
    let unconfirmed = ''
    if (stateUnreadable || conflictsUnreadable || !head.ok) {
      unconfirmed = '遴选已执行，但无法完整读取当前状态，请刷新后检查当前分支、HEAD、工作区与冲突状态。'
    }
    let parents = []
    // 只要 HEAD 移动了，新提交的父关系就是判断成功与否的决定性事实；读不到或
    // 格式不对时不能说「遴选没有完成」，也不能报成功。
    if (!unconfirmed && head.commit && head.commit !== before) {
      const record = await this.run(['rev-list', '--parents', '-n', '1', 'HEAD'], 'Read cherry-pick commit parents', 'background', undefined, repo)
      if (!record.ok || record.outputTruncated === true) {
        unconfirmed = '遴选已执行，但无法读取新提交的父关系，结果无法确认。请刷新后检查当前分支、HEAD、工作区与冲突状态。'
      } else {
        const tokens = record.stdout.trim().split(/\s+/).filter(Boolean)
        if (tokens.length !== 2 || tokens[0] !== head.commit || tokens[1] !== before) {
          unconfirmed = '遴选已执行，但新提交的父关系格式无法确认。请刷新后检查当前分支、HEAD、工作区与冲突状态。'
        } else {
          parents = [tokens[1]]
        }
      }
    }
    const outcome = unconfirmed
      ? 'unconfirmed'
      : classifyCherryPickOutcome({
          ok: execution.ok,
          before,
          after: head.commit,
          parents,
          conflicted: conflicts.unmergedCount > 0,
          operation: conflicts.operation,
          files: state.ok ? state.files.length : -1,
        })
    const reason = unconfirmed || OUTCOME_REASONS[outcome] || ''
    return {
      ok: outcome === 'picked' || outcome === 'no-change',
      blocked: false,
      outcome,
      reason,
      execution,
      state,
      conflicts,
      head: head.commit,
      headShort: head.commit ? head.commit.slice(0, 7) : '',
    }
  }

  /** 本地拒绝也进账本：同一条意图，明确「未执行 Git 命令」，绝不伪装成执行失败。 */
  rejectCherryPick(argv, reason) {
    return this.commands.recordRejection({
      argv: Array.isArray(argv) ? argv : [],
      intent: CHERRY_PICK_INTENT,
      source: 'user',
      cwd: this.cwd,
      stderr: reason,
      userMessage: reason,
    })
  }
}

module.exports = {
  CherryPickService,
  normalizeCherryPickRequest,
  describeStaleCherryPick,
  classifyCherryPickOutcome,
  cherryPickArgv,
  parseNameOnly,
  operationBlockReason,
  isCommitId,
  CHERRY_PICK_INTENT,
  PREVIEW_EXPIRED,
  OUTCOME_REASONS,
}
