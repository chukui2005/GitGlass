const { isBranchInput } = require('./repository-service.cjs')
const { check, GitHubFault } = require('./github-client.cjs')
const { pullDetail, runDetail, sha, id } = require('./github-views.cjs')

async function tip(client, name) {
  const data = await client.call('/branches/' + encodeURIComponent(name))
  check(data.name === name, 'stale')
  return sha(data.commit?.sha)
}

async function createPlan(client, input, local, localTip) {
  const { title, body, base } = input
  check(local.branch && local.branch !== base, 'branch')
  check(isBranchInput(base) && base !== '.' && !/[\s\p{Cc}\\~^:?*[\]]|\.\./u.test(base) &&
    typeof title === 'string' && title.trim() && title.length <= 256 && !/\p{Cc}/u.test(title) &&
    typeof body === 'string' && body.length <= 20_000 && !body.includes('\0'))
  check(input.branch === local.branch, 'stale')
  const [source, pushed, baseSha] = await Promise.all([
    localTip(local.branch),
    tip(client, local.branch).catch(error => {
      if (error instanceof GitHubFault && error.message === 'missing') throw new GitHubFault('push')
      throw error
    }),
    tip(client, base),
  ])
  check(source === pushed, 'push')
  return {
    kind: 'create', title: title.trim(), body, draft: input.draft === true, branch: local.branch,
    sha: source, base, baseSha,
  }
}

async function prepareAction(session, input, local, localTip) {
  const { client, summary } = session
  check(summary.login, 'signIn')
  switch (input?.kind) {
    case 'create': return createPlan(client, input, local, localTip)
    case 'merge': {
      check(summary.mergeMethods.includes(input.method), 'blocked')
      const { pr, ready, checks, refs } = await pullDetail(client, input.id, input.method)
      check(ready, 'blocked')
      return {
        kind: 'merge', id: pr.number, title: pr.title, sha: pr.sha, ...refs,
        baseSha: pr.baseSha, method: input.method,
        checks: checks.rows.map(({ id, attempt }) => ({ id, attempt })).sort((a, b) => a.id - b.id),
      }
    }
    case 'rerun': {
      const { run } = await runDetail(client, input.id, true)
      check(run.state === 'completed' && run.conclusion === 'failure', 'blocked')
      return {
        kind: 'rerun', id: run.id, number: run.number, attempt: run.attempt,
        sha: run.sha, title: run.name, branch: run.branch,
      }
    }
    default: throw new GitHubFault('invalid')
  }
}

async function executeAction(client, plan, onSend) {
  const write = (path, method, data = undefined) => client.call(path, method, data, onSend)
  if (plan.kind === 'create') {
    const { title, body, branch, base, draft } = plan
    const response = await write('/pulls', 'POST', { title, body, head: branch, base, draft })
    return { view: 'pull', id: id(response?.number, 'uncertain') }
  }
  if (plan.kind === 'merge') {
    const result = await write('/pulls/' + id(plan.id) + '/merge', 'PUT', { sha: plan.sha, merge_method: plan.method })
    check(typeof result?.merged === 'boolean', 'uncertain')
    check(result.merged, 'blocked')
    return { view: 'pull', id: plan.id }
  }
  check(plan.kind === 'rerun')
  await write('/actions/runs/' + id(plan.id) + '/rerun-failed-jobs', 'POST')
  return { view: 'run', id: plan.id }
}

module.exports = { prepareAction, executeAction }
