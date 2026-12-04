const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')
const { MergeService } = require('../../electron/merge-service.cjs')
const { CherryPickService, PREVIEW_EXPIRED, CHERRY_PICK_INTENT } = require('../../electron/cherry-pick-service.cjs')

// v0.6.12「遴选单个提交」的真实 Git 验收：成功、空提交、冲突、被忽略文件、根提交、
// 计划过期与各种进行中的操作，全部以临时仓库里实际发生的 Git 状态为准。
// 界面拿到的每个事实（HEAD、树对象、索引、CHERRY_PICK_HEAD、文件字节、分支引用）
// 都在这里用独立读取核对一次。
const workspaces = []
afterEach(() => {
  for (const workspace of workspaces) {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  workspaces.length = 0
})

function tempWorkspace() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-cherry-pick-'))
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
async function gitFails(cwd, argv) {
  const record = await runGit(cwd, argv)
  expect(record.ok, `${argv.join(' ')} 应当失败`).toBe(false)
  return record
}
const trim = (value) => String(value || '').trim()
const read = (root, relative) => fs.readFileSync(path.join(root, relative), 'utf8')
const marker = (root, name) => fs.existsSync(path.join(root, '.git', name))
const status = async (cwd) => trim(await git(cwd, ['status', '--porcelain=v1']))
const rev = async (cwd, ref = 'HEAD') => trim(await git(cwd, ['rev-parse', ref]))
const write = (root, relative, content) => {
  const target = path.join(root, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, 'utf8')
}

// 每个用例都从一个真实仓库开始：行尾与编辑器都固定住，遴选绝不能因为本机配置启动编辑器。
async function initRepo(root, name = 'work') {
  const work = path.join(root, name)
  fs.mkdirSync(work, { recursive: true })
  await git(work, ['init', '-q', '-b', 'main'])
  await git(work, ['config', 'user.name', 'Cherry Pick Fixture'])
  await git(work, ['config', 'user.email', 'cherry-pick@test.local'])
  await git(work, ['config', 'core.autocrlf', 'false'])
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
  const cherry = new CherryPickService(repository, merge)
  return { work, commands, current, repository, merge, cherry }
}

const userRecords = (commands) => commands.history().filter((record) => record.source === 'user')
const executedCherryPicks = (commands) => commands.history().filter((record) => record.argv[1] === 'cherry-pick' && record.source === 'user' && !record.rejected)

// base 提交 + topic 分支：topic 改一个普通文件，并新增「中文 / 空格」两条路径。
// main 停在 base 上，所以一次成功的遴选之后，新 HEAD 的树必须与源提交的树逐字相同。
async function setupPick({ conflicting = false } = {}) {
  const work = await initRepo(tempWorkspace())
  write(work, 'shared.txt', 'base\n')
  write(work, 'unrelated.txt', 'unrelated\n')
  await git(work, ['add', '-A'])
  await git(work, ['commit', '-q', '-m', 'chore: base'])
  const base = await rev(work)

  await git(work, ['switch', '-q', '-c', 'topic'])
  write(work, 'shared.txt', 'topic\n')
  write(work, '文档/说明 文档.md', '中文内容\n')
  write(work, 'src/带 空格 的 文件.txt', 'spaces\n')
  await git(work, ['add', '-A'])
  await git(work, ['commit', '-q', '-m', 'feat: 中文与空格路径'])
  const topic = await rev(work)

  await git(work, ['switch', '-q', 'main'])
  if (conflicting) {
    write(work, 'shared.txt', 'main\n')
    await git(work, ['commit', '-q', '-am', 'feat: main'])
  }
  const main = await rev(work)
  return { work, base, topic, main, ...serviceFor(work) }
}

describe('v0.6.12 cherry-pick plans (real Git)', () => {
  it('picks a commit from another branch and lands the exact same tree', async () => {
    const { work, base, topic, main, cherry, commands } = await setupPick()
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared.ok, prepared.reason).toBe(true)
    expect(prepared.blocked).toBe(false)
    expect(prepared.plan).toMatchObject({ intent: CHERRY_PICK_INTENT, argv: ['cherry-pick', '--no-edit', '--', topic], cwd: work })
    expect(prepared.plan.displayCommand).toBe(`git cherry-pick --no-edit -- ${topic}`)
    const { authoredAt, ...preview } = prepared.preview
    expect(authoredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    expect(preview).toEqual({
      commit: topic,
      commitShort: topic.slice(0, 7),
      subject: 'feat: 中文与空格路径',
      author: 'Cherry Pick Fixture',
      parents: [base],
      branch: 'main',
      head: main,
      headShort: main.slice(0, 7),
      alreadyInHistory: false,
      filesChanged: 3,
    })

    // 只预览（界面上的「取消」）：没有用户命令，HEAD 不动，也不进入遴选状态。
    expect(userRecords(commands)).toHaveLength(0)
    expect(await rev(work)).toBe(main)
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(await status(work)).toBe('')

    const executed = await cherry.executeCherryPick({ commit: topic }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: true, blocked: false, outcome: 'picked', reason: '' })
    expect(executed.execution.ok).toBe(true)
    expect(executed.execution.exitCode).toBe(0)
    expect(executed.execution.argv).toEqual(['git', 'cherry-pick', '--no-edit', '--', topic])
    expect(executed.execution.cwd).toBe(work)
    expect(executed.state.files).toEqual([])
    expect(executed.head).toBe(await rev(work))

    // 新 HEAD 的树与源提交的树逐字相同：main 原本就停在源提交的父提交上。
    expect(await rev(work, 'HEAD^{tree}')).toBe(await rev(work, `${topic}^{tree}`))
    expect(await rev(work, 'HEAD~1')).toBe(main)
    // 文件字节逐字来自源提交的 blob（中文、空格路径也一样）。
    for (const file of ['shared.txt', '文档/说明 文档.md', 'src/带 空格 的 文件.txt']) {
      expect(read(work, file), file).toBe(await git(work, ['show', `${topic}:${file}`]))
    }
    // 与这次遴选无关的文件一字未改，工作区干净。
    expect(read(work, 'unrelated.txt')).toBe('unrelated\n')
    expect(await status(work)).toBe('')
    // 源分支的引用没有被这次遴选移动。
    expect(await rev(work, 'refs/heads/topic')).toBe(topic)
    // 账本里恰好一条用户操作，argv 与真实执行完全一致。
    const user = userRecords(commands)
    expect(user).toHaveLength(1)
    expect(user[0]).toMatchObject({
      intent: CHERRY_PICK_INTENT,
      ok: true,
      exitCode: 0,
      cwd: work,
      argv: ['git', 'cherry-pick', '--no-edit', '--', topic],
      displayCommand: `git cherry-pick --no-edit -- ${topic}`,
    })

    // 预览一次性：同一 operationId 再确认不会跑第二遍。
    const repeated = await cherry.executeCherryPick({ commit: topic }, prepared.plan.operationId)
    expect(repeated).toMatchObject({ ok: false, blocked: true, reason: PREVIEW_EXPIRED, execution: null })
    expect(userRecords(commands)).toHaveLength(1)
    expect(await rev(work)).toBe(executed.head)
  })

  it('preserves the source commit message verbatim, including blank lines and a "#" line', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, 'base.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    await git(work, ['switch', '-q', '-c', 'topic'])
    // 消息文件放在仓库外：它不该成为提交内容的一部分。
    const messagePath = path.join(path.dirname(work), 'message.txt')
    fs.writeFileSync(messagePath, 'feat: 带说明的提交\n\n第一段内容。\n\n# 井号注释行必须保留\n第二部分\n', 'utf8')
    write(work, 'file.txt', 'content\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-F', messagePath])
    const topic = await rev(work)
    const sourceMessage = await git(work, ['log', '-1', '--format=%B'])
    expect(sourceMessage).toContain('# 井号注释行必须保留')
    await git(work, ['switch', '-q', 'main'])

    const { cherry } = serviceFor(work)
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared.ok, prepared.reason).toBe(true)
    expect(prepared.preview.subject).toBe('feat: 带说明的提交')
    // core.editor 指向不存在的命令：真启动编辑器，这次遴选必然失败。
    const executed = await cherry.executeCherryPick({ commit: topic }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: true, outcome: 'picked' })
    expect(executed.execution.stderr).not.toContain('editor')
    expect(await git(work, ['log', '-1', '--format=%B'])).toBe(sourceMessage)
  })

  it('never runs Git on preview alone', async () => {
    const { work, topic, main, cherry, commands } = await setupPick()
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared.ok, prepared.reason).toBe(true)
    // 用户点了「取消」：没有提交、没有 CHERRY_PICK_HEAD、没有任何用户命令。
    expect(userRecords(commands)).toHaveLength(0)
    expect(await rev(work)).toBe(main)
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(await status(work)).toBe('')
    expect(await rev(work, 'HEAD^{tree}')).not.toBe(await rev(work, `${topic}^{tree}`))
  })

  it('picks a root commit that has no parent', async () => {
    const root = tempWorkspace()
    const work = await initRepo(root)
    write(work, 'base.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const main = await rev(work)

    // 另一条互不相干的历史：它的唯一提交没有父提交（根提交）。
    const other = await initRepo(root, 'other')
    write(other, 'other.txt', 'from other root\n')
    await git(other, ['add', '-A'])
    await git(other, ['commit', '-q', '-m', 'feat: independent root'])
    const rootCommit = await rev(other)
    expect(trim(await git(other, ['show', '-s', '--format=%P', rootCommit]))).toBe('')
    await git(work, ['fetch', '-q', other, 'main:refs/heads/other-root'])
    expect(await rev(work, 'refs/heads/other-root')).toBe(rootCommit)

    const { cherry } = serviceFor(work)
    const prepared = await cherry.prepareCherryPick({ commit: rootCommit })
    expect(prepared.ok, prepared.reason).toBe(true)
    // 根提交没有父提交，但它的文件必须能被列出来（git diff-tree --root）。
    expect(prepared.preview.parents).toEqual([])
    expect(prepared.preview.filesChanged).toBe(1)
    expect(prepared.preview.alreadyInHistory).toBe(false)
    const executed = await cherry.executeCherryPick({ commit: rootCommit }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: true, outcome: 'picked' })
    expect(read(work, 'other.txt')).toBe('from other root\n')
    // 新提交只有一个父提交：遴选前的 main。
    const parents = trim(await git(work, ['rev-list', '--parents', '-n', '1', 'HEAD'])).split(/\s+/)
    expect(parents).toHaveLength(2)
    expect(parents[1]).toBe(main)
  })

  it('refuses merge commits, missing commits and malformed requests without running Git', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, 'a.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    await git(work, ['switch', '-q', '-c', 'side'])
    write(work, 'side.txt', 'side\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: side'])
    await git(work, ['switch', '-q', 'main'])
    write(work, 'main.txt', 'main\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: main'])
    await git(work, ['merge', '--no-edit', '--', 'refs/heads/side'])
    const mergeCommit = await rev(work)
    expect(trim(await git(work, ['show', '-s', '--format=%P', mergeCommit])).split(/\s+/)).toHaveLength(2)
    const head = await rev(work)
    const { cherry, commands } = serviceFor(work)

    const mergePrepared = await cherry.prepareCherryPick({ commit: mergeCommit })
    expect(mergePrepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(mergePrepared.reason).toContain('不能遴选合并提交')

    const missing = await cherry.prepareCherryPick({ commit: 'a'.repeat(40) })
    expect(missing).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(missing.reason).toContain('无法解析待遴选的提交')

    const partial = await cherry.prepareCherryPick({ commit: mergeCommit.slice(0, 7) })
    expect(partial.ok).toBe(false)
    expect(partial.reason).toContain('完整的提交 ID')

    const unknownKey = await cherry.prepareCherryPick({ commit: mergeCommit, argv: ['cherry-pick', '--abort'] })
    expect(unknownKey.ok).toBe(false)
    expect(unknownKey.reason).toContain('不支持')

    expect(await rev(work)).toBe(head)
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(userRecords(commands)).toHaveLength(0)
  })
})

