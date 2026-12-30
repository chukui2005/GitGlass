const { spawn: nodeSpawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { displayGitCommand } = require('./command-display.mjs')

// Network commands can legitimately take minutes; everything else should fail
// fast instead of leaving the UI (and the update gate) blocked forever.
const DEFAULT_TIMEOUT_MS = 60_000
const NETWORK_TIMEOUT_MS = 300_000
// A single command may not retain an unbounded amount of output: the ledger
// keeps up to 300 records and every one of them crosses IPC.
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024
const KILL_GRACE_MS = 2_000
// 引用事务：Git 在 `prepare` 成功后才输出完整的 `prepare: ok`，这是写回索引的
// 唯一许可。等待这个标记的时间独立于普通命令超时（事务本身只做本地引用加锁）。
const REF_TRANSACTION_TIMEOUT_MS = 5_000
const REF_TRANSACTION_RELEASE_GRACE_MS = 2_000
// Git 自己等待引用锁的显式上限（files 与 packed 两条路径）。它必须小于服务端
// 等待回执的超时，这样正常情况下 Git 会先自行失败并释放它创建的锁。
const REF_TRANSACTION_LOCK_TIMEOUT_MS = 1_000
// 回执行只可能是 `start: ok` / `prepare: ok` / `abort: ok` 这类短文本；
// 超过这个长度的一律整行丢弃，不能把截断后的后缀当成回执。
const REF_TRANSACTION_MAX_RECEIPT_BYTES = 4_096
const REF_TRANSACTION_MARKER = 'prepare: ok'
// Only internal commands that opt in skip hooks. Normal Git commands keep the repository configuration.
const NO_HOOKS_CONFIG = Object.freeze(['-c', 'core.hooksPath=/dev/null'])
const HEAD_OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

// Cheap pre-check: most output has neither a URL nor a token parameter, and
// running the patterns over a large diff without this guard costs seconds
// (the scheme pattern can consume the whole string before failing).
const CREDENTIAL_HINTS = /:\/\/|[?&](?:access_token|auth|key|password|passwd|pwd|secret|token)=/i
// Bounded quantifiers keep the patterns linear on long output; a Git remote URL
// is far shorter than these limits.
const URL_CREDENTIALS = /[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s@"']{1,512}@/gi
const URL_QUERY_SECRETS = /([?&](?:access_token|auth|key|password|passwd|pwd|secret|token)=)[^&\s"']+/gi

/**
 * Strips credentials from Git output before it is retained or sent to the UI.
 * Git echoes remote URLs in several failures ("unable to access
 * 'https://user:token@host/...'"), so this runs for every command, not only for
 * `git remote get-url`.
 */
function redactCredentials(value) {
  const text = String(value ?? '')
  // -z output uses NUL as a record separator. A token/query value must not
  // consume a NUL and swallow the next path: redact each complete record
  // independently, then put the separators back unchanged.
  if (!text.includes('\0')) return redactCredentialSegment(text)
  // Most status lists contain only ordinary paths. Skip splitting and copying
  // thousands of entries when no segment can contain a credential.
  if (!CREDENTIAL_HINTS.test(text)) return text
  return text.split('\0').map(redactCredentialSegment).join('\0')
}

function redactCredentialSegment(text) {
  if (!CREDENTIAL_HINTS.test(text)) return text
  return text
    .replace(URL_CREDENTIALS, (match) => match.replace(/\/\/[^/\s@"']{1,512}@/, '//'))
    .replace(URL_QUERY_SECRETS, (_match, prefix) => `${prefix}<redacted>`)
}

/**
 * `git apply` reads its patch from stdin, so argv alone cannot say which
 * repository file or which hunk an operation touched. Those two audit facts are
 * added only when a caller supplies them; the patch text itself never enters the
 * ledger. `hunk` carries a `@@ -a,b +c,d @@` range rather than the raw hunk
 * header, but it still goes through the same redaction as stdout/stderr: no
 * annotation may become a way around the credential filter.
 */
function auditTarget({ target = '', hunk = '' } = {}) {
  const fields = {}
  if (typeof target === 'string' && target) fields.target = target
  if (typeof hunk === 'string' && hunk) fields.hunk = redactCredentials(hunk)
  return fields
}

/**
 * @param {Promise<unknown>} promise
 * @param {number} milliseconds
 * @param {Function} [setTimer]
 * @param {Function} [clearTimer]
 * @returns {Promise<boolean>} true when the promise settled in time
 */
function within(promise, milliseconds, setTimer = setTimeout, clearTimer = clearTimeout) {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimer(() => { if (!settled) { settled = true; resolve(false) } }, milliseconds)
    timer?.unref?.()
    promise.then(() => {
      if (settled) return
      settled = true
      clearTimer(timer)
      resolve(true)
    })
  })
}

/**
 * The three variables that keep Git from blocking on a credential prompt. A caller
 * may extend the child environment (the clone transport allow-list needs it), but
 * these three are owned by this module.
 */
const RESERVED_ENVIRONMENT = new Set(['GIT_TERMINAL_PROMPT', 'GIT_ASKPASS', 'SSH_ASKPASS'])

// A shell, hook or parent Git command may already have selected another
// worktree, index or object store. Clear Git's repository-local environment
// before applying trusted per-command overrides such as our temporary index.
const LOCAL_GIT_ENV = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_IMPLICIT_WORK_TREE',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_OBJECT_DIRECTORY', 'GIT_QUARANTINE_PATH',
  'GIT_REPLACE_REF_BASE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_PREFIX', 'GIT_NAMESPACE', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
])

function gitEnvironment(overrides = null) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase()
    if (LOCAL_GIT_ENV.has(upper) || RESERVED_ENVIRONMENT.has(upper) || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(upper)) delete env[key]
  }
  return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', ...safeEnvironmentOverrides(overrides) }
}

