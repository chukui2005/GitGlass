const { RepositoryService, redactRemoteUrl } = require('../../electron/repository-service.cjs')
const { diffSnapshot, describeHunks } = require('../../electron/patch-hunks.cjs')

function commandsFor(records, overrides = {}) {
  return {
    run: async (request) => ({ ...request, id: 'record', operationId: request.operationId || 'operation', argv: ['git', ...request.argv], displayCommand: `git ${request.argv.join(' ')}`, stdout: records.shift() ?? '', stderr: '', exitCode: 0, ok: true, ...overrides }),
    plan: (request) => ({ phase: 'planned', ...request, operationId: request.operationId || 'planned-operation', argv: [...request.argv], displayCommand: `git ${request.argv.join(' ')}` }),
    async runCapturingOutput(request) {
      const record = await this.run(request)
      return { record, stdout: record.stdout }
    },
  }
}
describe('History search limits', () => {
  it('keeps complete lines and drops an incomplete commit or branch name', async () => {
    const complete = ['a'.repeat(40), 'aaaaaaa', '', 'kept', 'tester', '', '', ''].join('\x1f')
    const commands = commandsFor([complete + '\npartial', 'main\0*\0abcdef0\0\ntopic'], { outputTruncated: true })
    const repo = new RepositoryService(commands, () => 'D:/repo')
    expect(await repo.commits()).toMatchObject({ truncated: true, commits: [{ subject: 'kept' }] })
    expect((await repo.branches()).branches).toMatchObject([{ name: 'main' }])
  })

  it.each([false, true])('preserves complete matches before an oversized summary (split=%s)', async split => {
    const match = ['a'.repeat(40), 'aaaaaaa', '', 'fix one', 'tester', '', '', ''].join('\x1f') + '\0message\0'
    const oversized = 'x'.repeat(1024 * 1024 + 1) + '\0fix\0'
    const commands = {
      run: async ({ filterStdout }) => {
        const chunks = split ? [match, oversized] : [match + oversized]
        return { ok: true, stdout: [...chunks, match].map(filterStdout).join('') }
      },
    }
    const repo = new RepositoryService(commands, () => 'D:/repo')
    expect(await repo.queryHistory({ keyword: 'fix' })).toMatchObject({
      ok: true, truncated: true, commits: [{ subject: 'fix one' }],
    })
  })
})

describe('Working tree status limits', () => {
  it.each([{ ok: false }, { ok: true, outputTruncated: true }])('distinguishes failed branch reads from detached HEAD (%j)', async branch => {
    const commands = commandsFor([''])
    commands.run = vi.fn(commands.run).mockResolvedValueOnce({ ...branch, stdout: '' })
    const repo = new RepositoryService(commands, () => 'D:/repo')
    expect(await repo.state()).toMatchObject({ ok: false, branch: '', files: [] })
  })

  it('never accepts partial output from a failed status command', async () => {
    const commands = {
      run: vi.fn(async () => ({ ok: true, stdout: 'main\n' })),
      runCapturingOutput: async () => ({ record: { ok: false }, stdout: ' M a.txt\0' }),
      recordRejection: request => ({ ...request, rejected: true }),
    }
    const repo = new RepositoryService(commands, () => 'D:/repo')
    expect(await repo.state()).toMatchObject({ ok: false, files: [], error: expect.stringContaining('无法读取') })
    expect(await repo.commit('do not run')).toMatchObject({ rejected: true, userMessage: expect.stringContaining('无法读取') })
    expect(commands.run).not.toHaveBeenCalledWith(expect.objectContaining({ argv: expect.arrayContaining(['commit']) }))
  })

  it('redacts omitted status output per path without losing subsequent rows or leaking raw text', async () => {
    const commands = {
      run: vi.fn(async () => ({ ok: true, stdout: 'main\n' })),
      runCapturingOutput: vi.fn(async () => ({
        record: { ok: true, outputRetained: false, stdout: '', stderr: '' },
        stdout: ' M a?token=do-not-store\0?? 路径.txt\0',
      })),
    }
    const state = await new RepositoryService(commands, () => 'D:/repo').state()
    expect(state.files.map(file => file.path)).toEqual(['a?token=<redacted>', '路径.txt'])
    expect(JSON.stringify(state)).not.toContain('do-not-store')
    expect(commands.run).toHaveBeenCalledTimes(1)
    expect(commands.runCapturingOutput).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      maxOutputBytes: 1024 * 1024, limitLedgerOutput: true, argv: expect.arrayContaining(['status']),
    }))
  })

  it('rejects incomplete lists even when the truncated output ends on a file boundary', async () => {
    const partial = { ok: true, outputTruncated: true, stdout: ' M a.txt\0' }
    const commands = {
      run: async () => ({ ok: true, stdout: 'main\n' }),
      runCapturingOutput: vi.fn(async () => ({ record: partial, stdout: partial.stdout })),
      recordRejection: (request) => ({ ...request, rejected: true }),
    }
    const repo = new RepositoryService(commands, () => 'D:/repo')
    expect(await repo.state()).toMatchObject({ ok: false, branch: '', files: [], error: expect.stringContaining('截断') })
    expect(await repo.stageSelected(['a.txt'])).toMatchObject({ rejected: true })
    expect(await repo.prepareSwitch('feature')).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(commands.runCapturingOutput).toHaveBeenCalledTimes(3)
  })
})

