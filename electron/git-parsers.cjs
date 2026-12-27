function statusKind(code) {
  if (code === 'A' || code === '?') return 'added'
  if (code === 'D') return 'deleted'
  if (code === 'R' || code === 'C') return 'renamed'
  return 'modified'
}

function parseStatus(raw) {
  const records = raw.split('\0').filter(Boolean)
  const files = []
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    const xy = record.slice(0, 2)
    const filePath = record.slice(3)
    // Porcelain uses the two columns as conflict codes here, not as two
    // independent staged and unstaged changes. There is no stage-0 blob yet.
    if (/^(DD|AU|UD|UA|DU|AA|UU)$/.test(xy)) {
      files.push({ path: filePath, oldPath: null, status: 'conflicted', area: 'unstaged' })
      continue
    }
    if (xy === '??') {
      files.push({ path: filePath, oldPath: null, status: 'added', area: 'unstaged' })
      continue
    }
    const renamed = xy.includes('R') || xy.includes('C')
    const oldPath = renamed ? records[++index] || null : null
    const add = (code, area) => {
      if (code === ' ') return
      files.push({ path: filePath, oldPath, status: statusKind(code), area })
    }
    add(xy[0], 'staged')
    add(xy[1], 'unstaged')
  }
  return files
}

function parseBranches(raw) {
  return raw.split('\n').filter(Boolean).map((line) => {
    const [name, head, hash, inWorktree] = line.split('\0')
    return { name, current: head === '*', hash, ...(head !== '*' && inWorktree === '+' ? { occupied: true } : {}) }
  })
}

function parseCommits(raw) {
  return raw.split('\n').filter(Boolean).map((line) => {
    const values = line.split('\x1f')
    if (values.length === 5) {
      const [hash, parents, subject, author, authoredAt] = values
      return { hash, parents: parents ? parents.split(' ') : [], subject, author, authoredAt }
    }
    const refsOf = (refs) => (refs ? refs.split(',').map((ref) => ref.trim()).filter(Boolean) : [])
    if (values.length >= 8) {
      const [hash, shortHash, parents, subject, author, authorEmail, authoredAt, refs] = values
      return { hash, shortHash: shortHash || hash?.slice(0, 7), parents: parents ? parents.split(' ') : [], subject, author, authorEmail, authoredAt, refs: refsOf(refs) }
    }
    const [hash, shortHash, parents, subject, author, authoredAt, refs] = values
    return { hash, shortHash: shortHash || hash?.slice(0, 7), parents: parents ? parents.split(' ') : [], subject, author, authoredAt, refs: refsOf(refs) }
  })
}

// 解析 `git show --format=%B%x1e%an%x1f%ae%x1f%aI --shortstat` 的结构化输出：
// 正文（%B，含完整提交说明）与作者、邮箱、时间用记录分隔符 \x1e 隔开，
// 元数据之间用 \x1f 隔开，统计行跟随在时间之后。
function parseCommitDetail(raw) {
  const text = String(raw || '')
  const separator = text.indexOf('\x1e')
  const messagePart = separator === -1 ? text : text.slice(0, separator)
  const metaPart = separator === -1 ? '' : text.slice(separator + 1)
  const [rawName, rawEmail, rawDateAndStat = ''] = metaPart.split('\x1f')
  const [authoredAt, ...statLines] = rawDateAndStat.split(/\r?\n/)
  const statText = statLines.join('\n')
  const filesMatch = statText.match(/(\d+) files? changed/)
  const plusMatch = statText.match(/(\d+) insertions?\(\+\)/)
  const minusMatch = statText.match(/(\d+) deletions?\(-\)/)
  const message = messagePart.replace(/\r?\n$/, '')
  return {
    message,
    subject: message.split(/\r?\n/)[0] || '',
    authorName: String(rawName || '').trim(),
    authorEmail: String(rawEmail || '').trim(),
    authoredAt: String(authoredAt || '').trim(),
    filesChanged: filesMatch ? Number(filesMatch[1]) : 0,
    insertions: plusMatch ? Number(plusMatch[1]) : 0,
    deletions: minusMatch ? Number(minusMatch[1]) : 0,
  }
}

function parseReflog(raw) {
  return raw.split('\n').filter(Boolean).map((line) => {
    const [hash, shortHash, selector, subject] = line.split('\x1f')
    const match = selector?.match(/@\{(.+)\}$/)
    return { hash, shortHash, selector, occurredAt: match?.[1] || '', action: selector || '', subject: subject || '' }
  }).filter((entry) => /^[0-9a-f]{40}$/i.test(entry.hash))
}

// `git diff --cached --numstat -z`：记录之间用 NUL 分隔，正文是「新增\t删除\t路径」。
// 二进制文件的两列都是 `-`；重命名把路径留空，紧跟 old 与 new 两条记录。
// 统计是可选信息，解析不出来的记录直接跳过，绝不编造 0。
function parseNumstat(raw) {
  const records = String(raw || '').split('\0')
  const entries = []
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (!record) continue
    const firstTab = record.indexOf('\t')
    const secondTab = record.indexOf('\t', firstTab + 1)
    if (firstTab <= 0 || secondTab < 0) continue
    const added = record.slice(0, firstTab)
    const deleted = record.slice(firstTab + 1, secondTab)
    let filePath = record.slice(secondTab + 1)
    if (!filePath) {
      const oldPath = records[index + 1] || ''
      const newPath = records[index + 2] || ''
      index += 2
      filePath = newPath || oldPath
    }
    if (!filePath) continue
    const binary = added === '-' || deleted === '-'
    entries.push({
      path: filePath,
      insertions: binary || !/^\d+$/.test(added) ? null : Number(added),
      deletions: binary || !/^\d+$/.test(deleted) ? null : Number(deleted),
      binary,
    })
  }
  return entries
}

// `git show --name-status -z` 的输出按 NUL 分段：
//   M\0path\0
//   R100\0old path\0new path\0
// -z 模式下路径不会再被 core.quotePath 引号化，中文和空格都是原样字节；
// 重命名/复制必须把「旧路径、新路径」都保留下来，删除则保留被删除的路径。
function parseNameStatusZ(raw) {
  const text = String(raw || '')
  // Each record is status + path(s) terminated by NUL. A missing final NUL
  // means the read was cut mid-record; never publish a guessed final path.
  if (!text) return []
  if (!text.endsWith('\0')) return []
  const fields = text.split('\0')
  const files = []
  for (let index = 0; index < fields.length; index += 1) {
    const status = fields[index]
    if (!status) continue
    // Once a field is not a status, the remaining NUL fields cannot be trusted
    // to align with paths; stop instead of inventing entries from stale offsets.
    if (!/^[A-Z][0-9]*$/.test(status)) break
    const firstPath = fields[index + 1]
    if (firstPath === undefined) break
    index += 1
    if (status[0] === 'R' || status[0] === 'C') {
      const newPath = fields[index + 1]
      if (newPath === undefined) break
      index += 1
      files.push({ status, path: newPath, oldPath: firstPath })
      continue
    }
    files.push({ status, path: firstPath, oldPath: null })
  }
  return files.filter((file) => file.path)
}

module.exports = { parseStatus, parseBranches, parseCommits, parseCommitDetail, parseReflog, parseNumstat, parseNameStatusZ }
