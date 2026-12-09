const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')

// 校验临时索引时允许读取的上限。超大文件会先被拒绝，而不是把整份内容读进内存。
const INDEX_VERIFY_MAX_BYTES = 16 * 1024 * 1024
// Git 对象 ID 可能是 SHA-1（40 位）或 SHA-256（64 位）。
const INDEX_OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
// 已知的 index 扩展。link/sdir 表示首版无法可靠保留的索引格式；其余是 Git
// 自带的缓存或解析信息，可以随索引字节原样复制。未知签名一律拒绝。
const KNOWN_INDEX_EXTENSIONS = new Set(['TREE', 'REUC', 'UNTR', 'FSMN', 'EOIE', 'IEOT', 'link', 'sdir'])
// 事务本身与方向无关，但拒绝原因要指向用户刚做的操作。默认保持「按行暂存」，
// 取消暂存路径显式传入 unstage，得到方向正确的同一条说明。
function operationLabel(options) {
  return options?.operation === 'unstage' ? '按行取消暂存' : '按行暂存'
}
const REASON_INDEX_FORMAT = '无法可靠解析 Git 索引格式，请刷新后重试；如仍失败请使用整文件操作。'

function indexEntryKey(filePath, stage) {
  return `${filePath}\u0000${stage}`
}

/**
 * 跳过索引条目，返回每个条目的字节范围和扩展区起点。只读结构，不解析路径内容。
 * @param {Buffer} bytes
 * @param {number} hashLength
 * @returns {{ version: number, entries: Array<{ start: number, end: number }>, extensionsOffset: number, checksumOffset: number } | null}
 */
function indexLayout(bytes, hashLength) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 + hashLength) return null
  if (![20, 32].includes(hashLength)) return null
  if (bytes.subarray(0, 4).toString('ascii') !== 'DIRC') return null
  const version = bytes.readUInt32BE(4)
  if (![2, 3, 4].includes(version)) return null
  const entryCount = bytes.readUInt32BE(8)
  const checksumOffset = bytes.length - hashLength
  const entries = []
  let offset = 12
  const fixedLength = 40 + hashLength + 2
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + fixedLength > checksumOffset) return null
    const start = offset
    const flags = bytes.readUInt16BE(offset + 40 + hashLength)
    let position = offset + fixedLength
    if (version >= 3 && (flags & 0x4000)) position += 2
    if (position > checksumOffset) return null
    if (version === 4) {
      // v4 路径是「前缀剥离长度 varint + 后缀」，没有 8 字节对齐填充。
      let byte
      let encoded = 0
      do {
        if (position >= checksumOffset || encoded > 5) return null
        byte = bytes[position]
        position += 1
        encoded += 1
      } while (byte & 0x80)
      const terminator = bytes.indexOf(0, position)
      if (terminator < 0 || terminator >= checksumOffset) return null
      offset = terminator + 1
    } else {
      const terminator = bytes.indexOf(0, position)
      if (terminator < 0 || terminator >= checksumOffset) return null
      const entryLength = terminator + 1 - offset
      offset += Math.ceil(entryLength / 8) * 8
    }
    if (offset > checksumOffset) return null
    entries.push({ start, end: offset })
  }
  return { version, entries, extensionsOffset: offset, checksumOffset }
}

/**
 * 从真实索引字节中定位条目之后的扩展头，不解析扩展内容，也不做全文搜索。
 * 扩展区由 4 字节签名、4 字节网络序长度和内容组成，最后是索引校验和。
 * @param {Buffer} bytes
 * @param {number} hashLength 20（SHA-1）或 32（SHA-256）
 * @param {{ operation?: 'stage' | 'unstage' }} [options]
 * @returns {{ ok: boolean, reason: string, extensions: string[] }}
 */
