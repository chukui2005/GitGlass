// 提交级操作（cherry-pick / revert）共用的只读安全能力。
//
// 这里不执行任何写操作：只读取 HEAD、提交元数据、改动路径、空树和真实索引，
// 并检查目标路径上的被忽略内容、目录内容和符号链接。cherry-pick 与 revert 的
// 合并方向不同，但它们需要回答的「这个提交会碰到哪些本地文件」问题相同。
const fs = require('node:fs')
const path = require('node:path')
const { MergeService } = require('./merge-service.cjs')
const { isRepositoryRelativePath } = require('./repository-service.cjs')

// 提交 ID 可能是 SHA-1（40）或 SHA-256（64）仓库；两者都只接受完整值。
const SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
// eslint-disable-next-line no-control-regex -- 拒绝控制字符正是这里的职责
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/
// 提交改动文件列表的上限：超过时无法逐条确认被忽略文件的冲突，宁可阻止也不猜。
const MAX_AFFECTED_PATHS = 10_000
const COMMIT_READ_BYTES = 1024 * 1024

/** @param {unknown} value @returns {value is string} */
function isCommitId(value) {
  return typeof value === 'string' && SHA_PATTERN.test(value)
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

class CommitSafetyService {
  /**
   * @param {any} repository
   * @param {any} [mergeService]
   * @param {{ operationName?: string, targetNoun?: string, intentName?: string }} [options]
   *   operationName 用于中文兜底原因（“遴选”/“回滚”），targetNoun 用于
   *   “待遴选/待撤销”这类主语，intentName 只用于命令账本的读取意图。
   */
  constructor(repository, mergeService = new MergeService(repository), options = {}) {
    this.repository = repository
    this.merge = mergeService
    this.operationName = options.operationName || 'Git 操作'
    this.targetNoun = options.targetNoun || '目标'
    this.intentName = options.intentName || 'commit operation'
  }

  get cwd() { return this.repository.cwd }
  get commands() { return this.repository.commands }

  run(argv, intent, source = 'background', operationId, cwd = this.cwd, env = null) {
    return this.commands.run({ argv, intent, source, operationId, cwd, env })
  }

  plan(argv, intent, operationId) {
    return this.repository.plan(argv, intent, operationId)
  }

  /** 当前分支的提交；预览与执行前后都用同一个读取。 */
  async readHead(intent = 'Read HEAD for commit operation', cwd = this.cwd) {
    const record = await this.run(['rev-parse', '--verify', '--quiet', 'HEAD'], intent, 'background', undefined, cwd)
    const commit = record.ok ? record.stdout.trim().toLowerCase() : ''
    const truncated = record.outputTruncated === true
    return { ok: record.ok && !truncated && isCommitId(commit), commit: isCommitId(commit) ? commit : '', truncated, record }
  }

  /**
   * 读取目标提交的父提交、作者与标题。
   *
   * `rev-parse <id>^{commit}` 先把输入钉死到提交对象；随后 `show -s` 读取
   * 父提交、作者、时间与标题。提交 ID 固定后内容不可变，但对象可能被删除或
   * 被 replace，所以执行前仍会重新读取一次。
   */
  async readCommit(commit, intent = 'Read target commit metadata', cwd = this.cwd) {
    const resolved = await this.run(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], intent, 'background', undefined, cwd)
    const resolvedCommit = resolved.ok ? resolved.stdout.trim().toLowerCase() : ''
    const truncated = resolved.outputTruncated === true
    if (!resolved.ok || truncated || !isCommitId(resolvedCommit)) {
      return { ok: false, reason: truncated ? `${this.targetNoun}的提交读取被截断，无法确认提交类型。请刷新后重试。` : `无法解析${this.targetNoun}的提交；请确认它仍然存在。`, commit: '', parents: [], subject: '', author: '', authoredAt: '', record: resolved }
    }
    if (resolvedCommit !== commit.toLowerCase()) {
      return { ok: false, reason: `${this.targetNoun}的提交解析结果与请求不一致，请刷新历史后重试。`, commit: '', parents: [], subject: '', author: '', authoredAt: '', record: resolved }
    }
    // 提交标题是首行，作者名与 ISO 时间都不含换行；用换行分隔比自定义分隔符
    // 更不容易被提交说明里的控制字符干扰。读取结果沿用 GitCommandService 的
    // 凭据脱敏：与历史列表、提交详情保持同一套展示边界。
    // `--no-show-signature` 与历史读取一致：`log.showSignature=true` 会在结构化输出
    // 前插入 “Good signature” 行，让这里的字段全部错位。
    const record = await this.run(
      ['show', '-s', '--no-show-signature', '--format=%H%n%P%n%an%n%aI%n%s', resolvedCommit],
      `Read ${this.intentName} target commit metadata`,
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
      return { ok: false, reason: `无法完整读取${this.targetNoun}的提交信息，请刷新后重试。`, commit: '', parents: [], subject: '', author: '', authoredAt: '', record }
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
      intent: `Read ${this.intentName} commit files`,
      source: 'background',
      cwd,
      maxOutputBytes: COMMIT_READ_BYTES,
    })
    const truncated = record.outputTruncated === true
    if (!record.ok || truncated) {
      return {
        ok: false,
        paths: [],
        truncated,
        reason: truncated ? `这个提交的改动文件超出可读取上限（输出被截断），无法确认${this.operationName}会覆盖哪些被忽略的本地文件。` : `无法读取${this.targetNoun}提交的改动文件，请刷新后重试。`,
        record,
      }
    }
    const paths = parseNameOnly(stdout)
    if (paths.length > MAX_AFFECTED_PATHS) {
      return {
        ok: false,
        paths: [],
        truncated: false,
        reason: `这个提交改动的文件过多，无法逐项确认是否覆盖被忽略的本地文件；请改用命令行完成这次${this.operationName}。`,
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
      intent: `Read empty tree for ${this.intentName}`,
      source: 'background',
      cwd,
      input: '',
      maxOutputBytes: 4096,
    })
    const tree = record.ok && record.outputTruncated !== true ? stdout.trim().toLowerCase() : ''
    if (!isCommitId(tree)) {
      return { ok: false, tree: '', reason: `无法读取空树对象，无法安全计算${this.operationName}的目标路径。请刷新后重试。`, record }
    }
    return { ok: true, tree, reason: '', record }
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
      intent: `Check ignored files for ${this.intentName}`,
      source: 'background',
      cwd,
      input: `${paths.join('\0')}\0`,
      maxOutputBytes: COMMIT_READ_BYTES,
    })
    const truncated = record.outputTruncated === true
    if (truncated || record.timedOut || (!record.ok && record.exitCode !== 1)) {
      return {
        ok: false,
        collisions: [],
        reason: truncated ? `被忽略文件的检查超出可读取上限（输出被截断），无法确认${this.operationName}是否安全。` : `无法确认${this.operationName}会覆盖哪些被忽略的本地文件，请刷新后重试。`,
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
   * 场景：提交新增普通文件 `foo`，当前工作区已有目录 `foo/`，其中 `foo/cache`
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
        reason: `目标路径中的目录过多，无法逐项检查目录内被忽略的内容；请改用命令行完成这次${this.operationName}。`,
        record: null,
      }
    }
    const { record, stdout } = await this.commands.runCapturingOutput({
      argv: ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...directories],
      intent: `Read ignored contents under ${this.intentName} target directories`,
      source: 'background',
      cwd,
      maxOutputBytes: COMMIT_READ_BYTES,
    })
    const truncated = record.outputTruncated === true
    if (!record.ok || truncated) {
      return {
        ok: false,
        collisions: [],
        reason: truncated
          ? `目标目录中被忽略的内容超出可读取上限（输出被截断），无法确认${this.operationName}是否安全。`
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
}

module.exports = {
  CommitSafetyService,
  SHA_PATTERN,
  CONTROL_CHARACTERS,
  MAX_AFFECTED_PATHS,
  COMMIT_READ_BYTES,
  isCommitId,
  parseNameOnly,
  inspectPath,
  formatPathIssue,
}
