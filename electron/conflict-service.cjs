const fs = require('node:fs')
const path = require('node:path')
const { isUtf8 } = require('node:buffer')
const { waitForGitReads } = require('./git-command-service.cjs')
const { resolveGitDirectory } = require('./repository-service.cjs')
const { fileArgs } = require('./file-args.mjs')
const { assembleConflict, conflictLimits, parseConflictText } = require('./conflict-text.mjs')
const { digest, identity, operationKey, readConflictFile, readRegular, replaceConflictFile, safeRelative, stale, unsafe, writeFailed } = require('./conflict-file.cjs')

const intent = 'Write conflict result'
const unsupported = '缺少可编辑的两侧普通文件，或文件使用了特殊合并方式。请用外部工具处理。'
const unreadable = '无法完整核对冲突版本，请刷新或使用外部工具。'
const binary = '只支持 UTF-8 文本。请用外部工具处理二进制或其他编码的文件。'
const expired = '这份预览已过期，请重新预览后再执行。'
const busy = '索引正在使用中，请等其他 Git 操作完成后再预览。'
const attributes = ['binary', 'diff', 'text', 'merge', 'filter', 'working-tree-encoding', 'conflict-marker-size']
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const valid = (input, keys) => input && typeof input === 'object' && !Array.isArray(input) &&
  Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key))

function stageIds(raw, name) {
  const rows = raw.split('\0')
  if (rows.pop() !== '') throw new Error(unreadable)
  const result = {}
  for (const row of rows) {
    const [mode, object, stage, extra] = row.slice(0, row.indexOf('\t')).split(' ')
    if (row.slice(row.indexOf('\t') + 1) !== name || extra !== undefined ||
        !oid.test(object) || !/^[123]$/.test(stage) || result[stage]) throw new Error(unreadable)
    if (mode !== '100644' && mode !== '100755') throw new Error(unsupported)
    result[stage] = object
  }
  if (!result[2] || !result[3]) throw new Error(unsupported)
  return result
}

function markerWidth(raw, name) {
  const parts = raw.split('\0')
  const attrs = new Map()
  if (parts.pop() !== '' || parts.length !== attributes.length * 3) throw new Error(unreadable)
  for (let i = 0; i < parts.length; i += 3) {
    if (parts[i] !== name || !attributes.includes(parts[i + 1])) throw new Error(unreadable)
    attrs.set(parts[i + 1], parts[i + 2])
  }
  if (attrs.size !== attributes.length) throw new Error(unreadable)
  const off = attr => ['unspecified', 'unset'].includes(attrs.get(attr))
  if (!off('binary') || ['text', 'diff'].some(key => attrs.get(key) === 'unset')) throw new Error(binary)
  if (!off('filter') || !off('working-tree-encoding') || !['unspecified', 'set', 'text'].includes(attrs.get('merge'))) throw new Error(unsupported)
  const size = attrs.get('conflict-marker-size')
  return off('conflict-marker-size') ? 7 : Number(size)
}

function publicReason(error) {
  return [unsupported, unreadable, binary, stale, unsafe].includes(error?.message) ? error.message : unsafe
}

// Only the main process holds the approved bytes. No pathname, text or
// choices from the renderer are accepted at the point of execution.
class ConflictService {
  constructor(repository) {
    this.repository = repository
    this.commands = repository.commands
    this.preview = null
    this.timer = null
  }

  async readGit(cwd, argv, label, maxOutputBytes = 32768) {
    const { record, stdout } = await this.commands.runCapturingOutput({
      cwd, argv, intent: label, source: 'background', retainOutput: false, maxOutputBytes,
      env: { GIT_NO_LAZY_FETCH: '1' },
    })
    if (!record.ok || record.outputTruncated) throw new Error(unreadable)
    return stdout
  }

  async inspect(name) {
    const root = this.repository.cwd
    if (!root || !safeRelative(name)) throw new Error(unsafe)
    const operation = operationKey(root)
    const [head, index, attrs] = await waitForGitReads([
      this.readGit(root, ['rev-parse', '--verify', 'HEAD'], 'Read conflict HEAD'),
      this.readGit(root, fileArgs(['ls-files', '-u', '-z'], [name]), 'Read conflict stages'),
      this.readGit(root, ['check-attr', '-z', ...attributes, '--', name], 'Check conflict attributes'),
    ])
    if (!oid.test(head.trim())) throw new Error(unreadable)
    const ids = stageIds(index, name)
    this.repository.conflictPaths.add(name)
    const width = markerWidth(attrs, name)
    const readSide = async id => {
      const text = await this.readGit(root, ['cat-file', 'blob', id], 'Read conflict side', conflictLimits.bytes)
      if (text.includes('\0') || text.includes('\ufffd')) throw new Error(binary)
      return text
    }
    const [ours, theirs] = await waitForGitReads([readSide(ids[2]), readSide(ids[3])])
    const expected = readConflictFile(root, name)
    if (!isUtf8(expected.bytes)) throw new Error(binary)
    if (root !== this.repository.cwd || operationKey(root) !== operation) throw new Error(stale)
    const parsed = parseConflictText(expected.bytes.toString('utf8'), { ours, theirs, width })
    if (!parsed.ok) return { ok: false, reason: parsed.reason }
    const snapshot = digest(JSON.stringify([operation, name, head, index, attrs, expected.key]))
    return { ok: true, root, snapshot, operation, expected, parsed, ids }
  }

