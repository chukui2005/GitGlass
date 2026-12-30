const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { isRepositoryRelativePath, resolveGitDirectory } = require('./repository-service.cjs')
const { readWorktreeIdentity } = require('./repository-context.cjs')
const { conflictLimits } = require('./conflict-text.mjs')

const stale = '文件、索引或 Git 操作已变化。请先复制需要保留的编辑，再重新读取冲突。'
const unsafe = '无法安全读取这个普通文件。请检查路径、链接、文件权限和大小，或使用外部工具。'
const writeFailed = '无法写入合并结果，请检查文件权限和磁盘空间后重新读取。'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const identity = stat => [stat.dev, stat.ino, stat.birthtimeNs].join('/')

// On Windows Node 22.12 reports dev=0 for lstat, but fstat returns the
// volume number. Keep the handle's full identity in every saved snapshot.
function matchesHandle(entry, opened) {
  const unknownVolume = process.platform === 'win32' && entry.dev === 0n
  return entry.isFile() && entry.nlink === 1n && entry.ino === opened.ino &&
    entry.birthtimeNs === opened.birthtimeNs && (unknownVolume || entry.dev === opened.dev)
}

function safeRelative(name) {
  return isRepositoryRelativePath(name) && !/[\\:]/.test(name) && !name.includes('\ufffd') &&
    name.split('/').every(part => part && !/[. ]$/.test(part) && !/^\.git$/i.test(part))
}

// Inspect every component. In particular a regular leaf inside a junction is
// not enough to establish that the file belongs to this worktree.
function localPath(root, name) {
  if (!safeRelative(name)) throw new Error(unsafe)
  const parts = name.split('/')
  let directory = root
  for (const part of parts.slice(0, -1)) {
    directory = path.join(directory, part)
    if (!fs.lstatSync(directory).isDirectory()) throw new Error(unsafe)
  }
  return path.join(directory, parts.at(-1))
}

async function observeWorktreeFile(root, name) {
  const target = localPath(root, name)
  const observed = await fs.promises.lstat(target, { bigint: true })
  return { target, observed }
}

function readVerifiedFile(file, budget, expected) {
  const stat = fs.lstatSync(file, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ino) throw new Error(unsafe)
  if (expected && (!matchesHandle(expected, stat) || expected.size !== stat.size || expected.mtimeNs !== stat.mtimeNs)) throw new Error(stale)
  if (stat.size > budget) throw Object.assign(new Error(unsafe), { code: 'EFBIG' })
  const fd = fs.openSync(file, 'r')
  try {
    const opened = fs.fstatSync(fd, { bigint: true })
    if (!matchesHandle(stat, opened) || opened.size !== stat.size) throw new Error(stale)
    const bytes = Buffer.alloc(Number(stat.size))
    let at = 0
    while (at < bytes.length) {
      const read = fs.readSync(fd, bytes, at, bytes.length - at, at)
      if (!read) throw new Error(stale)
      at += read
    }
    const after = fs.fstatSync(fd, { bigint: true })
    if (stat.mtimeNs !== after.mtimeNs || stat.size !== after.size || after.nlink !== 1n ||
        !matchesHandle(fs.lstatSync(file, { bigint: true }), after)) throw new Error(stale)
    return { bytes, stat, opened }
  } finally { fs.closeSync(fd) }
}

function readRegularBytes(file, budget, expected) {
  return readVerifiedFile(file, budget, expected).bytes
}

function readRegular(file, budget) {
  const { bytes, stat, opened } = readVerifiedFile(file, budget)
  const mode = Number(stat.mode) & 0o777
  const id = identity(opened)
  return { bytes, mode, id, key: [id, mode, stat.mtimeNs, digest(bytes)].join(':') }
}

function readConflictFile(root, name) {
  const file = localPath(root, name)
  const data = readRegular(file, conflictLimits.bytes)
  if (!(data.mode & 0o222)) throw new Error(unsafe)
  return { file, ...data }
}

// Never follow operation metadata out of the Git directory.
function metadata(git, name, budget = 8192) {
  try { return readRegularBytes(localPath(git, name), budget) }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function operationKey(root) {
  const git = resolveGitDirectory(root)
  const tree = readWorktreeIdentity(root)
  if (!git || !tree || !fs.lstatSync(git).isDirectory()) throw new Error(unsafe)
  const markers = ['HEAD', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD',
    'rebase-merge/head-name', 'rebase-merge/onto', 'rebase-merge/stopped-sha', 'rebase-merge/msgnum',
    'rebase-apply/head-name', 'rebase-apply/onto', 'rebase-apply/next', 'rebase-apply/applying', 'sequencer/head']
  return digest(JSON.stringify([root, tree, git, ...markers.map(key => metadata(git, key)?.toString('hex'))]))
}

// Move the exact file we verified aside, check its identity again, and publish
// with an exclusive link. A file recreated during the swap is never overwritten.
// Keep the original if a competing writer prevents restoration.
function replaceConflictFile({ root, name, expected, operation, result }) {
  const file = localPath(root, name)
  const directory = fs.mkdtempSync(path.join(path.dirname(file), '.gitglass-'))
  const temporary = path.join(directory, 'result')
  const backup = path.join(directory, 'original')
  const probe = path.join(directory, 'probe')
  let moved = false
  let published = false
  const recovery = () => ({ ok: false, uncertain: true, backup, reason: '写入时文件再次变化。请立即核对工作区，并从所示位置取回原文件。' })
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, result)
      fs.fchmodSync(fd, expected.mode)
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    // Refuse filesystems without hard links before touching the user's file.
    fs.linkSync(temporary, probe)
    fs.unlinkSync(probe)
    if (operationKey(root) !== operation || readConflictFile(root, name).key !== expected.key) {
      return { ok: false, reason: stale }
    }
    fs.renameSync(file, backup)
    moved = true
    if (readRegular(backup, conflictLimits.bytes).key !== expected.key ||
        localPath(root, name) !== file || operationKey(root) !== operation) throw new Error(stale)
    fs.linkSync(temporary, file)
    published = true
    fs.unlinkSync(temporary)
    if (!readRegular(file, conflictLimits.resultBytes).bytes.equals(result) ||
        readRegular(backup, conflictLimits.bytes).key !== expected.key) return recovery()
    fs.unlinkSync(backup)
    return { ok: true }
  } catch (error) {
    if (published) return recovery()
    if (moved) {
      try {
        if (localPath(root, name) !== file) return recovery()
        fs.linkSync(backup, file)
        fs.unlinkSync(backup)
      } catch { return recovery() }
    }
    return { ok: false, reason: error.message === stale ? stale : writeFailed }
  } finally {
    for (const artifact of [probe, temporary]) {
      try { fs.unlinkSync(artifact) } catch {}
    }
    try { fs.rmdirSync(directory) } catch {}
  }
}

module.exports = { digest, identity, localPath, metadata, observeWorktreeFile, operationKey, readConflictFile, readRegular, readRegularBytes, replaceConflictFile, safeRelative, stale, unsafe, writeFailed }
