const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')
const { MergeService } = require('../../electron/merge-service.cjs')

// v0.6.11 PR 2「合并与冲突」的真实 Git 验收：合并、继续、中止与合并工具都以临时仓库里
// 实际发生的 Git 状态为准。界面拿到的每个事实（HEAD、索引、MERGE_HEAD、提交父关系）
// 都在这里用独立读取核对一次。
let workspace
afterEach(() => {
  if (workspace) fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  workspace = null
})

function tempWorkspace() {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-merge-'))
  return workspace
}

const commandsFor = () => new GitCommandService()
const runGit = (cwd, argv) => commandsFor().run({ argv, intent: 'Fixture', source: 'background', cwd })
async function git(cwd, argv) {
  const record = await runGit(cwd, argv)
  expect(record.ok, `${argv.join(' ')}: ${record.stderr}`).toBe(true)
  return record.stdout
}
async function gitFails(cwd, argv) {
  const record = await runGit(cwd, argv)
  expect(record.ok, `${argv.join(' ')} 应当失败`).toBe(false)
  return record
}
const trim = (value) => String(value || '').trim()
const write = (root, relative, content) => {
  const target = path.join(root, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, 'utf8')
}

// 每个用例都从一个真实仓库开始：base 提交 + topic 分支。`conflicting` 决定 topic 与 main
// 是否改同一个文件（产生冲突），`cleanBranch` 另建一条不冲突的分支用于快进与合并提交。
async function setup({ conflicting = false, files = ['shared.txt'] } = {}) {
  tempWorkspace()
  const work = path.join(workspace, 'work')
  fs.mkdirSync(work)
  await git(work, ['init', '-b', 'main'])
  await git(work, ['config', 'user.name', 'Merge Fixture'])
  await git(work, ['config', 'user.email', 'merge@test.local'])
  // 行尾与编辑器都固定住：合并绝不能因为本机配置而启动编辑器。
  await git(work, ['config', 'core.autocrlf', 'false'])
  await git(work, ['config', 'core.editor', 'gitglass-editor-must-not-run'])
  await git(work, ['config', 'commit.gpgsign', 'false'])
  for (const file of files) write(work, file, 'base\n')
  await git(work, ['add', '-A'])
  await git(work, ['commit', '-q', '-m', 'chore: base'])
  const base = trim(await git(work, ['rev-parse', 'HEAD']))

  await git(work, ['switch', '-q', '-c', 'topic'])
  for (const file of files) write(work, file, 'topic\n')
  await git(work, ['commit', '-q', '-am', 'feat: topic'])
  const topic = trim(await git(work, ['rev-parse', 'HEAD']))
  await git(work, ['switch', '-q', 'main'])
  if (conflicting) {
    for (const file of files) write(work, file, 'main\n')
    await git(work, ['commit', '-q', '-am', 'feat: main'])
  }
  const main = trim(await git(work, ['rev-parse', 'HEAD']))

  const commands = new GitCommandService()
  const current = { root: work }
  const repository = new RepositoryService(commands, () => current.root)
  const merge = new MergeService(repository)
  return { work, base, topic, main, commands, repository, merge, current }
}

// 不冲突的第二条分支：`git switch -c side main` + 一个新文件 + 一个提交。
async function sideBranch(work, name = 'side', content = 'side\n') {
  await git(work, ['switch', '-q', '-c', name, 'main'])
  write(work, `${name}.txt`, content)
  await git(work, ['add', '-A'])
  await git(work, ['commit', '-q', '-m', `feat: ${name}`])
  const head = trim(await git(work, ['rev-parse', 'HEAD']))
  await git(work, ['switch', '-q', 'main'])
  return head
}

const userMergeRecords = (commands) => commands.history().filter((record) => record.argv[1] === 'merge' && record.source === 'user' && !record.rejected)
const userRecords = (commands, intent) => commands.history().filter((record) => record.intent === intent && record.source === 'user')

