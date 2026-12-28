const { StringDecoder } = require('node:string_decoder')
const { redactCredentials } = require('./git-command-service.cjs')
const { fileArgs } = require('./file-args.mjs')
const { isRepositoryRelativePath } = require('./repository-service.cjs')

const commitLimit = 500
const hitLimit = 200
const scanLimit = 32 * 1024 * 1024
const lineLimit = 64 * 1024
const failed = reason => ({ ok: false, reason })

// Redact the whole line before cropping. Otherwise a cut URL can expose a
// password even though the complete URL would have been masked.
function snippet(line, query) {
  const text = redactCredentials(line)
  const start = Math.max(0, text.indexOf(query) - 90)
  const end = start + query.length + 180
  return (start ? '…' : '') + text.slice(start, end) + (text.length > end ? '…' : '')
}

// A NUL at the start of a line is reserved for commit headers. Within a hunk,
// lines starting with +++ or --- are ordinary code, never file headers.
function scanChanges(query) {
  const decoder = new StringDecoder('utf8')
  const hits = []
  let commit
  let scanned = 0
  let bytes = 0
  let before = ''
  let after = ''
  let hunk = false
  let oldLine = 0
  let newLine = 0
  let carry = ''
  let oversized = false
  let skipped = false
  let stopped = false

  function consume(line, tooLong) {
    if (tooLong) skipped = true
    if (line.startsWith('\0')) {
      if (scanned === commitLimit) return false
      const [, hash, subject] = line.split('\0')
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) throw new Error('Invalid history header')
      commit = { hash, subject: tooLong ? '' : redactCredentials(subject).slice(0, 200) }
      scanned++
      hunk = false
      before = after = ''
    } else if (line.startsWith('diff --git ')) {
      hunk = false
      before = after = ''
    } else if (!hunk && line.startsWith('--- ')) {
      before = tooLong ? '' : line.slice(4).replace(/\t$/, '')
    } else if (!hunk && line.startsWith('+++ ')) {
      after = tooLong ? '' : line.slice(4).replace(/\t$/, '')
    } else if (line.startsWith('@@ ')) {
      const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      if (!range || !commit || !before || !after) throw new Error('Invalid patch header')
      oldLine = Number(range[1])
      newLine = Number(range[2])
      hunk = true
    } else if (hunk && (line[0] === '-' || line[0] === '+')) {
      const added = line[0] === '+'
      const number = added ? newLine++ : oldLine++
      if (tooLong || !line.includes(query, 1)) return true
      if (hits.length === hitLimit) return false
      const path = redactCredentials(added ? after : before)
      hits.push({ ...commit, path: path.slice(0, 1024), line: number, change: line[0], text: snippet(line.slice(1), query) })
    } else if (hunk && line[0] === ' ') {
      oldLine++
      newLine++
    }
    return true
  }

  function filter(chunk, stopReading) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    const remaining = scanLimit - bytes
    bytes += buffer.length
    const pieces = decoder.write(buffer.subarray(0, remaining)).split('\n')
    for (let i = 0; i < pieces.length; i++) {
      if (!oversized) {
        carry += pieces[i]
        if (carry.length > lineLimit) {
          oversized = true
          carry = carry.slice(0, lineLimit)
        }
      }
      if (i === pieces.length - 1) break
      if (!consume(carry.replace(/\r$/, ''), oversized)) {
        stopped = true
        break
      }
      carry = ''
      oversized = false
    }
    if (stopped || bytes > scanLimit) {
      stopped = true
      stopReading()
    }
    // Never append patch bytes or matches to the command ledger.
    return ''
  }

  return {
    filter,
    result(record) {
      if (record.timedOut) return failed('搜索超时，请限定文件或目录再试。')
      if (!record.ok && !stopped) return failed('无法读取代码变更，请检查本地提交历史后重试。')
      return { ok: true, hits, scanned, truncated: stopped || skipped || !!carry || record.outputTruncated }
    },
  }
}

async function searchHistoryCode(repository, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => key !== 'query' && key !== 'path')) return failed('代码搜索条件无效。')
  const { query, path = '' } = input
  if (typeof query !== 'string' || !query.trim() || query.length > 256 || /[\r\n]/.test(query) || query.includes('\0')) {
    return failed('请输入不超过 256 个字符的单行代码。')
  }
  if (typeof path !== 'string' || (path && (!isRepositoryRelativePath(path) || /^[A-Za-z]:/.test(path)))) {
    return failed('请输入仓库内的相对文件或目录路径。')
  }
  // Searching the patch instead of passing -G/-S keeps the literal needle
  // out of argv, finds replacements with unchanged occurrence counts and
  // never interprets user code as an expression.
  const search = scanChanges(query)
  const argv = fileArgs([
    '-c', 'core.quotePath=false', 'log', '--format=%x00%H%x00%s', '--encoding=UTF-8',
    '--no-notes', '--no-show-signature', '--no-color', '--no-ext-diff', '--no-textconv',
    '--no-prefix', '--no-relative', '--root', '--no-merges', '--full-history',
    '--find-renames', '-l100', '--ignore-submodules=all', '--patch', '--unified=0',
    '--max-count=' + (commitLimit + 1), 'HEAD',
  ], path ? [path.replace(/\\/g, '/')] : [])
  const record = await repository.commands.run({
    cwd: repository.cwd, argv, intent: 'Search code changes', source: 'background',
    filterStdout: search.filter, retainOutput: false, timeoutMs: 20_000,
    env: { GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
  })
  return search.result(record)
}

module.exports = { searchHistoryCode }
