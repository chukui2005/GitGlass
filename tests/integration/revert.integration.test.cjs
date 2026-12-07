const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')
const { MergeService } = require('../../electron/merge-service.cjs')
const { RevertService, PREVIEW_EXPIRED, REVERT_INTENT, isConfirmedEmptyRevert } = require('../../electron/revert-service.cjs')

// v0.6.12「撤销单个提交」的真实 Git 验收：成功、根提交、空结果、冲突、文件目录
// 冲突、被忽略文件、计划过期与各种进行中的操作，全部以临时仓库里实际发生的
// Git 状态为准。界面拿到的每个事实都在这里用独立读取核对一次。
const workspaces = []
afterEach(() => {
  for (const workspace of workspaces) {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  workspaces.length = 0
})

function tempWorkspace() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-revert-'))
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

// 每个用例都从一个真实仓库开始：行尾与编辑器都固定住，撤销绝不能启动编辑器。
async function initRepo(root, name = 'work') {
  const work = path.join(root, name)
  fs.mkdirSync(work, { recursive: true })
  await git(work, ['init', '-q', '-b', 'main'])
  await git(work, ['config', 'user.name', 'Revert Fixture'])
  await git(work, ['config', 'user.email', 'revert@test.local'])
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
  const revert = new RevertService(repository, merge)
  return { work, commands, current, repository, merge, revert }
}

const userRecords = (commands) => commands.history().filter((record) => record.source === 'user')
const executedReverts = (commands) => commands.history().filter((record) => record.argv[1] === 'revert' && record.source === 'user' && !record.rejected)

// base + target + later：target 改 a.txt，HEAD 在 target 之后又加 c.txt。
// 撤销 target 后 a.txt 回到 base，c.txt 保留，新提交的父提交是 later。
async function setupRevert({ conflicting = false } = {}) {
  const work = await initRepo(tempWorkspace())
  write(work, 'a.txt', 'base\n')
  write(work, 'b.txt', 'base\n')
  await git(work, ['add', '-A'])
  await git(work, ['commit', '-q', '-m', 'chore: base'])
  const base = await rev(work)
  write(work, 'a.txt', 'target\n')
  await git(work, ['commit', '-q', '-am', 'feat: target'])
  const target = await rev(work)
  write(work, 'c.txt', 'later\n')
  await git(work, ['add', '-A'])
  await git(work, ['commit', '-q', '-m', 'feat: later'])
  let main = await rev(work)
  if (conflicting) {
    write(work, 'a.txt', 'main\n')
    await git(work, ['commit', '-q', '-am', 'feat: main'])
    main = await rev(work)
  }
  return { work, base, target, main, ...serviceFor(work) }
}

describe('v0.6.12 revert plans (real Git)', () => {
  it('creates a new commit that reverses the selected commit and keeps the original history', async () => {
    const { work, base, target, main, revert, commands } = await setupRevert()
    const prepared = await revert.prepareRevert({ commit: target })
    expect(prepared.ok, prepared.reason).toBe(true)
    expect(prepared.blocked).toBe(false)
    expect(prepared.plan).toMatchObject({ intent: REVERT_INTENT, argv: ['revert', '--no-edit', '--', target], cwd: work })
    expect(prepared.plan.displayCommand).toBe(`git revert --no-edit -- ${target}`)
    const { authoredAt, ...preview } = prepared.preview
    expect(authoredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    expect(preview).toEqual({
      commit: target,
      commitShort: target.slice(0, 7),
      subject: 'feat: target',
      author: 'Revert Fixture',
      parents: [base],
      branch: 'main',
      head: main,
      headShort: main.slice(0, 7),
      filesChanged: 1,
      expectedEmpty: false,
    })

    // 只预览（界面上的「取消」）：没有用户命令，HEAD 不动，也不进入回滚状态。
    expect(userRecords(commands)).toHaveLength(0)
    expect(await rev(work)).toBe(main)
    expect(marker(work, 'REVERT_HEAD')).toBe(false)
    expect(await status(work)).toBe('')

    const executed = await revert.executeRevert({ commit: target }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: true, blocked: false, outcome: 'reverted', reason: '' })
    expect(executed.execution.ok).toBe(true)
    expect(executed.execution.exitCode).toBe(0)
    expect(executed.execution.argv).toEqual(['git', 'revert', '--no-edit', '--', target])
    expect(executed.execution.cwd).toBe(work)
    expect(executed.state.files).toEqual([])
    expect(executed.head).toBe(await rev(work))

    // 新提交的父提交是撤销前的 HEAD；a.txt 被反向应用，c.txt 不受影响。
    expect(await rev(work, 'HEAD~1')).toBe(main)
    expect(read(work, 'a.txt')).toBe('base\n')
    expect(read(work, 'b.txt')).toBe('base\n')
    expect(read(work, 'c.txt')).toBe('later\n')
    expect(await status(work)).toBe('')
    // 原提交仍在历史中，分支引用没有改写。
    expect(await rev(work, target)).toBe(target)
    expect(trim(await git(work, ['merge-base', '--is-ancestor', target, 'HEAD']))).toBe('')
    expect(await git(work, ['log', '-1', '--format=%B'])).toContain(`This reverts commit ${target}.`)
    // 账本里恰好一条用户操作，argv 与真实执行完全一致。
    const user = userRecords(commands)
    expect(user).toHaveLength(1)
    expect(user[0]).toMatchObject({
      intent: REVERT_INTENT,
      ok: true,
      exitCode: 0,
      cwd: work,
      argv: ['git', 'revert', '--no-edit', '--', target],
      displayCommand: `git revert --no-edit -- ${target}`,
    })

    // 预览一次性：同一 operationId 再确认不会跑第二遍。
    const repeated = await revert.executeRevert({ commit: target }, prepared.plan.operationId)
    expect(repeated).toMatchObject({ ok: false, blocked: true, reason: PREVIEW_EXPIRED, execution: null })
    expect(userRecords(commands)).toHaveLength(1)
    expect(await rev(work)).toBe(executed.head)
  })

  it('reverts changes to Chinese and space-containing paths byte-for-byte', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, '文档/说明 文档.md', 'base chinese\n')
    write(work, 'src/带 空格 的 文件.txt', 'base spaces\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'base'])
    write(work, '文档/说明 文档.md', 'target chinese\n')
    write(work, 'src/带 空格 的 文件.txt', 'target spaces\n')
    await git(work, ['commit', '-q', '-am', 'target paths'])
    const target = await rev(work)

    const { revert } = serviceFor(work)
    const prepared = await revert.prepareRevert({ commit: target })
    expect(prepared.ok, prepared.reason).toBe(true)
    expect(prepared.preview.filesChanged).toBe(2)
    const executed = await revert.executeRevert({ commit: target }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: true, outcome: 'reverted' })
    expect(read(work, '文档/说明 文档.md')).toBe('base chinese\n')
    expect(read(work, 'src/带 空格 的 文件.txt')).toBe('base spaces\n')
    expect(await status(work)).toBe('')
  })

  it('reverts a root commit without requiring a parent commit', async () => {
    const root = tempWorkspace()
    const work = await initRepo(root)
    write(work, 'root.txt', 'root\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'root commit'])
    const rootCommit = await rev(work)
    write(work, 'later.txt', 'later\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'later'])
    const main = await rev(work)

    const { revert } = serviceFor(work)
    const prepared = await revert.prepareRevert({ commit: rootCommit })
    expect(prepared.ok, prepared.reason).toBe(true)
    expect(prepared.preview.parents).toEqual([])
    expect(prepared.preview.filesChanged).toBe(1)
    const executed = await revert.executeRevert({ commit: rootCommit }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: true, outcome: 'reverted' })
    expect(fs.existsSync(path.join(work, 'root.txt'))).toBe(false)
    expect(read(work, 'later.txt')).toBe('later\n')
    const parents = trim(await git(work, ['rev-list', '--parents', '-n', '1', 'HEAD'])).split(/\s+/)
    expect(parents).toHaveLength(2)
    expect(parents[1]).toBe(main)
  })

  it('reports an empty revert without creating a commit or leaving REVERT_HEAD', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, 'a.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'base'])
    write(work, 'a.txt', 'target\n')
    await git(work, ['commit', '-q', '-am', 'target'])
    const target = await rev(work)
    write(work, 'a.txt', 'base\n')
    await git(work, ['commit', '-q', '-am', 'manually restore base'])
    const main = await rev(work)

    const { revert, commands } = serviceFor(work)
    const prepared = await revert.prepareRevert({ commit: target })
    expect(prepared.ok, prepared.reason).toBe(true)
    expect(prepared.preview.expectedEmpty).toBe(true)
    const executed = await revert.executeRevert({ commit: target }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: false, outcome: 'empty' })
    expect(executed.reason).toContain('没有产生变更')
    expect(executed.execution.ok).toBe(false)
    expect(executed.execution.exitCode).toBe(1)
    // 真实空结果有 Git 自己的明确输出，不能只看“干净、HEAD 未动”。
    expect(executed.execution.stdout).toContain('nothing to commit, working tree clean')
    // 这是 revert 与 cherry-pick 的关键差异：空撤销不留下 REVERT_HEAD。
    expect(await rev(work)).toBe(main)
    expect(marker(work, 'REVERT_HEAD')).toBe(false)
    expect(await status(work)).toBe('')
    expect(executed.conflicts).toMatchObject({ unmergedCount: 0, operation: null })
    const records = executedReverts(commands)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ ok: false, exitCode: 1, intent: REVERT_INTENT })
  })

  it('reports index.lock failure as failed even when the preview expected an empty revert', async () => {
    const { work, target, revert, commands } = await setupRevert()
    const first = await revert.prepareRevert({ commit: target })
    expect(first.ok, first.reason).toBe(true)
    const firstExecuted = await revert.executeRevert({ commit: target }, first.plan.operationId)
    expect(firstExecuted).toMatchObject({ outcome: 'reverted' })

    const second = await revert.prepareRevert({ commit: target })
    expect(second.ok, second.reason).toBe(true)
    expect(second.preview.expectedEmpty).toBe(true)
    const headBefore = await rev(work)
    const indexBefore = await git(work, ['ls-files', '-s'])
    const contentBefore = read(work, 'a.txt')
    const lock = path.join(work, '.git', 'index.lock')
    fs.writeFileSync(lock, 'locked\n', 'utf8')
    try {
      const failed = await revert.executeRevert({ commit: target }, second.plan.operationId)
      expect(failed).toMatchObject({ ok: false, blocked: false, outcome: 'failed' })
      expect(failed.outcome).not.toBe('empty')
      expect(failed.reason).toContain('实际退出码')
      expect(failed.execution).toMatchObject({ ok: false, exitCode: 128 })
      expect(failed.execution.stderr).toContain('index.lock')
      // 失败没有制造新提交，也没有改动真实索引/工作区。
      expect(await rev(work)).toBe(headBefore)
      expect(await git(work, ['ls-files', '-s'])).toBe(indexBefore)
      expect(read(work, 'a.txt')).toBe(contentBefore)
      expect(await status(work)).toBe('')
      expect(marker(work, 'REVERT_HEAD')).toBe(false)
      expect(marker(work, 'MERGE_MSG')).toBe(false)
      const records = executedReverts(commands)
      const failedRecord = records.find((record) => record.ok === false && record.exitCode === 128)
      expect(failedRecord).toMatchObject({ intent: REVERT_INTENT, argv: ['git', 'revert', '--no-edit', '--', target] })
      expect(failedRecord.stderr).toContain('index.lock')
    } finally {
      fs.rmSync(lock, { force: true })
    }
  })

  it('reports a non-empty Git execution failure without misclassifying it as empty', async () => {
    const { work, target, revert, commands } = await setupRevert()
    const prepared = await revert.prepareRevert({ commit: target })
    expect(prepared.ok, prepared.reason).toBe(true)
    expect(prepared.preview.expectedEmpty).toBe(false)
    const headBefore = await rev(work)
    const indexBefore = await git(work, ['ls-files', '-s'])

    // 让 Git 在应用反向变更后无法创建签名提交：这是非空结果的真实执行失败。
    await git(work, ['config', 'commit.gpgsign', 'true'])
    await git(work, ['config', 'gpg.program', path.join(path.dirname(work), 'missing-gpg.exe').replace(/\\/g, '/')])
    await git(work, ['config', 'user.signingkey', '0123456789ABCDEF'])
    const executed = await revert.executeRevert({ commit: target }, prepared.plan.operationId)

    expect(executed).toMatchObject({ ok: false, blocked: false, outcome: 'failed' })
    expect(executed.outcome).not.toBe('empty')
    expect(executed.reason).toContain('实际退出码')
    // Git 2.45 以 128 报告签名失败，Git 2.56 以 1 报告；两者都伴随同一条
    // 签名诊断。只接受这两个已核实的真实失败码，并把实际值原样交给账本，
    // 不能用“任意非零”替代诊断核对。
    expect([1, 128]).toContain(executed.execution.exitCode)
    expect(executed.execution.ok).toBe(false)
    expect(`${executed.execution.stderr}`).toMatch(/gpg failed to sign the data/i)
    expect(`${executed.execution.stderr}`).toMatch(/failed to write commit object/i)
    expect(`${executed.execution.stdout}\n${executed.execution.stderr}`).not.toContain('nothing to commit, working tree clean')
    expect(isConfirmedEmptyRevert(executed.execution)).toBe(false)
    // 反向变更已经写入索引/工作区，但这个错误不是空结果，也没有停在回滚状态。
    expect(await rev(work)).toBe(headBefore)
    expect(await status(work)).toBe('M  a.txt')
    expect(read(work, 'a.txt')).toBe('base\n')
    expect(await git(work, ['ls-files', '-s'])).not.toBe(indexBefore)
    expect(marker(work, 'REVERT_HEAD')).toBe(false)
    const failedRecord = executedReverts(commands).find((record) => record.id === executed.execution.id)
    expect(failedRecord).toMatchObject({
      ok: false,
      exitCode: executed.execution.exitCode,
      argv: ['git', 'revert', '--no-edit', '--', target],
    })
    expect(failedRecord.stderr).toBe(executed.execution.stderr)
    expect(failedRecord.stderr).toMatch(/gpg failed to sign the data/i)
  })

  it('refuses merge commits, missing commits and malformed requests without running Git', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, 'a.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'base'])
    await git(work, ['switch', '-q', '-c', 'side'])
    write(work, 'side.txt', 'side\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'side'])
    await git(work, ['switch', '-q', 'main'])
    write(work, 'main.txt', 'main\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'main'])
    await git(work, ['merge', '--no-edit', '--', 'refs/heads/side'])
    const mergeCommit = await rev(work)
    const head = await rev(work)
    const { revert, commands } = serviceFor(work)

    const mergePrepared = await revert.prepareRevert({ commit: mergeCommit })
    expect(mergePrepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(mergePrepared.reason).toContain('不能撤销合并提交')

    const missing = await revert.prepareRevert({ commit: 'a'.repeat(40) })
    expect(missing).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(missing.reason).toContain('无法解析待撤销的提交')

    const partial = await revert.prepareRevert({ commit: mergeCommit.slice(0, 7) })
    expect(partial.ok).toBe(false)
    expect(partial.reason).toContain('完整的提交 ID')

    const unknownKey = await revert.prepareRevert({ commit: mergeCommit, argv: ['revert', '--abort'] })
    expect(unknownKey.ok).toBe(false)
    expect(unknownKey.reason).toContain('不支持')

    expect(await rev(work)).toBe(head)
    expect(marker(work, 'REVERT_HEAD')).toBe(false)
    expect(userRecords(commands)).toHaveLength(0)
  })
})

