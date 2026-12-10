// 交互式变基（首版）。
//
// 范围只有两件事：从历史视图选一个保留的基点，预览它之后**连续线性**的提交，
// 允许重排顺序，以及把某条提交 fixup 进计划中的前一条提交（保留前一条的说明）。
// 修改提交说明、删除提交、含合并提交的历史都不在首版范围，遇到就明确阻止。
//
// 四条真实 Git 事实决定这里的实现：
//   1. `git rebase -i` 需要有人改写 todo。GitGlass 不打开交互式编辑器：主进程按预览过的
//      计划生成 todo，用固定的 `GIT_SEQUENCE_EDITOR` 把它写进 Git 自己的
//      `rebase-merge/git-rebase-todo`。渲染层只能回传完整提交 ID 与 `pick`/`fixup`，
//      argv、todo、环境变量与工作目录全部由这里构造。
//   2. 变基真的改写提交：冲突时 Git 留下自己的 rebase 状态（`rebase-merge/`、`REBASE_HEAD`），
//      首版不替用户 `--continue` / `--abort`，只给出准确命令；冲突文件仍由已有冲突面板
//      从真实索引读取，重启后这些标记仍然在磁盘上，因此仍能识别。
//   3. 变基会像 checkout 一样**静默覆盖**被忽略的本地文件（它们从不出现在 `git status`
//      里）。因此预览与执行前都检查整个范围的改动路径，发现被忽略的本地内容就阻止执行，
//      绝不替用户 stash、清理或覆盖。
//   4. 改写已被远程引用包含的提交会让本地分支与已发布历史分叉，因此范围里的第一条提交
//      只要被任何远程跟踪引用包含，就阻止执行。
const path = require('node:path')
const { CommitSafetyService, CONTROL_CHARACTERS, MAX_AFFECTED_PATHS, COMMIT_READ_BYTES, isCommitId, parseNameOnly } = require('./commit-safety-service.cjs')
const { parseCommits } = require('./git-parsers.cjs')

const REBASE_INTENT = 'Start interactive rebase'
const PREVIEW_EXPIRED = '这份预览已过期，请重新预览后再执行。'
// 一次计划里能列出的提交上限：超出时无法逐条核对范围，宁可阻止也不截断。
const MAX_REBASE_COMMITS = 200
// 渲染层只能表达这两种操作。`fixup` 合入计划中的前一条提交，并丢弃自己的说明。
const ACTIONS = new Set(['pick', 'fixup'])
// `%s` 只有一行，因此用行分隔 + `\x1f` 字段分隔可以逐行解析；与历史列表同一套字段。
const RANGE_FORMAT = '--format=%H%x1f%P%x1f%s%x1f%an%x1f%aI'

/**
 * 计划里的单条操作。
 * @param {unknown} value
 * @returns {{ ok: boolean, reason: string, order: Array<{ commit: string, action: string }> }}
 */
function normalizeRebaseOrder(value) {
  const invalid = (reason) => ({ ok: false, reason, order: [] })
  if (!Array.isArray(value) || !value.length) return invalid('缺少改写计划，请重新预览。')
  if (value.length > MAX_REBASE_COMMITS) {
    return invalid(`单次最多改写 ${MAX_REBASE_COMMITS} 个提交；请选择一个更近的基点。`)
  }
  const order = []
  const seen = new Set()
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return invalid('改写计划格式无效，请重新预览。')
    if (Object.keys(entry).some((key) => key !== 'commit' && key !== 'action')) return invalid('改写计划包含不支持的内容，请重新预览。')
    if (!isCommitId(entry.commit)) return invalid('改写计划里的提交必须是完整的提交 ID。')
    if (typeof entry.action !== 'string' || !ACTIONS.has(entry.action)) return invalid('改写计划里只支持「保留」与「fixup」两种操作。')
    const commit = entry.commit.toLowerCase()
    if (seen.has(commit)) return invalid('改写计划里出现了重复的提交，请重新预览。')
    seen.add(commit)
    order.push({ commit, action: entry.action })
  }
  // fixup 只能合入它前面的一条提交，因此第一条必须是 pick。
  if (order[0].action !== 'pick') return invalid('计划中的第一条提交不能设为 fixup；fixup 需要合入前一条提交。')
  return { ok: true, reason: '', order }
}

/**
 * 变基请求只表达「保留哪个基点」与可选的「调整后的顺序」。
 * @param {unknown} input
 * @returns {{ ok: boolean, reason: string, base: string, order: Array<{ commit: string, action: string }> | null }}
 */
