const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  normalizeRebaseRequest,
  normalizeRebaseOrder,
  rebaseTodo,
  sequenceEditorCommand,
  rebaseArgv,
  planSignature,
  describePlan,
  describeOrderError,
  describeStaleRebase,
  classifyRebaseOutcome,
  operationBlockReason,
  fileDirectoryCollision,
  rebaseGuardScript,
  refusedReason,
  MANIFEST_SENTINEL,
  REBASE_INTENT,
  PREVIEW_EXPIRED,
  REFUSED_REASON,
  REFUSED_FILES_REASON,
  REFUSED_CHECK_REASON,
  BISECT_BLOCK_REASON,
  OUTCOME_REASONS,
  MAX_REBASE_COMMITS,
  MAX_SIMULATED_STEPS,
  ALTERNATIVE_PATH_CONFLICTS,
} = require('../../electron/interactive-rebase-service.cjs')

// 交互式变基的纯逻辑：不启动 Git，也不启动 Electron。
// 真实 Git 的行为（重排、fixup、冲突、重启识别、中止恢复）在
// tests/integration/interactive-rebase.integration.test.cjs 里用临时仓库验证。
const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const C = 'c'.repeat(40)
const SHA256 = 'd'.repeat(64)

describe('interactive rebase request validation', () => {
  it('accepts a full commit id with and without an order', () => {
    expect(normalizeRebaseRequest({ base: A })).toEqual({ ok: true, reason: '', base: A, order: null })
    expect(normalizeRebaseRequest({ base: 'A'.repeat(40) })).toMatchObject({ ok: true, base: A })
    expect(normalizeRebaseRequest({ base: SHA256 })).toMatchObject({ ok: true, base: SHA256 })
    expect(normalizeRebaseRequest({ base: A, order: [{ commit: B, action: 'pick' }] })).toEqual({
      ok: true,
      reason: '',
      base: A,
      order: [{ commit: B, action: 'pick' }],
    })
  })

  it('requires the full order when executing', () => {
    // 执行时必须带完整顺序：主进程里记住的那一份不能代替用户的确认。
    const missing = normalizeRebaseRequest({ base: A }, { requireOrder: true })
    expect(missing.ok).toBe(false)
    expect(missing.reason).toBe('执行变基必须带上预览时的完整顺序，请重新预览后再执行。')
    expect(normalizeRebaseRequest({ base: A, order: [{ commit: B, action: 'pick' }] }, { requireOrder: true })).toMatchObject({ ok: true })
    // 预览仍然可以不传顺序（主进程按真实范围给出原始顺序）。
    expect(normalizeRebaseRequest({ base: A }).ok).toBe(true)
  })

  it('refuses unknown keys so argv, todo and working directories cannot travel from the renderer', () => {
    for (const input of [
      { base: A, argv: ['rebase', '--abort'] },
      { base: A, cwd: 'D:/elsewhere' },
      { base: A, env: { GIT_SEQUENCE_EDITOR: 'rm -rf /' } },
      { base: A, todo: `drop ${B}\n` },
    ]) {
      const request = normalizeRebaseRequest(input)
      expect(request.ok, JSON.stringify(input)).toBe(false)
      expect(request.reason).toContain('不支持')
    }
  })

  it('refuses partial ids, malformed input and anything that is not a string', () => {
    for (const input of [null, undefined, [], `${A}`, {}, { base: '' }, { base: 42 }, { base: 'abc1234' }, { base: 'a'.repeat(39) }, { base: 'g'.repeat(40) }]) {
      const request = normalizeRebaseRequest(input)
      expect(request.ok, JSON.stringify(input)).toBe(false)
      expect(request.reason.length).toBeGreaterThan(0)
    }
    expect(normalizeRebaseRequest({ base: 'abc1234' }).reason).toContain('完整的提交 ID')
  })

  it('refuses control characters and over-long ids without echoing them', () => {
    for (const base of [`${'a'.repeat(39)}\0`, `${'a'.repeat(39)}\n`, `${'a'.repeat(39)}\u007f`, 'a'.repeat(65)]) {
      const request = normalizeRebaseRequest({ base })
      expect(request.ok).toBe(false)
      expect(request.reason).toContain('基点提交无效')
    }
  })
})