describe('v0.6.12 stale revert plans (real Git)', () => {
  it('expires the plan when HEAD moves or the branch switches after the preview', async () => {
    const { work, target, revert, commands } = await setupRevert()
    const prepared = await revert.prepareRevert({ commit: target })
    expect(prepared.ok, prepared.reason).toBe(true)
    await git(work, ['commit', '-q', '--allow-empty', '-m', 'chore: later'])
    const headAfter = await rev(work)

    const executed = await revert.executeRevert({ commit: target }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(executed.reason).toContain('提交在预览后发生了变化')
    expect(executed.record).toMatchObject({
      rejected: true,
      source: 'user',
      intent: REVERT_INTENT,
      displayCommand: '本地校验拒绝，未执行 Git 命令',
      argv: ['git', 'revert', '--no-edit', '--', target],
    })
    expect(await rev(work)).toBe(headAfter)
    expect(marker(work, 'REVERT_HEAD')).toBe(false)
    expect(executedReverts(commands)).toHaveLength(0)

    // 同一提交、不同分支名：旧计划同样失效。
    const second = await revert.prepareRevert({ commit: target })
    expect(second.ok, second.reason).toBe(true)
    await git(work, ['switch', '-q', '-c', 'feature'])
    expect(await rev(work)).toBe(headAfter)
    const switched = await revert.executeRevert({ commit: target }, second.plan.operationId)
    expect(switched).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(switched.reason).toContain('当前分支在预览后发生了变化')
    expect(await rev(work)).toBe(headAfter)
    expect(executedReverts(commands)).toHaveLength(0)
  })

  it('expires the plan when the worktree becomes dirty or the repository changes', async () => {
    const { work, target, main, revert, commands, current } = await setupRevert()
    const prepared = await revert.prepareRevert({ commit: target })
    expect(prepared.ok, prepared.reason).toBe(true)
    write(work, 'dirty.txt', 'dirty\n')
    const dirty = await revert.executeRevert({ commit: target }, prepared.plan.operationId)
    expect(dirty).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(dirty.reason).toContain('工作区在预览后出现了改动')
    expect(await rev(work)).toBe(main)
    expect(await status(work)).toBe('?? dirty.txt')
    expect(executedReverts(commands)).toHaveLength(0)

    fs.rmSync(path.join(work, 'dirty.txt'))
    const second = await revert.prepareRevert({ commit: target })
    expect(second.ok, second.reason).toBe(true)
    const other = await initRepo(path.dirname(work), 'other')
    write(other, 'other.txt', 'other\n')
    await git(other, ['add', '-A'])
    await git(other, ['commit', '-q', '-m', 'chore: other'])
    const otherHead = await rev(other)
    current.root = other
    const crossRepo = await revert.executeRevert({ commit: target }, second.plan.operationId)
    expect(crossRepo).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(crossRepo.reason).toContain('切换了仓库')
    expect(await rev(other)).toBe(otherHead)
    expect(await rev(work)).toBe(main)
    expect(executedReverts(commands)).toHaveLength(0)
  })

  it('expires the plan when the index is changed after the preview', async () => {
    const { work, target, main, revert, commands } = await setupRevert()
    const prepared = await revert.prepareRevert({ commit: target })
    expect(prepared.ok, prepared.reason).toBe(true)
    write(work, 'a.txt', 'staged after preview\n')
    await git(work, ['add', 'a.txt'])
    expect(await status(work)).toBe('M  a.txt')
    const executed = await revert.executeRevert({ commit: target }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(executed.reason).toContain('工作区在预览后出现了改动')
    expect(await rev(work)).toBe(main)
    expect(read(work, 'a.txt')).toBe('staged after preview\n')
    expect(await status(work)).toBe('M  a.txt')
    expect(executedReverts(commands)).toHaveLength(0)
  })

  it('blocks an ignored path at the source location after a directory rename', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'dir/a\n')
    write(work, 'dir/a', 'base\n')
    write(work, 'dir/b', 'b\n')
    await git(work, ['add', '-f', '.gitignore', 'dir/a', 'dir/b'])
    await git(work, ['commit', '-q', '-m', 'base'])
    await git(work, ['switch', '-q', '-c', 'topic'])
    write(work, 'dir/a', 'target\n')
    await git(work, ['commit', '-q', '-am', 'change dir/a'])
    const target = await rev(work)
    await git(work, ['switch', '-q', 'main'])
    await git(work, ['mv', 'dir', 'newdir'])
    await git(work, ['commit', '-q', '-m', 'rename dir'])
    const main = await rev(work)
    // 当前分支只有 newdir/a；旧路径 dir/a 变成被忽略的本地文件。
    write(work, 'dir/a', 'LOCAL\n')
    expect(await status(work)).toBe('')

    const { revert, commands } = serviceFor(work)
    const prepared = await revert.prepareRevert({ commit: target })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('dir/a')
    expect(read(work, 'dir/a')).toBe('LOCAL\n')
    expect(read(work, 'newdir/a')).toBe('base\n')
    expect(await rev(work)).toBe(main)
    expect(executedReverts(commands)).toHaveLength(0)
  })

  it('blocks an ignored dangling symlink that would be replaced by the revert', async (ctx) => {
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'link\n')
    write(work, 'link', 'tracked base\n')
    await git(work, ['add', '-f', '.gitignore', 'link'])
    await git(work, ['commit', '-q', '-m', 'base'])
    await git(work, ['rm', '-q', 'link'])
    await git(work, ['commit', '-q', '-m', 'delete link'])
    const target = await rev(work)
    const link = path.join(work, 'link')
    const missing = path.join(path.dirname(work), 'missing-target')
    try {
      fs.symlinkSync(missing, link, 'file')
    } catch (error) {
      ctx.skip(`当前 Windows 环境无法创建符号链接（${error.code || error.message}）；请在开发者模式或具备权限的环境重跑`)
      return
    }
    expect(await status(work)).toBe('')
    const { revert, commands } = serviceFor(work)
    const prepared = await revert.prepareRevert({ commit: target })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(prepared.reason).toContain('link')
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
    expect(fs.readlinkSync(link)).toBe(missing)
    expect(fs.existsSync(missing)).toBe(false)
    expect(executedReverts(commands)).toHaveLength(0)
  })

  it('rejects a target path whose ancestor becomes a file after preview without writing', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, 'src/file.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'base'])
    write(work, 'src/file.txt', 'target\n')
    await git(work, ['commit', '-q', '-am', 'target'])
    const target = await rev(work)
    const { revert, commands } = serviceFor(work)
    const prepared = await revert.prepareRevert({ commit: target })
    expect(prepared.ok, prepared.reason).toBe(true)

    // 目标路径 src/file.txt 的上级 src 在预览后变成普通文件。
    fs.rmSync(path.join(work, 'src'), { recursive: true, force: true })
    write(work, 'src', 'not a directory\n')
    const headBefore = await rev(work)
    const indexBefore = await git(work, ['ls-files', '-s'])
    const executed = await revert.executeRevert({ commit: target }, prepared.plan.operationId)
    expect(executed).toMatchObject({
      ok: false,
      blocked: true,
      outcome: 'failed',
      execution: null,
      reasonCode: 'target-path-unreadable',
    })
    expect(executed.reasonParams.issues[0]).toMatchObject({
      cause: 'not-directory',
      path: 'src/file.txt',
      ancestor: 'src',
    })
    expect(executed.record).toMatchObject({ rejected: true })
    expect(await rev(work)).toBe(headBefore)
    expect(await git(work, ['ls-files', '-s'])).toBe(indexBefore)
    expect(await status(work)).toContain('?? src')
    expect(await status(work)).toContain('D src/file.txt')
    expect(read(work, 'src')).toBe('not a directory\n')
    expect(marker(work, 'REVERT_HEAD')).toBe(false)
    expect(executedReverts(commands)).toHaveLength(0)
  })

  it('blocks ignored content that appears after preview and leaves it untouched', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'foo/cache\nfoo/nested/cache2\n')
    write(work, 'foo', 'BASE\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'base'])
    await git(work, ['rm', '-q', 'foo'])
    await git(work, ['commit', '-q', '-m', 'delete foo'])
    const target = await rev(work)
    const { revert, commands } = serviceFor(work)
    const prepared = await revert.prepareRevert({ commit: target })
    expect(prepared.ok, prepared.reason).toBe(true)

    // 预览后把目标路径 foo 变成目录，并放入嵌套的被忽略缓存文件。
    fs.mkdirSync(path.join(work, 'foo'))
    write(work, 'foo/cache', 'CACHE\n')
    write(work, 'foo/nested/cache2', 'CACHE2\n')
    const headBefore = await rev(work)
    const indexBefore = await git(work, ['ls-files', '-s'])
    const executed = await revert.executeRevert({ commit: target }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: true, execution: null })
    expect(executed.reason).toContain('foo/cache')
    expect(executed.reason).toContain('foo/nested/cache2')
    expect(executed.reason).toContain('预览后')
    expect(read(work, 'foo/cache')).toBe('CACHE\n')
    expect(read(work, 'foo/nested/cache2')).toBe('CACHE2\n')
    expect(await rev(work)).toBe(headBefore)
    expect(await git(work, ['ls-files', '-s'])).toBe(indexBefore)
    expect(marker(work, 'REVERT_HEAD')).toBe(false)
    expect(executedReverts(commands)).toHaveLength(0)
  })
})

