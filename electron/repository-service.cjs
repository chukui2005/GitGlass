const { parseStatus, parseBranches, parseCommits, parseCommitDetail, parseReflog, parseNumstat, parseNameStatusZ } = require('./git-parsers.cjs')
const { REF_ARGV, parseRefs, buildHead, shortRefName } = require('./git-refs.cjs')
const { BLAME_MAX_FILE_BYTES, BLAME_MAX_LINES, BLAME_MAX_OUTPUT_BYTES, countBlameLines, parseBlameObjectInfo, parseBlamePorcelain } = require('./git-blame.cjs')
const { NETWORK_TIMEOUT_MS, redactCredentials } = require('./git-command-service.cjs')
const { hunkDiffArgs, hunkApplyArgs, hunkRange, diffSnapshot, parsePatchHunks, buildHunkPatch, buildPartialHunkPatch, expectedIndexContent, locateHunk, describeHunks, lineSelectionReasons, lineSupportReason, REASON_STALE_SNAPSHOT, REASON_TRUNCATED, REASON_UNMERGED, REASON_ADDED_OR_DELETED, MAX_SELECTED_LINES } = require('./patch-hunks.cjs')
const { indexEntryKey, inspectIndexBytes, clearIndexStat, sameIndexEntries, onlyTargetChanged, readIndexEntries, readIndexBlob, readIndexEntryTag, indexEntryFlags, writeTemporaryIndex, removeFileQuietly, acquireIndexLock, writeCommittedIndex, releaseIndexLock } = require('./index-transaction.cjs')
// 地址策略与占位符脱敏只有一份实现：远程 URL 与克隆地址用同一条白名单和同一套拦截。
const { classifyCloneSource, redactCloneSource, redactCloneOutput } = require('./repository-cloner.cjs')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { StringDecoder } = require('node:string_decoder')

function isPath(value) { return typeof value === 'string' && value.length > 0 && !value.includes('\0') }

// With --follow each commit describes a single path, which can change at
// every rename. Keep paths separate from the line-oriented commit metadata.
function followedEntries(raw) {
  if (!raw) return []
  if (!raw.endsWith('\0') || raw.includes('\ufffd')) return null
  const entries = []
  for (const item of raw.slice(0, -1).split('\0\0')) {
    const end = item.indexOf('\n')
    if (end < 0) return null
    const [commit] = parseCommits(redactCredentials(item.slice(0, end)))
    const files = parseNameStatusZ(item.slice(end + 1) + '\0')
    if (!commit || !isCommitHash(commit.hash) || files.length !== 1 || !files[0].path) return null
    entries.push({ ...commit, ...files[0] })
  }
  return entries
}
function isBranchInput(value) { return typeof value === 'string' && value.length > 0 && value.length <= 255 && !value.includes('\0') }
function isRemoteName(value) { return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) }
function isCommitHash(value) { return typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value) }
function rescueBranchName(timestamp, shortHash) {
  const safeTime = String(timestamp || '').replace(/[^0-9A-Za-z]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown-time'
  const safeHash = String(shortHash || '').toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 12)
  return `rescue/${safeTime}-${safeHash || 'unknown'}`
}

// 批量暂存的安全上限：超过时不执行命令，直接返回中文原因。
const { fileArgs, fileDirectoryPairs, stageLimits } = require('./file-args.mjs')
const { maxPaths: STAGE_SELECTED_MAX_PATHS, maxTotalChars: STAGE_SELECTED_MAX_TOTAL_CHARS } = stageLimits
// Diff review keeps a larger budget than ordinary reads (the ledger default is 64 KiB).
const DIFF_OUTPUT_BYTES = 1024 * 1024
const STATUS_OUTPUT_BYTES = 1024 * 1024
const HISTORY_QUERY_LIMIT = 200
const HISTORY_DEFAULT_LIMIT = 80
const HISTORY_FIELDS = '%H%x1f%h%x1f%P%x1f%s%x1f%an%x1f%ae%x1f%aI%x1f%D'
const HISTORY_PRETTY = '--pretty=format:' + HISTORY_FIELDS
// Both branch listings and history pages terminate every complete row with LF.
const HISTORY_ROWS = '--pretty=tformat:' + HISTORY_FIELDS

function completeLines({ stdout, outputTruncated }) {
  return outputTruncated ? stdout.slice(0, stdout.lastIndexOf('\n') + 1) : stdout
}

// Only the hash prefix and the subject/author/email fields are searchable.
// Most sparse queries can skip allocating a field array for this commit.
function matchesHistoryHeader(header, needle) {
  if (header.startsWith(needle)) return true
  const lower = header.toLowerCase()
  if (!lower.includes(needle)) return false
  const [, , , subject, author, email] = lower.split('\x1f', 6)
  return subject?.includes(needle) || author?.includes(needle) || email?.includes(needle)
}

// Git combines --grep and --author with AND. Read each scoped commit once
// instead, preserving topological order and limiting results *after* matching.
function historySearch(keyword) {
  const needle = keyword.toLowerCase()
  const decoder = new StringDecoder('utf8')
  let header = ''
  let body = false
  let tail = ''
  let match = false
  let count = 0
  let skipped = false
  const atLimit = () => count > HISTORY_QUERY_LIMIT
  const filter = (chunk, stopReading) => {
    if (atLimit()) return ''
    const parts = decoder.write(chunk).split('\0')
    let output = ''
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index]
      const complete = index < parts.length - 1
      if (!body) {
        // Drop just the oversized record and resume at the next NUL-delimited pair.
        if (header !== null) {
          if (header.length + part.length > 1024 * 1024) {
            header = null
            skipped = true
          } else header += part
        }
        if (!complete) continue
        if (header !== null) header = header.trimStart()
        match = header !== null && matchesHistoryHeader(header, needle)
        body = true
      } else {
        // Keep only enough overlap to match text spanning two UTF-8 chunks.
        if (header !== null && !match) {
          const text = tail + part.toLowerCase()
          match = text.includes(needle)
          if (!complete) tail = text.slice(-needle.length)
        }
        if (!complete) continue
        if (match) {
          count++
          if (atLimit()) break
          output += header + '\n'
        }
        header = tail = ''
        body = false
      }
    }
    // Collect the complete rows from this chunk even if the reader stops.
    if (atLimit() && typeof stopReading === 'function') stopReading()
    return output
  }
  return { filter, get truncated() { return skipped || atLimit() }, get limitReached() { return atLimit() } }
}
// eslint-disable-next-line no-control-regex -- strips control characters from git output on purpose
const controlCharacter = /[\u0000-\u001f\u007f]/

// A merge, rebase, cherry-pick or revert left in progress is not a dirty
// working tree: Git already wrote a marker inside the git directory, and
// GitGlass must say so instead of blaming uncommitted changes.
// `rebase-apply` is shared by `git am` and `git rebase --apply`; the `applying`
// marker inside it only appears for `git am`, so the recovery commands differ.
const IN_PROGRESS_MARKERS = [
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
]

// These markers can persist without a merge, rebase or cherry-pick head.
function hasPendingSequence(git) {
  return !git || ['BISECT_START', 'BISECT_LOG', 'sequencer'].some(marker => fs.existsSync(path.join(git, marker)))
}

function resolveGitDirectory(workingDirectory) {
  if (typeof workingDirectory !== 'string' || !workingDirectory) return null
  const candidate = path.join(workingDirectory, '.git')
  try {
    const stat = fs.statSync(candidate)
    if (stat.isDirectory()) return candidate
    if (!stat.isFile() || stat.size > 16 * 1024 + 32) return null
    const match = /^gitdir: ([^\r\n\0]+)(?:\r?\n)?$/.exec(fs.readFileSync(candidate, 'utf8'))
    if (!match) return null
    return path.resolve(workingDirectory, match[1])
  } catch {
    // A bare repository keeps HEAD and objects directly in the folder.
    return fs.existsSync(path.join(workingDirectory, 'HEAD')) && fs.existsSync(path.join(workingDirectory, 'objects')) ? workingDirectory : null
  }
}

function invalidHistoryText(value, maximum) { return typeof value !== 'string' || value.length > maximum || controlCharacter.test(value) }
// git log --author uses a POSIX basic regular expression. `+`, `?`, `(`,
// `)` and `|` are ordinary there, while a dot is safely represented by `[.]`.
function escapeGitRegexLiteral(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]').replace(/\./g, '[.]').replace(/[\^$*]/g, '\\$&')
}
// 仓库相对路径：拒绝绝对路径、盘符路径、路径穿越与空段。历史筛选与按块操作共用。
function isRepositoryRelativePath(value) {
  if (typeof value !== 'string' || !value || value.length > 1024 || controlCharacter.test(value)) return false
  if (/^[\\/]|^[A-Za-z]:[\\/]/.test(value) || value === '.' || value === '..') return false
  return !value.split(/[\\/]/).some((part) => part === '..' || part === '.')
}
function normalizeHistoryFilters(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, reason: '筛选条件格式无效。请重新填写后应用。' }
  const allowed = new Set(['keyword', 'author', 'branch', 'filePath'])
  if (Object.keys(input).some((key) => !allowed.has(key))) return { ok: false, reason: '筛选条件包含不支持的内容。请重新填写后应用。' }
  const filters = { keyword: input.keyword ?? '', author: input.author ?? '', branch: input.branch ?? '', filePath: input.filePath ?? '' }
  if (invalidHistoryText(filters.keyword, 160)) return { ok: false, reason: '关键词无效或过长，请控制在 160 个字符以内。' }
  if (invalidHistoryText(filters.author, 120)) return { ok: false, reason: '作者条件无效或过长，请控制在 120 个字符以内。' }
  if (invalidHistoryText(filters.branch, 255)) return { ok: false, reason: '分支条件无效，请重新选择本地分支。' }
  if (filters.filePath && !isRepositoryRelativePath(filters.filePath)) return { ok: false, reason: '文件路径必须是当前仓库中的相对路径。' }
  return { ok: true, filters }
}

// 只接受非空、去重后的合法路径数组；任何一项非法都会拒绝整批操作。
function normalizeStagePaths(paths) {
  if (!Array.isArray(paths)) return { ok: false, reason: '暂存所选需要传入文件路径数组。', requested: [] }
  const unique = []
  for (const entry of paths) {
    if (!isPath(entry)) return { ok: false, reason: '存在无效的文件路径；已取消本次暂存。', requested: paths }
    if (!unique.includes(entry)) unique.push(entry)
  }
  if (!unique.length) return { ok: false, reason: '请先勾选至少一个未暂存文件。', requested: paths }
  if (unique.length > STAGE_SELECTED_MAX_PATHS) return { ok: false, reason: `单次最多暂存 ${STAGE_SELECTED_MAX_PATHS} 个文件；请减少选择后重试。`, requested: paths }
  const totalChars = unique.reduce((sum, entry) => sum + entry.length, 0)
  if (totalChars > STAGE_SELECTED_MAX_TOTAL_CHARS) return { ok: false, reason: '所选文件路径总长度过长；请减少选择后重试。', requested: paths }
  return { ok: true, paths: unique }
}

// 按块操作只接受「哪一次读取、哪个文件、哪一块」：区域由操作方向决定，
// 补丁由主进程从当前真实 Diff 重建，渲染层不能提供命令、路径以外的任何内容。
const HUNK_LOCATOR_KEYS = new Set(['path', 'snapshot', 'hunk'])
// 块标识只认「序号 + 内容摘要」：块头里可能带函数上下文（甚至像凭据的内容），
// 它不在 IPC 契约里，也不接受渲染层回传。行号范围只用来复核位置。
const HUNK_KEYS = new Set(['index', 'contentHash', 'range', 'oldStart', 'oldLines', 'newStart', 'newLines'])
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const HUNK_RANGE_PATTERN = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@$/

function normalizeHunkLocator(input) {
  const reason = (text) => ({ ok: false, reason: text, path: '', hunk: null })
  if (!input || typeof input !== 'object' || Array.isArray(input)) return reason('缺少 Diff 块标识，请刷新工作区后重试。')
  if (Object.keys(input).some((key) => !HUNK_LOCATOR_KEYS.has(key))) return reason('Diff 块请求包含不支持的内容，请刷新工作区后重试。')
  if (!isRepositoryRelativePath(input.path)) return reason('文件路径必须是当前仓库中的相对路径。')
  if (typeof input.snapshot !== 'string' || !SHA256_PATTERN.test(input.snapshot)) return { ok: false, reason: '缺少有效的 Diff 版本标识，请刷新工作区后重试。', path: input.path, hunk: null }
  const hunk = input.hunk
  const hunkReason = (text) => ({ ok: false, reason: text, path: input.path, hunk: null })
  if (!hunk || typeof hunk !== 'object' || Array.isArray(hunk)) return hunkReason('缺少 Diff 块标识，请刷新工作区后重试。')
  if (Object.keys(hunk).some((key) => !HUNK_KEYS.has(key))) return hunkReason('Diff 块请求包含不支持的内容，请刷新工作区后重试。')
  // 索引必须有上限：块编号来自主进程自己下发的清单，超出范围说明请求是伪造或过期的。
  if (!Number.isSafeInteger(hunk.index) || hunk.index < 0 || hunk.index > 999) return hunkReason('Diff 块编号无效，请刷新工作区后重试。')
  if (typeof hunk.contentHash !== 'string' || !SHA256_PATTERN.test(hunk.contentHash)) return hunkReason('Diff 块标识无效，请刷新工作区后重试。')
  const range = typeof hunk.range === 'string' ? hunk.range : ''
  if (range && !HUNK_RANGE_PATTERN.test(range)) return hunkReason('Diff 块位置无效，请刷新工作区后重试。')
  return { ok: true, path: input.path, snapshot: input.snapshot, hunk: { index: hunk.index, contentHash: hunk.contentHash, range } }
}

// 按行操作只接受「哪一次读取、哪个文件、哪一块、块内哪些行」：
// 行号是渲染层唯一能表达的选择，补丁同样由主进程重建。行号清单必须去重、
// 有上限，且每一项在主进程重新读取的块体里都必须真的是新增行或删除行。
// 方向只来自主进程注册的入口，渲染层不能在载荷里声明它。
const HUNK_LINE_LOCATOR_KEYS = new Set(['path', 'snapshot', 'hunk', 'lines'])

/**
 * @param {unknown} value
 * @param {'stage' | 'unstage'} [direction]
 */
function normalizeHunkLines(value, direction = 'stage') {
  const reasons = lineSelectionReasons(direction)
  if (!Array.isArray(value) || !value.length) return { ok: false, reason: reasons.empty, lines: [] }
  if (value.length > MAX_SELECTED_LINES) return { ok: false, reason: reasons.limit, lines: [] }
  const unique = new Set()
  for (const entry of value) {
    if (!Number.isSafeInteger(entry) || entry < 0 || entry > 99999) return { ok: false, reason: reasons.invalid, lines: [] }
    if (unique.has(entry)) return { ok: false, reason: reasons.invalid, lines: [] }
    unique.add(entry)
  }
  return { ok: true, reason: '', lines: [...unique].sort((left, right) => left - right) }
}

/**
 * @param {any} input
 * @param {'stage' | 'unstage'} [direction]
 */
function normalizeHunkLineLocator(input, direction = 'stage') {
  const action = direction === 'unstage' ? '按行取消暂存' : '按行暂存'
  const rejected = (reason) => ({ ok: false, reason, path: '', snapshot: '', hunk: null, lines: [] })
  if (!input || typeof input !== 'object' || Array.isArray(input)) return rejected(`缺少${action}的选择，请刷新工作区后重试。`)
  if (Object.keys(input).some((key) => !HUNK_LINE_LOCATOR_KEYS.has(key))) return rejected(`${action}请求包含不支持的内容，请刷新工作区后重试。`)
  const locator = normalizeHunkLocator({ path: input.path, snapshot: input.snapshot, hunk: input.hunk })
  if (!locator.ok) return { ...rejected(locator.reason), path: locator.path || '', hunk: locator.hunk || null }
  const lines = normalizeHunkLines(input.lines, direction)
  if (!lines.ok) return { ok: false, reason: lines.reason, path: locator.path, snapshot: locator.snapshot, hunk: locator.hunk, lines: [] }
  return { ok: true, reason: '', path: locator.path, snapshot: locator.snapshot, hunk: locator.hunk, lines: lines.lines }
}

