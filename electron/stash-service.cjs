const { displayGitCommand } = require('./git-command-service.cjs')

// v0.6.11 PR 1「Stash」。这个模块拥有 stash 的全部解析、校验、计划与固定 argv：
// 渲染层只能发「保存 / 应用哪一条」这样的业务意图，命令、工作目录和 Git 选项都
// 由这里构造。计划里的 argv 与仓库快照按 operationId 记在 RepositoryService 上
// （rememberPreview / takePreview），执行时取出同一份并复核，旧计划自然失效。
//
// 条目身份一律用**完整提交 ID**：`stash@{n}` 只是 Git 的序号，外部新增或删除一条
// Stash 就会整体移动，拿它当身份会让一次确认落到另一条 Stash 上。

// `%gd` 是展示用的序号选择器，`%cI` 是 Git 的严格 ISO 时间，`%P` 的父提交数量决定
// 这条 Stash 是否带未跟踪内容（`--include-untracked` 会多出第三个父提交），`%gs`
// 是 Git 记录的说明（`-m` 会写成 `On <branch>: <message>`）。
//
// 刻意不加 `--date=iso-strict`：它会把 `%gd` 从 `stash@{0}` 变成 `stash@{<时间>}`，
// 展示用的序号就没了；严格 ISO 时间由 `%cI` 自己提供。
const STASH_LIST_ARGV = ['stash', 'list', '--format=%H%x1f%gd%x1f%cI%x1f%P%x1f%gs%x1e']
const UNMERGED_ARGV = ['diff', '--name-only', '--diff-filter=U', '-z']
const HEAD_ARGV = ['rev-parse', '--verify', '--quiet', 'HEAD']

const MAX_STASH_MESSAGE = 200
const MAX_STASH_COMMIT_ID = 64
// eslint-disable-next-line no-control-regex -- 说明里的换行与控制字符会让账本与解析都失真
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const SELECTOR = /^stash@\{\d+\}$/
const OPERATION_ID = /^[A-Za-z0-9._:-]{1,128}$/
const SAVE_REQUEST_KEYS = new Set(['message', 'includeUntracked'])
const APPLY_REQUEST_KEYS = new Set(['id', 'restoreIndex'])

const INTENT = {
  list: 'List stashes',
  save: 'Save stash',
  apply: 'Apply stash',
  readUnmerged: 'Read unmerged paths',
  readHead: 'Check HEAD for stash',
}

const REASON = {
  messageRequired: '请填写 Stash 说明。',
  messageTooLong: `Stash 说明过长，请控制在 ${MAX_STASH_MESSAGE} 个字符以内。`,
  messageInvalid: 'Stash 说明不能包含换行或控制字符。',
  invalidSaveRequest: '保存 Stash 的请求格式无效。',
  unknownSaveField: '保存 Stash 的请求包含不支持的字段。',
  invalidApplyRequest: '应用 Stash 的请求格式无效。',
  unknownApplyField: '应用 Stash 的请求包含不支持的字段。',
  invalidOption: '「包含未跟踪文件」选项无效。',
  invalidRestoreOption: '「恢复暂存状态」选项无效。',
  invalidId: '请选择一条 Stash 条目。',
  invalidOperationId: '操作标识无效，请重新预览后再执行。',
  noRepository: '没有打开的仓库。',
  stateFailed: '无法读取工作区状态，请确认仓库仍可访问后刷新。',
  stateTruncated: '工作区状态超出可读取上限（输出被截断），请先精简改动后重试。',
  unmergedFailed: '无法读取索引中的未合并项，请刷新后重试。',
  unmergedTruncated: '未合并项的读取被截断，无法确认索引状态，请先处理冲突后重试。',
  unmergedPending: '索引里有未合并的文件，请先解决冲突再保存。',
  operationInProgress: '仓库正在进行合并或变基操作，完成后再继续。',
  noCommit: '仓库还没有提交，无法保存 Stash。',
  nothingToSave: '没有可保存的改动。',
  onlyUntracked: '只有未跟踪文件；勾选「包含未跟踪文件」后可以保存。',
  listFailed: '无法读取 Stash 列表，请查看命令账本中的诊断信息。',
  listTruncated: '仅显示部分 Stash 条目（读取被截断）。',
  listIncomplete: 'Stash 列表读取不完整（输出被截断），无法确认条目是否仍在，请精简条目后重试。',
  entryMissing: '所选 Stash 条目已不存在，请刷新列表后重试。',
  worktreeDirty: '工作区已有改动，请先处理后再应用。',
  previewExpired: '这份预览已过期，请重新预览后再执行。',
  staleSave: '分支或改动在预览后发生了变化，请重新预览再执行。',
  staleApply: '仓库或分支在预览后发生了变化，请重新预览再执行。',
  saveFailed: '保存 Stash 未完成，请查看命令账本中的诊断信息。',
  applyFailed: '应用 Stash 未完成，请查看命令账本中的诊断信息。',
  conflict: '应用时发生冲突：请先处理列出的文件。',
  applyIndexFailed: '无法恢复原暂存状态，请取消「恢复暂存状态」后重试。',
}