/**
 * @param {unknown} env Caller-supplied overrides
 * @returns {Record<string, string>} Only string values, never a prompt variable
 */
function safeEnvironmentOverrides(env) {
  const result = {}
  if (!env || typeof env !== 'object') return result
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || RESERVED_ENVIRONMENT.has(key.toUpperCase())) continue
    result[key] = value
  }
  return result
}

// A failed read must not release an index lock or a worktree while other
// children are still using it. Preserve the original failure after they exit.
async function waitForGitReads(reads) {
  const results = await Promise.allSettled(reads)
  return results.map(result => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
}

// A single budget for the window, even when many worktrees are open. The
// initiating root is internal metadata, distinct from a command's actual cwd.
class CommandLedger {
  constructor(limit = 300) {
    this.limit = limit
    this.entries = []
  }

  append(owner, record) {
    const snapshot = Object.freeze({ ...record })
    this.entries.unshift({ owner, snapshot })
    if (this.entries.length > this.limit) this.entries.length = this.limit
    return snapshot
  }

  history(owner) {
    return this.entries.filter((entry) => entry.owner === owner).map((entry) => entry.snapshot)
  }
}

/**
 * The only module allowed to execute the local Git binary. Each attempt,
 * including inexpensive background reads, appends one immutable CommandRecord.
 */
class GitCommandService {
  constructor({
    spawnImpl = nodeSpawn,
    existsSync = fs.existsSync,
    idFactory = randomUUID,
    now = () => new Date().toISOString(),
    maxRecords = 300,
    ledger = new CommandLedger(maxRecords),
    owner = null,
    defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
    defaultMaxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    killGraceMs = KILL_GRACE_MS,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    refTransactionTimeoutMs = REF_TRANSACTION_TIMEOUT_MS,
    refLockTimeoutMs = REF_TRANSACTION_LOCK_TIMEOUT_MS,
  } = {}) {
    this.spawnImpl = spawnImpl
    this.existsSync = existsSync
    this.idFactory = idFactory
    this.now = now
    this.ledger = ledger
    this.owner = owner
    this.worktree = null
    this.defaultTimeoutMs = defaultTimeoutMs
    this.defaultMaxOutputBytes = defaultMaxOutputBytes
    this.killGraceMs = killGraceMs
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.refTransactionTimeoutMs = refTransactionTimeoutMs
    this.refLockTimeoutMs = refLockTimeoutMs
  }

  createOperationId() { return this.idFactory() }

  bindWorktree(root, isCurrent) {
    if (this.worktree) throw new Error('A command service can only bind one worktree')
    this.worktree = { root, isCurrent }
  }

  commandEnvironment(cwd, overrides = null) {
    const env = gitEnvironment(overrides)
    // A missing .git in a nested checkout must never redirect to its parent.
    if (this.worktree && cwd === this.worktree.root) return { ...env, GIT_CEILING_DIRECTORIES: path.dirname(cwd) }
    return env
  }

  plan({ argv, intent, cwd, operationId = null }) {
    return { phase: 'planned', operationId: operationId || this.createOperationId(), intent, argv: [...argv], displayCommand: displayGitCommand(argv), cwd }
  }

  history() { return this.ledger.history(this.owner) }

  /**
   * Records a locally rejected user operation WITHOUT executing anything.
   * The entry keeps the requested argv for audit but is clearly marked as
   * never having run: no exit code, and the visible command line states
   * the rejection so it can never be mistaken for an executed Git command.
   */
  recordRejection({ argv = [], intent, source, cwd, operationId = null, stderr = '', userMessage = '', target = '', hunk = '', provider = '', displayNote = '' }) {
    const note = displayNote || '本地校验拒绝，未执行 Git 命令'
    const record = {
      id: this.idFactory(), operationId: operationId || this.createOperationId(), intent, source,
      argv: Array.isArray(argv) ? ['git', ...argv] : [], displayCommand: note, command: note,
      cwd: cwd || '', ...auditTarget({ target, hunk }), startedAt: this.now(), endedAt: this.now(),
      stdout: '', stderr: redactCredentials(stderr), userMessage, exitCode: null, ok: false,
      outputTruncated: false, timedOut: false, rejected: true,
      ...(provider && { provider }), ...(displayNote && { displayNote }),
    }
    return this.ledger.append(this.owner, record)
  }

  /**
   * Records a completed user operation that did not map to one spawned Git
   * command (for example staging through a verified temporary index and then an
   * atomic index replacement). The argv is kept for correlation; `displayNote`
   * is an application-generated, translatable explanation, while
   * `displayCommand` is reserved for real command text and must stay verbatim.
   * This is deliberately separate from recordRejection(), which may only claim
   * that no Git command ran.
   */
  recordOutcome({ argv = [], intent, source = 'user', cwd, operationId = null, target = '', hunk = '', ok = false, exitCode = null, stdout = '', stderr = '', userMessage = '', displayCommand = '', displayNote = '', provider = '', uncertain = false }) {
    const command = displayCommand || (displayNote ? '' : displayGitCommand(Array.isArray(argv) ? argv : []))
    const succeeded = ok === true
    const record = {
      id: this.idFactory(), operationId: operationId || this.createOperationId(), intent, source,
      argv: Array.isArray(argv) ? ['git', ...argv] : [], displayCommand: command, command,
      cwd: cwd || '', ...auditTarget({ target, hunk }), startedAt: this.now(), endedAt: this.now(),
      stdout: redactCredentials(stdout), stderr: redactCredentials(stderr), userMessage,
      exitCode, ok: succeeded, outputTruncated: false, timedOut: false,
      ...(provider && { provider }), ...(displayNote && { displayNote }),
      ...(succeeded ? {} : uncertain ? { uncertain: true } : { failed: true }),
    }
    return this.ledger.append(this.owner, record)
  }

  async run(request) { return (await this.execute(request)).record }

  /**
   * Same execution and audit record as run(), but it also hands back the raw
   * stdout captured **before** credential redaction.
   *
   * Use for exact internal reads (e.g. patch construction) or bounded reads
   * whose output is omitted from the ledger. Never retain raw stdout or send
   * it over IPC. Redact it before deriving display data such as status rows.
   */
  async runCapturingOutput(request) { return this.execute(request) }

  // Bounded local blob reads must preserve non-UTF-8 bytes. Keep both streams
  // out of the ledger, including on errors. Never return a partial file.
  async runCapturingBytes(request) {
    let stdout = Buffer.alloc(0)
    const env = { ...request.env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' }
    const { record } = await this.execute({ ...request, env, retainOutput: false, filterStdout: null }, bytes => { stdout = bytes })
    return { record, stdout }
  }

  /** @returns {Promise<{ record: object, stdout: string }>} */
  async execute({ argv, intent, source, cwd, operationId = null, redactOutput = null, maxOutputBytes = null, timeoutMs = null, input = null, target = '', hunk = '', env = null, retainOutput = true, limitLedgerOutput = false, discoverRoot = false, filterStdout = null }, captureBytes = null) {
    if (!discoverRoot && this.worktree && cwd === this.worktree.root && !this.worktree.isCurrent()) {
      const reason = '仓库目录已移动或被替换，请重新打开仓库。'
      return { record: this.recordRejection({ argv, cwd, intent, source, stderr: reason, userMessage: reason }), stdout: '' }
    }
    const outputLimit = Number.isSafeInteger(maxOutputBytes) && maxOutputBytes > 0 ? maxOutputBytes : this.defaultMaxOutputBytes
    const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : this.defaultTimeoutMs
    const record = {
      id: this.idFactory(), operationId: operationId || this.createOperationId(), intent, source,
      argv: ['git', ...argv], displayCommand: displayGitCommand(argv), command: displayGitCommand(argv),
      cwd: cwd || '', ...auditTarget({ target, hunk }), startedAt: this.now(), endedAt: null, stdout: '', stderr: '', exitCode: null, ok: false,
      outputTruncated: false, timedOut: false, ...(retainOutput === false ? { outputRetained: false } : {}),
    }
    let settled = false
    let timedOut = false
    let timer = null
    let killTimer = null
    const clearTimers = () => {
      if (timer) { this.clearTimer(timer); timer = null }
      if (killTimer) { this.clearTimer(killTimer); killTimer = null }
    }
    // 每个流先按字节累积，最后一次性 UTF-8 解码：Git 的输出块没有字符边界，
    // 逐块 `toString()` 会把跨块的汉字拆成 U+FFFD。这里只保留上限内的字节，
    // 因此截断仍按原始字节计算；账本脱敏仍发生在解码之后。
    const stdoutChunks = []
    const stderrChunks = []
    let outputBytes = 0
    const finish = (exitCode, error = '') => {
      clearTimers()
      const bytes = Buffer.concat(stdoutChunks)
      const rawStdout = captureBytes ? '' : bytes.toString('utf8')
      let rawStderr = Buffer.concat(stderrChunks).toString('utf8')
      if (error) rawStderr += error
      if (timedOut) {
        record.timedOut = true
        rawStderr += `\n命令执行超时（${Math.round(timeout / 1000)} 秒），已终止。`
      }
      // Some Git output legitimately contains a credential-bearing URL. Redact
      // before the immutable audit record is retained or sent over IPC, then let
      // the caller apply its own narrower redaction on top.
      // A bounded status read can be complete but too large for the ledger.
      // Use the combined raw stream size, never a prefix of a path or a secret.
      if (limitLedgerOutput && (record.outputTruncated || outputBytes > this.defaultMaxOutputBytes)) {
        record.outputRetained = false
      }
      if (record.outputRetained !== false) {
        record.stdout = redactCredentials(rawStdout)
        record.stderr = redactCredentials(rawStderr)
        if (typeof redactOutput === 'function') {
          record.stdout = redactOutput(record.stdout)
          record.stderr = redactOutput(record.stderr)
        }
      }
      record.exitCode = Number.isInteger(exitCode) ? exitCode : -1
      record.ok = record.exitCode === 0 && !timedOut
      if (captureBytes && record.ok && !record.outputTruncated) captureBytes(bytes)
      record.endedAt = this.now()
      return { record: this.ledger.append(this.owner, record), stdout: rawStdout }
    }
    if (!cwd || !this.existsSync(cwd)) return finish(-1, 'No repository is open.')
    return new Promise((resolve) => {
      const settle = (code, error) => { if (!settled) { settled = true; resolve(finish(code, error)) } }
      let child
      try {
        // Never pass a command string or enable a shell: argv is the source of truth.
        // Credential prompts are disabled so a missing credential fails instead of
        // blocking the process (and the update gate) until the timeout kills it.
        // `env` is a narrow, per-command extension (the clone protocol allow-list);
        // the three prompt variables can never be overridden through it.
        child = this.spawnImpl('git', argv, {
          cwd,
          shell: false,
          windowsHide: true,
          env: discoverRoot ? gitEnvironment(env) : this.commandEnvironment(cwd, env),
        })
      } catch (error) { settle(-1, error.message); return }
      const collect = (field, data) => {
        if (outputBytes >= outputLimit) {
          // 截断标志与是否保留输出无关：调用方必须知道这次读取不完整。
          record.outputTruncated = true
          return
        }
        const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data))
        const remaining = outputLimit - outputBytes
        const accepted = buffer.length > remaining ? buffer.subarray(0, remaining) : buffer
        if (accepted.length) {
          // Copy now: a stream buffer may be reused, and decoding is deferred
          // until finish() so a multibyte character can span two data events.
          const chunks = field === 'stdout' ? stdoutChunks : stderrChunks
          chunks.push(Buffer.from(accepted))
        }
        outputBytes += accepted.length
        if (buffer.length > remaining) record.outputTruncated = true
      }
      // A background log filter can finish before Git produces the rest of
      // history. Keep the actual exit status even for a requested stop.
      const filteredLog = filterStdout && (argv[0] === 'log' || (argv[0] === '--literal-pathspecs' && argv[1] === 'log'))
      let stopped = false
      let signaled = false
      const stopReading = () => {
        if (stopped || settled || source !== 'background' || (retainOutput !== false && !filteredLog)) return
        stopped = true
        record.outputTruncated = true
        try { signaled = child.kill('SIGTERM') === true } catch { /* Still bounded by the normal timeout. */ }
      }
      child.stdout?.on('data', (data) => {
        if (settled || stopped) return
        try {
          const output = filterStdout ? filterStdout(data, stopReading) : data
          if (output.length) collect('stdout', output)
          if (captureBytes && record.outputTruncated) stopReading()
        } catch (error) {
          child.kill()
          settle(-1, error.message)
        }
      })
      child.stderr?.on('data', (data) => collect('stderr', data))
      child.on('error', (error) => settle(-1, error.message))
      child.on('close', (code, signal) => {
        // A request can race a real exit. Never mask Git errors or timeouts.
        if (!settled && signaled && !timedOut && code === null && signal === 'SIGTERM') {
          Object.assign(record, { stoppedAtLimit: true })
        }
        settle(code ?? -1)
      })
      // Patch text is data, never argv: Git reads it from stdin, so it cannot be
      // mistaken for a command line and never reaches the ledger. A broken pipe
      // means Git already exited (a rejected patch, for example); its exit code
      // and stderr are the answer, so the write error is deliberately ignored.
      if (typeof input === 'string') {
        child.stdin?.on?.('error', () => {})
        child.stdin?.end?.(input)
      }
      timer = this.setTimer(() => {
        if (settled) return
        timedOut = true
        try { child.kill('SIGTERM') } catch { /* The close event still settles the record. */ }
        // Escalate when the process ignores SIGTERM; on Windows this is the only
        // way to be sure a hung child cannot keep the repository locked.
        killTimer = this.setTimer(() => { try { child.kill('SIGKILL') } catch { /* Already gone. */ } }, this.killGraceMs)
        killTimer?.unref?.()
      }, timeout)
      timer?.unref?.()
    })
  }

  /**
   * 启动一条纳入账本审计的长生命周期引用事务：`git update-ref --stdin` 收到
   * `start`、`verify HEAD <oid>`、`prepare`。只有本进程真正完整读到
   * `prepare: ok` 这一行才返回成功——这是写回索引的唯一许可。提前退出、超时、
   * 外部锁或 HEAD 变化都不会产生许可；`release()` 发送 `abort` 释放引用锁。
   *
   * 记录在进程结束时写入账本（argv、stdout、stderr、退出码、耗时），与普通命令
   * 一样经过脱敏并有条数上限；`prepare: ok` 必须来自这条子进程自己的 stdout。
   *
   * @param {{ cwd: string, headOid: string, intent: string, source?: string, target?: string, hunk?: string, timeoutMs?: number, lockTimeoutMs?: number, operationId?: string | null }} input
   */
  async beginHeadTransaction({ cwd, headOid, intent, source = 'background', target = '', hunk = '', timeoutMs = this.refTransactionTimeoutMs, lockTimeoutMs = this.refLockTimeoutMs, operationId = null }) {
    const noRelease = async () => null
    if (typeof headOid !== 'string' || !HEAD_OID_PATTERN.test(headOid)) {
      return { ok: false, code: 'invalid-head', reason: '无法确认当前 HEAD。', release: noRelease }
    }
    if (!cwd || !this.existsSync(cwd) || (this.worktree && cwd === this.worktree.root && !this.worktree.isCurrent())) {
      return { ok: false, code: 'lock-failed', reason: '仓库不可访问。', release: noRelease }
    }
    // 内部验证事务不能触发 reference-transaction 钩子，引用锁等待时间仅在这里限制。
    const transactionArgv = [
      ...NO_HOOKS_CONFIG,
      '-c', `core.filesRefLockTimeout=${lockTimeoutMs}`,
      '-c', `core.packedRefsTimeout=${lockTimeoutMs}`,
      'update-ref', '--stdin',
    ]
    const command = displayGitCommand(transactionArgv)
    const record = {
      id: this.idFactory(), operationId: operationId || this.createOperationId(), intent, source,
      argv: ['git', ...transactionArgv], displayCommand: command, command,
      cwd, ...auditTarget({ target, hunk }), startedAt: this.now(), endedAt: null,
      stdout: '', stderr: '', exitCode: null, ok: false, outputTruncated: false, timedOut: false,
    }
    const maxOutput = this.defaultMaxOutputBytes
    let stdoutRaw = ''
    let stderrRaw = ''
    let pendingLine = ''
    let discardingLine = false
    let stdoutTruncated = false
    let exitCode = null
    let timedOut = false
    let prepared = false
    let released = false
    let finished = false
    let readySettled = false
    let settleReady = null
    const ready = new Promise((resolve) => { settleReady = resolve })
    let resolveClose = null
    const closed = new Promise((resolve) => { resolveClose = resolve })
    let timer = null

    const finish = () => {
      if (finished) return
      finished = true
      if (timer) { this.clearTimer(timer); timer = null }
      record.stdout = redactCredentials(stdoutRaw)
      record.stderr = redactCredentials(stderrRaw)
      record.outputTruncated = stdoutTruncated
      record.exitCode = Number.isInteger(exitCode) ? exitCode : -1
      record.timedOut = timedOut
      // 只有真正收到 prepare: ok、正常 abort 并以 0 退出，才算一次成功的引用事务。
      record.ok = prepared && !timedOut && record.exitCode === 0
      record.endedAt = this.now()
      this.ledger.append(this.owner, record)
    }

    let child
    try {
      child = this.spawnImpl('git', transactionArgv, {
        cwd,
        shell: false,
        windowsHide: true,
        env: this.commandEnvironment(cwd),
      })
    } catch (error) {
      record.stderr = error.message
      finish()
      return { ok: false, code: 'lock-failed', reason: '无法启动 Git 引用事务。', release: noRelease }
    }

    const fail = (code) => {
      if (readySettled) return
      readySettled = true
      settleReady({ ok: false, code, reason: '', release: noRelease })
    }
    const onClose = (code) => {
      if (exitCode !== null) return
      exitCode = Number.isInteger(code) ? code : -1
      resolveClose(exitCode)
      // 没等到 prepare: ok 就退出：verify 失败（HEAD 已移动）或锁冲突。
      // 超时路径由定时器负责归类，这里不能把「我们主动 abort」误报成锁失败。
      if (!prepared && !readySettled && !timedOut) {
        fail(/is at [0-9a-f]+ but expected/i.test(stderrRaw) ? 'head-changed' : 'lock-failed')
      }
      finish()
    }

    child.stdout?.on('data', (data) => {
      const text = String(data)
      if (stdoutRaw.length < maxOutput) stdoutRaw += text.slice(0, maxOutput - stdoutRaw.length)
      let chunk = text
      // 上一段已经判定为超长行：丢掉直到下一个换行为止，绝不从中间续接。
      if (discardingLine) {
        const newline = chunk.indexOf('\n')
        if (newline < 0) return
        discardingLine = false
        chunk = chunk.slice(newline + 1)
      }
      pendingLine += chunk
      // 只把完整的行当作许可：`prepare: ok` 被拆到两个 chunk 里时不会误判。
      let newline
      while ((newline = pendingLine.indexOf('\n')) >= 0) {
        const line = pendingLine.slice(0, newline).replace(/\r$/, '')
        pendingLine = pendingLine.slice(newline + 1)
        if (line.length > REF_TRANSACTION_MAX_RECEIPT_BYTES) {
          stdoutTruncated = true
          continue
        }
        // 超时后迟到的回执只保留在账本里用于诊断，不再授予写回资格。
        if (readySettled || timedOut) continue
        if (line !== REF_TRANSACTION_MARKER) continue
        prepared = true
        readySettled = true
        if (timer) { this.clearTimer(timer); timer = null }
        settleReady({ ok: true, code: 'prepared', reason: '', release, isHeld: () => prepared && !released && exitCode === null })
      }
      // 未结束的行本身已经超长：整行丢弃到下一个换行，避免剪掉行首后把后缀当回执。
      if (pendingLine.length > REF_TRANSACTION_MAX_RECEIPT_BYTES) {
        stdoutTruncated = true
        pendingLine = ''
        discardingLine = true
      }
    })
    child.stderr?.on('data', (data) => {
      const text = String(data)
      if (stderrRaw.length < maxOutput) stderrRaw += text.slice(0, maxOutput - stderrRaw.length)
    })
    child.stdin?.on?.('error', () => {})

    const release = async () => {
      if (released) return record.ok ? Object.freeze({ ...record }) : null
      released = true
      try { child.stdin?.write?.('abort\n') } catch { /* 进程已退出 */ }
      try { child.stdin?.end?.() } catch { /* 进程已退出 */ }
      if (exitCode === null) {
        const closedInTime = await within(closed, REF_TRANSACTION_RELEASE_GRACE_MS, this.setTimer, this.clearTimer)
        if (!closedInTime) {
          try { child.kill('SIGKILL') } catch { /* 已退出 */ }
          await closed
        }
      }
      finish()
      return record.ok ? Object.freeze({ ...record }) : null
    }

    child.on('close', (code) => onClose(code))
    child.on('error', (error) => {
      stderrRaw += error.message
      onClose(-1)
    })

    timer = this.setTimer(async () => {
      if (prepared || readySettled) return
      // 超时一旦触发就立即失去写回资格：此后即使收到完整的 prepare: ok，
      // 也只保留在账本 stdout 里用于诊断，不会再授予写回。
      timedOut = true
      // 超时也先尝试 abort：Git 若还在，会清理它自己创建的锁；不响应再强杀。
      try { child.stdin?.write?.('abort\n') } catch { /* 已退出 */ }
      try { child.stdin?.end?.() } catch { /* 已退出 */ }
      if (exitCode === null) {
        const closedInTime = await within(closed, this.killGraceMs, this.setTimer, this.clearTimer)
        if (!closedInTime) {
          try { child.kill('SIGKILL') } catch { /* 已退出 */ }
          await closed
        }
      }
      finish()
      fail('timeout')
    }, timeoutMs)
    timer?.unref?.()

    try {
      // `start` 与 `verify` 只是事务命令；真正的许可来自下面的 prepare: ok。
      child.stdin.write(`start\nverify HEAD ${headOid}\nprepare\n`)
    } catch {
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
    }

    return ready
  }
}

module.exports = {
  CommandLedger,
  GitCommandService,
  waitForGitReads,
  displayGitCommand,
  redactCredentials,
  DEFAULT_TIMEOUT_MS,
  NETWORK_TIMEOUT_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  REF_TRANSACTION_TIMEOUT_MS,
  REF_TRANSACTION_LOCK_TIMEOUT_MS,
  NO_HOOKS_CONFIG,
}
