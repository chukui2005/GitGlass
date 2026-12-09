// Bounded, read-only parsing for `git blame --porcelain`.
//
// The selected commit and path are the only inputs. Porcelain output repeats
// commit metadata only when a commit appears for the first time, so the parser
// keeps a per-commit cache while it walks the lines in file order.
const BLAME_MAX_FILE_BYTES = 512 * 1024
const BLAME_MAX_LINES = 2000
const BLAME_MAX_OUTPUT_BYTES = 2 * 1024 * 1024

const HEADER = /^([0-9a-f]{40,64}) (\d+) (\d+)(?: (\d+))?$/
const OBJECT_INFO = /^([0-9a-f]{40,64}) (blob|tree|commit) (\d+)$/
const METADATA = /^([a-z][a-z-]*) (.*)$/

// The only metadata fields the blame view renders. `filename` is deliberately
// not used: it is C-quoted by Git and the requested path is already known.
const KNOWN_METADATA = new Set([
  'author',
  'author-mail',
  'author-time',
  'author-tz',
  'committer',
  'committer-mail',
  'committer-time',
  'committer-tz',
  'summary',
  'previous',
  'boundary',
  // Porcelain emits the blamed path here. It is C-quoted and not rendered: the
  // requested path is authoritative and is returned separately.
  'filename',
])

/**
 * Format a Git porcelain author time as an ISO-8601 value in the author's
 * timezone, matching `%aI` used by the rest of the history view.
 *
 * @param {string | number} epochSeconds
 * @param {string} [timezone] e.g. `+0800`
 * @returns {string} empty when Git did not provide a usable timestamp
 */
function formatBlameDate(epochSeconds, timezone) {
  const seconds = Number(epochSeconds)
  if (!Number.isSafeInteger(seconds) || seconds < 0) return ''
  const match = /^([+-])(\d{2})(\d{2})$/.exec(String(timezone || ''))
  const offsetMinutes = match
    ? (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]))
    : 0
  const date = new Date((seconds + offsetMinutes * 60) * 1000)
  if (Number.isNaN(date.getTime())) return ''
  const iso = date.toISOString().replace(/\.\d{3}Z$/, '')
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const absolute = Math.abs(offsetMinutes)
  return `${iso}${sign}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`
}

/**
 * Count logical lines in a blob read. An empty blob has zero lines; a final
 * newline terminates the last line instead of creating an extra empty one.
 *
 * @param {string} text
 * @returns {number}
 */
function countBlameLines(text) {
  if (!text) return 0
  const newlines = (text.match(/\n/g) || []).length
  return text.endsWith('\n') ? newlines : newlines + 1
}

/**
 * @typedef {{ ok: true, lines: object[], lineCount: number } | { ok: false, reason: string, tooLarge?: boolean, lineCount?: number }} BlameParseResult
 */

/**
 * Parse `git blame --porcelain` output into one row per file line.
 *
 * @param {string} stdout raw porcelain output, before credential redaction
 * @param {{ maxLines?: number }} [options]
 * @returns {BlameParseResult}
 */
function parseBlamePorcelain(stdout, { maxLines = BLAME_MAX_LINES } = {}) {
  if (typeof stdout !== 'string') return { ok: false, reason: '逐行历史输出格式无效。' }
  const rows = []
  const metadataByHash = new Map()
  let pending = null

  /** @returns {BlameParseResult} */
  const finishBlame = () => {
    if (!pending) return { ok: true, lines: rows, lineCount: rows.length }
    // A trailing header without its TAB-prefixed line means Git output was cut
    // or malformed. Never publish a partial attribution.
    return { ok: false, reason: '逐行历史输出不完整，请刷新后重试。' }
  }

  const rememberMetadata = (hash, key, value) => {
    const current = metadataByHash.get(hash) || {}
    current[key] = value
    metadataByHash.set(hash, current)
  }

  for (const rawLine of stdout.split('\n')) {
    if (!rawLine) continue
    if (rawLine.startsWith('\t')) {
      if (!pending) return { ok: false, reason: '逐行历史输出缺少行首信息，请刷新后重试。' }
      const meta = metadataByHash.get(pending.hash) || {}
      const content = rawLine.slice(1).replace(/\r$/, '')
      rows.push({
        line: pending.finalLine,
        content,
        hash: pending.hash,
        shortHash: pending.hash.slice(0, 7),
        author: typeof meta.author === 'string' ? meta.author : '',
        authorEmail: typeof meta['author-mail'] === 'string' ? meta['author-mail'].replace(/^<|>$/g, '') : '',
        authoredAt: formatBlameDate(meta['author-time'], meta['author-tz']),
        summary: typeof meta.summary === 'string' ? meta.summary : '',
      })
      if (rows.length > maxLines) {
        return { ok: false, reason: `文件超过 ${maxLines} 行，逐行历史首版不读取这么大的文件。`, tooLarge: true, lineCount: rows.length }
      }
      pending = null
      continue
    }

    const header = HEADER.exec(rawLine.startsWith('^') ? rawLine.slice(1) : rawLine)
    if (header) {
      pending = { hash: header[1].toLowerCase(), finalLine: Number(header[3]) }
      // Final line numbers are the file line numbers. A gap or reorder means the
      // output cannot be trusted to match the selected revision.
      if (!Number.isSafeInteger(pending.finalLine) || pending.finalLine !== rows.length + 1) {
        return { ok: false, reason: '逐行历史行号不连续，请刷新后重试。' }
      }
      continue
    }

    if (!pending) return { ok: false, reason: '逐行历史输出格式无效，请刷新后重试。' }
    // Older Git versions can emit `boundary` as a standalone metadata line.
    // `--root` suppresses it, but accepting it keeps the parser compatible.
    if (rawLine === 'boundary') continue
    const metadata = METADATA.exec(rawLine)
    if (metadata && KNOWN_METADATA.has(metadata[1])) {
      rememberMetadata(pending.hash, metadata[1], metadata[2])
      continue
    }
    return { ok: false, reason: '逐行历史输出格式无效，请刷新后重试。' }
  }

  return finishBlame()
}

/**
 * Read the blob identity, type and size from `git cat-file --batch-check`
 * output. A missing path is reported as `missing`, not as a zero-byte file.
 *
 * @param {string} stdout
 * @returns {{ ok: true, objectId: string, type: string, size: number } | { ok: false, reason: string }}
 */
function parseBlameObjectInfo(stdout) {
  // The explicit union annotation is what lets callers narrow on `ok`.
  const first = String(stdout || '').split(/\r?\n/).find(Boolean) || ''
  const match = OBJECT_INFO.exec(first)
  if (!match) return { ok: false, reason: '该提交中不存在此文件路径。' }
  const size = Number(match[3])
  if (!Number.isSafeInteger(size) || size < 0) return { ok: false, reason: '无法读取该文件的大小。' }
  return { ok: true, objectId: match[1].toLowerCase(), type: match[2], size }
}

module.exports = {
  BLAME_MAX_FILE_BYTES,
  BLAME_MAX_LINES,
  BLAME_MAX_OUTPUT_BYTES,
  countBlameLines,
  formatBlameDate,
  parseBlameObjectInfo,
  parseBlamePorcelain,
}
