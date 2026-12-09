const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const {
  indexEntryKey,
  inspectIndexBytes,
  clearIndexStat,
  parseIndexEntries,
  parseTaggedIndexEntry,
  indexEntryFlags,
  sameIndexEntries,
  onlyTargetChanged,
  writeTemporaryIndex,
  removeFileQuietly,
  acquireIndexLock,
  writeCommittedIndex,
  releaseIndexLock,
} = require('../../electron/index-transaction.cjs')

const oid = (character) => character.repeat(40)
const entry = (mode, object, stage, filePath) => `${mode} ${object} ${stage}\t${filePath}\0`

describe('index transaction entry parsing', () => {
  it('keeps every stage of an unmerged path instead of overwriting by path', () => {
    const raw = [
      entry('100644', oid('a'), 0, 'one.txt'),
      entry('100755', oid('b'), 0, 'dir/two file.txt'),
      entry('100644', oid('c'), 1, 'conf.txt'),
      entry('100644', oid('d'), 2, 'conf.txt'),
      entry('100644', oid('e'), 3, 'conf.txt'),
    ].join('')
    const parsed = parseIndexEntries(raw)
    expect(parsed.ok).toBe(true)
    expect(parsed.entries.size).toBe(5)
    expect(parsed.entries.get(indexEntryKey('conf.txt', '2'))).toEqual({ mode: '100644', oid: oid('d'), stage: '2' })
    expect(parsed.entries.get(indexEntryKey('dir/two file.txt', '0'))).toEqual({ mode: '100755', oid: oid('b'), stage: '0' })
  })

  it('accepts SHA-256 object IDs and rejects malformed records', () => {
    expect(parseIndexEntries(entry('100644', 'f'.repeat(64), 0, 'sha256.txt')).ok).toBe(true)
    expect(parseIndexEntries('100644 abcdef 0 missing-tab')).toMatchObject({ ok: false })
    expect(parseIndexEntries('100644 not-an-oid 0\tfile.txt\0')).toMatchObject({ ok: false })
    expect(parseIndexEntries('bad record\0')).toMatchObject({ ok: false })
  })
})

describe('index entry flags', () => {
  const tagged = (tag, mode, object, stage, filePath) => `${tag} ${mode} ${object} ${stage}\t${filePath}\0`

  it('accepts only the exact path at stage 0 and reads its assume/skip flags', () => {
    const raw = [
      tagged('h', '100644', oid('a'), 0, 'file1.txt'),
      tagged('S', '120000', oid('b'), 0, 'file[1].txt'),
    ].join('')
    expect(parseTaggedIndexEntry(raw, 'file[1].txt')).toEqual({ tag: 'S', mode: '120000', oid: oid('b') })
    expect(parseTaggedIndexEntry(raw, 'file1.txt')).toEqual({ tag: 'h', mode: '100644', oid: oid('a') })
    // 未合并索引的其他 stage 不属于「这个文件」。
    const unmerged = tagged('M', '100644', oid('c'), 2, 'conf.txt')
    expect(parseTaggedIndexEntry(unmerged, 'conf.txt')).toBeNull()
    expect(parseTaggedIndexEntry(raw, 'missing.txt')).toBeNull()
    expect(parseTaggedIndexEntry('', 'file1.txt')).toBeNull()
  })

  it('maps tags to the two index flags git apply drops', () => {
    expect(indexEntryFlags('H')).toEqual({ assumeUnchanged: false, skipWorktree: false })
    expect(indexEntryFlags('h')).toEqual({ assumeUnchanged: true, skipWorktree: false })
    expect(indexEntryFlags('S')).toEqual({ assumeUnchanged: false, skipWorktree: true })
    expect(indexEntryFlags('s')).toEqual({ assumeUnchanged: true, skipWorktree: true })
    expect(indexEntryFlags('')).toEqual({ assumeUnchanged: false, skipWorktree: false })
  })
})