describe('v0.6.12 stale cherry-pick plans (real Git)', () => {
  it('expires the plan when HEAD moves after the preview', async () => {
    const { work, topic, cherry, commands } = await setupPick()
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared.ok, prepared.reason).toBe(true)
    await git(work, ['commit', '-q', '--allow-empty', '-m', 'chore: later'])
    const headAfter = await rev(work)

    const executed = await cherry.executeCherryPick({ commit: topic }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(executed.reason).toContain('提交在预览后发生了变化')
    expect(executed.record).toMatchObject({
      rejected: true,
      source: 'user',
      intent: CHERRY_PICK_INTENT,
      displayCommand: '本地校验拒绝，未执行 Git 命令',
      argv: ['git', 'cherry-pick', '--no-edit', '--', topic],
    })
    // 一个提交都没有被创建，也没有进入遴选状态。
    expect(await rev(work)).toBe(headAfter)
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(executedCherryPicks(commands)).toHaveLength(0)
  })

  it('expires the plan when the current branch switches after the preview', async () => {
    const { work, topic, main, cherry, commands } = await setupPick()
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared.ok, prepared.reason).toBe(true)
    await git(work, ['switch', '-q', '-c', 'feature'])
    // 同一个提交、不同的分支名：这正是「预览之后换了分支」。
    expect(await rev(work)).toBe(main)

    const executed = await cherry.executeCherryPick({ commit: topic }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(executed.reason).toContain('当前分支在预览后发生了变化')
    expect(executed.record).toMatchObject({ rejected: true })
    expect(await rev(work)).toBe(main)
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(executedCherryPicks(commands)).toHaveLength(0)
  })

  it('expires the plan when the worktree becomes dirty after the preview', async () => {
    const { work, topic, main, cherry, commands } = await setupPick()
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared.ok, prepared.reason).toBe(true)
    write(work, 'dirty.txt', 'dirty\n')

    const executed = await cherry.executeCherryPick({ commit: topic }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(executed.reason).toContain('工作区在预览后出现了改动')
    expect(executed.record).toMatchObject({ rejected: true })
    expect(await rev(work)).toBe(main)
    expect(await status(work)).toBe('?? dirty.txt')
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(executedCherryPicks(commands)).toHaveLength(0)
  })

  it('expires the plan when the current repository changes after the preview', async () => {
    const { work, topic, main, cherry, commands, current } = await setupPick()
    const other = await initRepo(path.dirname(work), 'other')
    write(other, 'other.txt', 'other\n')
    await git(other, ['add', '-A'])
    await git(other, ['commit', '-q', '-m', 'chore: other'])
    const otherHead = await rev(other)

    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared.ok, prepared.reason).toBe(true)
    current.root = other
    const executed = await cherry.executeCherryPick({ commit: topic }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(executed.reason).toContain('切换了仓库')
    expect(executed.record).toMatchObject({ rejected: true, cwd: other })
    // 两个仓库都没有被这次确认改动。
    expect(await rev(other)).toBe(otherHead)
    expect(await rev(work)).toBe(main)
    expect(marker(other, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(executedCherryPicks(commands)).toHaveLength(0)
  })

  it('rejects a target path whose ancestor becomes a file after preview without writing', async () => {
    const { work, topic, cherry, commands } = await setupPick()
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared.ok, prepared.reason).toBe(true)
    // 目标路径的上级 src 在预览后变成普通文件：无法可靠读取目标路径。
    write(work, 'src', 'not a directory\n')
    const headBefore = await rev(work)
    const indexBefore = await git(work, ['ls-files', '-s'])

    const executed = await cherry.executeCherryPick({ commit: topic }, prepared.plan.operationId)
    expect(executed).toMatchObject({
      ok: false,
      blocked: true,
      outcome: 'failed',
      execution: null,
      reasonCode: 'target-path-unreadable',
    })
    expect(executed.reasonParams.issues[0]).toMatchObject({
      cause: 'not-directory',
      path: 'src/带 空格 的 文件.txt',
      ancestor: 'src',
    })
    expect(executed.record).toMatchObject({ rejected: true })

    // 本地复核拒绝：HEAD、索引、工作区和 CHERRY_PICK_HEAD 都没有被写。
    expect(await rev(work)).toBe(headBefore)
    expect(await git(work, ['ls-files', '-s'])).toBe(indexBefore)
    expect(await status(work)).toBe('?? src')
    expect(read(work, 'src')).toBe('not a directory\n')
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(executedCherryPicks(commands)).toHaveLength(0)
  })

  it('rejects an ignored path whose ancestor becomes a file after preview without writing', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'blocked/*\n')
    write(work, 'base.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    await git(work, ['switch', '-q', '-c', 'topic'])
    write(work, 'blocked/child.txt', 'ignored source\n')
    // 源提交可以包含被忽略的路径；目标仓库里的同名路径仍可能是被忽略的本地内容。
    await git(work, ['add', '-f', 'blocked/child.txt'])
    await git(work, ['commit', '-q', '-m', 'feat: ignored path'])
    const topic = await rev(work)
    await git(work, ['switch', '-q', 'main'])
    const { cherry, commands } = serviceFor(work)

    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared.ok, prepared.reason).toBe(true)
    // 让 check-ignore 报告的 blocked/child.txt 的上级 blocked 变成普通文件。
    write(work, 'blocked', 'not a directory\n')
    const headBefore = await rev(work)
    const indexBefore = await git(work, ['ls-files', '-s'])

    const executed = await cherry.executeCherryPick({ commit: topic }, prepared.plan.operationId)
    expect(executed).toMatchObject({
      ok: false,
      blocked: true,
      outcome: 'failed',
      execution: null,
      reasonCode: 'ignored-path-unreadable',
    })
    expect(executed.reasonParams.issues[0]).toMatchObject({
      cause: 'not-directory',
      path: 'blocked/child.txt',
      ancestor: 'blocked',
    })
    expect(executed.record).toMatchObject({ rejected: true })

    expect(await rev(work)).toBe(headBefore)
    expect(await git(work, ['ls-files', '-s'])).toBe(indexBefore)
    expect(await status(work)).toBe('?? blocked')
    expect(read(work, 'blocked')).toBe('not a directory\n')
    expect(fs.existsSync(path.join(work, 'blocked/child.txt'))).toBe(false)
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(executedCherryPicks(commands)).toHaveLength(0)
  })

  it('rejects an unknown operation id without consuming the real preview', async () => {
    const { work, topic, main, cherry, commands } = await setupPick()
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared.ok, prepared.reason).toBe(true)

    const executed = await cherry.executeCherryPick({ commit: topic }, 'not-a-preview')
    expect(executed).toMatchObject({ ok: false, blocked: true, reason: PREVIEW_EXPIRED, execution: null })
    expect(await rev(work)).toBe(main)
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(userRecords(commands)).toHaveLength(0)

    // 错误的操作 ID 不会把真正的预览消耗掉，也不执行任何 Git 命令。
    const executedReal = await cherry.executeCherryPick({ commit: topic }, prepared.plan.operationId)
    expect(executedReal.outcome).toBe('picked')
    expect(executedCherryPicks(commands)).toHaveLength(1)
  })
})