function normalizeRebaseRequest(input) {
  const invalid = (reason) => ({ ok: false, reason, base: '', order: null })
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid('缺少要保留的基点提交，请重新选择后再预览。')
  const candidate = /** @type {{ base?: unknown, order?: unknown }} */ (input)
  if (Object.keys(candidate).some((key) => key !== 'base' && key !== 'order')) return invalid('变基请求包含不支持的内容，请重新选择后再预览。')
  const base = candidate.base
  if (typeof base === 'string' && (base.length > 64 || CONTROL_CHARACTERS.test(base))) return invalid('要保留的基点提交无效，请重新选择后再预览。')
  if (!isCommitId(base)) return invalid('要保留的基点必须是完整的提交 ID。')
  if (candidate.order === undefined || candidate.order === null) {
    return { ok: true, reason: '', base: base.toLowerCase(), order: null }
  }
  const normalized = normalizeRebaseOrder(candidate.order)
  if (!normalized.ok) return invalid(normalized.reason)
  return { ok: true, reason: '', base: base.toLowerCase(), order: normalized.order }
}

/**
 * Git 自己的 todo：每条一行，只有命令与完整提交 ID。
 * 不写提交说明是有意的——说明可能包含引号或 shell 元字符，而这里要写进序列编辑器。
 *
 * @param {Array<{ commit: string, action: string }>} order
 * @returns {string}
 */
function rebaseTodo(order) {
  return order.map((entry) => `${entry.action} ${entry.commit}\n`).join('')
}

/** POSIX 单引号转义：内容只可能是十六进制 ID 与路径。 */
function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/**
 * 固定的序列编辑器命令。
 *
 * Git 会把 todo 路径作为额外参数附加到编辑器命令后面（`sh -c`）。末尾的 `#` 让这些
 * 附加参数变成 shell 注释：todo 路径本身可能含空格或 `&`，不参与命令解析。真正的
 * 写入目标是我们自己算出的绝对路径，内容来自主进程按计划生成的 todo。
 *
 * @param {string} todoText
 * @param {string} todoPath 绝对路径
 * @returns {string}
 */
function sequenceEditorCommand(todoText, todoPath) {
  return `printf ${shellSingleQuote(todoText)} > ${shellSingleQuote(todoPath)} #`
}

/**
 * 固定 argv：不打开编辑器、不受 `rebase.autostash` / `rebase.autosquash` 配置影响。
 * 基点始终是完整提交 ID，`--` 之后不会被当成选项。
 * @param {string} base
 * @returns {string[]}
 */
function rebaseArgv(base) {
  return ['rebase', '--interactive', '--no-autostash', '--no-autosquash', '--', base]
}

/**
 * 计划的身份：同一份顺序与操作组合才能复用同一次预览。
 * @param {Array<{ commit: string, action: string }>} order
 * @returns {string}
 */
function planSignature(order) {
  return order.map((entry) => `${entry.action}:${entry.commit}`).join('|')
}

/**
 * 按计划顺序生成展示用的提交清单与 fixup 目标。
 *
 * @param {Array<{ commit: string, action: string }>} order
 * @param {Map<string, string>} subjects 完整提交 ID → 提交说明首行
 * @returns {{ commits: Array<any>, result: Array<any> }}
 */
function describePlan(order, subjects) {
  let target = null
  const commits = order.map((entry) => {
    const subject = subjects.get(entry.commit) || ''
    const fixupTarget = entry.action === 'fixup' && target ? { ...target } : null
    if (entry.action === 'pick') {
      target = { commit: entry.commit, shortHash: entry.commit.slice(0, 7), subject }
    }
    return {
      commit: entry.commit,
      shortHash: entry.commit.slice(0, 7),
      subject,
      action: entry.action,
      fixupTarget,
    }
  })
  // 改写后仍会保留的提交：每个 pick 一条，被 fixup 的提交并入它前面的 pick。
  const result = []
  for (const entry of order) {
    if (entry.action === 'pick') {
      result.push({ commit: entry.commit, shortHash: entry.commit.slice(0, 7), subject: subjects.get(entry.commit) || '', folded: 0 })
      continue
    }
    if (result.length) result[result.length - 1].folded += 1
  }
  return { commits, result }
}

/**
 * 预览是否仍然成立。仓库、分支、HEAD、基点、范围、工作区与远程引用都必须与预览时一致；
 * 计划本身由 operationId 绑定，顺序变化会生成新的计划。
 *
 * @param {{ repo?: string, branch?: string, head?: string, base?: string, range?: string } | null | undefined} snapshot
 * @param {{ repo?: string, branch?: string, head?: string, base?: string, range?: string, clean?: boolean, operation?: string | null, remoteRefs?: string[] } | null | undefined} current
 * @returns {string} 空字符串表示仍然成立，否则是中文原因。
 */