describe('Branch workspace safety', () => {
  it('blocks a switch on a dirty worktree without constructing a switch plan', async () => {
    const repo = new RepositoryService(commandsFor(['', 'main\n', ' M changed.js\0']), () => 'D:/repo')
    const result = await repo.prepareSwitch('feature/report')
    expect(result).toMatchObject({ ok: false, blocked: true })
    expect(result.reason).toContain('不会自动 stash')
  })
  it('plans, then executes, a clean branch switch using argv', async () => {
    const repo = new RepositoryService(commandsFor(['', 'main\n', '', '', 'main\n', '', '', 'main\n', '']), () => 'D:/repo')
    const plan = await repo.prepareSwitch('feature/report')
    expect(plan.plan).toMatchObject({ phase: 'planned', operationId: 'planned-operation', argv: ['switch', 'feature/report'], displayCommand: 'git switch feature/report' })
    const result = await repo.executeSwitch('feature/report', false, plan.plan.operationId)
    expect(result.execution).toMatchObject({ argv: ['git', 'switch', 'feature/report'], operationId: plan.plan.operationId })
  })
  it('uses Git ref validation failures to reject unsafe branch names', async () => {
    const commands = { run: async (request) => ({ ...request, ok: false, stderr: 'fatal: invalid branch name', stdout: '', exitCode: 1 }), plan: () => { throw new Error('invalid refs must not be planned') } }
    const repo = new RepositoryService(commands, () => 'D:/repo')
    for (const name of ['@{}', 'feature/.hidden', 'main.lock']) {
      const result = await repo.prepareSwitch(name)
      expect(result).toMatchObject({ ok: false, blocked: true, plan: null })
      expect(result.validation.argv).toEqual(['check-ref-format', '--branch', name])
    }
  })
})

