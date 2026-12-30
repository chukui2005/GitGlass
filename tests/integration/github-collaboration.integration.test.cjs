const { GitHubService } = require('../../electron/github-service.cjs')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')
const { reviewServices } = require('../support/review-repo.cjs')

const remote = { slug: 'example/workbench', remote: 'origin' }
const token = 'sandbox-credential'
const otherSha = 'b'.repeat(40)
const create = { kind: 'create', branch: 'feature/ui', title: 'Review keyboard focus', body: 'private review prose', base: 'main', draft: true }
const merge = { kind: 'merge', id: 8, method: 'rebase' }
const rerun = { kind: 'rerun', id: 12 }

describe('GitHub workbench sessions with local Git and an isolated API', () => {
  let tree, service, commands, browser, request, pr, run, sessionId, source, writes
  beforeEach(async () => {
    tree = temporaryWorktrees()
    await tree.init()
    await tree.git(['switch', '-qc', 'feature/ui'])
    await tree.git(['remote', 'add', 'origin', 'git@github.com:example/workbench.git'])
    await tree.git(['remote', 'add', 'other', 'https://ignored-user:private-value@git.invalid/path/repo'])
    source = await tree.git(['rev-parse', 'HEAD'])
    const services = reviewServices(tree.main)
    commands = services.commands
    const meta = { full_name: remote.slug, default_branch: 'main', allow_rebase_merge: true, permissions: { push: true } }
    pr = {
      number: 8, state: 'open', title: create.title, mergeable: true, mergeable_state: 'clean',
      head: { ref: 'feature/ui', repo: meta, sha: source }, base: { ref: 'main', repo: meta, sha: otherSha },
    }
    run = { id: 12, run_number: 6, name: 'Quality', run_attempt: 1, status: 'completed', head_sha: source, conclusion: 'success' }
    writes = []
    request = vi.fn(async (url, { method, body }) => {
      const path = url.slice('https://api.github.com'.length).replace('/repos/example/workbench', '')
      if (method !== 'GET') {
        writes.push([method, path, body && JSON.parse(body)])
        if (path === '/pulls') return Response.json({ number: 11 })
        if (path.endsWith('/merge')) return Response.json({ merged: true })
        if (path.endsWith('/rerun-failed-jobs')) return new Response(null, { status: 201, headers: { 'content-type': 'application/json' } })
      }
      if (path === '/user') return Response.json({ login: 'reviewer' })
      if (path === '') return Response.json(meta)
      if (path === '/branches/feature%2Fui') return Response.json({ name: 'feature/ui', commit: { sha: source } })
      if (path === '/branches/main') return Response.json({ name: 'main', commit: { sha: otherSha } })
      if (path === '/pulls/8') return Response.json(pr)
      if (path === '/pulls?state=open&per_page=21&head=example%3Afeature%2Fui') return Response.json([pr])
      if (path === '/actions/runs/12') return Response.json(run)
      if (path === '/actions/runs?per_page=21&head_sha=' + pr.head.sha || path === '/actions/runs?per_page=21') {
        return Response.json({ total_count: 1, workflow_runs: [run] })
      }
      if (path === '/actions/runs/12/attempts/1/jobs?per_page=100') return Response.json({
        jobs: [{ id: 200, name: 'Windows', conclusion: 'failure', steps: [
          { name: 'Build', conclusion: 'success' }, { name: 'Test', conclusion: 'failure' },
        ] }], total_count: 1,
      })
      if (path === '/releases?per_page=21') return Response.json([
        { id: 6, draft: true }, { id: 5, tag_name: 'v2-beta', prerelease: true }, { id: 4, tag_name: 'v1' },
      ])
      return new Response('private-value', { status: 404 })
    })
    browser = vi.fn()
    service = new GitHubService(services.repository, browser, request)
  })
  afterEach(() => {
    service?.disconnect()
    tree?.cleanup()
  })
  async function connect(value = token) {
    const connected = await service.connect({ ...remote, token: value })
    expect(connected.ok, connected.reason).toBe(true)
    expect(JSON.stringify(connected)).not.toContain(token)
    sessionId = connected.session.id
    return connected.session
  }
  function afterRead(path, change) {
    const original = request.getMockImplementation()
    request.mockImplementation(async (url, options) => {
      const response = await original(url, options)
      if (url.includes(path)) await change()
      return response
    })
  }
  async function prepare(input, expectedPlan) {
    const result = await service.prepare(sessionId, input)
    expect(result.ok, result.reason).toBe(true)
    if (expectedPlan) expect(result.plan).toMatchObject(expectedPlan)
    expect(result.plan).not.toHaveProperty('checks')
    return result.plan.operationId
  }

  it('does not phone home until connected and keeps a public visitor read-only', async () => {
    expect(await service.status()).toMatchObject({ ok: true, remotes: [remote] })
    expect(await service.connect({ remote: 'other', slug: remote.slug })).toMatchObject({ ok: false })
    expect(request).not.toHaveBeenCalled()
    const visitor = await connect('')
    expect(visitor.mergeMethods).toEqual([])
    expect((await service.read(sessionId, { view: 'pulls', mine: true })).rows[0].number).toBe(8)
    expect((await service.read(sessionId, { view: 'releases' })).rows.map(row => [row.tag, row.prerelease]))
      .toEqual([['v2-beta', true], ['v1', false]])
    expect(await service.prepare(sessionId, create)).toEqual({ ok: false, reason: 'signIn' })
    await service.open(sessionId, { view: 'pull', id: 8, url: 'file:///ignored' })
    expect(browser).toHaveBeenCalledWith('https://github.com/example/workbench/pull/8')
    expect(JSON.stringify(commands.history())).not.toContain('private-value')
    service.disconnect()
    expect(await service.read(sessionId, { view: 'runs' })).toEqual({ ok: false, reason: 'session' })
  })

  it('creates once after preview, preserving the local index and keeping sensitive text out of records', async () => {
    await connect()
    const before = await tree.git(['write-tree'])
    const plan = await prepare(create)
    expect(writes).toEqual([])
    expect(await service.execute(sessionId, plan)).toMatchObject({ ok: true, target: { view: 'pull', id: 11 } })
    expect((await service.execute(sessionId, plan)).ok).toBe(false)
    expect(writes).toEqual([['POST', '/pulls', {
      head: 'feature/ui', base: 'main', title: create.title, body: create.body, draft: true,
    }]])
    expect(await tree.git(['write-tree'])).toBe(before)
    expect(commands.history()).toContainEqual(expect.objectContaining({ operationId: plan, ok: true, argv: [], target: 'example/workbench#11' }))
    expect(JSON.stringify(commands.history())).not.toMatch(/sandbox-credential|private review prose|private-value/)
  })

  it('refuses an unpushed branch and expires the session before contacting a replacement remote', async () => {
    await connect()
    const operation = await prepare(create)
    await tree.git(['commit', '--allow-empty', '-qm', 'other'])
    expect(await service.execute(sessionId, operation)).toEqual({ ok: false, reason: 'push' })
    request.mockClear()
    await tree.git(['remote', 'set-url', 'origin', 'https://github.com/different/repo'])
    expect(await service.read(sessionId, { view: 'runs' })).toEqual({ ok: false, reason: 'session' })
    expect(request).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })

  it('requires fresh mergeability and matching head, verifies the pinned SHA in the PUT', async () => {
    await connect()
    pr.draft = true
    expect((await service.prepare(sessionId, merge)).reason).toBe('blocked')
    pr.draft = false
    run.status = 'in_progress'
    expect((await service.prepare(sessionId, merge)).reason).toBe('blocked')
    run.status = 'completed'
    const pending = await prepare(merge)
    pr.head.sha = run.head_sha = 'c'.repeat(40)
    expect((await service.execute(sessionId, pending)).reason).toBe('stale')
    expect((await service.execute(sessionId, await prepare(merge))).ok).toBe(true)
    expect(writes).toEqual([['PUT', '/pulls/8/merge', { sha: pr.head.sha, merge_method: 'rebase' }]])
  })

  it('refuses a previously green merge after another successful attempt or a change in permission', async () => {
    await connect()
    const first = await prepare(merge)
    run.run_attempt++
    expect((await service.execute(sessionId, first)).reason).toBe('stale')
    const second = await prepare(merge)
    pr.base.repo.allow_rebase_merge = false
    expect((await service.execute(sessionId, second)).reason).toBe('blocked')
    pr.base.repo.allow_rebase_merge = true
    const third = await prepare(merge)
    delete pr.base.repo.permissions.push
    expect((await service.execute(sessionId, third)).reason).toBe('blocked')
    expect((await connect()).mergeMethods).toEqual([])
    expect(writes).toEqual([])
  })

  it('refuses ambiguous branch names and binds a merge to the real source ref', async () => {
    await connect()
    pr.head.label = 'example:feature/ui'
    const plan = await prepare(merge)
    pr.head.ref = 'another-topic'
    expect((await service.execute(sessionId, plan)).reason).toBe('stale')
    pr.base.ref = 'release/'.repeat(34) + 'topic'
    expect((await service.prepare(sessionId, merge)).ok).toBe(false)
    pr.base.ref = 'two\u202ebranches'
    expect((await service.prepare(sessionId, merge)).ok).toBe(false)
    expect(writes).toEqual([])
  })

  it('keeps external and missing head repositories read-only, including a change after preview', async () => {
    await connect()
    const pending = await prepare(merge)
    pr.head.repo = { full_name: 'another/workbench' }
    const detail = await service.read(sessionId, { view: 'pull', id: pr.number })
    expect(detail).toMatchObject({ ok: true, ready: false, pr: { sameRepository: false } })
    request.mockClear()
    expect((await service.execute(sessionId, pending)).reason).toBe('blocked')
    expect(request).toHaveBeenCalledTimes(1)
    expect(commands.history()[0]).toMatchObject({ operationId: pending, rejected: true, argv: [] })
    pr.head.repo = null
    expect((await service.prepare(sessionId, merge)).reason).toBe('blocked')
    expect(writes).toEqual([])
  })

  it('rejects a local commit made while checking the destination branch', async () => {
    await connect()
    const pending = await prepare(create)
    afterRead('/branches/main', () => tree.git(['commit', '--allow-empty', '-qm', 'new tip']))
    expect(await service.execute(sessionId, pending)).toEqual({ ok: false, reason: 'stale' })
    expect(writes).toEqual([])
  })

  it('rechecks the chosen remote after fetching the final PR checks', async () => {
    await connect()
    const pending = await prepare(merge)
    afterRead('/actions/runs?', () => tree.git(['remote', 'set-url', 'origin', 'https://github.com/elsewhere/workbench']))
    expect(await service.execute(sessionId, pending)).toEqual({ ok: false, reason: 'session' })
    expect(commands.history()[0]).toMatchObject({ operationId: pending, rejected: true, exitCode: null })
    expect(writes).toEqual([])
  })

  it('records a rejection when another read triggers rate limiting before the write', async () => {
    await connect()
    const operation = await prepare(merge)
    afterRead('/actions/runs?', () => { service.session.client.waitUntil = Date.now() + 60_000 })
    expect(await service.execute(sessionId, operation)).toEqual({ ok: false, reason: 'limit' })
    expect(writes).toEqual([])
    expect(commands.history()[0]).toMatchObject({
      provider: 'github', rejected: true, displayNote: '未发送 GitHub 写入请求', operationId: operation,
    })
  })

  it('lists failed steps, pins the attempt and reruns only failed jobs', async () => {
    await connect()
    expect((await service.prepare(sessionId, rerun)).reason).toBe('blocked')
    run.conclusion = 'failure'
    const detail = await service.read(sessionId, { view: 'run', id: 12 })
    expect(detail.jobs).toEqual([{ name: 'Windows', id: 200, steps: ['Test'] }])
    const operation = await prepare(rerun, { number: 6, attempt: 1 })
    run.run_attempt++
    expect((await service.execute(sessionId, operation)).reason).toBe('stale')
    expect(await service.execute(sessionId, await prepare(rerun))).toMatchObject({ ok: true })
    expect(writes).toEqual([['POST', '/actions/runs/12/rerun-failed-jobs', undefined]])
    expect(commands.history()[0].target).toBe('example/workbench/actions/runs/12/attempts/2')
  })

  it('distinguishes a missing merge response from an explicit refusal', async () => {
    await connect()
    const original = request.getMockImplementation()
    let reply = {}
    request.mockImplementation((url, options) => options.method === 'PUT' ? Response.json(reply) : original(url, options))
    expect((await service.execute(sessionId, await prepare(merge))).reason).toBe('uncertain')
    expect(commands.history()[0]).toMatchObject({ uncertain: true, target: 'example/workbench#8' })
    reply = { merged: false }
    expect((await service.execute(sessionId, await prepare(merge))).reason).toBe('blocked')
    expect(commands.history()[0]).toMatchObject({ failed: true, target: 'example/workbench#8' })
  })

  it('consumes canceled, expired and uncertain actions without retrying', async () => {
    await connect()
    const canceled = await prepare(merge)
    expect(service.cancel(canceled)).toBe(true)
    expect((await service.execute(sessionId, canceled)).reason).toBe('expired')
    expect(commands.history()[0]).toMatchObject({ rejected: true, argv: [], source: 'user' })
    const expired = await prepare(merge)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 310_000)
    try { expect((await service.execute(sessionId, expired)).reason).toBe('expired') }
    finally { clock.mockRestore() }
    const plan = await prepare(merge)
    const original = request.getMockImplementation()
    request.mockImplementation(async (url, options) => {
      if (options.method === 'PUT') throw new Error(token)
      return original(url, options)
    })
    expect(await service.execute(sessionId, plan)).toEqual({ ok: false, reason: 'uncertain' })
    expect(commands.history()[0]).toMatchObject({ operationId: plan, uncertain: true, displayNote: 'GitHub API', target: 'example/workbench#8' })
    expect((await service.execute(sessionId, plan)).reason).toBe('expired')
    expect(request.mock.calls.filter(([, args]) => args.method === 'PUT')).toHaveLength(1)
    expect(JSON.stringify(commands.history())).not.toContain(token)
  })
})