function inspectIndexBytes(bytes, hashLength, options = {}) {
  const operation = operationLabel(options)
  const malformed = { ok: false, reason: REASON_INDEX_FORMAT, extensions: [] }
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 + hashLength) return malformed
  if (![20, 32].includes(hashLength)) return malformed
  if (bytes.subarray(0, 4).toString('ascii') !== 'DIRC') return malformed
  const version = bytes.readUInt32BE(4)
  if (![2, 3, 4].includes(version)) return { ok: false, reason: `这个 Git 索引版本暂不支持${operation}，请使用整文件操作。`, extensions: [] }
  const layout = indexLayout(bytes, hashLength)
  if (!layout) return malformed
  const extensions = []
  let offset = layout.extensionsOffset
  while (offset < layout.checksumOffset) {
    if (offset + 8 > layout.checksumOffset) return malformed
    const signature = bytes.toString('ascii', offset, offset + 4)
    const length = bytes.readUInt32BE(offset + 4)
    if (!/^[A-Za-z]{4}$/.test(signature)) return malformed
    if (length > layout.checksumOffset - offset - 8) return malformed
    extensions.push(signature)
    offset += 8 + length
  }
  if (offset !== layout.checksumOffset) return malformed
  // 校验和覆盖扩展区（含 offset 字节），确保快照本身完整。
  const actual = createHash(hashLength === 32 ? 'sha256' : 'sha1')
    .update(bytes.subarray(0, layout.checksumOffset))
    .digest('hex')
  if (actual !== bytes.subarray(layout.checksumOffset).toString('hex')) return malformed
  if (extensions.includes('link')) return { ok: false, reason: `仓库启用了 split index，${operation}无法可靠保留该索引格式；请使用整文件操作。`, extensions }
  if (extensions.includes('sdir')) return { ok: false, reason: `仓库启用了 sparse index，${operation}无法可靠保留该索引格式；请使用整文件操作。`, extensions }
  const unknown = extensions.find((signature) => !KNOWN_INDEX_EXTENSIONS.has(signature))
  if (unknown) return { ok: false, reason: `Git 索引包含无法识别的扩展，${operation}无法可靠保留；请使用整文件操作。`, extensions }
  return { ok: true, reason: '', extensions }
}

/**
 * 把所有条目的 stat 缓存清零并重算校验和。随后让 Git 在临时索引上执行
 * `update-index --refresh`：干净文件会重新写入有效缓存，已修改文件保持失效，
 * 后续只读 status 只扫描真正有改动的文件。
 * @param {Buffer} bytes
 * @param {number} hashLength
 * @returns {{ ok: boolean, reason: string, bytes: Buffer | null }}
 */