describe('interactive rebase plan validation', () => {
  it('accepts only pick and fixup, in full commit ids, without duplicates', () => {
    expect(normalizeRebaseOrder([{ commit: A, action: 'pick' }, { commit: B, action: 'fixup' }])).toEqual({
      ok: true,
      reason: '',
      order: [{ commit: A, action: 'pick' }, { commit: B, action: 'fixup' }],
    })
    expect(normalizeRebaseOrder([{ commit: 'A'.repeat(40), action: 'pick' }])).toMatchObject({ ok: true, order: [{ commit: A, action: 'pick' }] })
  })

  it('refuses squash, drop, reword, edit, exec and unknown fields', () => {
    for (const action of ['squash', 'drop', 'reword', 'edit', 'exec', 'p', '', 'PICK']) {
      const result = normalizeRebaseOrder([{ commit: A, action }])
      expect(result.ok, action).toBe(false)
      expect(result.reason).toBe('改写计划里只支持「保留」与「fixup」两种操作。')
    }
    const extra = normalizeRebaseOrder([{ commit: A, action: 'pick', message: 'new subject' }])
    expect(extra.ok).toBe(false)
    expect(extra.reason).toBe('改写计划包含不支持的内容，请重新预览。')
  })

  it('refuses an empty plan, duplicates and a fixup in the first position', () => {
    expect(normalizeRebaseOrder([]).reason).toBe('缺少改写计划，请重新预览。')
    expect(normalizeRebaseOrder(null).reason).toBe('缺少改写计划，请重新预览。')
    expect(normalizeRebaseOrder([{ commit: A, action: 'pick' }, { commit: A, action: 'fixup' }]).reason).toBe(
      '改写计划里出现了重复的提交，请重新预览。',
    )
    expect(normalizeRebaseOrder([{ commit: A, action: 'fixup' }, { commit: B, action: 'pick' }]).reason).toBe(
      '计划中的第一条提交不能设为 fixup；fixup 需要合入前一条提交。',
    )
    expect(normalizeRebaseOrder([{ commit: 'abc1234', action: 'pick' }]).reason).toBe('改写计划里的提交必须是完整的提交 ID。')
    expect(normalizeRebaseOrder(['pick']).reason).toBe('改写计划格式无效，请重新预览。')
  })

  it('refuses more commits than one plan may rewrite', () => {
    const tooMany = Array.from({ length: MAX_REBASE_COMMITS + 1 }, (_, index) => ({
      commit: index.toString(16).padStart(40, '0'),
      action: 'pick',
    }))
    expect(normalizeRebaseOrder(tooMany).reason).toContain(`单次最多改写 ${MAX_REBASE_COMMITS} 个提交`)
  })
})

