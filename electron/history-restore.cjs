const fs = require('node:fs')
const path = require('node:path')
const { isUtf8 } = require('node:buffer')
const { attributes, textAttributes } = require('./text-attributes.cjs')
const { changedBlocks, maxFileBytes: fileLimit, textProblem } = require('./text-changes.cjs')
const { waitForGitReads } = require('./git-command-service.cjs')
const { resolveGitDirectory, hasPendingSequence } = require('./repository-service.cjs')
const { INDEX_VERIFY_MAX_BYTES } = require('./index-transaction.cjs')
const {
  digest, identity, localPath, metadata, operationKey, readConflictFile, readRegular,
  replaceConflictFile, safeRelative, stale: staleConflict, writeFailed: conflictWriteFailed,
} = require('./conflict-file.cjs')

const intent = 'Restore file from history'
const source = 'Read file restore source'
const check = 'Check file restore target'
const unsafe = '无法安全恢复该路径。请检查文件类型、链接、父目录和权限。'
const unavailable = '所选提交中没有可恢复的普通文件。请检查历史版本和文件路径。'
const readFailed = 'Git 未能读取历史版本或仓库状态。请查看命令账本后重试。'
const incomplete = '无法完整读取文件或索引。请检查仓库状态，文件最多支持 512 KiB 和 30,000 行。'
const unsupported = '仅支持换行一致的 UTF-8 文本，不支持特殊检出过滤器或二进制文件。'
const collision = '同名文件尚未受 Git 跟踪，恢复会覆盖它。请先移开该文件。'
const unchanged = '工作区文件已经与所选版本一致。'
const busy = '仓库中有未完成的操作、未解决的冲突或索引锁。请处理后重试。'
const expired = '恢复预览已失效。请重新核对文件和暂存区后再恢复。'
const invalid = '请选择预览中的改动块。缺失文件只能整份恢复。'
const writeFailed = '无法恢复文件，请检查文件权限和磁盘空间。'
const unverified = '文件已创建，但未能核实写入结果。请检查工作区。'
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const lifetime = 5 * 60 * 1000

function requireValid(ok, reason = unsafe) {
  if (!ok) throw new Error(reason)
}

function directoryKey(root, name) {
  const file = localPath(root, name)
  const dir = path.dirname(file)
  // A previous version can name a path that now belongs to a nested worktree.
  for (let parent = dir; parent !== path.resolve(root); parent = path.dirname(parent)) {
    requireValid(path.dirname(parent) !== parent && !fs.lstatSync(path.join(parent, '.git'), { throwIfNoEntry: false }))
  }
  return identity(fs.lstatSync(dir, { bigint: true }))
}

function indexKey(git) {
  const index = metadata(git, 'index', INDEX_VERIFY_MAX_BYTES)
  requireValid(index, incomplete)
  return digest(index)
}

// Accept one exact path from a NUL-delimited ls-tree or ls-files -v --stage.
// In particular 'h', 'S' and unmerged stages cannot authorize overwrites.
function entry(raw, name, index = false) {
  if (!raw) return null
  const tab = raw.indexOf('\t')
  const fields = raw.slice(0, tab).split(' ')
  const [mode, type, id] = index ? [fields[1], 'blob', fields[2]] : fields
  requireValid(tab > 0 && raw.slice(tab + 1) === name + '\0' && oid.test(id) &&
    (index ? fields.length === 4 && fields[0] === 'H' && fields[3] === '0' : fields.length === 3) &&
    type === 'blob' && ['100644', '100755'].includes(mode), index ? unsafe : unavailable)
  return { mode, id }
}

function asText(bytes) {
  const problem = textProblem(bytes)
  requireValid(!problem, problem === 'limit' ? incomplete : unsupported)
  const text = bytes.toString('utf8')
  requireValid(!/\r(?!\n)/.test(text) && !(text.includes('\r\n') && /(^|[^\r])\n/.test(text)), unsupported)
  return text
}

function assemble(view, selection) {
  if (selection === 'all') return Buffer.from(view.historical)
  const { current, expected, blocks } = view
  requireValid(expected && Array.isArray(selection) && selection.length && selection.length <= blocks.length, invalid)
  const chosen = new Set(selection)
  requireValid(chosen.size === selection.length &&
    [...chosen].every(i => Number.isInteger(i) && i >= 0 && i < blocks.length), invalid)
  let cursor = 0
  let text = ''
  for (const block of blocks) {
    if (!chosen.has(block.index)) continue
    text += current.slice(cursor, block.offset) + block.after
    cursor = block.offset + block.before.length
  }
  const result = Buffer.from(text + current.slice(cursor))
  asText(result)
  return result
}