// 标准 `git diff` 文件头里的旧侧对象 ID（默认是缩写）。按行暂存用它确认
// 临时索引里的目标条目仍是生成这份 Diff 时的那一份；完整 ID 来自 ls-files。
function diffIndexOldHash(header) {
  if (!Array.isArray(header)) return ''
  for (const line of header) {
    if (!line.startsWith('index ')) continue
    const match = /^index ([0-9a-f]{4,64})\.\./.exec(line)
    if (match) return match[1]
  }
  return ''
}

// 新侧对象 ID 就是生成这份「HEAD → 索引」Diff 时索引里的那一份。按行取消暂存
// 必须确认索引条目仍是它，否则选择已经不是在针对当前已暂存内容。
function diffIndexNewHash(header) {
  if (!Array.isArray(header)) return ''
  for (const line of header) {
    if (!line.startsWith('index ')) continue
    const match = /^index [0-9a-f]{4,64}\.\.([0-9a-f]{4,64})/.exec(line)
    if (match) return match[1]
  }
  return ''
}

const REASON_INDEX_CHANGED = '索引在操作期间发生了变化，已取消这次按行暂存；外部改动保持不变。请刷新后重试。'
const REASON_INDEX_LOCATION = '所选行未命中预期位置，已取消这次按行暂存；真实索引未改动。请刷新后重试。'
// 取消暂存方向的同类原因：方向不同，提示必须说清这次是「取消暂存」被取消。
const REASON_INDEX_CHANGED_UNSTAGE = '索引在操作期间发生了变化，已取消这次按行取消暂存；外部改动保持不变。请刷新后重试。'
const REASON_INDEX_LOCATION_UNSTAGE = '所选行未命中预期位置，已取消这次按行取消暂存；真实索引未改动。请刷新后重试。'
const REASON_HEAD_CHANGED = 'HEAD 在操作期间发生了变化，已取消这次按行取消暂存；真实索引未改动。请刷新后重试。'
// 引用事务没有给出 prepare: ok 时的方向化说明：外部锁占用、超时与无法确认 HEAD
// 是三种需要不同下一步的情况，不能混成一条。
const REASON_HEAD_LOCK = '无法锁定 HEAD 引用，真实索引未改动。请刷新后重试。'
const REASON_HEAD_LOCK_TIMEOUT = '等待 HEAD 引用锁超时，真实索引未改动。请稍后重试。'
const REASON_HEAD_INVALID = '无法确认当前 HEAD，真实索引未改动。请刷新后重试。'
// 事务一旦开始就固定在打开时的仓库上：切换仓库后旧请求不能落到新仓库的索引。
const REASON_REPOSITORY_CHANGED = '仓库在操作期间发生了切换，已取消这次按行暂存；两个仓库都未改动。请刷新后重试。'
const REASON_REPOSITORY_CHANGED_UNSTAGE = '仓库在操作期间发生了切换，已取消这次按行取消暂存；两个仓库都未改动。请刷新后重试。'
const REASON_INDEX_FORMAT = '无法确认 Git 索引格式，请刷新后重试；如仍失败请使用整文件操作。'
const REASON_INDEX_FLAGS = '临时索引没有保留所选文件的索引标志（assume-unchanged / skip-worktree），真实索引未改动。请刷新后重试。'
const INDEX_TRANSACTION_NOTE = '索引事务未完成，真实索引未改动'
const INDEX_TRANSACTION_SUCCESS_NOTE = '索引事务完成：临时索引校验通过，真实索引已原子替换'
const INDEX_TEMP_APPLY_FAILED_NOTE = '临时索引校验失败，真实索引未改动'

