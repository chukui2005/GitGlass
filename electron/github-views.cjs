const { isCommitHash } = require('./repository-service.cjs')
const { check, GitHubFault } = require('./github-client.cjs')

const text = (value, length = 256) => typeof value === 'string'
  ? value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').slice(0, length) : ''
function id(value, failure = 'invalid') {
  check(Number.isSafeInteger(value) && value > 0, failure)
  return value
}
function sha(value) {
  check(isCommitHash(value) && value === value.toLowerCase(), 'incomplete')
  return value
}

function matchesRepo(client, repo) {
  return repo?.full_name?.toLowerCase() === client.slug.toLowerCase()
}

async function repositoryInfo(client) {
  const meta = await client.call('')
  check(matchesRepo(client, meta), 'stale')
  const mergeMethods = []
  if (meta.permissions?.push === true) {
    if (meta.allow_rebase_merge === true) mergeMethods.push('rebase')
    if (meta.allow_squash_merge === true) mergeMethods.push('squash')
    if (meta.allow_merge_commit === true) mergeMethods.push('merge')
  }
  return { defaultBranch: text(meta.default_branch), mergeMethods }
}

function pull(row) {
  return {
    number: id(row.number), title: text(row.title), author: text(row.user?.login),
    head: text(row.head?.label || row.head?.ref), base: text(row.base?.ref),
    draft: row.draft === true, sha: sha(row.head?.sha), state: text(row.state),
  }
}

function workflow(row) {
  return {
    id: id(row.id), attempt: id(row.run_attempt), name: text(row.name || row.display_title),
    title: text(row.display_title), branch: text(row.head_branch), sha: sha(row.head_sha),
    state: text(row.status), conclusion: text(row.conclusion), number: id(row.run_number),
  }
}

function page(rows, project, count = rows?.length) {
  check(Array.isArray(rows), 'incomplete')
  return { rows: rows.slice(0, 20).map(project), more: count > 20 }
}

async function optionalActions(request) {
  try { return await request }
  catch (error) {
    if (!(error instanceof GitHubFault) || !['missing', 'denied'].includes(error.message)) throw error
    return null
  }
}

async function runs(client, hash = '') {
  const result = await client.call('/actions/runs?per_page=21' + (hash ? '&head_sha=' + sha(hash) : ''))
  const { total_count, workflow_runs } = result
  check(Number.isSafeInteger(total_count) && total_count >= workflow_runs?.length, 'incomplete')
  const resultPage = page(workflow_runs, workflow, total_count)
  if (total_count > workflow_runs.length) resultPage.more = true
  check(!hash || resultPage.rows.every(run => run.sha === hash), 'stale')
  return resultPage
}

const isFailed = result => ['failure', 'timed_out'].includes(result.conclusion)

function failedJob(job) {
  const steps = (job.steps || []).filter(isFailed)
  return { id: id(job.id), name: text(job.name), steps: steps.slice(0, 20).map(step => text(step.name)) }
}

async function runDetail(client, runId, summary = false) {
  const run = workflow(await client.call('/actions/runs/' + id(runId)))
  check(run.id === runId, 'stale')
  if (summary || !isFailed(run)) return { run }
  const path = '/actions/runs/' + run.id + '/attempts/' + run.attempt + '/jobs?per_page=100'
  const response = await optionalActions(client.call(path))
  if (!response) return { run, jobsDenied: true }
  const { jobs, total_count } = response
  check(Array.isArray(jobs), 'incomplete')
  const failed = jobs.filter(isFailed)
  return { run, jobs: failed.map(failedJob), more: jobs.length < total_count }
}

function exactRef(value) {
  check(value && value === text(value), 'incomplete')
  return value
}

async function pullDetail(client, number, mergeMethod = '') {
  const raw = await client.call('/pulls/' + id(number))
  const pr = pull(raw)
  check(pr.number === number && matchesRepo(client, raw.base?.repo), 'stale')
  const state = raw.merged ? 'merged' : pr.state !== 'open' ? 'closed' : pr.draft ? 'draft'
    : raw.mergeable === false ? 'dirty' : raw.mergeable !== true ? 'unknown' : text(raw.mergeable_state) || 'unknown'
  const sameRepository = matchesRepo(client, raw.head?.repo)
  const mergeable = sameRepository && state === 'clean'
  if (mergeMethod) check(mergeable, 'blocked')
  // A merge must compare the refs themselves, never shortened display labels.
  const refs = mergeMethod ? { branch: exactRef(raw.head.ref), base: exactRef(raw.base.ref) } : null
  const details = { ...pr, state, sameRepository, baseSha: sha(raw.base?.sha), files: raw.changed_files, commits: raw.commits }
  const [checks, repo] = await Promise.all([
    optionalActions(runs(client, pr.sha)), mergeMethod ? repositoryInfo(client) : null,
  ])
  if (mergeMethod) check(repo.mergeMethods.includes(mergeMethod), 'blocked')
  const green = checks && !checks.more && checks.rows.every(run =>
    run.state === 'completed' && ['success', 'neutral', 'skipped'].includes(run.conclusion))
  return { pr: details, checks, ready: mergeable && Boolean(green), ...(refs && { refs }) }
}

async function readView(client, input, branch) {
  switch (input?.view) {
    case 'pulls': {
      const scope = input.mine ? '&head=' + encodeURIComponent(client.slug.split('/')[0] + ':' + branch) : ''
      check(!input.mine || branch, 'branch')
      return page(await client.call('/pulls?state=open&per_page=21' + scope), pull)
    }
    case 'pull': return pullDetail(client, input.id)
    case 'runs': return runs(client)
    case 'run': return runDetail(client, input.id, input.summary === true)
    case 'releases': {
      const rows = await client.call('/releases?per_page=21')
      check(Array.isArray(rows), 'incomplete')
      return page(rows.filter(row => !row.draft), row => ({
        id: id(row.id), tag: text(row.tag_name), title: text(row.name), prerelease: row.prerelease === true,
        date: text(row.published_at, 10), count: row.assets?.length || 0,
      }), rows.length)
    }
    default: throw new GitHubFault('invalid')
  }
}

function githubPage(slug, input) {
  const prefix = 'https://github.com/' + slug
  switch (input?.view) {
    case 'pull': return prefix + '/pull/' + id(input.id)
    case 'run': return prefix + '/actions/runs/' + id(input.id)
    case 'job': return prefix + '/actions/runs/' + id(input.id) + '/job/' + id(input.job)
    case 'releases': return prefix + '/releases'
    case 'pulls': return prefix + '/pulls'
    case 'runs': return prefix + '/actions'
    case 'release':
      check(typeof input.tag === 'string' && input.tag.length > 0 && input.tag.length <= 256 &&
        !/[\s\p{Cc}\\?#]/u.test(input.tag) && !input.tag.split('/').some(part => !part || part === '.' || part === '..'))
      return prefix + '/releases/tag/' + input.tag.split('/').map(encodeURIComponent).join('/')
    default: throw new GitHubFault('invalid')
  }
}

module.exports = { githubPage, id, pullDetail, readView, repositoryInfo, runDetail, sha, text }
