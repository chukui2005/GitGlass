const { EventEmitter } = require('node:events')
const { GitCommandService, redactCredentials, DEFAULT_MAX_OUTPUT_BYTES } = require('../../electron/git-command-service.cjs')

function fakeChild({ stdout = '', stderr = '', stdoutChunks = null, stderrChunks = null, code = 0, close = true } = {}) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.killed = false
  child.kill = () => {
    child.killed = true
    queueMicrotask(() => child.emit('close', null))
  }
  if (close) {
    queueMicrotask(() => {
      const emitChunks = (stream, chunks, text) => {
        for (const chunk of chunks || []) stream.emit('data', Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        if (!chunks && text) stream.emit('data', Buffer.from(text))
      }
      emitChunks(child.stdout, stdoutChunks, stdout)
      emitChunks(child.stderr, stderrChunks, stderr)
      child.emit('close', code)
    })
  }
  return child
}

function serviceWith(spawnImpl, options = {}) {
  return new GitCommandService({ spawnImpl, existsSync: () => true, ...options })
}

describe('GitCommandService bounded history', () => {
  it.each([
    ['background', ['log'], null, 'SIGTERM', true, true],
    ['background', ['--literal-pathspecs', 'log'], null, 'SIGTERM', true, true],
    ['background', ['log'], 128, null, true, false],
    ['background', ['log'], null, 'SIGTERM', false, false],
    ['background', ['log'], null, 'SIGKILL', true, false],
    ['background', ['log'], 0, null, true, false],
    ['user', ['log'], 0, null, true, false],
    ['background', ['add'], 0, null, true, false],
  ])('audits a requested stop for %s %j, exit %s, signal %s, delivered %s', async (source, argv, code, signal, delivered, expected) => {
    const child = fakeChild({ close: false })
    child.kill = vi.fn(() => delivered)
    const service = serviceWith(() => child)
    const pending = service.run({
      source, cwd: 'D:/repo', argv, intent: 'Query commit history',
      filterStdout: (chunk, stop) => { stop(); return chunk },
    })
    child.stdout.emit('data', Buffer.from('complete\n'))
    expect(child.kill).toHaveBeenCalledTimes(source === 'background' && argv.includes('log') ? 1 : 0)
    expect(service.history()).toHaveLength(0)
    child.emit('close', code, signal)
    const record = await pending
    expect(record.stdout).toBe('complete\n')
    expect(Boolean(record.stoppedAtLimit)).toBe(expected)
    expect(record.exitCode).toBe(code ?? -1)
    expect(record.ok).toBe(code === 0)
  })
})

