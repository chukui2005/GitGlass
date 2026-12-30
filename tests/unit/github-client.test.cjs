const { GitHubClient, githubSlug } = require('../../electron/github-client.cjs')
const { githubPage, runDetail, pullDetail } = require('../../electron/github-views.cjs')

describe('GitHub connection boundary', () => {
  const sha = 'f'.repeat(40)
  const run = { id: 7, run_attempt: 1, run_number: 2, head_sha: sha, status: 'completed', conclusion: 'success' }

  it('keeps the original failed run accessible when jobs cannot be read', async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json({ ...run, conclusion: 'failure' }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
    const client = new GitHubClient('test/repo', '', request)
    expect(await runDetail(client, run.id)).toMatchObject({ run: { id: run.id }, jobsDenied: true })
  })

  it('finds timeout steps for a timed-out run without reading other attempts', async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json({ ...run, conclusion: 'timed_out' }))
      .mockResolvedValueOnce(Response.json({ total_count: 1, jobs: [
        { id: 21, name: 'Build', conclusion: 'timed_out', steps: [{ name: 'Tests', conclusion: 'timed_out' }] },
      ] }))
    const client = new GitHubClient('test/repo', '', request)
    expect((await runDetail(client, run.id)).jobs).toEqual([{ id: 21, name: 'Build', steps: ['Tests'] }])
    expect(request.mock.calls[1][0]).toContain('/attempts/1/jobs')
  })

  it('never enables merging when a successful first run is only part of the checks', async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json({
      number: 3, state: 'open', mergeable: true, mergeable_state: 'clean', head: { ref: 'topic', sha, repo: { full_name: 'test/repo' } },
      base: { ref: 'main', sha, repo: { full_name: 'test/repo' } },
    })).mockResolvedValueOnce(Response.json({ workflow_runs: [run], total_count: 2 }))
    const client = new GitHubClient('test/repo', '', request)
    expect(await pullDetail(client, 3)).toMatchObject({ ready: false, checks: { more: true } })
  })

  it.each([
    'https://github.com/example/Foo.git', 'git@github.com:example/Foo.git',
    'ssh://git@github.com/example/Foo', 'https://GITHUB.COM/example/Foo/',
  ])('recognizes %s', remote => expect(githubSlug(remote)).toBe('example/Foo'))

  it.each([
    'http://github.com/a/b', 'https://github.com.example.com/a/b', 'https://github.com@other/a/b',
    'ssh://github.com/user/org/project', 'https://token@github.com/a/b', 'https://github.com/a/..',
    'https://github.com/a/%2e%2e', 'https://github.com/a/b?redirect=other', 'file:///D:/repo',
  ])('excludes unsupported remote %s', url => expect(githubSlug(url)).toBe(''))

  it('uses fixed destinations without interpolating renderer URLs', () => {
    expect(githubPage('example/Foo', { view: 'job', id: 10, job: 42 }))
      .toBe('https://github.com/example/Foo/actions/runs/10/job/42')
    expect(githubPage('example/Foo', { view: 'release', tag: 'rc/build+1' }))
      .toBe('https://github.com/example/Foo/releases/tag/rc/build%2B1')
    for (const input of [{ view: 'pull', id: '../' }, { view: 'run', id: 0 },
      { view: 'release', tag: '../../settings' }, { view: 'https://example.com' }]) {
      expect(() => githubPage('example/Foo', input)).toThrow()
    }
  })

  it.each([[401, 'auth'], [403, 'denied'], [404, 'missing'], [422, 'invalid'], [409, 'stale']])(
    'returns a stable code for %i', async (status, reason) => {
      const request = vi.fn(async () => new Response('sensitive details', { status }))
      const client = new GitHubClient('test/repo', 'session-secret', request)
      await expect(client.call('')).rejects.toThrow(reason)
      expect(request).toHaveBeenCalledWith('https://api.github.com/repos/test/repo', expect.objectContaining({
        redirect: 'error', credentials: 'omit', headers: expect.objectContaining({ Authorization: 'Bearer session-secret' }),
      }))
    })

  it('respects retry-after, does not forward cookies, and stops after disconnect', async () => {
    const request = vi.fn(async () => new Response('', { status: 403, headers: { 'retry-after': '120' } }))
    const client = new GitHubClient('test/repo', '', request)
    await expect(client.call('')).rejects.toThrow('limit')
    await expect(client.call('')).rejects.toThrow('limit')
    expect(request.mock.calls[0][1].headers).not.toHaveProperty('Authorization')
    client.close()
    await expect(client.call('')).rejects.toThrow('session')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('treats an unreadable success response to a write as uncertain', async () => {
    const request = vi.fn(async () => new Response('ok', { headers: { 'content-length': '9000000' } }))
    const client = new GitHubClient('test/repo', '', request)
    await expect(client.call('/pulls', 'POST')).rejects.toThrow('uncertain')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('rejects oversized responses both with and without content-length', async () => {
    for (const reply of [new Response('ok', { headers: { 'content-length': '9000000' } }),
      new Response('x'.repeat(4 * 1024 * 1024 + 1))]) {
      const client = new GitHubClient('test/repo', '', async () => reply)
      await expect(client.call('')).rejects.toThrow('large')
    }
  })
})
