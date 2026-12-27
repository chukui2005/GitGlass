const path = require('node:path')
const { parseWorktrees, parseLocalBranches, WorktreeError } = require('../../electron/worktree-inventory.cjs')
const { WorktreeService } = require('../../electron/worktree-service.cjs')

const first = path.resolve('client', 'a b')
const second = path.resolve('用户', 'quoted-"tree"')
const head = 'a'.repeat(40)
const basic = 'worktree ' + first + '\0HEAD ' + head + '\0branch refs/heads/dev\0\0'
const detached = 'worktree ' + second + '\0HEAD ' + 'e'.repeat(64) + '\0detached\0locked keep this\nfor May\0\0'
const ref = 'refs/heads/dev\0' + head + '\0commit\0\0\n'

it('retains literal path and multiline fields, full ids and bare registrations', () => {
  const parsed = parseWorktrees(basic + detached)
  expect(parsed[0]).toMatchObject({ path: first, main: true, branch: 'dev', head })
  expect(parsed[1]).toMatchObject({ path: second, main: false, detached: true, locked: true, lockReason: 'keep this\nfor May' })
  expect(parsed[1].head).toHaveLength(64)
  expect(parseWorktrees('worktree ' + first + '\0bare\0\0' + detached)[0].bare).toBe(true)
  expect(parseWorktrees(basic.replace('dev\0', 'dev\0locked\0'))[0]).toMatchObject({ locked: true, lockReason: '' })
})

it('links each exact local branch to all its occupied paths and rejects incomplete references', () => {
  const trees = parseWorktrees(basic + detached)
  const idle = ref.replace('/dev', '/pending')
  expect(parseLocalBranches(ref + idle, trees)).toEqual([
    { name: 'dev', head, occupied: [first], symbolic: false },
    { name: 'pending', head, occupied: [], symbolic: false },
  ])
  expect(parseLocalBranches('', trees)).toEqual([])
  for (const input of [ref + ref, ref.slice(0, -1), ref.replace(head, '0'), ref.replace('commit', 'blob'),
    ref.replace('heads', 'remotes'), ref.replace('dev', ''), ref.replace('dev', 'bad name')]) {
    expect(() => parseLocalBranches(input, trees)).toThrow(WorktreeError)
  }
})

it('rejects untrusted and incomplete records, including duplicate and inconsistent attributes', () => {
  for (const raw of ['', null, basic + basic, basic.slice(0, -1), basic + 'partial',
    basic.replace(first, 'not/absolute'), basic.replace(first, path.join(first, 'nested') + path.sep + '..'),
    basic.replace('worktree', 'invalid'), basic.replace('HEAD', 'head'), basic.replace(head, 'bogus'),
    basic.replace('HEAD', 'bare\0HEAD'), basic.replace('branch', 'detached\0branch'),
    basic.replace('branch', 'branch refs/heads/another\0branch'), basic.replace('refs/heads', 'refs/tags'),
    basic.replace('dev', '\ufffd'), detached.replace('detached', 'detached bad')]) {
    expect(() => parseWorktrees(raw)).toThrow(WorktreeError)
  }
})

it('returns no usable prefix for a truncated Git response, even at a valid record boundary', async () => {
  const runCapturingOutput = vi.fn(async ({ argv }) => argv[0] === 'rev-parse'
    ? { record: { ok: true }, stdout: [first, first, process.cwd()].join('\n') }
    : { record: { ok: true, outputTruncated: true }, stdout: basic })
  const service = new WorktreeService({ cwd: first, commands: { runCapturingOutput } })
  expect(await service.list()).toMatchObject({ ok: false, trees: [], branches: [] })
  expect(await service.resolveOpen(first)).toMatchObject({ ok: false })
  expect(runCapturingOutput.mock.calls.filter(([request]) => request.argv[0] === 'worktree')).toHaveLength(2)
})