describe('v0.6.11 merge plans (real Git)', () => {
  it('fast-forwards, and never launches a configured editor', async () => {
    const { work, merge, commands, main } = await setup()
    const side = await sideBranch(work)
    const prepared = await merge.prepareMerge({ ref: 'refs/heads/side' })
    expect(prepared.ok).toBe(true)
    expect(prepared.plan.argv).toEqual(['merge', '--no-edit', '--no-overwrite-ignore', '--', 'refs/heads/side'])
    expect(prepared.preview).toMatchObject({ branch: 'main', head: main, target: side })

    const executed = await merge.executeMerge({ ref: 'refs/heads/side' }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: true, outcome: 'fast-forward', reason: '' })
    expect(trim(await git(work, ['rev-parse', 'HEAD']))).toBe(side)
    // core.editor 指向一个不存在的命令：真启动编辑器，合并必然失败。
    expect(executed.execution.ok).toBe(true)
    expect(executed.execution.stderr).not.toContain('editor')
    expect(userMergeRecords(commands)).toHaveLength(1)
    expect(userMergeRecords(commands)[0].argv).toEqual(['git', 'merge', '--no-edit', '--no-overwrite-ignore', '--', 'refs/heads/side'])
    expect(executed.conflicts).toMatchObject({ unmergedCount: 0, mergeInProgress: false })
  })

  it('refuses to let a fast-forward merge replace an ignored local file', async () => {
    // 独立 fixture：.gitignore 就在 base 提交里，topic 只比 main 多一个提交，所以这是一次
    // 真正的快进合并。main 的工作区里有一个被忽略的同名本地文件：它从未被提交、
    // `git status` 也看不见它，因此「工作区干净」这一条检查挡不住覆盖 ——
    // 只有 Git 的 --no-overwrite-ignore 挡得住。
    tempWorkspace()
    const work = path.join(workspace, 'work')
    fs.mkdirSync(work)
    await git(work, ['init', '-b', 'main'])
    await git(work, ['config', 'user.name', 'Merge Fixture'])
    await git(work, ['config', 'user.email', 'merge@test.local'])
    await git(work, ['config', 'core.autocrlf', 'false'])
    await git(work, ['config', 'core.editor', 'gitglass-editor-must-not-run'])
    await git(work, ['config', 'commit.gpgsign', 'false'])
    write(work, '.gitignore', 'ignored.txt\n')
    write(work, 'kept.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const mainHead = trim(await git(work, ['rev-parse', 'HEAD']))
    await git(work, ['switch', '-q', '-c', 'topic'])
    write(work, 'ignored.txt', 'tracked on topic\n')
    await git(work, ['add', '-f', 'ignored.txt'])
    await git(work, ['commit', '-q', '-m', 'feat: topic tracks the ignored file'])
    await git(work, ['switch', '-q', 'main'])
    write(work, 'ignored.txt', 'local scratch\n')

    const merge = new MergeService(new RepositoryService(commandsFor(), () => work))
    // 被忽略的未跟踪文件不会让工作区变「脏」：合并计划因此是允许的。
    expect(trim(await git(work, ['status', '--porcelain']))).toBe('')
    const prepared = await merge.prepareMerge({ ref: 'refs/heads/topic' })
    expect(prepared.ok, prepared.reason).toBe(true)
    expect(prepared.plan.argv).toContain('--no-overwrite-ignore')

    const executed = await merge.executeMerge({ ref: 'refs/heads/topic' }, prepared.plan.operationId)
    expect(executed.outcome).toBe('failed')
    expect(executed.execution.ok).toBe(false)
    // HEAD 没有动，本地文件一字未改，Git 的原始说明留在账本里。
    expect(trim(await git(work, ['rev-parse', 'HEAD']))).toBe(mainHead)
    expect(fs.readFileSync(path.join(work, 'ignored.txt'), 'utf8')).toBe('local scratch\n')
    expect(executed.execution.stderr).toContain('ignored.txt')

    // 孪生仓库里用 Git 的默认参数跑同一次快进合并：默认的 --overwrite-ignore 会静默覆盖
    // 那个文件并推进 HEAD。这条对比证明上面的拒绝来自我们固定的开关，而不是环境巧合。
    const twin = path.join(workspace, 'twin-ignore')
    fs.cpSync(work, twin, { recursive: true })
    await git(twin, ['merge', '--no-edit', '--', 'refs/heads/topic'])
    expect(fs.readFileSync(path.join(twin, 'ignored.txt'), 'utf8')).toBe('tracked on topic\n')
    expect(trim(await git(twin, ['rev-parse', 'HEAD']))).not.toBe(mainHead)
  })

  it('creates a real merge commit whose message is the one Git writes itself', async () => {
    const { work, merge, base } = await setup()
    const side = await sideBranch(work)
    // 让 main 与 side 分叉，从而必须生成合并提交。
    write(work, 'main-only.txt', 'main only\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: main only'])
    const mainHead = trim(await git(work, ['rev-parse', 'HEAD']))
    const prepared = await merge.prepareMerge({ ref: 'refs/heads/side' })
    const executed = await merge.executeMerge({ ref: 'refs/heads/side' }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: true, outcome: 'merged' })
    const parents = trim(await git(work, ['rev-list', '--parents', '-n', '1', 'HEAD'])).split(/\s+/)
    expect(parents).toHaveLength(3)
    expect(parents[1]).toBe(mainHead)
    expect(parents[2]).toBe(side)
    expect(parents[0]).not.toBe(base)

    // 同一个合并在一个孪生仓库里由 Git 自己完成：两者的提交说明必须逐字相同，
    // 说明我们没有自己拼一段文案塞给 Git。
    const twin = path.join(workspace, 'twin')
    fs.mkdirSync(twin)
    await git(twin, ['init', '-q', '-b', 'main'])
    await git(twin, ['config', 'user.name', 'Merge Fixture'])
    await git(twin, ['config', 'user.email', 'merge@test.local'])
    await git(twin, ['config', 'core.autocrlf', 'false'])
    await git(twin, ['config', 'core.editor', 'gitglass-editor-must-not-run'])
    write(twin, 'shared.txt', 'base\n')
    await git(twin, ['add', '-A'])
    await git(twin, ['commit', '-q', '-m', 'chore: base'])
    await git(twin, ['switch', '-q', '-c', 'side'])
    write(twin, 'side.txt', 'side\n')
    await git(twin, ['add', '-A'])
    await git(twin, ['commit', '-q', '-m', 'feat: side'])
    await git(twin, ['switch', '-q', 'main'])
    write(twin, 'main-only.txt', 'main only\n')
    await git(twin, ['add', '-A'])
    await git(twin, ['commit', '-q', '-m', 'feat: main only'])
    await git(twin, ['merge', '--no-edit', '--', 'refs/heads/side'])

    const ours = trim(await git(work, ['log', '-1', '--pretty=%s']))
    const gits = trim(await git(twin, ['log', '-1', '--pretty=%s']))
    expect(ours).toBe(gits)
    expect(ours.startsWith('Merge branch ')).toBe(true)
  })

  it('reports the real index when the merge conflicts', async () => {
    const { work, merge } = await setup({ conflicting: true })
    const prepared = await merge.prepareMerge({ ref: 'refs/heads/topic' })
    expect(prepared.ok).toBe(true)
    const executed = await merge.executeMerge({ ref: 'refs/heads/topic' }, prepared.plan.operationId)
    expect(executed.ok).toBe(false)
    expect(executed).toMatchObject({ outcome: 'conflict', blocked: false })
    expect(executed.reason).toContain('冲突面板')
    expect(executed.conflicts).toMatchObject({ ok: true, unmergedCount: 1, mergeInProgress: true, operation: 'merge' })
    expect(executed.conflicts.files[0]).toMatchObject({ path: 'shared.txt', code: 'UU' })
    expect(executed.conflicts.availability).toEqual({ continue: false, abort: true, mergetool: true })
    // 界面拿到的未合并列表与 Git 自己的索引一致。
    expect(trim(await git(work, ['diff', '--name-only', '--diff-filter=U']))).toBe('shared.txt')
    expect(await git(work, ['status', '--porcelain=v1'])).toContain('UU shared.txt')
  })

  it('covers already-up-to-date without touching HEAD', async () => {
    const { work, merge } = await setup()
    // main 先往前走一个提交，再把它的父提交做成一条分支：合并它只能是「已是最新」。
    write(work, 'main-only.txt', 'main only\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: main only'])
    const main = trim(await git(work, ['rev-parse', 'HEAD']))
    const ancestor = trim(await git(work, ['rev-parse', 'HEAD~1']))
    await git(work, ['update-ref', 'refs/heads/ancestor', ancestor])
    const prepared = await merge.prepareMerge({ ref: 'refs/heads/ancestor' })
    const executed = await merge.executeMerge({ ref: 'refs/heads/ancestor' }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: true, outcome: 'up-to-date', reason: '' })
    expect(trim(await git(work, ['rev-parse', 'HEAD']))).toBe(main)
    expect(executed.execution.ok).toBe(true)
  })

  it('refuses to plan from a dirty worktree or while another operation is in progress', async () => {
    const { work, merge } = await setup({ conflicting: true })
    write(work, 'dirty.txt', 'dirty\n')
    const dirty = await merge.prepareMerge({ ref: 'refs/heads/topic' })
    expect(dirty).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(dirty.reason).toContain('未提交的变更')
    fs.rmSync(path.join(work, 'dirty.txt'))

    // 真变基冲突：索引有冲突、rebase-merge 存在，合并入口必须让它先被处理。
    await git(work, ['switch', '-q', 'topic'])
    const rebased = await gitFails(work, ['rebase', 'main'])
    expect(rebased.stdout + rebased.stderr).toContain('CONFLICT')
    const state = await merge.conflicts()
    expect(state.operation).toBe('rebase')
    expect(state.mergeInProgress).toBe(false)
    const duringRebase = await merge.prepareMerge({ ref: 'refs/heads/main' })
    expect(duringRebase).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(duringRebase.reason).toContain('变基')
    await git(work, ['rebase', '--abort'])

    // 合并在进行中：未合并索引非空，入口同样被拒绝。
    await git(work, ['switch', '-q', 'main'])
    const prepared = await merge.prepareMerge({ ref: 'refs/heads/topic' })
    await merge.executeMerge({ ref: 'refs/heads/topic' }, prepared.plan.operationId)
    const duringMerge = await merge.prepareMerge({ ref: 'refs/heads/main' })
    expect(duringMerge.ok).toBe(false)
    expect(duringMerge.reason).toContain('合并')
  })

  it('expires the reviewed plan when the ref moves, the worktree changes or the repository switches', async () => {
    const moved = await setup()
    const movedPlan = await moved.merge.prepareMerge({ ref: 'refs/heads/topic' })
    // 预览后引用移动：分支上多了一个提交（main 的 HEAD 不变）。
    await git(moved.work, ['switch', '-q', 'topic'])
    write(moved.work, 'later.txt', 'later\n')
    await git(moved.work, ['add', '-A'])
    await git(moved.work, ['commit', '-q', '-m', 'feat: later'])
    await git(moved.work, ['switch', '-q', 'main'])
    const stale = await moved.merge.executeMerge({ ref: 'refs/heads/topic' }, movedPlan.plan.operationId)
    expect(stale).toMatchObject({ ok: false, blocked: true })
    expect(stale.reason).toContain('引用在预览后移动')
    expect(stale.record).toMatchObject({ rejected: true, intent: 'Merge branch', displayCommand: '本地校验拒绝，未执行 Git 命令' })
    expect(userMergeRecords(moved.commands)).toHaveLength(0)

    // 预览后工作区出现改动：同样拒绝执行。
    const dirtyPlan = await moved.merge.prepareMerge({ ref: 'refs/heads/topic' })
    write(moved.work, 'dirty-again.txt', 'dirty\n')
    const dirtyExecution = await moved.merge.executeMerge({ ref: 'refs/heads/topic' }, dirtyPlan.plan.operationId)
    expect(dirtyExecution.reason).toContain('工作区')
    expect(userMergeRecords(moved.commands)).toHaveLength(0)
    fs.rmSync(path.join(moved.work, 'dirty-again.txt'))

    // 预览后切库：同一份预览不能再用于别的仓库。
    const switched = await setup()
    const plan = await switched.merge.prepareMerge({ ref: 'refs/heads/topic' })
    switched.current.root = moved.work
    const crossRepo = await switched.merge.executeMerge({ ref: 'refs/heads/topic' }, plan.plan.operationId)
    expect(crossRepo.ok).toBe(false)
    expect(crossRepo.reason).toContain('切换了仓库')
    expect(userMergeRecords(switched.commands)).toHaveLength(0)

    switched.current.root = switched.work
    const fresh = await switched.merge.prepareMerge({ ref: 'refs/heads/topic' })
    expect(fresh.ok, fresh.reason).toBe(true)
    const readState = switched.repository.state.bind(switched.repository)
    vi.spyOn(switched.repository, 'state').mockImplementationOnce(async (cwd) => {
      const state = await readState(cwd)
      switched.current.root = moved.work
      return state
    })
    const raced = await switched.merge.executeMerge({ ref: 'refs/heads/topic' }, fresh.plan.operationId)
    expect(raced).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(raced.reason).toContain('切换了仓库')
    expect(userMergeRecords(switched.commands)).toHaveLength(0)
  }, 60_000)

  it('never runs a merge on preview alone, and refuses a repeated confirmation', async () => {
    const { work, merge, commands, main } = await setup()
    const side = await sideBranch(work)
    const prepared = await merge.prepareMerge({ ref: 'refs/heads/side' })
    expect(prepared.preview).toMatchObject({ branch: 'main', head: main, target: side })
    // 只预览（界面上的「取消」）：没有任何用户命令，HEAD 不动。
    expect(userMergeRecords(commands)).toHaveLength(0)
    expect(trim(await git(work, ['rev-parse', 'HEAD']))).toBe(main)

    const first = await merge.executeMerge({ ref: 'refs/heads/side' }, prepared.plan.operationId)
    expect(first.ok).toBe(true)
    const repeated = await merge.executeMerge({ ref: 'refs/heads/side' }, prepared.plan.operationId)
    expect(repeated).toMatchObject({ ok: false, blocked: true })
    expect(repeated.reason).toContain('预览已过期')
    expect(userMergeRecords(commands)).toHaveLength(1)

    // 预览与执行的目标对不上时也不执行。
    const another = await merge.prepareMerge({ ref: 'refs/heads/side' })
    const mismatched = await merge.executeMerge({ ref: 'refs/heads/main' }, another.plan.operationId)
    expect(mismatched.ok).toBe(false)
    expect(mismatched.reason).toContain('重新预览')
    expect(userMergeRecords(commands)).toHaveLength(1)
  })

  it('identifies conflicts created outside the app and merges a tag by full ref', async () => {
    const { work, merge, commands } = await setup({ conflicting: true })
    // 外部（终端）制造的冲突：GitGlass 只做读取。
    await gitFails(work, ['merge', '--no-edit', '--', 'refs/heads/topic'])
    const external = await merge.conflicts()
    expect(external).toMatchObject({ ok: true, unmergedCount: 1, mergeInProgress: true, operation: 'merge' })
    expect(external.files[0]).toMatchObject({ path: 'shared.txt', code: 'UU' })
    expect(userMergeRecords(commands)).toHaveLength(0)
    expect(commands.history().filter((record) => record.source === 'user')).toHaveLength(0)

    await git(work, ['merge', '--abort'])
    // 附注标签同样按完整引用合并：`^{commit}` 会把它剥到真实提交。
    await git(work, ['tag', '-a', 'v1', '-m', 'tag v1', 'main~1'])
    const tagCommit = trim(await git(work, ['rev-parse', 'v1^{commit}']))
    const headBefore = trim(await git(work, ['rev-parse', 'HEAD']))
    const prepared = await merge.prepareMerge({ ref: 'refs/tags/v1' })
    expect(prepared.ok).toBe(true)
    expect(prepared.preview.target).toBe(tagCommit)
    expect(prepared.plan.argv).toEqual(['merge', '--no-edit', '--no-overwrite-ignore', '--', 'refs/tags/v1'])
    const executed = await merge.executeMerge({ ref: 'refs/tags/v1' }, prepared.plan.operationId)
    // main~1 是 main 的祖先：这次合并必须如实报「已是最新」，HEAD 不动。
    expect(executed).toMatchObject({ ok: true, outcome: 'up-to-date' })
    expect(trim(await git(work, ['rev-parse', 'HEAD']))).toBe(headBefore)
  })

  it('merges a remote-tracking branch by its full ref', async () => {
    const { work, merge, topic } = await setup()
    await git(work, ['update-ref', 'refs/remotes/origin/topic', topic])
    const prepared = await merge.prepareMerge({ ref: 'refs/remotes/origin/topic' })
    expect(prepared.ok).toBe(true)
    const executed = await merge.executeMerge({ ref: 'refs/remotes/origin/topic' }, prepared.plan.operationId)
    expect(executed.ok).toBe(true)
    expect(trim(await git(work, ['rev-parse', 'HEAD']))).toBe(topic)
  })
})