/**
 * 一条 Stash 条目：身份是完整提交 ID，`selector` 只用于展示。
 * @typedef {object} StashEntry
 * @property {string} id
 * @property {string} selector
 * @property {string} time
 * @property {string} message
 * @property {string[]} parents
 * @property {boolean} untracked
 */

/**
 * 一条将被保存（或已保存）的改动：`area` 是 `staged` / `unstaged` / `untracked`。
 * @typedef {object} StashChange
 * @property {string} path
 * @property {string} area
 * @property {boolean} untracked
 */

/** @param {unknown} value */
function asText(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * 条目身份只接受 Git 的完整小写提交 ID。
 * @param {unknown} value
 * @returns {string} 合法时返回该 ID，否则返回空串
 */
function normalizeStashCommitId(value) {
  if (typeof value !== 'string' || value.length > MAX_STASH_COMMIT_ID) return ''
  return COMMIT_ID.test(value) ? value : ''
}

/**
 * Stash 说明：必填、去首尾空白、不含换行与控制字符、长度有上限。
 * @param {unknown} value
 * @returns {{ ok: boolean, message: string, reason: string }}
 */
function validateStashMessage(value) {
  if (typeof value !== 'string') return { ok: false, message: '', reason: REASON.messageRequired }
  const message = value.trim()
  if (!message) return { ok: false, message: '', reason: REASON.messageRequired }
  if (message.length > MAX_STASH_MESSAGE) return { ok: false, message: '', reason: REASON.messageTooLong }
  if (CONTROL_CHARACTER.test(message)) return { ok: false, message: '', reason: REASON.messageInvalid }
  return { ok: true, message, reason: '' }
}

/**
 * 读取渲染层的保存请求。未知字段一律拒绝，argv、工作目录与 Git 选项因此无法从
 * 渲染层传入。
 * @param {unknown} input
 * @param {{ allowOperationId?: boolean }} [options]
 */
function normalizeStashSaveRequest(input, { allowOperationId = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: REASON.invalidSaveRequest, message: '', includeUntracked: false, operationId: null }
  }
  /** @type {Record<string, any>} */
  const raw = input
  const allowed = allowOperationId ? new Set([...SAVE_REQUEST_KEYS, 'operationId']) : SAVE_REQUEST_KEYS
  if (Object.keys(raw).some((key) => !allowed.has(key))) {
    return { ok: false, reason: REASON.unknownSaveField, message: '', includeUntracked: false, operationId: null }
  }
  const validated = validateStashMessage(raw.message)
  if (!validated.ok) return { ok: false, reason: validated.reason, message: '', includeUntracked: false, operationId: null }
  const includeUntracked = raw.includeUntracked === true
  if (raw.includeUntracked !== undefined && raw.includeUntracked !== null && typeof raw.includeUntracked !== 'boolean') {
    return { ok: false, reason: REASON.invalidOption, message: validated.message, includeUntracked: false, operationId: null }
  }
  const operationId = readOperationId(raw, allowOperationId)
  if (operationId === false) {
    return { ok: false, reason: REASON.invalidOperationId, message: validated.message, includeUntracked, operationId: null }
  }
  return { ok: true, reason: '', message: validated.message, includeUntracked, operationId }
}

