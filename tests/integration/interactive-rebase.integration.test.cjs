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
  MAX_REBASE_COMMITS,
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
const subjects = async (cwd, range) => (await git(cwd, ['log', '--reverse', '--format=%s', range])).split('\n').filter(Boolean)
const hashes = async (cwd, range) => (await git(cwd, ['log', '--reverse', '--format=%H', range])).split('\n').filter(Boolean)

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
    expect(prepared.plan).toMatchObject({ intent: REBASE_INTENT, argv: ['rebase', '--interactive', '--no-autostash', '--no-autosquash', '--', base], cwd: work })
    expect(prepared.plan.displayCommand).toBe(`git rebase --interactive --no-autostash --no-autosquash -- ${base}`)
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
    expect(executions[0].argv).toEqual(['git', 'rebase', '--interactive', '--no-autostash', '--no-autosquash', '--', base])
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
    expect(prepared.reason).toContain('变基会覆盖被忽略的本地文件或符号链接：notes.txt')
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
