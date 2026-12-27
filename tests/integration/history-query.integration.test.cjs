const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')

async function fixture() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-history-query-'))
  const commands = new GitCommandService()
  const run = (argv) => commands.run({ argv, intent: 'Fixture', source: 'background', cwd })
  await run(['init', '-b', 'main'])
  await run(['config', 'user.name', 'Ada'])
  await run(['config', 'user.email', 'ada@example.test'])
  fs.writeFileSync(path.join(cwd, 'alpha.txt'), 'one\n')
  await run(['add', '--', 'alpha.txt']); await run(['commit', '-m', 'fix: literal [needle] $(safe)'])
  await run(['config', 'user.name', 'Ben']); await run(['config', 'user.email', 'ben@example.test'])
  fs.writeFileSync(path.join(cwd, 'beta.txt'), 'two\n')
  await run(['add', '--', 'beta.txt']); await run(['commit', '-m', 'feat: beta history'])
  await run(['switch', '-c', 'topic/history'])
  fs.appendFileSync(path.join(cwd, 'alpha.txt'), 'topic\n')
  await run(['add', '--', 'alpha.txt']); await run(['commit', '-m', 'topic: author filter'])
  return { cwd, commands, repository: new RepositoryService(commands, () => cwd) }
}

describe('V0.5.6 real history query', () => {
  it('uses fixed argv for default, individual, and combined AND filters', async () => {
    const { commands, repository } = await fixture()
    const defaultResult = await repository.queryHistory({ keyword: '', author: '', branch: '', filePath: '' })
    expect(defaultResult.ok).toBe(true); expect(defaultResult.commits.length).toBeGreaterThan(0)
    expect(defaultResult.record.argv).toContain('-80')
    const keyword = await repository.queryHistory({ keyword: '[needle] $(safe)', author: '', branch: '', filePath: '' })
    expect(keyword.commits.map((commit) => commit.subject)).toContain('fix: literal [needle] $(safe)')
    expect(keyword.record.argv.join(' ')).not.toContain('[needle]')
    const author = await repository.queryHistory({ keyword: '', author: 'ben@example.test', branch: '', filePath: '' })
    expect(author.commits.every((commit) => commit.authorEmail === 'ben@example.test')).toBe(true)
    const branch = await repository.queryHistory({ keyword: '', author: '', branch: 'main', filePath: '' })
    expect(branch.record.argv).toContain('refs/heads/main')
    const combined = await repository.queryHistory({ keyword: 'literal', author: 'Ada', branch: 'main', filePath: 'alpha.txt' })
    expect(combined.commits).toHaveLength(1)
    expect(combined.record.argv).toEqual(expect.arrayContaining(['--author=Ada', 'refs/heads/main', '--', 'alpha.txt']))
    expect(commands.history().filter((record) => record.intent !== 'Fixture').every((record) => record.source === 'background')).toBe(true)
  }, 20_000)

  it('uses the exact file for tracking checks and history searches with pathspec characters', async () => {
    const { repository, cwd, commands } = await fixture()
    const run = argv => commands.run({ argv, cwd, intent: 'Fixture', source: 'background' })
    for (const file of ['note1.txt', 'note[1].txt']) {
      fs.writeFileSync(path.join(cwd, file), file)
      await run(['--literal-pathspecs', 'add', '--', file])
      await run(['commit', '-m', 'note ' + file])
      if (file === 'note1.txt') expect((await repository.queryHistory({ filePath: 'note[1].txt' })).ok).toBe(false)
    }
    for (const keyword of ['', 'note']) {
      const result = await repository.queryHistory({ filePath: 'note[1].txt', keyword })
      expect(result.commits.map(commit => commit.subject)).toEqual(['note note[1].txt'])
    }
  }, 20_000)

  it('searches identity, message body and SHA inside the chosen scope without duplicating commits', async () => {
    const { repository, cwd, commands } = await fixture()
    await commands.run({ argv: ['commit', '--allow-empty', '-F', '-'], input: 'Ben test\n\n' + '长'.repeat(30000) + '测试正文', cwd, source: 'background', intent: 'Fixture' })
    const search = async (keyword, scope = {}) => (await repository.queryHistory({ keyword, ...scope })).commits
    const matches = await search('BEN')
    expect(matches.map(c => c.subject)).toEqual(['Ben test', 'topic: author filter', 'feat: beta history'])
    expect(await search('测试正文')).toEqual([matches[0]])
    expect(commands.history()[0].stdout).not.toContain('测试正文')
    expect(await search(matches[0].shortHash.toUpperCase())).toEqual([matches[0]])
    expect(await search(matches[0].hash)).toEqual([matches[0]])
    expect(await search('Ben', { author: 'Ada' })).toEqual([])
    expect(await search('BEN@example.test', { branch: 'main', filePath: 'beta.txt' })).toEqual([matches[2]])
  }, 20_000)

  it('rejects malformed fields, forged branches, and unsafe paths without executing git log', async () => {
    const { commands, repository } = await fixture()
    for (const filters of [
      { keyword: 'x\u0000y', author: '', branch: '', filePath: '' },
      { keyword: 'x'.repeat(161), author: '', branch: '', filePath: '' },
      { keyword: '', author: '', branch: 'forged', filePath: '' },
      { keyword: '', author: '', branch: '', filePath: '../../secret' },
      { keyword: '', author: '', branch: '', filePath: 'missing.txt' },
      { keyword: '', author: '', branch: '', filePath: '', extra: 'nope' },
    ]) {
      const before = commands.history().filter((record) => record.intent === 'Query commit history').length
      const result = await repository.queryHistory(filters)
      expect(result.ok).toBe(false)
      expect(commands.history().filter((record) => record.intent === 'Query commit history')).toHaveLength(before)
    }
  }, 20_000)

  it('reports a clipped result only after 200 matching commits in the Git scope', async () => {
    const { cwd, commands, repository } = await fixture()
    const run = (argv, input) => commands.run({ argv, input, intent: 'Fixture', source: 'background', cwd })
    try {
      // One fast-import creates real, distinct file revisions without 201 commit processes.
      const input = Array.from({ length: 201 }, (_, i) => {
        const n = String(i + 1)
        return `commit refs/heads/boundary\ncommitter Cap <cap@example.test> ${1700000000 + i} +0000\ndata ${n.length}\n${n}\nM 100644 inline count.txt\ndata ${n.length}\n${n}\n\n`
      }).join('')
      expect((await run(['fast-import', '--quiet'], input)).ok).toBe(true)
      for (const count of [199, 200, 201]) {
        const branch = `limit-${count}`
        expect((await run(['switch', '-c', branch, `boundary~${201 - count}`])).ok).toBe(true)
        for (const filters of [{ author: 'cap@example.test' }, { filePath: 'count.txt' }, { branch }]) {
          const result = await repository.queryHistory(filters)
          expect(result.ok).toBe(true)
          expect(result.truncated).toBe(count > 200)
          expect(result.commits.map(commit => commit.subject)).toEqual(
            Array.from({ length: Math.min(count, 200) }, (_, i) => String(count - i)),
          )
        }
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  }, 20_000)

  it('does not parse a partial row when the byte budget cuts a scoped query short', async () => {
    const { cwd } = await fixture()
    try {
      const service = new RepositoryService(new GitCommandService({ defaultMaxOutputBytes: 24 }), () => cwd)
      const result = await service.queryHistory({ author: 'Ben' })
      expect(result.ok).toBe(true)
      expect(result.truncated).toBe(true)
      expect(result.commits).toEqual([])
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('filters a unique literal email in Git even when it is older than 200 newer commits', async () => {
    const { cwd, commands, repository } = await fixture()
    const run = (argv) => commands.run({ argv, intent: 'Fixture', source: 'background', cwd })
    const specialEmail = 'only+tag[one].old@example.test'
    await run(['config', 'user.name', 'Older Email'])
    await run(['config', 'user.email', specialEmail])
    await run(['commit', '--allow-empty', '-m', 'test: unique older email'])
    await run(['config', 'user.name', 'Newer'])
    await run(['config', 'user.email', 'newer@example.test'])
    for (let index = 0; index < 205; index += 1) await run(['commit', '--allow-empty', '-m', `test: newer ${index}`])
    const result = await repository.queryHistory({ keyword: '', author: specialEmail, branch: '', filePath: '' })
    expect(result.ok).toBe(true)
    expect(result.commits.map((commit) => commit.authorEmail)).toContain(specialEmail)
    const authorArg = result.record.argv.find((entry) => entry.startsWith('--author='))
    expect(authorArg).toBe('--author=only+tag\\[one\\][.]old@example[.]test')
    expect(result.record.argv).not.toContain(specialEmail)
    expect((await repository.queryHistory({ keyword: specialEmail })).commits).toEqual(result.commits)
    const many = await repository.queryHistory({ keyword: 'newer' })
    expect(many.commits).toHaveLength(200)
    expect(many.truncated).toBe(true)
  }, 60_000)
})
