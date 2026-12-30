const { parseResult, predictMerge } = require('../../electron/merge-prediction.cjs')
const { parseLfs, lfsFiles, gitlinks, submodules, assetInspection } = require('../../electron/repository-assets.cjs')
const { WorktreeError } = require('../../electron/worktree-inventory.cjs')
const { inspectGit } = require('../../electron/diagnostic-git.cjs')

const hash = 'e'.repeat(40)
const oid = 'c'.repeat(64)
const file = { name: '设计图.psd', oid, oid_type: 'sha256', size: 94567 }
const git = data => ({ cwd: process.cwd(), commands: { runCapturingOutput: async () => data } })

it('uses the merge exit status even for a conflict without paths', () => {
  expect(parseResult({ code: 1, stdout: hash + '\0' }, 40)).toEqual({ outcome: 'conflict', paths: [] })
  expect(parseResult({ code: 0, stdout: oid + '\0' }, 64).outcome).toBe('clean')
  expect(parseResult({ code: 1, stdout: hash + '\0a\nb\0' }, 40).paths).toEqual(['a\nb'])
  for (const stdout of ['', hash + '\0file', 'abc\0', hash + '\0file\0']) {
    expect(() => parseResult({ code: 0, stdout }, 40)).toThrow(WorktreeError)
  }
})

it('does not use partial reads or interpret timeouts as conflicts', async () => {
  for (const record of [{ ok: true, outputTruncated: true }, { exitCode: 1, timedOut: true }, { exitCode: 128 }]) {
    await expect(inspectGit(git({ record, stdout: hash + '\0' }), [], 'test', { allowOne: true })).rejects.toThrow(WorktreeError)
  }
  expect((await predictMerge({}, { ref: '-c', argv: [] })).ok).toBe(false)
})

it('distinguishes pointer, downloaded and unknown LFS states and rejects broken lists', () => {
  expect(parseLfs('{"files":null}')).toEqual([])
  const files = [file, { ...file, checkout: false, downloaded: true }, { ...file, checkout: true, downloaded: false }]
  expect(parseLfs(JSON.stringify({ files }))).toMatchObject([
    { path: file.name, checkout: null, downloaded: null },
    { checkout: false, downloaded: true }, { checkout: true, downloaded: false },
  ])
  for (const raw of ['{', '{}', '{"files":[{}]}', JSON.stringify({ files: Array(5001).fill(file) })]) {
    expect(() => parseLfs(raw)).toThrow(WorktreeError)
  }
})

it('keeps LFS failure independent of the indexed submodules and rejects truncated output', async () => {
  const repository = git({ record: { ok: true }, stdout: '' })
  expect(await lfsFiles(repository)).toMatchObject({ ok: false, reason: expect.stringContaining('Git LFS') })
  expect(await submodules(repository)).toEqual({ ok: true, files: [] })
  const partial = git({ record: { ok: true, outputTruncated: true }, stdout: '{"files":[]}' })
  expect((await lfsFiles(partial)).ok).toBe(false)
  expect((await submodules(partial)).ok).toBe(false)
})

it('preserves unmerged gitlinks as one unresolved path', () => {
  const stages = [1, 2, 3].map(stage => ({ stage, oid: String(stage).repeat(40) }))
  const entries = stages.map(({ stage, oid }) => '160000 ' + oid + ' ' + stage + '\tlib x\0').join('')
  expect(gitlinks(entries)).toEqual([{ path: 'lib x', stages }])
  expect(() => gitlinks(entries + entries)).toThrow(WorktreeError)
  expect(() => gitlinks(entries.slice(0, -1))).toThrow(WorktreeError)
  expect(() => gitlinks('160000 junk\0')).toThrow(WorktreeError)
})

it('shares a pending inspection per repository and reads again after completion', async () => {
  const repository = git({ record: { ok: true }, stdout: '{"files":[]}' })
  const read = vi.spyOn(repository.commands, 'runCapturingOutput')
  const assets = assetInspection(repository)
  await Promise.all([assets.inspectLfs(), assets.inspectLfs()])
  expect(read).toHaveBeenCalledTimes(1)
  await assets.inspectLfs()
  expect(read).toHaveBeenCalledTimes(2)
})
