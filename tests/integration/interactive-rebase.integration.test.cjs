const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')
const { MergeService } = require('../../electron/merge-service.cjs')
const {
  InteractiveRebaseService,
  REBASE_INTENT,
  PREVIEW_EXPIRED,
  REFUSED_REASON,
  REFUSED_FILES_REASON,
  REFUSED_CHECK_REASON,
  BISECT_BLOCK_REASON,
  MAX_REBASE_COMMITS,
  sequenceEditorCommand,
  rebaseGuardScript,
} = require('../../electron/interactive-rebase-service.cjs')

// 交互式变基首版的真实 Git 验收：重排、fixup、取消预览、计划过期、冲突、重启后
// 仍能识别、中止后原 HEAD 恢复，以及成功后的提交顺序、说明与文件内容。
// 每条断言都对着临时仓库里实际发生的 Git 状态，不用假数据。
const workspaces = []
afterEach(() => {
  for (const workspace of workspaces) {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  workspaces.length = 0
})

function tempWorkspace() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-rebase-'))
  workspaces.push(workspace)
  return workspace
}

const commandsFor = () => new GitCommandService()
const runGit = (cwd, argv) => commandsFor().run({ argv, intent: 'Fixture', source: 'background', cwd })
async function git(cwd, argv) {
  const record = await runGit(cwd, argv)
  expect(record.ok, `${argv.join(' ')}: ${record.stderr}`).toBe(true)
  return record.stdout
}
const trim = (value) => String(value || '').trim()
const read = (root, relative) => fs.readFileSync(path.join(root, relative), 'utf8')
const exists = (root, relative) => fs.existsSync(path.join(root, relative))
const status = async (cwd) => trim(await git(cwd, ['status', '--porcelain=v1']))
const rev = async (cwd, ref = 'HEAD') => trim(await git(cwd, ['rev-parse', ref]))
const write = (root, relative, content) => {
  const target = path.join(root, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, 'utf8')
}
// 提交顺序、说明与文件内容都从真实仓库读取，避免测试自己编造预期。
// `--no-show-signature` 与产品读取一致：`log.showSignature=true` 会插入 “No signature” 行。
const subjects = async (cwd, range) => (await git(cwd, ['log', '--no-show-signature', '--reverse', '--format=%s', range])).split('\n').filter(Boolean)
const hashes = async (cwd, range) => (await git(cwd, ['log', '--no-show-signature', '--reverse', '--format=%H', range])).split('\n').filter(Boolean)

async function initRepo(root, name = 'work') {
  const work = path.join(root, name)
  fs.mkdirSync(work, { recursive: true })
  await git(work, ['init', '-q', '-b', 'main'])
  await git(work, ['config', 'user.name', 'Rebase Fixture'])
  await git(work, ['config', 'user.email', 'rebase@test.local'])
  await git(work, ['config', 'core.autocrlf', 'false'])
  // 首版绝不启动编辑器：任何一次变基都不允许弹交互式编辑器。
  await git(work, ['config', 'core.editor', 'gitglass-editor-must-not-run'])
  await git(work, ['config', 'commit.gpgsign', 'false'])
  return work
}

// 产品服务与真实 Git 共用一份 commands 账本：账本里的用户操作就是这里要核对的证据。
function serviceFor(work) {
  const commands = new GitCommandService()
  const current = { root: work }
  const repository = new RepositoryService(commands, () => current.root)
  const merge = new MergeService(repository)
  const rebase = new InteractiveRebaseService(repository, merge)
  return { work, commands, current, repository, merge, rebase }
}

const userRecords = (commands) => commands.history().filter((record) => record.source === 'user')
const executedRebases = (commands) =>
  commands.history().filter((record) => record.argv[1] === 'rebase' && record.source === 'user' && !record.rejected)

// base + 三个各自独立改动的提交：重排不会互相冲突。
async function setupLinear() {
  const work = await initRepo(tempWorkspace())
  write(work, 'a.txt', 'base\n')
  await git(work, ['add', '-A'])
  await git(work, ['commit', '-q', '-m', 'chore: base'])
  const base = await rev(work)
  write(work, 'a.txt', 'one\n')
  await git(work, ['commit', '-q', '-am', 'feat: one'])
  const first = await rev(work)
  write(work, 'b.txt', 'two\n')
  await git(work, ['add', '-A'])
  await git(work, ['commit', '-q', '-m', 'feat: two'])
  const second = await rev(work)
  write(work, 'c.txt', 'three\n')
  await git(work, ['add', '-A'])
  await git(work, ['commit', '-q', '-m', 'feat: three'])
  const third = await rev(work)
  return { work, base, first, second, third, head: third, ...serviceFor(work) }
}