function describeStaleRebase(snapshot, current) {
  if (!snapshot || !current) return PREVIEW_EXPIRED
  if (snapshot.repo !== current.repo) return '预览后切换了仓库，请重新预览这次变基。'
  if (current.operation) return '仓库在预览后进入了其他 Git 操作，请先完成或中止后重新预览。'
  if (current.clean !== true) return '工作区在预览后出现了改动，请先处理后再重新预览。'
  if (snapshot.branch !== current.branch) return '当前分支在预览后发生了变化，请重新预览这次变基。'
  if (snapshot.head !== current.head) return '当前分支的提交在预览后发生了变化，请重新预览这次变基。'
  if (snapshot.base !== current.base) return '要保留的基点在预览后发生了变化，请重新预览这次变基。'
  if (snapshot.range !== current.range) return '基点之后的提交在预览后发生了变化，请重新预览这次变基。'
  if (current.remoteRefs?.length) return '待改写的提交在预览后已被远程引用包含，请重新预览并确认远端历史。'
  return ''
}

/**
 * 由执行后的真实状态判断结局。冲突与「Git 停在变基状态」都以磁盘上的真实标记为准。
 *
 * @param {{ ok?: boolean, before?: string, after?: string, conflicted?: boolean, operation?: string | null }} facts
 * @returns {'rebased' | 'conflict' | 'stopped' | 'unchanged' | 'failed'}
 */
function classifyRebaseOutcome(facts = {}) {
  if (facts.conflicted) return 'conflict'
  if (facts.operation === 'rebase') return 'stopped'
  if (facts.ok !== true) return 'failed'
  if (!facts.after || facts.after === facts.before) return 'unchanged'
  return 'rebased'
}

const OUTCOME_REASONS = {
  rebased: '',
  conflict: '变基产生了冲突；Git 已停在变基状态并保留真实冲突文件。请在冲突面板解决并暂存冲突文件后，在终端运行 git rebase --continue 继续，或运行 git rebase --abort 放弃。',
  stopped: 'Git 停在变基状态；请在终端运行 git rebase --continue 完成，或运行 git rebase --skip 跳过这个提交，或运行 git rebase --abort 放弃。',
  unchanged: '顺序与操作和原历史一致，Git 没有改写任何提交。',
  failed: '变基没有完成，请查看命令账本中的诊断信息。',
}

class InteractiveRebaseService extends CommitSafetyService {
  /**
   * @param {any} repository
   * @param {any} [mergeService] 冲突/未合并索引读取复用合并模块：冲突列表只来自真实索引。
   */
  constructor(repository, mergeService) {
    super(repository, mergeService, { operationName: '交互式变基', targetNoun: '基点', intentName: 'interactive rebase' })
  }

  /**
   * 基点之后、当前 HEAD 之前的连续线性提交（从旧到新）。
   *
   * 先用 `merge-base` 确认基点确实在当前分支历史里（它总是退出 0，不会把正常的否定
   * 判断显示成失败），再用一次 `git log --reverse` 读取顺序、父提交与提交说明，最后
   * 逐条核对父关系：任何合并提交、任何断点都阻止执行。
   *
   * @param {string} base
   * @param {string} head
   * @param {string} repo
   * @returns {Promise<{ ok: boolean, reason: string, commits: Array<{ commit: string, parents: string[], subject: string, author: string, authoredAt: string }>, record?: any }>}
   */
  async readRange(base, head, repo) {
    const mergeBase = await this.run(['merge-base', base, head], 'Check rebase base is an ancestor', 'background', undefined, repo)
    if (!mergeBase.ok || mergeBase.outputTruncated === true) {
      return { ok: false, reason: '无法确认基点在当前分支历史中的位置，请刷新后重试。', commits: [], record: mergeBase }
    }
    if (mergeBase.stdout.trim().toLowerCase() !== base) {
      return { ok: false, reason: '所选基点不在当前分支的历史中；请选择一个当前分支上的提交作为基点。', commits: [], record: mergeBase }
    }
    if (base === head) {
      return { ok: false, reason: '所选提交就是当前 HEAD；它之后没有可改写的提交。', commits: [], record: mergeBase }
    }
    const record = await this.run(
      ['log', '--reverse', '--topo-order', '--no-color', RANGE_FORMAT, `${base}..${head}`],
      'Read commits after rebase base',
      'background',
      undefined,
      repo,
    )
    if (!record.ok || record.outputTruncated === true) {
      return {
        ok: false,
        reason: record.outputTruncated === true
          ? '基点之后的提交超出可读取上限（输出被截断），无法确认完整的改写范围。请选择一个更近的基点。'
          : '无法读取基点之后的提交，请刷新后重试。',
        commits: [],
        record,
      }
    }
    const commits = []
    for (const parsed of parseCommits(record.stdout)) {
      const commit = String(parsed.hash || '').toLowerCase()
      if (!isCommitId(commit)) {
        return { ok: false, reason: '基点之后的提交读取结果无法确认，请刷新后重试。', commits: [], record }
      }
      commits.push({
        commit,
        parents: (parsed.parents || []).map((parent) => String(parent).toLowerCase()),
        subject: String(parsed.subject || ''),
        author: String(parsed.author || ''),
        authoredAt: String(parsed.authoredAt || ''),
      })
    }
    if (!commits.length) {
      return { ok: false, reason: '基点之后没有可改写的提交；请选择一个更早的基点。', commits: [], record }
    }
    if (commits.length > MAX_REBASE_COMMITS) {
      return {
        ok: false,
        reason: `基点之后有 ${commits.length} 个提交，超过单次可改写的上限（${MAX_REBASE_COMMITS} 个）；请选择一个更近的基点。`,
        commits: [],
        record,
      }
    }
    for (let index = 0; index < commits.length; index += 1) {
      if (commits[index].parents.length > 1) {
        return {
          ok: false,
          reason: '待改写的范围包含合并提交；首版只支持连续线性历史，请选择一个位于合并提交之后的基点。',
          commits: [],
          record,
        }
      }
    }
    for (let index = 0; index < commits.length; index += 1) {
      const commit = commits[index]
      const expectedParent = index === 0 ? base : commits[index - 1].commit
      if (commit.parents.length !== 1 || commit.parents[0] !== expectedParent) {
        return {
          ok: false,
          reason: '基点之后的提交不是一条连续线性历史；首版只支持从基点开始的连续提交。',
          commits: [],
          record,
        }
      }
    }
    if (commits[commits.length - 1].commit !== head) {
      return { ok: false, reason: '基点之后的提交与当前 HEAD 不一致，请刷新后重试。', commits: [], record }
    }
    return { ok: true, reason: '', commits, record }
  }

