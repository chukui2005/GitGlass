const fs = require('node:fs')
const path = require('node:path')
const { workspaceDiff } = require('../../electron/untracked-preview.cjs')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')
const { reviewServices } = require('../support/review-repo.cjs')

async function fixture() {
  const tree = temporaryWorktrees()
  globalThis.onTestFinished(tree.cleanup)
  await tree.init()
  const { commands, repository } = reviewServices(tree.main)
  const local = name => path.join(tree.main, name)
  const show = name => workspaceDiff(repository, { path: name, area: 'unstaged', status: 'added' })
  const write = (name, text) => fs.writeFileSync(local(name), text)
  return { ...tree, commands, repository, local, show, write }
}

it('previews an exact new text file without writing the index, retaining text in the ledger or granting patch commands', async () => {
  const { commands, local, write, show } = await fixture()
  const index = fs.readFileSync(local('.git/index'))
  write('view[2].txt', 'private text\r\n第二行\nhttps://user:secret@example.com/private')
  write('view2.txt', 'never read the neighbor')
  const result = await show('view[2].txt')
  expect(result.ok).toBe(true)
  expect(result.untracked).toBe(true)
  expect(result.stdout).toContain('@@ -0,0 +1,3 @@\n+private text\n+第二行\n+https://example.com/private')
  expect(result.stdout).toContain('\\ No newline at end of file')
  expect(result.stdout).not.toContain('secret')
  expect(result).not.toHaveProperty('snapshot')
  expect(JSON.stringify(commands.history())).not.toContain('private text')
  expect(fs.readFileSync(local('.git/index'))).toEqual(index)
  expect(fs.readFileSync(local('view2.txt'), 'utf8')).toBe('never read the neighbor')
})

it('explains ignored, binary, oversized, empty and invalid paths without returning their contents', async () => {
  const { write, show, local, directory } = await fixture()
  write('private.ignored', 'keep private')
  write('binary.dat', Buffer.from([0, 1]))
  write('large.md', 'x'.repeat(512 * 1024 + 1))
  write('lines.txt', 'a\n'.repeat(4097))
  write('limit.txt', 'a\n'.repeat(4095) + 'last')
  expect((await show('limit.txt')).stdout).toContain('@@ -0,0 +1,4096 @@')
  write('empty.txt', '')
  const outside = path.join(directory, 'other')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'session'), 'keep private')
  fs.symlinkSync(outside, local('link'), 'junction')
  for (const [file, reason] of [
    ['private.ignored', '忽略规则'], ['binary.dat', 'UTF-8'], ['large.md', '预览上限'], ['lines.txt', '预览上限'],
    ['empty.txt', '空的新文件'], ['link/session', '无法安全'], ['../other/session', '无法安全'], ['.git/config', '无法安全'],
  ]) {
    const result = await show(file)
    expect(result.previewMessage, file).toContain(reason)
    expect(result.stdout).toBe('')
    expect(result).not.toHaveProperty('snapshot')
  }
})

it('leaves intent-to-add files and normal tracked changes on the actual Git diff path', async () => {
  const { write, show, git, repository } = await fixture()
  write('intent.md', 'track me\n')
  await git(['add', '--intent-to-add', '--', 'intent.md'])
  const actual = await show('intent.md')
  expect(actual.stdout).toContain('+track me')
  expect(actual.snapshot).toBeTruthy()
  write('app.txt', 'new text\n')
  const tracked = await workspaceDiff(repository, { path: 'app.txt', area: 'unstaged', status: 'modified' })
  expect(tracked.stdout).toContain('-initial')
  expect(tracked.snapshot).toBeTruthy()
})

it('previews the untracked copy when the same path has a staged deletion', async () => {
  const { git, show, write } = await fixture()
  await git(['rm', '--cached', '--', 'app.txt'])
  write('app.txt', 'replacement\n')
  const before = await git(['status', '--porcelain'])
  expect(before).toBe('D  app.txt\n?? app.txt')
  expect(await show('app.txt')).toMatchObject({ untracked: true, stdout: expect.stringContaining('+replacement') })
  expect(await git(['status', '--porcelain'])).toBe(before)
})

it('distinguishes an incomplete check from a confirmed status change', async () => {
  const { commands, write, show } = await fixture()
  write('file.txt', 'keep private')
  for (const record of [{ ok: false }, { ok: true, outputTruncated: true }]) {
    commands.runCapturingOutput = async () => ({ record: { ...record, stdout: '' }, stdout: '?? file.txt\0' })
    const result = await show('file.txt')
    expect(result.previewMessage).toContain('无法核对')
    expect(result.stdout).toBe('')
  }
})

it.each(['hard link', 'replacement'])('stops when the path becomes a %s during the status check', async kind => {
  const { write, show, commands, directory, local } = await fixture()
  write('swap.md', 'original\n')
  const outside = path.join(directory, 'outside.md')
  fs.writeFileSync(outside, 'different user data')
  const run = commands.runCapturingOutput.bind(commands)
  commands.runCapturingOutput = async request => {
    const result = await run(request)
    fs.unlinkSync(local('swap.md'))
    if (kind === 'hard link') fs.linkSync(outside, local('swap.md'))
    else fs.renameSync(outside, local('swap.md'))
    return result
  }
  const result = await show('swap.md')
  expect(result.previewMessage).toContain('无法安全')
  expect(result.stdout).toBe('')
})