describe('v0.6.13 interactive rebase plans (real Git)', () => {
  it('previews the linear range after the base without running any Git write', async () => {
    const { work, base, first, second, third, rebase, commands } = await setupLinear()
    const before = await rev(work)
    const prepared = await rebase.prepareRebase({ base })
    expect(prepared.ok, prepared.reason).toBe(true)
    expect(prepared.blocked).toBe(false)
    expect(prepared.plan).toMatchObject({ intent: REBASE_INTENT, argv: ['rebase', '--interactive', '--no-autostash', '--no-autosquash', '--', base, 'main'], cwd: work })
    expect(prepared.plan.displayCommand).toBe(`git rebase --interactive --no-autostash --no-autosquash -- ${base} main`)
    const preview = prepared.preview
    expect(preview).toEqual({
      base,
      baseShort: base.slice(0, 7),
      baseSubject: 'chore: base',
      branch: 'main',
      head: before,
      headShort: before.slice(0, 7),
      commits: [
        { commit: first, shortHash: first.slice(0, 7), subject: 'feat: one', action: 'pick', fixupTarget: null },
        { commit: second, shortHash: second.slice(0, 7), subject: 'feat: two', action: 'pick', fixupTarget: null },
        { commit: third, shortHash: third.slice(0, 7), subject: 'feat: three', action: 'pick', fixupTarget: null },
      ],
      result: [
        { commit: first, shortHash: first.slice(0, 7), subject: 'feat: one', folded: 0 },
        { commit: second, shortHash: second.slice(0, 7), subject: 'feat: two', folded: 0 },
        { commit: third, shortHash: third.slice(0, 7), subject: 'feat: three', folded: 0 },
      ],
      rewritten: 3,
      resulting: 3,
      todo: `pick ${first}\npick ${second}\npick ${third}\n`,
      noop: true,
    })
    // 预览只读：HEAD 与工作区完全没动，账本里也没有用户操作。
    expect(await rev(work)).toBe(before)
    expect(await status(work)).toBe('')
    expect(userRecords(commands)).toHaveLength(0)
  })

  it('rewrites the commits in the requested order and keeps every file change', async () => {
    const { work, base, first, second, third, head, rebase, commands } = await setupLinear()
    const prepared = await rebase.prepareRebase({
      base,
      order: [
        { commit: third, action: 'pick' },
        { commit: first, action: 'pick' },
        { commit: second, action: 'pick' },
      ],
    })
    expect(prepared.ok, prepared.reason).toBe(true)
    expect(prepared.preview.noop).toBe(false)
    expect(prepared.preview.todo).toBe(`pick ${third}\npick ${first}\npick ${second}\n`)
    const executed = await rebase.executeRebase(
      {
        base,
        order: [
          { commit: third, action: 'pick' },
          { commit: first, action: 'pick' },
          { commit: second, action: 'pick' },
        ],
      },
      prepared.plan.operationId,
    )
    expect(executed.ok, executed.reason).toBe(true)
    expect(executed.outcome).toBe('rebased')
    expect(executed.reason).toBe('')
    expect(executed.conflicts.unmergedCount).toBe(0)
    expect(executed.verification).toMatchObject({ ok: true })
    // 真实 Git：顺序、说明、文件内容。
    expect(await subjects(work, `${base}..HEAD`)).toEqual(['feat: three', 'feat: one', 'feat: two'])
    expect(read(work, 'a.txt')).toBe('one\n')
    expect(read(work, 'b.txt')).toBe('two\n')
    expect(read(work, 'c.txt')).toBe('three\n')
    const rewritten = await hashes(work, `${base}..HEAD`)
    expect(rewritten).toHaveLength(3)
    expect(rewritten).not.toContain(third)
    // 原 HEAD 仍然在对象库里，可从 reflog 找回。
    expect(await git(work, ['cat-file', '-e', `${head}^{commit}`])).toBe('')
    expect(trim(await git(work, ['reflog', '--format=%H']))).toContain(head)
    expect(await status(work)).toBe('')
    const executions = executedRebases(commands)
    expect(executions).toHaveLength(1)
    expect(executions[0].argv).toEqual(['git', 'rebase', '--interactive', '--no-autostash', '--no-autosquash', '--', base, 'main'])
    expect(executions[0].exitCode).toBe(0)
  })

  it('folds a fixup commit into the previous commit and keeps that earlier message', async () => {
    const { work, base, first, second, third, rebase } = await setupLinear()
    const order = [
      { commit: first, action: 'pick' },
      { commit: third, action: 'fixup' },
      { commit: second, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    expect(prepared.preview.commits[1]).toMatchObject({
      commit: third,
      action: 'fixup',
      fixupTarget: { commit: first, shortHash: first.slice(0, 7), subject: 'feat: one' },
    })
    expect(prepared.preview.result).toEqual([
      { commit: first, shortHash: first.slice(0, 7), subject: 'feat: one', folded: 1 },
      { commit: second, shortHash: second.slice(0, 7), subject: 'feat: two', folded: 0 },
    ])
    expect(prepared.preview.resulting).toBe(2)
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.ok, executed.reason).toBe(true)
    expect(executed.outcome).toBe('rebased')
    // fixup 的说明被丢弃，保留前一条提交的说明；两个提交的改动都在。
    expect(await subjects(work, `${base}..HEAD`)).toEqual(['feat: one', 'feat: two'])
    expect(read(work, 'a.txt')).toBe('one\n')
    expect(read(work, 'b.txt')).toBe('two\n')
    expect(read(work, 'c.txt')).toBe('three\n')
    const chain = await hashes(work, `${base}..HEAD`)
    expect(chain).toHaveLength(2)
    expect(chain[0]).not.toBe(first)
  })

  it('treats a preview as one-shot: the same operationId cannot run twice', async () => {
    const { work, base, first, second, third, rebase, commands } = await setupLinear()
    const order = [
      { commit: third, action: 'pick' },
      { commit: first, action: 'pick' },
      { commit: second, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    const operationId = prepared.plan.operationId
    const firstRun = await rebase.executeRebase({ base, order }, operationId)
    expect(firstRun.ok, firstRun.reason).toBe(true)
    const headAfter = await rev(work)
    // 取消 / 重复确认：同一份计划已经取出，第二次绝不再跑一遍。
    const secondRun = await rebase.executeRebase({ base, order }, operationId)
    expect(secondRun.ok).toBe(false)
    expect(secondRun.blocked).toBe(true)
    expect(secondRun.reason).toBe(PREVIEW_EXPIRED)
    expect(await rev(work)).toBe(headAfter)
    expect(executedRebases(commands)).toHaveLength(1)
  })

  it('rejects an order that differs from the previewed plan without running Git', async () => {
    const { work, base, first, second, third, rebase, commands } = await setupLinear()
    const before = await rev(work)
    const prepared = await rebase.prepareRebase({
      base,
      order: [
        { commit: third, action: 'pick' },
        { commit: first, action: 'pick' },
        { commit: second, action: 'pick' },
      ],
    })
    const executed = await rebase.executeRebase(
      {
        base,
        order: [
          { commit: first, action: 'pick' },
          { commit: second, action: 'pick' },
          { commit: third, action: 'pick' },
        ],
      },
      prepared.plan.operationId,
    )
    expect(executed.ok).toBe(false)
    expect(executed.blocked).toBe(true)
    expect(executed.reason).toBe('这次变基的顺序与预览时不一致，请重新预览。')
    expect(await rev(work)).toBe(before)
    expect(executedRebases(commands)).toHaveLength(0)
    const rejection = userRecords(commands).find((record) => record.rejected)
    expect(rejection?.displayCommand).toBe('本地校验拒绝，未执行 Git 命令')
  })

  it('refuses to execute a plan that changes nothing', async () => {
    const { work, base, first, second, third, rebase, commands } = await setupLinear()
    const before = await rev(work)
    const prepared = await rebase.prepareRebase({ base })
    expect(prepared.preview.noop).toBe(true)
    const executed = await rebase.executeRebase(
      {
        base,
        order: [
          { commit: first, action: 'pick' },
          { commit: second, action: 'pick' },
          { commit: third, action: 'pick' },
        ],
      },
      prepared.plan.operationId,
    )
    expect(executed.ok).toBe(false)
    expect(executed.blocked).toBe(true)
    expect(executed.reason).toBe('计划没有任何变化：请先调整顺序或把一条提交设为 fixup。')
    expect(await rev(work)).toBe(before)
    expect(executedRebases(commands)).toHaveLength(0)
  })

  it('requires a fresh preview once HEAD moved', async () => {
    const { work, base, first, second, third, rebase, commands } = await setupLinear()
    const order = [
      { commit: third, action: 'pick' },
      { commit: first, action: 'pick' },
      { commit: second, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    // 预览之后外部又提交了一次：计划必须失效。
    write(work, 'd.txt', 'later\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: later'])
    const moved = await rev(work)
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.ok).toBe(false)
    expect(executed.blocked).toBe(true)
    expect(executed.reason).toBe('当前分支的提交在预览后发生了变化，请重新预览这次变基。')
    expect(await rev(work)).toBe(moved)
    expect(await status(work)).toBe('')
    expect(executedRebases(commands)).toHaveLength(0)
  })

  it('requires a fresh preview once the worktree is dirty', async () => {
    const { work, base, first, second, third, rebase } = await setupLinear()
    const order = [
      { commit: third, action: 'pick' },
      { commit: first, action: 'pick' },
      { commit: second, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    write(work, 'a.txt', 'edited after preview\n')
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.ok).toBe(false)
    expect(executed.reason).toBe('工作区在预览后出现了改动，请先处理后再重新预览。')
    expect(read(work, 'a.txt')).toBe('edited after preview\n')
  })

  it('keeps Git\'s native rebase state on conflict and recognises it after a restart', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, 'a.txt', 'line1\nline2\nline3\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    write(work, 'a.txt', 'first\nline2\nline3\n')
    await git(work, ['commit', '-q', '-am', 'feat: first'])
    const first = await rev(work)
    write(work, 'a.txt', 'second\nline2\nline3\n')
    await git(work, ['commit', '-q', '-am', 'feat: second'])
    const second = await rev(work)
    const original = second
    const services = serviceFor(work)
    const order = [
      { commit: second, action: 'pick' },
      { commit: first, action: 'pick' },
    ]
    const prepared = await services.rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    const executed = await services.rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.ok).toBe(false)
    expect(executed.outcome).toBe('conflict')
    expect(executed.reason).toContain('git rebase --continue')
    // 真实 Git 状态：未合并索引、rebase-merge 标记、REBASE_HEAD 都在。
    expect(executed.conflicts.unmergedCount).toBe(1)
    expect(executed.conflicts.files[0]).toMatchObject({ path: 'a.txt', code: 'UU' })
    expect(executed.conflicts.operation).toBe('rebase')
    expect(executed.state.operation).toBe('rebase')
    expect(exists(work, '.git/rebase-merge')).toBe(true)
    expect(exists(work, '.git/REBASE_HEAD')).toBe(true)
    expect(trim(read(work, '.git/rebase-merge/head-name'))).toBe('refs/heads/main')
    expect(trim(read(work, '.git/rebase-merge/onto'))).toBe(base)
    // 重启后仍然识别：全新一套服务读取同一个仓库。
    const restarted = serviceFor(work)
    const state = await restarted.repository.state()
    expect(state.operation).toBe('rebase')
    const conflicts = await restarted.merge.conflicts()
    expect(conflicts.operation).toBe('rebase')
    expect(conflicts.unmergedCount).toBe(1)
    expect(conflicts.availability).toEqual({ continue: false, abort: false, mergetool: true })
    const blocked = await restarted.rebase.prepareRebase({ base })
    expect(blocked.ok).toBe(false)
    expect(blocked.blocked).toBe(true)
    expect(blocked.reason).toBe('仓库正在进行变基操作。请先在终端完成或中止后再开始新的变基。')
    // 中止（界面给出的准确命令）把原 HEAD 与文件内容恢复回来。
    await git(work, ['rebase', '--abort'])
    expect(await rev(work)).toBe(original)
    expect(await status(work)).toBe('')
    expect(read(work, 'a.txt')).toBe('second\nline2\nline3\n')
    expect(exists(work, '.git/rebase-merge')).toBe(false)
    const afterAbort = serviceFor(work)
    expect((await afterAbort.repository.state()).operation).toBe(null)
    expect((await afterAbort.merge.conflicts()).unmergedCount).toBe(0)
  })

  it('blocks a dirty worktree, an unmerged index, a detached HEAD and other Git operations', async () => {
    const { work, base, rebase } = await setupLinear()
    write(work, 'a.txt', 'dirty\n')
    const dirty = await rebase.prepareRebase({ base })
    expect(dirty.ok).toBe(false)
    expect(dirty.reason).toBe('工作区存在未提交的变更。GitGlass 不会自动 stash、清理或覆盖它们；请先提交或移除这些改动后再变基。')
    await git(work, ['checkout', '--', 'a.txt'])
    expect((await rebase.prepareRebase({ base })).ok).toBe(true)

    // 分离 HEAD。
    const head = await rev(work)
    await git(work, ['checkout', '-q', '--detach', head])
    const detached = await rebase.prepareRebase({ base })
    expect(detached.ok).toBe(false)
    expect(detached.reason).toBe('当前处于分离 HEAD 状态，请先切回本地分支再变基。')
    await git(work, ['checkout', '-q', 'main'])

    // 合并进行中（真实 MERGE_HEAD）：冲突后停在合并状态。
    await git(work, ['checkout', '-q', '-b', 'topic'])
    write(work, 'a.txt', 'topic-side\n')
    await git(work, ['commit', '-q', '-am', 'feat: topic'])
    await git(work, ['checkout', '-q', 'main'])
    write(work, 'a.txt', 'main-side\n')
    await git(work, ['commit', '-q', '-am', 'feat: main-side'])
    const merging = await runGit(work, ['merge', '--no-edit', 'topic'])
    expect(merging.ok).toBe(false)
    expect(exists(work, '.git/MERGE_HEAD')).toBe(true)
    const blockedMerge = await rebase.prepareRebase({ base })
    expect(blockedMerge.ok).toBe(false)
    expect(blockedMerge.reason).toBe('仓库正在进行合并。请先在冲突面板完成或中止合并后再变基。')
    await git(work, ['merge', '--abort'])
    expect(await status(work)).toBe('')
  })

  it('blocks a range that contains a merge commit', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, 'a.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    await git(work, ['checkout', '-q', '-b', 'topic'])
    write(work, 'b.txt', 'topic\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: topic'])
    await git(work, ['checkout', '-q', 'main'])
    write(work, 'c.txt', 'main\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: main'])
    await git(work, ['merge', '-q', '--no-edit', 'topic'])
    const { rebase } = serviceFor(work)
    const prepared = await rebase.prepareRebase({ base })
    expect(prepared.ok).toBe(false)
    expect(prepared.reason).toBe('待改写的范围包含合并提交；首版只支持连续线性历史，请选择一个位于合并提交之后的基点。')
  })

  it('blocks a base outside the current branch history', async () => {
    const { work, base, rebase } = await setupLinear()
    await git(work, ['checkout', '-q', '-b', 'side', base])
    write(work, 'side.txt', 'side\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: side'])
    const sideCommit = await rev(work)
    await git(work, ['checkout', '-q', 'main'])
    const prepared = await rebase.prepareRebase({ base: sideCommit })
    expect(prepared.ok).toBe(false)
    expect(prepared.reason).toBe('所选基点不在当前分支的历史中；请选择一个当前分支上的提交作为基点。')
    // 基点就是 HEAD：没有可改写的提交。
    const head = await rev(work)
    const atHead = await rebase.prepareRebase({ base: head })
    expect(atHead.ok).toBe(false)
    expect(atHead.reason).toBe('所选提交就是当前 HEAD；它之后没有可改写的提交。')
  })

  it('blocks commits already contained in a remote reference', async () => {
    const { work, base, first, rebase } = await setupLinear()
    await git(work, ['update-ref', 'refs/remotes/origin/main', first])
    const prepared = await rebase.prepareRebase({ base })
    expect(prepared.ok).toBe(false)
    expect(prepared.blocked).toBe(true)
    expect(prepared.reason).toBe('待改写的提交已被远程引用包含：refs/remotes/origin/main。改写会让本地分支与已发布的远程历史分叉；首版不提供这个操作，请先确认远端历史。')
    expect(prepared.remoteRefs).toEqual(['refs/remotes/origin/main'])
    // 预览之后才出现远程引用：执行前复核同样拒绝。
    await git(work, ['update-ref', '-d', 'refs/remotes/origin/main'])
    const head = await rev(work)
    const clean = await rebase.prepareRebase({
      base,
      order: [
        { commit: head, action: 'pick' },
        { commit: first, action: 'pick' },
        { commit: (await rev(work, 'main~1')), action: 'pick' },
      ],
    })
    expect(clean.ok, clean.reason).toBe(true)
  })

  it('blocks a rebase that would overwrite an ignored local file', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'notes.txt\n')
    write(work, 'a.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    write(work, 'a.txt', 'one\n')
    await git(work, ['commit', '-q', '-am', 'feat: one'])
    const first = await rev(work)
    // 提交里出现一个被 .gitignore 忽略的路径，工作区里还有用户自己的同名文件。
    write(work, 'notes.txt', 'tracked\n')
    await git(work, ['add', '-f', 'notes.txt'])
    await git(work, ['commit', '-q', '-m', 'feat: add notes'])
    const second = await rev(work)
    await git(work, ['rm', '-q', '--cached', 'notes.txt'])
    await git(work, ['commit', '-q', '-m', 'chore: untrack notes'])
    write(work, 'notes.txt', 'user content\n')
    expect(await status(work)).toBe('')
    const { rebase, commands } = serviceFor(work)
    const prepared = await rebase.prepareRebase({
      base,
      order: [
        { commit: (await rev(work)), action: 'pick' },
        { commit: second, action: 'pick' },
        { commit: first, action: 'pick' },
      ],
    })
    expect(prepared.ok).toBe(false)
    expect(prepared.blocked).toBe(true)
    expect(prepared.reason).toContain('变基会覆盖或删除被忽略的本地文件或符号链接：notes.txt')
    expect(read(work, 'notes.txt')).toBe('user content\n')
    expect(executedRebases(commands)).toHaveLength(0)
  })

  it('validates the requested order against the real range', async () => {
    const { base, first, second, third, rebase } = await setupLinear()
    const duplicate = await rebase.prepareRebase({
      base,
      order: [
        { commit: first, action: 'pick' },
        { commit: first, action: 'pick' },
        { commit: second, action: 'pick' },
      ],
    })
    expect(duplicate.ok).toBe(false)
    expect(duplicate.reason).toBe('改写计划里出现了重复的提交，请重新预览。')
    const fixupFirst = await rebase.prepareRebase({
      base,
      order: [
        { commit: first, action: 'fixup' },
        { commit: second, action: 'pick' },
        { commit: third, action: 'pick' },
      ],
    })
    expect(fixupFirst.ok).toBe(false)
    expect(fixupFirst.reason).toBe('计划中的第一条提交不能设为 fixup；fixup 需要合入前一条提交。')
    const outside = await rebase.prepareRebase({
      base,
      order: [
        { commit: base, action: 'pick' },
        { commit: first, action: 'pick' },
        { commit: second, action: 'pick' },
      ],
    })
    expect(outside.ok).toBe(false)
    expect(outside.reason).toBe('改写计划包含基点之后范围以外的提交，请重新预览。')
    const shortOrder = await rebase.prepareRebase({ base, order: [{ commit: first, action: 'pick' }] })
    expect(shortOrder.ok).toBe(false)
    expect(shortOrder.reason).toBe('改写计划与基点之后的提交数量不一致，请重新预览。')
    const badAction = await rebase.prepareRebase({
      base,
      order: [
        { commit: first, action: 'squash' },
        { commit: second, action: 'pick' },
        { commit: third, action: 'pick' },
      ],
    })
    expect(badAction.ok).toBe(false)
    expect(badAction.reason).toBe('改写计划里只支持「保留」与「fixup」两种操作。')
    expect(MAX_REBASE_COMMITS).toBe(200)
  })
})