// Publish the entire file in one exclusive step. A racing creator wins and
// retains their file, including when a still-open editor saves during restore.
function createMissing(view, bytes) {
  const { root, name, directory, operation, mode } = view
  const file = localPath(root, name)
  const directoryPath = fs.mkdtempSync(path.join(path.dirname(file), '.gitglass-'))
  const temp = path.join(directoryPath, 'result')
  try {
    fs.writeFileSync(temp, bytes, { flag: 'wx', mode: mode === '100755' ? 0o755 : 0o644, flush: true })
    requireValid(operationKey(root) === operation && directoryKey(root, name) === directory, expired)
    fs.linkSync(temp, file)
  } finally {
    try { fs.unlinkSync(temp) } catch {}
    try { fs.rmdirSync(directoryPath) } catch {}
  }
  try {
    if (directoryKey(root, name) === directory && readRegular(file, fileLimit).bytes.equals(bytes)) return { ok: true }
  } catch {}
  return { ok: false, uncertain: true, reason: unverified }
}

class HistoryRestore {
  constructor(repository) {
    this.repository = repository
    this.commands = repository.commands
    this.pending = null
    this.request = 0
  }

  async readBytes(cwd, argv, label, maxOutputBytes) {
    const { record, stdout } = await this.commands.runCapturingBytes({
      cwd, argv, intent: label, source: 'background', maxOutputBytes,
    })
    requireValid(record.ok && !record.outputTruncated, record.outputTruncated ? incomplete : readFailed)
    return stdout
  }

  current(root) {
    return root && root === this.repository.cwd && (!this.commands.worktree || this.commands.worktree.isCurrent())
  }