describe('v0.6.11 conflicts without MERGE_HEAD (real Git)', () => {
  it('shows a stash-apply conflict but offers no continue or abort', async () => {
    const { work, merge, commands } = await setup()
    // 构造 stash apply 冲突：stash 里的改动与当前提交改同一个文件。
    write(work, 'shared.txt', 'stashed\n')
    await git(work, ['add', 'shared.txt'])
    await git(work, ['stash', 'push', '-q', '-m', 'stashed change'])
    write(work, 'shared.txt', 'committed\n')
    await git(work, ['commit', '-q', '-am', 'feat: committed change'])
    const applied = await gitFails(work, ['stash', 'apply'])
    expect(applied.stdout + applied.stderr).toContain('CONFLICT')

    const view = await merge.conflicts()
    expect(view).toMatchObject({ ok: true, unmergedCount: 1, mergeInProgress: false, operation: null })
    expect(view.files[0]).toMatchObject({ path: 'shared.txt', code: 'UU' })
    expect(view.availability).toEqual({ continue: false, abort: false, mergetool: true })
    // 冲突视图与谁制造冲突无关：stash 条目仍然在，冲突文件照样列出来。
    expect(trim(await git(work, ['stash', 'list']))).toContain('stashed change')

    const continued = await merge.continueMerge()
    expect(continued).toMatchObject({ ok: false, blocked: true })
    expect(continued.reason).toContain('没有进行中的合并')
    const aborted = await merge.prepareAbort()
    expect(aborted).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(userRecords(commands, 'Continue merge')).toHaveLength(0)
  })
})