describe('Diff read contract for hunk operations', () => {
  const twoHunks = [
    'diff --git a/src/app.js b/src/app.js',
    'index 1111111..2222222 100644',
    '--- a/src/app.js',
    '+++ b/src/app.js',
    '@@ -1,6 +1,6 @@',
    ' line 1',
    '-line 2',
    '+line 2 edited',
    ' line 3',
    '@@ -28,7 +28,7 @@',
    ' line 28',
    '-line 29',
    '+line 29 edited',
    ' line 30',
    '',
  ].join('\n')

  function stubCommands({ stdout = twoHunks, rawStdout = null, outputTruncated = false, ok = true } = {}) {
    const requests = []
    // 展示读取会先问 HEAD（已暂存区域）与索引条目模式；按命令返回形状正确的最小输出。
    const stdoutFor = (request) => {
      if (request.argv.includes('rev-parse')) return `${'a'.repeat(40)}\n`
      if (request.argv.includes('ls-files')) return `100644 ${'a'.repeat(40)} 0\tsrc/app.js\u0000`
      return stdout
    }
    const recordFor = (request) => ({ ...request, id: 'record', operationId: 'operation', argv: ['git', ...request.argv], displayCommand: `git ${request.argv.join(' ')}`, stdout, stderr: '', exitCode: ok ? 0 : 1, ok, outputTruncated })
    return {
      requests,
      run: async (request) => {
        requests.push(request)
        return { ...recordFor(request), stdout: stdoutFor(request) }
      },
      // 真实实现里 runCapturingOutput 额外返回脱敏前的 stdout；快照与块清单必须用它。
      runCapturingOutput: async (request) => {
        requests.push(request)
        return { record: recordFor(request), stdout: rawStdout ?? stdoutFor(request) }
      },
      recordRejection: (request) => ({ ...request, rejected: true, ok: false, exitCode: null, argv: ['git', ...request.argv] }),
    }
  }

  it('reads the staged area with the pinned patch parameters and hands back locators', async () => {
    const commands = stubCommands()
    const repo = new RepositoryService(commands, () => 'D:/repo')
    const result = await repo.diff({ path: 'src/app.js', area: 'staged' })
    // 已暂存 Diff 先把快照绑定到生成它的 HEAD，再读取补丁，最后确认条目是普通文件。
    expect(commands.requests[0].argv).toEqual(['rev-parse', '--verify', '--quiet', 'HEAD'])
    expect(commands.requests[1].argv).toEqual(['--literal-pathspecs', 'diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '-U3', '--inter-hunk-context=0', '--', 'src/app.js'])
    // 展示读取的预算仍放宽到 1 MiB，并保留原有的记录字段。
    expect(commands.requests[1].maxOutputBytes).toBe(1024 * 1024)
    expect(commands.requests[2].argv).toEqual(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', 'src/app.js'])
    expect(result).toMatchObject({ ok: true, area: 'staged', path: 'src/app.js' })
    expect(result.snapshot).toMatch(/^[0-9a-f]{64}$/)
    // 快照包含 HEAD：同树新提交也会让旧选择失效。
    expect(result.snapshot).toBe(diffSnapshot({ cwd: 'D:/repo', area: 'staged', filePath: 'src/app.js', raw: twoHunks, head: 'a'.repeat(40) }))
    expect(result.hunkSupport.hunks.map((hunk) => hunk.range)).toEqual(['@@ -1,6 +1,6 @@', '@@ -28,7 +28,7 @@'])
    // 块头原文（可能带函数上下文）不下发，只给范围与内容摘要。
    expect(result.hunkSupport.hunks.every((hunk) => !('header' in hunk))).toBe(true)
    // 普通文件：按行入口可用。
    expect(result.lineSupport).toEqual({ ok: true, reason: '' })
    expect(result.stdout).toBe(twoHunks)
  })

  it('derives the snapshot and hunk locators from the unredacted output, not the ledger copy', async () => {
    // 展示记录可以脱敏（例如行里含 token= 样式），但快照与块标识必须基于原始字节，
    // 否则操作时重读的原始 Diff 会和界面下发的标识对不上。
    const redacted = twoHunks.replace('+line 29 edited', '+token=<redacted>')
    const raw = twoHunks.replace('+line 29 edited', '+token=SECRET-42')
    const commands = stubCommands({ stdout: redacted, rawStdout: raw })
    const repo = new RepositoryService(commands, () => 'D:/repo')
    const result = await repo.diff({ path: 'src/app.js', area: 'unstaged' })
    expect(result.snapshot).toBe(diffSnapshot({ cwd: 'D:/repo', area: 'unstaged', filePath: 'src/app.js', raw }))
    expect(result.snapshot).not.toBe(diffSnapshot({ cwd: 'D:/repo', area: 'unstaged', filePath: 'src/app.js', raw: redacted }))
    expect(result.hunkSupport.hunks[1].contentHash).toBe(describeHunks(raw).hunks[1].contentHash)
    // 送到渲染层与账本的仍然是脱敏后的记录。
    expect(result.stdout).toBe(redacted)
  })

  it('reports truncation instead of publishing hunk locators', async () => {
    const repo = new RepositoryService(stubCommands({ outputTruncated: true }), () => 'D:/repo')
    const result = await repo.diff({ path: 'src/app.js', area: 'unstaged' })
    expect(result.hunkSupport).toMatchObject({ ok: false, hunks: [] })
    expect(result.hunkSupport.reason).toContain('截断')
  })

  it('does not run Git for an invalid file path', async () => {
    const commands = stubCommands()
    const repo = new RepositoryService(commands, () => 'D:/repo')
    const result = await repo.diff({ path: 'bad\u0000path', area: 'unstaged' })
    expect(result.ok).toBe(false)
    expect(commands.requests).toHaveLength(0)
  })
})

describe('Commit detail structured reads', () => {
  const HASH = 'a'.repeat(40)
  const DETAIL = 'feat: raw path\n\n\u001eRaw Author\u001fraw@example.test\u001f2026-01-01T00:00:00+08:00\n 2 files changed, 2 insertions(+)'

  function commitDetailCommands({ raw, redacted, outputTruncated = false }) {
    const requests = []
    const recordFor = (request, stdout, extra = {}) => ({
      ...request,
      argv: ['git', ...request.argv],
      displayCommand: `git ${request.argv.join(' ')}`,
      stdout,
      stderr: '',
      exitCode: 0,
      ok: true,
      outputTruncated: false,
      ...extra,
    })
    return {
      requests,
      run: async (request) => {
        requests.push(request)
        return recordFor(request, request.argv[0] === 'rev-parse' ? `${HASH}\n` : DETAIL)
      },
      runCapturingOutput: async (request) => {
        requests.push(request)
        return {
          record: recordFor(request, redacted, { outputTruncated }),
          stdout: raw,
        }
      },
    }
  }

  it('parses --name-status -z from raw stdout, not the redacted ledger copy', async () => {
    const commands = commitDetailCommands({
      raw: 'M\0a&token=sample.txt\0A\0normal file.txt\0',
      redacted: 'M\0a&token=<redacted>\0A\0normal file.txt\0',
    })
    const repo = new RepositoryService(commands, () => 'D:/repo')
    const detail = await repo.commitDetail(HASH)

    expect(detail.changedFiles).toEqual([
      { status: 'M', path: 'a&token=sample.txt', oldPath: null },
      { status: 'A', path: 'normal file.txt', oldPath: null },
    ])
    // The ledger copy is still redacted and keeps the NUL boundary.
    expect(detail.files.stdout).toBe('M\0a&token=<redacted>\0A\0normal file.txt\0')
    expect(detail.files.stdout).not.toContain('a&token=sample.txt\0A')
    expect(commands.requests.find((request) => request.argv[0] === 'show' && request.argv.includes('--name-status')).argv).toContain('--no-show-signature')
  })

  it('withholds changed paths when the structured read is truncated', async () => {
    const commands = commitDetailCommands({
      raw: 'M\0a.txt\0M\0b',
      redacted: 'M\0a.txt\0M\0b',
      outputTruncated: true,
    })
    const repo = new RepositoryService(commands, () => 'D:/repo')
    const detail = await repo.commitDetail(HASH)

    expect(detail).toMatchObject({ ok: true, changedFiles: [], changedFilesTruncated: true })
  })
})

describe('Remote URL safety', () => {
  it('removes credentials, query parameters, and fragments before a remote URL reaches the ledger', () => {
    const value = redactRemoteUrl('https://token:secret@example.test/team/repo.git?access_token=abc#private\n')
    expect(value).toBe('https://example.test/team/repo.git\n')
    expect(redactRemoteUrl('git@example.test:team/repo.git?token=secret')).toBe('git@example.test:team/repo.git')
  })
})
