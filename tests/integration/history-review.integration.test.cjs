const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')

let cwd
afterEach(() => { if (cwd) fs.rmSync(cwd, { recursive: true, force: true }); cwd = null })

async function setup() {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-history-'))
  const commands = new GitCommandService()
  const run = (argv) => commands.run({ argv, intent: 'Fixture', source: 'background', cwd })
  for (const argv of [['init', '-b', 'main'], ['config', 'user.name', 'History Test'], ['config', 'user.email', 'history@test.local']]) expect((await run(argv)).ok).toBe(true)
  fs.writeFileSync(path.join(cwd, 'before.txt'), 'one\n')
  expect((await run(['add', '--', 'before.txt'])).ok).toBe(true); expect((await run(['commit', '-m', 'feat: first history commit'])).ok).toBe(true)
  fs.appendFileSync(path.join(cwd, 'before.txt'), 'two\n')
  expect((await run(['add', '--', 'before.txt'])).ok).toBe(true); expect((await run(['commit', '-m', 'feat: amend tracked file'])).ok).toBe(true)
  expect((await run(['mv', 'before.txt', 'very-long-renamed-history-file.txt'])).ok).toBe(true)
  expect((await run(['commit', '-m', 'refactor: rename history file'])).ok).toBe(true)
  return { commands, repository: new RepositoryService(commands, () => cwd) }
}