/**
 * 读取渲染层的应用请求：只有条目身份与「恢复暂存状态」两个业务参数。
 * @param {unknown} input
 * @param {{ allowOperationId?: boolean }} [options]
 */
function normalizeStashApplyRequest(input, { allowOperationId = false } = {}) {
  const failed = (reason) => ({ ok: false, reason, id: '', restoreIndex: false, operationId: null })
  if (!input || typeof input !== 'object' || Array.isArray(input)) return failed(REASON.invalidApplyRequest)
  /** @type {Record<string, any>} */
  const raw = input
  const allowed = allowOperationId ? new Set([...APPLY_REQUEST_KEYS, 'operationId']) : APPLY_REQUEST_KEYS
  if (Object.keys(raw).some((key) => !allowed.has(key))) return failed(REASON.unknownApplyField)
  const id = normalizeStashCommitId(raw.id)
  if (!id) return failed(REASON.invalidId)
  if (raw.restoreIndex !== undefined && raw.restoreIndex !== null && typeof raw.restoreIndex !== 'boolean') return failed(REASON.invalidRestoreOption)
  const operationId = readOperationId(raw, allowOperationId)
  if (operationId === false) return failed(REASON.invalidOperationId)
  return { ok: true, reason: '', id, restoreIndex: raw.restoreIndex === true, operationId }
}

/**
 * @returns {string | null | false} `false` 表示给定了非法值
 */
function readOperationId(raw, allowOperationId) {
  if (!allowOperationId || raw.operationId === undefined || raw.operationId === null) return null
  if (typeof raw.operationId !== 'string' || !OPERATION_ID.test(raw.operationId)) return false
  return raw.operationId
}

/**
 * 解析 `git stash list` 的结构化输出。记录以 `\x1e` 结尾、字段以 `\x1f` 分隔，
 * 说明在最后：即使说明里出现分隔符也只会并回说明，不会被读成别的字段。
 *
 * 被截断的读取只保留完整记录：残行与无法解析的行都计入 `skipped`，绝不凭残行编造条目。
 *
 * @param {unknown} raw
 * @param {{ truncated?: boolean }} [options]
 * @returns {{ entries: StashEntry[], skipped: number, truncated: boolean, complete: boolean }}
 */
function parseStashList(raw, { truncated = false } = {}) {
  const text = asText(raw)
  const segments = text.split('\x1e')
  const entries = []
  let skipped = 0
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index].replace(/^[\r\n]+/, '')
    // 最后一段没有记录分隔符：要么是空尾巴，要么是被截断的残行。
    const complete = index < segments.length - 1
    if (!segment.trim()) continue
    if (!complete) {
      skipped += 1
      continue
    }
    const fields = segment.split('\x1f')
    if (fields.length < 5) {
      skipped += 1
      continue
    }
    const id = normalizeStashCommitId(fields[0])
    if (!id) {
      skipped += 1
      continue
    }
    const selector = SELECTOR.test(fields[1]) ? fields[1] : ''
    const parents = fields[3].trim() ? fields[3].trim().split(/\s+/) : []
    entries.push({
      id,
      selector,
      // 序号只用于展示：外部新增或删除条目会让它整体移动，身份永远是完整提交 ID。
      time: fields[2].trim(),
      message: fields.slice(4).join('\x1f'),
      parents,
      untracked: parents.length >= 3,
    })
  }
  const truncatedRead = truncated === true || skipped > 0
  return { entries, skipped, truncated: truncatedRead, complete: !truncatedRead }
}

/**
 * `-z` 输出：NUL 分隔的路径列表，去掉空段与重复项。
 * @param {unknown} raw
 * @returns {string[]}
 */
function parseNullList(raw) {
  const seen = new Set()
  const paths = []
  for (const entry of asText(raw).split('\0')) {
    if (!entry || seen.has(entry)) continue
    seen.add(entry)
    paths.push(entry)
  }
  return paths
}

