// The renderer selects a local remote. Only this module creates an HTTP request.
const maxBytes = 4 * 1024 * 1024

class GitHubFault extends Error {}
function check(condition, code = 'invalid') {
  if (!condition) throw new GitHubFault(code)
}

function githubSlug(url) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,104})\/?$/i.exec(url)
  if (!match) return ''
  const slug = match[1].replace(/\.git$/i, '')
  const repo = slug.split('/')[1]
  return repo.length <= 100 && /[^.]/.test(repo) ? slug : ''
}

async function readJson(response) {
  if (!response.body || response.status === 204 || response.status === 202) {
    await response.body?.cancel()
    return {}
  }
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body.cancel()
    throw new GitHubFault('large')
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    check(size <= maxBytes, 'large')
    chunks.push(chunk)
  }
  if (!size && response.status === 201) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

class GitHubClient {
  constructor(slug, token, request = fetch) {
    check(githubSlug('https://github.com/' + slug) === slug && slug)
    check(typeof token === 'string' && /^[A-Za-z0-9_.-]{0,512}$/.test(token), 'auth')
    this.slug = slug
    this.token = token
    this.request = request
    this.abort = new AbortController()
    this.waitUntil = 0
  }

  close() {
    this.abort.abort()
    this.token = ''
  }

  async call(path, method = 'GET', data = undefined, onSend = null) {
    check(!this.abort.signal.aborted, 'session')
    check(Date.now() >= this.waitUntil, 'limit')
    const timer = AbortSignal.timeout(15_000)
    const signal = AbortSignal.any([this.abort.signal, timer])
    const headers = {
      Accept: 'application/vnd.github+json', 'User-Agent': 'GitGlass',
      ...(this.token && { Authorization: 'Bearer ' + this.token }),
      ...(data && { 'Content-Type': 'application/json' }),
    }
    const endpoint = path === '/user' ? path : '/repos/' + this.slug + path
    try {
      const body = data ? JSON.stringify(data) : undefined
      onSend?.()
      const response = await this.request('https://api.github.com' + endpoint, {
        method, headers, signal, redirect: 'error', credentials: 'omit', body,
      })
      const { status } = response
      if (!response.ok) {
        await response.body?.cancel()
        const retry = Number(response.headers.get('retry-after'))
        if (status === 429 || retry > 0 || (status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
          const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000
          this.waitUntil = Math.max(Date.now() + (retry || 60) * 1000, reset || 0)
          throw new GitHubFault('limit')
        }
        const reasons = { 401: 'auth', 403: 'denied', 404: 'missing', 405: 'blocked', 409: 'stale', 422: 'invalid' }
        throw new GitHubFault(reasons[status] || (method === 'GET' ? 'network' : 'uncertain'))
      }
      if (method === 'GET') return await readJson(response)
      // An unreadable success response cannot establish the outcome of a write.
      return readJson(response).catch(() => { throw new GitHubFault('uncertain') })
    } catch (error) {
      if (error instanceof GitHubFault) throw error
      // Never propagate headers, response bodies or the request URL to IPC.
      throw new GitHubFault(method !== 'GET' ? 'uncertain' : timer.aborted ? 'timeout' : 'network')
    }
  }
}

module.exports = { GitHubClient, GitHubFault, githubSlug, check }
