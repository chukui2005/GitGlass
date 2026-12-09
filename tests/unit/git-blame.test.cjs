const {
  countBlameLines,
  formatBlameDate,
  parseBlameObjectInfo,
  parseBlamePorcelain,
} = require('../../electron/git-blame.cjs')

const FIRST = 'a'.repeat(40)
const SECOND = 'b'.repeat(40)

// Real porcelain shape: metadata appears only on a commit's first line; every
// line still starts with its own header, and the content follows a TAB.
const PORCELAIN = [
  `${FIRST} 1 1 2`,
  'author 张三',
  'author-mail <zhang@example.test>',
  'author-time 1796777438',
  'author-tz +0800',
  'committer 张三',
  'committer-mail <zhang@example.test>',
  'committer-time 1796777438',
  'committer-tz +0800',
  'summary feat: 第一行',
  'filename "配置 note.txt"',
  '\t第一行',
  `${FIRST} 2 2`,
  '\t第二行',
  `${SECOND} 3 3`,
  'author Bob',
  'author-mail <bob@example.test>',
  'author-time 1796777498',
  'author-tz -0530',
  'summary fix: 第三行',
  'filename "配置 note.txt"',
  '\tconsole.log("第三行")',
].join('\n')

describe('blame porcelain parser', () => {
  it('returns one row per line with commit, author, time and verbatim content', () => {
    const parsed = parseBlamePorcelain(PORCELAIN)
    expect(parsed.ok).toBe(true)
    expect(parsed.lineCount).toBe(3)
    expect(parsed.lines).toEqual([
      {
        line: 1,
        content: '第一行',
        hash: FIRST,
        shortHash: 'aaaaaaa',
        author: '张三',
        authorEmail: 'zhang@example.test',
        authoredAt: '2026-12-09T08:50:38+08:00',
        summary: 'feat: 第一行',
      },
      expect.objectContaining({
        line: 2,
        content: '第二行',
        hash: FIRST,
        author: '张三',
        summary: 'feat: 第一行',
      }),
      expect.objectContaining({
        line: 3,
        content: 'console.log("第三行")',
        hash: SECOND,
        author: 'Bob',
        authorEmail: 'bob@example.test',
        authoredAt: '2026-12-08T19:21:38-05:30',
        summary: 'fix: 第三行',
      }),
    ])
  })

  it('accepts empty files and boundary headers without inventing rows', () => {
    expect(parseBlamePorcelain('')).toEqual({ ok: true, lines: [], lineCount: 0 })
    const boundary = [`^${FIRST} 1 1`, 'author Root', '\troot', ''].join('\n')
    expect(parseBlamePorcelain(boundary)).toMatchObject({
      ok: true,
      lineCount: 1,
      lines: [{ line: 1, hash: FIRST, author: 'Root', content: 'root' }],
    })
  })

  it('rejects incomplete output, non-consecutive line numbers and bad headers', () => {
    expect(parseBlamePorcelain(`${FIRST} 1 1\n`)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('不完整'),
    })
    const gap = [`${FIRST} 1 1`, '\tone', `${FIRST} 2 3`, '\ttwo'].join('\n')
    expect(parseBlamePorcelain(gap)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('行号不连续'),
    })
    expect(parseBlamePorcelain('not blame output')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('格式无效'),
    })
    expect(parseBlamePorcelain(null)).toEqual({ ok: false, reason: '逐行历史输出格式无效。' })
  })

  it('stops at the line limit instead of publishing a partial file', () => {
    const output = [`${FIRST} 1 1`, '\tone', `${FIRST} 2 2`, '\ttwo'].join('\n')
    expect(parseBlamePorcelain(output, { maxLines: 1 })).toMatchObject({
      ok: false,
      tooLarge: true,
      lineCount: 2,
    })
  })

  it('formats author timestamps in the author timezone and counts logical lines', () => {
    expect(formatBlameDate(0, '+0000')).toBe('1970-01-01T00:00:00+00:00')
    expect(formatBlameDate('1796777438', '+0800')).toBe('2026-12-09T08:50:38+08:00')
    expect(formatBlameDate('bad', '+0800')).toBe('')
    expect(countBlameLines('')).toBe(0)
    expect(countBlameLines('one')).toBe(1)
    expect(countBlameLines('one\n')).toBe(1)
    expect(countBlameLines('one\ntwo')).toBe(2)
    expect(countBlameLines('one\ntwo\n')).toBe(2)
  })

  it('reads blob identity and size, and treats missing or non-blob paths as absent', () => {
    expect(parseBlameObjectInfo(`${FIRST} blob 12\n`)).toEqual({
      ok: true,
      objectId: FIRST,
      type: 'blob',
      size: 12,
    })
    expect(parseBlameObjectInfo(`${FIRST}:missing.txt missing\n`)).toEqual({
      ok: false,
      reason: '该提交中不存在此文件路径。',
    })
    expect(parseBlameObjectInfo(`${FIRST} tree 0\n`)).toMatchObject({ ok: true, type: 'tree' })
    expect(parseBlameObjectInfo('')).toEqual({ ok: false, reason: '该提交中不存在此文件路径。' })
  })
})