/**
 * 把工作区条目分成「已跟踪改动」与「未跟踪文件」两组。
 *
 * `git status --porcelain=v1 -z --untracked-files=all` 里未跟踪条目是 `??`，解析后
 * 表现为 `area: 'unstaged'` + `status: 'added'`；索引里新增的条目 `area` 是 `staged`，
 * 所以这两个条件的组合只可能是未跟踪文件。
 *
 * @param {unknown} files
 * @returns {{ tracked: StashChange[], untracked: StashChange[] }}
 */
function classifyStashChanges(files) {
  /** @type {StashChange[]} */
  const tracked = []
  /** @type {StashChange[]} */
  const untracked = []
  for (const file of Array.isArray(files) ? files : []) {
    if (!file || typeof file.path !== 'string' || !file.path) continue
    const isUntracked = file.area === 'unstaged' && file.status === 'added'
    const entry = {
      path: file.path,
      area: isUntracked ? 'untracked' : file.area === 'staged' ? 'staged' : 'unstaged',
      untracked: isUntracked,
    }
    if (isUntracked) untracked.push(entry)
    else tracked.push(entry)
  }
  return { tracked, untracked }
}

/**
 * 一条计划对应的「将会被保存的改动」清单：排序后的 `area:path`，用于执行前复核。
 * @param {{ tracked: StashChange[], untracked: StashChange[], includeUntracked: boolean }} options
 * @returns {string[]}
 */
function stashChangeKey({ tracked, untracked, includeUntracked }) {
  const included = includeUntracked ? [...tracked, ...untracked] : [...tracked]
  return included.map((entry) => `${entry.area}:${entry.path}`).sort()
}

/**
 * 保存：默认只保存已跟踪改动，`--include-untracked` 是显式选项（对应 -u，不含被忽略的文件）。
 * @param {{ message: string, includeUntracked: boolean }} options
 * @returns {string[]}
 */
function stashSaveArgs({ message, includeUntracked }) {
  return ['stash', 'push', ...(includeUntracked ? ['--include-untracked'] : []), '-m', message]
}

/**
 * 应用：`--index` 恢复原暂存状态；条目用完整提交 ID 寻址，序号变化不会改变目标。
 * 首版只 apply，条目本身保留（drop / clear 不在本版范围）。
 * @param {{ id: string, restoreIndex: boolean }} options
 * @returns {string[]}
 */
function stashApplyArgs({ id, restoreIndex }) {
  return ['stash', 'apply', ...(restoreIndex ? ['--index'] : []), id]
}

/**
 * 保存计划的过期判断依据：仓库、分支、说明、选项与将要保存的改动清单。
 * @param {{ repo: string, branch: string, message: string, includeUntracked: boolean, key: string[] }} snapshot
 * @param {{ repo: string, branch: string, message: string, includeUntracked: boolean, key: string[] }} current
 */
function sameStashSaveSnapshot(snapshot, current) {
  if (!snapshot || !current) return false
  if (snapshot.repo !== current.repo || snapshot.branch !== current.branch) return false
  if (snapshot.message !== current.message || snapshot.includeUntracked !== current.includeUntracked) return false
  const left = Array.isArray(snapshot.key) ? snapshot.key : []
  const right = Array.isArray(current.key) ? current.key : []
  return left.length === right.length && left.every((entry, index) => entry === right[index])
}

/**
 * 应用计划的过期判断依据：仓库、分支、条目身份与「恢复暂存状态」。
 * @param {{ repo: string, branch: string, id: string, restoreIndex: boolean }} snapshot
 * @param {{ repo: string, branch: string, id: string, restoreIndex: boolean }} current
 */
function sameStashApplySnapshot(snapshot, current) {
  if (!snapshot || !current) return false
  return (
    snapshot.repo === current.repo &&
    snapshot.branch === current.branch &&
    snapshot.id === current.id &&
    snapshot.restoreIndex === current.restoreIndex
  )
}

