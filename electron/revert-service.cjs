// 撤销单个提交（revert）的首版。
//
// 这个模块只处理一种动作：把一个完整的、普通的（非合并）提交反向应用，并在
// 当前分支创建一个新的撤销提交。原提交及其历史保持不变；渲染层只能传完整提交
// ID 与已经预览过的 operationId，argv、工作目录与 Git 选项都在这里构造。
//
// 真实 Git 事实（2.45.1 Windows 与临时仓库核对）：
//   1. `git revert --no-edit -- <id>` 产生一个以当前 HEAD 为父的新提交；根提交
//      也可以撤销（把根提交引入的内容反向应用）。
//   2. 空结果会以退出码 1 结束，但**不会留下 REVERT_HEAD**，也不会留下未合并
//      索引；工作区是干净的。因此不能套用 cherry-pick 的“看到标记就是空”的
//      判断，必须把“预览时算出的结果树等于 HEAD 树、执行后 HEAD 未动且工作区
//      干净”作为空结果的证据。
//   3. 真实冲突会留下 REVERT_HEAD 和未合并索引，工作区保留 Git 写入的冲突标记。
//   4. 文件/目录冲突可能生成类似 `foo~parent of <id> (<subject>)` 的替代路径。
//      这个名称无法从 merge-tree 的完整 ID 输出可靠预测，首版必须在执行前阻止。
//   5. `git revert` 不接受 `--no-overwrite-ignore`。被忽略的本地文件、目录内的
//      被忽略内容、悬空符号链接都可能在合并写回时被覆盖；预览与执行前都检查。
const { CommitSafetyService, CONTROL_CHARACTERS, MAX_AFFECTED_PATHS, COMMIT_READ_BYTES, isCommitId, parseNameOnly } = require('./commit-safety-service.cjs')