  /**
   * 已包含这个提交的远程跟踪引用。`for-each-ref --contains` 退出 0，没有匹配时输出为空，
   * 因此一次正常的否定判断不会被记成失败。
   *
   * @param {string} commit
   * @param {string} repo
   * @returns {Promise<{ ok: boolean, reason: string, refs: string[] }>}
   */
  async containingRemoteRefs(commit, repo) {
    const record = await this.run(['for-each-ref', '--contains', commit, '--format=%(refname)', 'refs/remotes/'], 'Read remote refs containing rebase commits', 'background', undefined, repo)
    if (!record.ok || record.outputTruncated === true) {
      return {
        ok: false,
        reason: record.outputTruncated === true
          ? '远程引用列表超出可读取上限（输出被截断），无法确认待改写的提交是否已经发布。'
          : '无法读取远程引用，无法确认待改写的提交是否已经发布，请刷新后重试。',
        refs: [],
      }
    }
    const refs = [...new Set(record.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))]
    return { ok: true, reason: '', refs }
  }

  /**
   * 整个范围会碰到的路径：变基会像 checkout 一样覆盖它们，因此要检查被忽略的本地内容。
   * 一次 `git log --name-only -z` 拿到所有提交改动过的路径（重命名的旧路径与新路径都在），
   * 再交给已有的被忽略内容检查。
   *
   * @param {string} base
   * @param {string} head
   * @param {string} repo
   * @returns {Promise<{ ok: boolean, reason: string, paths: string[] }>}
   */
  async rangePaths(base, head, repo) {
    const { record, stdout } = await this.commands.runCapturingOutput({
      argv: ['log', '--format=', '--name-only', '-z', '--no-merges', `${base}..${head}`],
      intent: 'Read paths changed by rebase range',
      source: 'background',
      cwd: repo,
      maxOutputBytes: COMMIT_READ_BYTES,
    })
    if (!record.ok || record.outputTruncated === true) {
      return {
        ok: false,
        reason: record.outputTruncated === true
          ? '待改写范围改动的文件过多（输出被截断），无法确认会覆盖哪些被忽略的本地文件。请选择一个更近的基点。'
          : '无法读取待改写范围改动的文件，请刷新后重试。',
        paths: [],
      }
    }
    const paths = [...new Set(parseNameOnly(stdout))]
    if (paths.length > MAX_AFFECTED_PATHS) {
      return { ok: false, reason: '待改写范围涉及的文件过多，无法逐项确认是否覆盖被忽略的本地文件；请选择一个更近的基点。', paths: [] }
    }
    return { ok: true, reason: '', paths }
  }

  /** 预览：只读取与校验，绝不执行。 */
  async prepareRebase(input, operationId) {
    const request = normalizeRebaseRequest(input)
    if (!request.ok) return { ok: false, blocked: true, reason: request.reason, plan: null, preview: null }
    const repo = this.cwd
    const base = request.base
    const state = await this.repository.state(repo)
    if (!state.ok || state.records?.some((record) => !record.ok || record.outputTruncated)) {
      return { ok: false, blocked: true, reason: state.error || '无法完整读取当前工作区状态，请刷新后重试。', plan: null, preview: null, state }
    }
    if (state.operation) {
      return { ok: false, blocked: true, reason: operationBlockReason(state.operation), plan: null, preview: null, state }
    }
    if (state.branch === 'DETACHED HEAD') {
      return { ok: false, blocked: true, reason: '当前处于分离 HEAD 状态，请先切回本地分支再变基。', plan: null, preview: null, state }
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
      return { ok: false, blocked: true, reason: '索引中还有未解决的冲突文件，请先处理后再变基。', plan: null, preview: null, state }
    }
    if (state.files.length) {
      return { ok: false, blocked: true, reason: '工作区存在未提交的变更。GitGlass 不会自动 stash、清理或覆盖它们；请先提交或移除这些改动后再变基。', plan: null, preview: null, state }
    }
    const head = await this.readHead(undefined, repo)
    if (!head.ok) {
      return {
        ok: false,
        blocked: true,
        reason: head.truncated ? '当前分支的提交读取被截断，无法确认变基起点。请刷新后重试。' : '无法读取当前分支的提交，请确认仓库仍有提交后重试。',
        plan: null,
        preview: null,
        state,
      }
    }
    const baseCommit = await this.readCommit(base, 'Read rebase base commit', repo)
    if (!baseCommit.ok) return { ok: false, blocked: true, reason: baseCommit.reason, plan: null, preview: null, state }
    const range = await this.readRange(base, head.commit, repo)
    if (!range.ok) return { ok: false, blocked: true, reason: range.reason, plan: null, preview: null, state }
    // 范围里的第一条提交被任何远程引用包含，就说明这段历史已经发布；改写会让本地分支分叉。
    const published = await this.containingRemoteRefs(range.commits[0].commit, repo)
    if (!published.ok) return { ok: false, blocked: true, reason: published.reason, plan: null, preview: null, state }
    if (published.refs.length) {
      return {
        ok: false,
        blocked: true,
        reason: `待改写的提交已被远程引用包含：${published.refs.join('、')}。改写会让本地分支与已发布的远程历史分叉；首版不提供这个操作，请先确认远端历史。`,
        plan: null,
        preview: null,
        state,
        remoteRefs: published.refs,
      }
    }
    const paths = await this.rangePaths(base, head.commit, repo)
    if (!paths.ok) return { ok: false, blocked: true, reason: paths.reason, plan: null, preview: null, state }
    const ignored = await this.findProtectedCollisions(paths.paths, repo)
    if (!ignored.ok) return { ok: false, blocked: true, reason: ignored.reason, reasonCode: ignored.reasonCode || '', reasonParams: ignored.reasonParams || null, plan: null, preview: null, state }
    if (ignored.collisions.length) {
      return {
        ok: false,
        blocked: true,
        reason: `变基会覆盖被忽略的本地文件或符号链接：${ignored.collisions.join('、')}。GitGlass 不会覆盖它们；请先备份或移除后再试。`,
        plan: null,
        preview: null,
        state,
      }
    }
    const subjects = new Map(range.commits.map((commit) => [commit.commit, commit.subject]))
    // 原始范围顺序：预览与执行都用它判断「计划是否真的改了东西」。
    const naturalOrder = range.commits.map((commit) => ({ commit: commit.commit, action: 'pick' }))
    const order = request.order || naturalOrder
    const planError = describeOrderError(order, range.commits)
    if (planError) return { ok: false, blocked: true, reason: planError, plan: null, preview: null, state }
    // 切库可能发生在上面这些异步读取期间：预览必须属于仍在打开的仓库。
    if (repo !== this.cwd) return { ok: false, blocked: true, reason: PREVIEW_EXPIRED, plan: null, preview: null }
    const todoPath = await this.todoPath(repo)
    if (!todoPath.ok) return { ok: false, blocked: true, reason: todoPath.reason, plan: null, preview: null, state }
    const todo = rebaseTodo(order)
    const argv = rebaseArgv(base)
    const plan = this.plan(argv, REBASE_INTENT, operationId)
    const snapshot = { repo, branch: state.branch, head: head.commit, base, range: planSignature(naturalOrder) }
    this.repository.rememberPreview(plan.operationId, {
      family: 'rebase',
      argv,
      intent: REBASE_INTENT,
      snapshot,
      base,
      order,
      // 执行时用同一份 todo 与序列编辑器：预览过的顺序就是真正写进 Git 的顺序。
      env: { GIT_SEQUENCE_EDITOR: sequenceEditorCommand(todo, todoPath.path) },
      todo,
      // 执行后核对提交说明用：完整提交 ID → 预览时读到的提交说明首行。
      subjects: Object.fromEntries(subjects),
    })
    const described = describePlan(order, subjects)
    return {
      ok: true,
      blocked: false,
      reason: '',
      plan,
      preview: {
        base,
        baseShort: base.slice(0, 7),
        baseSubject: baseCommit.subject,
        branch: state.branch,
        head: head.commit,
        headShort: head.commit.slice(0, 7),
        commits: described.commits,
        result: described.result,
        rewritten: order.length,
        resulting: described.result.length,
        todo,
        // 「原样保留、没有 fixup」的计划不会产生任何改写：界面禁用确认，执行时也会拒绝。
        noop: planSignature(order) === planSignature(naturalOrder),
      },
      state,
    }
  }

  /**
   * `git-rebase-todo` 的绝对路径。Git 在执行序列编辑器前就把 todo 写在这里；
   * `--git-path` 会照顾工作树（`.git` 是文件的情况），相对结果按仓库根目录解析。
   *
   * @param {string} repo
   * @returns {Promise<{ ok: boolean, reason: string, path: string }>}
   */
  async todoPath(repo) {
    const record = await this.run(['rev-parse', '--git-path', 'rebase-merge/git-rebase-todo'], 'Read rebase todo path', 'background', undefined, repo)
    const raw = record.ok ? record.stdout.trim() : ''
    if (!raw || record.outputTruncated === true || CONTROL_CHARACTERS.test(raw)) {
      return { ok: false, reason: '无法确认 Git 的变基计划文件位置，请刷新后重试。', path: '' }
    }
    return { ok: true, reason: '', path: path.resolve(repo, raw) }
  }

  /**
   * 执行前重新读取全部决定性事实。`failure` 非空表示复核本身读不到完整事实。
   *
   * @param {string} base
   * @param {string} repo
   */
  async currentFacts(base, repo) {
    const state = await this.repository.state(repo)
    if (!state.ok || state.records?.some((record) => !record.ok || record.outputTruncated)) {
      return { failure: state.error || '无法完整读取当前工作区状态，请刷新后重试。', state, repo, branch: '', head: '', base: '', range: '', clean: false, operation: null, remoteRefs: [] }
    }
    const head = await this.readHead('Read HEAD for interactive rebase', repo)
    if (!head.ok) {
      const failure = head.truncated ? '当前分支的提交读取被截断，无法确认变基起点。' : '无法读取当前分支的提交，请刷新后重试。'
      return { failure, state, repo, branch: state.branch, head: '', base: '', range: '', clean: false, operation: state.operation, remoteRefs: [] }
    }
    const index = await this.unmerged(repo)
    if (!index.ok) {
      const failure = index.truncated ? '未合并索引超出可读取上限（输出被截断），无法确认工作区状态。' : '无法读取未合并索引，请刷新后重试。'
      return { failure, state, repo, branch: state.branch, head: head.commit, base: '', range: '', clean: false, operation: state.operation, remoteRefs: [] }
    }
    const baseCommit = await this.readCommit(base, 'Read rebase base commit', repo)
    if (!baseCommit.ok) {
      return { failure: baseCommit.reason, state, repo, branch: state.branch, head: head.commit, base: '', range: '', clean: false, operation: state.operation, remoteRefs: [] }
    }
    const range = await this.readRange(base, head.commit, repo)
    if (!range.ok) {
      return { failure: range.reason, state, repo, branch: state.branch, head: head.commit, base: baseCommit.commit, range: '', clean: false, operation: state.operation, remoteRefs: [] }
    }
    const published = await this.containingRemoteRefs(range.commits[0].commit, repo)
    if (!published.ok) {
      return { failure: published.reason, state, repo, branch: state.branch, head: head.commit, base: baseCommit.commit, range: '', clean: false, operation: state.operation, remoteRefs: [] }
    }
    const paths = await this.rangePaths(base, head.commit, repo)
    if (!paths.ok) {
      return { failure: paths.reason, state, repo, branch: state.branch, head: head.commit, base: baseCommit.commit, range: '', clean: false, operation: state.operation, remoteRefs: [] }
    }
    const ignored = await this.findProtectedCollisions(paths.paths, repo)
    if (!ignored.ok) {
      return { failure: ignored.reason, failureCode: ignored.reasonCode || '', failureParams: ignored.reasonParams || null, state, repo, branch: state.branch, head: head.commit, base: baseCommit.commit, range: '', clean: false, operation: state.operation, remoteRefs: [] }
    }
    if (ignored.collisions.length) {
      return {
        failure: `变基会覆盖被忽略的本地文件或符号链接：${ignored.collisions.join('、')}。GitGlass 不会覆盖它们；请先备份或移除后再试。`,
        state,
        repo,
        branch: state.branch,
        head: head.commit,
        base: baseCommit.commit,
        range: '',
        clean: false,
        operation: state.operation,
        remoteRefs: [],
      }
    }
    return {
      failure: '',
      state,
      repo,
      branch: state.branch,
      head: head.commit,
      base: baseCommit.commit,
      range: planSignature(range.commits.map((commit) => ({ commit: commit.commit, action: 'pick' }))),
      clean: state.files.length === 0 && index.count === 0,
      operation: state.operation,
      remoteRefs: published.refs,
    }
  }

  /** 执行预览过的变基：先按快照复核，再让 Git 完成真正的 rebase。 */
  async executeRebase(input, operationId) {
    const request = normalizeRebaseRequest(input)
    if (!request.ok) {
      const record = this.rejectRebase(['rebase'], request.reason)
      return { ok: false, blocked: true, reason: request.reason, outcome: 'failed', execution: null, record, state: null, conflicts: null, head: '', headShort: '' }
    }
    const preview = this.repository.takePreview(operationId, 'rebase')
    if (!preview) {
      return { ok: false, blocked: true, reason: PREVIEW_EXPIRED, outcome: 'failed', execution: null, state: null, conflicts: null, head: '', headShort: '' }
    }
    if (preview.base !== request.base) {
      const reason = '这次变基的基点与预览时不一致，请重新预览。'
      return { ok: false, blocked: true, reason, outcome: 'failed', execution: null, record: this.rejectRebase(preview.argv, reason), state: null, conflicts: null, head: '', headShort: '' }
    }
    // 顺序也必须与预览时逐条一致：渲染层不能用旧 operationId 提交另一份计划。
    if (request.order && planSignature(request.order) !== planSignature(preview.order)) {
      const reason = '这次变基的顺序与预览时不一致，请重新预览。'
      return { ok: false, blocked: true, reason, outcome: 'failed', execution: null, record: this.rejectRebase(preview.argv, reason), state: null, conflicts: null, head: '', headShort: '' }
    }
    // 原样保留、没有 fixup 的计划不会改写任何提交：预览时界面已禁用确认，执行前
    // 再按真实范围复核一次，绝不让一次「看起来没变化」的计划真的重写历史。
    if (planSignature(preview.order) === preview.snapshot.range) {
      const reason = '计划没有任何变化：请先调整顺序或把一条提交设为 fixup。'
      return { ok: false, blocked: true, reason, outcome: 'failed', execution: null, record: this.rejectRebase(preview.argv, reason), state: null, conflicts: null, head: '', headShort: '' }
    }
    const repo = preview.snapshot.repo
    if (repo !== this.cwd) {
      const reason = describeStaleRebase(preview.snapshot, { repo: this.cwd })
      return { ok: false, blocked: true, reason, outcome: 'failed', execution: null, record: this.rejectRebase(preview.argv, reason), state: null, conflicts: null, head: '', headShort: '' }
    }
    const current = await this.currentFacts(preview.base, repo)
    if (current.failure) {
      return {
        ok: false,
        blocked: true,
        reason: current.failure,
        reasonCode: current.failureCode || '',
        reasonParams: current.failureParams || null,
        outcome: 'failed',
        execution: null,
        record: this.rejectRebase(preview.argv, current.failure),
        state: current.state,
        conflicts: null,
        head: '',
        headShort: '',
      }
    }
    // 切库与提交可能发生在上面这些异步读取期间；最后按当前仓库复核一次。
    const stale = describeStaleRebase(preview.snapshot, { ...current, repo: this.cwd })
    if (stale) {
      return { ok: false, blocked: true, reason: stale, outcome: 'failed', execution: null, record: this.rejectRebase(preview.argv, stale), state: current.state || null, conflicts: null, head: '', headShort: '' }
    }
    const execution = await this.commands.run({
      argv: preview.argv,
      intent: preview.intent,
      source: 'user',
      operationId,
      cwd: repo,
      env: preview.env,
    })
    return this.finishOutcome({ execution, preview, repo })
  }

  /**
   * 执行后的统一收尾：重新读取 HEAD、未合并索引与分支状态，并按真实结果核对改写后的
   * 顺序与提交说明。Git 退出 0 不等于结果可以确认——读不到就是「无法确认」。
   */
  async finishOutcome({ execution, preview, repo }) {
    const state = await this.repository.state(repo)
    const conflicts = await this.merge.conflicts(repo)
    const head = await this.readHead('Read HEAD after interactive rebase', repo)
    const stateUnreadable = !state.ok || state.records?.some((record) => !record.ok || record.outputTruncated)
    const conflictsUnreadable = conflicts.ok !== true || conflicts.truncated === true
    let unconfirmed = ''
    if (stateUnreadable || conflictsUnreadable || !head.ok) {
      unconfirmed = '变基已执行，但无法完整读取当前状态，请刷新后检查当前分支、HEAD、工作区与冲突状态。'
    }
    const outcome = unconfirmed
      ? 'unconfirmed'
      : classifyRebaseOutcome({
          ok: execution.ok,
          before: preview.snapshot.head,
          after: head.commit,
          conflicted: conflicts.unmergedCount > 0,
          operation: conflicts.operation,
        })
    let verification = null
    if (!unconfirmed && outcome === 'rebased') {
      verification = await this.verifyRewrite(preview, head.commit, repo)
      if (!verification.ok) unconfirmed = verification.reason
    }
    const finalOutcome = unconfirmed ? 'unconfirmed' : outcome
    const reason = unconfirmed || OUTCOME_REASONS[finalOutcome] || ''
    return {
      ok: finalOutcome === 'rebased' && verification?.ok === true,
      blocked: false,
      outcome: finalOutcome,
      reason,
      execution,
      state,
      conflicts,
      head: head.commit,
      headShort: head.commit ? head.commit.slice(0, 7) : '',
      verification,
    }
  }

  /**
   * 核对改写后的真实历史：从基点开始重新读取连续线性提交，逐条比对「保留的提交」
   * 与它们的提交说明。顺序、数量或说明任何一项对不上都算无法确认。
   *
   * @param {{ base: string, order: Array<{ commit: string, action: string }>, todo: string, subjects?: Record<string, string> }} preview
   * @param {string} head
   * @param {string} repo
   */
  async verifyRewrite(preview, head, repo) {
    const chain = await this.readRange(preview.base, head, repo)
    if (!chain.ok) {
      return { ok: false, reason: '变基已执行，但无法读取改写后的连续提交，请刷新后核对当前分支。', expected: [], actual: [] }
    }
    const expected = preview.order.filter((entry) => entry.action === 'pick')
    const actual = chain.commits
    const expectedSubjects = expected.map((entry) => entry.commit)
    const actualSubjects = actual.map((commit) => commit.subject)
    if (actual.length !== expected.length) {
      return {
        ok: false,
        reason: `变基已执行，但改写后的提交数量（${actual.length}）与计划保留的提交数量（${expected.length}）不一致。请刷新后核对当前分支。`,
        expected: expectedSubjects,
        actual: actualSubjects,
      }
    }
    for (let index = 0; index < expected.length; index += 1) {
      const expectedSubject = (preview.subjects?.[expected[index].commit] ?? '').trim()
      if (expectedSubject && expectedSubject !== actual[index].subject.trim()) {
        return {
          ok: false,
          reason: `变基已执行，但第 ${index + 1} 个保留提交的说明与计划不一致。请刷新后核对当前分支。`,
          expected: expectedSubjects,
          actual: actualSubjects,
        }
      }
    }
    return { ok: true, reason: '', expected: expectedSubjects, actual: actualSubjects }
  }

  /** 本地拒绝也进账本：同一条意图，明确「未执行 Git 命令」，绝不伪装成执行失败。 */
  rejectRebase(argv, reason) {
    return this.commands.recordRejection({
      argv: Array.isArray(argv) ? argv : [],
      intent: REBASE_INTENT,
      source: 'user',
      cwd: this.cwd,
      stderr: reason,
      userMessage: reason,
    })
  }
}