  async read(input) {
    if (!valid(input, ['path'])) return { ok: false, reason: unsafe }
    try {
      const view = await this.inspect(input.path)
      if (!view.ok) return { ok: false, reason: view.reason }
      return {
        ok: true, path: input.path, snapshot: view.snapshot,
        blocks: view.parsed.blocks.map((block, i) => ({
          ...block, after: view.parsed.spans[i + 1].split('\n', 3).join('\n'),
        })),
        operation: this.repository.operationInProgress(view.root), ours: view.ids[2], theirs: view.ids[3],
      }
    } catch (error) { return { ok: false, reason: publicReason(error) } }
  }

  reject(reason, target = '', operationId = null) {
    const record = this.commands.recordRejection({
      cwd: this.repository.cwd, intent, source: 'user', argv: null, target, operationId, stderr: reason, userMessage: reason,
    })
    return { ok: false, blocked: true, reason, record }
  }

  cancel(operationId) {
    if (!this.preview || this.preview.operationId !== operationId) return false
    clearTimeout(this.timer)
    this.preview = this.timer = null
    return true
  }

  async prepare(input) {
    if (!valid(input, ['path', 'snapshot', 'choices']) || !safeRelative(input.path) ||
        typeof input.snapshot !== 'string' || !Array.isArray(input.choices)) return this.reject(unsafe)
    const { path: name, snapshot, choices } = input
    let view
    try { view = await this.inspect(name) } catch { return this.reject(stale, name) }
    if (!view.ok || view.snapshot !== snapshot) return this.reject(stale, name)
    const result = assembleConflict(view.parsed, choices)
    if (!result.ok) return this.reject(result.reason, name)
    const operationId = this.commands.createOperationId()
    const bytes = Buffer.from(result.text)
    this.cancel(this.preview?.operationId)
    this.preview = { name, root: view.root, snapshot, operation: view.operation, operationId, bytes, expires: Date.now() + 300000 }
    this.timer = setTimeout(() => this.cancel(operationId), 300000)
    this.timer.unref?.()
    return { ok: true, plan: { operationId, path: name, text: result.text, bytes: bytes.length } }
  }

  async execute(operationId) {
    const approved = this.preview
    if (!this.cancel(operationId)) return this.reject(expired)
    const { root, name, snapshot, bytes, expires } = approved
    const refuse = reason => this.reject(reason, name, operationId)
    if (root !== this.repository.cwd || Date.now() >= expires) return refuse(expired)
    const git = resolveGitDirectory(root)
    try {
      if (!git || !this.commandsAreCurrent() || operationKey(root) !== approved.operation) return refuse(stale)
    } catch { return refuse(stale) }
    const lock = path.join(git, 'index.lock')
    let fd
    let lockId
    try {
      fd = fs.openSync(lock, 'wx')
    } catch { return refuse(busy) }
    try {
      let view
      try {
        lockId = identity(fs.fstatSync(fd, { bigint: true }))
        view = await this.inspect(name)
        if (readRegular(lock, 0).id !== lockId) return refuse(stale)
      } catch { return refuse(stale) }
      if (!view.ok || view.snapshot !== snapshot || !this.commandsAreCurrent() || Date.now() >= expires) return refuse(stale)
      let outcome
      try {
        outcome = replaceConflictFile({ root, name, operation: view.operation, expected: view.expected, result: bytes })
      } catch { outcome = { ok: false, reason: writeFailed } }
      if (outcome.reason === stale) return refuse(stale)
      const record = this.commands.recordOutcome({
        cwd: root, intent, argv: null, target: name, operationId, ok: outcome.ok,
        displayNote: outcome.ok ? '写入工作区文件，未暂存' : '工作区文件写入未完成',
        userMessage: outcome.reason || '', stderr: outcome.reason || '',
      })
      return { ...outcome, path: name, record }
    } finally {
      fs.closeSync(fd)
      try {
        if (lockId === readRegular(lock, 0).id) fs.unlinkSync(lock)
      } catch {}
    }
  }

  commandsAreCurrent() {
    return !this.commands.worktree || this.commands.worktree.isCurrent()
  }
}

module.exports = { ConflictService }
