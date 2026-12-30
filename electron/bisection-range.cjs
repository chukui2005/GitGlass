const { inspectGit, OID, LIMIT } = require('./diagnostic-git.cjs')
const { check } = require('./worktree-inventory.cjs')
const { redactCredentials, waitForGitReads } = require('./git-command-service.cjs')

const INVALID = '请输入 7 位以上的提交号或 HEAD，并确认提交在本地可用。'
const RANGE = '正常提交必须是异常提交的祖先，两个提交不能相同。'
const INCOMPLETE = '无法确定剩余提交。请检查本地历史和 Git 版本。'

async function resolveCommit(repository, value) {
  check(typeof value === 'string' && /^(?:HEAD|[0-9a-f]{7,64})$/i.test(value), INVALID)
  const revision = value.toUpperCase() === 'HEAD' ? 'HEAD' : value.toLowerCase()
  const { stdout } = await inspectGit(repository, ['rev-parse', '--verify', '--end-of-options', revision + '^{commit}'],
    'Resolve bisection commit', { reason: INVALID })
  const oid = stdout.trim()
  check(OID.test(oid) && (revision === 'HEAD' || oid.startsWith(revision)), INVALID)
  return oid
}

async function startRange(repository, input) {
  const [good, bad] = await waitForGitReads([
    resolveCommit(repository, input.good), resolveCommit(repository, input.bad),
  ])
  check(good !== bad, RANGE)
  await inspectGit(repository, ['merge-base', '--is-ancestor', good, bad], 'Check bisection range', { reason: RANGE })
  return { good, originalBad: bad, history: [] }
}

function mark(range, verdict) {
  check(range.current && ['good', 'bad', 'skip'].includes(verdict), INCOMPLETE)
  const { oid, subject } = range.current
  return {
    good: range.good, originalBad: range.originalBad, initial: range.initial,
    history: [...range.history, { oid, subject, verdict }],
  }
}

function endpoints({ good, originalBad, history }) {
  const goods = [good]
  const skipped = new Set()
  let bad = originalBad
  for (const { oid, verdict } of history) {
    if (verdict === 'good') goods.push(oid)
    else if (verdict === 'bad') bad = oid
    else skipped.add(oid)
  }
  return { goods, skipped, bad }
}

// Do not retain a multi-megabyte command response behind a substring in a
// session that can outlive both the dialog and the originating tab.
const detached = value => Buffer.from(value).toString()

// Git ranks the entire reachable DAG by distance from both ends. Skipped
// commits remain in the possible set, but cannot be the next test.
function candidates(stdout, bad, skipped) {
  check(stdout.endsWith('\n'), INCOMPLETE)
  const lines = stdout.trimEnd().split('\n')
  check(lines.length <= 20000, LIMIT)
  const possible = new Set()
  let candidate = ''
  for (const line of lines) {
    const oid = line.split(' ', 1)[0]
    check(OID.test(oid) && oid.length === bad.length && !possible.has(oid), INCOMPLETE)
    possible.add(oid)
    if (!candidate && oid !== bad && !skipped.has(oid)) candidate = detached(oid)
  }
  check(possible.has(bad), INCOMPLETE)
  return { candidate, remaining: possible.size, suspects: candidate ? [] : [...possible].map(detached) }
}

async function calculate(repository, range) {
  check(range.history.length <= 150, LIMIT)
  const { goods, skipped, bad } = endpoints(range)
  const { stdout } = await inspectGit(repository,
    ['rev-list', '--bisect-all', bad, '--not', ...goods, '--'],
    'Rank remaining bisection commits', { reason: INCOMPLETE })
  const { candidate, remaining, suspects } = candidates(stdout, bad, skipped)
  const next = { ...range, initial: range.initial || remaining, remaining, suspects }
  if (!candidate && remaining > 1) return { ...next, current: null, firstBad: null }
  const oid = candidate || bad
  const result = await inspectGit(repository, ['show', '-s', '--no-show-signature', '--format=%s', oid, '--'],
    'Read bisection commit subject')
  const commit = { oid, subject: detached(redactCredentials(result.stdout.trim()).slice(0, 240)) }
  return {
    ...next, current: candidate ? commit : null, firstBad: remaining === 1 ? commit : null,
  }
}

module.exports = { startRange, mark, endpoints, candidates, calculate }
