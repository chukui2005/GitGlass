const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const { EventEmitter } = require('node:events')
const { GitCommandService } = require('../../electron/git-command-service.cjs')

let cwd
afterEach(() => {
  if (cwd) fs.rmSync(cwd, { recursive: true, force: true })
  cwd = null
})

const git = (args) => spawnSync('git', args, { cwd, encoding: 'utf8' })

function initRepository({ refFormat = '' } = {}) {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-ref-transaction-'))
  const initArgs = ['init', '-q', '-b', 'main', ...(refFormat ? [`--ref-format=${refFormat}`] : [])]
  expect(git(initArgs).status, initArgs.join(' ')).toBe(0)
  for (const args of [['config', 'user.name', 'Ref Transaction Test'], ['config', 'user.email', 'ref-transaction@test.local']]) {
    expect(git(args).status, args.join(' ')).toBe(0)
  }
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'one\n')
  expect(git(['add', '.']).status).toBe(0)
  expect(git(['commit', '-q', '-m', 'base']).status).toBe(0)
  return git(['rev-parse', 'HEAD']).stdout.trim()
}

const headLock = () => path.join(cwd, '.git', 'HEAD.lock')
const branchLock = () => path.join(cwd, '.git', 'refs', 'heads', 'main.lock')
const transactionRecords = (commands) => commands.history().filter((record) => record.argv.includes('update-ref') && record.argv.includes('--stdin'))

// 只拦截 update-ref 的 stdout：真实 Git 仍会执行 prepare 并持有引用锁，
// 服务端因此永远看不到 prepare: ok，超时路径被真实地触发。
function spawnWithSilentStdout(spawnImpl) {
  return (command, args, options) => {
    const child = spawnImpl(command, args, options)
    if (!args.includes('update-ref')) return child
    child.stdout?.on('data', () => {})
    return {
      stdin: child.stdin,
      stdout: new EventEmitter(),
      stderr: child.stderr,
      on: (...listenerArgs) => child.on(...listenerArgs),
      kill: (...killArgs) => child.kill(...killArgs),
      get exitCode() { return child.exitCode },
      get signalCode() { return child.signalCode },
    }
  }
}