function redactRemoteUrl(value) {
  return String(value || '').split(/(\r?\n)/).map((line) => {
    if (!line || /^\r?$/.test(line)) return line
    try {
      const parsed = new URL(line.trim())
      parsed.username = ''
      parsed.password = ''
      parsed.search = ''
      parsed.hash = ''
      return parsed.toString()
    } catch {
      // SCP-style and local remotes do not use URL parsing. Strip any query or
      // fragment rather than risking an opaque credential reaching the ledger.
      return line.replace(/([?#]).*$/, '')
    }
  }).join('')
}

function parseUpstream(value) {
  const ref = String(value || '').trim()
  const separator = ref.indexOf('/')
  if (separator <= 0 || separator === ref.length - 1) return null
  return { ref, remote: ref.slice(0, separator), branch: ref.slice(separator + 1) }
}

function parseAheadBehind(value) {
  const [behind, ahead] = String(value || '').trim().split(/\s+/).map(Number)
  return Number.isSafeInteger(ahead) && ahead >= 0 && Number.isSafeInteger(behind) && behind >= 0 ? { ahead, behind } : null
}

const PREVIEW_EXPIRED = '这份预览已过期，请重新预览后再执行。'
const STALE_REPOSITORY = '仓库或远程配置在预览后发生了变化，请重新预览再执行。'
const STALE_BRANCH = '本地分支或推送目标在预览后发生了变化，请重新预览再执行。'
const TRUNCATED_REMOTES = '远程配置超出可读取上限（输出被截断），无法确认有没有同名远程。请精简远程配置后重试。'
const TRUNCATED_CONFIG_VERSION = '远程配置超出可读取上限（输出被截断），无法确认配置版本。请精简远程配置后重试。'
const TRUNCATED_PUSH_URLS = '该远程的推送地址超出可读取上限（输出被截断），无法确认实际推送目标。请精简 push 地址后重试。'

class RepositoryService {
  constructor(commands, getRepoPath) {
    this.commands = commands
    this.getRepoPath = getRepoPath
    this.previews = new Map()
    this.conflictPaths = new Set()
  }
  get cwd() { return this.getRepoPath() }
  run(argv, intent, source = 'background', operationId, redactOutput, maxOutputBytes, timeoutMs, extras = null) { return this.commands.run({ argv, intent, source, cwd: this.cwd, operationId, redactOutput, maxOutputBytes, timeoutMs, ...(extras || {}) }) }
  // 索引事务内的命令必须固定在事务开始时的仓库上：`this.cwd` 每次都会重新读取，
  // 中途切换仓库时旧请求不能把补丁写到新仓库。这里显式传 cwd，并统一记录同一条路径。
  runIn(cwd, argv, intent, source = 'background', operationId, redactOutput, maxOutputBytes, timeoutMs, extras = null) {
    return this.commands.run({ argv, intent, source, cwd, operationId, redactOutput, maxOutputBytes, timeoutMs, ...(extras || {}) })
  }
  // 远程与上游的「预览 → 执行」：预览时把 argv 与当时的仓库快照记在主进程里，执行时按
  // operationId 取出这一份并复核。渲染层只能回传标识，既改不了命令，也无法让执行
  // 跳过复核。预览是一次性的：取出即作废，重复确认不会跑第二遍。
  rememberPreview(operationId, entry) {
    this.previews.set(operationId, entry)
    while (this.previews.size > 50) this.previews.delete(this.previews.keys().next().value)
  }
  takePreview(operationId, family) {
    const entry = typeof operationId === 'string' ? this.previews.get(operationId) : null
    if (!entry || entry.family !== family) return null
    this.previews.delete(operationId)
    return entry
  }
  // 按块操作的读取要拿到脱敏前的原始输出：补丁必须逐字节回到 Git，而账本记录照旧脱敏。
  async readPatch(area, filePath, intent, cwd = this.cwd) {
    // The workbench automatically selects files on refresh. Preserve its live
    // diff, but never copy the editor result into the retained command log.
    // A restart can also reopen a stopped operation with every path staged.
    if (this.operationInProgress(cwd)) this.conflictPaths.add(filePath)
    const { record, stdout } = await this.commands.runCapturingOutput({
      argv: hunkDiffArgs(area, filePath), intent, source: 'background', cwd, maxOutputBytes: DIFF_OUTPUT_BYTES,
      retainOutput: !this.conflictPaths.has(filePath),
      redactOutput: text => {
        if (/^diff --(?:cc|combined) /.test(text)) this.conflictPaths.add(filePath)
        return this.conflictPaths.has(filePath) ? '' : text
      },
    })
    if (this.conflictPaths.has(filePath)) return { record: { ...record, stdout: redactCredentials(stdout) }, stdout }
    return { record, stdout }
  }
  // HEAD 的对象 ID 是「已暂存 Diff 属于哪一次提交」的一部分。读取失败（例如还没有
  // 提交的空仓库）返回空串，和展示端保持同一套归一化。
  async readHeadOid(cwd, intent) {
    const record = await this.runIn(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], intent)
    return record.ok ? record.stdout.trim() : ''
  }
  // 索引里这个路径只有一个 stage 0 条目时，模式就是文件类型：120000 是符号链接。
  // 路径按字面处理（`file[1].txt` 不能匹配 `file1.txt`），并且只接受输出里
  // 与请求路径完全相同、stage 0 的那一条；未合并索引的其他 stage 不算。
  // 读取失败返回空串，调用方按「无法确认」拒绝按行入口，而不是猜。
  async indexMode(cwd, filePath) {
    const { record, stdout } = await this.commands.runCapturingOutput({
      argv: ['--literal-pathspecs', 'ls-files', '-s', '-z', '--', filePath],
      intent: 'Read index entry mode',
      source: 'background',
      cwd,
      maxOutputBytes: 4096,
    })
    if (!record.ok || record.outputTruncated) return ''
    for (const entry of stdout.split('\0')) {
      if (!entry) continue
      const tab = entry.indexOf('\t')
      if (tab <= 0) continue
      if (entry.slice(tab + 1) !== filePath) continue
      const [mode, oid, stage] = entry.slice(0, tab).split(' ')
      if (!mode || !oid || stage !== '0') continue
      return mode
    }
    return ''
  }
  plan(argv, intent, operationId) { return this.commands.plan({ argv, intent, cwd: this.cwd, operationId }) }

  async state(cwd = this.cwd) {
    // -uall 给批量暂存提供逐文件白名单。禁用可选锁，避免刷新 stat 缓存时展开稀疏索引。
    const request = {
      argv: ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
      intent: 'Read working tree status', source: 'background', cwd,
    }
    // 一次取得有上限的快照。大清单只在本次调用内解析，不留在账本或命令记录中。
    const [branchRecord, { record, stdout }] = await Promise.all([
      this.commands.run({ argv: ['branch', '--show-current'], intent: 'Read current branch', source: 'background', cwd }),
      this.commands.runCapturingOutput({ ...request, maxOutputBytes: STATUS_OUTPUT_BYTES, limitLedgerOutput: true }),
    ])
    const operation = this.operationInProgress(cwd)
    const records = [branchRecord, record]
    const truncated = records.some(result => result.outputTruncated)
    if (truncated || records.some(result => !result.ok)) {
      const error = truncated
        ? '工作区状态超出可读取上限（输出被截断），请先精简改动后重试。'
        : '无法读取工作区状态。请确认仓库仍可访问后刷新。'
      return { ok: false, error, path: cwd, branch: '', files: [], operation, records }
    }
    const files = parseStatus(record.outputRetained === false ? redactCredentials(stdout) : record.stdout)
    return { ok: true, path: cwd, branch: branchRecord.stdout.trim() || 'DETACHED HEAD', files, operation, records }
  }

  // Reported to the UI so an in-progress merge/rebase is explained instead of
  // being mistaken for ordinary uncommitted changes.
  operationInProgress(cwd = this.cwd) {
    const gitDirectory = resolveGitDirectory(cwd)
    if (!gitDirectory) return null
    let operation = null
    for (const [marker, kind] of IN_PROGRESS_MARKERS) {
      const target = path.join(gitDirectory, marker)
      if (!fs.existsSync(target)) continue
      if (operation) return 'ambiguous'
      // `git am` 与 `git rebase --apply` 都留下 rebase-apply：只有 `git am` 会写
      // `applying`，因此恢复命令按它区分（git am --continue vs git rebase --continue）。
      operation = marker === 'rebase-apply' && fs.existsSync(path.join(target, 'applying')) ? 'am' : kind
    }
    return operation
  }

  // 展示 Diff 与按块操作必须读到同一份原始补丁：读取参数由 patch-hunks 固定，
  // 记录里同时下发「这一次读取」的快照标识与块清单，渲染层只回传这些标识。
  // 快照与块清单都以脱敏前的原始输出为准，否则含凭据样式的行会让两者对不上。
  async diff(file) {
    if (!file || !isPath(file.path)) return this.invalid('Read diff', 'Invalid file path.')
    const area = file.area === 'staged' ? 'staged' : 'unstaged'
    // 读取与快照共用同一个仓库路径：中途切库时不会把 A 的 Diff 绑到 B 的快照上。
    const cwd = this.cwd
    // 已暂存 Diff 属于某一次 HEAD：把它一起绑定进快照，同树新提交也会让旧快照失效。
    const head = area === 'staged' ? await this.readHeadOid(cwd, 'Read HEAD for staged diff') : ''
    // Interactive diff review keeps a larger budget than ordinary reads; the
    // record still reports outputTruncated when a file exceeds it.
    const { record, stdout } = await this.readPatch(area, file.path, 'Read file diff', cwd)
    const truncated = record.outputTruncated === true
    const hunkSupport = truncated ? { ok: false, reason: REASON_TRUNCATED, hunks: [] } : describeHunks(stdout)
    // 按行入口只对普通文件开放。整块/整文件入口仍按 hunkSupport 决定，所以这里
    // 单独下发 lineSupport，符号链接不会连带隐藏「暂存/取消暂存此块」。
    let lineSupport = { ok: false, reason: hunkSupport.reason }
    if (hunkSupport.ok) {
      const reason = lineSupportReason(await this.indexMode(cwd, file.path))
      lineSupport = reason ? { ok: false, reason } : { ok: true, reason: '' }
    }
    return {
      ...record,
      area,
      path: file.path,
      snapshot: diffSnapshot({ cwd, area, filePath: file.path, raw: stdout, head }),
      hunkSupport,
      lineSupport,
    }
  }
  stage(path) { return isPath(path) ? this.run(fileArgs(['add'], [path]), 'Stage file', 'user') : Promise.resolve(this.invalid('Stage file', 'Invalid file path.')) }
  async unstage(path) {
    if (!isPath(path)) return this.invalid('Unstage file', 'Invalid file path.')
    // A repository with no commit yet has no HEAD, so `git restore --staged`
    // fails with "could not resolve HEAD". Git is the authority for which form
    // works, so probe HEAD instead of guessing from repository state.
    const head = await this.run(['rev-parse', '--verify', '--quiet', 'HEAD'], 'Check HEAD for unstage')
    const argv = fileArgs(head.ok ? ['restore', '--staged'] : ['reset'], [path])
    return this.run(argv, 'Unstage file', 'user')
  }
  stageAll() { return this.wholeIndex(['add', '-A'], 'Stage all changes') }
  async wholeIndex(argv, intent) {
    const conflicts = await this.run(['ls-files', '-u', '-z'], 'Read unmerged index')
    if (!conflicts.ok || conflicts.outputTruncated || conflicts.stdout || this.operationInProgress()) {
      const reason = '请先处理当前 Git 操作或未合并文件。'
      return this.commands.recordRejection({ argv, intent, cwd: this.cwd, source: 'user', userMessage: reason, stderr: reason })
    }
    return this.run(argv, intent, 'user')
  }
  // 批量暂存：一次 git add -- 传入全部所选路径（-- 必须存在，以正确处理
  // 以连字符开头的文件名）。执行前先读取一次工作区状态，做服务端白名单校验：
  // 只允许精确匹配“当前 area === unstaged 的 path”，整批拒绝时不执行任何 Git 命令，
  // 并在命令账本留下一条“本地校验拒绝，未执行 Git 命令”的用户操作记录。
  async stageSelected(paths, { beforeStage = null, operationId = null } = {}) {
    const normalized = normalizeStagePaths(paths)
    const reject = reason => this.rejectedStage(reason, normalized.paths || normalized.requested, operationId)
    if (!normalized.ok) return reject(normalized.reason)
    const state = await this.state()
    if (!state.ok) return reject('无法读取当前工作区状态，请刷新后重试。')
    const unstagedPaths = new Set(state.files.filter((file) => file.area === 'unstaged' && file.status !== 'conflicted').map((file) => file.path))
    const offenders = normalized.paths.filter((path) => !unstagedPaths.has(path))
    if (offenders.length) return reject(`所选文件已不在未暂存区，请刷新后重试。（${offenders.join('、')}）`)
    const selected = new Set(normalized.paths)
    for (const [parent, child] of fileDirectoryPairs(unstagedPaths)) {
      if (selected.has(parent) !== selected.has(child)) return reject('文件和目录发生替换，请同时检查相关路径，避免夹带未选中的改动。')
    }
    if (beforeStage) {
      const problem = await beforeStage(state)
      if (problem) return reject(problem)
    }
    return this.run(fileArgs(['add'], normalized.paths), 'Stage selected files', 'user', operationId)
  }
  rejectedStage(reason, paths, operationId) {
    const argv = operationId && paths.every(isPath) ? fileArgs(['add'], paths) : ['add', '--', ...paths]
    return this.commands.recordRejection({ argv, operationId, intent: 'Stage selected files', source: 'user', cwd: this.cwd, stderr: reason, userMessage: reason })
  }
  // 按块暂存 / 取消暂存：请求只表达「哪一次读取、哪个文件、哪一块」。
  // 主进程重新读取同一份原始 Diff，确认快照与块标识都没变，再只把那一块
  // 正向应用进索引（暂存）或反向应用回 HEAD（取消暂存）。
  stageHunk(locator) { return this.applyHunkSelection('stage', locator) }
  unstageHunk(locator) { return this.applyHunkSelection('unstage', locator) }
  async applyHunkSelection(direction, locator) {
    const stage = direction === 'stage'
    const intent = stage ? 'Stage diff hunk' : 'Unstage diff hunk'
    const area = stage ? 'unstaged' : 'staged'
    // 与按行事务一致：读取、快照与写回都固定在同一个仓库上。
    const cwd = this.cwd
    const normalized = normalizeHunkLocator(locator)
    if (!normalized.ok) return this.rejectedHunk({ cwd, intent, area, reason: normalized.reason, path: normalized.path, hunk: normalized.hunk })
    const filePath = normalized.path
    // 服务端白名单：这个文件现在仍必须以「可整体确认范围」的状态出现在对应区域。
    const state = await this.state(cwd)
    if (!state.ok) return this.rejectedHunk({ cwd, intent, area, reason: '无法读取当前工作区状态，请刷新后重试。', path: filePath, hunk: normalized.hunk })
    const target = state.files.find((file) => file.path === filePath && (file.area === area || file.status === 'conflicted'))
    if (!target) return this.rejectedHunk({ cwd, intent, area, reason: stage ? '所选文件已不在未暂存区，请刷新后重试。' : '所选文件已不在已暂存区，请刷新后重试。', path: filePath, hunk: normalized.hunk })
    if (target.status !== 'modified') return this.rejectedHunk({ cwd, intent, area, reason: target.status === 'conflicted' ? REASON_UNMERGED : REASON_ADDED_OR_DELETED, path: filePath, hunk: normalized.hunk })
    // 已暂存 Diff 绑定到读取时的 HEAD：同树新提交也会让旧快照失效。
    const head = area === 'staged' ? await this.readHeadOid(cwd, 'Read HEAD for staged hunk') : ''
    const { record, stdout } = await this.readPatch(area, filePath, 'Read hunk patch', cwd)
    if (!record.ok) return { ok: false, direction, area, path: filePath, hunk: null, execution: null, record, state: null, reason: '无法读取此文件的差异，请刷新工作区后重试；诊断信息已保留在命令账本。' }
    if (record.outputTruncated) return this.rejectedHunk({ cwd, intent, area, reason: REASON_TRUNCATED, path: filePath, hunk: normalized.hunk })
    if (diffSnapshot({ cwd, area, filePath, raw: stdout, head }) !== normalized.snapshot) {
      return this.rejectedHunk({ cwd, intent, area, reason: REASON_STALE_SNAPSHOT, path: filePath, hunk: normalized.hunk })
    }
    const parsed = parsePatchHunks(stdout)
    if (!parsed.ok) return this.rejectedHunk({ cwd, intent, area, reason: parsed.reason, path: filePath, hunk: normalized.hunk })
    const located = locateHunk(parsed, normalized.hunk)
    if (!located.ok || !located.hunk) return this.rejectedHunk({ cwd, intent, area, reason: located.reason, path: filePath, hunk: normalized.hunk })
    const locatedHunk = located.hunk
    const patch = buildHunkPatch(parsed, locatedHunk.index)
    if (!patch) return this.rejectedHunk({ cwd, intent, area, reason: '所选 Diff 块已不存在，请刷新后重试。', path: filePath, hunk: normalized.hunk })
    // 补丁是执行所需的输入，不是命令：固定 argv 只表达「把 stdin 上的补丁应用到索引」。
    // 审计字段只放目标文件与行号范围（由解析结果重新拼装，不含块头里的函数上下文），
    // 补丁正文与块头原文都不进入账本。
    const range = hunkRange(locatedHunk)
    if (this.getRepoPath() !== cwd) {
      return this.rejectedHunk({ cwd, intent, area, reason: REASON_REPOSITORY_CHANGED, path: filePath, hunk: normalized.hunk })
    }
    const execution = await this.runIn(cwd, hunkApplyArgs(direction), intent, 'user', undefined, undefined, undefined, undefined, { input: patch, target: filePath, hunk: range })
    return {
      ok: execution.ok,
      direction,
      area,
      path: filePath,
      hunk: { index: locatedHunk.index, range, oldStart: locatedHunk.oldStart, oldLines: locatedHunk.oldLines, newStart: locatedHunk.newStart, newLines: locatedHunk.newLines },
      execution,
      record: execution,
      state: await this.state(cwd),
      reason: execution.ok ? '' : stage ? '这个 Diff 块无法应用到索引。请刷新后重试；Git 的原始输出已保留在命令账本。' : '这个 Diff 块无法取消暂存。请刷新后重试；Git 的原始输出已保留在命令账本。',
    }
  }
  rejectedHunk({ cwd = this.cwd, intent, area, reason, path, hunk }) {
    // 本地校验拒绝也如实进入账本：同一条意图 + 目标文件 + 块范围，命令行标注未执行；
    // argv 与真正执行时会用的那条一致，审计时能看清「本来要跑什么」。
    const record = this.commands.recordRejection({
      argv: hunkApplyArgs(area === 'staged' ? 'unstage' : 'stage'),
      intent,
      source: 'user',
      cwd,
      stderr: reason,
      userMessage: reason,
      target: typeof path === 'string' ? path : '',
      hunk: typeof hunk?.range === 'string' ? hunk.range : '',
    })
    return { ok: false, direction: area === 'staged' ? 'unstage' : 'stage', area, path: typeof path === 'string' ? path : '', hunk: hunk || null, execution: null, record, state: null, reason }
  }
  // 按行暂存 / 按行取消暂存共用同一套索引事务：
  // - 暂存以「索引 → 工作区」为基准，把选中的新增/删除行正向应用进索引；
  // - 取消暂存以「HEAD → 索引」为基准，用 `-R` 把选中的已暂存改动撤回。
  // 两个方向都只接受「文件 + 快照 + 块 + 块内行号」；方向只来自主进程注册的入口，
  // 补丁、临时索引与写入全部由主进程构造和校验。
  stageHunkLines(locator) { return this.applyHunkLineSelection('stage', locator) }
  unstageHunkLines(locator) { return this.applyHunkLineSelection('unstage', locator) }
  async applyHunkLineSelection(direction, locator) {
    const stage = direction === 'stage'
    const intent = stage ? 'Stage diff lines' : 'Unstage diff lines'
    const area = stage ? 'unstaged' : 'staged'
    // 事务开始时的仓库：事务内所有读取、apply、索引路径与结果状态都用它。
    // `this.cwd` 会随切库变化，事务中途不能再重新读取，否则 A 的补丁会落到 B 的索引上。
    const cwd = this.cwd
    // 面向用户的说明里出现的操作名：方向不同，文案必须说清这次是暂存还是取消暂存。
    const operation = stage ? '按行暂存' : '按行取消暂存'
    const indexChangedReason = stage ? REASON_INDEX_CHANGED : REASON_INDEX_CHANGED_UNSTAGE
    const indexLocationReason = stage ? REASON_INDEX_LOCATION : REASON_INDEX_LOCATION_UNSTAGE
    const repositoryChangedReason = stage ? REASON_REPOSITORY_CHANGED : REASON_REPOSITORY_CHANGED_UNSTAGE
    const normalized = normalizeHunkLineLocator(locator, direction)
    if (!normalized.ok) return this.rejectedHunkLines({ cwd, direction, reason: normalized.reason, path: normalized.path, hunk: normalized.hunk })
    const filePath = normalized.path
    // 与按块操作相同的白名单：文件现在仍必须是一个「范围可整体确认」的对应区域修改。
    const state = await this.state(cwd)
    if (!state.ok) return this.rejectedHunkLines({ cwd, direction, reason: '无法读取当前工作区状态，请刷新后重试。', path: filePath, hunk: normalized.hunk })
    const target = state.files.find((file) => file.path === filePath && (file.area === area || file.status === 'conflicted'))
    if (!target) return this.rejectedHunkLines({ cwd, direction, reason: stage ? '所选文件已不在未暂存区，请刷新后重试。' : '所选文件已不在已暂存区，请刷新后重试。', path: filePath, hunk: normalized.hunk })
    if (target.status !== 'modified') return this.rejectedHunkLines({ cwd, direction, reason: target.status === 'conflicted' ? REASON_UNMERGED : REASON_ADDED_OR_DELETED, path: filePath, hunk: normalized.hunk })
    // 已暂存方向绑定生成 Diff 时的 HEAD：同树新提交也会让旧快照失效。
    let headOid = ''
    if (!stage) {
      headOid = await this.readHeadOid(cwd, 'Capture HEAD for unstage')
      if (!/^[0-9a-f]{40,64}$/.test(headOid)) {
        return this.rejectedHunkLines({ cwd, direction, reason: '当前分支还没有可撤回的提交，无法按行取消暂存。请使用整文件操作。', path: filePath, hunk: normalized.hunk })
      }
    }
    const { record, stdout } = await this.readPatch(area, filePath, 'Read hunk patch', cwd)
    if (!record.ok) return { ok: false, direction, area, path: filePath, hunk: null, selectedLines: 0, execution: null, record, state: null, reason: '无法读取此文件的差异，请刷新工作区后重试；诊断信息已保留在命令账本。' }
    if (record.outputTruncated) return this.rejectedHunkLines({ cwd, direction, reason: REASON_TRUNCATED, path: filePath, hunk: normalized.hunk })
    // 补丁和行号都来自同一次读取：快照不一致说明界面看到的内容已经不是当前内容。
    // 已暂存区域还把 HEAD 一起绑定，HEAD 变化同样会让快照对不上。
    if (diffSnapshot({ cwd, area, filePath, raw: stdout, head: headOid }) !== normalized.snapshot) {
      return this.rejectedHunkLines({ cwd, direction, reason: REASON_STALE_SNAPSHOT, path: filePath, hunk: normalized.hunk })
    }
    const parsed = parsePatchHunks(stdout)
    if (!parsed.ok) return this.rejectedHunkLines({ cwd, direction, reason: parsed.reason, path: filePath, hunk: normalized.hunk })
    // 按行入口只对普通文件开放：符号链接的「内容」是链接目标，子模块（gitlink）
    // 也不是文本文件，按行改写都没有安全语义。整块/整文件入口继续按 hunkSupport
    // 工作，不受这里影响。放在解析之后，未合并/二进制等更具体的原因优先展示。
    const lineTypeReason = lineSupportReason(await this.indexMode(cwd, filePath))
    if (lineTypeReason) return this.rejectedHunkLines({ cwd, direction, reason: lineTypeReason, path: filePath, hunk: normalized.hunk })
    const located = locateHunk(parsed, normalized.hunk)
    if (!located.ok || !located.hunk) return this.rejectedHunkLines({ cwd, direction, reason: located.reason, path: filePath, hunk: normalized.hunk })
    const locatedHunk = located.hunk
    const partial = buildPartialHunkPatch(parsed, locatedHunk.index, normalized.lines, direction)
    if (!partial.ok) return this.rejectedHunkLines({ cwd, direction, reason: partial.reason, path: filePath, hunk: normalized.hunk })
    // 账本只记录原始块位置与目标文件；部分补丁只作为校验/写入的输入，不进入记录。
    const range = hunkRange(locatedHunk)
    // 暂存时 Diff 的旧侧来自索引；取消暂存时索引是 Diff 的新侧。两个方向都必须
    // 与索引条目指向同一个对象，否则这份选择已经不是针对当前索引。
    const indexHash = stage ? diffIndexOldHash(parsed.header) : diffIndexNewHash(parsed.header)
    if (!indexHash) return this.rejectedHunkLines({ cwd, direction, reason: '无法确认索引中的文件版本，请刷新后重试。', path: filePath, hunk: normalized.hunk })
    const indexRecord = await this.runIn(cwd, ['rev-parse', '--git-path', 'index'], 'Resolve Git index path')
    if (!indexRecord.ok) return this.rejectedHunkLines({ cwd, direction, reason: '无法定位 Git 索引，请刷新后重试。', path: filePath, hunk: normalized.hunk })
    const indexPath = path.resolve(cwd, indexRecord.stdout.trim())
    // 索引格式只以事务实际复制的磁盘字节为准：sdir/link 扩展分别表示 sparse/split index。
    // 不使用 `-c index.sparse=true --sparse` 的内存折叠结果，也不只看配置。
    const objectFormat = await this.runIn(cwd, ['rev-parse', '--show-object-format'], 'Read object format')
    if (!objectFormat.ok) return this.rejectedHunkLines({ cwd, direction, reason: REASON_INDEX_FORMAT, path: filePath, hunk: normalized.hunk })
    const format = objectFormat.stdout.trim()
    const hashLength = format === 'sha1' ? 20 : format === 'sha256' ? 32 : 0
    if (!hashLength) return this.rejectedHunkLines({ cwd, direction, reason: REASON_INDEX_FORMAT, path: filePath, hunk: normalized.hunk })
    let tempPath = ''
    let lock = null
    let headTransaction = null
    try {
      // 真实索引只做一次原子读取（Git 通过 rename 写索引，读到的总是完整文件），
      // 随后复制到同目录的临时索引；所有 apply 都只作用于这份副本。
      let indexBytes
      try {
        indexBytes = fs.readFileSync(indexPath)
      } catch {
        return this.rejectedHunkLines({ cwd, direction, reason: '无法读取 Git 索引，请刷新后重试。', path: filePath, hunk: normalized.hunk })
      }
      const inspection = inspectIndexBytes(indexBytes, hashLength, { operation: direction })
      if (!inspection.ok) return this.rejectedHunkLines({ cwd, direction, reason: inspection.reason, path: filePath, hunk: normalized.hunk })
      try {
        tempPath = writeTemporaryIndex(indexPath, indexBytes)
      } catch {
        return this.rejectedHunkLines({ cwd, direction, reason: `无法准备${operation}的索引校验，请重试。`, path: filePath, hunk: normalized.hunk })
      }
      const baseline = await readIndexEntries(this.commands, { cwd, indexFile: tempPath, operation: direction })
      if (!baseline.ok) return this.rejectedHunkLines({ cwd, direction, reason: baseline.reason, path: filePath, hunk: normalized.hunk })
      const targetEntry = baseline.entries.get(indexEntryKey(filePath, '0'))
      if (!targetEntry) return this.rejectedHunkLines({ cwd, direction, reason: '所选文件不在 Git 索引中，请刷新后重试。', path: filePath, hunk: normalized.hunk })
      // 事务复制的索引条目是文件类型的权威判断：早期检查之后若被外部改成
      // 符号链接/子模块，这里再拒绝一次，绝不把文本补丁应用到非普通文件上。
      const entryTypeReason = lineSupportReason(targetEntry.mode)
      if (entryTypeReason) return this.rejectedHunkLines({ cwd, direction, reason: entryTypeReason, path: filePath, hunk: normalized.hunk })
      // 生成这份 Diff 时索引里的对象与当前索引条目必须一致，否则选择已经过期。
      if (!targetEntry.oid.startsWith(indexHash)) return this.rejectedHunkLines({ cwd, direction, reason: indexChangedReason, path: filePath, hunk: normalized.hunk })
      const oldBlob = await readIndexBlob(this.commands, { cwd, oid: targetEntry.oid, operation: direction })
      if (!oldBlob.ok) return this.rejectedHunkLines({ cwd, direction, reason: oldBlob.reason, path: filePath, hunk: normalized.hunk })
      // 从真实索引内容独立算出目标内容：按块头行号做确定性替换，不经过 git apply 的匹配。
      const expected = expectedIndexContent(oldBlob.content, partial, direction)
      if (!expected.ok) return this.rejectedHunkLines({ cwd, direction, reason: expected.reason, path: filePath, hunk: normalized.hunk })
      // 所选文件自身的 assume-unchanged / skip-worktree 属于用户的索引状态。
      // 先记下临时索引里的原值，apply 之后再恢复并逐项复核。
      const baselineFlags = await readIndexEntryTag(this.commands, { cwd, indexFile: tempPath, filePath })
      if (!baselineFlags.ok) return this.rejectedHunkLines({ cwd, direction, reason: baselineFlags.reason, path: filePath, hunk: normalized.hunk })

      // 1) 在临时索引上运行固定参数的 apply；真实索引此时没有被写过。
      const appliedRecord = await this.runIn(cwd,
        hunkApplyArgs(direction),
        'Apply line patch to temporary index',
        'background',
        undefined, undefined, undefined, undefined,
        { input: partial.patch, target: filePath, hunk: range, env: { GIT_INDEX_FILE: tempPath } },
      )
      if (!appliedRecord.ok) {
        return this.hunkLineOutcomeFailure({
          cwd,
          direction,
          reason: stage ? '所选行无法应用到索引。请刷新后重试；Git 的原始输出已保留在命令账本。' : '所选行无法从索引中撤回。请刷新后重试；Git 的原始输出已保留在命令账本。',
          path: filePath,
          hunk: normalized.hunk,
          exitCode: appliedRecord.exitCode,
          stderr: appliedRecord.stderr,
          displayNote: INDEX_TEMP_APPLY_FAILED_NOTE,
        })
      }
      // 2) 临时索引必须只改动目标文件，且内容与独立计算的预期逐字一致。
      // 即使 Git 因重复上下文把补丁偏移到另一段，这里也会拒绝，真实索引不受影响。
      // 临时索引自己也不能变成 sparse/split 或带未知扩展；否则不写真实索引。
      let tempBytes
      try {
        tempBytes = fs.readFileSync(tempPath)
      } catch {
        return this.hunkLineOutcomeFailure({ cwd, direction, reason: '无法读取临时索引，真实索引未改动。请刷新后重试。', path: filePath, hunk: normalized.hunk })
      }
      const tempInspection = inspectIndexBytes(tempBytes, hashLength, { operation: direction })
      if (!tempInspection.ok) return this.hunkLineOutcomeFailure({ cwd, direction, reason: tempInspection.reason, path: filePath, hunk: normalized.hunk })
      const appliedEntries = await readIndexEntries(this.commands, { cwd, indexFile: tempPath, operation: direction })
      if (!appliedEntries.ok) return this.hunkLineOutcomeFailure({ cwd, direction, reason: appliedEntries.reason, path: filePath, hunk: normalized.hunk })
      if (!onlyTargetChanged(baseline.entries, appliedEntries.entries, filePath)) {
        return this.hunkLineOutcomeFailure({ cwd, direction, reason: `${operation}只应改动所选文件；已取消这次写入，真实索引未改动。请刷新后重试。`, path: filePath, hunk: normalized.hunk })
      }
      const appliedEntry = appliedEntries.entries.get(indexEntryKey(filePath, '0'))
      if (!appliedEntry) return this.hunkLineOutcomeFailure({ cwd, direction, reason: indexLocationReason, path: filePath, hunk: normalized.hunk })
      const appliedBlob = await readIndexBlob(this.commands, { cwd, oid: appliedEntry.oid, operation: direction })
      if (!appliedBlob.ok) return this.hunkLineOutcomeFailure({ cwd, direction, reason: appliedBlob.reason, path: filePath, hunk: normalized.hunk })
      if (appliedBlob.content !== expected.content) {
        return this.hunkLineOutcomeFailure({ cwd, direction, reason: indexLocationReason, path: filePath, hunk: normalized.hunk })
      }
      // `git apply` 重建目标条目时会丢掉 assume-unchanged / skip-worktree；
      // 在临时索引上把它们恢复回用户的原始状态，写回真实索引时一并保留。
      // 两个标志分开执行：同一条 update-index 同时给两个开关只会留下一个。
      const desiredFlags = indexEntryFlags(baselineFlags.tag)
      const flagArgs = []
      if (desiredFlags.assumeUnchanged) flagArgs.push('--assume-unchanged')
      if (desiredFlags.skipWorktree) flagArgs.push('--skip-worktree')
      for (const flag of flagArgs) {
        const restored = await this.runIn(cwd, ['update-index', flag, '--', filePath], 'Restore temporary index flags', 'background', undefined, undefined, undefined, undefined, { env: { GIT_INDEX_FILE: tempPath }, target: filePath, hunk: range })
        if (!restored.ok) {
          return this.hunkLineOutcomeFailure({ cwd, direction, reason: '无法恢复临时索引中的文件标志，真实索引未改动。请刷新后重试。', path: filePath, hunk: normalized.hunk })
        }
      }
      // git apply 会刷新临时索引里无关条目的 stat 缓存；如果原样写回，旧对象 ID +
      // 新 size/mtime 可能让 git diff 误以为文件未修改。先清零临时索引的 stat，
      // 再让 Git 在临时索引上刷新：干净文件重新写入有效缓存，已修改文件保持失效。
      // 只多一次扫描，之后只读 status 不再全量重扫；真实索引始终未被写入。
      // 恢复标志会重写临时索引，因此清零必须基于恢复之后重新读取的字节。
      let statSourceBytes = tempBytes
      if (flagArgs.length) {
        try {
          statSourceBytes = fs.readFileSync(tempPath)
        } catch {
          return this.hunkLineOutcomeFailure({ cwd, direction, reason: '无法读取临时索引，真实索引未改动。请刷新后重试。', path: filePath, hunk: normalized.hunk })
        }
      }
      const cleared = clearIndexStat(statSourceBytes, hashLength)
      if (!cleared.ok || !cleared.bytes) return this.hunkLineOutcomeFailure({ cwd, direction, reason: cleared.reason, path: filePath, hunk: normalized.hunk })
      try {
        fs.writeFileSync(tempPath, cleared.bytes)
      } catch {
        return this.hunkLineOutcomeFailure({ cwd, direction, reason: '无法准备临时索引缓存，真实索引未改动。请重试。', path: filePath, hunk: normalized.hunk })
      }
      const cacheRecord = await this.runIn(cwd,
        ['update-index', '--refresh'],
        'Rebuild temporary index cache',
        'background',
        undefined, undefined, undefined, undefined,
        { env: { GIT_INDEX_FILE: tempPath }, target: filePath, hunk: range },
      )
      // refresh 对“有未暂存改动”的文件返回 1 并写入临时索引；其他退出码按失败处理。
      if (cacheRecord.exitCode !== 0 && cacheRecord.exitCode !== 1) {
        return this.hunkLineOutcomeFailure({
          cwd,
          direction,
          reason: '无法重建临时索引缓存，真实索引未改动。请刷新后重试。',
          path: filePath,
          hunk: normalized.hunk,
          exitCode: cacheRecord.exitCode,
          stderr: cacheRecord.stderr,
        })
      }
      let refreshedBytes
      try {
        refreshedBytes = fs.readFileSync(tempPath)
      } catch {
        return this.hunkLineOutcomeFailure({ cwd, direction, reason: '无法读取临时索引，真实索引未改动。请刷新后重试。', path: filePath, hunk: normalized.hunk })
      }
      const refreshedInspection = inspectIndexBytes(refreshedBytes, hashLength, { operation: direction })
      if (!refreshedInspection.ok) return this.hunkLineOutcomeFailure({ cwd, direction, reason: refreshedInspection.reason, path: filePath, hunk: normalized.hunk })
      const refreshedEntries = await readIndexEntries(this.commands, { cwd, indexFile: tempPath, operation: direction })
      if (!refreshedEntries.ok) return this.hunkLineOutcomeFailure({ cwd, direction, reason: refreshedEntries.reason, path: filePath, hunk: normalized.hunk })
      if (!sameIndexEntries(appliedEntries.entries, refreshedEntries.entries)) {
        return this.hunkLineOutcomeFailure({ cwd, direction, reason: '临时索引缓存刷新改变了索引条目，真实索引未改动。请刷新后重试。', path: filePath, hunk: normalized.hunk })
      }
      // stat 缓存重建之后再次复核条目标志：恢复必须原样保留到写回前一刻。
      const refreshedFlags = await readIndexEntryTag(this.commands, { cwd, indexFile: tempPath, filePath })
      if (!refreshedFlags.ok) return this.hunkLineOutcomeFailure({ cwd, direction, reason: refreshedFlags.reason, path: filePath, hunk: normalized.hunk })
      if (refreshedFlags.tag !== baselineFlags.tag) {
        return this.hunkLineOutcomeFailure({ cwd, direction, reason: REASON_INDEX_FLAGS, path: filePath, hunk: normalized.hunk })
      }

      // 3) 取得 Git 的 index.lock，在锁内再次确认索引条目与基线一致，再原子替换。
      // 外部 Git 写入在锁被持有期间会失败；在锁之前完成的写入会被条目比较发现。
      lock = acquireIndexLock(indexPath)
      if (!lock.ok) {
        return this.hunkLineOutcomeFailure({
          cwd,
          direction,
          reason: lock.reason,
          path: filePath,
          hunk: normalized.hunk,
          stderr: lock.code === 'EEXIST' ? `index.lock: ${lock.reason}` : lock.reason,
        })
      }
      // 逐字节比较真实索引文件，而不是只比较 mode/OID/stage：assume-unchanged、
      // skip-worktree、stat 缓存、REUC 等扩展以及索引格式的任何变化都会改变字节。
      // 锁内读到的字节与基线一致，才允许用同一基线上的临时索引原子替换；否则安全拒绝。
      let currentBytes
      try {
        currentBytes = fs.readFileSync(indexPath)
      } catch {
        return this.hunkLineOutcomeFailure({ cwd, direction, reason: '无法读取当前 Git 索引，真实索引未改动。请刷新后重试。', path: filePath, hunk: normalized.hunk })
      }
      if (!currentBytes.equals(indexBytes)) {
        return this.hunkLineOutcomeFailure({ cwd, direction, reason: indexChangedReason, path: filePath, hunk: normalized.hunk })
      }
      // 写回前复核仓库上下文：切库后旧请求绝不能落到新仓库的索引上。
      if (this.getRepoPath() !== cwd) {
        return this.hunkLineOutcomeFailure({ cwd, direction, reason: repositoryChangedReason, path: filePath, hunk: normalized.hunk })
      }
      // 已暂存方向的语义依赖 HEAD。`verify HEAD <oid>` + `prepare` 在同一个引用
      // 事务里完成「HEAD 仍是生成 Diff 时那一个」的检查并持有 HEAD/当前分支的引用锁，
      // 覆盖索引原子替换的写回窗口；临时 apply 与缓存扫描都已在此前完成，
      // 锁只覆盖真正写索引的一小段。外部提交需要 index.lock，外部 update-ref 需要
      // 这把引用锁，两者都无法插进复核与写回之间。许可只来自这条 Git 子进程
      // 自己输出的完整 `prepare: ok`（同时进入命令账本审计）。
      if (!stage) {
        headTransaction = await this.commands.beginHeadTransaction({
          cwd,
          headOid,
          intent: 'Hold HEAD for index write',
          source: 'background',
          target: filePath,
          hunk: range,
        })
        if (!headTransaction.ok) {
          const reason = headTransaction.code === 'head-changed' ? REASON_HEAD_CHANGED
            : headTransaction.code === 'timeout' ? REASON_HEAD_LOCK_TIMEOUT
              : headTransaction.code === 'invalid-head' ? REASON_HEAD_INVALID
                : REASON_HEAD_LOCK
          return this.hunkLineOutcomeFailure({ cwd, direction, reason, path: filePath, hunk: normalized.hunk })
        }
        // prepare: ok 之后进程若已死亡，引用锁也随之消失；这种许可不能用于写回。
        if (typeof headTransaction.isHeld === 'function' && !headTransaction.isHeld()) {
          return this.hunkLineOutcomeFailure({ cwd, direction, reason: REASON_HEAD_LOCK, path: filePath, hunk: normalized.hunk })
        }
      }
      // 最后一次复核放在同步写回之前：加锁期间用户可能已经切换仓库。
      if (this.getRepoPath() !== cwd) {
        return this.hunkLineOutcomeFailure({ cwd, direction, reason: repositoryChangedReason, path: filePath, hunk: normalized.hunk })
      }
      if (headTransaction && typeof headTransaction.isHeld === 'function' && !headTransaction.isHeld()) {
        return this.hunkLineOutcomeFailure({ cwd, direction, reason: REASON_HEAD_LOCK, path: filePath, hunk: normalized.hunk })
      }
      const committed = writeCommittedIndex({ indexPath, tempPath, lock, bytes: refreshedBytes })
      if (headTransaction) {
        // 写回后用 abort 释放引用锁；不改任何引用，也不把锁带进状态刷新。
        await headTransaction.release()
        headTransaction = null
      }
      if (!committed.ok) return this.hunkLineOutcomeFailure({ cwd, direction, reason: committed.reason, path: filePath, hunk: normalized.hunk })
      const outcome = this.commands.recordOutcome({
        // 成功的用户结果描述的是索引事务；真实执行过的 git apply 是上面的后台临时索引记录，
        // 用户记录不复制它的 argv，也不伪造一次针对真实索引的 Git 命令退出码。
        argv: null,
        intent,
        source: 'user',
        cwd,
        target: filePath,
        hunk: range,
        ok: true,
        exitCode: null,
        displayNote: INDEX_TRANSACTION_SUCCESS_NOTE,
      })
      return {
        ok: true,
        direction,
        area,
        path: filePath,
        hunk: { index: locatedHunk.index, range, oldStart: locatedHunk.oldStart, oldLines: locatedHunk.oldLines, newStart: locatedHunk.newStart, newLines: locatedHunk.newLines },
        selectedLines: normalized.lines.length,
        execution: outcome,
        record: outcome,
        state: await this.state(cwd),
        reason: '',
      }
    } finally {
      // 引用锁先于索引锁释放：外部 ref 写入不必等待索引清理。
      if (headTransaction) await headTransaction.release()
      if (lock?.ok) releaseIndexLock(lock)
      if (tempPath) {
        removeFileQuietly(tempPath)
        removeFileQuietly(`${tempPath}.lock`)
      }
    }
  }
  /**
   * @param {{ cwd?: string, direction?: 'stage' | 'unstage', reason: string, path?: string, hunk?: any }} input
   */
  rejectedHunkLines({ cwd = this.cwd, direction = 'stage', reason, path, hunk }) {
    const stage = direction === 'stage'
    const record = this.commands.recordRejection({
      argv: hunkApplyArgs(direction),
      intent: stage ? 'Stage diff lines' : 'Unstage diff lines',
      source: 'user',
      cwd,
      stderr: reason,
      userMessage: reason,
      target: typeof path === 'string' ? path : '',
      hunk: typeof hunk?.range === 'string' ? hunk.range : '',
    })
    return { ok: false, direction, area: stage ? 'unstaged' : 'staged', path: typeof path === 'string' ? path : '', hunk: hunk || null, selectedLines: 0, execution: null, record, state: null, reason }
  }
  // 临时索引校验通过、但真实索引写入阶段失败时使用：这是一次真实执行过的操作，
  // 不能伪装成本地拒绝；displayCommand 明确说明真实索引未改动。
  /**
   * @param {{ cwd?: string, direction?: 'stage' | 'unstage', reason: string, path?: string, hunk?: any, exitCode?: number | null, stderr?: string, displayNote?: string }} input
   */
  hunkLineOutcomeFailure({ cwd = this.cwd, direction = 'stage', reason, path, hunk, exitCode = null, stderr = '', displayNote = INDEX_TRANSACTION_NOTE }) {
    const stage = direction === 'stage'
    const record = this.commands.recordOutcome({
      // 索引事务的用户结果不是一条 Git 命令；实际 temp apply 记录在后台账本里。
      argv: null,
      intent: stage ? 'Stage diff lines' : 'Unstage diff lines',
      source: 'user',
      cwd,
      target: typeof path === 'string' ? path : '',
      hunk: typeof hunk?.range === 'string' ? hunk.range : '',
      ok: false,
      exitCode,
      stderr,
      userMessage: reason,
      displayNote,
    })
    return { ok: false, direction, area: stage ? 'unstaged' : 'staged', path: typeof path === 'string' ? path : '', hunk: hunk || null, selectedLines: 0, execution: record, record, state: null, reason }
  }
  unstageAll() { return this.wholeIndex(['reset'], 'Unstage all changes') }
  // 提交前总览的数据来源是**实际暂存区**：文件清单来自 git status，增删行数来自
  // git diff --cached --numstat。统计是可选的：二进制、截断或解析不出的记录明确标记
  // 「不可用」，界面据此显示对应状态，而不是编一个 0。
  async stagedOverview() {
    const state = await this.state()
    const totals = { files: 0, insertions: 0, deletions: 0, binary: 0, unavailable: 0 }
    if (!state.ok) return { ok: false, files: [], totals, record: null, reason: state.error, state }
    const stagedFiles = state.files.filter((file) => file.area === 'staged')
    if (!stagedFiles.length) return { ok: true, files: [], totals, record: null, reason: '', state }
    const record = await this.run(['diff', '--cached', '--numstat', '-z'], 'Read staged overview')
    const stats = record.ok ? parseNumstat(record.stdout) : []
    const byPath = new Map(stats.map((entry) => [entry.path, entry]))
    const files = stagedFiles.map((file) => {
      const stat = byPath.get(file.path) ?? null
      const binary = Boolean(stat?.binary)
      return {
        path: file.path,
        oldPath: file.oldPath || null,
        status: file.status,
        insertions: binary ? null : stat?.insertions ?? null,
        deletions: binary ? null : stat?.deletions ?? null,
        binary,
        statUnavailable: !binary && (!stat || !record.ok || record.outputTruncated),
      }
    })
    for (const file of files) {
      totals.files += 1
      totals.insertions += file.insertions ?? 0
      totals.deletions += file.deletions ?? 0
      if (file.binary) totals.binary += 1
      if (file.statUnavailable) totals.unavailable += 1
    }
    return {
      ok: record.ok,
      files,
      totals,
      record,
      reason: record.ok ? '' : '无法读取暂存统计。文件清单仍来自实际暂存区；诊断信息已保留在命令账本。',
      state,
    }
  }
  async commit(message) {
    if (typeof message !== 'string' || !message.trim() || message.length > 4096) return this.invalid('Create commit', 'A commit message is required.')
    const cwd = this.cwd
    // External staging can outgrow the readable status after the last UI refresh.
    const state = await this.state(cwd)
    if (!state.ok || state.operation || state.files.some(file => file.status === 'conflicted')) {
      const reason = !state.ok ? state.error : '请先处理当前 Git 操作或未合并文件。'
      return this.commands.recordRejection({ argv: ['commit'], intent: 'Create commit', cwd, source: 'user', userMessage: reason, stderr: reason })
    }
    return this.runIn(cwd, ['commit', '-m', message.trim()], 'Create commit', 'user')
  }
  branches() {
    // Ask for occupancy only. Full paths can contain newlines and belong to
    // the on-demand, NUL-delimited worktree inventory.
    // A same-name tag makes :short return "heads/topic". Strip only the
    // refs/heads/ prefix so the menu and porcelain inventory agree.
    const format = '%(refname:lstrip=2)%00%(HEAD)%00%(objectname:short)%00%(if)%(worktreepath)%(then)+%(end)'
    return this.run(['branch', '--format=' + format], 'Read local branches')
      .then(record => ({ record, branches: record.ok ? parseBranches(completeLines(record)) : [] }))
  }
  commits() {
    // Graph layout needs children before their parents even when commit dates
    // are skewed; `--topo-order` guarantees that, unlike plain date ordering.
    return this.run(['log', '--no-show-signature', `-${HISTORY_DEFAULT_LIMIT}`, '--topo-order', '--date=iso-strict', HISTORY_ROWS], 'Read recent commits').then((record) => {
      // 空仓库或尚无提交的分支是正常状态，给出中文说明而不是原始 stderr。
      const emptyHistory = !record.ok && /does not have any commits|ambiguous argument|unknown revision|fatal: .*(does not have any commits)/i.test(record.stderr || '')
      return {
        record,
        commits: record.ok ? parseCommits(completeLines(record)) : [],
        limit: HISTORY_DEFAULT_LIMIT,
        truncated: record.outputTruncated === true,
        reason: record.ok ? '' : emptyHistory ? '此仓库还没有提交记录。' : '无法读取提交历史。请刷新后重试；诊断信息已保留在命令账本。',
      }
    })
  }
  // Refs are the navigation surface of the history lens. One fixed read lists
  // all branches, remote-tracking refs and tags; HEAD needs its own symbolic and
  // commit reads because an unborn or detached HEAD has no branch row.
  async refs() {
    const [refRecord, headRefRecord, headCommitRecord, remotesRecord] = await Promise.all([
      this.run(REF_ARGV, 'Read Git refs'),
      this.run(['symbolic-ref', '-q', 'HEAD'], 'Read HEAD reference'),
      this.run(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], 'Read HEAD commit'),
      this.run(['remote'], 'List remotes for default branch aliases'),
    ])
    const refsTruncated = refRecord.outputTruncated === true
    const refs = refRecord.ok ? parseRefs(refRecord.stdout, { truncated: refsTruncated }) : []

    // `for-each-ref` omits a symbolic `refs/remotes/<remote>/HEAD` when its
    // target branch was deleted. Ask Git for each remote's default alias
    // explicitly so a dangling alias stays visible and non-navigable.
    const remotes = remotesRecord.ok
      ? remotesRecord.stdout.split(/\r?\n/).map((name) => name.trim()).filter(isRemoteName)
      : []
    const aliasRecords = await Promise.all(remotes.map((remote) =>
      this.run(['symbolic-ref', '-q', `refs/remotes/${remote}/HEAD`], 'Read remote default branch')))
    const targetResolutionRecords = []
    for (let index = 0; index < remotes.length; index += 1) {
      const record = aliasRecords[index]
      const targetRef = record.ok ? record.stdout.trim() : ''
      if (!targetRef) continue
      const fullName = `refs/remotes/${remotes[index]}/HEAD`
      let alias = refs.find((entry) => entry.fullName === fullName)
      if (!alias) {
        alias = {
          fullName,
          shortName: `${remotes[index]}/HEAD`,
          kind: 'alias',
          objectName: '',
          objectType: '',
          commit: '',
          head: false,
          annotated: false,
          status: '',
        }
        refs.push(alias)
      }
      const target = refs.find((entry) => entry.fullName === targetRef)
      alias.kind = 'alias'
      alias.targetRef = targetRef
      alias.targetShortName = shortRefName(targetRef)
      alias.commit = target?.commit || ''
      alias.status = target ? target.status || '' : ''
      if (target) continue

      // The target may simply be past the for-each-ref truncation point. A
      // ref-list miss is not proof of deletion: ask Git to resolve the exact
      // remote-tracking ref and only then decide whether the alias is dangling.
      const resolved = await this.run(
        ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`],
        'Resolve remote default branch target',
      )
      targetResolutionRecords.push(resolved)
      const commit = resolved.ok ? resolved.stdout.trim() : ''
      alias.commit = /^[0-9a-f]{40}$/i.test(commit) ? commit : ''
      alias.status = alias.commit ? '' : '目标分支不存在'
    }

    const head = buildHead({
      symbolicRef: headRefRecord.ok ? headRefRecord.stdout : '',
      headCommit: headCommitRecord.ok ? headCommitRecord.stdout : '',
      refs,
    })
    const headRead = headRefRecord.ok || headCommitRecord.ok || head.unborn
    return {
      ok: refRecord.ok && headRead,
      refs,
      head,
      truncated: refsTruncated,
      records: [refRecord, headRefRecord, headCommitRecord, remotesRecord, ...aliasRecords, ...targetResolutionRecords],
      reason: !refRecord.ok
        ? '无法读取 Git 引用。请确认仓库仍可访问后刷新；诊断信息已保留在命令账本。'
        : !headRead
          ? '无法读取当前 HEAD。请刷新后重试；诊断信息已保留在命令账本。'
          : '',
    }
  }
  // A ref can point at a commit outside the current 80/200 row window. The
  // renderer sends only the full SHA it received from refs(); the service
  // re-verifies it and reads the structured one-line summary by that ID.
  async commitBySha(hash) {
    const verified = await this.verifyHistoryCommit(hash)
    if (!verified.ok) return { ok: false, commit: null, reason: verified.reason, record: verified.record }
    const record = await this.run(
      ['show', '-s', '--no-show-signature', '--no-ext-diff', '--date=iso-strict', HISTORY_PRETTY, verified.hash],
      'Read commit by ID',
    )
    const commit = record.ok ? parseCommits(record.stdout)[0] || null : null
    return {
      ok: record.ok && Boolean(commit),
      commit,
      record,
      reason: record.ok && commit ? '' : '无法按提交 ID 读取该提交。请刷新引用后重试；诊断信息已保留在命令账本。',
    }
  }
  rejectHistoryQuery(reason, filters = {}) {
    const requested = [filters.keyword, filters.author, filters.branch, filters.filePath].filter((value) => typeof value === 'string' && value)
    const record = this.commands.recordRejection({ argv: ['log', ...requested], intent: 'Validate history query', source: 'background', cwd: this.cwd, stderr: reason, userMessage: reason })
    return { ok: false, commits: [], reason, filters: { keyword: '', author: '', branch: '', filePath: '' }, record }
  }
  async queryHistory(input) {
    const normalized = normalizeHistoryFilters(input)
    if (!normalized.ok) return this.rejectHistoryQuery(normalized.reason, input || {})
    const filters = normalized.filters
    if (!filters.keyword && !filters.author && !filters.branch && !filters.filePath) {
      const defaults = await this.commits()
      return { ok: defaults.record.ok, commits: defaults.commits, filters, limit: defaults.limit, truncated: defaults.truncated, record: defaults.record, reason: defaults.reason }
    }
    if (filters.branch) {
      const { record, branches } = await this.branches()
      if (!record.ok) return { ok: false, commits: [], reason: '无法读取本地分支。请刷新后重试；诊断信息已保留在命令账本。', filters, record }
      if (!branches.some(branch => branch.name === filters.branch)) {
        if (record.outputTruncated) return { ok: false, truncated: true, commits: [], reason: '本地分支清单已截断，无法确认所选分支。请刷新后重试。', filters, record }
        return this.rejectHistoryQuery('所选分支已不存在，请刷新分支列表后重试。', filters)
      }
    }
    if (filters.filePath) {
      const tracked = await this.run(fileArgs(['ls-files', '--error-unmatch'], [filters.filePath]), 'Verify tracked history query file')
      if (!tracked.ok) return { ok: false, commits: [], reason: '只能按当前已跟踪的文件筛选历史。请重新选择文件或清除文件条件。', filters, record: tracked }
    }
    const search = filters.keyword ? historySearch(filters.keyword) : null
    const argv = ['log', '--no-show-signature', '--topo-order', '--date=iso-strict', '--regexp-ignore-case']
    if (search) argv.push(HISTORY_PRETTY + '%x00%B%x00')
    // Let Git apply its scope first; a single extra match proves there is more.
    else argv.push(`-${HISTORY_QUERY_LIMIT + 1}`, HISTORY_ROWS)
    // Git's --author is regex-based, including email identities. Escape every
    // metacharacter so both names and emails remain literal Git-side filters.
    if (filters.author) argv.push(`--author=${escapeGitRegexLiteral(filters.author)}`)
    if (filters.branch) argv.push(`refs/heads/${filters.branch}`)
    const scopedArgs = filters.filePath ? fileArgs(argv, [filters.filePath]) : argv
    const record = await this.commands.run({ argv: scopedArgs, intent: 'Query commit history', source: 'background', cwd: this.cwd,
      ...(search && { filterStdout: search.filter, maxOutputBytes: 1024 * 1024 }) })
    const emptyHistory = !record.ok && /does not have any commits|ambiguous argument|unknown revision|fatal: .*(does not have any commits)/i.test(record.stderr || '')
    const ok = record.ok || (search?.limitReached && record.stoppedAtLimit === true && !record.timedOut)
    const commits = ok ? parseCommits(completeLines(record)) : []
    const truncated = record.outputTruncated === true || Boolean(search?.truncated) || commits.length > HISTORY_QUERY_LIMIT
    return { ok: Boolean(ok), commits: commits.slice(0, HISTORY_QUERY_LIMIT), filters, limit: HISTORY_QUERY_LIMIT, truncated, record, reason: ok ? '' : emptyHistory ? '此仓库还没有提交记录。' : '无法读取提交历史。请检查筛选条件后重试；诊断信息已保留在命令账本。' }
  }

  async verifyHistoryCommit(hash) {
    if (!isCommitHash(hash)) return { ok: false, reason: '提交 SHA 无效。', record: this.invalid('Verify history commit', 'Invalid commit SHA.') }
    const record = await this.run(['rev-parse', '--verify', `${hash}^{commit}`], 'Verify history commit')
    // 提交给用户的原因始终是中文；原始 stderr 保留在账本记录里可审计。
    return record.ok ? { ok: true, hash: record.stdout.trim(), record } : { ok: false, reason: '提交不存在或不是有效提交。', detail: record.stderr || '', record }
  }

  async commitDetail(hash) {
    const verified = await this.verifyHistoryCommit(hash)
    if (!verified.ok) return { ok: false, reason: verified.reason, record: verified.record, files: [] }
    const [detail, changed] = await Promise.all([
      // 结构化格式：完整提交说明（%B）与 作者/邮箱/时间 用分隔符隔开，
      // --shortstat 提供变更统计行；仍是一条真实命令，账本可审计。
      // --no-show-signature keeps log.showSignature=true from injecting a
      // verification line into the structured format.
      this.run(['show', '--no-show-signature', '--no-ext-diff', '--diff-merges=first-parent', '--format=%B%x1e%an%x1f%ae%x1f%aI', '--shortstat', '--find-renames', verified.hash], 'Read commit detail and statistics'),
      // -z keeps paths byte-exact under core.quotePath=true: a Chinese or
      // space-containing path cannot be confused with the status separator.
      // Parse the raw stdout, not the redacted ledger copy: a path may itself
      // contain a token-like query string. The record below still goes through
      // the normal redaction path before it is retained.
      this.commands.runCapturingOutput({
        argv: ['show', '--no-show-signature', '--no-ext-diff', '--diff-merges=first-parent', '--format=', '--name-status', '-z', '--find-renames', verified.hash],
        intent: 'Read commit changed files',
        source: 'background',
        cwd: this.cwd,
      }),
    ])
    const files = changed.record
    const changedFilesTruncated = files.ok && files.outputTruncated === true
    // A truncated -z stream must not publish a partial path list; the parser
    // also rejects an unterminated final record on its own.
    const changedFiles = files.ok && !changedFilesTruncated ? parseNameStatusZ(changed.stdout) : []
    const summary = detail.ok ? parseCommitDetail(detail.stdout) : null
    return {
      ok: detail.ok,
      hash: verified.hash,
      detail,
      files,
      changedFiles,
      changedFilesTruncated,
      summary,
      message: summary ? summary.message : '',
      subject: summary ? summary.subject : '',
      authorName: summary ? summary.authorName : '',
      authorEmail: summary ? summary.authorEmail : '',
      authoredAt: summary ? summary.authoredAt : '',
      filesChanged: summary ? summary.filesChanged : 0,
      insertions: summary ? summary.insertions : 0,
      deletions: summary ? summary.deletions : 0,
      reason: detail.ok ? '' : '无法读取提交详情。请返回提交历史后重试。',
    }
  }

  async commitDiff(hash) {
    const verified = await this.verifyHistoryCommit(hash)
    if (!verified.ok) return { ok: false, reason: verified.reason, record: verified.record }
    const record = await this.run(['show', '--no-ext-diff', '--diff-merges=first-parent', '--format=', '--find-renames', verified.hash], 'Read commit diff', 'background', undefined, undefined, 1024 * 1024)
    // Git 对二进制文件只输出英文 "Binary files … differ"；由界面替换为中文说明。
    const binary = record.ok && /^Binary files .+ differ$/m.test(record.stdout)
    return { ok: record.ok, hash: verified.hash, record, diff: record.stdout, binary, truncated: record.outputTruncated, reason: record.ok ? '' : '无法读取提交差异。请返回提交历史后重试；诊断信息已保留在命令账本。' }
  }

  async compareCommits(baseSha, targetSha) {
    const [base, target] = await Promise.all([this.verifyHistoryCommit(baseSha), this.verifyHistoryCommit(targetSha)])
    if (!base.ok || !target.ok) return { ok: false, reason: base.reason || target.reason || '比较提交无效。', suggestion: '仓库状态刷新后选中的提交可能已失效，请回到历史列表重新选择。' }
    const record = await this.run(['diff', '--no-ext-diff', '--find-renames', base.hash, target.hash], 'Compare commits', 'background', undefined, undefined, 1024 * 1024)
    const binary = record.ok && /^Binary files .+ differ$/m.test(record.stdout)
    return { ok: record.ok, base: base.hash, target: target.hash, record, diff: record.stdout, binary, truncated: record.outputTruncated, reason: record.ok ? '' : '无法比较这两个提交。请返回提交历史后重新选择；诊断信息已保留在命令账本。' }
  }

  async fileHistory(filePath) {
    if (!isPath(filePath)) return { ok: false, reason: '文件路径无效。', entries: [] }
    const tracked = await this.run(fileArgs(['ls-files', '--error-unmatch'], [filePath]), 'Verify tracked history file')
    if (!tracked.ok) return { ok: false, reason: '只能查看已跟踪文件的历史。', entries: [], record: tracked }
    const argv = fileArgs(['log', '--no-show-signature', '-50', '--follow', '--no-notes', '--no-color', '--no-ext-diff', '--no-textconv', '--diff-merges=first-parent', '--name-status', '-z', '--date=iso-strict', '--pretty=format:%H%x1f%h%x1f%P%x1f%s%x1f%an%x1f%aI%x1f%D'], [filePath])
    const { record, stdout } = await this.commands.runCapturingOutput({
      argv, cwd: this.cwd, intent: 'Read file history', source: 'background',
      env: { GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
    })
    const entries = record.ok && !record.outputTruncated ? followedEntries(stdout) : null
    return { ok: entries !== null, path: filePath, record, entries: entries || [], reason: entries ? '' : '无法读取文件历史。请返回提交详情后重试；诊断信息已保留在命令账本。' }
  }

  async fileCommitDiff(hash, filePath) {
    if (!isPath(filePath)) return { ok: false, reason: '文件路径无效。' }
    const verified = await this.verifyHistoryCommit(hash)
    if (!verified.ok) return { ok: false, reason: verified.reason }
    // 不再用 ls-files 校验当前 HEAD 是否跟踪该文件：删除文件的提交里，
    // 文件已从当前工作区消失，但该提交中的 Diff 仍然真实存在。
    const argv = fileArgs(['show', '--no-ext-diff', '--diff-merges=first-parent', '--format=', verified.hash], [filePath])
    const record = await this.run(argv, 'Read historical file diff', 'background', undefined, undefined, 1024 * 1024)
    const binary = record.ok && /^Binary files .+ differ$/m.test(record.stdout)
    return { ok: record.ok, hash: verified.hash, path: filePath, record, diff: record.stdout, binary, truncated: record.outputTruncated, reason: record.ok ? '' : '无法读取文件历史差异。请返回文件历史后重试；诊断信息已保留在命令账本。' }
  }

  blameTooLarge(fields) {
    return {
      ok: false,
      tooLarge: true,
      binary: false,
      reason: '文件超过逐行历史首版的读取上限，未读取完整内容。',
      limit: { bytes: BLAME_MAX_FILE_BYTES, lines: BLAME_MAX_LINES },
      ...fields,
    }
  }

  // Blame reads one immutable file version, `<commit>:<path>`. The worktree is
  // never consulted, so an uncommitted edit cannot leak into the result.
  async fileBlame(hash, filePath) {
    if (!isRepositoryRelativePath(filePath)) return { ok: false, reason: '文件路径必须是当前仓库中的相对路径。', path: filePath || '' }
    const verified = await this.verifyHistoryCommit(hash)
    if (!verified.ok) return { ok: false, reason: verified.reason, record: verified.record, hash: verified.hash || '', path: filePath }
    const target = `${verified.hash}:${filePath}`
    // Resolve the exact tree entry first: this rejects a path that does not
    // exist in the selected commit and reports the real blob size before any
    // content is read.
    const info = await this.commands.runCapturingOutput({
      argv: ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
      intent: 'Verify historical file',
      source: 'background',
      cwd: this.cwd,
      input: `${target}\n`,
      retainOutput: false,
      maxOutputBytes: 4096,
    })
    const object = parseBlameObjectInfo(info.stdout)
    if (object.ok === false) return { ok: false, reason: object.reason, record: info.record, hash: verified.hash, path: filePath }
    if (object.type !== 'blob') return { ok: false, reason: '所选路径在该提交中不是文件。', record: info.record, hash: verified.hash, path: filePath }
    if (object.size > BLAME_MAX_FILE_BYTES) return this.blameTooLarge({ record: info.record, hash: verified.hash, path: filePath, bytes: object.size, lineCount: null })

    // Read the version once for binary detection and the line limit. It stays
    // local; neither the blob nor the blame rows are retained in the ledger.
    const blob = await this.commands.runCapturingOutput({
      argv: ['cat-file', 'blob', target],
      intent: 'Read historical file header',
      source: 'background',
      cwd: this.cwd,
      retainOutput: false,
      maxOutputBytes: BLAME_MAX_FILE_BYTES + 1,
    })
    if (!blob.record.ok) return { ok: false, reason: '无法读取该提交中的文件内容。请确认文件仍可访问后重试。', record: blob.record, hash: verified.hash, path: filePath }
    if (blob.record.outputTruncated) return this.blameTooLarge({ record: blob.record, hash: verified.hash, path: filePath, bytes: object.size, lineCount: null })
    if (blob.stdout.includes('\0')) return { ok: false, binary: true, reason: '这是二进制文件，Git 无法提供可读的逐行历史。', record: blob.record, hash: verified.hash, path: filePath }
    const lineCount = countBlameLines(blob.stdout)
    if (lineCount > BLAME_MAX_LINES) return this.blameTooLarge({ record: blob.record, hash: verified.hash, path: filePath, bytes: object.size, lineCount })

    const blame = await this.commands.runCapturingOutput({
      // Fixed arguments: no revision from this read may be replaced by WORKTREE
      // or the current branch, `--` keeps the path from becoming an option, and
      // --no-textconv keeps a repository's textconv driver (and its cache notes)
      // out of the attribution/body shown as the historical file version.
      argv: ['blame', '--no-textconv', '--root', '--porcelain', verified.hash, '--', filePath],
      intent: 'Read file blame',
      source: 'background',
      cwd: this.cwd,
      retainOutput: false,
      maxOutputBytes: BLAME_MAX_OUTPUT_BYTES,
    })
    if (!blame.record.ok) return { ok: false, reason: '无法读取逐行历史。请返回提交详情后重试。', record: blame.record, hash: verified.hash, path: filePath }
    if (blame.record.outputTruncated) return this.blameTooLarge({ record: blame.record, hash: verified.hash, path: filePath, bytes: object.size, lineCount })
    const parsed = parseBlamePorcelain(blame.stdout, { maxLines: BLAME_MAX_LINES })
    if (parsed.ok === false) return { ok: false, reason: parsed.reason, tooLarge: parsed.tooLarge === true, binary: false, record: blame.record, hash: verified.hash, path: filePath, limit: { bytes: BLAME_MAX_FILE_BYTES, lines: BLAME_MAX_LINES } }
    if (parsed.lines.length !== lineCount) return { ok: false, reason: '逐行历史与文件行数不一致，请刷新后重试。', record: blame.record, hash: verified.hash, path: filePath }
    return {
      ok: true,
      hash: verified.hash,
      path: filePath,
      lineCount,
      lines: parsed.lines,
      binary: false,
      truncated: false,
      limit: { bytes: BLAME_MAX_FILE_BYTES, lines: BLAME_MAX_LINES },
      record: blame.record,
    }
  }

  async remoteOverview() {
    // Preview and execution always re-read local state, including the complete
    // file list for pull protection. The sidebar already has it from repo:state.
    return this.remoteSummary(await this.state())
  }

  async remoteSummary(state = null) {
    // 一次 `git remote -v` 同时给出名称与地址：列表与「编辑地址」都用同一份读取结果。
    const details = await this.remotesDetailed()
    const remotesRecord = details.record
    const remotes = details.remotes.map((entry) => entry.name).filter(isRemoteName)
    const remoteDetails = details.remotes
    if (!details.ok) return { ok: false, state, remotes: [], details: [], reason: '无法读取远程仓库配置。', suggestion: '确认仓库仍可访问后刷新；诊断信息已保留在命令账本。', records: [remotesRecord] }
    if (!remotes.length) return { ok: true, state, remotes, details: [], upstream: null, remote: null, ahead: 0, behind: 0, reason: '此仓库尚未配置远程仓库。', suggestion: '添加远程仓库后即可获取远程更新；为当前分支设置上游分支后可推送和拉取。', records: [remotesRecord] }

    const upstreamRecord = await this.run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], 'Read branch upstream')
    const upstream = upstreamRecord.ok ? parseUpstream(upstreamRecord.stdout) : null
    const remoteName = upstream?.remote || remotes[0]
    const remote = remoteDetails.find((entry) => entry.name === remoteName) || { name: remoteName, url: '' }
    if (!upstream) return { ok: true, state, remotes, details: remoteDetails, remote, upstream: null, ahead: 0, behind: 0, reason: '当前分支尚未配置上游分支。', suggestion: '设置上游分支后即可查看领先与落后状态，并安全推送或拉取。', records: [remotesRecord, upstreamRecord] }

    const countRecord = await this.run(['rev-list', '--left-right', '--count', '@{upstream}...HEAD'], 'Read ahead and behind counts')
    const counts = countRecord.ok ? parseAheadBehind(countRecord.stdout) : null
    if (!counts) return { ok: false, state, remotes, details: remoteDetails, remote, upstream, ahead: 0, behind: 0, reason: '无法读取远程同步状态。', suggestion: '先获取远程更新后重试；诊断信息已保留在命令账本。', records: [remotesRecord, upstreamRecord, countRecord] }
    return { ok: true, state, remotes, details: remoteDetails, remote, upstream, ...counts, reason: '', suggestion: '', records: [remotesRecord, upstreamRecord, countRecord] }
  }

  async prepareRemote(kind, operationId) {
    const overview = await this.remoteOverview()
    const remote = overview.remote?.name
    if (!overview.ok && kind !== 'fetch') return { ok: false, blocked: true, reason: overview.reason, overview, plan: null }
    if (!remote) return { ok: false, blocked: true, reason: overview.reason || '没有可用的远程仓库。', overview, plan: null }
    if (kind === 'fetch') return { ok: true, blocked: false, kind, remote, overview, plan: this.plan(['fetch', remote], 'Fetch remote', operationId) }
    if (!overview.upstream || !overview.state.branch || overview.state.branch === 'DETACHED HEAD') return { ok: false, blocked: true, reason: overview.reason || '当前分支没有可用的上游分支。', overview, plan: null }
    if (kind === 'push') {
      if (overview.ahead <= 0) return { ok: false, blocked: true, reason: '当前分支没有领先于上游分支的提交，因此没有可安全推送的内容。', overview, plan: null }
      return { ok: true, blocked: false, kind, remote, overview, plan: this.plan(['push', remote, `${overview.state.branch}:${overview.upstream.branch}`], 'Push branch safely', operationId) }
    }
    if (kind === 'pull') {
      if (overview.behind <= 0) return { ok: false, blocked: true, reason: '当前分支没有落后于上游分支的提交，因此无需拉取。', overview, plan: null }
      if (overview.state.files.length) return { ok: false, blocked: true, reason: '工作区存在未提交或未暂存的变更。GitGlass 不会自动 stash、丢弃或覆盖它们。', overview, plan: null }
      const fastForward = await this.run(['merge-base', '--is-ancestor', 'HEAD', '@{upstream}'], 'Check fast-forward safety')
      if (!fastForward.ok) return { ok: false, blocked: true, reason: '本地历史无法安全 fast-forward 到上游分支；GitGlass 不会自动合并或变基。', overview, plan: null, fastForward }
      return { ok: true, blocked: false, kind, remote, overview, plan: this.plan(['pull', '--ff-only', remote, overview.upstream.branch], 'Pull with fast-forward only', operationId) }
    }
    return { ok: false, blocked: true, reason: '不支持的远程操作。', overview, plan: null }
  }

  async executeRemote(kind, operationId) {
    const prepared = await this.prepareRemote(kind, operationId)
    if (!prepared.ok) return { execution: null, ...prepared }
    // fetch/push/pull talk to a remote: allow a longer deadline than local reads, and
    // scrub any URL Git echoes back with the shared remote redaction rules.
    const execution = await this.run(prepared.plan.argv, prepared.plan.intent, 'user', prepared.plan.operationId, redactCloneOutput, null, NETWORK_TIMEOUT_MS)
    return { execution, ...prepared, overview: await this.remoteOverview() }
  }

  async prepareSwitch(branch, create = false, operationId) {
    if (!isBranchInput(branch)) return { ok: false, blocked: true, reason: '分支名无效。', plan: null }
    // Git is the authority for ref syntax. `--branch` consumes exactly one
    // argv entry, so the branch name remains data instead of shell text.
    const validation = await this.run(['check-ref-format', '--branch', branch], 'Validate branch name')
    if (!validation.ok) return { ok: false, blocked: true, reason: '分支名不符合 Git ref 规则。', plan: null, validation }
    const state = await this.state()
    if (!state.ok) return { ok: false, blocked: true, reason: state.error, plan: null }
    if (state.files.length) return { ok: false, blocked: true, reason: '工作区存在未提交或未暂存的变更。GitGlass 不会自动 stash、丢弃或覆盖它们。', plan: null, state }
    const argv = create ? ['switch', '-c', branch] : ['switch', branch]
    return { ok: true, blocked: false, plan: this.plan(argv, create ? 'Create and switch branch' : 'Switch branch', operationId), state }
  }
  async executeSwitch(branch, create = false, operationId) {
    const prepared = await this.prepareSwitch(branch, create, operationId)
    if (!prepared.ok) return { execution: null, ...prepared }
    // A plan stores Git arguments (not a shell command and not the executable).
    // Execute the exact reviewed argv without dropping its first argument.
    // When execution is invoked without an explicit reviewed plan (for example
    // by an internal caller), retain the operation ID generated by this plan.
    const execution = await this.run(prepared.plan.argv, prepared.plan.intent, 'user', prepared.plan.operationId)
    return { execution, ...prepared, state: await this.state() }
  }

  async prepareDiscard(path, operationId) {
    if (!isPath(path)) return { ok: false, blocked: true, reason: '文件路径无效。', plan: null }
    const state = await this.state()
    if (!state.ok) return { ok: false, blocked: true, reason: state.error, plan: null, state }
    const matching = state.files.filter((file) => file.path === path)
    if (matching.some(file => file.status === 'conflicted')) return { ok: false, blocked: true, reason: REASON_UNMERGED, plan: null, state }
    if (!matching.some((file) => file.area === 'unstaged')) return { ok: false, blocked: true, reason: '只能丢弃当前未暂存的单个文件。', plan: null, state }
    if (matching.some((file) => file.area === 'staged')) return { ok: false, blocked: true, reason: '该文件包含已暂存内容，不能直接丢弃未暂存改动。', plan: null, state }
    const tracked = await this.run(fileArgs(['ls-files', '--error-unmatch'], [path]), 'Check tracked file for discard')
    if (!tracked.ok) return { ok: false, blocked: true, reason: '未跟踪文件不会被 GitGlass 删除或丢弃。', plan: null, state, tracked }
    const diff = this.conflictPaths.has(path) || state.operation
      ? (await this.readPatch('unstaged', path, 'Read discard diff summary')).record
      : await this.run(fileArgs(['diff'], [path]), 'Read discard diff summary')
    if (!diff.ok || !diff.stdout) return { ok: false, blocked: true, reason: '没有可丢弃的未暂存文本差异。', plan: null, state, diff }
    return { ok: true, blocked: false, kind: 'discard', path, diff: diff.stdout, state, plan: this.plan(fileArgs(['restore', '--worktree'], [path]), 'Discard unstaged file changes', operationId) }
  }

  async executeDiscard(path, operationId) {
    const prepared = await this.prepareDiscard(path, operationId)
    if (!prepared.ok) return { execution: null, ...prepared }
    const execution = await this.run(prepared.plan.argv, prepared.plan.intent, 'user', prepared.plan.operationId)
    return { execution, ...prepared, state: await this.state() }
  }

  async prepareDeleteMergedBranch(branch, operationId) {
    if (!isBranchInput(branch)) return { ok: false, blocked: true, reason: '分支名无效。', plan: null }
    const validation = await this.run(['check-ref-format', '--branch', branch], 'Validate branch name for deletion')
    if (!validation.ok) return { ok: false, blocked: true, reason: '分支名不符合 Git ref 规则。', plan: null, validation }
    const state = await this.state()
    if (!state.ok) return { ok: false, blocked: true, reason: state.error, plan: null, state }
    if (state.branch === branch) return { ok: false, blocked: true, reason: '不能删除当前分支。', plan: null, state }
    const exists = await this.run(['branch', '--list', '--format=%(refname:short)', branch], 'Check local branch exists')
    if (!exists.ok || !exists.stdout.split(/\r?\n/).map((name) => name.trim()).includes(branch)) return { ok: false, blocked: true, reason: '本地分支不存在。', plan: null, state, exists }
    const merged = await this.run(['merge-base', '--is-ancestor', branch, 'HEAD'], 'Check branch merged into current HEAD')
    if (!merged.ok) return { ok: false, blocked: true, reason: '该分支尚未合并。GitGlass 不会使用 -D 强制删除。', plan: null, state, merged }
    return { ok: true, blocked: false, kind: 'delete-merged-branch', branch, state, plan: this.plan(['branch', '-d', branch], 'Delete merged local branch', operationId) }
  }

  async executeDeleteMergedBranch(branch, operationId) {
    const prepared = await this.prepareDeleteMergedBranch(branch, operationId)
    if (!prepared.ok) return { execution: null, ...prepared }
    const execution = await this.run(prepared.plan.argv, prepared.plan.intent, 'user', prepared.plan.operationId)
    return { execution, ...prepared, state: await this.state() }
  }

  reflog() {
    return this.run(['reflog', '-20', '--date=iso', '--pretty=format:%H%x1f%h%x1f%gd%x1f%gs'], 'Read recovery reflog').then((record) => ({ record, entries: record.ok ? parseReflog(record.stdout) : [], reason: record.ok ? '' : '无法读取恢复记录。请刷新后重试；诊断信息已保留在命令账本。' }))
  }

  async prepareRescueBranch(hash, suggestedBranch, operationId) {
    if (!isCommitHash(hash)) return { ok: false, blocked: true, reason: '目标提交 SHA 无效。', plan: null }
    const branch = typeof suggestedBranch === 'string' && suggestedBranch ? suggestedBranch : rescueBranchName(new Date().toISOString(), hash.slice(0, 7))
    if (!isBranchInput(branch)) return { ok: false, blocked: true, reason: '救援分支名无效。', plan: null }
    const validation = await this.run(['check-ref-format', '--branch', branch], 'Validate rescue branch name')
    if (!validation.ok) return { ok: false, blocked: true, reason: '救援分支名不符合 Git ref 规则。', plan: null, validation }
    const commit = await this.run(['rev-parse', '--verify', `${hash}^{commit}`], 'Verify rescue commit')
    if (!commit.ok) return { ok: false, blocked: true, reason: '目标提交不存在或不是可保存的提交。', plan: null, commit }
    const exists = await this.run(['branch', '--list', '--format=%(refname:short)', branch], 'Check rescue branch does not exist')
    if (!exists.ok || exists.stdout.split(/\r?\n/).map((name) => name.trim()).includes(branch)) return { ok: false, blocked: true, reason: '目标救援分支已存在；GitGlass 不会覆盖已有分支。', plan: null, exists }
    return { ok: true, blocked: false, kind: 'rescue-branch', hash: commit.stdout.trim(), branch, plan: this.plan(['branch', branch, commit.stdout.trim()], 'Create reflog rescue branch', operationId) }
  }

  async executeRescueBranch(hash, branch, operationId) {
    const prepared = await this.prepareRescueBranch(hash, branch, operationId)
    if (!prepared.ok) return { execution: null, ...prepared }
    const execution = await this.run(prepared.plan.argv, prepared.plan.intent, 'user', prepared.plan.operationId)
    return { execution, ...prepared, state: await this.state() }
  }

  // ---------------------------------------------------------------- 远程与上游
  //
  // 远程配置、远程跟踪分支的检出、上游设置与首次推送都属于「先预览、再执行」：
  // 计划里的 argv 是唯一会执行的命令，执行前重新读取仓库与远程配置，任何一项与
  // 预览时不一致就拒绝执行（用户改过配置、切过仓库、别人动过 remote）。

  /** `git remote -v` 的解析：每个远程一行 fetch 地址，外加全部 push 地址（同样脱敏）。 */
  async remotesDetailed() {
    const record = await this.run(['remote', '-v'], 'Read remote configuration', 'background', undefined, redactCloneOutput)
    const remotes = []
    const pushUrls = new Map()
    if (record.ok) {
      for (const line of record.stdout.split(/\r?\n/)) {
        const match = /^(\S+)\s+(.+?)\s+\((fetch|push)\)$/.exec(line.trim())
        if (!match) continue
        const url = redactCloneSource(match[2])
        if (match[3] === 'fetch') remotes.push({ name: match[1], url })
        else pushUrls.set(match[1], [...(pushUrls.get(match[1]) || []), url])
      }
    }
    for (const remote of remotes) remote.pushUrls = pushUrls.get(remote.name) || []
    return { ok: record.ok, remotes, truncated: record.outputTruncated === true, record }
  }

  /**
   * 远程配置的内部版本：对 `git config --get-regexp '^remote\.'` 的**原始**输出取摘要。
   *
   * 计划是否过期由这份摘要判断，而不是界面上那份脱敏地址——只改地址里的凭据（界面上
   * 全部显示为 `<redacted>`）也必须让旧计划失效。原始输出只在这里取哈希，不保留、不外传。
   */
  async remoteConfigDigest() {
    const { record, stdout } = await this.commands.runCapturingOutput({
      argv: ['config', '--get-regexp', '^remote\\.'],
      intent: 'Read remote configuration version',
      source: 'background',
      cwd: this.cwd,
      // 账本只留执行元数据：原始配置在这里取哈希后立刻丢弃，记录里 stdout/stderr 为空。
      retainOutput: false,
    })
    // 没有任何 remote.* 键时 `git config --get-regexp` 退出码是 1：那也是一个有效版本。
    const known = record.exitCode === 0 || record.exitCode === 1
    const digest = createHash('sha256').update(known ? stdout : '', 'utf8').digest('hex')
    // 被截断的读取不能被当成“完整配置的版本”：拿部分内容算出来的哈希会让外部修改
    // 看起来像没变，所以这里明确返回 ok: false。
    const truncated = record.outputTruncated === true
    return { ok: known && !truncated, digest, truncated, record }
  }

  /** 某个远程实际会用到的 push 地址（配置了多个时全部返回）。 */
  async pushUrlsFor(remote) {
    const record = await this.run(['remote', 'get-url', '--push', '--all', remote], 'Read remote push URL', 'background', undefined, redactCloneOutput)
    const urls = record.ok
      ? record.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((url) => redactCloneSource(url))
      : []
    return { ok: record.ok && record.outputTruncated !== true, urls, truncated: record.outputTruncated === true, record }
  }

  /** 远程跟踪分支：完整引用 + 短名 + 远程名 + 分支名 + 短提交 ID。 */
  async remoteBranches() {
    const record = await this.run(['branch', '--remotes', '--format=%(refname)%00%(refname:short)%00%(objectname:short)'], 'Read remote-tracking branches')
    const branches = record.ok
      ? record.stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [full, short, hash] = line.split('\0')
            const slash = String(short || '').indexOf('/')
            return { full, short, hash, remote: slash === -1 ? '' : short.slice(0, slash), branch: slash === -1 ? '' : short.slice(slash + 1) }
          })
          // `origin/HEAD` 是符号引用，不是可以检出的分支。
          .filter((entry) => entry.full && entry.branch && entry.branch !== 'HEAD')
      : []
    return { record, branches, reason: record.ok ? '' : '无法读取远程跟踪分支。请刷新后重试；诊断信息已保留在命令账本。' }
  }

  /** 远程配置的预览：只校验与规划，绝不执行。 */
  async prepareRemoteConfig(kind, request, operationId) {
    if (kind !== 'add' && kind !== 'set-url') return { ok: false, blocked: true, reason: '不支持的远程配置操作。', plan: null }
    const name = typeof request?.name === 'string' ? request.name.trim() : ''
    const url = typeof request?.url === 'string' ? request.url.trim() : ''
    if (!isRemoteName(name) || name === 'HEAD') return { ok: false, blocked: true, reason: '远程名称无效：请以字母或数字开头，只使用字母、数字、点、下划线和连字符。', plan: null }
    const address = classifyCloneSource(url)
    if (!address.ok) return { ok: false, blocked: true, reason: address.reason, plan: null }
    const state = await this.state()
    if (!state.ok) return { ok: false, blocked: true, reason: state.error, plan: null, state }
    const details = await this.remotesDetailed()
    if (!details.ok) return { ok: false, blocked: true, reason: '无法读取远程配置，请刷新后重试。', plan: null, state }
    if (details.truncated) return { ok: false, blocked: true, reason: TRUNCATED_REMOTES, plan: null, state, remotes: details.remotes }
    const existing = details.remotes.find((entry) => entry.name === name)
    if (kind === 'add' && existing) {
      return { ok: false, blocked: true, reason: `远程「${name}」已存在。请换一个名称，或编辑现有远程的地址。`, plan: null, state, remotes: details.remotes }
    }
    if (kind === 'set-url' && !existing) {
      return { ok: false, blocked: true, reason: `远程「${name}」不存在。请先添加，或刷新后重试。`, plan: null, state, remotes: details.remotes }
    }
    const argv = kind === 'add' ? ['remote', 'add', name, address.value] : ['remote', 'set-url', name, address.value]
    const plan = this.plan(argv, kind === 'add' ? 'Add remote' : 'Edit remote URL', operationId)
    // 过期判断只用主进程内部的配置版本：界面与账本里的地址是脱敏的，凭据部分的变化
    // 在界面上看不出来，但它同样会让旧计划失效。
    const version = await this.remoteConfigDigest()
    if (!version.ok) return { ok: false, blocked: true, reason: version.truncated ? TRUNCATED_CONFIG_VERSION : '无法读取远程配置版本，请刷新后重试。', plan: null, state }
    const snapshot = { repo: this.cwd, configDigest: version.digest }
    this.rememberPreview(plan.operationId, { family: 'remote-config', kind, name, argv: plan.argv, intent: plan.intent, snapshot })
    return {
      ok: true,
      blocked: false,
      kind,
      name,
      url: address.value,
      urlDisplay: address.display,
      previousUrl: existing?.url || '',
      snapshot,
      state,
      remotes: details.remotes,
      plan,
    }
  }

  /** 执行远程配置：取出预览时记下的 argv，复核仓库与配置版本后才运行。 */
  async executeRemoteConfig(kind, request, operationId) {
    const preview = this.takePreview(operationId, 'remote-config')
    if (!preview || preview.kind !== kind) return { execution: null, ok: false, blocked: true, reason: PREVIEW_EXPIRED }
    const version = await this.remoteConfigDigest()
    if (version.truncated) {
      return { execution: null, ok: false, blocked: true, reason: TRUNCATED_CONFIG_VERSION, overview: await this.remoteOverview() }
    }
    const unchanged = version.ok && preview.snapshot.repo === this.cwd && version.digest === preview.snapshot.configDigest
    if (!unchanged) {
      return { execution: null, ok: false, blocked: true, reason: STALE_REPOSITORY, overview: await this.remoteOverview() }
    }
    const execution = await this.run(preview.argv, preview.intent, 'user', operationId, redactCloneOutput)
    const details = await this.remotesDetailed()
    return {
      execution,
      ok: execution.ok,
      kind,
      name: preview.name,
      remotes: details.remotes,
      overview: await this.remoteOverview(),
      reason: execution.ok ? '' : 'Git 返回了失败，请查看命令账本中的真实命令与错误输出。',
    }
  }

  /** 检出远程跟踪分支：本地同名、工作区有改动、名称非法都在这里阻断。 */
  async prepareCheckoutRemote(remoteBranch, localName, operationId) {
    if (!isBranchInput(remoteBranch)) return { ok: false, blocked: true, reason: '请选择一个远程跟踪分支。', plan: null }
    const remoteList = await this.remoteBranches()
    if (!remoteList.record.ok) return { ok: false, blocked: true, reason: remoteList.reason, plan: null }
    const target = remoteList.branches.find((entry) => entry.full === remoteBranch || entry.short === remoteBranch)
    if (!target) return { ok: false, blocked: true, reason: '所选远程跟踪分支已不存在，请刷新后重试。', plan: null }
    const name = typeof localName === 'string' && localName.trim() ? localName.trim() : target.branch
    if (!isBranchInput(name)) return { ok: false, blocked: true, reason: '本地分支名无效。', plan: null }
    const validation = await this.run(['check-ref-format', '--branch', name], 'Validate local branch name')
    if (!validation.ok) return { ok: false, blocked: true, reason: '本地分支名不符合 Git ref 规则。', plan: null, validation }
    const state = await this.state()
    if (!state.ok) return { ok: false, blocked: true, reason: state.error, plan: null, state }
    if (state.files.length) return { ok: false, blocked: true, reason: '工作区存在未提交或未暂存的变更。GitGlass 不会自动 stash、丢弃或覆盖它们。', plan: null, state }
    const locals = await this.branches()
    if (locals.branches.some((entry) => entry.name === name)) {
      return { ok: false, blocked: true, reason: `本地已存在同名分支「${name}」。请换一个本地分支名，或先切换到该分支再设置上游。`, plan: null, state, remotes: remoteList.branches }
    }
    const plan = this.plan(['switch', '--track', '-c', name, target.short], 'Check out remote-tracking branch', operationId)
    const snapshot = { repo: this.cwd, remoteBranch: target.full, head: state.branch, local: name }
    this.rememberPreview(plan.operationId, { family: 'remote-checkout', argv: plan.argv, intent: plan.intent, snapshot, remoteBranch: target.full })
    return {
      ok: true,
      blocked: false,
      kind: 'checkout',
      remote: target.remote,
      remoteBranch: target.full,
      remoteBranchShort: target.short,
      branch: target.branch,
      local: name,
      snapshot,
      state,
      plan,
    }
  }

  async executeCheckoutRemote(remoteBranch, localName, operationId) {
    const preview = this.takePreview(operationId, 'remote-checkout')
    if (!preview) return { execution: null, ok: false, blocked: true, reason: PREVIEW_EXPIRED }
    const state = await this.state()
    const remoteList = await this.remoteBranches()
    const target = remoteList.branches.find((entry) => entry.full === preview.snapshot.remoteBranch)
    const locals = await this.branches()
    const problems = []
    if (!state.ok) problems.push(state.error)
    else if (preview.snapshot.repo !== this.cwd || state.branch !== preview.snapshot.head) problems.push(STALE_BRANCH)
    else if (state.files.length) problems.push('工作区存在未提交或未暂存的变更。GitGlass 不会自动 stash、丢弃或覆盖它们。')
    if (!target) problems.push('所选远程跟踪分支已不存在，请刷新后重试。')
    if (locals.branches.some((entry) => entry.name === preview.snapshot.local)) problems.push(`本地已存在同名分支「${preview.snapshot.local}」。请换一个本地分支名，或先切换到该分支再设置上游。`)
    if (problems.length) {
      return { execution: null, ok: false, blocked: true, reason: problems[0], state, remoteBranches: remoteList.branches }
    }
    const execution = await this.run(preview.argv, preview.intent, 'user', operationId)
    return {
      execution,
      ok: execution.ok,
      kind: 'checkout',
      local: preview.snapshot.local,
      remoteBranch: preview.snapshot.remoteBranch,
      state: await this.state(),
      branches: (await this.branches()).branches,
      remoteBranches: (await this.remoteBranches()).branches,
      reason: execution.ok ? '' : 'Git 返回了失败，请查看命令账本中的真实命令与错误输出。',
    }
  }

  /** 为当前分支设置上游：目标必须是远程跟踪引用，DETACHED HEAD 不能设置。 */
  async prepareSetUpstream(remoteBranch, operationId) {
    if (!isBranchInput(remoteBranch)) return { ok: false, blocked: true, reason: '请选择一个远程跟踪分支作为上游。', plan: null }
    const state = await this.state()
    if (!state.ok) return { ok: false, blocked: true, reason: state.error, plan: null, state }
    if (!state.branch || state.branch === 'DETACHED HEAD') return { ok: false, blocked: true, reason: '当前处于分离头指针状态，没有可设置上游的本地分支。', plan: null, state }
    const remoteList = await this.remoteBranches()
    if (!remoteList.record.ok) return { ok: false, blocked: true, reason: remoteList.reason, plan: null, state }
    const target = remoteList.branches.find((entry) => entry.full === remoteBranch || entry.short === remoteBranch)
    if (!target) return { ok: false, blocked: true, reason: '所选远程跟踪分支已不存在，请刷新后重试。', plan: null, state }
    const plan = this.plan(['branch', '--set-upstream-to', target.short, state.branch], 'Set branch upstream', operationId)
    const snapshot = { repo: this.cwd, branch: state.branch, remoteBranch: target.full }
    this.rememberPreview(plan.operationId, { family: 'set-upstream', argv: plan.argv, intent: plan.intent, snapshot, remoteBranch: target.full })
    return {
      ok: true,
      blocked: false,
      kind: 'set-upstream',
      branch: state.branch,
      remote: target.remote,
      remoteBranch: target.full,
      remoteBranchShort: target.short,
      snapshot,
      state,
      plan,
    }
  }

  async executeSetUpstream(remoteBranch, operationId) {
    const preview = this.takePreview(operationId, 'set-upstream')
    if (!preview) return { execution: null, ok: false, blocked: true, reason: PREVIEW_EXPIRED }
    const state = await this.state()
    const remoteList = await this.remoteBranches()
    const target = remoteList.branches.find((entry) => entry.full === preview.snapshot.remoteBranch)
    if (!state.ok) return { execution: null, ok: false, blocked: true, reason: state.error, state }
    if (preview.snapshot.repo !== this.cwd || state.branch !== preview.snapshot.branch) {
      return { execution: null, ok: false, blocked: true, reason: '当前分支在预览后发生了变化，请重新预览再执行。', state }
    }
    if (!target) return { execution: null, ok: false, blocked: true, reason: '所选远程跟踪分支已不存在，请刷新后重试。', state }
    const execution = await this.run(preview.argv, preview.intent, 'user', operationId)
    // 上游以 Git 实际保存的跟踪关系为准，不用计划里的值回填。
    const upstreamRecord = await this.run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], 'Read branch upstream')
    return {
      execution,
      ok: execution.ok,
      kind: 'set-upstream',
      branch: preview.snapshot.branch,
      remoteBranch: preview.snapshot.remoteBranch,
      upstream: upstreamRecord.ok ? parseUpstream(upstreamRecord.stdout) : null,
      state: await this.state(),
      reason: execution.ok ? '' : 'Git 返回了失败，请查看命令账本中的真实命令与错误输出。',
    }
  }

  /** 第一次推送并设置上游：预览里写清本地分支、实际推送目标与目标 refs/heads/…。 */
  async prepareFirstPush(request, operationId) {
    const state = await this.state()
    if (!state.ok) return { ok: false, blocked: true, reason: state.error, plan: null, state }
    if (!state.branch || state.branch === 'DETACHED HEAD') return { ok: false, blocked: true, reason: '当前处于分离头指针状态，没有可推送的本地分支。', plan: null, state }
    const remoteList = await this.remotesDetailed()
    if (!remoteList.ok) return { ok: false, blocked: true, reason: '无法读取远程配置，请刷新后重试。', plan: null, state }
    if (remoteList.truncated) return { ok: false, blocked: true, reason: TRUNCATED_REMOTES, plan: null, state, remotes: remoteList.remotes }
    const remote = typeof request?.remote === 'string' && request.remote ? request.remote : remoteList.remotes[0]?.name || ''
    if (!isRemoteName(remote)) return { ok: false, blocked: true, reason: '请选择一个远程仓库。', plan: null, state, remotes: remoteList.remotes }
    const remoteEntry = remoteList.remotes.find((entry) => entry.name === remote)
    if (!remoteEntry) return { ok: false, blocked: true, reason: `远程「${remote}」不存在，请刷新后重试。`, plan: null, state, remotes: remoteList.remotes }
    const requestedBranch = typeof request?.remoteBranch === 'string' && request.remoteBranch.trim() ? request.remoteBranch.trim() : state.branch
    if (!isBranchInput(requestedBranch)) return { ok: false, blocked: true, reason: '远程分支名无效。', plan: null, state, remotes: remoteList.remotes }
    const validation = await this.run(['check-ref-format', '--branch', requestedBranch], 'Validate remote branch name')
    if (!validation.ok) return { ok: false, blocked: true, reason: '远程分支名不符合 Git ref 规则。', plan: null, state, remotes: remoteList.remotes, validation }
    const targetRef = `refs/heads/${requestedBranch}`
    const head = await this.run(['rev-parse', '--verify', '--quiet', 'HEAD'], 'Read local HEAD for first push')
    if (!head.ok) return { ok: false, blocked: true, reason: '当前分支还没有提交，无法推送。', plan: null, state, remotes: remoteList.remotes }
    // 预览必须写清实际会用到的 push 地址（`remote.<name>.pushurl` 可能与 fetch 地址不同）。
    const pushUrls = await this.pushUrlsFor(remote)
    // 被截断的读取不能当作“只有一个地址”或“完整列表”：直接阻断，不生成计划。
    if (pushUrls.truncated) return { ok: false, blocked: true, reason: TRUNCATED_PUSH_URLS, plan: null, pushUrls: pushUrls.urls, state, remotes: remoteList.remotes }
    if (!pushUrls.ok || !pushUrls.urls.length) return { ok: false, blocked: true, reason: '无法读取该远程的推送地址，请刷新后重试。', plan: null, state, remotes: remoteList.remotes }
    // v0.6.10 Beta 的首次推送只支持单一 push 地址：配置了多个时把地址列出来、说明限制，
    // 并且不生成计划（界面因此没有确认入口），一条命令都不执行。
    if (pushUrls.urls.length > 1) {
      return {
        ok: false,
        blocked: true,
        kind: 'first-push',
        reason: `该远程配置了 ${pushUrls.urls.length} 个推送地址。v0.6.10 Beta 的首次推送只支持一个 push 地址：请先在 Git 配置中只保留一个，或使用终端推送。`,
        plan: null,
        pushUrls: pushUrls.urls,
        branch: state.branch,
        remote,
        targetRef,
        state,
        remotes: remoteList.remotes,
      }
    }
    const version = await this.remoteConfigDigest()
    if (!version.ok) return { ok: false, blocked: true, reason: '无法读取远程配置版本，请刷新后重试。', plan: null, state, remotes: remoteList.remotes }
    // 源与目标都是完整引用：同名标签不会被当成要推的分支；`--no-follow-tags` 显式关掉
    // `push.followTags`（它会顺带把注解标签推上去）。
    const sourceRef = `refs/heads/${state.branch}`
    const plan = this.plan(
      ['push', '--set-upstream', '--no-follow-tags', remote, `${sourceRef}:${targetRef}`],
      'Push branch and set upstream',
      operationId,
    )
    const snapshot = { repo: this.cwd, branch: state.branch, remote, targetRef, sourceRef, pushUrls: pushUrls.urls, configDigest: version.digest, head: head.stdout.trim() }
    this.rememberPreview(plan.operationId, { family: 'first-push', argv: plan.argv, intent: plan.intent, snapshot })
    return {
      ok: true,
      blocked: false,
      kind: 'first-push',
      branch: state.branch,
      remote,
      remoteUrl: remoteEntry.url,
      pushUrl: pushUrls.urls[0],
      pushUrls: pushUrls.urls,
      remoteBranch: requestedBranch,
      targetRef,
      head: head.stdout.trim(),
      snapshot,
      state,
      remotes: remoteList.remotes,
      plan,
    }
  }

  async executeFirstPush(request, operationId) {
    const preview = this.takePreview(operationId, 'first-push')
    if (!preview) return { execution: null, ok: false, blocked: true, reason: PREVIEW_EXPIRED }
    const state = await this.state()
    // 复核预览里的值：当前分支、远程、目标 refs/heads/…、实际 push 地址与配置版本。
    const sameTarget =
      state.ok &&
      preview.snapshot.repo === this.cwd &&
      state.branch === preview.snapshot.branch &&
      preview.argv[preview.argv.length - 2] === preview.snapshot.remote &&
      preview.argv[preview.argv.length - 1] === `${preview.snapshot.sourceRef}:${preview.snapshot.targetRef}`
    if (!sameTarget) {
      return { execution: null, ok: false, blocked: true, reason: STALE_BRANCH, state, overview: await this.remoteOverview() }
    }
    // 推送地址（可能配了多个，也可能与 fetch 地址不同）与配置版本都要和预览时一致。
    const pushUrls = await this.pushUrlsFor(preview.snapshot.remote)
    const version = await this.remoteConfigDigest()
    if (pushUrls.truncated || version.truncated) {
      const reason = pushUrls.truncated ? TRUNCATED_PUSH_URLS : TRUNCATED_CONFIG_VERSION
      return { execution: null, ok: false, blocked: true, reason, state, overview: await this.remoteOverview() }
    }
    const sameDestination =
      pushUrls.ok &&
      version.ok &&
      pushUrls.urls.length > 0 &&
      JSON.stringify(pushUrls.urls) === JSON.stringify(preview.snapshot.pushUrls) &&
      version.digest === preview.snapshot.configDigest
    if (!sameDestination) {
      return {
        execution: null,
        ok: false,
        blocked: true,
        reason: '该远程的推送地址在预览后发生了变化，请重新预览再执行。',
        state,
        overview: await this.remoteOverview(),
      }
    }
    const execution = await this.run(preview.argv, preview.intent, 'user', operationId, redactCloneOutput, null, NETWORK_TIMEOUT_MS)
    // 推送后以上游的实际结果为准：失败时上游与远端引用都保持原值。
    const upstreamRecord = await this.run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], 'Read branch upstream after push')
    return {
      execution,
      ok: execution.ok,
      kind: 'first-push',
      branch: preview.snapshot.branch,
      remote: preview.snapshot.remote,
      targetRef: preview.snapshot.targetRef,
      pushUrls: preview.snapshot.pushUrls,
      upstream: upstreamRecord.ok ? parseUpstream(upstreamRecord.stdout) : null,
      state: await this.state(),
      overview: await this.remoteOverview(),
      reason: execution.ok ? '' : 'Git 拒绝了这次推送，请查看命令账本中的真实命令与错误输出。',
    }
  }

  invalid(intent, stderr) { return { id: null, operationId: null, intent, source: 'user', argv: ['git'], displayCommand: 'git', command: 'git', cwd: this.cwd || '', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), stdout: '', stderr, exitCode: -1, ok: false } }
}
module.exports = { RepositoryService, resolveGitDirectory, hasPendingSequence, isBranchInput, isPath, isRemoteName, isCommitHash, rescueBranchName, redactRemoteUrl, parseAheadBehind, normalizeHistoryFilters, isRepositoryRelativePath, normalizeHunkLocator, normalizeHunkLineLocator, normalizeHunkLines, diffIndexOldHash, diffIndexNewHash, HISTORY_QUERY_LIMIT, escapeGitRegexLiteral }