describe('v0.6.11 continue and abort (real Git)', () => {
  it('continues only after every conflict is resolved and staged, reusing Git\'s merge message', async () => {
    const { work, merge, commands } = await setup({ conflicting: true, files: ['shared.txt', 'second.txt'] })
    const prepared = await merge.prepareMerge({ ref: 'refs/heads/topic' })
    const conflicted = await merge.executeMerge({ ref: 'refs/heads/topic' }, prepared.plan.operationId)
    expect(conflicted.conflicts.unmergedCount).toBe(2)
    // Git 自己写下的合并提交说明：继续合并必须原样复用它。
    const mergeMessage = trim(fs.readFileSync(path.join(work, '.git', 'MERGE_MSG'), 'utf8')).split(/\r?\n/)[0]
    expect(mergeMessage).toBe("Merge branch 'refs/heads/topic'")

    // 只解决一个文件：仍然不能继续。
    write(work, 'shared.txt', 'resolved\n')
    await git(work, ['add', '--', 'shared.txt'])
    const partial = await merge.continueMerge()
    expect(partial).toMatchObject({ ok: false, blocked: true })
    expect(partial.reason).toContain('未解决的冲突')
    expect(partial.record).toMatchObject({ rejected: true })
    expect(userRecords(commands, 'Continue merge')).toHaveLength(0)

    // 全部解决并暂存后才可以继续。
    write(work, 'second.txt', 'resolved too\n')
    await git(work, ['add', '--', 'second.txt'])
    const before = trim(await git(work, ['rev-parse', 'HEAD']))
    const continued = await merge.continueMerge()
    expect(continued).toMatchObject({ ok: true, blocked: false, reason: '' })
    const parents = trim(await git(work, ['rev-list', '--parents', '-n', '1', 'HEAD'])).split(/\s+/)
    expect(parents).toHaveLength(3)
    expect(parents[1]).toBe(before)
    const message = trim(await git(work, ['log', '-1', '--pretty=%B']))
    expect(message).toBe(mergeMessage)
    expect(message.startsWith('Merge branch ')).toBe(true)
    // `--no-edit` 默认按 cleanup=whitespace 处理，会把 MERGE_MSG 里的注释行写进提交；
    // 固定 argv 里的 `--cleanup=strip` 才是「编辑器里保存」的那种结果。
    expect(message).not.toContain('#')
    // 继续合并也是一条用户操作（argv 是固定的 commit --no-edit --cleanup=strip）。
    const recorded = userRecords(commands, 'Continue merge')
    expect(recorded).toHaveLength(1)
    expect(recorded[0].argv).toEqual(['git', 'commit', '--no-edit', '--cleanup=strip'])
    expect(continued.conflicts).toMatchObject({ unmergedCount: 0, mergeInProgress: false, operation: null })
    expect(continued.state.files).toEqual([])
    expect(userMergeRecords(commands)).toHaveLength(1)
  })

  it('aborts back to the real pre-merge state after an explicit preview', async () => {
    const { work, merge, commands } = await setup({ conflicting: true })
    const headBefore = trim(await git(work, ['rev-parse', 'HEAD']))
    const statusBefore = await git(work, ['status', '--porcelain=v1'])
    const contentBefore = fs.readFileSync(path.join(work, 'shared.txt'), 'utf8')

    const prepared = await merge.prepareMerge({ ref: 'refs/heads/topic' })
    await merge.executeMerge({ ref: 'refs/heads/topic' }, prepared.plan.operationId)

    const abortPreview = await merge.prepareAbort()
    expect(abortPreview.ok).toBe(true)
    expect(abortPreview.plan.argv).toEqual(['merge', '--abort'])
    expect(abortPreview.preview).toMatchObject({ branch: 'main', head: headBefore, unmergedCount: 1 })
    expect(abortPreview.preview.mergeHead).toBe(trim(await git(work, ['rev-parse', 'MERGE_HEAD'])))

    const aborted = await merge.executeAbort(abortPreview.plan.operationId)
    expect(aborted).toMatchObject({ ok: true, reason: '' })
    expect(trim(await git(work, ['rev-parse', 'HEAD']))).toBe(headBefore)
    expect(await git(work, ['status', '--porcelain=v1'])).toBe(statusBefore)
    expect(fs.readFileSync(path.join(work, 'shared.txt'), 'utf8')).toBe(contentBefore)
    expect(fs.existsSync(path.join(work, '.git', 'MERGE_HEAD'))).toBe(false)
    expect(aborted.conflicts).toMatchObject({ unmergedCount: 0, mergeInProgress: false, operation: null })
    expect(userRecords(commands, 'Abort merge')).toHaveLength(1)
    // 预览一次有效：重复确认不会执行第二遍。
    const repeated = await merge.executeAbort(abortPreview.plan.operationId)
    expect(repeated.reason).toContain('预览已过期')
    expect(userRecords(commands, 'Abort merge')).toHaveLength(1)
  })

  it('keeps abort, continue and merge tools in the reviewed repository during a switch', async () => {
    const { work, merge, current, repository, commands } = await setup({ conflicting: true })
    const prepared = await merge.prepareMerge({ ref: 'refs/heads/topic' })
    await merge.executeMerge({ ref: 'refs/heads/topic' }, prepared.plan.operationId)
    const headBefore = trim(await git(work, ['rev-parse', 'HEAD']))
    const mergeHead = trim(await git(work, ['rev-parse', 'MERGE_HEAD']))

    // 第二个克隆：同一个提交、同一个分支名、同一个待合并提交 —— 合并目标一模一样，
    // 与 A 的唯一区别是仓库路径。这正是「在 A 里预览、切到 B 再确认」的场景。
    const clone = path.join(workspace, 'clone-b')
    // `-c core.autocrlf=false` 也管住 clone 自己那次检出：换行若被本机默认改写成 CRLF，
    // 再去设置 autocrlf=false 会让每个文本文件都显示为已修改，克隆就不是干净工作区了。
    await git(workspace, ['-c', 'core.autocrlf=false', 'clone', '-q', work, clone])
    await git(clone, ['config', 'user.name', 'Merge Fixture'])
    await git(clone, ['config', 'user.email', 'merge@test.local'])
    await git(clone, ['config', 'core.autocrlf', 'false'])
    await git(clone, ['config', 'core.editor', 'gitglass-editor-must-not-run'])
    await git(clone, ['branch', 'topic', 'origin/topic'])
    const cloneMerge = new MergeService(new RepositoryService(commandsFor(), () => clone))
    const clonePlan = await cloneMerge.prepareMerge({ ref: 'refs/heads/topic' })
    expect(clonePlan.ok, clonePlan.reason).toBe(true)
    expect(await cloneMerge.executeMerge({ ref: 'refs/heads/topic' }, clonePlan.plan.operationId)).toMatchObject({ outcome: 'conflict' })
    // 两个克隆此刻在分支、HEAD 与 MERGE_HEAD 上完全一致。
    expect(trim(await git(clone, ['rev-parse', 'HEAD']))).toBe(headBefore)
    expect(trim(await git(clone, ['rev-parse', 'MERGE_HEAD']))).toBe(mergeHead)

    const abortPreview = await merge.prepareAbort()
    expect(abortPreview.ok).toBe(true)
    expect(abortPreview.preview).toMatchObject({ branch: 'main', head: headBefore, mergeHead })

    // 切库：同一个 service，仓库路径现在指向 B。
    current.root = clone
    const refused = await merge.executeAbort(abortPreview.plan.operationId)
    expect(refused).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(refused.reason).toContain('切换了仓库')
    expect(refused.record).toMatchObject({ rejected: true, displayCommand: '本地校验拒绝，未执行 Git 命令' })
    // B 的合并没有被中止，A 的也没有。
    expect(trim(await git(clone, ['rev-parse', 'MERGE_HEAD']))).toBe(mergeHead)
    expect(trim(await git(clone, ['diff', '--name-only', '--diff-filter=U']))).toBe('shared.txt')
    expect(trim(await git(work, ['rev-parse', 'MERGE_HEAD']))).toBe(mergeHead)
    // 被拒绝的确认也用掉了这次预览。
    expect((await merge.executeAbort(abortPreview.plan.operationId)).reason).toContain('预览已过期')

    current.root = work
    const fresh = await merge.prepareAbort()
    expect(fresh.ok, fresh.reason).toBe(true)
    const workIndex = await git(work, ['ls-files', '-u', '-z'])
    const cloneIndex = await git(clone, ['ls-files', '-u', '-z'])
    const readState = repository.state.bind(repository)
    const stateRead = vi.spyOn(repository, 'state').mockImplementationOnce(async (cwd) => {
      const state = await readState(cwd)
      current.root = clone
      return state
    })
    try {
      const raced = await merge.executeAbort(fresh.plan.operationId)
      expect(raced).toMatchObject({ ok: false, blocked: true, execution: null })
      expect(raced.reason).toContain('切换了仓库')
    } finally {
      stateRead.mockRestore()
    }
    expect(trim(await git(work, ['rev-parse', 'MERGE_HEAD']))).toBe(mergeHead)
    expect(trim(await git(clone, ['rev-parse', 'MERGE_HEAD']))).toBe(mergeHead)
    expect(await git(work, ['ls-files', '-u', '-z'])).toBe(workIndex)
    expect(await git(clone, ['ls-files', '-u', '-z'])).toBe(cloneIndex)
    expect(userRecords(commands, 'Abort merge').filter((record) => !record.rejected)).toHaveLength(0)

    current.root = work
    const request = { path: 'shared.txt' }
    const tool = await merge.prepareMergetool(request)
    expect(tool.ok, tool.reason).toBe(true)
    const readIndex = merge.unmergedIndex.bind(merge)
    const indexRead = vi.spyOn(merge, 'unmergedIndex')
    const switchAfterIndex = async (cwd) => {
      const index = await readIndex(cwd)
      current.root = clone
      return index
    }
    try {
      indexRead.mockImplementationOnce(switchAfterIndex)
      expect(await merge.executeMergetool(request, tool.plan.operationId)).toMatchObject({ ok: false, blocked: true, execution: null })
      expect(userRecords(commands, 'Run merge tool')).toHaveLength(0)
      expect(await git(work, ['ls-files', '-u', '-z'])).toBe(workIndex)
      expect(await git(clone, ['ls-files', '-u', '-z'])).toBe(cloneIndex)

      // A 已解决冲突，B 也具备提交条件。切库不能把继续操作变成 B 上的新提交。
      for (const repo of [work, clone]) {
        write(repo, 'shared.txt', 'resolved\n')
        await git(repo, ['add', '--', 'shared.txt'])
      }
      current.root = work
      indexRead.mockImplementationOnce(switchAfterIndex)
      expect(await merge.continueMerge()).toMatchObject({ ok: false, blocked: true, execution: null })
      expect(userRecords(commands, 'Continue merge')).toHaveLength(0)
      for (const repo of [work, clone]) {
        expect(trim(await git(repo, ['rev-parse', 'HEAD']))).toBe(headBefore)
        expect(trim(await git(repo, ['rev-parse', 'MERGE_HEAD']))).toBe(mergeHead)
      }
    } finally {
      indexRead.mockRestore()
    }
  }, 60_000)

  it('expires an abort preview when the branch, HEAD or the merge itself moved', async () => {
    const { work, merge, commands } = await setup({ conflicting: true })
    const prepared = await merge.prepareMerge({ ref: 'refs/heads/topic' })
    await merge.executeMerge({ ref: 'refs/heads/topic' }, prepared.plan.operationId)
    const headBefore = trim(await git(work, ['rev-parse', 'HEAD']))
    const topicHead = trim(await git(work, ['rev-parse', 'refs/heads/topic']))

    // 分支名变了（`git switch` 在合并中会被 Git 拒绝，所以直接改 HEAD 的符号引用）：
    // 合并没有结束，但「在 main 上预览的中止」已经不是同一次操作。
    const onBranch = await merge.prepareAbort()
    expect(onBranch.ok).toBe(true)
    await git(work, ['branch', 'other'])
    await git(work, ['symbolic-ref', 'HEAD', 'refs/heads/other'])
    expect(trim(await git(work, ['rev-parse', '--abbrev-ref', 'HEAD']))).toBe('other')
    const branchDrift = await merge.executeAbort(onBranch.plan.operationId)
    expect(branchDrift.reason).toContain('当前分支')
    expect(trim(await git(work, ['rev-parse', 'MERGE_HEAD']))).not.toBe('')

    // HEAD 变了，MERGE_HEAD 仍在：`git merge --abort` 照样会成功，所以这里必须由我们拒绝。
    // 移动的是 other 分支的引用（HEAD 仍指向 other），这样分支名不变、只有提交变了。
    const onHead = await merge.prepareAbort()
    expect(onHead.ok, onHead.reason).toBe(true)
    expect(onHead.preview.head).toBe(headBefore)
    await git(work, ['update-ref', 'refs/heads/other', topicHead])
    expect(trim(await git(work, ['rev-parse', 'HEAD']))).toBe(topicHead)
    const headDrift = await merge.executeAbort(onHead.plan.operationId)
    expect(headDrift.reason).toContain('提交在预览后发生了变化')
    expect(trim(await git(work, ['rev-parse', 'MERGE_HEAD']))).not.toBe('')
    // 两次拒绝都只是本地校验：账本里没有多出任何一条「已执行」的中止。
    expect(userRecords(commands, 'Abort merge').filter((record) => record.ok)).toHaveLength(0)
  })

  it('refuses a previewed abort once the merge has been finished outside the app', async () => {
    const { work, merge, commands } = await setup({ conflicting: true })
    const prepared = await merge.prepareMerge({ ref: 'refs/heads/topic' })
    await merge.executeMerge({ ref: 'refs/heads/topic' }, prepared.plan.operationId)
    const abortPreview = await merge.prepareAbort()
    expect(abortPreview.ok).toBe(true)

    // 预览之后，合并在 GitGlass 之外被完成：MERGE_HEAD 消失，HEAD 前进。
    await git(work, ['merge', '--abort'])
    const finished = await merge.executeAbort(abortPreview.plan.operationId)
    expect(finished).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(finished.reason).toContain('合并已经结束')
    expect(finished.record).toMatchObject({ rejected: true })
    expect(userRecords(commands, 'Abort merge').filter((record) => record.ok)).toHaveLength(0)
    expect(trim(await git(work, ['status', '--porcelain=v1']))).toBe('')
  })

  it('refuses continue and abort once the merge is finished', async () => {
    const { work, merge } = await setup()
    await sideBranch(work)
    const prepared = await merge.prepareMerge({ ref: 'refs/heads/side' })
    await merge.executeMerge({ ref: 'refs/heads/side' }, prepared.plan.operationId)
    expect(merge.readMergeHead()).toEqual({ inProgress: false, commit: '' })
    const continued = await merge.continueMerge()
    expect(continued.ok).toBe(false)
    expect(continued.reason).toContain('没有进行中的合并')
    const abortPreview = await merge.prepareAbort()
    expect(abortPreview.ok).toBe(false)
    expect(abortPreview.reason).toContain('无需中止')
  })
})

