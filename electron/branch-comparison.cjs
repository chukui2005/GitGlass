const { randomUUID } = require('node:crypto')
const { isFullMergeRef } = require('./merge-service.cjs')
const { parseNameStatusZ } = require('./git-parsers.cjs')
const { redactCredentials, waitForGitReads } = require('./git-command-service.cjs')
const { fileArgs } = require('./file-args.mjs')

const pickAgain = '请选择两个不同的本地分支或远程跟踪分支。'
const moved = '分支已移动或不可用，请刷新分支后重新比较。'
const incomplete = '无法完整读取文件清单。请缩小比较范围或在终端查看。'
const unavailable = '无法比较分支，请检查本地提交是否完整后重试。'
const unreadable = '无法读取这份文件差异，请重新比较。'
const refFormat = '--format=%(refname)%09%(objectname)%09%(objecttype)%09%(symref)'
const diffOptions = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '--find-renames', '--ignore-submodules=none']
const fileLimit = 2000
const failed = reason => ({ ok: false, reason })
const branch = value => isFullMergeRef(value) && /^refs\/(heads|remotes)\//.test(value)

function readFiles(raw) {
  const files = parseNameStatusZ(raw)
  // Reject lossy UTF-8 decoding, a partial last row or skipped fields. A
  // partially decoded path must never become the pathspec for another file.
  if (files.length > fileLimit || raw.includes('\ufffd')) return null
  const roundTrip = files.map(({ status, oldPath, path }) =>
    [status, ...(oldPath ? [oldPath] : []), path].join('\0') + '\0').join('')
  return roundTrip === raw ? files : null
}

class BranchComparison {
  constructor(repository) {
    this.repository = repository
    this.views = new Map()
  }

  async read(cwd, argv, intent, maxOutputBytes) {
    return this.repository.commands.runCapturingOutput({
      cwd, argv, intent, source: 'background', maxOutputBytes, retainOutput: false,
      env: { GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
    })
  }

  async resolve(cwd, base, target) {
    const { record, stdout } = await this.read(cwd, ['for-each-ref', refFormat, '--', base, target],
      'Resolve branch comparison tips', 8192)
    if (!record.ok || record.outputTruncated) return null
    const tips = new Map()
    for (const row of stdout.split(/\r?\n/)) {
      const [ref, oid, type, symref] = row.split('\t')
      if (type === 'commit' && symref === '' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) tips.set(ref, oid)
    }
    return tips.has(base) && tips.has(target) ? [tips.get(base), tips.get(target)] : null
  }

  async compare(base, target) {
    if (!branch(base) || !branch(target) || base === target) return failed(pickAgain)
    const cwd = this.repository.cwd
    const tips = await this.resolve(cwd, base, target)
    if (!tips) return failed(moved)
    const [left, right] = tips
    // Symmetric difference counts unique commits. The patch is a directed
    // comparison of the actual tips, including changes on the base side.
    const [counts, changes] = await waitForGitReads([
      this.read(cwd, ['rev-list', '--left-right', '--count', `${left}...${right}`, '--'], 'Count branch-only commits', 128),
      this.read(cwd, [...diffOptions, '--name-status', '-z', left, right, '--'], 'List branch comparison files', 1024 * 1024),
    ])
    const pair = /^(\d+)\s+(\d+)$/.exec(counts.stdout.trim())
    if (!counts.record.ok || counts.record.outputTruncated || !pair || !changes.record.ok) return failed(unavailable)
    const files = changes.record.outputTruncated ? null : readFiles(changes.stdout)
    if (!files) return failed(incomplete)
    const id = randomUUID()
    this.views.set(id, { cwd, base, target, left, right, files })
    if (this.views.size > 4) this.views.delete(this.views.keys().next().value)
    return {
      ok: true, id, files,
      base: { ref: base, commit: left, unique: Number(pair[1]) },
      target: { ref: target, commit: right, unique: Number(pair[2]) },
    }
  }

  async file(id, index) {
    const view = this.views.get(id)
    if (!view || view.cwd !== this.repository.cwd || !Number.isInteger(index) || !view.files[index]) return failed(moved)
    const { cwd, base, target, left, right, files } = view
    const tips = await this.resolve(cwd, base, target)
    if (!tips || tips[0] !== left || tips[1] !== right) return failed(moved)
    const { oldPath, path } = files[index]
    const argv = fileArgs([...diffOptions, '--patch', left, right], oldPath ? [oldPath, path] : [path])
    const { record, stdout } = await this.read(cwd, argv, 'Read branch comparison patch', 1024 * 1024)
    if (!record.ok || !stdout) return failed(unreadable)
    const binary = /^Binary files .+ differ$/m.test(stdout) || stdout.includes('\0')
    return { ok: true, diff: binary ? '' : redactCredentials(stdout), binary, truncated: !!record.outputTruncated }
  }
}

module.exports = { BranchComparison }
