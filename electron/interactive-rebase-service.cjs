// 交互式变基（首版）。
//
// 范围只有两件事：从历史视图选一个保留的基点，预览它之后**连续线性**的提交，
// 允许重排顺序，以及把某条提交 fixup 进计划中的前一条提交（保留前一条的说明）。
// 修改提交说明、删除提交、含合并提交的历史都不在首版范围，遇到就明确阻止。
//
// 五条真实 Git 事实决定这里的实现：
//   1. `git rebase -i` 需要有人改写 todo。GitGlass 不打开交互式编辑器：主进程按预览过的
//      计划生成 todo，用固定的 `GIT_SEQUENCE_EDITOR` 把它写进 Git 自己的
//      `rebase-merge/git-rebase-todo`。渲染层只能回传完整提交 ID 与 `pick`/`fixup`，
//      argv、todo、环境变量与工作目录全部由这里构造。
//   2. 变基真的改写提交：冲突时 Git 留下自己的 rebase 状态（`rebase-merge/`、`REBASE_HEAD`），
//      首版不替用户 `--continue` / `--abort`，只给出准确命令；冲突文件仍由已有冲突面板
//      从真实索引读取，重启后这些标记仍然在磁盘上，因此仍能识别。
//   3. 变基会像 checkout 一样**静默覆盖或删除**被忽略的本地文件（它们从不出现在
//      `git status` 里）。第一次检出基点会写回/删除基点与 HEAD 之间的每个路径，改名提交
//      还会动到旧路径；重排之后 Git 的目录改名映射与冲突路径可能落在范围 diff 之外。
//      因此预览与执行前都按真实写入路径检查，无法可靠判断时直接拒绝。
//   4. 改写已被远程引用包含的提交会让本地分支与已发布历史分叉，因此范围里的第一条提交
//      只要被任何远程跟踪引用包含，就阻止执行。
//   5. `git rebase` 作用在**当前分支**上。分支引用必须在 Git 写入前的最后关口再核对一次，
//      并且把预览时的分支作为显式目标交给 Git，避免复核与写入之间切换分支改写错对象。
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { CommitSafetyService, CONTROL_CHARACTERS, MAX_AFFECTED_PATHS, COMMIT_READ_BYTES, isCommitId, parseNameOnly } = require('./commit-safety-service.cjs')
const { parseCommits, parseNameStatusZ } = require('./git-parsers.cjs')
const { resolveGitDirectory } = require('./repository-service.cjs')

const REBASE_INTENT = 'Start interactive rebase'
const PREVIEW_EXPIRED = '这份预览已过期，请重新预览后再执行。'
// 序列编辑器在 Git 接手后发现分支/提交清单与预览不一致时写下的标记内容。
const REFUSAL_MARKER = 'gitglass-rebase-refused'
// 编辑器拒绝时的原因：Git 已经接手，但一行都没改写。三类原因分开说明。
const REFUSED_REASON = 'Git 开始改写前发现分支或提交清单已经变化，已放弃这次变基；仓库未改动。请重新预览。'
const REFUSED_FILES_REASON = 'Git 开始改写前发现写入路径上出现了被忽略的本地文件或符号链接，已放弃这次变基；仓库未改动。请先备份或移除它们后重新预览。'
const REFUSED_CHECK_REASON = 'Git 开始改写前无法可靠检查写入路径上的本地内容，已放弃这次变基；仓库未改动。请刷新后重新预览。'
// 路径清单的结束标记。最后一行是 `<sentinel> <行数>`：截断会丢掉它，或让它与行数
// 对不上，两种情况都按检查失败拒绝。
const MANIFEST_SENTINEL = '# gitglass-manifest-end'

/**
 * 按编辑器给出的类别选择原因。
 * @param {string} kind
 * @returns {string}
 */
function refusedReason(kind) {
  if (kind === 'files') return REFUSED_FILES_REASON
  if (kind === 'check') return REFUSED_CHECK_REASON
  return REFUSED_REASON
}
const BISECT_BLOCK_REASON = '仓库正在进行二分查找（git bisect）。二分期间改写历史会破坏正在定位的范围；请先运行 git bisect reset 结束二分后再变基。'
// 一次计划里能列出的提交上限：超出时无法逐条核对范围，宁可阻止也不截断。
const MAX_REBASE_COMMITS = 200
// 目录改名会让 Git 把提交写到范围 diff 之外的路径，只有逐步模拟才能确认；模拟是
// 每条提交两次 Git 调用，因此给这条少见路径一个明确上限，超出就拒绝而不是猜。
const MAX_SIMULATED_STEPS = 40
// 这些冲突类型会让 Git 把其中一侧「改名保存」到替代路径（`foo~<id>`、`foo~HEAD`）。
// 替代名的具体形式取决于当时的合并状态（模拟与真实 rebase 实测并不相同），因此出现
// 任何一种都拒绝执行，而不是猜一个名字去检查。
const ALTERNATIVE_PATH_CONFLICTS = [
  'CONFLICT (file/directory)',
  'CONFLICT (distinct types)',
  'CONFLICT (distinct modes)',
]
// 渲染层只能表达这两种操作。`fixup` 合入计划中的前一条提交，并丢弃自己的说明。
const ACTIONS = new Set(['pick', 'fixup'])
// `%s` 只有一行，因此用行分隔 + `\x1f` 字段分隔可以逐行解析；与历史列表同一套字段。
// `--no-show-signature` 是必需的：`log.showSignature=true` 会往结构化输出里插入
// “Good signature”/“No signature”行，把范围和路径解析全部打乱。
const RANGE_FORMAT = '--format=%H%x1f%P%x1f%s%x1f%an%x1f%aI'
const NO_SIGNATURE = '--no-show-signature'
// 树对象 ID 与提交 ID 同形（SHA-1 40 位 / SHA-256 64 位），复用 isCommitId 校验。
const isObjectId = isCommitId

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
 *
 * 执行必须带上与预览完全一致的完整 order：缺少 order 时无法证明用户确认的是同一份
 * 计划，因此按本地拒绝处理，而不是退回主进程里记住的那一份。
 *
 * @param {unknown} input
 * @param {{ requireOrder?: boolean }} [options]
 * @returns {{ ok: boolean, reason: string, base: string, order: Array<{ commit: string, action: string }> | null }}
 */