describe('v0.6.11 merge tool (real Git)', () => {
  // 受控测试工具：用 Git 自己的 mergetool.<name>.cmd 注入一段脚本，避免依赖任何真实
  // 图形化合并工具。`mode` 决定它写回解决结果、失败退出，还是什么都不做。
  async function configureTool(work, mode) {
    await git(work, ['config', 'merge.tool', 'gitglass-fake'])
    await git(work, ['config', 'mergetool.keepBackup', 'false'])
    if (mode === 'resolve') {
      await git(work, ['config', 'mergetool.gitglass-fake.cmd', 'printf "resolved\n" > "$MERGED"'])
      await git(work, ['config', 'mergetool.gitglass-fake.trustExitCode', 'true'])
    } else if (mode === 'fail') {
      await git(work, ['config', 'mergetool.gitglass-fake.cmd', 'exit 3'])
      await git(work, ['config', 'mergetool.gitglass-fake.trustExitCode', 'true'])
    } else {
      // 正常退出但一个字节都没改：Git 自己会判定「似乎没有变化」并且不标记解决。
      await git(work, ['config', 'mergetool.gitglass-fake.cmd', 'true'])
      await git(work, ['config', 'mergetool.gitglass-fake.trustExitCode', 'false'])
    }
  }

  async function conflict(merge) {
    const prepared = await merge.prepareMerge({ ref: 'refs/heads/topic' })
    const executed = await merge.executeMerge({ ref: 'refs/heads/topic' }, prepared.plan.operationId)
    expect(executed.outcome).toBe('conflict')
    return executed
  }

  it('starts the configured tool for the selected file and re-reads the index', async () => {
    const { work, merge, commands } = await setup({ conflicting: true })
    await configureTool(work, 'resolve')
    await conflict(merge)
    const prepared = await merge.prepareMergetool({ path: 'shared.txt' })
    expect(prepared.ok).toBe(true)
    expect(prepared.plan.argv).toEqual(['mergetool', '--no-prompt', '--', 'shared.txt'])

    const executed = await merge.executeMergetool({ path: 'shared.txt' }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: true, stillConflicted: false, reason: '' })
    expect(executed.execution.argv).toEqual(['git', 'mergetool', '--no-prompt', '--', 'shared.txt'])
    expect(fs.readFileSync(path.join(work, 'shared.txt'), 'utf8')).toContain('resolved')
    // 工具返回后索引真的干净了：冲突列表为空，继续合并变为可用。
    expect(executed.conflicts).toMatchObject({ unmergedCount: 0, mergeInProgress: true })
    expect(executed.conflicts.availability).toEqual({ continue: true, abort: true, mergetool: false })
    expect(trim(await git(work, ['diff', '--name-only', '--diff-filter=U']))).toBe('')
    const continued = await merge.continueMerge()
    expect(continued.ok).toBe(true)
    expect(userRecords(commands, 'Run merge tool')).toHaveLength(1)
  })

  it('reports a failing tool and keeps the conflict list truthful', async () => {
    const { work, merge } = await setup({ conflicting: true })
    await configureTool(work, 'fail')
    await conflict(merge)
    const prepared = await merge.prepareMergetool({ path: 'shared.txt' })
    const executed = await merge.executeMergetool({ path: 'shared.txt' }, prepared.plan.operationId)
    expect(executed.ok).toBe(false)
    expect(executed.execution.ok).toBe(false)
    expect(executed.stillConflicted).toBe(true)
    expect(executed.reason).toContain('合并工具没有正常完成')
    expect(executed.conflicts.files.map((file) => file.path)).toEqual(['shared.txt'])
    expect(executed.conflicts.availability).toMatchObject({ continue: false, mergetool: true })
    expect(trim(await git(work, ['diff', '--name-only', '--diff-filter=U']))).toBe('shared.txt')
  })

  // 「工具退出后仍有冲突」：Git 自己的判定是「文件似乎没有变化」，于是不标记解决。
  // 主进程不能因此挂起——工具的两处询问都读 stdin，而 GitGlass 会立刻关闭它。
  it('leaves the conflict in place when the tool changes nothing', async () => {
    const { work, merge, commands } = await setup({ conflicting: true })
    await configureTool(work, 'noop')
    await conflict(merge)
    const prepared = await merge.prepareMergetool({ path: 'shared.txt' })
    const executed = await merge.executeMergetool({ path: 'shared.txt' }, prepared.plan.operationId)
    expect(executed.execution.timedOut).toBe(false)
    expect(executed).toMatchObject({ ok: false, stillConflicted: true })
    expect(executed.reason).toContain('合并工具没有正常完成')
    expect(executed.conflicts.files.map((file) => file.path)).toEqual(['shared.txt'])
    expect(executed.conflicts.availability).toMatchObject({ continue: false, mergetool: true })
    expect(fs.readFileSync(path.join(work, 'shared.txt'), 'utf8')).toContain('<<<<<<<')
    expect(userRecords(commands, 'Run merge tool')).toHaveLength(1)
  })

  it('reports a missing merge tool instead of pretending to resolve', async () => {
    const { work, merge } = await setup({ conflicting: true })
    await git(work, ['config', 'merge.tool', 'gitglass-not-installed'])
    await conflict(merge)
    const prepared = await merge.prepareMergetool({ path: 'shared.txt' })
    const executed = await merge.executeMergetool({ path: 'shared.txt' }, prepared.plan.operationId)
    // 未配置的工具让 Git 回落到默认工具并询问；stdin 已关闭，因此立刻失败而不是挂起。
    expect(executed.execution.timedOut).toBe(false)
    expect(executed.execution.ok).toBe(false)
    expect(executed.ok).toBe(false)
    expect(executed.stillConflicted).toBe(true)
    expect(executed.conflicts.files.map((file) => file.path)).toEqual(['shared.txt'])
  })

  it('only ever starts the tool for the explicitly selected, still-conflicted file', async () => {
    const { work, merge, commands } = await setup({ conflicting: true })
    await configureTool(work, 'resolve')
    await conflict(merge)
    // 不是冲突文件：不出计划。
    const notConflicted = await merge.prepareMergetool({ path: 'README.md' })
    expect(notConflicted.ok).toBe(false)
    expect(notConflicted.reason).toContain('不在冲突列表')
    // 冲突文件但用别的路径执行：预览与请求必须一致，且不启动工具。
    const mismatchedPreview = await merge.prepareMergetool({ path: 'shared.txt' })
    const mismatched = await merge.executeMergetool({ path: 'second.txt' }, mismatchedPreview.plan.operationId)
    expect(mismatched.ok).toBe(false)
    expect(mismatched.reason).toContain('重新预览')
    expect(userRecords(commands, 'Run merge tool')).toHaveLength(0)

    // 重新预览后正常启动；同一份预览只能用一次。
    const prepared = await merge.prepareMergetool({ path: 'shared.txt' })
    const executed = await merge.executeMergetool({ path: 'shared.txt' }, prepared.plan.operationId)
    expect(executed.ok).toBe(true)
    const repeated = await merge.executeMergetool({ path: 'shared.txt' }, prepared.plan.operationId)
    expect(repeated.reason).toContain('预览已过期')
    expect(userRecords(commands, 'Run merge tool')).toHaveLength(1)
  })
})

describe('v0.6.11 merge ledger', () => {
  it('writes user records for merge actions and background records for every read', async () => {
    const { work, merge, commands } = await setup({ conflicting: true })
    const prepared = await merge.prepareMerge({ ref: 'refs/heads/topic' })
    await merge.executeMerge({ ref: 'refs/heads/topic' }, prepared.plan.operationId)
    const abortPreview = await merge.prepareAbort()
    await merge.executeAbort(abortPreview.plan.operationId)

    const records = commands.history()
    const user = records.filter((record) => record.source === 'user')
    const background = records.filter((record) => record.source === 'background')
    expect(user.map((record) => record.intent)).toEqual(['Abort merge', 'Merge branch'])
    expect(background.length).toBeGreaterThan(5)
    expect(background.every((record) => record.intent !== 'Merge branch')).toBe(true)
    // 每条用户操作都留下真实 argv、工作目录与退出码。
    for (const record of user) {
      expect(record.cwd).toBe(work)
      expect(typeof record.exitCode).toBe('number')
    }
    expect(user[0].argv).toEqual(['git', 'merge', '--abort'])
  })
})
