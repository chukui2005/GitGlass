const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { acquireHeadLock, HEAD_CHANGED_REASON, INVALID_HEAD_REASON } = require('../../electron/ref-lock.cjs')

let cwd
afterEach(() => {
  if (cwd) fs.rmSync(cwd, { recursive: true, force: true })
  cwd = null
})

const git = (args) => spawnSync('git', args, { cwd, encoding: 'utf8' })
const locks = () => ({
  head: fs.existsSync(path.join(cwd, '.git', 'HEAD.lock')),
  branch: fs.existsSync(path.join(cwd, '.git', 'refs', 'heads', 'main.lock')),
})

function initRepository() {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-ref-lock-'))
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.name', 'Ref Lock Test'], ['config', 'user.email', 'ref-lock@test.local']]) {
    expect(git(args).status, args.join(' ')).toBe(0)
  }
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'one\n')
  expect(git(['add', '.']).status).toBe(0)
  expect(git(['commit', '-q', '-m', 'base']).status).toBe(0)
  return git(['rev-parse', 'HEAD']).stdout.trim()
}

const indexPath = () => path.join(cwd, '.git', 'index')

describe('HEAD reference lock (real Git)', () => {
  it('holds HEAD and the current branch until released, blocking external writes', async () => {
    const head = initRepository()
    const lock = await acquireHeadLock({ cwd, headOid: head, indexPath: indexPath() })
    expect(lock.ok, lock.reason).toBe(true)
    // prepare 之后 Git 已经锁住 HEAD 与当前分支引用。
    expect(locks()).toEqual({ head: true, branch: true })
    const blocked = git(['update-ref', 'HEAD', head])
    expect(blocked.status).not.toBe(0)
    expect(blocked.stderr).toContain('cannot lock ref')

    await lock.release()
    // 成功释放：锁文件消失，外部写入恢复。
    expect(locks()).toEqual({ head: false, branch: false })
    expect(git(['update-ref', 'HEAD', head]).status).toBe(0)
  }, 20_000)

  it('releases the reference lock exactly once when called twice', async () => {
    const head = initRepository()
    const lock = await acquireHeadLock({ cwd, headOid: head, indexPath: indexPath() })
    expect(lock.ok).toBe(true)
    await lock.release()
    await lock.release()
    expect(locks()).toEqual({ head: false, branch: false })
    expect(git(['update-ref', 'HEAD', head]).status).toBe(0)
  }, 20_000)

  it('refuses a HEAD that moved after the diff was read and leaves no lock behind', async () => {
    const head = initRepository()
    fs.writeFileSync(path.join(cwd, 'b.txt'), 'b\n')
    expect(git(['add', '.']).status).toBe(0)
    expect(git(['commit', '-q', '-m', 'second']).status).toBe(0)
    const moved = git(['rev-parse', 'HEAD']).stdout.trim()
    expect(moved).not.toBe(head)

    const lock = await acquireHeadLock({ cwd, headOid: head, indexPath: indexPath() })
    expect(lock.ok).toBe(false)
    expect(lock.code).toBe('head-changed')
    expect(lock.reason).toBe(HEAD_CHANGED_REASON)
    // verify 失败时 Git 自己退出，不会留下锁文件；release 仍然可用。
    expect(locks()).toEqual({ head: false, branch: false })
    await lock.release()
    expect(locks()).toEqual({ head: false, branch: false })
    expect(git(['update-ref', 'HEAD', moved]).status).toBe(0)
  }, 20_000)

  it('rejects an unusable HEAD id without spawning a lock transaction', async () => {
    initRepository()
    for (const headOid of ['', 'not-a-sha', 'abc123']) {
      const lock = await acquireHeadLock({ cwd, headOid, indexPath: indexPath() })
      expect(lock.ok).toBe(false)
      expect(lock.code).toBe('invalid-head')
      expect(lock.reason).toBe(INVALID_HEAD_REASON)
    }
    expect(locks()).toEqual({ head: false, branch: false })
  }, 20_000)
})
