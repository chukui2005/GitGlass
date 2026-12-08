const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

// 校验临时索引时允许读取的上限。超大文件会先被拒绝，而不是把整份内容读进内存。
const INDEX_VERIFY_MAX_BYTES = 16 * 1024 * 1024
// Git 对象 ID 可能是 SHA-1（40 位）或 SHA-256（64 位）。
const INDEX_OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function indexEntryKey(filePath, stage) {
  return `${filePath}\u0000${stage}`
}

/**
 * 只接受 Git 已定义且能原样保留的索引格式（DIRC v2/v3/v4）。
 * 未知头、未知版本或损坏的索引一律拒绝；调用方不得尝试猜测格式。
 * @param {Buffer} bytes
 * @returns {string} 空串表示支持，否则是可直接展示的中文原因
 */
function indexFormatReason(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return '无法识别 Git 索引格式，请刷新后重试；如仍失败请使用整文件操作。'
  if (bytes.subarray(0, 4).toString('ascii') !== 'DIRC') return '无法识别 Git 索引格式，请刷新后重试；如仍失败请使用整文件操作。'
  const version = bytes.readUInt32BE(4)
  if (![2, 3, 4].includes(version)) return '这个 Git 索引版本暂不支持按行暂存，请使用整文件操作。'
  return ''
}

/**
 * 解析 `git ls-files -s -z` 的输出。每个条目的键同时包含路径与暂存号，
 * 未合并索引里的多个 stage 才能被完整比较，而不会被同名路径覆盖。
 * @param {string} raw
 * @returns {{ ok: boolean, reason: string, entries: Map<string, { mode: string, oid: string, stage: string }> }}
 */
function parseIndexEntries(raw) {
  const entries = new Map()
  for (const record of String(raw ?? '').split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    if (tab <= 0) return { ok: false, reason: '无法解析 Git 索引条目，请刷新后重试。', entries: new Map() }
    const [mode, oid, stage] = record.slice(0, tab).split(' ')
    if (!mode || !oid || stage === undefined || !INDEX_OID_PATTERN.test(oid) || !/^\d+$/.test(stage)) {
      return { ok: false, reason: '无法解析 Git 索引条目，请刷新后重试。', entries: new Map() }
    }
    entries.set(indexEntryKey(record.slice(tab + 1), stage), { mode, oid, stage })
  }
  return { ok: true, reason: '', entries }
}

/**
 * 条目级比较：只比较模式、对象 ID 与暂存号，不把 index 扩展或 stat 缓存
 * 的变化当成内容变化。外部 Git 进程只刷新 stat 信息时不该让操作失败。
 * @param {Map<string, { mode: string, oid: string, stage: string }>} left
 * @param {Map<string, { mode: string, oid: string, stage: string }>} right
 * @returns {boolean}
 */
function sameIndexEntries(left, right) {
  if (left.size !== right.size) return false
  for (const [key, value] of left) {
    const other = right.get(key)
    if (!other || other.mode !== value.mode || other.oid !== value.oid || other.stage !== value.stage) return false
  }
  return true
}

/**
 * 临时索引上的 apply 只允许改动目标文件的 stage 0 条目；模式与暂存号保持不变，
 * 其他路径（含未合并 stage 与其他已暂存内容）必须逐项一致。
 * @param {Map<string, { mode: string, oid: string, stage: string }>} before
 * @param {Map<string, { mode: string, oid: string, stage: string }>} after
 * @param {string} filePath
 * @returns {boolean}
 */
function onlyTargetChanged(before, after, filePath) {
  const targetKey = indexEntryKey(filePath, '0')
  const targetBefore = before.get(targetKey)
  const targetAfter = after.get(targetKey)
  if (!targetBefore || !targetAfter) return false
  if (targetBefore.mode !== targetAfter.mode || targetBefore.stage !== targetAfter.stage) return false
  if (before.size !== after.size) return false
  for (const [key, value] of before) {
    if (key === targetKey) continue
    const other = after.get(key)
    if (!other || other.mode !== value.mode || other.oid !== value.oid || other.stage !== value.stage) return false
  }
  return true
}

/**
 * @param {{ runCapturingOutput: Function }} commands
 * @param {{ cwd: string, indexFile?: string }} options
 */
async function readIndexEntries(commands, { cwd, indexFile = '' }) {
  const { record, stdout } = await commands.runCapturingOutput({
    // --sparse 与强制 index.sparse=true 一起使用，才能看到索引里真实存在的稀疏目录条目；
    // 仅读 index.sparse 配置在配置被改回 false 后会漏掉仍然稀疏的索引。
    argv: ['-c', 'index.sparse=true', 'ls-files', '--sparse', '-s', '-z'],
    intent: 'Read index entries',
    source: 'background',
    cwd,
    env: indexFile ? { GIT_INDEX_FILE: indexFile } : null,
    maxOutputBytes: INDEX_VERIFY_MAX_BYTES,
  })
  if (!record.ok) return { ok: false, reason: '无法读取 Git 索引条目，请刷新后重试。', entries: new Map(), sparseDirectories: [], record }
  if (record.outputTruncated) return { ok: false, reason: 'Git 索引条目超出可验证上限，无法安全按行暂存。', entries: new Map(), sparseDirectories: [], record }
  const parsed = parseIndexEntries(stdout)
  if (!parsed.ok) return { ...parsed, sparseDirectories: [], record }
  const sparseDirectories = [...parsed.entries.values()].filter((entry) => entry.mode === '040000')
  return { ...parsed, sparseDirectories, record }
}