describe('index entry comparison', () => {  const baseline = parseIndexEntries([
    entry('100644', oid('a'), 0, 'target.txt'),
    entry('100644', oid('b'), 0, 'other.txt'),
    entry('100644', oid('c'), 1, 'conf.txt'),
    entry('100644', oid('d'), 2, 'conf.txt'),
  ].join('')).entries

  it('compares mode, object ID and stage regardless of map order', () => {
    const reordered = parseIndexEntries([
      entry('100644', oid('d'), 2, 'conf.txt'),
      entry('100644', oid('b'), 0, 'other.txt'),
      entry('100644', oid('c'), 1, 'conf.txt'),
      entry('100644', oid('a'), 0, 'target.txt'),
    ].join('')).entries
    expect(sameIndexEntries(baseline, reordered)).toBe(true)
    const changed = new Map(baseline)
    changed.set(indexEntryKey('other.txt', '0'), { mode: '100755', oid: oid('b'), stage: '0' })
    expect(sameIndexEntries(baseline, changed)).toBe(false)
    const extra = new Map(baseline)
    extra.set(indexEntryKey('added.txt', '0'), { mode: '100644', oid: oid('e'), stage: '0' })
    expect(sameIndexEntries(baseline, extra)).toBe(false)
  })

  it('accepts only a content change of the target stage 0 entry', () => {
    const after = new Map(baseline)
    after.set(indexEntryKey('target.txt', '0'), { mode: '100644', oid: oid('f'), stage: '0' })
    expect(onlyTargetChanged(baseline, after, 'target.txt')).toBe(true)

    const modeChanged = new Map(after)
    modeChanged.set(indexEntryKey('target.txt', '0'), { mode: '100755', oid: oid('f'), stage: '0' })
    expect(onlyTargetChanged(baseline, modeChanged, 'target.txt')).toBe(false)

    const otherChanged = new Map(after)
    otherChanged.set(indexEntryKey('other.txt', '0'), { mode: '100644', oid: oid('f'), stage: '0' })
    expect(onlyTargetChanged(baseline, otherChanged, 'target.txt')).toBe(false)

    const otherAdded = new Map(after)
    otherAdded.set(indexEntryKey('added.txt', '0'), { mode: '100644', oid: oid('f'), stage: '0' })
    expect(onlyTargetChanged(baseline, otherAdded, 'target.txt')).toBe(false)

    expect(onlyTargetChanged(baseline, after, 'missing.txt')).toBe(false)
  })
})

describe('index extension detection', () => {
  const hashLength = 20

  function entryBytes(version, name = 'a.txt') {
    const fixed = Buffer.alloc(40 + hashLength + 2)
    fixed.writeUInt32BE(0o100644, 24)
    fixed.fill(0x11, 40, 40 + hashLength)
    fixed.writeUInt16BE(0, 40 + hashLength)
    if (version === 4) {
      // 前缀剥离长度 0 的单字节 varint，随后是完整路径。
      return Buffer.concat([fixed, Buffer.from([0]), Buffer.from(name), Buffer.from([0])])
    }
    const unpadded = Buffer.concat([fixed, Buffer.from(name), Buffer.from([0])])
    const padding = (8 - (unpadded.length % 8)) % 8
    return Buffer.concat([unpadded, Buffer.alloc(padding)])
  }

  function buildIndex({ version = 2, entries = 1, extensions = [], corruptChecksum = false }) {
    const header = Buffer.alloc(12)
    header.write('DIRC', 0, 'ascii')
    header.writeUInt32BE(version, 4)
    header.writeUInt32BE(entries, 8)
    const body = [header]
    for (let index = 0; index < entries; index += 1) body.push(entryBytes(version, `file-${index}.txt`))
    for (const extension of extensions) {
      const head = Buffer.alloc(8)
      head.write(extension.signature, 0, 'ascii')
      head.writeUInt32BE(extension.data ? extension.data.length : 0, 4)
      body.push(head, extension.data || Buffer.alloc(0))
    }
    const content = Buffer.concat(body)
    const checksum = createHash('sha1').update(content).digest()
    if (corruptChecksum) checksum[0] ^= 0xff
    return Buffer.concat([content, checksum])
  }

  it('reads DIRC v2/v4 and known extension headers without parsing their contents', () => {
    for (const version of [2, 4]) {
      const result = inspectIndexBytes(buildIndex({ version, extensions: [{ signature: 'TREE' }, { signature: 'UNTR' }, { signature: 'FSMN', data: Buffer.from([1, 2, 3]) }] }), hashLength)
      expect(result.ok, `${version}: ${result.reason}`).toBe(true)
      expect(result.extensions).toEqual(['TREE', 'UNTR', 'FSMN'])
    }
  })

  it('detects split and sparse index extensions from the actual bytes', () => {
    const split = inspectIndexBytes(buildIndex({ extensions: [{ signature: 'link' }] }), hashLength)
    expect(split.ok).toBe(false)
    expect(split.reason).toContain('split index')
    const sparse = inspectIndexBytes(buildIndex({ extensions: [{ signature: 'sdir' }] }), hashLength)
    expect(sparse.ok).toBe(false)
    expect(sparse.reason).toContain('sparse index')
  })

  it('rejects unknown extensions, malformed extension lengths and checksum mismatches', () => {
    expect(inspectIndexBytes(buildIndex({ extensions: [{ signature: 'ZZZZ' }] }), hashLength).reason).toContain('无法识别')
    const malformed = buildIndex({ extensions: [{ signature: 'TREE' }] })
    const extensionStart = 12 + entryBytes(2).length
    malformed.writeUInt32BE(0xffff, extensionStart + 4)
    expect(inspectIndexBytes(malformed, hashLength).reason).toContain('无法可靠解析')
    expect(inspectIndexBytes(buildIndex({ corruptChecksum: true }), hashLength).reason).toContain('无法可靠解析')
    expect(inspectIndexBytes(Buffer.from('nope'), hashLength).reason).toContain('无法可靠解析')
  })

  it('clears stat cache fields only and keeps mode/object/flags/extensions with a valid checksum', () => {
    const original = buildIndex({ entries: 2, extensions: [{ signature: 'TREE' }] })
    // 模拟 git apply 刷新 stat：ctime、mtime、size 都指向工作区文件。
    original.writeUInt32BE(123, 12)
    original.writeUInt32BE(456, 12 + 8)
    original.writeUInt32BE(14, 12 + 36)
    const cleared = clearIndexStat(original, hashLength)
    expect(cleared.ok, cleared.reason).toBe(true)
    const bytes = cleared.bytes
    // ctime/mtime/dev/ino 与 uid/gid/size 清零；mode 位于 24..27，不能被清掉。
    for (const offset of [0, 4, 8, 12, 16, 20, 28, 32, 36]) expect(bytes.readUInt32BE(12 + offset)).toBe(0)
    expect(bytes.readUInt32BE(12 + 24)).toBe(0o100644)
    // 对象 ID 与扩展保持不变，校验和重新计算后仍可通过完整解析。
    expect(bytes.subarray(12 + 40, 12 + 60)).toEqual(original.subarray(12 + 40, 12 + 60))
    const inspected = inspectIndexBytes(bytes, hashLength)
    expect(inspected).toMatchObject({ ok: true, extensions: ['TREE'] })
    // 原缓冲区不被就地修改。
    expect(original.readUInt32BE(12)).toBe(123)
    expect(clearIndexStat(Buffer.from('bad'), hashLength).ok).toBe(false)
  })
})