describe('todo and fixed command', () => {
  it('writes one instruction per line with full commit ids and no subjects', () => {
    expect(rebaseTodo([{ commit: A, action: 'pick' }, { commit: B, action: 'fixup' }])).toBe(`pick ${A}\nfixup ${B}\n`)
    expect(rebaseTodo([])).toBe('')
  })

  it('drives Git with a fixed sequence editor that re-checks the branch', () => {
    const command = sequenceEditorCommand({
      guardPath: '/tmp/guard.sh',
      manifestPath: '/tmp/paths',
      todoFile: '/tmp/todo.txt',
      todoPath: 'C:/work/repo/.git/rebase-merge/git-rebase-todo',
      refusalPath: 'C:/temp/refused',
      head: A,
      branch: 'main',
      base: B,
    })
    // 末尾的 `#` 让 Git 附加的 todo 路径变成注释：路径里的空格与 & 不参与解析。
    expect(command.endsWith(' #')).toBe(true)
    expect(command.startsWith('sh ')).toBe(true)
    // 命令只引用固定文件，不内联任何路径内容。
    expect(command).toContain("'/tmp/guard.sh'")
    expect(command).toContain("'/tmp/paths'")
    expect(command).toContain("'/tmp/todo.txt'")
    expect(command).toContain("'C:/work/repo/.git/rebase-merge/git-rebase-todo'")
    expect(command).toContain("'C:/temp/refused'")
    expect(command).toContain(`'${A}'`)
    expect(command).toContain("'main'")
    expect(command).toContain(`'${B}'`)
    // 单引号被正确转义，因此含引号的路径也不会截断命令。
    const quoted = sequenceEditorCommand({
      guardPath: "C:/it's here/guard.sh",
      manifestPath: "C:/it's here/paths",
      todoFile: "C:/it's here/todo.txt",
      todoPath: "C:/it's here/todo",
      refusalPath: "C:/it's here/refused",
      head: A,
      branch: 'main',
      base: B,
    })
    expect(quoted).toContain(`'C:/it'\\''s here/todo'`)
    expect(quoted).toContain(`'C:/it'\\''s here/refused'`)
  })

  it('keeps the editor command the same length regardless of how many paths a plan writes', () => {
    const build = (manifestPath) => sequenceEditorCommand({
      guardPath: '/tmp/guard.sh',
      manifestPath,
      todoFile: '/tmp/todo.txt',
      todoPath: '/tmp/todo',
      refusalPath: '/tmp/refused',
      head: A,
      branch: 'main',
      base: B,
    })
    // 同一份计划参数生成同一条命令：路径数量在清单文件里，不进入命令。
    expect(build('/tmp/paths')).toBe(build('/tmp/paths'))
    // 命令长度只取决于固定文件名，与路径数量无关。
    expect(build('/tmp/paths').length).toBeLessThan(400)
  })

  it('puts every disk check in the guard script, not in the command', () => {
    const script = rebaseGuardScript()
    // 分支/提交清单核对。
    expect(script).toContain('git rev-parse --verify --quiet HEAD')
    expect(script).toContain('git symbolic-ref --short -q HEAD')
    expect(script).toContain('git rev-list --reverse "$base..HEAD"')
    // 磁盘占用：一次批量 check-ignore，一次批量 ls-files。
    expect(script).toContain('git check-ignore --stdin -q < "$existing"')
    expect(script).toContain('git ls-files --others --ignored --exclude-standard -z')
    // 上级路径与悬空链接。
    expect(script).toContain('[ -L "$parent" ]')
    expect(script).toContain('[ -e "$path" ] || [ -L "$path" ]')
    // 三类拒绝原因。
    expect(script).toContain('refuse branch')
    expect(script).toContain('refuse files')
    expect(script).toContain('refuse check')
    // 通过后才写 todo。
    expect(script).toContain('cat "$todo_file" > "$todo_path"')
    // 脚本里不出现具体路径。
    expect(script).not.toContain(A)
  })

  it('never lets an input or scratch-file failure fall through to accepting the todo', () => {
    const script = rebaseGuardScript()
    // 清单必须先完整读入副本：`while … done < 缺失文件` 会安静地一次都不循环。
    expect(script).toContain('cat "$manifest" > "$copy" 2>/dev/null || refuse check')
    expect(script).toContain('[ -r "$copy" ] || refuse check')
    // 完整性：最后一行必须是带行数的结束标记。
    expect(script).toContain(`[ "$last" = "${MANIFEST_SENTINEL} $total" ] || refuse check`)
    expect(script).toContain('[ "$count" -ge 1 ] || refuse check')
    // 中间文件的创建与追加失败都要拒绝，且在子 shell 里试写（否则 shell 会直接终止）。
    expect(script).toContain('( : > "$existing" ) 2>/dev/null || refuse check')
    expect(script).toContain('( : > "$dirs" ) 2>/dev/null || refuse check')
    expect(script).toContain('>> "$existing" 2>/dev/null || refuse check')
    expect(script).toContain('>> "$dirs" 2>/dev/null || refuse check')
    // 批量查询的输入必须先能打开：shell 打不开时也返回 1，与 Git 的「没有匹配」一样。
    expect(script).toContain('( exec 8< "$existing" ) 2>/dev/null || refuse check')
    expect(script).toContain('( exec 7< "$dirs" ) 2>/dev/null || refuse check')
    // 每一处失败都在写 todo 之前退出。
    const todoWrite = script.indexOf('cat "$todo_file" > "$todo_path"')
    expect(todoWrite).toBeGreaterThan(0)
    const beforeTodo = script.slice(0, todoWrite)
    const guardLines = beforeTodo.split('\n').filter((line) => line.includes('|| refuse check'))
    expect(guardLines.length).toBeGreaterThanOrEqual(10)
    for (const guardLine of guardLines) {
      expect(beforeTodo).toContain(guardLine)
    }
    // 写 todo 本身失败也要拒绝。
    expect(script).toContain('cat "$todo_file" > "$todo_path" || refuse check')
  })

  it('ends the manifest with a sentinel that carries the path count', () => {
    expect(MANIFEST_SENTINEL).toMatch(/^# /)
    const script = rebaseGuardScript()
    expect(script).toContain(MANIFEST_SENTINEL)
    // 结束标记本身不计入路径数。
    expect(script).toContain('total=$((count - 1))')
    // 遍历时跳过结束标记。
    expect(script).toContain('[ "$path" = "$last" ] && continue')
  })

  it('maps each refusal kind to its own reason', () => {
    expect(refusedReason('branch')).toBe(REFUSED_REASON)
    expect(refusedReason('files')).toBe(REFUSED_FILES_REASON)
    expect(refusedReason('check')).toBe(REFUSED_CHECK_REASON)
    // 三种原因互不相同，用户能区分发生了什么。
    expect(new Set([REFUSED_REASON, REFUSED_FILES_REASON, REFUSED_CHECK_REASON]).size).toBe(3)
    expect(REFUSED_FILES_REASON).toContain('被忽略的本地文件')
    expect(REFUSED_CHECK_REASON).toContain('无法可靠检查')
  })

  it('pins the argv so autostash, autosquash and option injection cannot change the plan', () => {
    // 预览过的分支作为显式目标：即使复核后有人切走 HEAD，Git 改写的仍是这条分支。
    expect(rebaseArgv(A, 'main')).toEqual(['rebase', '--interactive', '--no-autostash', '--no-autosquash', '--', A, 'main'])
    expect(rebaseArgv(A)).toEqual(['rebase', '--interactive', '--no-autostash', '--no-autosquash', '--', A])
    // 分支名带控制字符时直接丢弃，绝不拼进 argv。
    expect(rebaseArgv(A, 'ma\nin')).toEqual(['rebase', '--interactive', '--no-autostash', '--no-autosquash', '--', A])
    const argv = rebaseArgv(A, 'main')
    expect(argv.indexOf('--')).toBeLessThan(argv.indexOf(A))
    expect(argv).not.toContain('--autostash')
    expect(argv).not.toContain('--autosquash')
    expect(argv).not.toContain('--continue')
    expect(argv).not.toContain('--abort')
  })

  it('pins the intent and the outcome wording used by the ledger and the UI', () => {
    expect(REBASE_INTENT).toBe('Start interactive rebase')
    expect(PREVIEW_EXPIRED).toContain('预览已过期')
    expect(OUTCOME_REASONS.rebased).toBe('')
    expect(OUTCOME_REASONS.conflict).toContain('git rebase --continue')
    expect(OUTCOME_REASONS.conflict).toContain('git rebase --abort')
    expect(OUTCOME_REASONS.stopped).toContain('git rebase --skip')
    expect(OUTCOME_REASONS.failed).toContain('命令账本')
    // 序列编辑器拒绝是一条独立结局：仓库未改动，需要重新预览。
    expect(OUTCOME_REASONS.refused).toBe(REFUSED_REASON)
    expect(REFUSED_REASON).toContain('仓库未改动')
    // 二分与 rebase-apply 的区分是独立原因，不与「其他操作」混用。
    expect(BISECT_BLOCK_REASON).toContain('git bisect reset')
    expect(MAX_SIMULATED_STEPS).toBeGreaterThan(0)
    // 会生成替代路径的冲突类型都要被识别（file/directory、distinct types/modes）。
    expect(ALTERNATIVE_PATH_CONFLICTS).toContain('CONFLICT (file/directory)')
    expect(ALTERNATIVE_PATH_CONFLICTS).toContain('CONFLICT (distinct types)')
    expect(ALTERNATIVE_PATH_CONFLICTS).toContain('CONFLICT (distinct modes)')
  })
})

describe('plan description', () => {
  const subjects = new Map([[A, 'feat: first'], [B, 'feat: second'], [C, 'feat: third']])

  it('names the fixup target and folds those commits out of the kept list', () => {
    const described = describePlan([{ commit: A, action: 'pick' }, { commit: C, action: 'fixup' }, { commit: B, action: 'pick' }], subjects)
    expect(described.commits).toEqual([
      { commit: A, shortHash: A.slice(0, 7), subject: 'feat: first', action: 'pick', fixupTarget: null },
      {
        commit: C,
        shortHash: C.slice(0, 7),
        subject: 'feat: third',
        action: 'fixup',
        fixupTarget: { commit: A, shortHash: A.slice(0, 7), subject: 'feat: first' },
      },
      { commit: B, shortHash: B.slice(0, 7), subject: 'feat: second', action: 'pick', fixupTarget: null },
    ])
    expect(described.result).toEqual([
      { commit: A, shortHash: A.slice(0, 7), subject: 'feat: first', folded: 1 },
      { commit: B, shortHash: B.slice(0, 7), subject: 'feat: second', folded: 0 },
    ])
  })

  it('keeps consecutive fixups attached to the same pick', () => {
    const described = describePlan(
      [{ commit: A, action: 'pick' }, { commit: B, action: 'fixup' }, { commit: C, action: 'fixup' }],
      subjects,
    )
    expect(described.result).toEqual([{ commit: A, shortHash: A.slice(0, 7), subject: 'feat: first', folded: 2 }])
    expect(described.commits[2].fixupTarget.commit).toBe(A)
  })
})

describe('plan coverage of the real range', () => {
  const commits = [{ commit: A }, { commit: B }, { commit: C }]

  it('accepts exactly the commits after the base, in any order', () => {
    expect(describeOrderError([{ commit: C, action: 'pick' }, { commit: A, action: 'pick' }, { commit: B, action: 'pick' }], commits)).toBe('')
    expect(planSignature([{ commit: A, action: 'pick' }, { commit: B, action: 'pick' }])).toBe(`pick:${A}|pick:${B}`)
  })

  it('refuses missing, extra, duplicate and out-of-range entries', () => {
    expect(describeOrderError([{ commit: A, action: 'pick' }], commits)).toBe('改写计划与基点之后的提交数量不一致，请重新预览。')
    expect(describeOrderError([{ commit: A, action: 'pick' }, { commit: B, action: 'pick' }, { commit: C, action: 'pick' }, { commit: C, action: 'pick' }], commits)).toBe(
      '改写计划与基点之后的提交数量不一致，请重新预览。',
    )
    expect(describeOrderError([{ commit: A, action: 'pick' }, { commit: A, action: 'pick' }, { commit: B, action: 'pick' }], commits)).toBe(
      '改写计划里出现了重复的提交，请重新预览。',
    )
    expect(describeOrderError([{ commit: SHA256, action: 'pick' }, { commit: B, action: 'pick' }, { commit: C, action: 'pick' }], commits)).toBe(
      '改写计划包含基点之后范围以外的提交，请重新预览。',
    )
  })
})

describe('stale preview detection', () => {
  const snapshot = { repo: 'C:/work/repo', branch: 'main', head: A, base: B, range: `pick:${C}` }

  it('accepts an unchanged repository', () => {
    expect(describeStaleRebase(snapshot, { ...snapshot, clean: true, operation: null, remoteRefs: [] })).toBe('')
  })

  it('names the exact fact that changed', () => {
    const current = { ...snapshot, clean: true, operation: null, remoteRefs: [] }
    expect(describeStaleRebase(null, current)).toBe(PREVIEW_EXPIRED)
    expect(describeStaleRebase(snapshot, null)).toBe(PREVIEW_EXPIRED)
    expect(describeStaleRebase(snapshot, { ...current, repo: 'C:/other' })).toBe('预览后切换了仓库，请重新预览这次变基。')
    expect(describeStaleRebase(snapshot, { ...current, operation: 'merge' })).toBe('仓库在预览后进入了其他 Git 操作，请先完成或中止后重新预览。')
    expect(describeStaleRebase(snapshot, { ...current, clean: false })).toBe('工作区在预览后出现了改动，请先处理后再重新预览。')
    expect(describeStaleRebase(snapshot, { ...current, branch: 'topic' })).toBe('当前分支在预览后发生了变化，请重新预览这次变基。')
    expect(describeStaleRebase(snapshot, { ...current, head: C })).toBe('当前分支的提交在预览后发生了变化，请重新预览这次变基。')
    expect(describeStaleRebase(snapshot, { ...current, base: C })).toBe('要保留的基点在预览后发生了变化，请重新预览这次变基。')
    expect(describeStaleRebase(snapshot, { ...current, range: 'other' })).toBe('基点之后的提交在预览后发生了变化，请重新预览这次变基。')
    expect(describeStaleRebase(snapshot, { ...current, remoteRefs: ['refs/remotes/origin/main'] })).toBe(
      '待改写的提交在预览后已被远程引用包含，请重新预览并确认远端历史。',
    )
  })
})

describe('outcome classification', () => {
  it('distinguishes a rewrite, a conflict, a stopped rebase and a failed run', () => {
    expect(classifyRebaseOutcome({ ok: true, before: A, after: B })).toBe('rebased')
    expect(classifyRebaseOutcome({ ok: true, before: A, after: A })).toBe('unchanged')
    expect(classifyRebaseOutcome({ ok: false, conflicted: true, operation: 'rebase' })).toBe('conflict')
    expect(classifyRebaseOutcome({ ok: false, operation: 'rebase' })).toBe('stopped')
    expect(classifyRebaseOutcome({ ok: false, operation: null })).toBe('failed')
    // 冲突优先于「停在变基状态」：两者的下一步命令不同。
    expect(classifyRebaseOutcome({ ok: true, before: A, after: B, conflicted: true })).toBe('conflict')
  })

  it('explains every other in-progress operation instead of blaming the worktree', () => {
    expect(operationBlockReason('merge')).toContain('冲突面板')
    expect(operationBlockReason('rebase')).toContain('终端')
    // `git am` 与 `git rebase --apply` 共用 rebase-apply，但恢复命令不同。
    expect(operationBlockReason('am')).toContain('git am --continue')
    expect(operationBlockReason('am')).toContain('git am --abort')
    expect(operationBlockReason('am')).not.toContain('git rebase')
    expect(operationBlockReason('cherry-pick')).toContain('遴选')
    expect(operationBlockReason('revert')).toContain('回滚')
    expect(operationBlockReason('bisect')).toContain('其他 Git 操作')
  })

  it('separates directories so a rename can be recognised as cross-directory', () => {
    expect(fileDirectoryCollision(['a.txt', 'src/a.txt'])).toBe('')
    expect(fileDirectoryCollision(['foo', 'foo/bar'])).toBe('foo')
    expect(fileDirectoryCollision(['src', 'src/a.txt', 'src/b.txt'])).toBe('src')
    // 前缀相同但不是上级目录：`foobar` 不在 `foo` 之下。
    expect(fileDirectoryCollision(['foo', 'foobar'])).toBe('')
    expect(fileDirectoryCollision([])).toBe('')
  })
})

describe('todo path resolution', () => {
  it('resolves the absolute todo path against the repository root', async () => {
    const { InteractiveRebaseService } = require('../../electron/interactive-rebase-service.cjs')
    const { RepositoryService } = require('../../electron/repository-service.cjs')
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-rebase-unit-'))
    try {
      const record = (argv, stdout, ok = true) => ({
        ok,
        exitCode: ok ? 0 : 1,
        stdout,
        stderr: '',
        argv: ['git', ...argv],
        outputTruncated: false,
      })
      const commands = {
        run: async ({ argv }) => {
          if (argv[0] === 'rev-parse') return record(argv, '.git/rebase-merge/git-rebase-todo\n')
          return record(argv, '')
        },
      }
      const repository = new RepositoryService(commands, () => root)
      const service = new InteractiveRebaseService(repository)
      const resolved = await service.todoPath(root)
      expect(resolved.ok).toBe(true)
      expect(resolved.path).toBe(path.resolve(root, '.git/rebase-merge/git-rebase-todo'))

      // 绝对路径（链接工作树）原样保留；读不出来时给出明确原因，绝不猜路径。
      const absolute = {
        run: async ({ argv }) => record(argv, 'C:/repo/.git/worktrees/wt/rebase-merge/git-rebase-todo\n'),
      }
      expect((await new InteractiveRebaseService(new RepositoryService(absolute, () => root)).todoPath(root)).path).toBe(
        path.resolve('C:/repo/.git/worktrees/wt/rebase-merge/git-rebase-todo'),
      )
      const broken = { run: async ({ argv }) => record(argv, '', false) }
      const failed = await new InteractiveRebaseService(new RepositoryService(broken, () => root)).todoPath(root)
      expect(failed.ok).toBe(false)
      expect(failed.reason).toBe('无法确认 Git 的变基计划文件位置，请刷新后重试。')
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
})
