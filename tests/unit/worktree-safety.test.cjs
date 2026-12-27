const path = require('node:path')
const { creation } = require('../../electron/worktree-creation.cjs')
const { trackedFiles } = require('../../electron/worktree-removal.cjs')
const { WorktreeError } = require('../../electron/worktree-inventory.cjs')
const { WorktreeService } = require('../../electron/worktree-service.cjs')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')

const oid = 'a'.repeat(40)
const basic = { kind: 'create', base: 'HEAD', branch: 'fix', parent: process.cwd(), name: 'feature' }
const inventory = {
  trees: [{ path: process.cwd(), current: true, branch: 'main', head: oid }],
  branches: [{ name: 'main', head: oid }], common: path.join(process.cwd(), '.git'),
}
const repository = {
  cwd: process.cwd(),
  commands: {
    runCapturingOutput: async ({ argv }) => ({
      record: { ok: true }, stdout: (argv[0] === 'check-ref-format' ? argv[2] : oid) + '\n',
    }),
  },
}

it('rejects unreviewed options, invalid references and paths including Windows devices', async () => {
  for (const name of ['..', '.', '.git', 'git~1', 'NUL', 'COM9.log', 'COM¹.txt', 'aux .txt', 'CONOUT$',
    'foo*', 'a/b', '..\\foo', 'hello\n', 'name.', 'trailing ', ' a', 'A'.repeat(101), 'wrong\ud800', 0]) {
    await expect(creation(repository, inventory, { ...basic, name })).rejects.toThrow(/文件夹名/)
  }
  for (const change of [
    { parent: './relative' }, { parent: process.cwd() + '/..' }, { parent: null },
    { branch: 'a\0b' }, { branch: '@' }, { branch: 'bad\udc00' }, { force: true }, { cwd: '/' },
    { argv: ['worktree', 'prune'] }, { kind: 'prune' }, { base: 'origin/unknown' },
  ]) {
    await expect(creation(repository, inventory, { ...basic, ...change })).rejects.toThrow(WorktreeError)
  }
})

it('only accepts complete ordinary file entries for a conservative removal', () => {
  const normal = 'H 100644 ' + oid + ' 0\tfolder/app.js\0'
  expect(trackedFiles(normal).get('folder/app.js')).toBe(oid)
  expect(trackedFiles('').size).toBe(0)
  for (const output of [
    normal.slice(0, -1), normal + normal, normal.replace('100644', '160000'), normal.replace('100644', '120000'),
    normal.replace('H', 'h'), normal.replace('H', 'S'), normal.replace(' 0\t', ' 1\t'),
    normal.replace('folder', '..'), normal.replace('folder', '.git'), normal.replace('folder', '"folder'),
  ]) expect(() => trackedFiles(output)).toThrow(WorktreeError)
})

it('refuses requests with no repository or no matching single-use preview', async () => {
  const service = new WorktreeService(new RepositoryService(new GitCommandService(), () => null))
  for (const request of [null, {}, [], basic]) expect((await service.prepare(request)).ok).toBe(false)
  expect((await service.list()).ok).toBe(false)
  expect(await service.execute({ operationId: 'wrong' })).toMatchObject({
    ok: false, execution: { rejected: true, exitCode: null },
  })
})