describe('real history and review integration', () => {
  it('keeps history, tracking checks and single-file diffs literal for bracketed paths', async () => {
    const { commands, repository } = await setup()
    const selected = 'note[1].txt'
    const sibling = 'note1.txt'
    const run = async argv => {
      const result = await commands.run({ argv, intent: 'Fixture', source: 'background', cwd })
      expect(result.ok).toBe(true)
    }
    fs.writeFileSync(path.join(cwd, selected), 'selected text\n')
    fs.writeFileSync(path.join(cwd, sibling), 'other text\n')
    await run(['add', '--', '.'])
    await run(['commit', '-m', 'both files'])
    fs.appendFileSync(path.join(cwd, sibling), 'sibling edit\n')
    await run(['commit', '-am', 'sibling only'])
    const [later, original] = (await repository.commits()).commits
    const history = await repository.fileHistory(selected)
    expect(history.ok).toBe(true)
    expect(history.entries.map(entry => entry.hash)).toEqual([original.hash])
    const first = await repository.fileCommitDiff(original.hash, selected)
    expect(first.diff).toContain('+selected text')
    expect(first.diff).not.toContain('other text')
    expect(await repository.fileCommitDiff(later.hash, selected)).toMatchObject({ ok: true, diff: '' })
    // This literal name is absent but the unescaped pattern would match note1.txt.
    expect(await repository.fileHistory('note[12].txt')).toMatchObject({ ok: false, entries: [] })
  })

  it('reads commits, commit details, comparisons, and followed file history as background records', async () => {
    const { commands, repository } = await setup()
    const history = await repository.commits()
    expect(history.commits).toHaveLength(3)
    expect(history.commits[0]).toMatchObject({ hash: expect.stringMatching(/^[0-9a-f]{40}$/), parents: [expect.any(String)], subject: 'refactor: rename history file' })
    // V0.5.2：提交历史包含作者邮箱与 refs，用于列表元信息和 HEAD 标记。
    expect(history.commits[0].authorEmail).toBe('history@test.local')
    expect(history.commits[0].refs.some((ref) => ref.includes('HEAD'))).toBe(true)
    expect(history.commits[2].parents).toEqual([])
    const detail = await repository.commitDetail(history.commits[0].hash)
    expect(detail.ok).toBe(true)
    expect(detail.detail.argv).toEqual(['git', 'show', '--no-show-signature', '--no-ext-diff', '--diff-merges=first-parent', '--format=%B%x1e%an%x1f%ae%x1f%aI', '--shortstat', '--find-renames', history.commits[0].hash])
    // V0.5.2：详情解析出完整说明、作者邮箱与变更统计。
    expect(detail.message).toBe('refactor: rename history file')
    expect(detail.authorName).toBe('History Test')
    expect(detail.authorEmail).toBe('history@test.local')
    expect(detail.filesChanged).toBe(1)
    expect(detail.insertions).toBe(0)
    expect(detail.deletions).toBe(0)
    expect(detail.changedFiles.some((file) => file.path === 'very-long-renamed-history-file.txt')).toBe(true)
    const diff = await repository.commitDiff(history.commits[0].hash)
    expect(diff.record.argv).toEqual(['git', 'show', '--no-ext-diff', '--diff-merges=first-parent', '--format=', '--find-renames', history.commits[0].hash])
    expect(diff.binary).toBe(false)
    const comparison = await repository.compareCommits(history.commits[2].hash, history.commits[0].hash)
    expect(comparison.record.argv).toEqual(['git', 'diff', '--no-ext-diff', '--find-renames', history.commits[2].hash, history.commits[0].hash])
    const fileHistory = await repository.fileHistory('very-long-renamed-history-file.txt')
    expect(fileHistory.entries.length).toBeGreaterThanOrEqual(2)
    expect(fileHistory.entries[0]).toMatchObject({ path: 'very-long-renamed-history-file.txt', oldPath: 'before.txt' })
    const first = fileHistory.entries.at(-1)
    expect(first.path).toBe('before.txt')
    expect((await repository.fileCommitDiff(first.hash, first.path)).diff).toContain('+one')
    expect(fileHistory.record.argv).toEqual(['git', 'log', '--no-show-signature', '-50', '--follow', '--no-notes', '--no-color', '--no-ext-diff', '--no-textconv', '--diff-merges=first-parent', '--name-status', '-z', '--date=iso-strict', '--pretty=format:%H%x1f%h%x1f%P%x1f%s%x1f%an%x1f%aI%x1f%D', '--', 'very-long-renamed-history-file.txt'])
    const fileDiff = await repository.fileCommitDiff(history.commits[0].hash, 'very-long-renamed-history-file.txt')
    expect(fileDiff.record.argv).toEqual(['git', 'show', '--no-ext-diff', '--diff-merges=first-parent', '--format=', history.commits[0].hash, '--', 'very-long-renamed-history-file.txt'])
    expect((await repository.commitDiff('not-a-sha')).ok).toBe(false)
    expect((await repository.fileHistory('missing.txt')).ok).toBe(false)
    // 仓库刷新后选中的提交可能失效：比较失败给出中文原因与建议。
    const stale = await repository.compareCommits('0'.repeat(40), history.commits[0].hash)
    expect(stale.ok).toBe(false)
    expect(stale.reason).toContain('提交不存在')
    expect(stale.suggestion).toContain('重新选择')
    // 所有历史相关读取都归类为系统读取，可审计且不伪造用户操作。
    expect(commands.history().filter((record) => record.intent !== 'Fixture').every((record) => record.source === 'background')).toBe(true)
  }, 20_000)

  it('flags binary diffs so the UI can explain them in Chinese', async () => {
    const { commands, repository } = await setup()
    const run = (argv) => commands.run({ argv, intent: 'Fixture', source: 'background', cwd })
    fs.writeFileSync(path.join(cwd, 'logo.bin'), Buffer.from([0, 1, 2, 3, 4, 5]))
    await run(['add', '--', 'logo.bin'])
    await run(['commit', '-m', 'test: add binary file'])
    const history = await repository.commits()
    const commitDiff = await repository.commitDiff(history.commits[0].hash)
    expect(commitDiff.ok).toBe(true)
    expect(commitDiff.binary).toBe(true)
    const fileDiff = await repository.fileCommitDiff(history.commits[0].hash, 'logo.bin')
    expect(fileDiff.ok).toBe(true)
    expect(fileDiff.binary).toBe(true)
    const detail = await repository.commitDetail(history.commits[0].hash)
    expect(detail.filesChanged).toBe(1)
  }, 20_000)

  it('shows the real diff for a file deleted in that commit', async () => {
    const { commands, repository } = await setup()
    const run = (argv) => commands.run({ argv, intent: 'Fixture', source: 'background', cwd })
    fs.writeFileSync(path.join(cwd, 'temp-module.js'), "console.log('temporary')\n")
    await run(['add', '--', 'temp-module.js'])
    await run(['commit', '-m', 'test: add temp module'])
    fs.rmSync(path.join(cwd, 'temp-module.js'))
    await run(['add', '--', 'temp-module.js'])
    await run(['commit', '-m', 'test: delete temp module'])
    const history = await repository.commits()
    const deleted = await repository.fileCommitDiff(history.commits[0].hash, 'temp-module.js')
    expect(deleted.ok).toBe(true)
    expect(deleted.diff).toContain('-console.log')
    expect(deleted.diff).toContain('deleted file mode')
    // 重命名提交中被移除的旧路径同样可以查看该提交中的真实 Diff。
    const renamed = await repository.fileCommitDiff(history.commits[2].hash, 'before.txt')
    expect(renamed.ok).toBe(true)
    expect(renamed.diff).toContain('before.txt')
  }, 20_000)

  it('explains a repository without commits with a Chinese reason', async () => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-empty-'))
    const commands = new GitCommandService()
    const repository = new RepositoryService(commands, () => cwd)
    await commands.run({ argv: ['init', '-b', 'main'], intent: 'Fixture', source: 'background', cwd })
    const history = await repository.commits()
    expect(history.commits).toEqual([])
    expect(history.reason).toBe('此仓库还没有提交记录。')
  }, 20_000)

  it('caps large diff collection without changing the Git command', async () => {
    const { repository } = await setup()
    fs.writeFileSync(path.join(cwd, 'large.txt'), `${'x'.repeat(220)}\n`.repeat(5_000))
    const commands = repository.commands
    const run = (argv) => commands.run({ argv, intent: 'Fixture', source: 'background', cwd })
    await run(['add', '--', 'large.txt']); await run(['commit', '-m', 'test: large diff'])
    const history = await repository.commits()
    const result = await repository.commitDiff(history.commits[0].hash)
    expect(result.truncated).toBe(true)
    expect(Buffer.byteLength(result.diff)).toBeLessThanOrEqual(1024 * 1024)
  }, 20_000)
})