function normalizeRebaseRequest(input, options = {}) {
  const invalid = (reason) => ({ ok: false, reason, base: '', order: null })
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid('缺少要保留的基点提交，请重新选择后再预览。')
  const candidate = /** @type {{ base?: unknown, order?: unknown }} */ (input)
  if (Object.keys(candidate).some((key) => key !== 'base' && key !== 'order')) return invalid('变基请求包含不支持的内容，请重新选择后再预览。')
  const base = candidate.base
  if (typeof base === 'string' && (base.length > 64 || CONTROL_CHARACTERS.test(base))) return invalid('要保留的基点提交无效，请重新选择后再预览。')
  if (!isCommitId(base)) return invalid('要保留的基点必须是完整的提交 ID。')
  if (candidate.order === undefined || candidate.order === null) {
    if (options.requireOrder === true) return invalid('执行变基必须带上预览时的完整顺序，请重新预览后再执行。')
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
 * 找出同时以「文件」和「目录」身份出现的路径。
 *
 * 变基的写入集合里，如果一个路径既是某个文件，又是另一个路径的上级目录，Git 在文件/
 * 目录冲突中会生成 `foo~HEAD` 这类替代路径，名字取决于当时的合并状态。这里不做预测，
 * 调用方据此在写入前拒绝。
 *
 * 排序后只需比较相邻两项：`P/...` 一定紧跟在 `P` 之后（`/` 小于任何文件名字符）。
 *
 * @param {string[] | Set<string>} paths
 * @returns {string} 冲突的路径，没有冲突时返回空字符串
 */
function fileDirectoryCollision(paths) {
  const sorted = [...new Set(paths)].sort()
  for (let index = 0; index < sorted.length - 1; index += 1) {
    if (sorted[index + 1].startsWith(`${sorted[index]}/`)) return sorted[index]
  }
  return ''
}

/**
 * 序列编辑器执行的核对脚本。
 *
 * 编辑器是**唯一**在「主进程写前校验通过」与「Git 开始改写」之间执行的代码，因此它
 * 承担最后一道核对：分支引用、HEAD、当前分支、Git 即将重放的提交清单，以及写入路径
 * 在磁盘上的真实占用（`pre-rebase` 钩子在这之前运行，可以新建被忽略的本地文件）。
 *
 * 写入路径通过**清单文件**传入，脚本内容与命令行长度都不随路径数量增长。路径按行
 * 分隔：主进程在调用前已经用 `isRepositoryRelativePath` 排除了含控制字符的路径，因此
 * 换行不会出现在单个路径里。
 *
 * 脚本里的检查尽量用 shell 内建（`test`、参数展开），Git 只做两次批量查询：
 * `check-ignore --stdin` 一次判定所有已存在路径，`ls-files --others --ignored` 一次
 * 列出目标目录内被忽略的内容。
 *
 * 拒绝时写入 `<marker> <kind> <head>`，kind 区分 `branch`（分支或提交清单变化）、
 * `files`（文件保护）与 `check`（检查本身失败），供上层给出不同的原因。
 *
 * @returns {string}
 */
function rebaseGuardScript() {
  return [
    '#!/bin/sh',
    '# GitGlass 序列编辑器：Git 接手后、改写前的最后一道核对。',
    '# argv: manifest todoFile todoPath refusal head branch base',
    'manifest=$1; todo_file=$2; todo_path=$3; refusal=$4; head=$5; branch=$6; base=$7',
    '',
    'refuse() {',
    `  printf '%s %s %s' ${shellSingleQuote(REFUSAL_MARKER)} "$1" "$(git rev-parse --verify --quiet HEAD)" > "$refusal"`,
    '  exit 1',
    '}',
    '',
    '# 1) 分支、HEAD 与提交清单必须仍是预览时的那一份。',
    '[ "$(git rev-parse --verify --quiet HEAD)" = "$head" ] || refuse branch',
    '[ "$(git symbolic-ref --short -q HEAD)" = "$branch" ] || refuse branch',
    '[ "$(git rev-parse --verify --quiet "refs/heads/$branch")" = "$head" ] || refuse branch',
    '[ -n "$(git rev-list --reverse "$base..HEAD")" ] || refuse branch',
    '[ "$(git rev-list --reverse "$base..HEAD")" = "$(git rev-list --reverse "$base..$head")" ] || refuse branch',
    '',
    '# 2) 先完整读入清单。`while ... done < 缺失文件` 会安静地一次都不循环，因此不能',
    '#    直接重定向：先 cat 到副本，读失败（缺失、不可读、权限）就是检查失败。',
    'copy="$manifest.copy"',
    'cat "$manifest" > "$copy" 2>/dev/null || refuse check',
    '[ -r "$copy" ] || refuse check',
    '',
    '# 3) 清单完整性：最后一行必须是主进程写入的结束标记，且与前面的行数一致。',
    '#    截断会丢掉这一行或让它与行数对不上，两种情况都拒绝。',
    'count=0',
    'last=',
    'while IFS= read -r line; do',
    '  count=$((count + 1))',
    '  last=$line',
    'done < "$copy"',
    '[ "$count" -ge 1 ] || refuse check',
    'total=$((count - 1))',
    `[ "$last" = "${MANIFEST_SENTINEL} $total" ] || refuse check`,
    '',
    '# 4) 逐个路径检查磁盘占用：上级路径、悬空链接与已存在的内容。',
    'existing="$manifest.existing"',
    'dirs="$manifest.dirs"',
    // 创建中间文件也可能失败（目录被占、无权限、磁盘满）。写失败时 shell 会直接终止
    // 当前 shell，因此放在子 shell 里试写一次，失败才能走到拒绝分支。
    '( : > "$existing" ) 2>/dev/null || refuse check',
    '( : > "$dirs" ) 2>/dev/null || refuse check',
    'while IFS= read -r path; do',
    '  [ "$path" = "$last" ] && continue',
    '  [ -n "$path" ] || continue',
    '  parent=$path',
    '  while :; do',
    '    case $parent in',
    '      */*) parent=${parent%/*} ;;',
    '      *) break ;;',
    '    esac',
    '    [ -n "$parent" ] || break',
    '    [ -L "$parent" ] && refuse check',
    '    if [ -e "$parent" ] && [ ! -d "$parent" ]; then refuse check; fi',
    '  done',
    '  if [ -e "$path" ] || [ -L "$path" ]; then',
    '    printf \'%s\\n\' "$path" >> "$existing" 2>/dev/null || refuse check',
    '    if [ -d "$path" ] && [ ! -L "$path" ]; then printf \'%s\\n\' "$path" >> "$dirs" 2>/dev/null || refuse check; fi',
    '  fi',
    // `IFS=` 必须显式设为空：只写 `IFS= read` 只对该次读取生效，写成 `IFS=; read` 会
    // 让后续读取重新按空白分词，含空格的路径就会被拆开。
    'done < "$copy"',
    '',
    '# 5) 已存在且被忽略 → 文件保护。一次批量查询覆盖全部候选。',
    '#    重定向前先用子 shell 打开一次：shell 打不开输入文件也会返回 1，与 Git 的',
    '#    「没有匹配」无法区分，因此这一步必须先失败。',
    'if [ -s "$existing" ]; then',
    '  ( exec 8< "$existing" ) 2>/dev/null || refuse check',
    '  git check-ignore --stdin -q < "$existing"',
    '  rc=$?',
    '  [ "$rc" -eq 0 ] && refuse files',
    '  [ "$rc" -eq 1 ] || refuse check',
    'fi',
    '',
    '# 6) 目标路径是目录时，目录内被忽略的内容同样会被删除。',
    'if [ -s "$dirs" ]; then',
    '  ( exec 7< "$dirs" ) 2>/dev/null || refuse check',
    '  count=$(wc -l < "$dirs") || refuse check',
    '  [ -n "$count" ] || refuse check',
    '  [ "$count" -le 200 ] || refuse check',
    '  set --',
    '  while IFS= read -r dir; do set -- "$@" "$dir"; done < "$dirs"',
    '  inside="$manifest.inside"',
    '  git ls-files --others --ignored --exclude-standard -z -- "$@" > "$inside" || refuse check',
    '  [ -s "$inside" ] && refuse files',
    'fi',
    '',
    '# 7) 全部通过：写入计划。',
    'cat "$todo_file" > "$todo_path" || refuse check',
    'exit 0',
    '',
  ].join('\n')
}

/**
 * 固定的序列编辑器命令。
 *
 * Git 会把 todo 路径作为额外参数附加到编辑器命令后面（`sh -c`）。末尾的 `#` 让这些
 * 附加参数变成 shell 注释：todo 路径本身可能含空格或 `&`，不参与命令解析。
 *
 * 命令只包含固定的脚本路径与几个文件名，因此长度与计划里的路径数量无关：330 个路径
 * 的计划和 2 个路径的计划生成同样长的命令。所有路径、todo 内容与拒绝标记都通过文件
 * 传递。
 *
 * @param {{ guardPath: string, manifestPath: string, todoFile: string, todoPath: string, refusalPath: string, head: string, branch: string, base: string }} input
 * @returns {string}
 */
function sequenceEditorCommand({ guardPath, manifestPath, todoFile, todoPath, refusalPath, head, branch, base }) {
  const quote = shellSingleQuote
  const args = [guardPath, manifestPath, todoFile, todoPath, refusalPath, head, branch, base].map(quote)
  return `sh ${args.join(' ')} #`
}

/**
 * 固定 argv：不打开编辑器、不受 `rebase.autostash` / `rebase.autosquash` 配置影响。
 *
 * 预览过的分支作为显式目标交给 Git：`git rebase <upstream> <branch>` 会先切到该分支
 * 再改写它，因此复核与写入之间即使有人切走了 HEAD，改写的仍是预览时的那条分支。
 * 基点始终是完整提交 ID，分支名来自 `git branch --show-current`，都不是渲染层输入。
 *
 * @param {string} base
 * @param {string} [branch]
 * @returns {string[]}
 */
function rebaseArgv(base, branch) {
  const target = typeof branch === 'string' && branch && !CONTROL_CHARACTERS.test(branch) ? [branch] : []
  return ['rebase', '--interactive', '--no-autostash', '--no-autosquash', '--', base, ...target]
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
  refused: REFUSED_REASON,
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
      ['log', '--reverse', '--topo-order', '--no-color', NO_SIGNATURE, RANGE_FORMAT, `${base}..${head}`],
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
   * 变基真正会写入、覆盖或删除的仓库相对路径。
   *
   * 三个来源缺一不可：
   *   1. **第一次检出基点**：HEAD 与基点之间不同的每个路径都会被写回或删除。
   *      必须带 `--no-renames`——开着改名检测时 `git log --name-only` 只报新路径，
   *      旧路径（工作区里可能有一个被忽略的本地文件）会漏掉。
   *   2. **每条提交自己的改动**：同样带 `--no-renames`，把改名两侧都收进来。
   *   3. **重排之后 Git 的真实写入路径**：Git 的合并机器按「累计树」推断目录移动，
   *      所以单看每条提交的改名记录并不可靠——三个互不相同的提交（新增 `src/new.txt`、
   *      删除 `src/a.txt`、在 `dest/a.txt` 恢复同样内容）没有任何一条被记为改名，
   *      重放时却会把新增写到 `dest/new.txt`。文件/目录互换还会生成 `foo~HEAD` 这类
   *      替代路径。因此只要范围里出现过删除、改名或类型变化，就逐步重放整个计划。
   *
   * 快速路径只在**能证明**不会生成额外路径时使用：范围内每条提交只有新增或修改
   * （没有任何删除、改名、类型变化）。没有删除就没有目录可被改名推断出来，也没有
   * 文件/目录互换，写入路径只可能是初次检出与各提交自己碰到的路径。
   *
   * @param {{ base: string, head: string, order: Array<{ commit: string, action: string }>, commits: Array<{ commit: string, parents: string[] }> }} range
   * @param {string} repo
   * @returns {Promise<{ ok: boolean, reason: string, paths: string[] }>}
   */
  async writePaths(range, repo) {
    const changed = await this.readChangedPathsBetween(range.base, range.head, repo)
    if (!changed.ok) return { ok: false, reason: changed.reason, paths: [] }
    const status = await this.readRangeStatus(range.base, range.head, repo)
    if (!status.ok) return { ok: false, reason: status.reason, paths: [] }
    let paths = changed.paths
    if (!status.additionsAndModificationsOnly) {
      const simulated = await this.simulateWrites(range, repo, new Set(changed.paths))
      if (!simulated.ok) return { ok: false, reason: simulated.reason, paths: [] }
      paths = simulated.paths
    }
    // 一个路径同时以文件和目录的形式出现时，Git 会生成 `foo~HEAD` 这类替代路径；
    // 名字取决于当时的合并状态，无法可靠预测，因此写入前拒绝。
    const collision = fileDirectoryCollision(paths)
    if (collision) {
      return {
        ok: false,
        paths: [],
        reason: `待改写范围同时把 ${collision} 当作文件与目录使用；变基会在文件/目录冲突中生成无法预测的替代路径。为保护现有内容，已阻止执行。请先处理这个冲突或改用命令行完成这次变基。`,
      }
    }
    return this.boundedPaths(paths)
  }

  /**
   * 第一次检出基点会写回/删除的路径，以及范围内每个提交自己的改动路径。
   * 两处都显式 `--no-renames`：旧路径必须进入保护检查。
   *
   * @param {string} base
   * @param {string} head
   * @param {string} repo
   */
  async readChangedPathsBetween(base, head, repo) {
    const checkout = await this.commands.runCapturingOutput({
      argv: ['diff-tree', '-r', '--no-renames', '--no-commit-id', '--name-only', '-z', base, head],
      intent: 'Read paths written by the rebase checkout',
      source: 'background',
      cwd: repo,
      maxOutputBytes: COMMIT_READ_BYTES,
    })
    if (!checkout.record.ok || checkout.record.outputTruncated === true) {
      return {
        ok: false,
        paths: [],
        reason: checkout.record.outputTruncated === true
          ? '基点与当前提交之间的改动路径超出可读取上限（输出被截断），无法确认变基会覆盖哪些被忽略的本地文件。请选择一个更近的基点。'
          : '无法读取基点与当前提交之间的改动路径，请刷新后重试。',
      }
    }
    const perCommit = await this.commands.runCapturingOutput({
      argv: ['log', '--format=', '--name-only', '-z', '--no-renames', '--no-merges', NO_SIGNATURE, `${base}..${head}`],
      intent: 'Read paths changed by rebase range',
      source: 'background',
      cwd: repo,
      maxOutputBytes: COMMIT_READ_BYTES,
    })
    if (!perCommit.record.ok || perCommit.record.outputTruncated === true) {
      return {
        ok: false,
        paths: [],
        reason: perCommit.record.outputTruncated === true
          ? '待改写范围改动的文件过多（输出被截断），无法确认会覆盖哪些被忽略的本地文件。请选择一个更近的基点。'
          : '无法读取待改写范围改动的文件，请刷新后重试。',
      }
    }
    return { ok: true, paths: [...new Set([...parseNameOnly(checkout.stdout), ...parseNameOnly(perCommit.stdout)])], reason: '' }
  }

  /**
   * 范围内每条提交的改动状态。
   *
   * `additionsAndModificationsOnly` 是快速路径的**证明条件**：只有新增（A）与修改（M）
   * 时，重放不可能推断出目录改名（改名需要来源被删除），也不会有文件/目录互换，
   * 因此写入路径就是初次检出与各提交自己碰到的路径。删除（D）、改名（R）、复制（C）、
   * 类型变化（T）都让这个条件不成立。
   *
   * `-M` 是显式的：用户的 `diff.renames` 配置不能让我们漏掉改名。
   *
   * @param {string} base
   * @param {string} head
   * @param {string} repo
   */
  async readRangeStatus(base, head, repo) {
    const { record, stdout } = await this.commands.runCapturingOutput({
      argv: ['log', '-M', '--format=', '--name-status', '-z', '--no-merges', NO_SIGNATURE, `${base}..${head}`],
      intent: 'Read change status in rebase range',
      source: 'background',
      cwd: repo,
      maxOutputBytes: COMMIT_READ_BYTES,
    })
    if (!record.ok || record.outputTruncated === true) {
      return {
        ok: false,
        additionsAndModificationsOnly: false,
        reason: record.outputTruncated === true
          ? '待改写范围的改动状态超出可读取上限（输出被截断），无法确认变基会写到哪些路径。请选择一个更近的基点。'
          : '无法读取待改写范围的改动状态，请刷新后重试。',
      }
    }
    let additionsAndModificationsOnly = true
    for (const entry of parseNameStatusZ(stdout)) {
      if (entry.status[0] !== 'A' && entry.status[0] !== 'M') {
        additionsAndModificationsOnly = false
        break
      }
    }
    return { ok: true, additionsAndModificationsOnly, reason: '' }
  }

  /**
   * 按计划顺序重放每一步，收集 Git 实际写出的路径与冲突路径。
   *
   * 每一步用 `git merge-tree --write-tree --merge-base <该提交的父树> <当前树> <该提交树>`
   * 在**不碰工作区、索引与引用**的前提下算出结果树；结果树与当前树的差异就是这一步会
   * 写出的路径，冲突记录里的路径（例如目录改名后的 `dest/new.txt`）也要并入。
   *
   * 冲突后 Git 会停下，后续步骤是否执行取决于用户；这里仍然走完全部步骤，宁可多拦一次。
   * 任何一步读不出、被截断或出现无法定位的冲突（file/directory 替代路径）都拒绝。
   *
   * @param {{ base: string, head: string, order: Array<{ commit: string, action: string }>, commits: Array<{ commit: string, parents: string[] }> }} range
   * @param {string} repo
   * @param {Set<string>} paths
   */
  async simulateWrites(range, repo, paths) {
    const trees = await this.readTrees(range, repo)
    if (!trees.ok) return trees
    if (range.order.length > MAX_SIMULATED_STEPS) {
      return {
        ok: false,
        paths: [],
        reason: `待改写的范围包含删除、改名或类型变化，而计划有 ${range.order.length} 个提交，超过可逐条模拟写入路径的上限（${MAX_SIMULATED_STEPS} 个）。为保护现有内容，已阻止执行；请选择一个更近的基点。`,
      }
    }
    const collected = new Set(paths)
    const byCommit = new Map(range.commits.map((commit) => [commit.commit, commit]))
    let currentTree = trees.baseTree
    for (const entry of range.order) {
      const commit = byCommit.get(entry.commit)
      const parent = commit?.parents?.[0]
      const entryTree = trees.byCommit.get(entry.commit)
      const parentTree = parent ? trees.byCommit.get(parent) || trees.baseTree : trees.baseTree
      if (!entryTree || !parentTree) {
        return { ok: false, paths: [], reason: '无法确认待改写提交的树对象，无法可靠判断变基会写入哪些路径。请刷新后重试。' }
      }
      const merge = await this.commands.runCapturingOutput({
        argv: ['merge-tree', '--write-tree', '-z', '--merge-base', parentTree, currentTree, entryTree],
        intent: 'Simulate rebase step write paths',
        source: 'background',
        cwd: repo,
        maxOutputBytes: COMMIT_READ_BYTES,
        // 冲突类型消息是判断替代路径的依据；固定 C locale 让不同 Git 版本用同一套标记。
        env: { LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' },
      })
      const truncated = merge.record.outputTruncated === true
      const exitCode = merge.record.exitCode
      if (truncated || merge.record.timedOut || (exitCode !== 0 && exitCode !== 1)) {
        return {
          ok: false,
          paths: [],
          reason: truncated
            ? '模拟变基写入路径时输出被截断，无法确认会覆盖哪些被忽略的本地文件。请选择一个更近的基点。'
            : '无法在不写入工作区的情况下模拟变基的写入路径；为保护现有内容，已阻止执行。请改用命令行完成这次变基。',
        }
      }
      const fields = String(merge.stdout ?? '').split('\0')
      const resultTree = String(fields[0] ?? '').trim().toLowerCase()
      if (!isObjectId(resultTree)) {
        return { ok: false, paths: [], reason: '无法在不写入工作区的情况下模拟变基的写入路径；为保护现有内容，已阻止执行。请改用命令行完成这次变基。' }
      }
      for (const field of fields.slice(1)) {
        const tab = field.indexOf('\t')
        if (tab <= 0) continue
        const conflictPath = field.slice(tab + 1)
        if (conflictPath) collected.add(conflictPath)
      }
      // 任何会在冲突中生成替代路径的冲突都必须拒绝：模拟给出的替代名与真实 rebase
      // 不一定相同（实测 `foo~<tree-id>` 对 `foo~HEAD`），而这个替代名可能正好落在
      // 一个被忽略的本地文件上。file/directory 冲突之外，`distinct types`（同一路径
      // 一侧普通文件、一侧符号链接）同样会把其中一侧改名保存。
      const conflictMessage = String(merge.stdout ?? '')
      const unpredictable = ALTERNATIVE_PATH_CONFLICTS.filter((marker) => conflictMessage.includes(marker))
      if (unpredictable.length) {
        const conflicting = [...collected].filter((entry) => conflictMessage.includes(`${entry}/`) || conflictMessage.includes(` ${entry}\t`))
        const named = conflicting.length ? `（${conflicting.slice(0, 5).join('、')}）` : ''
        return {
          ok: false,
          paths: [],
          reason: `变基会在${unpredictable.length === 1 ? '文件与目录冲突' : '冲突'}中生成替代路径${named}；无法可靠预测所有实际写入路径。为保护现有内容，已阻止执行。请先处理冲突或改用命令行完成这次变基。`,
        }
      }
      const diff = await this.commands.runCapturingOutput({
        argv: ['diff-tree', '-r', '--no-renames', '--no-commit-id', '--name-only', '-z', currentTree, resultTree],
        intent: 'Read paths written by a rebase step',
        source: 'background',
        cwd: repo,
        maxOutputBytes: COMMIT_READ_BYTES,
      })
      if (!diff.record.ok || diff.record.outputTruncated === true) {
        return {
          ok: false,
          paths: [],
          reason: diff.record.outputTruncated === true
            ? '模拟变基写入路径时输出被截断，无法确认会覆盖哪些被忽略的本地文件。请选择一个更近的基点。'
            : '无法读取模拟变基写入的路径，请刷新后重试。',
        }
      }
      for (const written of parseNameOnly(diff.stdout)) collected.add(written)
      currentTree = resultTree
    }
    return { ok: true, paths: [...collected], reason: '' }
  }

  /**
   * 范围内每个提交（含基点）的树对象。一次读取拿全，避免逐步模拟里每条提交多花两次
   * Git 调用。
   *
   * @param {{ base: string, head: string, commits: Array<{ commit: string, parents: string[] }> }} range
   * @param {string} repo
   */
  async readTrees(range, repo) {
    const record = await this.run(['log', '--format=%H%x1f%T', '--no-walk=unsorted', NO_SIGNATURE, range.base, range.head, ...range.commits.map((commit) => commit.commit)], 'Read rebase range trees', 'background', undefined, repo)
    if (!record.ok || record.outputTruncated === true) {
      return { ok: false, paths: [], reason: '无法读取待改写范围的树对象，无法确认变基会写入哪些路径。请刷新后重试。' }
    }
    const byCommit = new Map()
    for (const line of record.stdout.split(/\r?\n/)) {
      if (!line) continue
      const [commit, tree] = line.split('\x1f')
      if (isCommitId(commit) && isObjectId(tree)) byCommit.set(commit.trim().toLowerCase(), tree.trim().toLowerCase())
    }
    const baseTree = byCommit.get(range.base)
    if (!baseTree) return { ok: false, paths: [], reason: '无法读取基点的树对象，无法确认变基会写入哪些路径。请刷新后重试。' }
    return { ok: true, paths: [], baseTree, byCommit }
  }

  /**
   * 路径集合的上限：超过就无法逐项确认被忽略内容，宁可阻止。
   * @param {Set<string> | string[]} paths
   */
  boundedPaths(paths) {
    const list = [...new Set(paths)]
    if (list.length > MAX_AFFECTED_PATHS) {
      return { ok: false, paths: [], reason: '待改写范围涉及的文件过多，无法逐项确认是否覆盖被忽略的本地文件；请选择一个更近的基点。' }
    }
    return { ok: true, paths: list, reason: '' }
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
    // `git bisect --no-checkout` 保留干净工作区与命名分支，`state.operation` 看不到它；
    // 二分期间改写历史会破坏正在进行的定位，因此单独检查。
    if (this.bisectInProgress(repo)) {
      return { ok: false, blocked: true, reason: BISECT_BLOCK_REASON, plan: null, preview: null, state }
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
    const subjects = new Map(range.commits.map((commit) => [commit.commit, commit.subject]))
    // 原始范围顺序：预览与执行都用它判断「计划是否真的改了东西」。
    const naturalOrder = range.commits.map((commit) => ({ commit: commit.commit, action: 'pick' }))
    const order = request.order || naturalOrder
    const planError = describeOrderError(order, range.commits)
    if (planError) return { ok: false, blocked: true, reason: planError, plan: null, preview: null, state }
    // 保护检查必须按**重排之后**的真实写入路径做：目录改名与冲突会让 Git 写到范围
    // diff 之外的地方，所以把计划顺序一起交给路径计算。
    const paths = await this.writePaths({ base, head: head.commit, order, commits: range.commits }, repo)
    if (!paths.ok) return { ok: false, blocked: true, reason: paths.reason, plan: null, preview: null, state }
    const ignored = await this.findProtectedCollisions(paths.paths, repo)
    if (!ignored.ok) return { ok: false, blocked: true, reason: ignored.reason, reasonCode: ignored.reasonCode || '', reasonParams: ignored.reasonParams || null, plan: null, preview: null, state }
    if (ignored.collisions.length) {
      return {
        ok: false,
        blocked: true,
        reason: `变基会覆盖或删除被忽略的本地文件或符号链接：${ignored.collisions.join('、')}。GitGlass 不会覆盖它们；请先备份或移除后再试。`,
        reasonCode: 'ignored-path-collision',
        reasonParams: { paths: ignored.collisions },
        plan: null,
        preview: null,
        state,
      }
    }
    // 切库可能发生在上面这些异步读取期间：预览必须属于仍在打开的仓库。
    if (repo !== this.cwd) return { ok: false, blocked: true, reason: PREVIEW_EXPIRED, plan: null, preview: null }
    const todoPath = await this.todoPath(repo)
    if (!todoPath.ok) return { ok: false, blocked: true, reason: todoPath.reason, plan: null, preview: null, state }
    const todo = rebaseTodo(order)
    const argv = rebaseArgv(base, state.branch)
    const plan = this.plan(argv, REBASE_INTENT, operationId)
    const snapshot = { repo, branch: state.branch, head: head.commit, base, range: planSignature(naturalOrder) }
    // 序列编辑器要用的文件都放在系统临时目录，按 operationId 命名，因此不需要额外创建
    // 目录，也不会与别的预览互相干扰。
    //
    // 编辑器命令只引用这些文件名，长度固定；真正的内容（todo、写入路径清单）在执行时
    // 才写入。写入路径清单必须用**执行时**重新计算的那一份（`merge.directoryRenames`
    // 之类的配置可能在预览后改变落点），所以这里只记路径，不写内容。
    const guard = this.guardFiles(plan.operationId)
    this.repository.rememberPreview(plan.operationId, {
      family: 'rebase',
      argv,
      intent: REBASE_INTENT,
      snapshot,
      base,
      branch: state.branch,
      order,
      guard,
      refusalPath: guard.refusal,
      // 执行时用同一份 todo 与序列编辑器：预览过的顺序就是真正写进 Git 的顺序。
      env: {
        GIT_SEQUENCE_EDITOR: sequenceEditorCommand({
          guardPath: guard.script,
          manifestPath: guard.manifest,
          todoFile: guard.todo,
          todoPath: todoPath.path,
          refusalPath: guard.refusal,
          head: head.commit,
          branch: state.branch,
          base,
        }),
      },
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
   * 序列编辑器要用的四个临时文件。都用同一个 operationId 前缀，互不干扰。
   *
   * @param {string} operationId
   */
  guardFiles(operationId) {
    const prefix = path.join(os.tmpdir(), `gitglass-rebase-${operationId}`)
    return {
      script: `${prefix}.guard.sh`,
      manifest: `${prefix}.paths`,
      todo: `${prefix}.todo`,
      refusal: `${prefix}.refused`,
    }
  }

  /**
   * 写下编辑器脚本与 todo 内容。两者在一次预览里都不再变化，因此只在预览时写一次；
   * 写入路径清单则每次执行前重写。
   *
   * @param {{ script: string, manifest: string, todo: string, refusal: string }} guard
   * @param {string} todoText
   * @returns {{ ok: boolean, reason: string }}
   */
  writeGuardFiles(guard, todoText) {
    try {
      // 脚本用 LF 结尾：Git 通过 sh 执行它，CRLF 会让 `#!/bin/sh` 行带上 \r。
      fs.writeFileSync(guard.script, rebaseGuardScript(), 'utf8')
      fs.writeFileSync(guard.todo, todoText, 'utf8')
    } catch {
      return { ok: false, reason: '无法准备变基前的最后核对脚本，请检查临时目录权限后重试。' }
    }
    return { ok: true, reason: '' }
  }

  /**
   * 把执行时重新计算的写入路径写进清单，供序列编辑器批量检查。
   *
   * 清单按行分隔：`isRepositoryRelativePath` 已在路径计算阶段排除了含控制字符的路径，
   * 因此单个路径里不会出现换行。最后一行是结束标记 `<sentinel> <行数>`：编辑器据此
   * 判断清单是否被完整读到（截断、写了一半、被别的进程改过都会被识别）。
   *
   * @param {{ manifest: string }} guard
   * @param {string[]} paths
   * @returns {{ ok: boolean, reason: string }}
   */
  writePathManifest(guard, paths) {
    const list = Array.isArray(paths) ? paths : []
    const unsafe = list.find((entry) => typeof entry !== 'string' || !entry || CONTROL_CHARACTERS.test(entry))
    if (unsafe !== undefined) {
      return { ok: false, reason: '写入路径清单包含无法安全传递的路径，已阻止执行。请刷新后重新预览。' }
    }
    const body = list.length ? `${list.join('\n')}\n` : ''
    try {
      fs.writeFileSync(guard.manifest, `${body}${MANIFEST_SENTINEL} ${list.length}\n`, 'utf8')
    } catch {
      return { ok: false, reason: '无法准备变基前的路径清单，请检查临时目录权限后重试。' }
    }
    return { ok: true, reason: '' }
  }

  /** 清掉这次预览留下的临时文件；删不掉也不影响结论。 */
  clearGuardFiles(guard) {
    if (!guard || typeof guard !== 'object') return
    const files = [
      guard.script,
      guard.manifest,
      guard.todo,
      guard.refusal,
      `${guard.manifest}.copy`,
      `${guard.manifest}.existing`,
      `${guard.manifest}.dirs`,
      `${guard.manifest}.inside`,
    ]
    for (const file of files) {
      if (typeof file !== 'string' || !file) continue
      try {
        fs.rmSync(file, { force: true })
      } catch {
        // 临时文件删不掉只是留个文件，不能改变这次执行的结果。
      }
    }
  }

  /**
   * 二分查找是否正在进行。`git bisect --no-checkout` 不碰工作区、也留在命名分支上，
   * `state.operation` 看不到它；但 `git bisect start` 会在 git 目录里写 BISECT_LOG。
   *
   * @param {string} repo
   * @returns {boolean}
   */
  bisectInProgress(repo) {
    const gitDirectory = resolveGitDirectory(repo)
    if (!gitDirectory) return false
    return ['BISECT_LOG', 'BISECT_START'].some((marker) => fs.existsSync(path.join(gitDirectory, marker)))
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
   * 顺序与预览一致才继续：写入路径的保护检查依赖计划顺序，不能只用原始范围。
   *
   * @param {string} base
   * @param {string} repo
   * @param {Array<{ commit: string, action: string }>} order
   */
  async currentFacts(base, repo, order) {
    const state = await this.repository.state(repo)
    if (!state.ok || state.records?.some((record) => !record.ok || record.outputTruncated)) {
      return { failure: state.error || '无法完整读取当前工作区状态，请刷新后重试。', state, repo, branch: '', head: '', base: '', range: '', clean: false, operation: null, remoteRefs: [] }
    }
    if (this.bisectInProgress(repo)) {
      return { failure: BISECT_BLOCK_REASON, state, repo, branch: state.branch, head: '', base: '', range: '', clean: false, operation: state.operation, remoteRefs: [] }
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
    const paths = await this.writePaths({ base, head: head.commit, order, commits: range.commits }, repo)
    if (!paths.ok) {
      return { failure: paths.reason, state, repo, branch: state.branch, head: head.commit, base: baseCommit.commit, range: '', clean: false, operation: state.operation, remoteRefs: [] }
    }
    const ignored = await this.findProtectedCollisions(paths.paths, repo)
    if (!ignored.ok) {
      return { failure: ignored.reason, failureCode: ignored.reasonCode || '', failureParams: ignored.reasonParams || null, state, repo, branch: state.branch, head: head.commit, base: baseCommit.commit, range: '', clean: false, operation: state.operation, remoteRefs: [] }
    }
    if (ignored.collisions.length) {
      return {
        failure: `变基会覆盖或删除被忽略的本地文件或符号链接：${ignored.collisions.join('、')}。GitGlass 不会覆盖它们；请先备份或移除后再试。`,
        failureCode: 'ignored-path-collision',
        failureParams: { paths: ignored.collisions },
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
      // 执行时重新算出的写入路径：序列编辑器按这一份做最后核对。
      writePaths: paths.paths,
    }
  }

  /**
   * 执行预览过的变基：先按快照复核，再让 Git 完成真正的 rebase。
   *
   * 渲染层必须回传与预览完全一致的完整 order。缺少 order、operationId 缺失或已被
   * 消费都按本地拒绝处理——一次预览只能执行一次，拒绝也进账本。
   */
  async executeRebase(input, operationId) {
    const request = normalizeRebaseRequest(input, { requireOrder: true })
    if (!request.ok) {
      const record = this.rejectRebase(['rebase'], request.reason)
      return { ok: false, blocked: true, reason: request.reason, outcome: 'failed', execution: null, record, state: null, conflicts: null, head: '', headShort: '' }
    }
    const preview = this.repository.takePreview(operationId, 'rebase')
    if (!preview) {
      // 预览缺失、过期或已经用过：同样记一条「未执行 Git 命令」的本地拒绝。
      const record = this.rejectRebase(['rebase'], PREVIEW_EXPIRED)
      return { ok: false, blocked: true, reason: PREVIEW_EXPIRED, outcome: 'failed', execution: null, record, state: null, conflicts: null, head: '', headShort: '' }
    }
    if (preview.base !== request.base) {
      const reason = '这次变基的基点与预览时不一致，请重新预览。'
      return { ok: false, blocked: true, reason, outcome: 'failed', execution: null, record: this.rejectRebase(preview.argv, reason), state: null, conflicts: null, head: '', headShort: '' }
    }
    // 顺序也必须与预览时逐条一致：渲染层不能用旧 operationId 提交另一份计划。
    if (planSignature(request.order) !== planSignature(preview.order)) {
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
    const current = await this.currentFacts(preview.base, repo, preview.order)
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
    // 最后关口：写入前的最后一次核对。`git rebase` 改写的是当前分支，因此仓库路径、
    // 分支名、HEAD 与分支引用四项都必须在**紧挨着写入之前**仍然与预览一致；上面的
    // 保护检查可能读了很多次 Git，这段时间足够外部切走分支。
    const gate = await this.writeGate(preview, repo)
    if (gate.reason) {
      this.clearGuardFiles(preview.guard)
      return { ok: false, blocked: true, reason: gate.reason, outcome: 'failed', execution: null, record: this.rejectRebase(preview.argv, gate.reason), state: current.state || null, conflicts: null, head: '', headShort: '' }
    }
    // 写入路径清单用**执行时**重新算出的那一份：`merge.directoryRenames` 之类的配置
    // 可能在预览后改变落点，编辑器必须按最新结果检查。
    //
    // 脚本、todo 与清单都在这里一次写完：预览本身不落任何临时文件，因此被放弃的预览
    // 不会留下残留；执行结束（无论结果）都会清掉。
    const guardWritten = this.writeGuardFiles(preview.guard, preview.todo)
    if (!guardWritten.ok) {
      this.clearGuardFiles(preview.guard)
      return { ok: false, blocked: true, reason: guardWritten.reason, outcome: 'failed', execution: null, record: this.rejectRebase(preview.argv, guardWritten.reason), state: current.state || null, conflicts: null, head: '', headShort: '' }
    }
    const manifest = this.writePathManifest(preview.guard, current.writePaths || [])
    if (!manifest.ok) {
      this.clearGuardFiles(preview.guard)
      return { ok: false, blocked: true, reason: manifest.reason, outcome: 'failed', execution: null, record: this.rejectRebase(preview.argv, manifest.reason), state: current.state || null, conflicts: null, head: '', headShort: '' }
    }
    // 拒绝标记必须先清掉：否则上一次执行留下的标记会被当成本次的拒绝。
    this.clearRefusal(preview.refusalPath)
    const execution = await this.commands.run({
      argv: preview.argv,
      intent: preview.intent,
      source: 'user',
      operationId,
      cwd: repo,
      env: preview.env,
    })
    // 序列编辑器是唯一在「写前校验」之后、Git 改写之前执行的代码。它拒绝时仓库一行
    // 都没变，因此这里要如实报告「已拒绝」，而不是普通的执行失败。
    const refusal = this.readRefusal(preview.refusalPath)
    this.clearGuardFiles(preview.guard)
    return this.finishOutcome({ execution, preview, repo, refusal })
  }

  /**
   * 读取序列编辑器的拒绝标记：`<marker> <kind> <head>`。
   *
   * kind 区分 `branch`（分支或提交清单变化）、`files`（文件保护）与 `check`
   * （检查本身失败），上层据此给出不同的原因。
   *
   * 读不出来（例如权限问题）按「未拒绝」处理：后面还有提交链校验，绝不能因为标记文件
   * 读不到就报告成功。
   *
   * @param {string | undefined} refusalPath
   * @returns {{ refused: boolean, kind: string, head: string }}
   */
  readRefusal(refusalPath) {
    if (typeof refusalPath !== 'string' || !refusalPath) return { refused: false, kind: '', head: '' }
    let raw
    try {
      raw = fs.readFileSync(refusalPath, 'utf8')
    } catch {
      return { refused: false, kind: '', head: '' }
    }
    if (!raw.includes(REFUSAL_MARKER)) return { refused: false, kind: '', head: '' }
    const tokens = raw.trim().split(/\s+/)
    const kind = ['branch', 'files', 'check'].includes(tokens[1]) ? tokens[1] : 'branch'
    const head = tokens.map((token) => token.trim().toLowerCase()).find((token) => isCommitId(token)) || ''
    return { refused: true, kind, head }
  }

  /** 清掉拒绝标记；删不掉也不影响结论。 */
  clearRefusal(refusalPath) {
    if (typeof refusalPath !== 'string' || !refusalPath) return
    try {
      fs.rmSync(refusalPath, { force: true })
    } catch {
      // 标记文件删不掉只是留个临时文件，不能改变这次执行的结果。
    }
  }

  /**
   * 写入前的最后一道校验：仓库、分支、HEAD 与分支引用都必须仍是预览时的那一份。
   * 分支引用用完整引用读取，避免短名在分支与标签同名时解析到别的对象。
   *
   * @param {{ snapshot: { repo: string, branch: string, head: string }, branch: string }} preview
   * @param {string} repo
   * @returns {Promise<{ reason: string, branch: string, head: string }>}
   */
  async writeGate(preview, repo) {
    if (repo !== this.cwd) return { reason: describeStaleRebase(preview.snapshot, { repo: this.cwd }), branch: '', head: '' }
    const branch = await this.run(['symbolic-ref', '--quiet', '--short', 'HEAD'], 'Verify rebase branch before writing', 'background', undefined, repo)
    const currentBranch = branch.ok ? branch.stdout.trim() : ''
    if (!branch.ok || branch.outputTruncated === true || !currentBranch) {
      return { reason: '写入前无法确认当前分支，已取消这次变基；仓库未改动。请刷新后重新预览。', branch: currentBranch, head: '' }
    }
    if (currentBranch !== preview.branch) {
      return { reason: '写入前检测到当前分支已经切换，已取消这次变基；仓库未改动。请重新预览。', branch: currentBranch, head: '' }
    }
    const head = await this.readHead('Verify HEAD before rebase write', repo)
    if (!head.ok) {
      return { reason: '写入前无法读取当前提交，已取消这次变基；仓库未改动。请刷新后重新预览。', branch: currentBranch, head: '' }
    }
    if (head.commit !== preview.snapshot.head) {
      return { reason: '写入前检测到当前分支的提交已经变化，已取消这次变基；仓库未改动。请重新预览。', branch: currentBranch, head: head.commit }
    }
    const ref = await this.run(['rev-parse', '--verify', '--quiet', `refs/heads/${preview.branch}`], 'Verify rebase branch ref before writing', 'background', undefined, repo)
    const refCommit = ref.ok ? ref.stdout.trim().toLowerCase() : ''
    if (!ref.ok || ref.outputTruncated === true || refCommit !== preview.snapshot.head) {
      return { reason: '写入前检测到预览分支的引用已经变化，已取消这次变基；仓库未改动。请重新预览。', branch: currentBranch, head: head.commit }
    }
    return { reason: '', branch: currentBranch, head: head.commit }
  }

  /**
   * 执行后的统一收尾：重新读取 HEAD、未合并索引与分支状态，并按真实结果核对改写后的
   * 顺序与提交说明。Git 退出 0 不等于结果可以确认——读不到就是「无法确认」。
   *
   * `refusal` 表示序列编辑器在 Git 接手后拒绝了这次改写。此时 Git 已经退出，分支应当
   * 一行都没变——但它拒绝的原因**正是**分支已经变化，所以这里不能拿「HEAD 等于预览
   * HEAD」当条件。可信的判据是：没有进行中的变基、工作区与索引干净，并且分支引用与
   * HEAD 指向同一个提交（拒绝发生在任何提交创建之前）。任一读不到就报「无法确认」，
   * 绝不因为「应该是干净的」就报告成功。
   *
   * @param {{ execution: any, preview: any, repo: string, refusal?: { refused: boolean, kind: string, head: string } }} input
   */
  async finishOutcome({ execution, preview, repo, refusal = { refused: false, kind: '', head: '' } }) {
    const state = await this.repository.state(repo)
    const conflicts = await this.merge.conflicts(repo)
    const head = await this.readHead('Read HEAD after interactive rebase', repo)
    const stateUnreadable = !state.ok || state.records?.some((record) => !record.ok || record.outputTruncated)
    const conflictsUnreadable = conflicts.ok !== true || conflicts.truncated === true
    let unconfirmed = ''
    if (stateUnreadable || conflictsUnreadable || !head.ok) {
      unconfirmed = '变基已执行，但无法完整读取当前状态，请刷新后检查当前分支、HEAD、工作区与冲突状态。'
    }
    if (refusal.refused) {
      const ref = await this.run(['rev-parse', '--verify', '--quiet', `refs/heads/${preview.branch}`], 'Verify branch ref after editor refusal', 'background', undefined, repo)
      const refCommit = ref.ok ? ref.stdout.trim().toLowerCase() : ''
      const untouched =
        !unconfirmed &&
        head.commit === refCommit &&
        (!refusal.head || refusal.head === head.commit) &&
        state.files.length === 0 &&
        conflicts.unmergedCount === 0 &&
        !conflicts.operation
      return {
        ok: false,
        blocked: false,
        outcome: untouched ? 'refused' : 'unconfirmed',
        reason: untouched
          ? refusedReason(refusal.kind)
          : '序列编辑器拒绝了这次变基，但无法确认仓库完全没有改动。请刷新后核对当前分支、HEAD、工作区与冲突状态。',
        execution,
        state,
        conflicts,
        head: head.commit,
        headShort: head.commit ? head.commit.slice(0, 7) : '',
        verification: null,
      }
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
      // 改写必须发生在预览时的那条分支上：核对当前分支名与它的引用都指向新 HEAD。
      verification = await this.verifyRewrittenBranch(preview, head.commit, repo)
      if (!verification.ok) {
        unconfirmed = verification.reason
      } else {
        verification = { ...verification, ...(await this.verifyRewrite(preview, head.commit, repo)) }
        if (!verification.ok) unconfirmed = verification.reason
      }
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
   * 改写后的分支必须是预览时的那一条：当前分支名、`refs/heads/<branch>` 与新 HEAD
   * 三者一致，才说明 Git 改写的是预览过的对象。
   *
   * @param {{ branch: string, snapshot: { branch: string, head: string } }} preview
   * @param {string} head
   * @param {string} repo
   */
  async verifyRewrittenBranch(preview, head, repo) {
    const expectedBranch = preview.branch || preview.snapshot.branch
    const branch = await this.run(['symbolic-ref', '--quiet', '--short', 'HEAD'], 'Verify rebased branch', 'background', undefined, repo)
    const currentBranch = branch.ok ? branch.stdout.trim() : ''
    if (!branch.ok || branch.outputTruncated === true || currentBranch !== expectedBranch) {
      return {
        ok: false,
        reason: `变基已执行，但当前分支（${currentBranch || '无法读取'}）不是预览时的分支（${expectedBranch}）。请刷新后核对两个分支的提交。`,
        expected: [], actual: [], branch: currentBranch, expectedBranch,
      }
    }
    const ref = await this.run(['rev-parse', '--verify', '--quiet', `refs/heads/${expectedBranch}`], 'Verify rebased branch ref', 'background', undefined, repo)
    const refCommit = ref.ok ? ref.stdout.trim().toLowerCase() : ''
    if (!ref.ok || ref.outputTruncated === true || refCommit !== head) {
      return {
        ok: false,
        reason: `变基已执行，但预览分支 ${expectedBranch} 的引用与改写后的提交不一致。请刷新后核对当前分支。`,
        expected: [], actual: [], branch: currentBranch, expectedBranch,
      }
    }
    return { ok: true, reason: '', expected: [], actual: [], branch: currentBranch, expectedBranch }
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
  if (kind === 'am') return '仓库正在进行 git am 应用补丁。请先在终端运行 git am --continue 继续，或运行 git am --abort 放弃后再变基。'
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
  fileDirectoryCollision,
  rebaseGuardScript,
  refusedReason,
  MANIFEST_SENTINEL,
  ALTERNATIVE_PATH_CONFLICTS,
  REBASE_INTENT,
  PREVIEW_EXPIRED,
  REFUSED_REASON,
  REFUSED_FILES_REASON,
  REFUSED_CHECK_REASON,
  BISECT_BLOCK_REASON,
  OUTCOME_REASONS,
  MAX_REBASE_COMMITS,
  MAX_SIMULATED_STEPS,
}