describe('v0.6.12 revert protection (real Git)', () => {
  it('refuses a dirty worktree, staged changes and unmerged index entries', async () => {
    const { work, target, main, revert, commands } = await setupRevert()
    write(work, 'a.txt', 'dirty\n')
    write(work, 'untracked.txt', 'untracked\n')
    const dirty = await revert.prepareRevert({ commit: target })
    expect(dirty).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(dirty.reason).toContain('未提交的变更')
    expect(read(work, 'a.txt')).toBe('dirty\n')
    expect(read(work, 'untracked.txt')).toBe('untracked\n')
    expect(await rev(work)).toBe(main)

    fs.rmSync(path.join(work, 'untracked.txt'))
    await git(work, ['add', 'a.txt'])
    const staged = await revert.prepareRevert({ commit: target })
    expect(staged).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(staged.reason).toContain('移除这些改动')
    expect(staged.reason).not.toContain('暂存后')

    // 制造真实的未合并索引，但不留 MERGE_HEAD：stash apply 的冲突同样必须拦住。
    await git(work, ['reset', '-q', '--hard', 'HEAD'])
    write(work, 'a.txt', 'stashed\n')
    await git(work, ['stash', 'push', '-q', '-m', 'stashed change'])
    write(work, 'a.txt', 'committed\n')
    await git(work, ['commit', '-q', '-am', 'committed change'])
    await gitFails(work, ['stash', 'apply'])
    const unmerged = await revert.prepareRevert({ commit: target })
    expect(unmerged).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(unmerged.reason).toContain('未解决的冲突文件')
    expect(userRecords(commands)).toHaveLength(0)
  })

  it('refuses while a merge or revert is already in progress and in detached HEAD', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, 'a.txt', 'base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'base'])
    await git(work, ['switch', '-q', '-c', 'side'])
    write(work, 'a.txt', 'side\n')
    await git(work, ['commit', '-q', '-am', 'side'])
    const side = await rev(work)
    await git(work, ['switch', '-q', 'main'])
    write(work, 'a.txt', 'main\n')
    await git(work, ['commit', '-q', '-am', 'main'])
    await gitFails(work, ['merge', '--no-edit', '--', 'refs/heads/side'])
    expect(marker(work, 'MERGE_HEAD')).toBe(true)
    const { revert, commands } = serviceFor(work)
    const blocked = await revert.prepareRevert({ commit: side })
    expect(blocked).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(blocked.reason).toContain('合并')
    await git(work, ['merge', '--abort'])

    // 直接构造一个真实 revert 冲突，确认 REVERT_HEAD 保护。
    write(work, 'a.txt', 'conflict main\n')
    await git(work, ['commit', '-q', '-am', 'conflict main'])
    const target = await rev(work, 'HEAD~1')
    await gitFails(work, ['revert', '--no-edit', '--', target])
    expect(marker(work, 'REVERT_HEAD')).toBe(true)
    const reverting = await revert.prepareRevert({ commit: side })
    expect(reverting).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(reverting.reason).toContain('回滚提交')
    await git(work, ['revert', '--abort'])
    expect(marker(work, 'REVERT_HEAD')).toBe(false)

    await git(work, ['switch', '-q', '--detach'])
    const detached = await revert.prepareRevert({ commit: side })
    expect(detached).toMatchObject({ ok: false, blocked: true, plan: null })
    expect(detached.reason).toContain('分离 HEAD')
    expect(userRecords(commands)).toHaveLength(0)
  })

  it('refuses to overwrite an ignored local file that would be restored by the revert', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, 'ignored.txt', 'tracked base\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'base with tracked file'])
    write(work, '.gitignore', 'ignored.txt\n')
    await git(work, ['rm', '-q', 'ignored.txt'])
    await git(work, ['add', '.gitignore'])
    await git(work, ['commit', '-q', '-m', 'delete and ignore'])
    const target = await rev(work)
    // 被忽略文件从不出现在 status 里，所以「工作区干净」挡不住覆盖。
    write(work, 'ignored.txt', 'local scratch\n')
    expect(await status(work)).toBe('')

    const { revert, commands } = serviceFor(work)
    const prepared = await revert.prepareRevert({ commit: target })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('被忽略的本地文件')
    expect(prepared.reason).toContain('ignored.txt')
    expect(read(work, 'ignored.txt')).toBe('local scratch\n')
    expect(await rev(work)).toBe(target)
    expect(marker(work, 'REVERT_HEAD')).toBe(false)
    expect(executedReverts(commands)).toHaveLength(0)
  })

  it('blocks a file target that would replace a directory with ignored content', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'foo/cache\n')
    write(work, 'foo', 'BASE\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'base'])
    await git(work, ['rm', '-q', 'foo'])
    await git(work, ['commit', '-q', '-m', 'delete foo'])
    const target = await rev(work)
    fs.mkdirSync(path.join(work, 'foo'))
    write(work, 'foo/cache', 'CACHE\n')
    expect(await status(work)).toBe('')
    const { revert, commands } = serviceFor(work)
    const prepared = await revert.prepareRevert({ commit: target })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toContain('foo/cache')
    expect(read(work, 'foo/cache')).toBe('CACHE\n')
    expect(await rev(work)).toBe(target)
    expect(executedReverts(commands)).toHaveLength(0)
  })

  it('blocks a file/directory conflict before Git writes its alternative path', async () => {
    const work = await initRepo(tempWorkspace())
    write(work, '.gitignore', 'foo~*\n')
    write(work, 'foo', 'BASE\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'base'])
    await git(work, ['rm', '-q', 'foo'])
    await git(work, ['commit', '-q', '-m', 'delete foo'])
    const target = await rev(work)
    fs.mkdirSync(path.join(work, 'foo'))
    write(work, 'foo/bar', 'TARGET DIR\n')
    await git(work, ['add', '-A'])
    await git(work, ['commit', '-q', '-m', 'add foo directory'])
    const main = await rev(work)
    expect(await status(work)).toBe('')

    const { revert, commands } = serviceFor(work)
    const prepared = await revert.prepareRevert({ commit: target })
    expect(prepared).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(prepared.reason).toMatch(/文件与目录|替代路径/)
    expect(fs.lstatSync(path.join(work, 'foo')).isDirectory()).toBe(true)
    expect(read(work, 'foo/bar')).toBe('TARGET DIR\n')
    expect(await rev(work)).toBe(main)
    expect(marker(work, 'REVERT_HEAD')).toBe(false)
    expect(executedReverts(commands)).toHaveLength(0)
  })
})