/**
 * 真实失败的中文一句话。原始 stdout/stderr 仍然只在命令账本里。
 * @param {{ timedOut?: boolean, stderr?: string, stdout?: string } | null | undefined} record
 * @param {{ conflicted?: boolean, restoreIndex?: boolean }} [options]
 */
function describeStashApplyFailure(record, { conflicted = false, restoreIndex = false } = {}) {
  if (conflicted) return REASON.conflict
  if (record?.timedOut) return '应用 Stash 超时，已终止；请查看命令账本中的诊断信息。'
  // `git stash apply --index` 在无法还原索引时会建议去掉 --index：此时给出可继续的动作。
  if (restoreIndex && /could not restore|try without --index/i.test(`${asText(record?.stderr)}${asText(record?.stdout)}`)) {
    return REASON.applyIndexFailed
  }
  return REASON.applyFailed
}

/** 计划对象的展示命令与 argv 必须一致：argv 由本模块构造，displayCommand 由它派生。 */
function planFor(repository, argv, intent, operationId) {
  const plan = repository.plan(argv, intent, operationId)
  return { ...plan, displayCommand: displayGitCommand(argv) }
}

class StashService {
  /**
   * @param {any} repository RepositoryService 实例（提供 run / plan / state / 预览槽）
   * @param {any} [commands] GitCommandService 实例；默认取 repository.commands
   */
  constructor(repository, commands) {
    this.repository = repository
    this.commands = commands || repository.commands
  }

  get cwd() {
    return this.repository.cwd
  }

  /** @param {string[]} argv @param {string} intent @param {'background'|'user'} [source] @param {string | null} [operationId] */
  run(argv, intent, source = 'background', operationId = null) {
    return this.repository.run(argv, intent, source, operationId)
  }

  // ---------------------------------------------------------------- 读取

  /** `git stash list`：身份、展示序号、时间、说明与是否带未跟踪内容。 */
  async readList() {
    const record = await this.run(STASH_LIST_ARGV, INTENT.list)
    if (!record.ok) {
      return { ok: false, entries: [], truncated: false, complete: false, skipped: 0, reason: REASON.listFailed, record }
    }
    const parsed = parseStashList(record.stdout, { truncated: record.outputTruncated === true })
    return {
      ok: true,
      entries: parsed.entries,
      truncated: parsed.truncated,
      complete: parsed.complete,
      skipped: parsed.skipped,
      reason: parsed.truncated ? REASON.listTruncated : '',
      record,
    }
  }

  async list() {
    const result = await this.readList()
    return {
      ok: result.ok,
      entries: result.entries,
      truncated: result.truncated,
      reason: result.reason,
      record: result.record,
    }
  }

  /**
   * 索引里真实的未合并路径。Stash 应用的冲突没有 MERGE_HEAD，只能从索引读取，
   * 因此这条读取同时服务于「保存前的阻断」与「应用后的冲突清单」。
   */
  async readUnmerged() {
    const record = await this.run(UNMERGED_ARGV, INTENT.readUnmerged)
    const truncated = record.outputTruncated === true
    return {
      ok: record.ok && !truncated,
      truncated,
      paths: record.ok ? parseNullList(record.stdout) : [],
      record,
    }
  }

  /**
   * 工作区状态。`outputTruncated` 必须一起报出来：截断的文件列表不能被当成完整清单，
   * 也不能被用来决定「将要保存哪些改动」。
   */
  async readState() {
    const state = await this.repository.state()
    const records = Array.isArray(state?.records) ? state.records : []
    const truncated = records.some((record) => record && record.outputTruncated === true)
    return { ...state, truncated: truncated || state?.truncated === true }
  }