/**
 * 读取索引中某个 blob 的原始内容。调用方用它与预期内容逐字比较。
 * @param {{ runCapturingOutput: Function }} commands
 * @param {{ cwd: string, oid: string }} options
 */
async function readIndexBlob(commands, { cwd, oid }) {
  if (!INDEX_OID_PATTERN.test(String(oid))) return { ok: false, reason: '索引对象标识无效，请刷新后重试。', content: '', record: null }
  const { record, stdout } = await commands.runCapturingOutput({
    argv: ['cat-file', 'blob', oid],
    intent: 'Read index blob',
    source: 'background',
    cwd,
    maxOutputBytes: INDEX_VERIFY_MAX_BYTES,
    // blob 内容只用于主进程内逐字校验：不写进 CommandRecord，不随 IPC 出去。
    retainOutput: false,
  })
  if (!record.ok) return { ok: false, reason: '无法读取索引中的文件内容，请刷新后重试。', content: '', record }
  if (record.outputTruncated) return { ok: false, reason: '文件内容超出按行暂存校验上限，请使用整文件操作。', content: '', record }
  return { ok: true, reason: '', content: stdout, record }
}

/**
 * 把当前真实索引文件复制到同目录的临时文件。apply 会在临时索引上运行，
 * 真实索引在整个校验阶段完全不被触碰。
 * @param {string} indexPath
 * @param {Buffer} bytes
 * @returns {string}
 */
function writeTemporaryIndex(indexPath, bytes) {
  const tempPath = path.join(path.dirname(indexPath), `index.gitglass-${randomUUID()}`)
  fs.writeFileSync(tempPath, bytes, { flag: 'wx' })
  return tempPath
}

function removeFileQuietly(filePath) {
  try { fs.unlinkSync(filePath) } catch { /* 已被 Git 或系统清理 */ }
}

/**
 * 以 Git 的 `index.lock` 同名文件作为互斥锁。使用 `wx` 独占创建：
 * 另一个 Git 进程持有锁时，这里失败而不是覆盖它的写入。
 * @param {string} indexPath
 */
function acquireIndexLock(indexPath) {
  const lockPath = `${indexPath}.lock`
  try {
    const fd = fs.openSync(lockPath, 'wx')
    return { ok: true, fd, lockPath, committed: false }
  } catch (error) {
    if (error?.code === 'EEXIST') {
      return { ok: false, fd: null, lockPath, committed: false, code: 'EEXIST', reason: '索引正被另一个 Git 进程使用（index.lock 已存在），请稍后重试。' }
    }
    return { ok: false, fd: null, lockPath, committed: false, code: error?.code || '', reason: '无法锁定 Git 索引，真实索引未改动。' }
  }
}

/**
 * 把已验证的临时索引写进当前持有的 index.lock，再原子重命名到真实索引。
 * 这复用了 Git 自己的锁协议：外部 Git 写入在锁被持有期间会失败，不会与这次
 * 写入交错；重命名前真实索引保持原样。
 * @param {{ indexPath: string, tempPath: string, lock: ReturnType<typeof acquireIndexLock> }} input
 */
function writeCommittedIndex({ indexPath, tempPath, lock }) {
  if (!lock?.ok || typeof lock.fd !== 'number') return { ok: false, reason: '索引锁状态无效，真实索引未改动。' }
  try {
    const bytes = fs.readFileSync(tempPath)
    fs.ftruncateSync(lock.fd, 0)
    let offset = 0
    while (offset < bytes.length) offset += fs.writeSync(lock.fd, bytes, offset, bytes.length - offset, offset)
    fs.fsyncSync(lock.fd)
    fs.closeSync(lock.fd)
    lock.fd = null
    fs.renameSync(lock.lockPath, indexPath)
    lock.committed = true
    return { ok: true, reason: '' }
  } catch {
    return { ok: false, reason: '索引写入未完成，真实索引未改动，请重试。' }
  }
}

function releaseIndexLock(lock) {
  if (!lock) return
  if (typeof lock.fd === 'number') {
    try { fs.closeSync(lock.fd) } catch { /* 已关闭 */ }
    lock.fd = null
  }
  if (!lock.committed) {
    try { fs.unlinkSync(lock.lockPath) } catch { /* 已不存在 */ }
  }
}

module.exports = {
  INDEX_VERIFY_MAX_BYTES,
  indexEntryKey,
  indexFormatReason,
  parseIndexEntries,
  sameIndexEntries,
  onlyTargetChanged,
  readIndexEntries,
  readIndexBlob,
  writeTemporaryIndex,
  removeFileQuietly,
  acquireIndexLock,
  writeCommittedIndex,
  releaseIndexLock,
}