describe('GitCommandService', () => {
  it('records argv, output, result, source and safe spawn options', async () => {
    let received
    const spawnImpl = (binary, argv, options) => {
      received = { binary, argv, options }
      return fakeChild({ stdout: 'main\n', stderr: 'warning\n' })
    }
    const service = serviceWith(spawnImpl, { idFactory: () => 'id-1', now: () => '2026-01-01T00:00:00.000Z' })
    const record = await service.run({ argv: ['status', '--porcelain=v1'], intent: 'Read working tree status', source: 'background', cwd: 'D:/repo' })

    expect(received.binary).toBe('git')
    expect(received.argv).toEqual(['status', '--porcelain=v1'])
    expect(received.options).toMatchObject({ cwd: 'D:/repo', shell: false, windowsHide: true })
    // Credential prompts are disabled so a missing credential fails instead of hanging.
    expect(received.options.env).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' })
    expect(record).toMatchObject({
      id: 'id-1', operationId: 'id-1', source: 'background', argv: ['git', 'status', '--porcelain=v1'],
      displayCommand: 'git status --porcelain=v1', stdout: 'main\n', stderr: 'warning\n', exitCode: 0, ok: true,
      outputTruncated: false, timedOut: false,
    })
    expect(service.history()).toEqual([record])
  })

  it('accepts a narrow environment extension but never lets it re-enable credential prompts', async () => {
    let received
    const spawnImpl = (binary, argv, options) => {
      received = { binary, argv, options }
      return fakeChild({ code: 0 })
    }
    const service = serviceWith(spawnImpl)
    await service.run({
      argv: ['-c', 'protocol.allow=never', 'clone', '--', 'https://host/x.git', 'x'],
      intent: 'Clone repository',
      source: 'user',
      cwd: 'D:/parent',
      env: { GIT_ALLOW_PROTOCOL: 'https', GIT_TERMINAL_PROMPT: '1', GIT_ASKPASS: 'askpass', SSH_ASKPASS: 'x', IGNORED: 5 },
    })
    // The caller's allow-list reaches Git; the prompt variables stay owned by the service,
    // and non-string values are dropped instead of reaching spawn().
    expect(received.options.env).toMatchObject({ GIT_ALLOW_PROTOCOL: 'https', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' })
    expect(received.options.env.IGNORED).toBeUndefined()
  })

  it('decodes a UTF-8 character split across two output chunks without replacement text', async () => {
    const text = '第一行：中文\n第二行：逐行历史\n'
    const bytes = Buffer.from(text, 'utf8')
    // Split inside the three-byte UTF-8 encoding of 中, not between characters.
    const splitAt = bytes.indexOf(Buffer.from('中', 'utf8')) + 1
    expect(splitAt).toBeGreaterThan(1)
    expect(splitAt).toBeLessThan(bytes.length)
    const service = serviceWith(() => fakeChild({
      stdoutChunks: [bytes.subarray(0, splitAt), bytes.subarray(splitAt)],
    }))
    const { record, stdout } = await service.runCapturingOutput({
      argv: ['log', '-1'],
      intent: 'Read recent commits',
      source: 'background',
      cwd: 'D:/repo',
    })
    expect(stdout).toBe(text)
    expect(record.stdout).toBe(text)
    expect(record.stdout).not.toContain('\ufffd')
  })

  it('still truncates at the raw byte limit before decoding UTF-8', async () => {
    const text = '汉字'.repeat(10)
    const bytes = Buffer.from(text, 'utf8')
    const limit = 4 // one complete 汉 plus one byte of the next character
    const service = serviceWith(() => fakeChild({ stdout: text }), { defaultMaxOutputBytes: limit })
    const record = await service.run({ argv: ['log'], intent: 'Read recent commits', source: 'background', cwd: 'D:/repo' })
    expect(record.outputTruncated).toBe(true)
    expect(record.stdout).toBe(bytes.subarray(0, limit).toString('utf8'))
  })

  it.each([
    ['exact ledger limit', '!', 64, true, false],
    ['one byte over the ledger limit', '!!', 64, false, false],
    ['exact capture limit', '!!', 5, false, false],
    ['one byte over the capture limit', '!!!', 5, false, true],
  ])('retains both streams or neither at the %s', async (_label, stderr, maxOutputBytes, retain, truncated) => {
    const bytes = Buffer.from('文')
    const service = serviceWith(() => fakeChild({
      stdoutChunks: [bytes.subarray(0, 1), bytes.subarray(1)], stderr,
    }), { defaultMaxOutputBytes: 4 })
    const { record, stdout } = await service.runCapturingOutput({
      argv: ['status'], cwd: 'D:/repo', intent: 'Read working tree status', source: 'background',
      maxOutputBytes, limitLedgerOutput: true,
    })
    expect(stdout).toBe('文')
    expect(record.outputRetained).toBe(retain ? undefined : false)
    expect(service.history()[0]).toMatchObject({
      stdout: retain ? '文' : '', stderr: retain ? stderr : '', outputTruncated: truncated,
    })
  })

  it('can keep only execution metadata and discard the output entirely', async () => {
    const service = serviceWith(() => fakeChild({ stdout: 'remote.origin.url https://user:token@host/x.git\n', code: 0 }))
    const { record, stdout } = await service.runCapturingOutput({
      argv: ['config', '--get-regexp', '^remote\\.'],
      intent: 'Read remote configuration version',
      source: 'background',
      cwd: 'D:/repo',
      retainOutput: false,
    })
    // 原始输出只回给调用方做哈希，账本记录里一个字都不留。
    expect(stdout).toContain('token')
    expect(record.stdout).toBe('')
    expect(record.stderr).toBe('')
    expect(record.outputRetained).toBe(false)
    expect(record.outputTruncated).toBe(false)
    expect(record).toMatchObject({ intent: 'Read remote configuration version', exitCode: 0, ok: true })
  })

  it('still flags truncation when the output is not retained', async () => {
    const big = `${'x'.repeat(200)}\n`.repeat(40)
    const service = serviceWith(() => fakeChild({ stdout: big, code: 0 }), { defaultMaxOutputBytes: 128 })
    const { record, stdout } = await service.runCapturingOutput({
      argv: ['config', '--get-regexp', '^remote\\.'],
      intent: 'Read remote configuration version',
      source: 'background',
      cwd: 'D:/repo',
      retainOutput: false,
    })
    // 不保留输出，但必须知道自己被截断了：否则按部分内容算出的版本会被当成完整版本。
    expect(record.outputTruncated).toBe(true)
    expect(record.stdout).toBe('')
    expect(stdout.length).toBeLessThan(big.length)
  })

  it('keeps a failure with stderr and a nonzero exit code', async () => {
    const service = serviceWith(() => fakeChild({ stderr: 'fatal: failed', code: 128 }))
    const record = await service.run({ argv: ['commit', '-m', 'test'], intent: 'Create commit', source: 'user', cwd: 'D:/repo' })
    expect(record).toMatchObject({ ok: false, exitCode: 128, stderr: 'fatal: failed', source: 'user' })
  })

  it('terminates a command that exceeds its timeout and marks the record', async () => {
    let child
    const service = serviceWith(() => { child = fakeChild({ close: false }); return child }, { defaultTimeoutMs: 5 })
    const record = await service.run({ argv: ['push', 'origin', 'main'], intent: 'Push branch safely', source: 'user', cwd: 'D:/repo' })

    expect(child.killed).toBe(true)
    expect(record).toMatchObject({ ok: false, exitCode: -1, timedOut: true })
    expect(record.stderr).toContain('命令执行超时')
  })

  it('redacts credential-bearing URLs and tokens from captured output', async () => {
    const service = serviceWith(() => fakeChild({
      stdout: 'https://remote.example/x?token=abc123\n',
      stderr: "fatal: unable to access 'https://user:s3cret@github.com/chukui2005/GitGlass.git/': 403\n",
      code: 128,
    }))
    const record = await service.run({ argv: ['push', 'origin', 'main'], intent: 'Push branch safely', source: 'user', cwd: 'D:/repo' })

    expect(record.stderr).not.toContain('s3cret')
    expect(record.stderr).toContain("'https://github.com/chukui2005/GitGlass.git/'")
    expect(record.stdout).not.toContain('abc123')
    expect(record.stdout).toContain('token=<redacted>')
  })

  it('caps retained output and flags truncation', async () => {
    const big = 'x'.repeat(DEFAULT_MAX_OUTPUT_BYTES + 1024)
    const service = serviceWith(() => fakeChild({ stdout: big }))
    const record = await service.run({ argv: ['log'], intent: 'Read recent commits', source: 'background', cwd: 'D:/repo' })

    expect(record.outputTruncated).toBe(true)
    expect(Buffer.byteLength(record.stdout)).toBe(DEFAULT_MAX_OUTPUT_BYTES)
    expect(record.ok).toBe(true)
  })

  it('honours an explicit larger budget for diff-style reads', async () => {
    const big = 'y'.repeat(DEFAULT_MAX_OUTPUT_BYTES + 1024)
    const service = serviceWith(() => fakeChild({ stdout: big }))
    const record = await service.run({ argv: ['diff'], intent: 'Read file diff', source: 'background', cwd: 'D:/repo', maxOutputBytes: 1024 * 1024 })
    expect(record.outputTruncated).toBe(false)
    expect(Buffer.byteLength(record.stdout)).toBe(big.length)
  })

  it('never executes anything without a repository', async () => {
    let spawned = false
    const service = new GitCommandService({ spawnImpl: () => { spawned = true }, existsSync: () => false })
    const record = await service.run({ argv: ['status'], intent: 'Read working tree status', source: 'background', cwd: 'D:/missing' })
    expect(spawned).toBe(false)
    expect(record).toMatchObject({ ok: false, exitCode: -1, stderr: 'No repository is open.' })
  })
})

describe('patch input on stdin', () => {
  const patch = 'diff --git a/a.txt b/a.txt\nindex 1..2 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n'

  function stdinChild({ code = 0, stderr = '' } = {}) {
    const child = fakeChild({ code, stderr })
    const written = []
    child.stdin = {
      on: (event, handler) => { if (event === 'error') child.stdin.errorHandler = handler },
      end: (data) => { written.push(data) },
    }
    return { child, written }
  }

  it('sends the patch through stdin and keeps the target file and hunk in the record', async () => {
    let written
    const service = serviceWith(() => {
      const harness = stdinChild()
      written = harness.written
      return harness.child
    })
    const record = await service.run({
      argv: ['apply', '--cached', '-'],
      intent: 'Stage diff hunk',
      source: 'user',
      cwd: 'D:/repo',
      input: patch,
      target: 'a.txt',
      hunk: '@@ -1 +1 @@',
    })
    // 补丁是执行输入，不是命令：它不进 argv、不进账本，只经 stdin 交给 Git。
    expect(written).toEqual([patch])
    expect(record.argv).toEqual(['git', 'apply', '--cached', '-'])
    expect(record).toMatchObject({ ok: true, target: 'a.txt', hunk: '@@ -1 +1 @@' })
    expect(JSON.stringify(record)).not.toContain('+new')
  })

  it('adds no audit fields when a command has no patch target', async () => {
    const service = serviceWith(() => fakeChild({}))
    const record = await service.run({ argv: ['status'], intent: 'Read working tree status', source: 'background', cwd: 'D:/repo' })
    expect(record).not.toHaveProperty('target')
    expect(record).not.toHaveProperty('hunk')
  })

  it('keeps Git real exit code when the patch is refused before stdin is read', async () => {
    const service = serviceWith(() => {
      const harness = stdinChild({ code: 128, stderr: 'error: patch failed: a.txt:1\n' })
      const end = harness.child.stdin.end
      harness.child.stdin.end = (data) => {
        end(data)
        // Git 已经退出：写入补丁时管道断开，不能变成未处理的错误。
        harness.child.stdin.errorHandler?.(new Error('EPIPE'))
      }
      return harness.child
    })
    const record = await service.run({ argv: ['apply', '--cached', '-'], intent: 'Stage diff hunk', source: 'user', cwd: 'D:/repo', input: patch, target: 'a.txt', hunk: '@@ -1 +1 @@' })
    expect(record).toMatchObject({ ok: false, exitCode: 128 })
    expect(record.stderr).toContain('patch failed')
  })

  it('records rejected hunk operations without executing anything', () => {
    const service = serviceWith(() => { throw new Error('rejections must not spawn') })
    const record = service.recordRejection({
      argv: ['apply', '--cached', '-R', '-'],
      intent: 'Unstage diff hunk',
      source: 'user',
      cwd: 'D:/repo',
      stderr: 'Diff 已过期',
      userMessage: 'Diff 已过期',
      target: 'a.txt',
      hunk: '@@ -1 +1 @@',
    })
    expect(record).toMatchObject({ rejected: true, exitCode: null, target: 'a.txt', hunk: '@@ -1 +1 @@', stderr: 'Diff 已过期' })
    expect(record.displayCommand).toContain('本地校验拒绝，未执行 Git 命令')
  })

  it('records a completed index transaction without spawning a second command', () => {
    const service = serviceWith(() => { throw new Error('outcomes must not spawn') }, { idFactory: () => 'op-outcome', now: () => '2026-01-01T00:00:00.000Z' })
    const record = service.recordOutcome({
      argv: ['apply', '--cached', '--whitespace=nowarn', '--no-ignore-whitespace', '-'],
      intent: 'Stage diff lines',
      source: 'user',
      cwd: 'D:/repo',
      target: 'a.txt',
      hunk: '@@ -1 +1 @@',
      ok: true,
      exitCode: 0,
    })
    expect(record).toMatchObject({
      operationId: 'op-outcome',
      source: 'user',
      intent: 'Stage diff lines',
      argv: ['git', 'apply', '--cached', '--whitespace=nowarn', '--no-ignore-whitespace', '-'],
      displayCommand: 'git apply --cached --whitespace=nowarn --no-ignore-whitespace -',
      target: 'a.txt',
      hunk: '@@ -1 +1 @@',
      exitCode: 0,
      ok: true,
    })
    expect(record.rejected).toBeUndefined()

    const transaction = service.recordOutcome({
      argv: null,
      intent: 'Stage diff lines',
      cwd: 'D:/repo',
      target: 'a.txt',
      hunk: '@@ -1 +1 @@',
      ok: true,
      displayNote: '索引事务完成：临时索引校验通过，真实索引已原子替换',
    })
    // 索引事务不是一条 Git 命令：不伪造 argv，也不伪造退出码。
    expect(transaction).toMatchObject({
      argv: [],
      exitCode: null,
      ok: true,
      displayCommand: '',
      displayNote: '索引事务完成：临时索引校验通过，真实索引已原子替换',
    })

    const failed = service.recordOutcome({
      argv: null,
      intent: 'Stage diff lines',
      cwd: 'D:/repo',
      target: 'a.txt',
      ok: false,
      stderr: 'index.lock',
      userMessage: '索引正被另一个 Git 进程使用',
      displayNote: '索引事务未完成，真实索引未改动',
    })
    // 这是一次真实执行过的操作：不能用 rejected 伪装成「未执行 Git 命令」。
    expect(failed).toMatchObject({ ok: false, failed: true, exitCode: null, stderr: 'index.lock', displayCommand: '', displayNote: '索引事务未完成，真实索引未改动' })
    expect(failed.rejected).toBeUndefined()
  })
})

describe('unredacted output capture', () => {
  const diffWithToken = 'diff --git a/api.txt b/api.txt\n--- a/api.txt\n+++ b/api.txt\n@@ -1 +1,2 @@\n base\n+endpoint = https://api.example.test/x?access_token=SECRET-42\n'

  it('hands the patch builder the bytes Git produced while the record stays redacted', async () => {
    const service = serviceWith(() => fakeChild({ stdout: diffWithToken }))
    const { record, stdout } = await service.runCapturingOutput({ argv: ['diff', '--', 'api.txt'], intent: 'Read hunk patch', source: 'background', cwd: 'D:/repo', maxOutputBytes: 1024 * 1024 })
    // 补丁路径需要原始字节：行里只是「长得像」凭据，也不能被改写。
    expect(stdout).toContain('SECRET-42')
    // 账本记录仍然脱敏，且与 run() 生成的是同一形状。
    expect(record.stdout).not.toContain('SECRET-42')
    expect(record.stdout).toContain('access_token=<redacted>')
    expect(service.history()).toEqual([record])
    expect(service.history()[0].stdout).not.toContain('SECRET-42')
  })

  it('keeps run() output redacted so no caller can leak the raw text by accident', async () => {
    const service = serviceWith(() => fakeChild({ stdout: diffWithToken }))
    const record = await service.run({ argv: ['diff', '--', 'api.txt'], intent: 'Read file diff', source: 'background', cwd: 'D:/repo' })
    expect(record.stdout).not.toContain('SECRET-42')
    expect(record).not.toHaveProperty('stdoutRaw')
  })

  it('reports the same real failure through both entry points', async () => {
    const service = serviceWith(() => fakeChild({ stderr: 'fatal: bad revision', code: 128 }))
    const { record, stdout } = await service.runCapturingOutput({ argv: ['diff', '--', 'api.txt'], intent: 'Read hunk patch', source: 'background', cwd: 'D:/repo' })
    expect(record).toMatchObject({ ok: false, exitCode: 128 })
    expect(stdout).toBe('')
  })
})

describe('redactCredentials', () => {
  it('leaves large credential-free output untouched without pathological backtracking', () => {
    const big = 'y'.repeat(200_000)
    const started = Date.now()
    expect(redactCredentials(big)).toBe(big)
    // The unbounded scheme pattern took seconds per 64 KiB chunk; keep this honest.
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('redacts a credential URL inside large output', () => {
    const text = 'x'.repeat(100_000) + ' https://user:tok@example.com/repo\n'
    const redacted = redactCredentials(text)
    expect(redacted).not.toContain('tok@')
    expect(redacted).toContain('https://example.com/repo')
  })

  it('redacts each NUL-delimited record without swallowing the next path', () => {
    const raw = 'a&token=sample.txt\0normal file.txt\0'
    expect(redactCredentials(raw)).toBe('a&token=<redacted>\0normal file.txt\0')
  })

  it('keeps ordinary output untouched', () => {
    expect(redactCredentials('git@github.com:owner/repo.git')).toBe('git@github.com:owner/repo.git')
    expect(redactCredentials('https://github.com/owner/repo')).toBe('https://github.com/owner/repo')
  })

  it('strips embedded credentials and query tokens', () => {
    expect(redactCredentials('https://user:secret@example.com/repo')).toBe('https://example.com/repo')
    expect(redactCredentials('?access_token=abc&x=1')).toBe('?access_token=<redacted>&x=1')
    expect(redactCredentials('git clone https://token@example.com/x')).toBe('git clone https://example.com/x')
  })
})

// 可控的引用事务子进程：测试自己推送 stdout 行，release 时关闭。
function fakeTransactionChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = new EventEmitter()
  child.stdin.write = () => true
  child.stdin.end = () => { queueMicrotask(() => child.emit('close', 0)) }
  child.kill = () => { queueMicrotask(() => child.emit('close', null)) }
  return child
}

describe('reference transaction receipt parsing', () => {
  it('discards an overlong line to the next newline instead of matching its suffix', async () => {
    const child = fakeTransactionChild()
    const service = serviceWith(() => child, { refTransactionTimeoutMs: 2_000 })
    let settled = false
    const pending = service.beginHeadTransaction({ cwd: 'D:/repo', headOid: 'a'.repeat(40), intent: 'Hold HEAD for index write' })
    pending.then(() => { settled = true })

    // 超长行以回执文本结尾，但它并不是独立的一行。
    child.stdout.emit('data', Buffer.from('x'.repeat(5_000)))
    child.stdout.emit('data', Buffer.from('prepare: ok\n'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(settled).toBe(false)

    // 另一段超长行跨 chunk；丢弃到下一个换行，不能把剪掉行首后的后缀当回执。
    child.stdout.emit('data', Buffer.from('y'.repeat(3_000)))
    child.stdout.emit('data', Buffer.from(`${'y'.repeat(3_000)}prepare: ok\n`))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(settled).toBe(false)

    // 只有真正完整的 `prepare: ok` 行才授予写回资格。
    child.stdout.emit('data', Buffer.from('start: ok\nprepare: ok\n'))
    const transaction = await pending
    expect(transaction).toMatchObject({ ok: true, code: 'prepared' })
    await transaction.release()

    const [record] = service.history()
    expect(record).toMatchObject({ ok: true, exitCode: 0, timedOut: false })
    // 超长行被丢弃这件事仍然如实记录，便于诊断。
    expect(record.outputTruncated).toBe(true)
    expect(record.stdout).toContain('prepare: ok')
  }, 20_000)

  it('does not grant permission for a final line without a newline', async () => {
    const child = fakeTransactionChild()
    const service = serviceWith(() => child, { refTransactionTimeoutMs: 2_000 })
    const pending = service.beginHeadTransaction({ cwd: 'D:/repo', headOid: 'a'.repeat(40), intent: 'Hold HEAD for index write' })
    child.stdout.emit('data', Buffer.from('start: ok\nprepare: ok'))
    // 没有换行就不是完整行；进程关闭后仍按失败处理。
    child.emit('close', 0)
    const transaction = await pending
    expect(transaction.ok).toBe(false)
    expect(transaction.code).toBe('lock-failed')
    const [record] = service.history()
    expect(record.ok).toBe(false)
    expect(record.stdout).toBe('start: ok\nprepare: ok')
  }, 20_000)
})