function clearIndexStat(bytes, hashLength) {
  const layout = indexLayout(bytes, hashLength)
  if (!layout) return { ok: false, reason: REASON_INDEX_FORMAT, bytes: null }
  const next = Buffer.from(bytes)
  for (const entry of layout.entries) {
    next.fill(0, entry.start, entry.start + 24)
    next.fill(0, entry.start + 28, entry.start + 40)
  }
  next.fill(0, layout.checksumOffset)
  const digest = createHash(hashLength === 32 ? 'sha256' : 'sha1').update(next.subarray(0, layout.checksumOffset)).digest()
  digest.copy(next, layout.checksumOffset)
  return { ok: true, reason: '', bytes: next }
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
 * @param {{ cwd: string, indexFile?: string, operation?: 'stage' | 'unstage' }} options
 */
async function readIndexEntries(commands, { cwd, indexFile = '', operation }) {
  const { record, stdout } = await commands.runCapturingOutput({
    argv: ['ls-files', '-s', '-z'],
    intent: 'Read index entries',
    source: 'background',
    cwd,
    env: indexFile ? { GIT_INDEX_FILE: indexFile } : null,
    maxOutputBytes: INDEX_VERIFY_MAX_BYTES,
  })
  if (!record.ok) return { ok: false, reason: '无法读取 Git 索引条目，请刷新后重试。', entries: new Map(), record }
  if (record.outputTruncated) return { ok: false, reason: `Git 索引条目超出可验证上限，无法安全${operationLabel({ operation })}。`, entries: new Map(), record }
  const parsed = parseIndexEntries(stdout)
  return { ...parsed, record }
}

/**
 * 读取索引中某个 blob 的原始内容。调用方用它与预期内容逐字比较。
 * @param {{ runCapturingOutput: Function }} commands
 * @param {{ cwd: string, oid: string, operation?: 'stage' | 'unstage' }} options
 */
async function readIndexBlob(commands, { cwd, oid, operation }) {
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
  if (record.outputTruncated) return { ok: false, reason: `文件内容超出${operationLabel({ operation })}校验上限，请使用整文件操作。`, content: '', record }
  return { ok: true, reason: '', content: stdout, record }
}

/**
 * 解析 `git ls-files -s -v -z` 的条目：`<tag> <mode> <oid> <stage>\t<path>`。
 * `-v` 的大小写编码了条目自身的标志：`H` 普通、`h` assume-unchanged、
 * `S` skip-worktree、`s` 两者都有。这里只接受指定路径的 stage 0 条目。
 * @param {string} raw
 * @param {string} filePath
 * @returns {{ tag: string, mode: string, oid: string } | null}
 */
function parseTaggedIndexEntry(raw, filePath) {
  for (const record of String(raw ?? '').split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    if (tab <= 0) continue
    if (record.slice(tab + 1) !== filePath) continue
    const [tag, mode, oid, stage] = record.slice(0, tab).split(' ')
    if (!tag || !mode || !oid || stage !== '0') continue
    return { tag, mode, oid }
  }
  return null
}

/**
 * 读取指定路径在索引里的条目标志。路径必须是字面路径：`file[1].txt` 不能
 * 退化成匹配 `file1.txt` 的 glob，也不接受未合并索引的其他 stage。
 * @param {{ runCapturingOutput: Function }} commands
 * @param {{ cwd: string, indexFile?: string, filePath: string }} options
 */
async function readIndexEntryTag(commands, { cwd, indexFile = '', filePath }) {
  const { record, stdout } = await commands.runCapturingOutput({
    argv: ['--literal-pathspecs', 'ls-files', '-s', '-v', '-z', '--', filePath],
    intent: 'Read index entry flags',
    source: 'background',
    cwd,
    env: indexFile ? { GIT_INDEX_FILE: indexFile } : null,
    maxOutputBytes: 4096,
  })
  if (!record.ok) return { ok: false, reason: '无法读取 Git 索引条目标志，请刷新后重试。', tag: '', oid: '' }
  if (record.outputTruncated) return { ok: false, reason: 'Git 索引条目标志超出可读取上限。', tag: '', oid: '' }
  const entry = parseTaggedIndexEntry(stdout, filePath)
  if (!entry) return { ok: false, reason: '所选文件不在 Git 索引中，请刷新后重试。', tag: '', oid: '' }
  return { ok: true, reason: '', tag: entry.tag, oid: entry.oid }
}

/**
 * 条目标志：`git apply` 会重建被修改的条目并丢掉这两个位，因此临时索引必须
 * 在 apply 之后把它们恢复回去。
 * @param {string} tag
 */
function indexEntryFlags(tag) {
  return {
    assumeUnchanged: tag === 'h' || tag === 's',
    skipWorktree: tag === 'S' || tag === 's',
  }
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
 * @param {{ indexPath: string, tempPath: string, lock: ReturnType<typeof acquireIndexLock>, bytes?: Buffer | null }} input
 */
function writeCommittedIndex({ indexPath, tempPath, lock, bytes = null }) {
  if (!lock?.ok || typeof lock.fd !== 'number') return { ok: false, reason: '索引锁状态无效，真实索引未改动。' }
  try {
    const data = Buffer.isBuffer(bytes) ? bytes : fs.readFileSync(tempPath)
    fs.ftruncateSync(lock.fd, 0)
    let offset = 0
    while (offset < data.length) offset += fs.writeSync(lock.fd, data, offset, data.length - offset, offset)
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
  inspectIndexBytes,
  clearIndexStat,
  parseIndexEntries,
  parseTaggedIndexEntry,
  readIndexEntryTag,
  indexEntryFlags,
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
