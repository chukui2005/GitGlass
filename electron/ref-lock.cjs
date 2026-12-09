const fs = require('node:fs')
const path = require('node:path')
const { spawn: nodeSpawn } = require('node:child_process')

// HEAD 变了之后，即使索引字节没变，这份「HEAD → 索引」的 Diff 也已经不再是
// 用户看到的那个改动。这里把写回窗口用 Git 自己的引用锁保护起来：
// `git update-ref --stdin` 的 `verify HEAD <oid>` + `prepare` 会锁住 HEAD 与
// 当前分支引用（实测会创建 HEAD.lock 和 refs/heads/<branch>.lock），
// 期间外部 `git update-ref` / 提交都无法移动 HEAD；`abort` 释放锁且不改任何引用。
const LOCK_READY_TIMEOUT_MS = 2000
const LOCK_RELEASE_TIMEOUT_MS = 2000
const POLL_INTERVAL_MS = 10
const MAX_STDERR_BYTES = 4096
const HEAD_OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

const HEAD_CHANGED_REASON = 'HEAD 在操作期间发生了变化，已取消这次按行操作；真实索引未改动。请刷新后重试。'
const LOCK_FAILED_REASON = '无法锁定 HEAD 引用，真实索引未改动。请刷新后重试。'
const INVALID_HEAD_REASON = '无法确认当前 HEAD，真实索引未改动。请刷新后重试。'

function sleep(milliseconds) {
  return new Promise((resolve) => { setTimeout(resolve, milliseconds) })
}

/**
 * 在写索引期间持有 HEAD 与当前分支的引用锁。
 *
 * 返回 `{ ok, reason, release }`：`ok` 为真时锁已经由 Git 的引用事务持有，
 * 调用方必须在 finally 里 `await release()`（或在写回后立即释放），
 * `release()` 发送 `abort` 并等待进程退出；成功和失败路径都复用同一份释放逻辑。
 *
 * @param {{ cwd: string, headOid: string, indexPath: string, spawnImpl?: Function, timeoutMs?: number }} input
 */
async function acquireHeadLock({ cwd, headOid, indexPath, spawnImpl = nodeSpawn, timeoutMs = LOCK_READY_TIMEOUT_MS }) {
  if (typeof headOid !== 'string' || !HEAD_OID_PATTERN.test(headOid)) {
    return { ok: false, code: 'invalid-head', reason: INVALID_HEAD_REASON, release: async () => {} }
  }
  // `prepare` 成功后 Git 必然已经在 git 目录里创建 HEAD 锁；用它作为「锁已就绪」
  // 的确定性信号，而不是靠等待固定时间猜测。
  const probePath = path.join(path.dirname(indexPath), 'HEAD.lock')
  let child
  try {
    child = spawnImpl('git', ['update-ref', '--stdin'], {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' },
    })
  } catch {
    return { ok: false, code: 'lock-failed', reason: LOCK_FAILED_REASON, release: async () => {} }
  }

  let stderr = ''
  let exitCode = null
  let resolveExit
  const exited = new Promise((resolve) => { resolveExit = resolve })
  const finish = (code) => {
    if (exitCode !== null) return
    exitCode = Number.isInteger(code) ? code : -1
    resolveExit(exitCode)
  }
  child.stderr?.on('data', (data) => {
    if (stderr.length >= MAX_STDERR_BYTES) return
    stderr += String(data).slice(0, MAX_STDERR_BYTES - stderr.length)
  })
  // 事务命令没有成功回执；stdout 只可能是错误诊断，读掉以避免管道背压。
  child.stdout?.on('data', () => {})
  child.on('error', () => finish(-1))
  child.on('close', (code) => finish(code ?? -1))
  // Git 已退出时再写 stdin 会触发 EPIPE；这里只关心进程状态。
  child.stdin?.on?.('error', () => {})

  let releasing = false
  const release = async () => {
    if (releasing) return
    releasing = true
    try { child.stdin?.write?.('abort\n') } catch { /* 进程已退出 */ }
    try { child.stdin?.end?.() } catch { /* 进程已退出 */ }
    if (exitCode === null) {
      const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* 已退出 */ } }, LOCK_RELEASE_TIMEOUT_MS)
      try { await exited } finally { clearTimeout(timer) }
    }
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
    }
  }

  try {
    child.stdin.write(`start\nverify HEAD ${headOid}\nprepare\n`)
  } catch {
    await release()
    return { ok: false, code: 'lock-failed', reason: LOCK_FAILED_REASON, release: async () => {} }
  }

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (exitCode !== null) {
      const headChanged = /but expected/i.test(stderr)
      return {
        ok: false,
        // verify 失败（HEAD 已移动）与加锁失败要分开说：前者重试即可，后者是环境问题。
        code: headChanged ? 'head-changed' : 'lock-failed',
        reason: headChanged ? HEAD_CHANGED_REASON : LOCK_FAILED_REASON,
        release,
      }
    }
    if (fs.existsSync(probePath)) return { ok: true, code: 'locked', reason: '', release }
    await sleep(POLL_INTERVAL_MS)
  }
  await release()
  return { ok: false, code: 'lock-failed', reason: LOCK_FAILED_REASON, release: async () => {} }
}

module.exports = {
  LOCK_READY_TIMEOUT_MS,
  LOCK_RELEASE_TIMEOUT_MS,
  HEAD_CHANGED_REASON,
  LOCK_FAILED_REASON,
  INVALID_HEAD_REASON,
  acquireHeadLock,
}
