const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  indexEntryKey,
  indexFormatReason,
  parseIndexEntries,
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

describe('index entry comparison', () => {
  const baseline = parseIndexEntries([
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

describe('index format detection', () => {
  const header = (magic, version) => {
    const bytes = Buffer.alloc(12)
    bytes.write(magic, 0, 'ascii')
    bytes.writeUInt32BE(version, 4)
    return bytes
  }

  it('accepts DIRC v2, v3 and v4 and rejects unknown headers or versions', () => {
    for (const version of [2, 3, 4]) expect(indexFormatReason(header('DIRC', version))).toBe('')
    expect(indexFormatReason(header('XXXX', 2))).toContain('无法识别')
    expect(indexFormatReason(header('DIRC', 1))).toContain('版本')
    expect(indexFormatReason(header('DIRC', 5))).toContain('版本')
    expect(indexFormatReason(Buffer.alloc(3))).toContain('无法识别')
    expect(indexFormatReason(null)).toContain('无法识别')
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