  async inspect(sha, name) {
    const root = this.repository.cwd
    requireValid(this.current(root) && typeof sha === 'string' && oid.test(sha) && safeRelative(name))
    requireValid(!name.split('/').some(part => /^(?:git~1|con|nul|aux|prn|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))
    const git = resolveGitDirectory(root)
    requireValid(git)
    requireValid(!this.repository.operationInProgress(root) && !hasPendingSequence(git), busy)
    const directory = directoryKey(root, name)
    const operation = operationKey(root)
    const index = indexKey(git)
    const read = async (argv, label = check) => {
      const bytes = await this.readBytes(root, argv, label, 32768)
      requireValid(isUtf8(bytes), incomplete)
      return bytes.toString('utf8')
    }
    const tree = ref => ['--literal-pathspecs', 'ls-tree', '-z', ref, '--', name]
    // Resolve both snapshots before comparing the index. Use the resolved
    // HEAD ID for the staged hint, even if an outside commit races the read.
    const [commit, raw, headRaw] = await waitForGitReads([
      read(['rev-parse', '--verify', sha + '^{commit}'], source),
      read(tree(sha), source),
      read(['rev-parse', '--verify', 'HEAD']),
    ])
    const head = headRaw.trim()
    requireValid(commit.trim() === sha && oid.test(head), unavailable)
    const historicalEntry = entry(raw, name)
    requireValid(historicalEntry, unavailable)
    const [indexed, attrs, conflicts] = await waitForGitReads([
      read(['--literal-pathspecs', 'ls-files', '-v', '--stage', '-z', '--', name]),
      read(['check-attr', '-z', ...attributes, '--', name]),
      read(['ls-files', '--unmerged', '-z']),
    ])
    requireValid(!conflicts, busy)
    const stagedEntry = entry(indexed, name, true)
    const text = textAttributes(attrs, [name])
    requireValid(text, incomplete)
    const attr = text.get(name)
    requireValid(attr != null, unsupported)
    const [base, blob] = await waitForGitReads([
      head === sha ? raw : read(tree(head)),
      this.readBytes(root, ['cat-file', 'blob', historicalEntry.id], source, fileLimit),
    ])
    const original = entry(base, name)
    const staged = stagedEntry?.id !== original?.id || stagedEntry?.mode !== original?.mode
    const old = asText(blob)
    requireValid(this.current(root) && directoryKey(root, name) === directory &&
      operationKey(root) === operation && indexKey(git) === index, expired)
    const target = fs.lstatSync(localPath(root, name), { throwIfNoEntry: false })
    requireValid(!target || stagedEntry, collision)
    requireValid(!target || target.size <= fileLimit, incomplete)
    const expected = target ? readConflictFile(root, name) : null
    const current = expected ? asText(expected.bytes) : ''
    const eol = current.includes('\n') ? (current.includes('\r') ? '\r\n' : '\n') :
      attr === 'crlf' ? '\r\n' : attr === 'lf' ? '\n' : null
    const historical = eol ? old.replace(/\r?\n/g, eol) : old
    requireValid(Buffer.byteLength(historical) <= fileLimit, incomplete)
    requireValid(!target || current !== historical, unchanged)
    const key = digest(JSON.stringify([operation, directory, index, head, sha, name, raw, base, indexed, attrs, expected?.key, digest(historical)]))
    return { root, sha, head, name, directory, key, git, operation, index, expected, staged, current, historical, mode: historicalEntry.mode }
  }

  reject(reason, target = '', operationId = null) {
    const record = this.commands.recordRejection({
      cwd: this.repository.cwd, intent, source: 'user', argv: null, target, operationId, stderr: reason, userMessage: reason,
    })
    return { ok: false, blocked: true, reason, record }
  }

  cancel(operationId) {
    if (!this.pending || this.pending.operationId !== operationId) return false
    clearTimeout(this.pending.timer)
    this.pending = null
    return true
  }

  async preview(sha, name) {
    // Read-only requests may overlap. The older response must not evict the
    // newer preview or authorize an action after its dialog has closed.
    const request = ++this.request
    this.cancel(this.pending?.operationId)
    let view
    try { view = await this.inspect(sha, name) }
    catch (error) {
      const known = [unavailable, readFailed, incomplete, unsupported, collision, unchanged, busy, expired]
      return this.reject(known.includes(error.message) ? error.message : unsafe)
    }
    if (request !== this.request) return this.reject(expired)
    const blocks = changedBlocks(view.current, view.historical)
    // Restoring a missing empty file is a real creation with no changed lines.
    if (!blocks.length) blocks.push({ index: 0, header: '@@ -0,0 +0,0 @@', before: '', after: '', offset: 0 })
    const operationId = this.commands.createOperationId()
    const timer = setTimeout(() => this.cancel(operationId), lifetime)
    timer.unref?.()
    this.pending = { ...view, blocks, operationId, timer, expires: Date.now() + lifetime }
    return { ok: true, plan: { operationId, sha, path: name, staged: view.staged, exists: !!view.expected,
      bytes: Buffer.byteLength(view.historical), blocks: blocks.map(({ index, header, before, after }) => ({ index, header, before, after })) } }
  }

  async execute(operationId, selection) {
    const approved = this.pending
    if (!this.cancel(operationId)) return this.reject(expired)
    const { root, git, sha, name, expires } = approved
    const refuse = reason => this.reject(reason, name, operationId)
    try {
      if (!this.current(root) || Date.now() >= expires || resolveGitDirectory(root) !== git ||
          operationKey(root) !== approved.operation) return refuse(expired)
    } catch { return refuse(expired) }
    let bytes
    try { bytes = assemble(approved, selection) }
    catch (error) { return refuse(error.message === incomplete ? incomplete : invalid) }
    const lock = path.join(git, 'index.lock')
    let fd
    try { fd = fs.openSync(lock, 'wx') } catch { return refuse(busy) }
    let lockId
    let transaction
    try {
      lockId = identity(fs.fstatSync(fd, { bigint: true }))
      const view = await this.inspect(sha, name)
      if (view.key !== approved.key || !this.current(root)) return refuse(expired)
      transaction = await this.commands.beginHeadTransaction({
        cwd: root, headOid: view.head, intent: 'Hold HEAD for file restore', target: name, operationId,
      })
      if (!transaction.ok || !transaction.isHeld() || Date.now() >= expires || !this.current(root) ||
          readRegular(lock, 0).id !== lockId || indexKey(git) !== view.index ||
          operationKey(root) !== view.operation || directoryKey(root, name) !== view.directory) return refuse(expired)
      let outcome
      try {
        outcome = view.expected
          ? replaceConflictFile({ root, name, expected: view.expected, operation: view.operation, result: bytes })
          : createMissing(view, bytes)
      } catch (error) {
        if (error.code === 'EEXIST' || error.message === expired) return refuse(expired)
        outcome = { ok: false, reason: writeFailed }
      }
      if (outcome.reason === staleConflict) return refuse(expired)
      if (outcome.reason === conflictWriteFailed) outcome.reason = writeFailed
      const record = this.commands.recordOutcome({
        cwd: root, intent, argv: null, target: name, operationId, ok: outcome.ok,
        displayNote: outcome.ok ? '已从历史恢复到工作区，未更改暂存区' : '工作区文件写入未完成',
        userMessage: outcome.reason || '', stderr: outcome.reason || '',
      })
      return { ...outcome, path: name, record }
    } catch { return refuse(expired) }
    finally {
      try { await transaction?.release() } finally {
        fs.closeSync(fd)
        try { if (readRegular(lock, 0).id === lockId) fs.unlinkSync(lock) } catch {}
      }
    }
  }
}

module.exports = { HistoryRestore }