describe('v0.6.12 cherry-pick protection (real Git)', () => {
  it('refuses to plan from a dirty worktree', async () => {
    const { work, topic, main, cherry, commands } = await setupPick()
    write(work, 'shared.txt', 'dirty\n')
    write(work, 'untracked.txt', 'untracked\n')

    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('未提交的变更')
    expect(prepared.reason).toContain('移除这些改动')
    // 已暂存的改动同样不允许：文案不能再建议「暂存后」重试。
    expect(prepared.reason).not.toContain('暂存后')
    // GitGlass 不会替用户 stash 或清理：文件和 HEAD 都原样保留。
    expect(read(work, 'shared.txt')).toBe('dirty\n')
    expect(read(work, 'untracked.txt')).toBe('untracked\n')
    expect(await rev(work)).toBe(main)
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(commands.history().filter((record) => record.argv[1] === 'cherry-pick')).toHaveLength(0)

    // 只有已暂存改动时也必须拒绝，并且提示同样的「提交或移除」。
    fs.rmSync(path.join(work, 'untracked.txt'))
    await git(work, ['add', 'shared.txt'])
    expect(await status(work)).toBe('M  shared.txt')
    const stagedOnly = await cherry.prepareCherryPick({ commit: topic })
    expect(stagedOnly).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(stagedOnly.reason).toContain('移除这些改动')
    expect(stagedOnly.reason).not.toContain('暂存后')
    expect(read(work, 'shared.txt')).toBe('dirty\n')
    expect(await rev(work)).toBe(main)
  })

  it('refuses to plan while the index still has unmerged entries', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, 'shared.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    // stash apply 制造的冲突没有 MERGE_HEAD / CHERRY_PICK_HEAD，但索引确实未合并。
    write(work, 'shared.txt', 'stashed\n')
    await git(work, ['add', 'shared.txt'])
    await git(work, ['stash', 'push', '-q', '-m', 'stashed change'])
    write(work, 'shared.txt', 'committed\n')
    await git(work, ['commit', '-q', '-am', 'feat: committed change'])
    const failed = await gitFails(work, ['stash', 'apply'])
    expect(failed.stdout + failed.stderr).toContain('CONFLICT')
    const head = await rev(work)
    const { cherry, commands, repository } = serviceFor(work)
    expect(repository.operationInProgress(work)).toBe(null)
    expect(trim(await git(work, ['diff', '--name-only', '--diff-filter=U']))).toBe('shared.txt')

    const prepared = await cherry.prepareCherryPick({ commit: head })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(prepared.reason).toContain('未解决的冲突文件')
    expect(await rev(work)).toBe(head)
    expect(commands.history().filter((record) => record.argv[1] === 'cherry-pick')).toHaveLength(0)
  })

  it('refuses to plan while a merge is in progress', async () => {
    const { work, cherry, commands } = await setupPick({ conflicting: true })
    await gitFails(work, ['merge', '--no-edit', '--', 'refs/heads/topic'])
    expect(marker(work, 'MERGE_HEAD')).toBe(true)
    const unmergedBefore = await git(work, ['ls-files', '-u', '-z'])
    const prepared = await cherry.prepareCherryPick({ commit: await rev(work, 'refs/heads/topic') })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('仓库正在进行合并')
    // 预览被拒绝：合并现场（MERGE_HEAD 与未合并索引）一字未改，也没有跑任何遴选命令。
    expect(marker(work, 'MERGE_HEAD')).toBe(true)
    expect(await git(work, ['ls-files', '-u', '-z'])).toBe(unmergedBefore)
    expect(commands.history().filter((record) => record.argv[1] === 'cherry-pick')).toHaveLength(0)
    await git(work, ['merge', '--abort'])
  })

  it('refuses to plan while a rebase is in progress', async () => {
    const { work, cherry, commands } = await setupPick({ conflicting: true })
    await git(work, ['switch', '-q', 'topic'])
    const failed = await gitFails(work, ['rebase', 'main'])
    expect(failed.stdout + failed.stderr).toContain('CONFLICT')
    const unmergedBefore = await git(work, ['ls-files', '-u', '-z'])
    const prepared = await cherry.prepareCherryPick({ commit: await rev(work, 'refs/heads/main') })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(prepared.reason).toContain('变基')
    // 变基现场不被这次预览打断。
    expect(marker(work, 'rebase-merge')).toBe(true)
    expect(await git(work, ['ls-files', '-u', '-z'])).toBe(unmergedBefore)
    expect(commands.history().filter((record) => record.argv[1] === 'cherry-pick')).toHaveLength(0)
    await git(work, ['rebase', '--abort'])
  })

  it('refuses to plan while a revert is in progress', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, 'shared.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    write(work, 'shared.txt', 'a\n')
    await git(work, ['commit', '-q', '-am', 'feat: a'])
    const first = await rev(work)
    write(work, 'shared.txt', 'b\n')
    await git(work, ['commit', '-q', '-am', 'feat: b'])
    // 回滚一个后来又被改过的提交：真实冲突，Git 留下 REVERT_HEAD。
    const failed = await gitFails(work, ['revert', '--no-edit', first])
    expect(failed.stdout + failed.stderr).toMatch(/CONFLICT|error/i)
    expect(marker(work, 'REVERT_HEAD')).toBe(true)
    const { cherry, commands } = serviceFor(work)
    const prepared = await cherry.prepareCherryPick({ commit: first })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(prepared.reason).toContain('回滚提交')
    expect(commands.history().filter((record) => record.argv[1] === 'cherry-pick')).toHaveLength(0)
    await git(work, ['revert', '--abort'])
  })

  it('refuses to let the cherry-pick overwrite an ignored local file', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'ignored.txt\n')
    write(work, 'kept.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const main = await rev(work)
    await git(work, ['switch', '-q', '-c', 'topic'])
    write(work, 'ignored.txt', 'tracked on topic\n')
    await git(work, ['add', '-f', 'ignored.txt'])
    await git(work, ['commit', '-q', '-m', 'feat: track the ignored file'])
    const topic = await rev(work)
    await git(work, ['switch', '-q', 'main'])
    write(work, 'ignored.txt', 'local scratch\n')
    // 被忽略的文件从不出现在 `git status` 里，所以「工作区干净」挡不住覆盖。
    expect(await status(work)).toBe('')

    const { cherry, commands } = serviceFor(work)
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(prepared.reason).toContain('被忽略的本地文件')
    expect(prepared.reason).toContain('ignored.txt')
    // 一个字节都没被动过，HEAD 也没有移动。
    expect(read(work, 'ignored.txt')).toBe('local scratch\n')
    expect(await rev(work)).toBe(main)
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(commands.history().filter((record) => record.argv[1] === 'cherry-pick')).toHaveLength(0)

    // 孪生仓库里用 Git 的默认参数跑同一次遴选：Git 会静默覆盖那个被忽略的文件并推进 HEAD。
    // 这条对比证明上面的拒绝来自我们自己的检查，而不是环境巧合。
    const twin = path.join(path.dirname(work), 'twin-ignore')
    fs.cpSync(work, twin, { recursive: true })
    await git(twin, ['cherry-pick', '--no-edit', '--', topic])
    expect(read(twin, 'ignored.txt')).toBe('tracked on topic\n')
    expect(await rev(twin)).not.toBe(main)
  })

  // 目录重命名：源提交只改了 dir/new，但当前分支把 dir/ 重命名成 newdir/。
  // git cherry-pick 的目录重命名检测会把新文件写到 newdir/new；只检查源提交路径
  // 会漏掉这个实际目标路径。
  async function setupDirectoryRename({ withIgnoredFile = false } = {}) {
    const work = await initRepo(tempWorkspace())
    write(work, 'dir/a', 'base\n')
    write(work, '.gitignore', 'newdir/new\n')
    write(work, 'keep.txt', 'keep\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const base = await rev(work)
    await git(work, ['switch', '-q', '-c', 'topic'])
    write(work, 'dir/new', 'SOURCE\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: add dir/new'])
    const topic = await rev(work)
    await git(work, ['switch', '-q', 'main'])
    await git(work, ['mv', 'dir', 'newdir'])
    await git(work, ['commit', '-q', '-m', 'refactor: rename dir to newdir'])
    const main = await rev(work)
    if (withIgnoredFile) write(work, 'newdir/new', 'LOCAL\n')
    return { work, base, topic, main, ...serviceFor(work) }
  }

  it('blocks a directory-rename target that would overwrite an ignored file', async () => {
    const { work, topic, main, cherry, commands } = await setupDirectoryRename({ withIgnoredFile: true })
    // 被忽略文件不出现在 status 里；旧实现只看源路径 dir/new，会放行这次遴选。
    expect(await status(work)).toBe('')
    const indexBefore = await git(work, ['ls-files', '-s'])

    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(prepared.reason).toMatch(/newdir\/new|替代路径/)
    expect(read(work, 'newdir/new')).toBe('LOCAL\n')
    expect(await rev(work)).toBe(main)
    expect(await git(work, ['ls-files', '-s'])).toBe(indexBefore)
    expect(await status(work)).toBe('')
    expect(commands.history().filter((record) => record.argv[1] === 'cherry-pick')).toHaveLength(0)

    // 孪生仓库用 Git 默认行为证明实际覆盖路径确实是 newdir/new：文件变成 SOURCE，
    // 并留下真实的 file location 冲突。
    const twin = path.join(path.dirname(work), 'twin-dirrename')
    fs.cpSync(work, twin, { recursive: true })
    const record = await gitFails(twin, ['cherry-pick', '--no-edit', '--', topic])
    expect(record.exitCode).toBe(1)
    expect(read(twin, 'newdir/new')).toBe('SOURCE\n')
    expect(marker(twin, 'CHERRY_PICK_HEAD')).toBe(true)
    expect(await status(twin)).toContain('newdir/new')
  })

  it('blocks a directory-rename conflict because Git may write a generated target path', async () => {
    const { work, topic, main, cherry, commands } = await setupDirectoryRename()
    const indexBefore = await git(work, ['ls-files', '-s'])
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    // merge-tree 的结果路径 newdir/new 不在源提交路径里；无法可靠预测真实落点，
    // 首版保守阻止，而不是执行后才让 Git 报 file location 冲突。
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('替代路径')
    expect(fs.existsSync(path.join(work, 'newdir/new'))).toBe(false)
    expect(await rev(work)).toBe(main)
    expect(await git(work, ['ls-files', '-s'])).toBe(indexBefore)
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(executedCherryPicks(commands)).toHaveLength(0)
  })

  it('blocks when a file target becomes a directory with ignored contents after the preview', async () => {
    // 源提交新增普通文件 foo；预览时目标还没有 foo，因此可以安全预览。
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'foo/cache\n')
    write(work, 'keep.txt', 'keep\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    await git(work, ['switch', '-q', '-c', 'topic'])
    write(work, 'foo', 'SOURCE\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: add foo file'])
    const topic = await rev(work)
    await git(work, ['switch', '-q', 'main'])
    const main = await rev(work)
    const { cherry, commands } = serviceFor(work)
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared.ok, prepared.reason).toBe(true)

    // 预览之后才把 foo 变成目录并放入被忽略内容；执行前复核必须发现。
    fs.mkdirSync(path.join(work, 'foo'))
    write(work, 'foo/cache', 'CACHE\n')
    const indexBefore = await git(work, ['ls-files', '-s'])
    const executed = await cherry.executeCherryPick({ commit: topic }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(executed.reason).toContain('foo/cache')
    expect(executed.reason).toContain('预览后')
    expect(read(work, 'foo/cache')).toBe('CACHE\n')
    expect(fs.lstatSync(path.join(work, 'foo')).isDirectory()).toBe(true)
    expect(await rev(work)).toBe(main)
    expect(await git(work, ['ls-files', '-s'])).toBe(indexBefore)
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(executedCherryPicks(commands)).toHaveLength(0)
  })

  it('blocks a file target that would replace a directory holding ignored files and a dangling symlink', async (ctx) => {
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'foo/cache\nfoo/nested/cache2\nfoo/link\n')
    write(work, 'keep.txt', 'keep\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    await git(work, ['switch', '-q', '-c', 'topic'])
    write(work, 'foo', 'SOURCE\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'feat: add foo file'])
    const topic = await rev(work)
    await git(work, ['switch', '-q', 'main'])
    const main = await rev(work)

    fs.mkdirSync(path.join(work, 'foo', 'nested'), { recursive: true })
    write(work, 'foo/cache', 'CACHE\n')
    write(work, 'foo/nested/cache2', 'CACHE2\n')
    const link = path.join(work, 'foo/link')
    const target = path.join(path.dirname(work), 'missing-target')
    try {
      fs.symlinkSync(target, link, 'file')
    } catch (error) {
      ctx.skip(`当前 Windows 环境无法创建符号链接（${error.code || error.message}）；请在开发者模式或具备权限的环境重跑`)
      return
    }
    expect(await status(work)).toBe('')
    const indexBefore = await git(work, ['ls-files', '-s'])

    const { cherry, commands } = serviceFor(work)
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('foo/cache')
    expect(read(work, 'foo/cache')).toBe('CACHE\n')
    expect(read(work, 'foo/nested/cache2')).toBe('CACHE2\n')
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
    expect(fs.readlinkSync(link)).toBe(target)
    expect(fs.existsSync(target)).toBe(false)
    expect(fs.lstatSync(path.join(work, 'foo')).isDirectory()).toBe(true)
    expect(read(work, 'keep.txt')).toBe('keep\n')
    expect(await rev(work)).toBe(main)
    expect(await git(work, ['ls-files', '-s'])).toBe(indexBefore)
    expect(executedCherryPicks(commands)).toHaveLength(0)
  })

  it('blocks a root commit that would replace a directory with ignored contents', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'foo/cache\n')
    write(work, 'keep.txt', 'keep\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const main = await rev(work)

    // 根提交：源没有父提交，必须用空树模拟目标路径，而不是直接退回源路径。
    await git(work, ['switch', '-q', '--orphan', 'root'])
    for (const entry of fs.readdirSync(work)) {
      if (entry !== '.git') fs.rmSync(path.join(work, entry), { recursive: true, force: true })
    }
    write(work, 'foo', 'SOURCE ROOT\n')
    write(work, 'root.txt', 'root\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'root add foo file'])
    const rootCommit = await rev(work)
    await git(work, ['switch', '-q', 'main'])
    fs.mkdirSync(path.join(work, 'foo'))
    write(work, 'foo/cache', 'CACHE\n')
    expect(await status(work)).toBe('')
    const indexBefore = await git(work, ['ls-files', '-s'])

    const { cherry, commands } = serviceFor(work)
    const prepared = await cherry.prepareCherryPick({ commit: rootCommit })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('foo/cache')
    expect(read(work, 'foo/cache')).toBe('CACHE\n')
    expect(await rev(work)).toBe(main)
    expect(await git(work, ['ls-files', '-s'])).toBe(indexBefore)
    expect(executedCherryPicks(commands)).toHaveLength(0)
  })

  it('blocks a root commit when its file target becomes a directory with ignored content after the preview', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'foo/cache\n')
    write(work, 'keep.txt', 'keep\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    const main = await rev(work)
    await git(work, ['switch', '-q', '--orphan', 'root'])
    for (const entry of fs.readdirSync(work)) {
      if (entry !== '.git') fs.rmSync(path.join(work, entry), { recursive: true, force: true })
    }
    write(work, 'foo', 'SOURCE ROOT\n')
    write(work, 'root.txt', 'root\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'root add foo file'])
    const rootCommit = await rev(work)
    await git(work, ['switch', '-q', 'main'])
    const { cherry, commands } = serviceFor(work)
    const prepared = await cherry.prepareCherryPick({ commit: rootCommit })
    expect(prepared.ok, prepared.reason).toBe(true)

    fs.mkdirSync(path.join(work, 'foo'))
    write(work, 'foo/cache', 'LATE CACHE\n')
    const indexBefore = await git(work, ['ls-files', '-s'])
    const executed = await cherry.executeCherryPick({ commit: rootCommit }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(executed.reason).toContain('foo/cache')
    expect(executed.reason).toContain('预览后')
    expect(read(work, 'foo/cache')).toBe('LATE CACHE\n')
    expect(fs.lstatSync(path.join(work, 'foo')).isDirectory()).toBe(true)
    expect(await rev(work)).toBe(main)
    expect(await git(work, ['ls-files', '-s'])).toBe(indexBefore)
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(executedCherryPicks(commands)).toHaveLength(0)
  })

  it('blocks a normal file/directory conflict before Git writes its alternative path', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'foo~*\n')
    write(work, 'keep.txt', 'keep\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    await git(work, ['switch', '-q', '-c', 'topic'])
    write(work, 'foo', 'SOURCE\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'add foo file'])
    const topic = await rev(work)
    await git(work, ['switch', '-q', 'main'])
    fs.mkdirSync(path.join(work, 'foo'))
    write(work, 'foo/bar', 'TARGET DIR\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'add foo directory'])
    const main = await rev(work)
    const short = trim(await git(work, ['rev-parse', '--short', topic]))
    const subject = trim(await git(work, ['log', '-1', '--format=%s', topic]))
    const alternative = `foo~${short} (${subject})`
    write(work, alternative, 'LOCAL ALT\n')
    expect(await status(work)).toBe('')
    const indexBefore = await git(work, ['ls-files', '-s'])

    const { cherry, commands } = serviceFor(work)
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toMatch(/文件与目录|替代路径/)
    expect(read(work, alternative)).toBe('LOCAL ALT\n')
    expect(fs.lstatSync(path.join(work, 'foo')).isDirectory()).toBe(true)
    expect(read(work, 'foo/bar')).toBe('TARGET DIR\n')
    expect(await rev(work)).toBe(main)
    expect(await git(work, ['ls-files', '-s'])).toBe(indexBefore)
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(executedCherryPicks(commands)).toHaveLength(0)

    // 孪生仓库用 Git 默认行为证明实际替代路径就是这里预置的忽略文件路径。
    const twin = path.join(path.dirname(work), 'twin-file-directory')
    fs.cpSync(work, twin, { recursive: true })
    await gitFails(twin, ['cherry-pick', '--no-edit', '--', topic])
    expect(read(twin, alternative)).toBe('SOURCE\n')
    expect(await status(twin)).toContain(alternative)
  })

  it('blocks a root file/directory conflict before Git writes its alternative path', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'foo~*\n')
    write(work, 'keep.txt', 'keep\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    await git(work, ['switch', '-q', '--orphan', 'root'])
    for (const entry of fs.readdirSync(work)) {
      if (entry !== '.git') fs.rmSync(path.join(work, entry), { recursive: true, force: true })
    }
    write(work, 'foo', 'SOURCE ROOT\n')
    write(work, 'root.txt', 'root\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'root add foo file'])
    const rootCommit = await rev(work)
    await git(work, ['switch', '-q', 'main'])
    const main = await rev(work)
    fs.mkdirSync(path.join(work, 'foo'))
    write(work, 'foo/bar', 'TARGET DIR\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'add foo directory'])
    const mainWithDir = await rev(work)
    const short = trim(await git(work, ['rev-parse', '--short', rootCommit]))
    const alternative = `foo~${short} (root add foo file)`
    write(work, alternative, 'LOCAL ROOT ALT\n')
    expect(await status(work)).toBe('')
    const indexBefore = await git(work, ['ls-files', '-s'])

    const { cherry, commands } = serviceFor(work)
    const prepared = await cherry.prepareCherryPick({ commit: rootCommit })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toMatch(/文件与目录|替代路径/)
    expect(read(work, alternative)).toBe('LOCAL ROOT ALT\n')
    expect(fs.lstatSync(path.join(work, 'foo')).isDirectory()).toBe(true)
    expect(read(work, 'foo/bar')).toBe('TARGET DIR\n')
    expect(await rev(work)).toBe(mainWithDir)
    expect(await git(work, ['ls-files', '-s'])).toBe(indexBefore)
    expect(executedCherryPicks(commands)).toHaveLength(0)
    expect(main).not.toBe(mainWithDir)

    // 根提交的孪生仓库同样证明实际替代路径会被 Git 写入。
    const twin = path.join(path.dirname(work), 'twin-root-file-directory')
    fs.cpSync(work, twin, { recursive: true })
    await gitFails(twin, ['cherry-pick', '--no-edit', '--', rootCommit])
    expect(read(twin, alternative)).toBe('SOURCE ROOT\n')
    expect(await status(twin)).toContain(alternative)
  })

  it('blocks an ignored dangling symlink without replacing the link or its target', async (ctx) => {
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'ignored-link\n')
    write(work, 'keep.txt', 'keep\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    await git(work, ['switch', '-q', '-c', 'topic'])
    write(work, 'ignored-link', 'SOURCE\n')
    await git(work, ['add', '-f', 'ignored-link'])
    await git(work, ['commit', '-q', '-m', 'feat: add ignored link path'])
    const topic = await rev(work)
    await git(work, ['switch', '-q', 'main'])
    const main = await rev(work)

    const link = path.join(work, 'ignored-link')
    const target = path.join(path.dirname(work), 'missing-target')
    try {
      fs.symlinkSync(target, link, 'file')
    } catch (error) {
      // 没有创建符号链接权限的环境必须明确报告原因，不能把跳过当作通过。
      ctx.skip(`当前 Windows 环境无法创建符号链接（${error.code || error.message}）；请在开发者模式或具备权限的环境重跑`)
      return
    }
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
    expect(fs.readlinkSync(link)).toBe(target)
    const indexBefore = await git(work, ['ls-files', '-s'])

    const { cherry, commands } = serviceFor(work)
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(prepared.reason).toContain('ignored-link')
    // 悬空链接仍是链接，目标没有被创建/替换，其他文件与仓库状态不变。
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
    expect(fs.readlinkSync(link)).toBe(target)
    expect(fs.existsSync(target)).toBe(false)
    expect(read(work, 'keep.txt')).toBe('keep\n')
    expect(await rev(work)).toBe(main)
    expect(await git(work, ['ls-files', '-s'])).toBe(indexBefore)
    expect(await status(work)).toBe('')
    expect(executedCherryPicks(commands)).toHaveLength(0)
  })
})

describe('v0.6.12 cherry-pick conflicts and empty picks (real Git)', () => {
  it('reports a real conflict, keeps Git conflict markers and offers no continue', async () => {
    const { work, topic, main, cherry, commands } = await setupPick({ conflicting: true })
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared.ok, prepared.reason).toBe(true)

    const executed = await cherry.executeCherryPick({ commit: topic }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: false, outcome: 'conflict' })
    expect(executed.reason).toContain('冲突面板')
    expect(executed.execution.ok).toBe(false)
    expect(executed.execution.exitCode).toBe(1)
    // Git 停在遴选状态，HEAD 不动。
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(true)
    expect(await rev(work)).toBe(main)
    // 冲突列表与真实索引（`git ls-files -u`）完全一致：一个文件，三条 stage 记录。
    const unmergedRaw = await git(work, ['ls-files', '-u', '-z'])
    expect(unmergedRaw.split('\0').filter(Boolean)).toHaveLength(3)
    const unmergedPaths = [...new Set(unmergedRaw.split('\0').filter(Boolean).map((record) => record.slice(record.indexOf('\t') + 1)))]
    expect(unmergedPaths).toEqual(['shared.txt'])
    expect(executed.conflicts).toMatchObject({ ok: true, unmergedCount: unmergedPaths.length, operation: 'cherry-pick' })
    expect(executed.conflicts.files.map((file) => file.path)).toEqual(unmergedPaths)
    expect(executed.conflicts.files[0]).toMatchObject({ path: 'shared.txt', code: 'UU' })
    // 工作区里的文件是 Git 真实写入的冲突标记，不是我们拼的。
    expect(read(work, 'shared.txt')).toContain('<<<<<<<')
    expect(read(work, 'shared.txt')).toContain('>>>>>>>')
    // 源分支没有被这次遴选改动。
    expect(await rev(work, 'refs/heads/topic')).toBe(topic)

    // 遴选进行中：再次预览必须被拦住，且不做任何写入。
    const during = await cherry.prepareCherryPick({ commit: topic })
    expect(during).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(during.reason).toContain('遴选提交')

    // 中止由真实的 git 命令完成（产品代码不提供中止入口）。
    await git(work, ['cherry-pick', '--abort'])
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(await rev(work)).toBe(main)
    expect(await status(work)).toBe('')
    expect(executedCherryPicks(commands)).toHaveLength(1)
  })

  it('reports an empty pick as its own state instead of success', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, 'shared.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'chore: base'])
    await git(work, ['switch', '-q', '-c', 'topic'])
    write(work, 'shared.txt', 'same\n')
    await git(work, ['commit', '-q', '-am', 'feat: topic'])
    const topic = await rev(work)
    await git(work, ['switch', '-q', 'main'])
    // main 用另一个提交做出了同样的内容：遴选 topic 已经没有可应用的变更。
    write(work, 'shared.txt', 'same\n')
    await git(work, ['commit', '-q', '-am', 'feat: main already has the same content'])
    const main = await rev(work)

    const { cherry, commands } = serviceFor(work)
    const prepared = await cherry.prepareCherryPick({ commit: topic })
    expect(prepared.ok, prepared.reason).toBe(true)
    // 提交 ID 不同、内容已经在 HEAD 里：预览不猜结局，交给 Git 的真实结果。
    expect(prepared.preview.alreadyInHistory).toBe(false)

    const executed = await cherry.executeCherryPick({ commit: topic }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: false, outcome: 'empty' })
    expect(executed.reason).toContain('git cherry-pick --skip')
    // Git 对空提交退出 1：绝不能报告成功。
    expect(executed.execution.ok).toBe(false)
    expect(executed.execution.exitCode).toBe(1)
    expect(await rev(work)).toBe(main)
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(true)
    expect(executed.conflicts).toMatchObject({ unmergedCount: 0 })
    expect(executed.state.files).toEqual([])
    expect(await status(work)).toBe('')

    // 用户用真实的 git 命令跳过这次空遴选；之后状态完全清干净。
    await git(work, ['cherry-pick', '--skip'])
    expect(marker(work, 'CHERRY_PICK_HEAD')).toBe(false)
    expect(await rev(work)).toBe(main)
    expect(await status(work)).toBe('')
    expect(executedCherryPicks(commands)).toHaveLength(1)
  })
})