  /**
   * 保存要用的决定性事实：仓库、分支、未合并项、是否有提交、将要保存的改动。
   * `decisive` 为真表示这一项读取失败或被截断——此时写入流程必须终止并说明原因。
   */
  async readSaveFacts(includeUntracked) {
    if (!this.cwd) return { ok: false, reason: REASON.noRepository, decisive: false }
    const operation = this.repository.operationInProgress()
    if (operation) return { ok: false, reason: REASON.operationInProgress, decisive: false, operation }
    const state = await this.readState()
    if (state?.truncated) return { ok: false, reason: REASON.stateTruncated, decisive: true }
    if (!state?.ok) return { ok: false, reason: state?.error || REASON.stateFailed, decisive: true }
    const unmerged = await this.readUnmerged()
    if (unmerged.truncated) return { ok: false, reason: REASON.unmergedTruncated, decisive: true }
    if (!unmerged.ok) return { ok: false, reason: REASON.unmergedFailed, decisive: true }
    if (unmerged.paths.length) return { ok: false, reason: REASON.unmergedPending, decisive: false, paths: unmerged.paths }
    const head = await this.run(HEAD_ARGV, INTENT.readHead)
    if (head.outputTruncated === true) return { ok: false, reason: REASON.stateTruncated, decisive: true }
    if (!head.ok) return { ok: false, reason: REASON.noCommit, decisive: false }
    const { tracked, untracked } = classifyStashChanges(state.files)
    if (!tracked.length && !untracked.length) return { ok: false, reason: REASON.nothingToSave, decisive: false }
    if (!tracked.length && !includeUntracked) return { ok: false, reason: REASON.onlyUntracked, decisive: false }
    return {
      ok: true,
      decisive: false,
      reason: '',
      repo: this.cwd,
      branch: asText(state.branch),
      tracked,
      untracked,
      key: stashChangeKey({ tracked, untracked, includeUntracked }),
    }
  }

  /**
   * 应用要用的决定性事实：完整条目列表（截断就无法确认条目是否仍在）与工作区状态。
   */
  async readApplyFacts() {
    if (!this.cwd) return { ok: false, reason: REASON.noRepository, decisive: false, entries: [] }
    const list = await this.readList()
    if (!list.ok) return { ok: false, reason: list.reason, decisive: true, entries: [] }
    if (!list.complete) return { ok: false, reason: REASON.listIncomplete, decisive: true, entries: [] }
    const operation = this.repository.operationInProgress()
    if (operation) return { ok: false, reason: REASON.operationInProgress, decisive: false, entries: list.entries, operation }
    const state = await this.readState()
    if (state?.truncated) return { ok: false, reason: REASON.stateTruncated, decisive: true, entries: list.entries }
    if (!state?.ok) return { ok: false, reason: state?.error || REASON.stateFailed, decisive: true, entries: list.entries }
    const unmerged = await this.readUnmerged()
    if (unmerged.truncated) return { ok: false, reason: REASON.unmergedTruncated, decisive: true, entries: list.entries }
    if (!unmerged.ok) return { ok: false, reason: REASON.unmergedFailed, decisive: true, entries: list.entries }
    return {
      ok: true,
      decisive: false,
      reason: '',
      repo: this.cwd,
      branch: asText(state.branch),
      entries: list.entries,
      truncated: list.truncated,
      unmerged: unmerged.paths,
      files: Array.isArray(state.files) ? state.files : [],
      operation: null,
      state,
    }
  }

  // ---------------------------------------------------------------- 保存

  async prepareSave(request) {
    const input = normalizeStashSaveRequest(request)
    if (!input.ok) return this.saveBlocked(input.reason)
    return this.buildSavePlan(input)
  }

  saveBlocked(reason, extra = {}) {
    return { ok: false, blocked: true, reason, plan: null, message: '', includeUntracked: false, changes: { tracked: [], untracked: [], included: [] }, snapshot: null, ...extra }
  }

  async buildSavePlan({ message, includeUntracked }, operationId) {
    const facts = await this.readSaveFacts(includeUntracked)
    if (!facts.ok) return this.saveBlocked(facts.reason, { message, includeUntracked })
    const argv = stashSaveArgs({ message, includeUntracked })
    const plan = planFor(this.repository, argv, INTENT.save, operationId)
    const snapshot = { repo: facts.repo, branch: facts.branch, message, includeUntracked, key: facts.key }
    this.repository.rememberPreview(plan.operationId, { family: 'stash-save', argv: plan.argv, intent: INTENT.save, snapshot })
    return {
      ok: true,
      blocked: false,
      reason: '',
      plan,
      message,
      includeUntracked,
      repo: facts.repo,
      branch: facts.branch,
      changes: {
        tracked: facts.tracked,
        untracked: facts.untracked,
        included: includeUntracked ? [...facts.tracked, ...facts.untracked] : facts.tracked,
      },
      snapshot,
    }
  }