describe('index lock transaction files', () => {
  let directory
  beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-index-transaction-')) })
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }))

  it('copies the index to a temporary file, locks exclusively and atomically replaces the index', () => {
    const indexPath = path.join(directory, 'index')
    fs.writeFileSync(indexPath, 'old index')
    const tempPath = writeTemporaryIndex(indexPath, fs.readFileSync(indexPath))
    expect(fs.readFileSync(tempPath, 'utf8')).toBe('old index')

    const lock = acquireIndexLock(indexPath)
    expect(lock.ok).toBe(true)
    // 第二个写入者必须失败在同名的 Git 锁上。
    const second = acquireIndexLock(indexPath)
    expect(second.ok).toBe(false)
    expect(second.reason).toContain('index.lock')

    fs.writeFileSync(tempPath, 'new index')
    expect(writeCommittedIndex({ indexPath, tempPath, lock })).toMatchObject({ ok: true })
    expect(fs.readFileSync(indexPath, 'utf8')).toBe('new index')
    releaseIndexLock(lock)
    expect(fs.existsSync(`${indexPath}.lock`)).toBe(false)
    // 临时文件由调用方清理，重命名后仍然存在。
    expect(fs.existsSync(tempPath)).toBe(true)
    removeFileQuietly(tempPath)
    expect(fs.existsSync(tempPath)).toBe(false)
  })

  it('leaves the real index untouched when the verified content cannot be written', () => {
    const indexPath = path.join(directory, 'index')
    fs.writeFileSync(indexPath, 'old index')
    const lock = acquireIndexLock(indexPath)
    expect(lock.ok).toBe(true)
    const failed = writeCommittedIndex({ indexPath, tempPath: path.join(directory, 'missing'), lock })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toContain('真实索引未改动')
    expect(fs.readFileSync(indexPath, 'utf8')).toBe('old index')
    releaseIndexLock(lock)
    expect(fs.existsSync(`${indexPath}.lock`)).toBe(false)
  })
})