describe('v0.6.12 revert conflicts (real Git)', () => {
  it('reports a real conflict and keeps Git recovery state until the terminal resolves it', async () => {
    const { work, target, main, revert, commands } = await setupRevert({ conflicting: true })
    const prepared = await revert.prepareRevert({ commit: target })
    expect(prepared.ok, prepared.reason).toBe(true)

    const executed = await revert.executeRevert({ commit: target }, prepared.plan.operationId)
    expect(executed).toMatchObject({ ok: false, blocked: false, outcome: 'conflict' })
    expect(executed.reason).toContain('git revert --continue')
    expect(executed.execution.ok).toBe(false)
    expect(executed.execution.exitCode).toBe(1)
    // Git 停在回滚状态，HEAD 不动，真实索引里有一个文件的三条 stage 记录。
    expect(marker(work, 'REVERT_HEAD')).toBe(true)
    expect(await rev(work)).toBe(main)
    const unmergedRaw = await git(work, ['ls-files', '-u', '-z'])
    expect(unmergedRaw.split('\0').filter(Boolean)).toHaveLength(3)
    expect(executed.conflicts).toMatchObject({ ok: true, unmergedCount: 1, operation: 'revert' })
    expect(executed.conflicts.files.map((file) => file.path)).toEqual(['a.txt'])
    expect(executed.conflicts.files[0]).toMatchObject({ path: 'a.txt', code: 'UU' })
    expect(read(work, 'a.txt')).toContain('<<<<<<<')
    expect(read(work, 'a.txt')).toContain('>>>>>>>')
    // 再次预览必须被拦住，且不做任何写入。
    const during = await revert.prepareRevert({ commit: target })
    expect(during).toMatchObject({ ok: false, blocked: true, plan: null, preview: null })
    expect(during.reason).toContain('回滚提交')

    // 全部冲突标记为已处理后，REVERT_HEAD 仍在；恢复命令必须继续可用。
    await git(work, ['add', 'a.txt'])
    expect(marker(work, 'REVERT_HEAD')).toBe(true)
    expect((await revert.repository.state(work)).operation).toBe('revert')
    expect(await status(work)).toBe('M  a.txt')

    // 首版不提供应用内继续/中止；用真实 Git 中止恢复现场。
    await git(work, ['revert', '--abort'])
    expect(marker(work, 'REVERT_HEAD')).toBe(false)
    expect(await rev(work)).toBe(main)
    expect(await status(work)).toBe('')
    const records = executedReverts(commands)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ ok: false, exitCode: 1, intent: REVERT_INTENT })
  })
})
