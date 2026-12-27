import { assembleConflict, conflictLimits, hasConflictMarkers, parseConflictText, selectedText } from '../../electron/conflict-text.mjs'

const block = '<<<<<<< HEAD\n本地\n=======\n对方\n>>>>>>> topic\n'
const base = '<<<<<<< HEAD\nA\n||||||| parent\ncommon\n=======\nB\n>>>>>>> topic\n'
const ours = { kind: 'ours' }
const theirs = { kind: 'theirs' }
const both = { kind: 'both' }
const manual = text => ({ kind: 'manual', text })

describe('conflict text', () => {
  it('keeps edits outside independent merge and diff3 blocks byte for byte', () => {
    const intro = '\ufeff首行\r\n outside \n'
    const source = intro + block + '\t  kept\r\n' + base.replaceAll('\n', '\r\n') + 'tail'
    const parsed = parseConflictText(source)
    expect(parsed.blocks).toEqual([
      { line: 3, ours: '本地\n', theirs: '对方\n', ancestor: null, before: intro, eol: '\n' },
      { line: 9, ours: 'A\r\n', theirs: 'B\r\n', ancestor: 'common\r\n', before: '\t  kept\r\n', eol: '\r\n' },
    ])
    expect(assembleConflict(parsed, [ours, both]).text).toBe(intro + '本地\n\t  kept\r\nA\r\nB\r\ntail')
    expect(assembleConflict(parsed, [theirs, manual('C\nD')]).text).toBe(intro + '对方\n\t  kept\r\nC\r\nD\r\ntail')
    expect(assembleConflict(parsed, [manual(''), manual('')]).text).toBe(intro + '\t  kept\r\ntail')
    expect(assembleConflict(parsed, [manual(' \t '), theirs]).text).toBe(intro + ' \t \n\t  kept\r\nB\r\ntail')
  })

  it('distinguishes deleting a block from an unresolved choice, respects EOF and avoids double newlines', () => {
    const parsed = parseConflictText(block, { ours: 'previous\n本地', theirs: '对方' })
    expect(assembleConflict(parsed, [ours]).text).toBe('本地')
    expect(assembleConflict(parsed, [theirs]).text).toBe('对方')
    expect(assembleConflict(parsed, [both]).text).toBe('本地\n对方')
    expect(assembleConflict(parsed, [manual('')])).toEqual({ ok: true, text: '' })
    expect(assembleConflict(parsed, [manual('结果\n\n')]).text).toBe('结果\n\n')
    expect(assembleConflict(parseConflictText(block.replace('本地\n', '')), [both]).text).toBe('对方\n')
    expect(assembleConflict(parseConflictText(block.replace('对方\n', '')), [theirs]).text).toBe('')
    expect(assembleConflict(parseConflictText(block, { ours: '不相干内容' }), [ours]).text).toBe('本地\n')
  })

  it('allows an explicit marker width and accepts literal inline text', () => {
    const wide = block.replace(/(<{7}|={7}|>{7})/g, run => run + run[0])
    expect(parseConflictText(wide).ok).toBe(false)
    expect(parseConflictText(wide, { width: 8 }).ok).toBe(true)
    expect(hasConflictMarkers('literal <<<<<<< HEAD\nx =======')).toBe(false)
    for (const line of ['<<<<<<< x', '||||||| base', '=======', '>>>>>>> y']) {
      expect(assembleConflict(parseConflictText(block), [manual('X\r\n' + line)]).ok).toBe(false)
    }
  })

  it('never guesses at malformed, ambiguous or unsupported input', () => {
    for (const text of ['', 'no markers', block + '=======\n', block + '<<<<<<< orphan\n', block.slice(0, -14),
      '\0' + block, '\ud800' + block, block.replace('HEAD', 'X\rY'), base.replace('common', '||||||| repeated'),
      block.replace('=======', '======= bad'), block.replace('=======', '=======\n======='), block.replace('本地', block),
      block.replace('=======\n', ''), block.replace('本地', '>>>>>>> orphan'), block.repeat(conflictLimits.blocks + 1),
      '\n'.repeat(conflictLimits.lines) + block, '界'.repeat(180000) + block]) {
      expect(parseConflictText(text).ok).toBe(false)
    }
  })

  it('rejects extra fields and missing or oversized choices without interpolating user text', () => {
    const parsed = parseConflictText(block)
    for (const choices of [[], [ours, both], [null], [false], ['ours'], [{ kind: 'unknown' }], [manual(4)],
      [{ ...theirs, text: 'secret' }], [manual('\0')], [manual('字'.repeat(360000))], [manual('X'.repeat(conflictLimits.resultBytes + 1))]]) {
      const result = assembleConflict(parsed, choices)
      expect(result.ok).toBe(false)
      expect(result.reason).not.toContain('secret')
    }
    expect(selectedText(parsed.blocks[0], null)).toBeNull()
  })
})