const REVERT_INTENT = 'Revert commit'
const PREVIEW_EXPIRED = '这份预览已过期，请重新预览后再执行。'
// 空撤销的唯一稳定输出由 Git 打印；固定 C locale 后把「真实空结果」与其他
// 退出 1 的干净失败区分开。执行记录仍保留 Git 的真实退出码和诊断。
const EMPTY_OUTPUT_ENV = { LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' }
const EMPTY_REVERT_OUTPUT = /(?:^|\r?\n)nothing to commit, working tree clean(?:\r?\n|$)/

/**
 * 固定 argv：不启动编辑器，且用 `--` 把提交 ID 与选项分开。
 * `--no-edit` 让 Git 保留自己的默认撤销说明；首版不支持修改提交信息。
 *
 * @param {string} commit 完整提交 ID
 * @returns {string[]}
 */
function revertArgv(commit) {
  return ['revert', '--no-edit', '--', commit]
}

/**
 * 撤销请求只表达「撤销哪一个完整提交」。
 * @param {unknown} input
 * @returns {{ ok: boolean, reason: string, commit: string }}
 */
function normalizeRevertRequest(input) {
  const invalid = (reason) => ({ ok: false, reason, commit: '' })
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid('缺少待撤销的提交，请重新选择后再预览。')
  const candidate = /** @type {{ commit?: unknown }} */ (input)
  if (Object.keys(candidate).some((key) => key !== 'commit')) return invalid('撤销请求包含不支持的内容，请重新选择后再预览。')
  const commit = candidate.commit
  if (typeof commit === 'string' && (commit.length > 64 || CONTROL_CHARACTERS.test(commit))) return invalid('待撤销的提交无效，请重新选择后再预览。')
  if (!isCommitId(commit)) return invalid('待撤销的提交必须是完整的提交 ID。')
  return { ok: true, reason: '', commit: commit.toLowerCase() }
}

/**
 * 预览是否仍然成立：仓库、提交、分支、HEAD、工作区、索引与「没有其他 Git 操作」
 * 都必须与预览时一致。目标提交内容由提交 ID 固定，不需要比较内容摘要。
 *
 * @param {{ repo?: string, branch?: string, head?: string, commit?: string, expectedResultTree?: string, expectedEmpty?: boolean } | null | undefined} snapshot
 * @param {{ repo?: string, branch?: string, head?: string, commit?: string, clean?: boolean, operation?: string | null, ignoredCollisions?: string[], expectedResultTree?: string, expectedEmpty?: boolean } | null | undefined} current
 * @returns {string} 空字符串表示仍然成立，否则是中文原因。
 */
function describeStaleRevert(snapshot, current) {
  if (!snapshot || !current) return PREVIEW_EXPIRED
  if (snapshot.repo !== current.repo) return '预览后切换了仓库，请重新预览这次撤销。'
  if (snapshot.commit !== current.commit) return '待撤销的提交与预览时不一致，请重新预览这次撤销。'
  if (current.operation) return '仓库在预览后进入了其他 Git 操作，请先完成或中止后重新预览。'
  if (current.clean !== true) return '工作区在预览后出现了改动，请先处理后再重新预览。'
  if (snapshot.branch !== current.branch) return '当前分支在预览后发生了变化，请重新预览这次撤销。'
  if (snapshot.head !== current.head) return '当前分支的提交在预览后发生了变化，请重新预览这次撤销。'
  if (snapshot.expectedResultTree && current.expectedResultTree && snapshot.expectedResultTree !== current.expectedResultTree) {
    return '撤销结果在预览后发生了变化，请重新预览这次撤销。'
  }
  if (snapshot.expectedEmpty !== current.expectedEmpty) return '撤销结果在预览后发生了变化，请重新预览这次撤销。'
  if (current.ignoredCollisions?.length) {
    return `被忽略的本地文件或符号链接在预览后出现，撤销会覆盖它们：${current.ignoredCollisions.join('、')}。请先备份或移除后再重新预览。`
  }
  return ''
}

/**
 * 真实空撤销需要同时满足 Git 自己的退出结果与输出：退出 1、未超时、输出
 * 未截断，且 Git 明确打印 “nothing to commit, working tree clean”。仅凭
 * expectedEmpty（预览计算）或任意非零退出都不够：索引锁、签名失败等也会
 * 让 HEAD 不动、工作区看起来干净，但它们不是空结果。
 *
 * @param {{ ok?: boolean, exitCode?: number | null, timedOut?: boolean, outputTruncated?: boolean, stdout?: string, stderr?: string } | null | undefined} execution
 * @returns {boolean}
 */
function isConfirmedEmptyRevert(execution) {
  if (!execution || execution.ok === true || execution.exitCode !== 1 || execution.timedOut === true || execution.outputTruncated === true) {
    return false
  }
  return EMPTY_REVERT_OUTPUT.test(`${execution.stdout ?? ''}\n${execution.stderr ?? ''}`)
}

/**
 * 由执行后的真实状态判断结局。只有 HEAD 真的落到“预览前 HEAD 的直接子提交”
 * 才算成功；空结果不留下 REVERT_HEAD，必须同时有预览结果树与 Git 明确空输出
 * 两项证据，不能把任意非零退出当成空结果。
 *
 * @param {{ ok?: boolean, before?: string, after?: string, parents?: string[], conflicted?: boolean, operation?: string | null, files?: number, expectedEmpty?: boolean, emptyConfirmed?: boolean }} facts
 * @returns {'reverted' | 'conflict' | 'empty' | 'stopped' | 'no-change' | 'failed'}
 */
function classifyRevertOutcome(facts = {}) {
  if (facts.conflicted) return 'conflict'
  if (facts.operation === 'revert') return 'stopped'
  if (facts.ok !== true) {
    if (facts.expectedEmpty === true && facts.emptyConfirmed === true && facts.after === facts.before && facts.files === 0) return 'empty'
    return 'failed'
  }
  if (!facts.after || facts.after === facts.before) return 'no-change'
  if ((facts.parents || []).length !== 1 || facts.parents[0] !== facts.before) return 'failed'
  return 'reverted'
}

const OUTCOME_REASONS = {
  reverted: '',
  conflict: '撤销产生了冲突；请在冲突面板解决并暂存冲突文件，然后在终端运行 git revert --continue 继续，或运行 git revert --abort 放弃。',
  empty: '这次撤销没有产生变更，Git 没有创建提交，也没有停在回滚状态。请刷新后检查当前分支、HEAD 与工作区；无需运行 git revert --skip。',
  stopped: 'Git 停在回滚提交状态；请在终端运行 git revert --continue 完成，或运行 git revert --abort 放弃。',
  'no-change': '没有创建新的撤销提交。',
  failed: '撤销没有完成，请查看命令账本中的实际退出码与诊断信息。',
}

/**
 * 进行中的其他 Git 操作。撤销首版不提供应用内继续、跳过或中止，因此都引导
 * 用户先完成或中止当前操作。
 *
 * @param {string} kind
 * @returns {string}
 */
function operationBlockReason(kind) {
  if (kind === 'merge') return '仓库正在进行合并。请先在冲突面板完成或中止合并后再撤销提交。'
  if (kind === 'cherry-pick') return '仓库正在进行遴选提交。请先在终端完成或中止后再撤销。'
  if (kind === 'rebase') return '仓库正在进行变基操作。请先在终端完成或中止后再撤销。'
  if (kind === 'revert') return '仓库正在进行回滚提交操作。请先在终端完成或中止后再试。'
  return '仓库正在进行其他 Git 操作。请先在终端完成或中止后再撤销。'
}

class RevertService extends CommitSafetyService {
  /**
   * @param {any} repository
   * @param {any} [mergeService] 冲突/未合并索引读取复用合并模块。
   */
  constructor(repository, mergeService) {
    super(repository, mergeService, {
      operationName: '撤销',
      targetNoun: '待撤销',
      intentName: 'revert',
    })
  }

  /**
   * 计算 revert 真正会写入/覆盖的仓库相对路径。
   *
   * revert 不是“把源 diff 的路径逐个反向应用”这么简单：Git 用合并策略把目标
   * 提交的父树（根提交用空树）合并到当前 HEAD。实际结果可能在源提交路径之外，
   * 尤其是文件/目录冲突生成的替代路径。这里在不碰工作区、索引和引用的前提下
   * 用 merge-tree 算出结果树：
   *
   *   base = 目标提交 C
   *   ours = 当前 HEAD
   *   theirs = C 的父提交（根提交用空树）
   *
   * 再把结果树与 HEAD 的树比较，取得实际目标路径；任何冲突路径也并入集合。
   * 如果冲突导致出现源提交路径之外的路径，或明确报告 file/directory 冲突，
   * 首版保守阻止执行——真实替代名称无法可靠预测。
   *
   * @param {string} commit
   * @param {{ commit?: string, parents: string[] }} target
   * @param {string} headCommit
   * @param {string} [cwd]
   */
  async readTargetPaths(commit, target, headCommit, cwd = this.cwd) {
    const source = await this.readChangedPaths(commit, cwd)
    if (!source.ok) return { ...source, sourcePaths: [], conflicted: false, targetTree: '', expectedEmpty: false }
    let theirs = target.parents[0]
    if (!theirs) {
      const empty = await this.emptyTree(cwd)
      if (!empty.ok) {
        return { ok: false, paths: [], sourcePaths: source.paths, truncated: false, reason: empty.reason, record: empty.record, conflicted: false, targetTree: '', expectedEmpty: false }
      }
      theirs = empty.tree
    }
    const merge = await this.commands.runCapturingOutput({
      argv: ['merge-tree', '--write-tree', '-z', '--merge-base', commit, headCommit, theirs],
      intent: 'Simulate revert target tree',
      source: 'background',
      cwd,
      maxOutputBytes: COMMIT_READ_BYTES,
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
          ? '撤销目标路径的计算超出可读取上限（输出被截断），无法确认会覆盖哪些被忽略的本地文件。'
          : '无法在不写入工作区的情况下计算撤销的实际目标路径；为保护现有内容，已阻止执行。请升级 Git 或改用命令行完成这次撤销。',
        record: merge.record,
        conflicted: false,
        targetTree: '',
        expectedEmpty: false,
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
        reason: '无法在不写入工作区的情况下计算撤销的实际目标路径；为保护现有内容，已阻止执行。请改用命令行完成这次撤销。',
        record: merge.record,
        conflicted: false,
        targetTree: '',
        expectedEmpty: false,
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
      intent: 'Read revert target paths',
      source: 'background',
      cwd,
      maxOutputBytes: COMMIT_READ_BYTES,
    })
    if (!diff.record.ok || diff.record.outputTruncated === true) {
      return {
        ok: false,
        paths: [],
        sourcePaths: source.paths,
        truncated: diff.record.outputTruncated === true,
        reason: diff.record.outputTruncated === true
          ? '撤销目标路径的读取超出可读取上限（输出被截断），无法确认会覆盖哪些被忽略的本地文件。'
          : '无法读取撤销结果的目标路径，请刷新后重试。',
        record: diff.record,
        conflicted: exitCode === 1,
        targetTree,
        expectedEmpty: false,
      }
    }
    const resultEntries = [...conflictPaths, ...parseNameOnly(diff.stdout)]
    const sourceSet = new Set(source.paths)
    const generatedConflictPaths = exitCode === 1 ? resultEntries.filter((entry) => !sourceSet.has(entry)) : []
    const fileDirectoryConflict = String(merge.stdout ?? '').includes('CONFLICT (file/directory)')
    // 冲突时 Git 可能把目标写到替代路径。merge-tree 的替代名与真实 revert
    // 的替代名不同（真实名称含 “parent of <短 ID>”），首版不猜名称，直接阻止。
    if (fileDirectoryConflict || generatedConflictPaths.length) {
      return {
        ok: false,
        paths: [],
        sourcePaths: source.paths,
        truncated: false,
        reason: fileDirectoryConflict
          ? 'Git 会为回滚的文件与目录冲突生成替代路径；首版无法可靠预测所有实际写入路径。为保护现有内容，已阻止执行。请先处理目录冲突或改用命令行完成这次撤销。'
          : '撤销在冲突时会生成源提交之外的替代路径；首版无法可靠预测所有实际写入路径。为保护现有内容，已阻止执行。请先处理冲突或改用命令行完成这次撤销。',
        record: diff.record,
        conflicted: true,
        targetTree,
        expectedEmpty: false,
      }
    }
    // 源路径、merge-tree 的冲突路径与结果树相对 HEAD 的变更路径取并集：
    // 任何一处能指向被覆盖文件都要检查。源路径并集是保守兜底。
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
        reason: '撤销涉及的目标路径过多，无法逐项确认是否覆盖被忽略的本地文件；请改用命令行完成这次撤销。',
        record: diff.record,
        conflicted: exitCode === 1,
        targetTree,
        expectedEmpty: false,
      }
    }
    let expectedEmpty = false
    if (exitCode === 0) {
      // 空结果不会留下 REVERT_HEAD。预览时把“结果树等于 HEAD 树”记下来，
      // 执行后只有这个证据与干净状态同时成立，才允许分类为空结果。
      const headTree = await this.readTree(headCommit, cwd)
      if (!headTree.ok) {
        return {
          ok: false,
          paths: [],
          sourcePaths: source.paths,
          truncated: headTree.record?.outputTruncated === true,
          reason: headTree.record?.outputTruncated === true
            ? '读取当前分支的文件树时输出被截断，无法确认撤销是否会生成空结果。'
            : '无法读取当前分支的文件树，无法确认撤销是否会生成空结果。请刷新后重试。',
          record: headTree.record,
          conflicted: false,
          targetTree,
          expectedEmpty: false,
        }
      }
      expectedEmpty = targetTree === headTree.tree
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
      expectedEmpty,
    }
  }

  /** 读取某个提交的树 ID；失败或截断都不猜。 */
  async readTree(commit, cwd = this.cwd) {
    const record = await this.run(['rev-parse', '--verify', '--quiet', `${commit}^{tree}`], 'Read tree for revert', 'background', undefined, cwd)
    const tree = record.ok && record.outputTruncated !== true ? record.stdout.trim().toLowerCase() : ''
    return { ok: isCommitId(tree), tree, record }
  }

  /**
   * 预览撤销：只读取与校验，绝不执行。
   *
   * @param {unknown} input
   * @param {string} [operationId]
   */
  async prepareRevert(input, operationId) {
    const request = normalizeRevertRequest(input)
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
      return { ok: false, blocked: true, reason: '当前处于分离 HEAD 状态，请先切回本地分支再撤销提交。', plan: null, preview: null, state }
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
      return { ok: false, blocked: true, reason: '索引中还有未解决的冲突文件，请先处理后再撤销提交。', plan: null, preview: null, state }
    }
    if (state.files.length) {
      return { ok: false, blocked: true, reason: '工作区存在未提交的变更。GitGlass 不会自动 stash、清理或覆盖它们；请先提交或移除这些改动后再撤销提交。', plan: null, preview: null, state }
    }
    const head = await this.readHead('Read HEAD for revert', repo)
    if (!head.ok) {
      return {
        ok: false,
        blocked: true,
        reason: head.truncated ? '当前分支的提交读取被截断，无法确认撤销起点。请刷新后重试。' : '无法读取当前分支的提交，请确认仓库仍有提交后重试。',
        plan: null,
        preview: null,
        state,
      }
    }
    const target = await this.readCommit(commit, 'Read revert target commit', repo)
    if (!target.ok) return { ok: false, blocked: true, reason: target.reason, plan: null, preview: null, state }
    if (target.parents.length > 1) {
      return { ok: false, blocked: true, reason: '不能撤销合并提交；首版只支持普通、非合并提交。', plan: null, preview: null, state, target }
    }
    const targets = await this.readTargetPaths(commit, target, head.commit, repo)
    if (!targets.ok) {
      return {
        ok: false,
        blocked: true,
        reason: targets.reason,
        plan: null,
        preview: null,
        state,
      }
    }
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
        reason: `撤销会覆盖被忽略的本地文件或符号链接：${ignored.collisions.join('、')}。GitGlass 不会覆盖它们；请先备份或移除后再试。`,
        plan: null,
        preview: null,
        state,
      }
    }
    if (repo !== this.cwd) return { ok: false, blocked: true, reason: PREVIEW_EXPIRED, plan: null, preview: null }
    const argv = revertArgv(commit)
    const plan = this.plan(argv, REVERT_INTENT, operationId)
    const snapshot = {
      repo,
      branch: state.branch,
      head: head.commit,
      commit,
      expectedResultTree: targets.targetTree,
      expectedEmpty: targets.expectedEmpty,
    }
    this.repository.rememberPreview(plan.operationId, { family: 'revert', argv, intent: REVERT_INTENT, snapshot, commit })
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
        filesChanged: targets.sourcePaths.length,
        expectedEmpty: targets.expectedEmpty,
      },
      state,
    }
  }

  /**
   * 执行前重新读取全部决定性事实。
   *
   * @param {string} commit
   * @param {string} repo
   */
  async currentState(commit, repo) {
    const state = await this.repository.state(repo)
    if (!state.ok || state.records?.some((record) => !record.ok || record.outputTruncated)) {
      return { failure: state.error || '无法完整读取当前工作区状态，请刷新后重试。', state, repo, branch: '', head: '', commit: '', clean: false, operation: null, ignoredCollisions: [], expectedResultTree: '', expectedEmpty: false }
    }
    const head = await this.readHead('Read HEAD for revert', repo)
    if (!head.ok) {
      const failure = head.truncated ? '当前分支的提交读取被截断，无法确认撤销起点。' : '无法读取当前分支的提交，请刷新后重试。'
      return { failure, state, repo, branch: state.branch, head: '', commit: '', clean: false, operation: state.operation, ignoredCollisions: [], expectedResultTree: '', expectedEmpty: false }
    }
    const target = await this.readCommit(commit, 'Read revert target commit', repo)
    if (!target.ok) {
      return { failure: target.reason, state, repo, branch: state.branch, head: head.commit, commit: '', clean: false, operation: state.operation, ignoredCollisions: [], expectedResultTree: '', expectedEmpty: false }
    }
    if (target.parents.length > 1) {
      return { failure: '不能撤销合并提交；首版只支持普通、非合并提交。', state, repo, branch: state.branch, head: head.commit, commit: target.commit, clean: false, operation: state.operation, ignoredCollisions: [], expectedResultTree: '', expectedEmpty: false }
    }
    const index = await this.unmerged(repo)
    if (!index.ok) {
      const failure = index.truncated ? '未合并索引超出可读取上限（输出被截断），无法确认工作区状态。' : '无法读取未合并索引，请刷新后重试。'
      return { failure, state, repo, branch: state.branch, head: head.commit, commit: target.commit, clean: false, operation: state.operation, ignoredCollisions: [], expectedResultTree: '', expectedEmpty: false }
    }
    const targets = await this.readTargetPaths(commit, target, head.commit, repo)
    if (!targets.ok) {
      return { failure: targets.reason, state, repo, branch: state.branch, head: head.commit, commit: target.commit, clean: false, operation: state.operation, ignoredCollisions: [], expectedResultTree: '', expectedEmpty: false }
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
        expectedResultTree: targets.targetTree,
        expectedEmpty: targets.expectedEmpty,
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
      expectedResultTree: targets.targetTree,
      expectedEmpty: targets.expectedEmpty,
    }
  }

  /**
   * 执行预览过的撤销：先按快照复核，再让 Git 完成真正的 revert。
   *
   * @param {unknown} input
   * @param {string} [operationId]
   */
  async executeRevert(input, operationId) {
    const request = normalizeRevertRequest(input)
    if (!request.ok) {
      const record = this.rejectRevert(['revert'], request.reason)
      return { ok: false, blocked: true, reason: request.reason, outcome: 'failed', execution: null, record, state: null, conflicts: null, head: '', headShort: '' }
    }
    const commit = request.commit
    const preview = this.repository.takePreview(operationId, 'revert')
    if (!preview) {
      return { ok: false, blocked: true, reason: PREVIEW_EXPIRED, outcome: 'failed', execution: null, state: null, conflicts: null, head: '', headShort: '' }
    }
    if (preview.commit !== commit) {
      const reason = '这次撤销的目标与预览时不一致，请重新预览。'
      return { ok: false, blocked: true, reason, outcome: 'failed', execution: null, record: this.rejectRevert(revertArgv(commit), reason), state: null, conflicts: null, head: '', headShort: '' }
    }
    const repo = preview.snapshot.repo
    if (repo !== this.cwd) {
      const reason = describeStaleRevert(preview.snapshot, { repo: this.cwd })
      return { ok: false, blocked: true, reason, outcome: 'failed', execution: null, record: this.rejectRevert(preview.argv, reason), state: null, conflicts: null, head: '', headShort: '' }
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
        record: this.rejectRevert(preview.argv, current.failure),
        state: current.state,
        conflicts: null,
        head: '',
        headShort: '',
      }
    }
    // 切库可能发生在上面这些异步读取期间；执行固定到预览时的目录，但当前仓库
    // 必须仍是它，否则拒绝。
    const stale = describeStaleRevert(preview.snapshot, { ...current, repo: this.cwd })
    if (stale) {
      return { ok: false, blocked: true, reason: stale, outcome: 'failed', execution: null, record: this.rejectRevert(preview.argv, stale), state: current.state || null, conflicts: null, head: '', headShort: '' }
    }
    // 只有预计为空的这次执行需要固定 C locale 来稳定 Git 的空结果输出；
    // 普通非空撤销保持用户环境的本地化输出与钩子环境。
    const execution = await this.run(
      preview.argv,
      preview.intent,
      'user',
      operationId,
      repo,
      preview.snapshot.expectedEmpty ? EMPTY_OUTPUT_ENV : null,
    )
    return this.finishOutcome({
      execution,
      before: preview.snapshot.head,
      repo,
      expectedTree: preview.snapshot.expectedResultTree,
      expectedEmpty: preview.snapshot.expectedEmpty,
    })
  }

  /**
   * 执行后的统一收尾：重新读取 HEAD、父关系、树、未合并索引与工作区状态。
   * 任一决定性读取失败时都不报告成功——Git 退出 0 不等于可以确认结果。
   */
  async finishOutcome({ execution, before, repo, expectedTree = '', expectedEmpty = false }) {
    const state = await this.repository.state(repo)
    const conflicts = await this.merge.conflicts(repo)
    const head = await this.readHead('Read HEAD after revert', repo)
    const stateUnreadable = !state.ok || state.records?.some((record) => !record.ok || record.outputTruncated)
    const conflictsUnreadable = conflicts.ok !== true || conflicts.truncated === true
    let unconfirmed = ''
    if (stateUnreadable || conflictsUnreadable || !head.ok) {
      unconfirmed = '撤销已执行，但无法完整读取当前状态，结果无法确认。请刷新后检查当前分支、HEAD、工作区与冲突状态。'
    }
    let parents = []
    if (!unconfirmed && execution.ok !== true && head.commit && head.commit !== before) {
      // 退出码非 0 但 HEAD 已经移动：可能是提交钩子在提交后失败，也可能是其他
      // 进程同时改动了分支。不能简单说“没有完成”，也不能报成功。
      unconfirmed = '撤销已执行，但 Git 返回了失败状态且当前分支的提交已经变化，结果无法确认。请刷新后检查当前分支、HEAD、工作区与冲突状态。'
    }
    if (!unconfirmed && head.commit && head.commit !== before) {
      const record = await this.run(['rev-list', '--parents', '-n', '1', 'HEAD'], 'Read revert commit parents', 'background', undefined, repo)
      if (!record.ok || record.outputTruncated === true) {
        unconfirmed = '撤销已执行，但无法读取新提交的父关系，结果无法确认。请刷新后检查当前分支、HEAD、工作区与冲突状态。'
      } else {
        const tokens = record.stdout.trim().split(/\s+/).filter(Boolean)
        if (tokens.length !== 2 || tokens[0] !== head.commit || tokens[1] !== before) {
          unconfirmed = '撤销已执行，但新提交的父关系格式无法确认。请刷新后检查当前分支、HEAD、工作区与冲突状态。'
        } else {
          parents = [tokens[1]]
          if (expectedTree) {
            const tree = await this.readTree(head.commit, repo)
            if (!tree.ok) {
              unconfirmed = '撤销已执行，但无法读取新提交的文件树，结果无法确认。请刷新后检查当前分支、HEAD、工作区与冲突状态。'
            } else if (tree.tree !== expectedTree) {
              unconfirmed = '撤销已执行，但新提交的实际内容与预览时的计算结果不一致，结果无法确认。请刷新后检查当前分支、HEAD、工作区与冲突状态。'
            }
          }
        }
      }
    }
    const outcome = unconfirmed
      ? 'unconfirmed'
      : classifyRevertOutcome({
          ok: execution.ok,
          before,
          after: head.commit,
          parents,
          conflicted: conflicts.unmergedCount > 0,
          operation: conflicts.operation,
          files: state.ok ? state.files.length : -1,
          expectedEmpty,
          emptyConfirmed: isConfirmedEmptyRevert(execution),
        })
    const reason = unconfirmed || OUTCOME_REASONS[outcome] || ''
    return {
      ok: outcome === 'reverted',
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
  rejectRevert(argv, reason) {
    return this.commands.recordRejection({
      argv: Array.isArray(argv) ? argv : [],
      intent: REVERT_INTENT,
      source: 'user',
      cwd: this.cwd,
      stderr: reason,
      userMessage: reason,
    })
  }
}

module.exports = {
  RevertService,
  normalizeRevertRequest,
  describeStaleRevert,
  classifyRevertOutcome,
  isConfirmedEmptyRevert,
  revertArgv,
  operationBlockReason,
  REVERT_INTENT,
  PREVIEW_EXPIRED,
  OUTCOME_REASONS,
}
