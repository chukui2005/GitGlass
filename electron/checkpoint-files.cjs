const fs = require('node:fs')
const { redactCredentials } = require('./git-command-service.cjs')
const { readWorktreeIdentity } = require('./repository-context.cjs')
const { setImmediate: yieldToWindow } = require('node:timers/promises')
const { readRegular, localPath, safeRelative } = require('./conflict-file.cjs')
const { fileDirectoryPairs, stageLimits } = require('./file-args.mjs')
const { changedBlocks, maxFileBytes, textProblem } = require('./text-changes.cjs')

const maxTotalBytes = 8 * 1024 * 1024
const missing = { kind: 'missing', key: 'missing' }
const limited = { kind: 'limited' }
class CheckpointError extends Error {}

function requireCheck(ok, code = 'stale') {
  if (!ok) throw new CheckpointError(code)
}

function pathsOf(state, original = new Map()) {
  const names = new Set()
  let length = 0
  const add = name => {
    if (names.has(name)) return
    requireCheck(safeRelative(name) && !name.includes('<redacted>') && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name), 'path')
    length += name.length
    requireCheck(names.size < stageLimits.maxPaths && length <= stageLimits.maxTotalChars, 'limit')
    names.add(name)
  }
  for (const file of state.files) {
    // An untracked nested checkout is reported as "folder/". Inspect only
    // the directory entry so it stays visible and cannot be staged here.
    add(file.path.replace(/\/$/, ''))
    if (file.oldPath) add(file.oldPath)
  }
  const visible = new Set(names)
  for (const name of original.keys()) add(name)
  return { names: [...names], visible }
}

function localFile(root, name) {
  try {
    const { bytes, key, mode } = readRegular(localPath(root, name), maxFileBytes)
    return !textProblem(bytes) ? { kind: 'text', bytes, key, mode } : { kind: 'limited', key }
  } catch (error) {
    return error.code === 'ENOENT' ? missing : limited
  }
}

function hiddenFile(root, name) {
  try { fs.lstatSync(localPath(root, name)) }
  catch (error) { return error.code === 'ENOENT' ? missing : limited }
  return null
}

async function localFiles(root, names, identity, visible = null) {
  const files = new Map()
  let size = 0
  for (const [index, name] of names.entries()) {
    if (index % 8 === 0) {
      if (index) await yieldToWindow()
      requireCheck(identity === readWorktreeIdentity(root))
    }
    // A previously untracked path can become ignored. Never reread it through the saved list.
    const file = visible && !visible.has(name) ? hiddenFile(root, name) : localFile(root, name)
    if (!file) continue
    size += file.bytes?.length || 0
    requireCheck(size <= maxTotalBytes, 'limit')
    files.set(name, file)
  }
  return files
}

// Read only ordinary blobs for changed paths. A single bounded batch avoids
// spawning one process per file. No path or body is interpreted as a revision.
async function baseFiles(git, head, names, original) {
  const files = new Map()
  if (!names.length) return files
  const tree = await git.read(['--literal-pathspecs', 'ls-tree', '-lz', head, '--', ...names])
  const expected = new Map()
  let total = 0
  for (const row of tree.split('\0')) {
    if (!row) continue
    const tab = row.indexOf('\t')
    const name = row.slice(tab + 1)
    const [mode, type, oid, size] = row.slice(0, tab).split(/ +/)
    requireCheck(tab > 0 && names.includes(name) && !files.has(name), 'read')
    files.set(name, limited)
    if (type !== 'blob' || !['100644', '100755'].includes(mode)) continue
    if (original.has(name)) {
      files.set(name, original.get(name))
      continue
    }
    if (Number(size) > maxFileBytes) continue
    requireCheck(/^[a-f0-9]{40}$/.test(oid) && /^\d+$/.test(size), 'read')
    total += Number(size)
    requireCheck(total <= maxTotalBytes, 'limit')
    expected.set(name, { oid, size: Number(size), executable: mode === '100755' })
  }
  if (!expected.size) return files
  const input = Array.from(expected.values(), entry => entry.oid + '\n').join('')
  const batch = await git.readBytes(['cat-file', '--batch'], input, total + expected.size * 80)
  let offset = 0
  for (const [name, { oid, size, executable }] of expected) {
    const header = oid + ' blob ' + size + '\n'
    requireCheck(batch.toString('ascii', offset, offset + header.length) === header, 'read')
    offset += header.length
    const bytes = batch.subarray(offset, offset + size)
    offset += size
    requireCheck(batch[offset++] === 10, 'read')
    if (!textProblem(bytes)) files.set(name, { kind: 'text', bytes, executable })
  }
  requireCheck(offset === batch.length, 'read')
  return files
}

function unchanged(before, after, previous) {
  if (before.key && before.key === after.key) return true
  if (!after.bytes || !before.bytes?.equals(after.bytes)) return false
  if (previous) return before.mode === after.mode
  return process.platform === 'win32' || before.executable === Boolean(after.mode & 0o100)
}

function reviewFiles(state, original, base, current, attrs) {
  const staged = new Set()
  const unstaged = new Set()
  for (const file of state.files) {
    const target = file.area === 'staged' ? staged : unstaged
    target.add(file.path)
    if (file.oldPath) target.add(file.oldPath)
  }
  const collisions = new Set()
  for (const [parent, child] of fileDirectoryPairs(current)) {
    collisions.add(parent)
    collisions.add(child)
  }
  const items = new Map()
  for (const [path, after] of current) {
    const previous = original.has(path)
    const before = previous ? original.get(path) : base.get(path) || missing
    if (unchanged(before, after, previous)) continue
    const collision = collisions.has(path)
    const restricted = collision || before.kind === 'limited' || after.kind === 'limited' || base.get(path)?.kind === 'limited' || attrs.get(path) === null
    const status = restricted ? 'limited' : before === missing ? 'added' : after === missing ? 'deleted' : 'modified'
    const eligible = !previous && !restricted && !staged.has(path) && unstaged.has(path)
    const row = { path, status, previous, eligible, staged: staged.has(path), collision }
    items.set(path, { row, before, key: after.key, eol: attrs.get(path) })
  }
  return items
}

function fileChanges(item, after) {
  requireCheck(item.key === after.key && item.row.status !== 'limited', 'changed')
  const before = item.before.bytes?.toString('utf8') || ''
  const current = after.bytes?.toString('utf8') || ''
  const normalize = text => text.replace(/\r\n/g, '\n')
  const a = normalize(before)
  const b = normalize(current)
  const blocks = changedBlocks(a, b).map(({ index, header, before, after }) => ({
    index, header, before: redactCredentials(before), after: redactCredentials(after),
  }))
  return { blocks, eolOnly: a === b && before !== current }
}

module.exports = { CheckpointError, requireCheck, pathsOf, localFile, localFiles, baseFiles, reviewFiles, fileChanges }