/**
 * 计划必须正好覆盖基点之后的提交：不能少、不能多、不能重复。
 * @param {Array<{ commit: string, action: string }>} order
 * @param {Array<{ commit: string }>} commits
 * @returns {string} 空字符串表示通过
 */
function describeOrderError(order, commits) {
  if (order.length !== commits.length) return '改写计划与基点之后的提交数量不一致，请重新预览。'
  const expected = new Set(commits.map((commit) => commit.commit))
  const seen = new Set()
  for (const entry of order) {
    if (!expected.has(entry.commit)) return '改写计划包含基点之后范围以外的提交，请重新预览。'
    if (seen.has(entry.commit)) return '改写计划里出现了重复的提交，请重新预览。'
    seen.add(entry.commit)
  }
  return ''
}

/**
 * 进行中的其他 Git 操作。合并可以在冲突面板里继续或中止，其余操作首版只提供终端恢复方式。
 * @param {string} kind
 * @returns {string}
 */
function operationBlockReason(kind) {
  if (kind === 'merge') return '仓库正在进行合并。请先在冲突面板完成或中止合并后再变基。'
  if (kind === 'rebase') return '仓库正在进行变基操作。请先在终端完成或中止后再开始新的变基。'
  if (kind === 'cherry-pick') return '仓库正在进行遴选提交。请先在终端完成或中止后再变基。'
  if (kind === 'revert') return '仓库正在进行回滚提交操作。请先在终端完成或中止后再变基。'
  return '仓库正在进行其他 Git 操作。请先在终端完成或中止后再变基。'
}

module.exports = {
  InteractiveRebaseService,
  normalizeRebaseRequest,
  normalizeRebaseOrder,
  rebaseTodo,
  sequenceEditorCommand,
  rebaseArgv,
  planSignature,
  describePlan,
  describeOrderError,
  describeStaleRebase,
  classifyRebaseOutcome,
  operationBlockReason,
  REBASE_INTENT,
  PREVIEW_EXPIRED,
  OUTCOME_REASONS,
  MAX_REBASE_COMMITS,
}