  async executeSave(request, operationId) {
    const input = normalizeStashSaveRequest(request, { allowOperationId: true })
    if (!input.ok) return { ok: false, blocked: true, reason: input.reason, execution: null, entries: [], state: null }
    const reviewed = operationId || input.operationId
    const preview = this.repository.takePreview(reviewed, 'stash-save')
    if (!preview) {
      return { ok: false, blocked: true, reason: REASON.previewExpired, execution: null, entries: [], state: null }
    }
    // 切库是最先能判断的过期条件：旧计划绝不能落到另一个仓库上。
    if (preview.snapshot.repo !== this.cwd) {
      return { ok: false, blocked: true, reason: REASON.staleSave, execution: null, entries: [], state: null }
    }
    const facts = await this.readSaveFacts(preview.snapshot.includeUntracked)
    if (!facts.ok) {
      // 决定性读取失败/被截断：终止写入，并把这次确认记成「本地校验拒绝，未执行 Git 命令」。
      const record = facts.decisive ? this.rejectSave(preview, facts.reason) : null
      return { ok: false, blocked: true, reason: facts.reason, execution: null, record, entries: [], state: null }
    }
    const unchanged = sameStashSaveSnapshot(preview.snapshot, {
      repo: facts.repo,
      branch: facts.branch,
      message: input.message,
      includeUntracked: input.includeUntracked,
      key: facts.key,
    })
    if (!unchanged) {
      return { ok: false, blocked: true, reason: REASON.staleSave, execution: null, entries: [], state: null }
    }
    const execution = await this.run(preview.argv, preview.intent, 'user', reviewed)
    // 成功、冲突与失败都重新读取真实状态：列表与工作区都以 Git 的实际结果为准。
    const [state, list] = await Promise.all([this.readState(), this.readList()])
    return {
      ok: execution.ok,
      blocked: false,
      reason: execution.ok ? '' : REASON.saveFailed,
      execution,
      message: preview.snapshot.message,
      includeUntracked: preview.snapshot.includeUntracked,
      entries: list.entries,
      truncated: list.truncated,
      state,
    }
  }

  // ---------------------------------------------------------------- 应用

  async prepareApply(request) {
    const input = normalizeStashApplyRequest(request)
    if (!input.ok) return this.applyBlocked(input.reason)
    return this.buildApplyPlan(input)
  }

  applyBlocked(reason, extra = {}) {
    return { ok: false, blocked: true, reason, plan: null, entry: null, entries: [], snapshot: null, ...extra }
  }

  async buildApplyPlan({ id, restoreIndex }, operationId) {
    const facts = await this.readApplyFacts()
    if (!facts.ok) return this.applyBlocked(facts.reason, { entries: facts.entries || [] })
    const entry = facts.entries.find((candidate) => candidate.id === id) || null
    if (!entry) return this.applyBlocked(REASON.entryMissing, { entries: facts.entries })
    if (facts.files.length) return this.applyBlocked(REASON.worktreeDirty, { entries: facts.entries, entry })
    const argv = stashApplyArgs({ id, restoreIndex })
    const plan = planFor(this.repository, argv, INTENT.apply, operationId)
    const snapshot = { repo: facts.repo, branch: facts.branch, id, restoreIndex }
    this.repository.rememberPreview(plan.operationId, { family: 'stash-apply', argv: plan.argv, intent: INTENT.apply, snapshot })
    return {
      ok: true,
      blocked: false,
      reason: '',
      plan,
      id,
      restoreIndex,
      entry,
      selector: entry.selector,
      message: entry.message,
      time: entry.time,
      repo: facts.repo,
      branch: facts.branch,
      snapshot,
      entries: facts.entries,
    }
  }

