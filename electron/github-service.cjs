const { isDeepStrictEqual } = require('node:util')
const { GitHubClient, GitHubFault, githubSlug, check } = require('./github-client.cjs')
const { githubPage, readView, repositoryInfo, sha, text } = require('./github-views.cjs')
const { prepareAction, executeAction } = require('./github-actions.cjs')

const intent = { create: 'Create pull request', merge: 'Merge pull request', rerun: 'Rerun failed jobs' }

function failed(error) {
  return { ok: false, reason: error instanceof GitHubFault ? error.message : 'unavailable' }
}

function auditTarget(slug, action, target) {
  if (action.kind === 'rerun') return slug + '/actions/runs/' + action.id + '/attempts/' + action.attempt
  const number = target?.id || action.id
  return number ? slug + '#' + number : slug + '@' + action.sha.slice(0, 10)
}

function hasRemote(remotes, { remote, slug }) {
  return remotes.some(row => row.remote === remote && row.slug === slug)
}

function remotesFor(output) {
  const remotes = []
  for (const row of output.split('\n')) {
    const match = /^([a-zA-Z0-9_][\w./-]*)\t(\S+) \(fetch\)$/.exec(row)
    if (!match) continue
    const slug = githubSlug(match[2])
    if (slug) remotes.push({ remote: match[1], slug })
  }
  return remotes
}

class GitHubService {
  constructor(repository, openPage, request = fetch) {
    this.repository = repository
    this.openPage = openPage
    this.request = request
    this.session = null
    this.pending = null
  }

  async git(argv) {
    const { commands, cwd } = this.repository
    check(cwd, 'local')
    const { record, stdout } = await commands.runCapturingOutput({
      argv, cwd, intent: 'Check GitHub remote', retainOutput: false, source: 'background',
      env: { GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
    })
    check(record.ok && !record.outputTruncated && !stdout.includes('\ufffd'), 'local')
    return stdout.replace(/\r?\n$/, '')
  }

  async local(needBranch = false) {
    const [remotes, branch] = await Promise.all([
      this.git(['remote', '-v']), needBranch ? this.git(['branch', '--show-current']) : '',
    ])
    const rows = remotesFor(remotes)
    const active = this.session?.summary
    const expired = Boolean(active && !hasRemote(rows, active))
    if (expired) this.disconnect()
    return { remotes: rows, branch, expired }
  }

  disconnect() {
    this.cancel(this.pending?.operationId)
    this.session?.client.close()
    this.session = null
    return { ok: true }
  }

  async status() {
    try {
      return { ok: true, ...await this.local(), session: this.session?.summary }
    } catch (error) { return failed(error) }
  }

  async connect(input) {
    const { remote, slug, token = '' } = input || {}
    let client
    try {
      this.disconnect()
      const local = await this.local()
      check(hasRemote(local.remotes, { remote, slug }), 'local')
      client = new GitHubClient(slug, token, this.request)
      const [repo, account] = await Promise.all([repositoryInfo(client), token ? client.call('/user') : null])
      const login = text(account?.login)
      check(!token || login, 'auth')
      const summary = {
        slug, remote, login, defaultBranch: repo.defaultBranch, mergeMethods: login ? repo.mergeMethods : [],
        id: this.repository.commands.createOperationId(),
      }
      this.session = { client, summary }
      return { ok: true, ...local, session: summary }
    } catch (error) {
      client?.close()
      return failed(error)
    }
  }

  async withSession(sessionId, action, needBranch = false) {
    try {
      const active = this.session
      check(active && active.summary.id === sessionId, 'session')
      const local = await this.local(needBranch)
      check(this.session === active, 'session')
      const data = await action(active, local)
      check(this.session === active, 'session')
      return { ok: true, ...data }
    } catch (error) {
      return failed(error)
    }
  }

  read(sessionId, input) {
    return this.withSession(sessionId, async ({ client }, { branch }) =>
      ({ ...await readView(client, input, branch), branch }), input?.view === 'pulls')
  }

  open(sessionId, input) {
    return this.withSession(sessionId, async ({ summary }) => {
      await this.openPage(githubPage(summary.slug, input))
      return {}
    })
  }

  inspect(session, input, local) {
    return prepareAction(session, input, local, async branch =>
      sha(await this.git(['rev-parse', '--verify', 'refs/heads/' + branch])))
  }

  cancel(operationId) {
    if (!this.pending || this.pending.operationId !== operationId) return false
    clearTimeout(this.pending.timer)
    this.pending = null
    return true
  }

  prepare(sessionId, input) {
    this.cancel(this.pending?.operationId)
    return this.withSession(sessionId, async (session, local) => {
      const action = await this.inspect(session, input, local)
      const operationId = this.repository.commands.createOperationId()
      const lifetime = 5 * 60 * 1000
      const timer = setTimeout(() => this.cancel(operationId), lifetime)
      timer.unref?.()
      this.pending = { action, operationId, slug: session.summary.slug, expires: Date.now() + lifetime, timer }
      const plan = { ...action, operationId, slug: session.summary.slug }
      if ('checks' in plan) delete plan.checks
      return { plan }
    }, input?.kind === 'create')
  }

  async execute(sessionId, operationId) {
    const { commands, cwd } = this.repository
    const request = { argv: null, source: 'user', cwd, provider: 'github' }
    const reject = fields => commands.recordRejection({ ...fields, displayNote: '未发送 GitHub 写入请求' })
    const plan = this.pending
    if (!this.cancel(operationId)) {
      // Do not keep an unrecognized operation ID supplied by the renderer.
      reject({ ...request, intent: 'Confirm GitHub action' })
      return { ok: false, reason: 'expired' }
    }
    const { action, slug } = plan
    const creating = action.kind === 'create'
    let submitted = false
    const result = await this.withSession(sessionId, async (session, local) => {
      check(Date.now() < plan.expires, 'expired')
      const fresh = await this.inspect(session, action, local)
      check(Date.now() < plan.expires, 'expired')
      check(isDeepStrictEqual(fresh, action), 'stale')
      // A remote or the checked-out branch may have changed during the HTTP reads.
      const [current, head] = await Promise.all([
        this.local(creating), creating ? this.git(['rev-parse', '--verify', 'HEAD']) : null,
      ])
      check(this.session === session, 'session')
      check(!creating || (current.branch === action.branch && head === action.sha), 'stale')
      check(Date.now() < plan.expires, 'expired')
      const target = await executeAction(session.client, action, () => { submitted = true })
      return { target }
    }, creating)
    const audit = { ...request, operationId, intent: intent[action.kind], target: auditTarget(slug, action, result.target) }
    if (submitted) {
      commands.recordOutcome({ ...audit, ok: result.ok, uncertain: result.reason === 'uncertain', displayNote: 'GitHub API' })
    } else reject(audit)
    return result
  }
}

module.exports = { GitHubService }
