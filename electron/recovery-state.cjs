const fs = require('node:fs')
const path = require('node:path')
const { resolveGitDirectory } = require('./repository-service.cjs')
const { digest, localPath, operationKey, readRegular, safeRelative } = require('./conflict-file.cjs')

const invalid = '无法完整核实当前操作。请先在终端运行 git status，核对后再处理。'
const complex = '此序列包含额外命令、自动贮藏或需要交互的步骤。请在终端核对并处理。'
const unresolved = '请先解决并暂存所有冲突文件。'
const empty = '当前提交没有暂存改动。请核对后跳过，或在终端处理空提交。'
const unstaged = '还有未暂存的改动。请先核对工作区和暂存区。'
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const requireState = (condition, message = invalid) => { if (!condition) throw new Error(message) }
const isRecovery = kind => kind === 'cherry-pick' || kind === 'rebase'
const has = (git, name) => {
  try { return fs.lstatSync(path.join(git, name)) }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null }
}

function picks(text) {
  return text.split(/\r?\n/).filter(line => line.trim() && !line.startsWith('#')).map(line => {
    const match = /^(?:pick|p)[ \t]+([a-f0-9]{4,64})(?:[ \t]|$)/.exec(line)
    requireState(match, complex)
    return match[1]
  })
}

function branchName(name) {
  requireState(name.startsWith('refs/heads/') && safeRelative(name) && !/[\s~^?*[\]]/.test(name) &&
    !name.includes('..') && !name.includes('@{'))
  return name
}

// Branch and sequence state live in the worktree Git directory, even when
// refs are shared. Bind the complete set of control files, including the
// prepared message, without returning their contents to the renderer.
function readMarkers(root, kind) {
  const git = resolveGitDirectory(root)
  requireState(git && isRecovery(kind))
  const keys = [operationKey(root)]
  const present = name => has(git, name)
  const apply = present('rebase-apply')
  const merge = present('rebase-merge')
  const sequence = present('sequencer')
  const cherry = kind === 'cherry-pick'
  requireState(!present('MERGE_HEAD') && !present('REVERT_HEAD') && !present('index.lock'))
  if (cherry) requireState(!apply && !merge && !present('REBASE_HEAD'))
  else requireState(!present('CHERRY_PICK_HEAD') && !sequence && !!apply !== !!merge)

  let budget = 16 * 1024 * 1024
  const take = name => {
    const { key, bytes } = readRegular(localPath(git, name), budget)
    budget -= bytes.length
    keys.push([name, key].join('='))
    return bytes
  }
  const text = bytes => {
    const value = bytes.toString('utf8').trimEnd()
    requireState(!value.includes('\ufffd') && !value.includes('\0'))
    return value
  }
  const head = text(take('HEAD'))
  const commit = text(take(cherry ? 'CHERRY_PICK_HEAD' : 'REBASE_HEAD'))
  requireState(oid.test(commit))
  if (cherry || present('MERGE_MSG')) requireState(take('MERGE_MSG').length > 0)
  const dir = cherry ? (sequence ? 'sequencer' : '') : apply ? 'rebase-apply' : 'rebase-merge'
  const files = new Map()
  if (dir) {
    const directory = present(dir)
    requireState(directory?.isDirectory())
    const names = fs.readdirSync(localPath(git, dir)).sort()
    requireState(names.length <= 512)
    for (const name of names) files.set(name, take(dir + '/' + name))
  }
  const get = name => { requireState(files.has(name)); return text(files.get(name)) }
  const key = digest(JSON.stringify(keys))
  if (cherry) {
    const branch = oid.test(head) ? '' : branchName(head.replace(/^ref: /, ''))
    const todo = sequence ? picks(get('todo')) : [commit]
    requireState(todo.length && commit.startsWith(todo[0]))
    const original = sequence ? get('head') : ''
    const safety = sequence ? get('abort-safety') : ''
    if (sequence) {
      requireState(oid.test(original) && oid.test(safety))
      requireState(!files.has('opts'), complex)
    }
    return { kind, key, branch, commit, original, safety, onto: '', pending: todo.slice(1), step: sequence ? null : 1, total: sequence ? null : 1 }
  }

  requireState(oid.test(head) && !files.has('applying'))
  const branch = get('head-name') === 'detached HEAD' ? '' : branchName(get('head-name'))
  const original = get('orig-head')
  const onto = get('onto')
  requireState(oid.test(original) && oid.test(onto))
  requireState(!['autostash', 'update-refs', 'strategy', 'strategy_opts', 'gpg_sign_opt', 'amend', 'squash-onto',
    'message-squash', 'message-fixup', 'current-fixups'].some(name => files.has(name)), complex)
  const step = Number(get(apply ? 'next' : 'msgnum'))
  const total = Number(get(apply ? 'last' : 'end'))
  requireState(Number.isSafeInteger(step) && Number.isSafeInteger(total) && step > 0 && step <= total && total - step < 512)
  requireState(get(apply ? 'original-commit' : 'stopped-sha') === commit)
  requireState(get(apply ? 'final-commit' : 'message') && get('author-script'))
  let pending
  if (apply) {
    requireState(files.has('rebasing') && get('abort-safety') === head)
    pending = []
    for (let n = step + 1; n <= total; n++) {
      const id = get(String(n).padStart(4, '0')).split(' ', 2)[1]
      requireState(oid.test(id))
      pending.push(id)
    }
  } else {
    const previous = picks(get('done'))
    requireState(previous.length && commit.startsWith(previous.at(-1)), complex)
    pending = picks(get('git-rebase-todo'))
    requireState(pending.length === total - step, complex)
  }
  return { kind, key, branch, commit, original, safety: head, onto, pending, step, total }
}

function readChanges(raw) {
  const rows = raw.split('\0')
  requireState(rows.pop() === '' && rows.length <= 512)
  const changes = rows.map(row => {
    const status = row.slice(0, 2)
    const name = row.slice(3)
    requireState(row[2] === ' ' && /^[ MADUT]{2}$/.test(status) && safeRelative(name))
    const conflict = status.includes('U') || status === 'AA' || status === 'DD'
    return { path: name, conflict, staged: !conflict && status[0] !== ' ', unstaged: !conflict && status[1] !== ' ' }
  })
  const unmerged = changes.filter(file => file.conflict).length
  const staged = changes.filter(file => file.staged).length
  const blocked = unmerged ? unresolved : changes.some(file => file.unstaged) ? unstaged : !staged ? empty : ''
  return { changes, unmerged, staged, blocked }
}

function summary(markers, state) {
  const { kind, step, total, branch, commit, onto, original, pending } = markers
  return {
    kind, step, total, branch, commit, onto, original, remaining: pending.length,
    unmerged: state.unmerged, staged: state.staged,
    availability: { continue: !state.blocked, skip: true, abort: true },
    reason: state.blocked,
  }
}

module.exports = { readMarkers, readChanges, summary, isRecovery, invalid, complex, requireState, oid }