// ---------------------------------------------------------------------------
// 回归：被忽略的本地文件在改名与目录改名下也必须受保护。
// 变基会像 checkout 一样写回基点、删除旧路径；重排之后 Git 的目录改名映射与冲突路径
// 还可能落在范围 diff 之外，只有按真实写入路径检查才拦得住。
// ---------------------------------------------------------------------------
describe('interactive rebase write-path protection (real Git)', () => {
  // 被忽略的本地文件 + 索引 + 分支引用三样都要原样保留，才算「没有动仓库」。
  async function snapshotRepository(work, files, branches = ['main']) {
    const refs = {}
    for (const branch of branches) refs[branch] = await rev(work, `refs/heads/${branch}`)
    const contents = {}
    for (const file of files) contents[file] = fs.existsSync(path.join(work, file)) ? read(work, file) : null
    return {
      refs,
      contents,
      index: trim(await git(work, ['ls-files', '-s'])),
      status: await status(work),
      head: await rev(work),
    }
  }

  it('blocks a rename that would delete an ignored local file at the old path', async () => {
    const work = await initRepo(tempWorkspace())
    // 基点跟踪 old.txt，后续提交把它改名为 new.txt。
    write(work, 'old.txt', 'tracked\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    await git(work, ['mv', 'old.txt', 'new.txt'])
    await git(work, ['commit', '-q', '-m', 'feat: rename old to new'])
    const renamed = await rev(work)
    // 工作区里另有一个被忽略的 old.txt：第一次检出基点会覆盖/删除它。
    write(work, '.gitignore', 'old.txt\n')
    await git(work, ['add', '.gitignore'])
    await git(work, ['commit', '-q', '-m', 'chore: ignore old.txt'])
    write(work, 'old.txt', 'LOCAL')
    expect(await status(work)).toBe('')
    const { rebase, commands } = serviceFor(work)
    const before = await snapshotRepository(work, ['old.txt', 'new.txt'])

    const prepared = await rebase.prepareRebase({ base })
    expect(prepared.ok).toBe(false)
    expect(prepared.blocked).toBe(true)
    expect(prepared.reason).toContain('变基会覆盖或删除被忽略的本地文件或符号链接')
    expect(prepared.reason).toContain('old.txt')
    expect(prepared.reasonCode).toBe('ignored-path-collision')
    expect(prepared.reasonParams).toEqual({ paths: ['old.txt'] })
    // 预览没有动任何东西，也没有启动 Git 写入。
    expect(await snapshotRepository(work, ['old.txt', 'new.txt'])).toEqual(before)
    expect(executedRebases(commands)).toHaveLength(0)

    // 把改名提交排到最前、忽略提交排到最后同样被拒（预览阶段已经拦下）。
    const again = await rebase.prepareRebase({
      base,
      order: [
        { commit: renamed, action: 'pick' },
        { commit: (await rev(work)), action: 'pick' },
      ],
    })
    expect(again.ok).toBe(false)
    expect(again.reasonCode).toBe('ignored-path-collision')
    expect(read(work, 'old.txt')).toBe('LOCAL')
    expect(executedRebases(commands)).toHaveLength(0)
  })

  it('blocks a directory rename that would write an ignored file outside the range diff', async () => {
    const work = await initRepo(tempWorkspace())
    // 基点：src/a.txt。第一条提交新增 src/new.txt，第二条把 src/a.txt 移到 dest/a.txt。
    write(work, 'src/a.txt', 'a\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    write(work, 'src/new.txt', 'ADDED\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: add src/new'])
    const added = await rev(work)
    // 目录移动用真实文件系统操作 + `git add -A`：`git mv` 需要目标目录已存在。
    fs.mkdirSync(path.join(work, 'dest'), { recursive: true })
    fs.renameSync(path.join(work, 'src', 'a.txt'), path.join(work, 'dest', 'a.txt'))
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: move src/a to dest/a'])
    const moved = await rev(work)
    // dest/new.txt 被忽略：把目录移动排在新增之前时，Git 会把新增映射到 dest/new.txt。
    write(work, '.gitignore', 'dest/new.txt\n')
    await git(work, ['add', '.gitignore'])
    await git(work, ['commit', '-q', '-m', 'chore: ignore dest/new.txt'])
    const ignoreCommit = await rev(work)
    fs.mkdirSync(path.join(work, 'dest'), { recursive: true })
    write(work, 'dest/new.txt', 'LOCAL')
    expect(await status(work)).toBe('')
    const { rebase, commands } = serviceFor(work)
    const files = ['dest/new.txt', 'dest/a.txt', 'src/new.txt', 'src/a.txt']
    const before = await snapshotRepository(work, files)

    const prepared = await rebase.prepareRebase({
      base,
      order: [
        { commit: moved, action: 'pick' },
        { commit: added, action: 'pick' },
        { commit: ignoreCommit, action: 'pick' },
      ],
    })
    expect(prepared.ok).toBe(false)
    expect(prepared.blocked).toBe(true)
    expect(prepared.reasonCode).toBe('ignored-path-collision')
    // 真正会被写的是重排后的 dest/new.txt，不是范围 diff 里的 src/new.txt。
    expect(prepared.reasonParams.paths).toContain('dest/new.txt')
    expect(await snapshotRepository(work, files)).toEqual(before)
    expect(executedRebases(commands)).toHaveLength(0)

    // 原始顺序（新增在前、移动在后）不会写到 dest/new.txt，允许预览。
    const natural = await rebase.prepareRebase({ base })
    expect(natural.ok, natural.reason).toBe(true)
    expect(natural.preview.noop).toBe(true)
  })

  it('re-checks ignored files created after the preview and refuses to run Git', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'notes.txt\n')
    write(work, 'a.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    // 范围内的提交会碰到 notes.txt（先强制加入，再取消跟踪），但预览时工作区里没有它。
    write(work, 'notes.txt', 'tracked\n')
    await git(work, ['add', '-f', 'notes.txt'])
    await git(work, ['commit', '-q', '-m', 'feat: add notes'])
    const added = await rev(work)
    write(work, 'b.txt', 'later\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: later'])
    const later = await rev(work)
    await git(work, ['rm', '-q', '--cached', 'notes.txt'])
    await git(work, ['commit', '-q', '-m', 'chore: untrack notes'])
    const untracked = await rev(work)
    // 预览时磁盘上不能有这个被忽略的文件，否则预览阶段就会被拦下，测不到「预览之后才出现」。
    fs.rmSync(path.join(work, 'notes.txt'), { force: true })
    expect(await status(work)).toBe('')
    const { rebase, commands } = serviceFor(work)
    const order = [
      { commit: untracked, action: 'pick' },
      { commit: added, action: 'pick' },
      { commit: later, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    // 预览之后才创建被忽略的本地文件：执行前复核必须拦下。
    write(work, 'notes.txt', 'LOCAL')
    const before = await snapshotRepository(work, ['notes.txt', 'a.txt', 'b.txt'])
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.ok).toBe(false)
    expect(executed.blocked).toBe(true)
    expect(executed.reasonCode).toBe('ignored-path-collision')
    expect(executed.reason).toContain('notes.txt')
    expect(executed.execution).toBeNull()
    expect(executed.record?.rejected).toBe(true)
    expect(executed.record?.displayCommand).toBe('本地校验拒绝，未执行 Git 命令')
    expect(await snapshotRepository(work, ['notes.txt', 'a.txt', 'b.txt'])).toEqual(before)
    expect(executedRebases(commands)).toHaveLength(0)
  })

  it('keeps the normal reorder and fixup paths working', async () => {
    const { work, base, first, second, third, rebase } = await setupLinear()
    const prepared = await rebase.prepareRebase({
      base,
      order: [
        { commit: third, action: 'pick' },
        { commit: first, action: 'pick' },
        { commit: second, action: 'pick' },
      ],
    })
    expect(prepared.ok, prepared.reason).toBe(true)
    const executed = await rebase.executeRebase(
      {
        base,
        order: [
          { commit: third, action: 'pick' },
          { commit: first, action: 'pick' },
          { commit: second, action: 'pick' },
        ],
      },
      prepared.plan.operationId,
    )
    expect(executed.ok, executed.reason).toBe(true)
    expect(await subjects(work, `${base}..HEAD`)).toEqual(['feat: three', 'feat: one', 'feat: two'])
  })
})

// ---------------------------------------------------------------------------
// 回归：改写错分支。main 与 side 指向同一个 HEAD 时，预览 main、执行时 HEAD 已被
// 切到 side——必须拒绝，并且两个分支引用、索引与工作区都不能被改写。
// ---------------------------------------------------------------------------
describe('interactive rebase branch pinning (real Git)', () => {
  async function setupTwoBranches() {
    const work = await initRepo(tempWorkspace())
    write(work, 'a.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    write(work, 'a.txt', 'one\n')
    await git(work, ['commit', '-q', '-am', 'feat: one'])
    const first = await rev(work)
    write(work, 'b.txt', 'two\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: two'])
    const second = await rev(work)
    await git(work, ['branch', 'side'])
    return { work, base, first, second, head: second, ...serviceFor(work) }
  }

  it('refuses when the branch is switched during the last check before writing', async () => {
    const { work, base, first, second, rebase, commands } = await setupTwoBranches()
    const order = [
      { commit: second, action: 'pick' },
      { commit: first, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    expect(prepared.preview.branch).toBe('main')
    // 计划的 argv 明确指向预览时的分支。
    expect(prepared.plan.argv).toEqual(['rebase', '--interactive', '--no-autostash', '--no-autosquash', '--', base, 'main'])

    const before = {
      main: await rev(work, 'refs/heads/main'),
      side: await rev(work, 'refs/heads/side'),
      index: trim(await git(work, ['ls-files', '-s'])),
      status: await status(work),
    }
    // 在「写入前最后一次校验」期间由外部切到 side：两边 HEAD 相同，工作区与索引不变。
    const originalRun = rebase.run.bind(rebase)
    let switched = false
    rebase.run = async (argv, intent, ...rest) => {
      if (!switched && intent === 'Verify rebase branch before writing') {
        switched = true
        await git(work, ['switch', '-q', 'side'])
      }
      return originalRun(argv, intent, ...rest)
    }
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    rebase.run = originalRun
    expect(switched).toBe(true)
    expect(executed.ok).toBe(false)
    expect(executed.blocked).toBe(true)
    expect(executed.reason).toBe('写入前检测到当前分支已经切换，已取消这次变基；仓库未改动。请重新预览。')
    expect(executed.execution).toBeNull()
    expect(executed.record?.rejected).toBe(true)
    // 两个分支引用、索引与工作区都没有被变基改写。
    expect(await rev(work, 'refs/heads/main')).toBe(before.main)
    expect(await rev(work, 'refs/heads/side')).toBe(before.side)
    expect(trim(await git(work, ['ls-files', '-s']))).toBe(before.index)
    expect(await status(work)).toBe(before.status)
    expect(executedRebases(commands)).toHaveLength(0)
    await git(work, ['switch', '-q', 'main'])
  })

  it('rewrites only the previewed branch and leaves the other branch untouched', async () => {
    const { work, base, first, second, rebase } = await setupTwoBranches()
    const sideBefore = await rev(work, 'refs/heads/side')
    const order = [
      { commit: second, action: 'pick' },
      { commit: first, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.ok, executed.reason).toBe(true)
    expect(executed.outcome).toBe('rebased')
    expect(await subjects(work, `${base}..main`)).toEqual(['feat: two', 'feat: one'])
    expect(await rev(work, 'refs/heads/side')).toBe(sideBefore)
    expect(await rev(work, 'refs/heads/main')).toBe(executed.head)
  })
})

// ---------------------------------------------------------------------------
// 回归：结构化读取与恢复指引。
// ---------------------------------------------------------------------------
describe('interactive rebase structured reads and recovery hints (real Git)', () => {
  const sshKeygen = (() => {
    try {
      const which = require('node:child_process').execFileSync(process.platform === 'win32' ? 'where' : 'which', ['ssh-keygen'], { encoding: 'utf8', windowsHide: true })
      return which.split(/\r?\n/).filter(Boolean)[0] || ''
    } catch {
      return ''
    }
  })()

  it.skipIf(!sshKeygen)('parses the range with SSH-signed commits and log.showSignature=true', async () => {
    const work = await initRepo(tempWorkspace())
    const keyDir = path.join(path.dirname(work), 'keys')
    fs.mkdirSync(keyDir, { recursive: true })
    const key = path.join(keyDir, 'id_ed25519')
    // `-N ''` 是空口令。传成 `'""'` 会让口令变成两个引号字符，签名时 Git 会等待输入。
    require('node:child_process').execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], { encoding: 'utf8', windowsHide: true, stdio: 'ignore' })
    await git(work, ['config', 'gpg.format', 'ssh'])
    await git(work, ['config', 'user.signingkey', `${key}.pub`])
    await git(work, ['config', 'commit.gpgsign', 'true'])
    // 签名验证会往 `git log` 里插行，除非读取时显式关闭。
    await git(work, ['config', 'log.showSignature', 'true'])
    write(work, 'a.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    write(work, 'a.txt', 'one\n')
    await git(work, ['commit', '-q', '-am', 'feat: one'])
    const first = await rev(work)
    write(work, 'b.txt', 'two\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: two'])
    const second = await rev(work)
    // 确认这确实是签名提交（提交对象里有 gpgsig 头），否则这个回归没有意义。
    expect(await git(work, ['cat-file', 'commit', second])).toContain('gpgsig')
    const { rebase } = serviceFor(work)
    const order = [
      { commit: second, action: 'pick' },
      { commit: first, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    expect(prepared.preview.commits.map((entry) => entry.commit)).toEqual([second, first])
    expect(prepared.preview.commits.map((entry) => entry.subject)).toEqual(['feat: two', 'feat: one'])
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.ok, executed.reason).toBe(true)
    expect(await subjects(work, `${base}..HEAD`)).toEqual(['feat: two', 'feat: one'])
  }, 60_000)

  it('blocks an interactive rebase while git bisect --no-checkout is running', async () => {
    const { work, base, rebase, commands } = await setupLinear()
    await git(work, ['bisect', 'start', '--no-checkout'])
    await git(work, ['bisect', 'bad', 'HEAD'])
    await git(work, ['bisect', 'good', 'HEAD~2'])
    // --no-checkout 保留干净工作区与命名分支，因此只有 BISECT_LOG 能说明它在进行。
    expect(await status(work)).toBe('')
    expect(await git(work, ['branch', '--show-current'])).toBe('main\n')
    const state = await rebase.repository.state()
    expect(state.operation).toBe(null)
    const prepared = await rebase.prepareRebase({ base })
    expect(prepared.ok).toBe(false)
    expect(prepared.blocked).toBe(true)
    expect(prepared.reason).toBe(BISECT_BLOCK_REASON)
    expect(executedRebases(commands)).toHaveLength(0)
    await git(work, ['bisect', 'reset'])
    expect((await rebase.repository.state()).operation).toBe(null)
    // 二分结束后恢复正常预览。
    expect((await rebase.prepareRebase({ base })).ok).toBe(true)
  })

  it('distinguishes a git am conflict from a rebase and names the git am commands', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, 'a.txt', 'line1\nline2\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    // 在另一个克隆里改同一行并导出补丁。
    const parent = path.dirname(work)
    const patchDir = path.join(parent, 'patches')
    const other = path.join(parent, 'other')
    await git(parent, ['clone', '-q', work, other])
    await git(other, ['config', 'user.name', 'Patch Author'])
    await git(other, ['config', 'user.email', 'patch@test.local'])
    write(other, 'a.txt', 'changed\nline2\n')
    await git(other, ['commit', '-q', '-am', 'feat: change line1'])
    await git(other, ['format-patch', '-1', '-o', patchDir])
    const patch = fs.readdirSync(patchDir).filter((name) => name.endsWith('.patch'))[0]
    // 本地也改同一行，让 `git am -3` 产生真实冲突。
    write(work, 'a.txt', 'local\nline2\n')
    await git(work, ['commit', '-q', '-am', 'feat: local change'])
    const am = await runGit(work, ['am', '-3', path.join(patchDir, patch)])
    expect(am.ok).toBe(false)
    expect(exists(work, '.git/rebase-apply/applying')).toBe(true)
    const { rebase, repository, merge, commands } = serviceFor(work)
    const state = await repository.state()
    expect(state.operation).toBe('am')
    const conflicts = await merge.conflicts()
    expect(conflicts.operation).toBe('am')
    const prepared = await rebase.prepareRebase({ base })
    expect(prepared.ok).toBe(false)
    expect(prepared.reason).toBe('仓库正在进行 git am 应用补丁。请先在终端运行 git am --continue 继续，或运行 git am --abort 放弃后再变基。')
    expect(executedRebases(commands)).toHaveLength(0)
    await git(work, ['am', '--abort'])
    expect((await repository.state()).operation).toBe(null)
  })

  it('keeps reporting a plain rebase conflict as a rebase, not as git am', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, 'a.txt', 'line1\nline2\nline3\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    write(work, 'a.txt', 'first\nline2\nline3\n')
    await git(work, ['commit', '-q', '-am', 'feat: first'])
    const first = await rev(work)
    write(work, 'a.txt', 'second\nline2\nline3\n')
    await git(work, ['commit', '-q', '-am', 'feat: second'])
    const second = await rev(work)
    const { rebase, repository } = serviceFor(work)
    const order = [
      { commit: second, action: 'pick' },
      { commit: first, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.outcome).toBe('conflict')
    expect((await repository.state()).operation).toBe('rebase')
    expect(exists(work, '.git/rebase-merge')).toBe(true)
    expect(exists(work, '.git/rebase-apply')).toBe(false)
    await git(work, ['rebase', '--abort'])
  })
})

// ---------------------------------------------------------------------------
// 回归：执行契约。完整 order 必填；缺失、过期或已消费的 operationId 都按本地拒绝
// 写入账本，并且一次预览只能执行一次。
// ---------------------------------------------------------------------------
describe('interactive rebase execute contract (real Git)', () => {
  it('refuses an execute without the full order and records the rejection', async () => {
    const { work, base, first, second, third, rebase, commands } = await setupLinear()
    const order = [
      { commit: third, action: 'pick' },
      { commit: first, action: 'pick' },
      { commit: second, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    const before = await rev(work)
    const executed = await rebase.executeRebase({ base }, prepared.plan.operationId)
    expect(executed.ok).toBe(false)
    expect(executed.blocked).toBe(true)
    expect(executed.reason).toBe('执行变基必须带上预览时的完整顺序，请重新预览后再执行。')
    expect(executed.execution).toBeNull()
    const rejection = userRecords(commands).find((record) => record.rejected)
    expect(rejection?.displayCommand).toBe('本地校验拒绝，未执行 Git 命令')
    expect(rejection?.userMessage).toBe('执行变基必须带上预览时的完整顺序，请重新预览后再执行。')
    expect(await rev(work)).toBe(before)
    expect(executedRebases(commands)).toHaveLength(0)
  })

  it('records a rejection for a missing or already consumed operationId', async () => {
    const { work, base, first, second, third, rebase, commands } = await setupLinear()
    const order = [
      { commit: third, action: 'pick' },
      { commit: first, action: 'pick' },
      { commit: second, action: 'pick' },
    ]
    const missing = await rebase.executeRebase({ base, order }, 'no-such-operation')
    expect(missing.ok).toBe(false)
    expect(missing.reason).toBe(PREVIEW_EXPIRED)
    expect(missing.record?.rejected).toBe(true)
    expect(userRecords(commands).filter((record) => record.rejected)).toHaveLength(1)

    const prepared = await rebase.prepareRebase({ base, order })
    const firstRun = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(firstRun.ok, firstRun.reason).toBe(true)
    const headAfter = await rev(work)
    // 第二次使用同一个 operationId：一次性校验仍然生效，并且记进账本。
    const secondRun = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(secondRun.ok).toBe(false)
    expect(secondRun.reason).toBe(PREVIEW_EXPIRED)
    expect(secondRun.record?.rejected).toBe(true)
    expect(userRecords(commands).filter((record) => record.rejected)).toHaveLength(2)
    expect(await rev(work)).toBe(headAfter)
    expect(executedRebases(commands)).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// 回归：预检漏掉实际写入路径。Git 的合并机器按「累计树」推断目录移动，单看每条提交
// 的改名记录并不可靠；文件/目录互换还会生成 `foo~HEAD` 这类替代路径。
// ---------------------------------------------------------------------------
describe('interactive rebase cumulative write paths (real Git)', () => {
  async function snapshot(work, files, branches = ['main']) {
    const refs = {}
    for (const branch of branches) refs[branch] = await rev(work, `refs/heads/${branch}`)
    const contents = {}
    for (const file of files) contents[file] = fs.existsSync(path.join(work, file)) ? read(work, file) : null
    return {
      refs,
      contents,
      index: trim(await git(work, ['ls-files', '-s'])),
      status: await status(work),
      head: await rev(work),
    }
  }

  it('blocks a plan whose commits are each rename-free but accumulate a directory move', async () => {
    const work = await initRepo(tempWorkspace())
    // 基点有 src/a.txt。三条提交依次：新增 src/new.txt、删除 src/a.txt、在 dest/a.txt 恢复同样内容。
    write(work, 'src/a.txt', 'a\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    write(work, 'src/new.txt', 'new\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: add src/new'])
    const added = await rev(work)
    await git(work, ['rm', '-q', 'src/a.txt'])
    await git(work, ['commit', '-q', '-m', 'feat: delete src/a'])
    const deleted = await rev(work)
    write(work, 'dest/a.txt', 'a\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: restore as dest/a'])
    const restored = await rev(work)
    // 每条提交单独看都没有 rename：这正是旧判据会跳过模拟的情形。
    for (const [from, to] of [[base, added], [added, deleted], [deleted, restored]]) {
      const statuses = trim(await git(work, ['diff-tree', '-r', '-M', '--no-commit-id', '--name-status', from, to]))
      expect(statuses).not.toMatch(/^R/m)
    }
    write(work, '.gitignore', 'dest/new.txt\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: ignore dest/new.txt'])
    const ignoreCommit = await rev(work)
    fs.mkdirSync(path.join(work, 'dest'), { recursive: true })
    write(work, 'dest/new.txt', 'LOCAL')
    expect(await status(work)).toBe('')
    const { rebase, commands } = serviceFor(work)
    const files = ['dest/new.txt', 'dest/a.txt', 'src/new.txt', 'src/a.txt']
    const before = await snapshot(work, files)

    // 把删除与恢复排到新增之前：Git 重放新增时会把它写到 dest/new.txt。
    const order = [
      { commit: ignoreCommit, action: 'pick' },
      { commit: restored, action: 'pick' },
      { commit: deleted, action: 'pick' },
      { commit: added, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok).toBe(false)
    expect(prepared.blocked).toBe(true)
    expect(prepared.reasonCode).toBe('ignored-path-collision')
    expect(prepared.reasonParams.paths).toContain('dest/new.txt')
    // 预检没有动任何东西，也没有启动真正的 rebase。
    expect(await snapshot(work, files)).toEqual(before)
    expect(read(work, 'dest/new.txt')).toBe('LOCAL')
    expect(executedRebases(commands)).toHaveLength(0)

    // 执行复核同样拦截：预览之后才出现被忽略文件也拦得住。
    const natural = await rebase.prepareRebase({ base })
    expect(natural.ok, natural.reason).toBe(true)
    expect(natural.preview.noop).toBe(true)
    const executed = await rebase.executeRebase({ base, order }, prepared.plan?.operationId || 'stale')
    expect(executed.ok).toBe(false)
    expect(executed.execution).toBeNull()
    expect(executedRebases(commands)).toHaveLength(0)
    expect(await snapshot(work, files)).toEqual(before)
  })

  it('blocks a file/directory swap that would generate an alternative path', async () => {
    const work = await initRepo(tempWorkspace())
    // 三条提交依次：新增 foo/bar、用普通文件 foo 替换该目录、删除 foo。
    fs.mkdirSync(path.join(work, 'foo'), { recursive: true })
    write(work, 'foo/bar', 'bar\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    write(work, 'foo/bar', 'bar2\n')
    await git(work, ['commit', '-q', '-am', 'feat: change foo/bar'])
    const changed = await rev(work)
    await git(work, ['rm', '-q', '-r', 'foo'])
    write(work, 'foo', 'file\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: replace foo dir with file'])
    const replaced = await rev(work)
    await git(work, ['rm', '-q', 'foo'])
    await git(work, ['commit', '-q', '-m', 'feat: delete foo'])
    const removed = await rev(work)
    // 旧判据看的是改名：这段历史一条 R 都没有。
    const statuses = trim(await git(work, ['log', '-M', '--format=', '--name-status', `${base}..${removed}`]))
    expect(statuses).not.toMatch(/^R/m)
    write(work, '.gitignore', 'foo~HEAD\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: ignore foo~HEAD'])
    const ignoreCommit = await rev(work)
    write(work, 'foo~HEAD', 'LOCAL')
    expect(await status(work)).toBe('')
    const { rebase, commands } = serviceFor(work)
    const files = ['foo', 'foo~HEAD', 'foo/bar']
    const before = await snapshot(work, files)

    // 把替换排到新增之前：Git 会在文件/目录冲突里生成 foo~HEAD。
    const order = [
      { commit: ignoreCommit, action: 'pick' },
      { commit: replaced, action: 'pick' },
      { commit: removed, action: 'pick' },
      { commit: changed, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok).toBe(false)
    expect(prepared.blocked).toBe(true)
    // 拒绝原因明确指向文件/目录冲突带来的替代路径，而不是笼统的失败。
    expect(prepared.reason).toContain('foo')
    expect(prepared.reason).toMatch(/文件\/目录|替代路径/)
    expect(await snapshot(work, files)).toEqual(before)
    expect(read(work, 'foo~HEAD')).toBe('LOCAL')
    expect(executedRebases(commands)).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// 回归：最后校验之后新增的提交会被旧 todo 丢掉。
// 序列编辑器在 Git 接手后、改写前再核对一次分支引用、HEAD 与提交清单；不符就拒绝。
// ---------------------------------------------------------------------------
describe('interactive rebase editor-time verification (real Git)', () => {
  it('refuses when another commit lands after the write gate', async () => {
    const { work, base, first, second, third, rebase, commands } = await setupLinear()
    const order = [
      { commit: third, action: 'pick' },
      { commit: first, action: 'pick' },
      { commit: second, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    // 插在「写前校验返回成功」与「Git 进程真正启动」之间：这是 writeGate 覆盖不到的窗口，
    // 只有序列编辑器还来得及核对。命令服务在 spawn 之前同步插入提交。
    const originalExecute = rebase.commands.execute.bind(rebase.commands)
    let inserted = false
    rebase.commands.execute = async (request) => {
      if (!inserted && Array.isArray(request.argv) && request.argv[0] === 'rebase') {
        inserted = true
        write(work, 'late.txt', 'LATE\n')
        await git(work, ['add', 'late.txt'])
        await git(work, ['commit', '-q', '-m', 'feat: late commit'])
      }
      return originalExecute(request)
    }
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    rebase.commands.execute = originalExecute
    expect(inserted).toBe(true)
    expect(executed.ok).toBe(false)
    expect(executed.outcome).toBe('refused')
    expect(executed.reason).toBe(REFUSED_REASON)
    // 新提交仍是分支 tip，late.txt 与索引都在，没有变基状态。
    const head = await rev(work)
    expect(await rev(work, 'refs/heads/main')).toBe(head)
    expect(trim(await git(work, ['log', '-1', '--format=%s']))).toBe('feat: late commit')
    expect(read(work, 'late.txt')).toBe('LATE\n')
    expect(trim(await git(work, ['ls-files', 'late.txt']))).toBe('late.txt')
    expect(await status(work)).toBe('')
    expect(exists(work, '.git/rebase-merge')).toBe(false)
    expect(exists(work, '.git/rebase-apply')).toBe(false)
    // 应用没有报告成功：账本里没有任何一条成功执行的 rebase。
    expect(executed.head).toBe(head)
    const succeeded = commands
      .history()
      .filter((record) => record.argv[1] === 'rebase' && record.source === 'user' && !record.rejected && record.ok)
    expect(succeeded).toHaveLength(0)
  })

  it('still completes normally and keeps the editor guard silent', async () => {
    const { work, base, first, second, third, rebase, commands } = await setupLinear()
    const order = [
      { commit: third, action: 'pick' },
      { commit: first, action: 'pick' },
      { commit: second, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.ok, executed.reason).toBe(true)
    expect(executed.outcome).toBe('rebased')
    expect(await subjects(work, `${base}..HEAD`)).toEqual(['feat: three', 'feat: one', 'feat: two'])
    expect(executedRebases(commands)).toHaveLength(1)
  })

  it('pins the editor guard to the previewed head and branch', () => {
    // 命令只引用固定的脚本与文件名；核对内容都在脚本里。
    const command = sequenceEditorCommand({
      guardPath: '/tmp/guard.sh',
      manifestPath: '/tmp/paths',
      todoFile: '/tmp/todo.txt',
      todoPath: '/tmp/todo',
      refusalPath: '/tmp/refused',
      head: 'a'.repeat(40),
      branch: 'main',
      base: 'b'.repeat(40),
    })
    expect(command.startsWith('sh ')).toBe(true)
    expect(command.endsWith(' #')).toBe(true)
    expect(command).toContain("'/tmp/guard.sh'")
    expect(command).toContain("'/tmp/paths'")
    expect(command).toContain(`'${'a'.repeat(40)}'`)
    expect(command).toContain("'main'")
    // 命令长度与计划里的路径数量无关。
    expect(command.length).toBeLessThan(400)
    // 核对内容在脚本里：分支引用、提交清单与三类拒绝。
    const script = rebaseGuardScript()
    expect(script).toContain('refs/heads/$branch')
    expect(script).toContain('rev-list')
    expect(script).toContain('refuse branch')
    expect(script).toContain('refuse files')
    expect(script).toContain('refuse check')
  })
})

// ---------------------------------------------------------------------------
// 回归：pre-rebase 钩子在最后一次主进程复核之后创建被忽略文件。
// 钩子先于序列编辑器运行，HEAD 与提交清单都不变，因此只有编辑器里再查一次磁盘占用
// 才拦得住；否则 Git 会删除那个文件并报告成功。
// ---------------------------------------------------------------------------
describe('interactive rebase hook-created ignored files (real Git)', () => {
  it('refuses when a pre-rebase hook creates an ignored file the rebase would delete', async () => {
    const work = await initRepo(tempWorkspace())
    // 基点跟踪 old.txt，后续提交把它改名为 new.txt；old.txt 之后被忽略。
    write(work, 'old.txt', 'tracked\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    await git(work, ['mv', 'old.txt', 'new.txt'])
    await git(work, ['commit', '-q', '-m', 'feat: rename old to new'])
    const renamed = await rev(work)
    write(work, '.gitignore', 'old.txt\n')
    await git(work, ['add', '.gitignore'])
    await git(work, ['commit', '-q', '-m', 'chore: ignore old.txt'])
    const head = await rev(work)
    expect(await status(work)).toBe('')
    // 钩子写出被忽略的 old.txt：它先于序列编辑器运行，因此主进程的复核看不到它。
    const hookPath = path.join(work, '.git', 'hooks', 'pre-rebase')
    fs.mkdirSync(path.dirname(hookPath), { recursive: true })
    fs.writeFileSync(hookPath, "#!/bin/sh\nprintf 'LOCAL-FROM-HOOK' > old.txt\nexit 0\n", 'utf8')
    expect(fs.existsSync(hookPath)).toBe(true)
    expect(fs.existsSync(path.join(work, 'old.txt'))).toBe(false)
    const { rebase, commands } = serviceFor(work)
    const order = [
      { commit: head, action: 'pick' },
      { commit: renamed, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.ok).toBe(false)
    expect(executed.outcome).toBe('refused')
    // 这是文件保护，不是分支变化：编辑器把两类原因分开报告。
    expect(executed.reason).toBe(REFUSED_FILES_REASON)
    // 钩子确实写出了文件，而它原样保留：字节、索引与分支引用都没有被改动。
    expect(read(work, 'old.txt')).toBe('LOCAL-FROM-HOOK')
    expect(trim(await git(work, ['ls-files', 'old.txt']))).toBe('')
    expect(await rev(work)).toBe(head)
    expect(await rev(work, 'refs/heads/main')).toBe(head)
    // 没有变基状态，也没有成功执行的 rebase。
    expect(exists(work, '.git/rebase-merge')).toBe(false)
    expect(exists(work, '.git/rebase-apply')).toBe(false)
    const succeeded = commands.history().filter((record) => record.argv[1] === 'rebase' && record.source === 'user' && !record.rejected && record.ok)
    expect(succeeded).toHaveLength(0)
  })

  it('keeps a well-behaved pre-rebase hook working', async () => {
    const { work, base, first, second, third, rebase } = await setupLinear()
    // 只记录调用、不写文件的钩子必须照常通过，重排仍然成功。
    const hookPath = path.join(work, '.git', 'hooks', 'pre-rebase')
    fs.mkdirSync(path.dirname(hookPath), { recursive: true })
    const logPath = path.join(path.dirname(work), 'hook.log')
    fs.writeFileSync(hookPath, `#!/bin/sh\necho called >> '${logPath.replace(/\\/g, '/')}'\nexit 0\n`, 'utf8')
    const order = [
      { commit: third, action: 'pick' },
      { commit: first, action: 'pick' },
      { commit: second, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.ok, executed.reason).toBe(true)
    expect(executed.outcome).toBe('rebased')
    expect(await subjects(work, `${base}..HEAD`)).toEqual(['feat: three', 'feat: one', 'feat: two'])
    expect(fs.existsSync(logPath)).toBe(true)
    expect(read(work, 'a.txt')).toBe('one\n')
  })

})

// ---------------------------------------------------------------------------
// 回归：重排同一路径的普通文件新增与符号链接新增，产生 distinct-types 冲突。
// 模拟给出的替代名是 `foo~<tree-id>`，真实 rebase 写的是 `foo~HEAD`；任何会生成
// 替代路径的冲突都必须在预检阶段拒绝。
// ---------------------------------------------------------------------------
describe('interactive rebase alternative-path conflicts (real Git)', () => {
  it('refuses a distinct-types conflict instead of predicting its alternative path', async () => {
    const work = await initRepo(tempWorkspace())
    // core.symlinks=false：符号链接在索引里仍是 120000，但工作区是普通文件，仓库保持干净。
    await git(work, ['config', 'core.symlinks', 'false'])
    write(work, 'base.txt', 'base\n')
    write(work, 'foo', 'regular\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    await git(work, ['rm', '-q', '--cached', 'foo'])
    fs.rmSync(path.join(work, 'foo'), { force: true })
    await git(work, ['commit', '-q', '-m', 'feat: delete regular foo'])
    const removed = await rev(work)
    // `hash-object --stdin` 需要从 stdin 读内容，测试里的 git() 不传 stdin，这里直接用命令服务。
    const blobRecord = await commandsFor().run({ argv: ['hash-object', '-w', '--stdin'], intent: 'Fixture', source: 'background', cwd: work, input: 'target.txt\n' })
    expect(blobRecord.ok, blobRecord.stderr).toBe(true)
    const blob = trim(blobRecord.stdout)
    await git(work, ['update-index', '--add', '--cacheinfo', `120000,${blob},foo`])
    await git(work, ['commit', '-q', '-m', 'feat: add symlink foo'])
    const symlinked = await rev(work)
    await git(work, ['reset', '-q', '--hard', 'HEAD'])
    // 索引里确实是符号链接，而工作区保持干净。
    expect(trim(await git(work, ['ls-files', '-s', 'foo']))).toMatch(/^120000 /)
    expect(await status(work)).toBe('')
    write(work, '.gitignore', 'foo~HEAD\n')
    await git(work, ['add', '.gitignore'])
    await git(work, ['commit', '-q', '-m', 'chore: ignore foo~HEAD'])
    const head = await rev(work)
    write(work, 'foo~HEAD', 'LOCAL')
    expect(await status(work)).toBe('')
    const { rebase, commands } = serviceFor(work)
    const before = {
      local: read(work, 'foo~HEAD'),
      index: trim(await git(work, ['ls-files', '-s'])),
      head: await rev(work),
      main: await rev(work, 'refs/heads/main'),
    }
    // 把符号链接新增排到删除之前：Git 会生成替代路径。
    const order = [
      { commit: head, action: 'pick' },
      { commit: symlinked, action: 'pick' },
      { commit: removed, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok).toBe(false)
    expect(prepared.blocked).toBe(true)
    expect(prepared.reason).toMatch(/替代路径/)
    // 预检没有启动真正的 rebase，foo~HEAD 原样保留。
    expect(executedRebases(commands)).toHaveLength(0)
    expect(read(work, 'foo~HEAD')).toBe('LOCAL')
    expect(before.local).toBe('LOCAL')
    expect(trim(await git(work, ['ls-files', '-s']))).toBe(before.index)
    expect(await rev(work)).toBe(before.head)
    expect(await rev(work, 'refs/heads/main')).toBe(before.main)
    expect(await status(work)).toBe('')
    expect(exists(work, '.git/rebase-merge')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 回归：序列编辑器是 Git 写入前的最后一道文件保护。
// 钩子可以在主进程复核之后改变磁盘，也可以只创建目录内的被忽略缓存；执行时还可能
// 出现新的写入落点。编辑器必须按**执行时**重新算出的写入路径、用与主进程相同的语义
// （实际存在的文件、悬空链接、上级路径、目录内被忽略内容）再查一次。
// ---------------------------------------------------------------------------
describe('interactive rebase editor-time file protection (real Git)', () => {
  async function snapshot(work, files) {
    const contents = {}
    for (const file of files) contents[file] = fs.existsSync(path.join(work, file)) ? read(work, file) : null
    return {
      contents,
      index: trim(await git(work, ['ls-files', '-s'])),
      status: await status(work),
      head: await rev(work),
      main: await rev(work, 'refs/heads/main'),
    }
  }

  // 在仓库里装一个 pre-rebase 钩子；body 为空表示「钩子会运行但不写文件」。
  function installHook(work, body) {
    const hookPath = path.join(work, '.git', 'hooks', 'pre-rebase')
    fs.mkdirSync(path.dirname(hookPath), { recursive: true })
    fs.writeFileSync(hookPath, `#!/bin/sh\n${body}\nexit 0\n`, 'utf8')
    return hookPath
  }

  it('refuses when a hook creates an ignored cache inside a directory the rebase deletes', async () => {
    const work = await initRepo(tempWorkspace())
    // 基点跟踪普通文件 foo；当前 HEAD 已删除它，因此 foo 是写入路径（会被删除）。
    write(work, 'foo', 'tracked\n')
    write(work, 'keep.txt', 'keep\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    await git(work, ['rm', '-q', 'foo'])
    await git(work, ['commit', '-q', '-m', 'feat: delete foo'])
    const removed = await rev(work)
    // 只有目录内的缓存文件被忽略：foo 本身不匹配任何忽略规则。
    write(work, '.gitignore', 'foo/work.cache\n')
    await git(work, ['add', '.gitignore'])
    await git(work, ['commit', '-q', '-m', 'chore: ignore cache'])
    const head = await rev(work)
    expect(await status(work)).toBe('')
    // 钩子创建 foo/work.cache：foo 变成目录，缓存是被忽略的内容。
    installHook(work, "mkdir -p foo\nprintf 'CACHE' > foo/work.cache")
    const { rebase, commands } = serviceFor(work)
    const order = [
      { commit: head, action: 'pick' },
      { commit: removed, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    const before = await snapshot(work, ['foo/work.cache', 'keep.txt'])
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.ok).toBe(false)
    expect(executed.outcome).toBe('refused')
    // 目录内被忽略的缓存 → 文件保护原因。
    expect(executed.reason).toBe(REFUSED_FILES_REASON)
    // 钩子确实执行并写出了缓存，而它原样保留。
    expect(read(work, 'foo/work.cache')).toBe('CACHE')
    expect(trim(await git(work, ['ls-files', 'foo/work.cache']))).toBe('')
    expect(await rev(work)).toBe(head)
    expect(await rev(work, 'refs/heads/main')).toBe(head)
    expect(trim(await git(work, ['ls-files', '-s']))).toBe(before.index)
    // 没有进行中的变基。
    expect(exists(work, '.git/rebase-merge')).toBe(false)
    expect(exists(work, '.git/rebase-apply')).toBe(false)
    const succeeded = commands.history().filter((record) => record.argv[1] === 'rebase' && record.source === 'user' && !record.rejected && record.ok)
    expect(succeeded).toHaveLength(0)
  })

  it('checks the landing paths recomputed at execution time, not the previewed set', async () => {
    const work = await initRepo(tempWorkspace())
    // 基点有 src/a.txt；一条提交新增 src/new.txt，另一条把 src/a.txt 移到 dest/a.txt。
    write(work, 'src/a.txt', 'a\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    write(work, 'src/new.txt', 'ADDED\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: add src/new'])
    const added = await rev(work)
    fs.mkdirSync(path.join(work, 'dest'), { recursive: true })
    fs.renameSync(path.join(work, 'src', 'a.txt'), path.join(work, 'dest', 'a.txt'))
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: move src/a to dest/a'])
    const moved = await rev(work)
    write(work, '.gitignore', 'dest/new.txt\n')
    await git(work, ['add', '.gitignore'])
    await git(work, ['commit', '-q', '-m', 'chore: ignore dest/new.txt'])
    const head = await rev(work)
    expect(await status(work)).toBe('')
    // 预览时关掉目录改名检测：写入路径里没有 dest/new.txt。
    await git(work, ['config', 'merge.directoryRenames', 'false'])
    const { rebase, commands } = serviceFor(work)
    const order = [
      { commit: moved, action: 'pick' },
      { commit: added, action: 'pick' },
      { commit: head, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    // 确认前打开目录改名：执行复核会算出 dest/new.txt。
    await git(work, ['config', 'merge.directoryRenames', 'true'])
    // 钩子随后创建被忽略的 dest/new.txt。
    installHook(work, "mkdir -p dest\nprintf 'LOCAL' > dest/new.txt")
    const before = await snapshot(work, ['dest/new.txt'])
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.ok).toBe(false)
    expect(executed.outcome).toBe('refused')
    expect(executed.reason).toBe(REFUSED_FILES_REASON)
    // 编辑器检查的是最新落点，因此 LOCAL 原样保留。
    expect(read(work, 'dest/new.txt')).toBe('LOCAL')
    expect(await rev(work)).toBe(head)
    expect(trim(await git(work, ['ls-files', '-s']))).toBe(before.index)
    expect(exists(work, '.git/rebase-merge')).toBe(false)
    // Git 进程确实启动过（编辑器在其中拒绝），但没有任何一次成功改写。
    const succeeded = commands.history().filter((record) => record.argv[1] === 'rebase' && record.source === 'user' && !record.rejected && record.ok)
    expect(succeeded).toHaveLength(0)
  })

  it('does not refuse a clean repository whose paths merely match an ignore rule', async () => {
    // 对照组：同一个仓库、同一个钩子位置，但钩子不创建文件。被忽略的路径在规则里存在，
    // 磁盘上却不存在 —— check-ignore 仍会返回 0，只有真正的磁盘占用才该被拒绝。
    const work = await initRepo(tempWorkspace())
    write(work, 'foo', 'tracked\n')
    write(work, 'keep.txt', 'keep\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    await git(work, ['rm', '-q', 'foo'])
    await git(work, ['commit', '-q', '-m', 'feat: delete foo'])
    const removed = await rev(work)
    write(work, '.gitignore', 'foo/work.cache\n')
    await git(work, ['add', '.gitignore'])
    await git(work, ['commit', '-q', '-m', 'chore: ignore cache'])
    const head = await rev(work)
    const { rebase } = serviceFor(work)
    const order = [
      { commit: head, action: 'pick' },
      { commit: removed, action: 'pick' },
    ]
    // 规则匹配 foo/work.cache，但磁盘上没有它。
    expect(trim(await git(work, ['check-ignore', 'foo/work.cache']))).toBe('foo/work.cache')
    expect(fs.existsSync(path.join(work, 'foo', 'work.cache'))).toBe(false)
    // 钩子运行但不写文件。
    installHook(work, 'true')
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.ok, executed.reason).toBe(true)
    expect(executed.outcome).toBe('rebased')
    expect(await subjects(work, `${base}..HEAD`)).toEqual(['chore: ignore cache', 'feat: delete foo'])
    expect(await status(work)).toBe('')

    // 同一个仓库、同一份计划，钩子改成创建被忽略的缓存 → 拒绝并保留文件。
    // 第一次改写已经换了提交 ID，因此按当前真实范围重新取一次；顺序要真的与自然顺序
    // 不同，否则会被「计划没有任何变化」挡在前面。
    const rewritten = (await git(work, ['rev-list', '--reverse', `${base}..HEAD`])).trim().split('\n').filter(Boolean)
    expect(rewritten).toHaveLength(2)
    const retryOrder = [
      { commit: rewritten[1], action: 'pick' },
      { commit: rewritten[0], action: 'pick' },
    ]
    installHook(work, "mkdir -p foo\nprintf 'CACHE' > foo/work.cache")
    const again = await rebase.prepareRebase({ base, order: retryOrder })
    expect(again.ok, again.reason).toBe(true)
    const refused = await rebase.executeRebase({ base, order: retryOrder }, again.plan.operationId)
    expect(refused.ok).toBe(false)
    expect(refused.outcome).toBe('refused')
    expect(refused.reason).toBe(REFUSED_FILES_REASON)
    expect(read(work, 'foo/work.cache')).toBe('CACHE')
  })

  it('protects a path that contains spaces', async () => {
    // 清单按行分隔，路径里的空格不能被拆开：编辑器必须命中整条路径。
    const work = await initRepo(tempWorkspace())
    write(work, 'dir with space/old file.txt', 'tracked\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    await git(work, ['mv', 'dir with space/old file.txt', 'dir with space/new file.txt'])
    await git(work, ['commit', '-q', '-m', 'feat: rename'])
    const renamed = await rev(work)
    write(work, '.gitignore', 'dir with space/old file.txt\n')
    await git(work, ['add', '.gitignore'])
    await git(work, ['commit', '-q', '-m', 'chore: ignore'])
    const head = await rev(work)
    installHook(work, "printf 'LOCAL' > 'dir with space/old file.txt'")
    const { rebase } = serviceFor(work)
    const order = [
      { commit: head, action: 'pick' },
      { commit: renamed, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.outcome).toBe('refused')
    expect(executed.reason).toBe(REFUSED_FILES_REASON)
    expect(read(work, 'dir with space/old file.txt')).toBe('LOCAL')
    expect(await rev(work)).toBe(head)
    expect(exists(work, '.git/rebase-merge')).toBe(false)
  })

  it('handles a large plan whose paths would overflow the editor command', async () => {
    const work = await initRepo(tempWorkspace())
    // 约 330 个路径：一次提交创建 165 个文件，另一条修改其中一半并新增 165 个。
    const firstBatch = 165
    for (let index = 0; index < firstBatch; index += 1) {
      write(work, `a/deeply-nested-directory-name-${index}/file-with-a-long-name-${index}.txt`, `first ${index}\n`)
    }
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    for (let index = 0; index < firstBatch; index += 1) {
      write(work, `a/deeply-nested-directory-name-${index}/file-with-a-long-name-${index}.txt`, `second ${index}\n`)
    }
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: rewrite first batch'])
    const first = await rev(work)
    for (let index = 0; index < firstBatch; index += 1) {
      write(work, `b/deeply-nested-directory-name-${index}/file-with-a-long-name-${index}.txt`, `third ${index}\n`)
    }
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: add second batch'])
    const second = await rev(work)
    const { rebase, commands } = serviceFor(work)
    // 两条提交各自独立，交换顺序不会冲突。
    const order = [
      { commit: second, action: 'pick' },
      { commit: first, action: 'pick' },
    ]
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    // 只允许固定的四个临时文件、Git todo 路径、两个提交和分支。
    // TMP 路径在命令中出现五次，用户目录较深时整条命令本身就会超过 600 字符。
    const preview = rebase.repository.previews.get(prepared.plan.operationId)
    expect(preview, '预览记录应存在').toBeTruthy()
    const editor = preview.env.GIT_SEQUENCE_EDITOR
    const guard = preview.guard
    const expected = [
      guard.script, guard.manifest, guard.todo, path.join(work, '.git', 'rebase-merge', 'git-rebase-todo'),
      guard.refusal, second, 'main', base,
    ]
    const escapeQuote = value => value.replaceAll("'", "'\\''")
    expect(editor).toBe("sh '" + expected.map(escapeQuote).join("' '") + "' #")
    // 保留命令自身的长度上限，剔除测试机的临时目录前缀。旧实现内联了约 5 万字符。
    const portable = editor.replaceAll(escapeQuote(os.tmpdir()), '<TEMP>')
    expect(portable.length).toBeLessThan(600)
    expect(editor).not.toContain('deeply-nested-directory-name')
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    expect(executed.ok, executed.reason).toBe(true)
    expect(executed.outcome).toBe('rebased')
    // 改写结果正确：新顺序、说明与文件内容都对。
    expect(await subjects(work, `${base}..HEAD`)).toEqual(['feat: add second batch', 'feat: rewrite first batch'])
    expect(read(work, 'a/deeply-nested-directory-name-0/file-with-a-long-name-0.txt')).toBe('second 0\n')
    expect(read(work, 'b/deeply-nested-directory-name-0/file-with-a-long-name-0.txt')).toBe('third 0\n')
    expect(await status(work)).toBe('')
    expect(executedRebases(commands)).toHaveLength(1)
  }, 60_000)
})

// ---------------------------------------------------------------------------
// 回归：序列编辑器自己的输入/中间文件 I/O 失败时不能放行。
// `while … done < 缺失文件` 会安静地一次都不循环；`git check-ignore < 缺失文件` 让
// shell 返回 1，与 Git 的「没有匹配」完全一样。两种情况都必须走检查失败分支。
// ---------------------------------------------------------------------------
describe('interactive rebase editor input failures (real Git)', () => {
  async function setupHookScenario() {
    const work = await initRepo(tempWorkspace())
    write(work, 'old.txt', 'tracked\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    await git(work, ['rm', '-q', 'old.txt'])
    await git(work, ['commit', '-q', '-m', 'feat: delete old.txt'])
    const removed = await rev(work)
    write(work, '.gitignore', 'old.txt\n')
    await git(work, ['add', '.gitignore'])
    await git(work, ['commit', '-q', '-m', 'chore: ignore old.txt'])
    const head = await rev(work)
    // 钩子在编辑器之前创建被忽略的 old.txt：如果编辑器放行，Git 会删掉它。
    const hookPath = path.join(work, '.git', 'hooks', 'pre-rebase')
    fs.mkdirSync(path.dirname(hookPath), { recursive: true })
    fs.writeFileSync(hookPath, "#!/bin/sh\nprintf 'LOCAL-FROM-HOOK' > old.txt\nexit 0\n", 'utf8')
    return { work, base, head, removed, order: [{ commit: head, action: 'pick' }, { commit: removed, action: 'pick' }] }
  }

  // 在「写前校验通过、Git 启动」之间破坏编辑器的输入文件。脚本本身在执行前才生成，
  // 因此 sabotagedScript 会在脚本写好后覆盖它。
  function sabotageBeforeSpawn(rebase, sabotage, sabotagedScript) {
    const originalExecute = rebase.commands.execute.bind(rebase.commands)
    let done = false
    rebase.commands.execute = async (request) => {
      if (!done && Array.isArray(request?.argv) && request.argv[0] === 'rebase') {
        done = true
        sabotage()
      }
      return originalExecute(request)
    }
    const restore = () => { rebase.commands.execute = originalExecute }
    if (typeof sabotagedScript === 'string') {
      // 包在 writePathManifest 之后：脚本与清单都写好了，再把脚本换成改写版本。
      const originalWrite = rebase.writePathManifest.bind(rebase)
      rebase.writePathManifest = (guard, paths) => {
        const result = originalWrite(guard, paths)
        try {
          fs.writeFileSync(guard.script, sabotagedScript, 'utf8')
        } catch {
          // 写不进去时让断言失败，不掩盖问题。
        }
        return result
      }
      return () => {
        rebase.writePathManifest = originalWrite
        restore()
      }
    }
    return restore
  }

  async function assertRefusedAndIntact(work, head, executed, commands) {
    expect(executed.ok).toBe(false)
    expect(executed.outcome).toBe('refused')
    // 检查失败与文件保护、分支变化是三类不同原因。
    expect(executed.reason).toBe(REFUSED_CHECK_REASON)
    // 钩子确实创建了文件，而它原样保留。
    expect(read(work, 'old.txt')).toBe('LOCAL-FROM-HOOK')
    expect(trim(await git(work, ['ls-files', 'old.txt']))).toBe('')
    expect(await rev(work)).toBe(head)
    expect(await rev(work, 'refs/heads/main')).toBe(head)
    expect(exists(work, '.git/rebase-merge')).toBe(false)
    expect(exists(work, '.git/rebase-apply')).toBe(false)
    const succeeded = commands.history().filter((record) => record.argv[1] === 'rebase' && record.source === 'user' && !record.rejected && record.ok)
    expect(succeeded).toHaveLength(0)
  }

  it('refuses when the path manifest disappeared before the editor read it', async () => {
    const { work, base, head, order } = await setupHookScenario()
    const { rebase, commands } = serviceFor(work)
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    const preview = rebase.repository.previews.get(prepared.plan.operationId)
    expect(preview).toBeTruthy()
    const restore = sabotageBeforeSpawn(rebase, () => fs.rmSync(preview.guard.manifest, { force: true }))
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    restore()
    await assertRefusedAndIntact(work, head, executed, commands)
  })

  it('refuses when the path manifest is truncated', async () => {
    const { work, base, head, order } = await setupHookScenario()
    const { rebase, commands } = serviceFor(work)
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    const preview = rebase.repository.previews.get(prepared.plan.operationId)
    const restore = sabotageBeforeSpawn(rebase, () => {
      // 去掉结束标记：清单看起来仍是一个合法文件，只有完整性检查能发现。
      const raw = fs.readFileSync(preview.guard.manifest, 'utf8')
      const lines = raw.split('\n').filter(Boolean)
      fs.writeFileSync(preview.guard.manifest, `${lines[0]}\n`, 'utf8')
    })
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    restore()
    await assertRefusedAndIntact(work, head, executed, commands)
  })

  it('refuses when an intermediate scratch file cannot be created', async () => {
    const { work, base, head, order } = await setupHookScenario()
    const { rebase, commands } = serviceFor(work)
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    const preview = rebase.repository.previews.get(prepared.plan.operationId)
    const restore = sabotageBeforeSpawn(rebase, () => {
      // 让中间文件的位置被一个目录占住：创建/追加都会失败。
      fs.mkdirSync(`${preview.guard.manifest}.existing`, { recursive: true })
    })
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    restore()
    await assertRefusedAndIntact(work, head, executed, commands)
  })

  it('distinguishes a shell input failure from Git returning 1', async () => {
    // 关键歧义：`git check-ignore --stdin -q < <打不开的输入>` 时，返回 1 的是 **shell**
    // 而不是 Git，与 Git 的「没有匹配」完全一样。这里先用真实 Git 证明两种情况下
    // Git 自己的退出码都是 1，因此编辑器不能只看这个数字。
    const probe = tempWorkspace()
    const repo = path.join(probe, 'repo')
    fs.mkdirSync(repo, { recursive: true })
    await git(repo, ['init', '-q', '-b', 'main'])
    await git(repo, ['config', 'user.name', 'Probe'])
    await git(repo, ['config', 'user.email', 'probe@test.local'])
    write(repo, 'keep.txt', 'keep\n')
    await git(repo, ['add', '-A'])
    await git(repo, ['commit', '-q', '-m', 'base'])
    // Git 自己的「没有匹配」。
    const noMatch = path.join(probe, 'no-match.txt')
    fs.writeFileSync(noMatch, 'keep.txt\n', 'utf8')
    const clean = await commandsFor().run({
      argv: ['check-ignore', '--stdin', '-q'],
      intent: 'Probe check-ignore',
      source: 'background',
      cwd: repo,
      input: 'keep.txt\n',
    })
    expect(clean.ok).toBe(false)
    expect(clean.exitCode).toBe(1)
    // shell 打不开输入文件时同样看到 1：这条命令在 Git 之外就失败了。
    const shell = await commandsFor().run({
      argv: ['-c', 'git check-ignore --stdin -q < "/nonexistent/input"'],
      intent: 'Probe shell redirect failure',
      source: 'background',
      cwd: repo,
    })
    expect(shell.ok).toBe(false)
    expect(shell.exitCode).toBe(1)

    // 删除已成功生成的候选文件，直接触发查询的输入重定向失败。
    const { work, base, head, order } = await setupHookScenario()
    const { rebase, commands } = serviceFor(work)
    const prepared = await rebase.prepareRebase({ base, order })
    expect(prepared.ok, prepared.reason).toBe(true)
    const originalScript = rebaseGuardScript()
    const query = /^( *)(?:git check-ignore --stdin -q|check_ignored) < "\$existing"$/m
    const sabotagedScript = originalScript.replace(query, '$1rm -f "$existing"\n$&')
    expect(sabotagedScript).not.toBe(originalScript)
    const restore = sabotageBeforeSpawn(rebase, () => {}, sabotagedScript)
    const executed = await rebase.executeRebase({ base, order }, prepared.plan.operationId)
    restore()
    await assertRefusedAndIntact(work, head, executed, commands)
  })
})