  async executeApply(request, operationId) {
    const input = normalizeStashApplyRequest(request, { allowOperationId: true })
    if (!input.ok) return { ok: false, blocked: true, reason: input.reason, execution: null, conflicted: false, conflictedPaths: [], entries: [], state: null }
    const reviewed = operationId || input.operationId
    const preview = this.repository.takePreview(reviewed, 'stash-apply')
    if (!preview) {
      return { ok: false, blocked: true, reason: REASON.previewExpired, execution: null, conflicted: false, conflictedPaths: [], entries: [], state: null }
    }
    if (preview.snapshot.repo !== this.cwd) {
      return { ok: false, blocked: true, reason: REASON.staleApply, execution: null, conflicted: false, conflictedPaths: [], entries: [], state: null }
    }
    const facts = await this.readApplyFacts()
    if (!facts.ok) {
      const record = facts.decisive ? this.rejectApply(preview, facts.reason) : null
      return { ok: false, blocked: true, reason: facts.reason, execution: null, record, conflicted: false, conflictedPaths: [], entries: facts.entries || [], state: null }
    }
    const entry = facts.entries.find((candidate) => candidate.id === preview.snapshot.id) || null
    const unchanged = sameStashApplySnapshot(preview.snapshot, {
      repo: facts.repo,
      branch: facts.branch,
      id: input.id,
      restoreIndex: input.restoreIndex,
    })
    if (!unchanged) {
      return { ok: false, blocked: true, reason: REASON.staleApply, execution: null, conflicted: false, conflictedPaths: [], entries: facts.entries, state: null }
    }
    if (!entry) {
      return { ok: false, blocked: true, reason: REASON.entryMissing, execution: null, conflicted: false, conflictedPaths: [], entries: facts.entries, state: null }
    }
    if (facts.files.length) {
      return { ok: false, blocked: true, reason: REASON.worktreeDirty, execution: null, conflicted: false, conflictedPaths: [], entries: facts.entries, state: facts.state }
    }
    const execution = await this.run(preview.argv, preview.intent, 'user', reviewed)
    // Stash 应用的冲突没有 MERGE_HEAD：冲突文件必须从真实索引读取，条目仍应可读。
    const [state, unmerged, list] = await Promise.all([this.readState(), this.readUnmerged(), this.readList()])
    const conflictedPaths = unmerged.paths
    const conflicted = conflictedPaths.length > 0
    const stillListed = list.entries.find((candidate) => candidate.id === preview.snapshot.id) || null
    return {
      ok: execution.ok && !conflicted,
      blocked: false,
      conflicted,
      conflictedPaths,
      reason: execution.ok && !conflicted ? '' : describeStashApplyFailure(execution, { conflicted, restoreIndex: preview.snapshot.restoreIndex }),
      execution,
      id: preview.snapshot.id,
      restoreIndex: preview.snapshot.restoreIndex,
      entry: stillListed,
      entries: list.entries,
      truncated: list.truncated,
      state,
    }
  }

  // ---------------------------------------------------------------- 拒绝记录

  /** 一次确认在真正运行前被本地拦下：账本留「本地校验拒绝，未执行 Git 命令」。 */
  rejectSave(preview, reason) {
    return this.commands.recordRejection({
      argv: preview.argv,
      intent: preview.intent,
      source: 'user',
      cwd: this.cwd,
      stderr: reason,
      userMessage: reason,
    })
  }

  rejectApply(preview, reason) {
    return this.rejectSave(preview, reason)
  }
}

module.exports = {
  StashService,
  STASH_LIST_ARGV,
  UNMERGED_ARGV,
  HEAD_ARGV,
  MAX_STASH_MESSAGE,
  MAX_STASH_COMMIT_ID,
  INTENT,
  REASON,
  normalizeStashCommitId,
  validateStashMessage,
  normalizeStashSaveRequest,
  normalizeStashApplyRequest,
  parseStashList,
  parseNullList,
  classifyStashChanges,
  stashChangeKey,
  stashSaveArgs,
  stashApplyArgs,
  sameStashSaveSnapshot,
  sameStashApplySnapshot,
  describeStashApplyFailure,
}