describe('HEAD reference transaction (real Git)', () => {
  it('grants the write only after a complete prepare: ok and audits the transaction', async () => {
    const head = initRepository()
    const commands = new GitCommandService()
    const transaction = await commands.beginHeadTransaction({ cwd, headOid: head, intent: 'Hold HEAD for index write', target: 'a.txt', hunk: '@@ -1 +1 @@' })
    expect(transaction).toMatchObject({ ok: true, code: 'prepared' })
    expect(transaction.isHeld()).toBe(true)
    // prepare 期间外部无法移动 HEAD。
    expect(git(['update-ref', 'HEAD', head]).status).not.toBe(0)
    expect(fs.existsSync(headLock())).toBe(true)

    await transaction.release()
    expect(git(['update-ref', 'HEAD', head]).status).toBe(0)
    expect(fs.existsSync(headLock())).toBe(false)
    expect(fs.existsSync(branchLock())).toBe(false)

    // 引用事务与普通命令一样进入账本：真实 argv、输出、退出码与审计字段。
    const [record] = transactionRecords(commands)
    expect(record).toMatchObject({
      intent: 'Hold HEAD for index write',
      source: 'background',
      cwd,
      target: 'a.txt',
      hunk: '@@ -1 +1 @@',
      ok: true,
      exitCode: 0,
      timedOut: false,
    })
    // 只在这条内部事务上关闭仓库钩子，并显式限制 Git 自己的引用锁等待。
    expect(record.argv.slice(-2)).toEqual(['update-ref', '--stdin'])
    expect(record.argv).toContain('core.hooksPath=/dev/null')
    expect(record.argv).toContain('core.filesRefLockTimeout=1000')
    expect(record.argv).toContain('core.packedRefsTimeout=1000')
    expect(record.stdout).toContain('start: ok')
    expect(record.stdout).toContain('prepare: ok')
    expect(record.stdout).toContain('abort: ok')
  }, 20_000)

  it('refuses the write when HEAD moved and the process exits before prepare: ok', async () => {
    const head = initRepository()
    fs.writeFileSync(path.join(cwd, 'b.txt'), 'b\n')
    expect(git(['add', '.']).status).toBe(0)
    expect(git(['commit', '-q', '-m', 'second']).status).toBe(0)
    const moved = git(['rev-parse', 'HEAD']).stdout.trim()
    const commands = new GitCommandService()

    const transaction = await commands.beginHeadTransaction({ cwd, headOid: head, intent: 'Hold HEAD for index write' })
    expect(transaction.ok).toBe(false)
    expect(transaction.code).toBe('head-changed')
    const [record] = transactionRecords(commands)
    expect(record.ok).toBe(false)
    expect(record.stdout).not.toContain('prepare: ok')
    expect(record.stderr).toContain('but expected')
    // 提前退出不会留下我们创建的锁，外部仍可移动 HEAD。
    expect(fs.existsSync(headLock())).toBe(false)
    expect(fs.existsSync(branchLock())).toBe(false)
    expect(git(['update-ref', 'HEAD', moved]).status).toBe(0)
  }, 20_000)

  it('reports an already-held reference lock and leaves that external lock untouched', async () => {
    const head = initRepository()
    const external = path.join(cwd, '.git', 'HEAD.lock')
    fs.writeFileSync(external, 'external-lock')
    const commands = new GitCommandService()

    const transaction = await commands.beginHeadTransaction({ cwd, headOid: head, intent: 'Hold HEAD for index write' })
    expect(transaction.ok).toBe(false)
    expect(transaction.code).toBe('lock-failed')
    const [record] = transactionRecords(commands)
    expect(record.ok).toBe(false)
    expect(record.stdout).not.toContain('prepare: ok')
    expect(record.stderr).toContain('lock')
    // 外部锁原样保留：失败路径不清理别人的锁文件。
    expect(fs.readFileSync(external, 'utf8')).toBe('external-lock')
    expect(git(['update-ref', 'HEAD', head]).status).not.toBe(0)
    fs.rmSync(external)
    expect(git(['update-ref', 'HEAD', head]).status).toBe(0)
  }, 20_000)

  it('times out without prepare: ok, releases the lock and keeps the audit record failed', async () => {
    const head = initRepository()
    const commands = new GitCommandService({ spawnImpl: spawnWithSilentStdout(spawn) })
    const startedAt = Date.now()

    const transaction = await commands.beginHeadTransaction({ cwd, headOid: head, intent: 'Hold HEAD for index write', timeoutMs: 300 })
    expect(transaction.ok).toBe(false)
    expect(transaction.code).toBe('timeout')
    // 超时返回前进程已经被 abort/终止，锁不会带出去。
    expect(fs.existsSync(headLock())).toBe(false)
    expect(fs.existsSync(branchLock())).toBe(false)
    expect(Date.now() - startedAt).toBeLessThan(10_000)

    const [record] = transactionRecords(commands)
    expect(record).toMatchObject({ ok: false, timedOut: true })
    expect(record.stdout).not.toContain('prepare: ok')
    // 失败后外部 Git 仍能正常移动 HEAD。
    expect(git(['update-ref', 'HEAD', head]).status).toBe(0)
  }, 20_000)

  it('disables repository hooks only for the internal reference transaction', async () => {
    const head = initRepository()
    const marker = path.join(cwd, 'hook-ran.txt')
    const hook = path.join(cwd, '.git', 'hooks', 'reference-transaction')
    fs.mkdirSync(path.dirname(hook), { recursive: true })
    fs.writeFileSync(hook, `#!/bin/sh\necho "$1" >> "${marker.replace(/\\/g, '/')}"\n`)
    fs.chmodSync(hook, 0o755)

    // 钩子本身有效：普通 update-ref 会运行它。
    expect(git(['update-ref', 'HEAD', head]).status).toBe(0)
    expect(fs.readFileSync(marker, 'utf8')).toContain('prepared')
    fs.rmSync(marker)

    const commands = new GitCommandService()
    const transaction = await commands.beginHeadTransaction({ cwd, headOid: head, intent: 'Hold HEAD for index write' })
    expect(transaction.ok).toBe(true)
    await transaction.release()
    // 内部 verify → abort 事务不运行仓库钩子，但 prepare: ok 仍正常返回。
    expect(fs.existsSync(marker)).toBe(false)
    expect(transactionRecords(commands)[0].stdout).toContain('prepare: ok')
  }, 20_000)

  it('keeps a prepare: ok that arrives after the deadline diagnostic only', async () => {
    const head = initRepository()
    const lock = path.join(cwd, '.git', 'HEAD.lock')
    fs.writeFileSync(lock, 'external')
    // 服务端 150ms 到期；Git 自己的锁等待上限 3s，测试在到期后 400ms 释放外部锁，
    // 于是 prepare 会在超时之后成功并打印迟到的 prepare: ok。
    const commands = new GitCommandService({ refTransactionTimeoutMs: 150, refLockTimeoutMs: 3_000 })
    let lockPresentWhenReleased = false
    const pending = commands.beginHeadTransaction({ cwd, headOid: head, intent: 'Hold HEAD for index write' })
    const releaseTimer = setTimeout(() => {
      lockPresentWhenReleased = fs.existsSync(lock)
      fs.rmSync(lock, { force: true })
    }, 400)
    const transaction = await pending
    clearTimeout(releaseTimer)

    expect(transaction.ok).toBe(false)
    expect(transaction.code).toBe('timeout')
    // 外部锁在期限之后仍由测试自己持有，事务没有删除它。
    expect(lockPresentWhenReleased).toBe(true)
    const [record] = transactionRecords(commands)
    expect(record).toMatchObject({ ok: false, timedOut: true })
    // 迟到的回执只保留在账本里，绝不授予写回资格。
    expect(record.stdout).toContain('prepare: ok')
    expect(fs.existsSync(lock)).toBe(false)
    expect(git(['update-ref', 'HEAD', head]).status).toBe(0)
  }, 20_000)

  it('holds and releases the locks in a reftable repository', async () => {
    const head = initRepository({ refFormat: 'reftable' })
    // 证明仓库确实用了 reftable 后端：没有 refs/heads/main 松散引用文件。
    expect(fs.existsSync(path.join(cwd, '.git', 'reftable'))).toBe(true)
    const commands = new GitCommandService()
    const transaction = await commands.beginHeadTransaction({ cwd, headOid: head, intent: 'Hold HEAD for index write' })
    expect(transaction).toMatchObject({ ok: true, code: 'prepared' })
    // prepare: ok 是唯一许可，与引用后端无关。
    expect(git(['update-ref', 'HEAD', head]).status).not.toBe(0)
    await transaction.release()
    expect(git(['update-ref', 'HEAD', head]).status).toBe(0)
    const [record] = transactionRecords(commands)
    expect(record).toMatchObject({ ok: true, exitCode: 0 })
    expect(record.stdout).toContain('prepare: ok')
  }, 20_000)
})
