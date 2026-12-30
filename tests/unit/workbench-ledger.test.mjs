import { describe, expect, it } from 'vitest'
import { countBySource, filterLedgerRecords, formatLedgerOutput, glanceSummary, groupBackgroundRecords, intentLabel, ledgerGlanceRecord, recordDurationLabel, recordStatus, recordStatusLabel, recordTypeLabel, refreshedRecords, reuseUnchangedRecords } from '../../src/workbench-ledger.js'
import '../support/english-catalog.mjs'
import { setActiveLanguage } from '../../src/i18n.js'

it('retains refresh grouping only for records in the current bounded snapshot', () => {
  const a = { id: 'A', source: 'background' }
  const b = { id: 'B', source: 'background' }
  const user = { id: 'U', source: 'user' }
  const first = refreshedRecords([], [a, user], 'round-1')
  const next = refreshedRecords(first, [b, a, user], 'round-2')
  expect(next[1]).toBe(first[0])
  expect(next.map(item => item.refreshCycleId)).toEqual(['round-2', 'round-1', undefined])
  const reduced = refreshedRecords(next, [b], 'round-3')
  expect(reduced).toEqual([next[0]])
  expect(refreshedRecords(reduced, [a], 'round-4')[0].refreshCycleId).toBe('round-4')
})

// 用 String.fromCharCode 构造控制字符，避免测试源码里出现不可见字符。
const RS = String.fromCharCode(30) // 0x1e 记录分隔符
const US = String.fromCharCode(31) // 0x1f 单元分隔符
const NUL = String.fromCharCode(0)

const records = [
  { id: 'add', source: 'user', operationId: 'stage-readme', displayCommand: 'git add -- README.md' },
  { id: 'status', source: 'background', refreshCycleId: 'refresh-1', displayCommand: 'git status --porcelain=v1 -z' },
  { id: 'branches', source: 'background', refreshCycleId: 'refresh-1', displayCommand: 'git branch --format=...' },
  { id: 'diff', source: 'background', refreshCycleId: 'refresh-2', displayCommand: 'git diff -- README.md' },
]

describe('Workbench ledger presentation', () => {
  it('defaults the user view to the current user operation instead of background reads', () => {
    expect(filterLedgerRecords(records, 'user', 'stage-readme')).toEqual([records[0]])
    expect(countBySource(records)).toEqual({ user: 1, background: 3 })
  })

  it('keeps background reads available as collapsed refresh groups', () => {
    const background = filterLedgerRecords(records, 'background')
    expect(groupBackgroundRecords(background)).toEqual([
      { type: 'refresh', id: 'refresh-1', records: [records[1], records[2]] },
      { type: 'refresh', id: 'refresh-2', records: [records[3]] },
    ])
  })

  it('keeps the complete audit trail available in the all view', () => {
    expect(filterLedgerRecords(records, 'all')).toHaveLength(4)
  })

  it('presents Chinese operation labels, classification and status for the ledger', () => {
    const locate = { intent: 'Resolve repository root', source: 'background', ok: true, stderr: '' }
    expect(intentLabel(locate)).toBe('定位仓库根目录')
    expect(recordTypeLabel(locate.source)).toBe('系统读取')
    expect(recordStatusLabel(locate)).toBe('成功')
    expect(glanceSummary(locate)).toBe('最近：定位仓库根目录 · 成功')
    expect(intentLabel({ intent: 'Stage file', source: 'user' })).toBe('暂存文件')
    expect(recordTypeLabel('user')).toBe('用户执行')
    expect(recordStatusLabel({ ok: false, stderr: 'fatal' })).toBe('失败')
    expect(recordStatusLabel({ ok: true, stderr: 'warning' })).toBe('警告')
    expect(intentLabel({ source: 'background' })).toBe('系统读取')
    expect(glanceSummary(null)).toBe('尚无命令记录')
  })

  it('names the stash intents instead of falling back to the generic label', () => {
    // 这些意图来自 0.6.11 的 Stash 写入线：任何一个漏登记都会让账本退回
    // 「用户执行 / 系统读取」，审计行就看不出实际做了什么。
    expect(intentLabel({ intent: 'List stashes', source: 'background' })).toBe('读取 Stash 列表')
    expect(intentLabel({ intent: 'Save stash', source: 'user' })).toBe('保存 Stash')
    expect(intentLabel({ intent: 'Apply stash', source: 'user' })).toBe('应用 Stash')
    expect(intentLabel({ intent: 'Read unmerged paths', source: 'background' })).toBe('读取未合并项')
    expect(intentLabel({ intent: 'Check HEAD for stash', source: 'background' })).toBe('检查是否有提交')
  })

  it('names the blame read intents instead of falling back to the generic label', () => {
    expect(intentLabel({ intent: 'Verify historical file', source: 'background' })).toBe('校验历史文件版本')
    expect(intentLabel({ intent: 'Read historical file header', source: 'background' })).toBe('读取历史文件内容')
    expect(intentLabel({ intent: 'Read file blame', source: 'background' })).toBe('读取逐行历史')
  })

  it('labels both line operations in Chinese and English, including failures', () => {
    expect(intentLabel({ intent: 'Stage diff lines', source: 'user' })).toBe('暂存所选行')
    expect(intentLabel({ intent: 'Unstage diff lines', source: 'user' })).toBe('取消暂存所选行')
    // 失败记录用的是同一条意图：方向不能因为失败就退回「用户执行」。
    expect(intentLabel({ intent: 'Unstage diff lines', source: 'user', ok: false })).toBe('取消暂存所选行')
    expect(recordStatusLabel({ ok: false, stderr: 'fatal' })).toBe('失败')
    setActiveLanguage('en-US')
    try {
      expect(intentLabel({ intent: 'Stage diff lines', source: 'user' })).toBe('Stage diff lines')
      expect(intentLabel({ intent: 'Unstage diff lines', source: 'user' })).toBe('Unstage diff lines')
      expect(intentLabel({ intent: 'Unstage diff lines', source: 'user', ok: false })).toBe('Unstage diff lines')
    } finally {
      setActiveLanguage('zh-CN')
    }
  })

  it('puts the newest user action in the collapsed summary regardless of the panel filter', () => {
    // 记录按时间倒序：后台刷新刚写入，用户操作排在后面。
    const latest = { id: 'bg-new', source: 'background', intent: 'Read working tree status' }
    const withRefresh = [latest, ...records]
    expect(ledgerGlanceRecord(withRefresh)).toBe(records[0])
    // 还没有用户操作时才回退到最近一条系统读取。
    expect(ledgerGlanceRecord([latest])).toBe(latest)
    expect(ledgerGlanceRecord(records.filter((record) => record.source === 'background'))).toBe(records[1])
    expect(ledgerGlanceRecord([])).toBeNull()
  })
})

describe('PR5 ledger row metadata: 耗时', () => {
  it('formats the duration of a record from its own timestamps', () => {
    expect(recordDurationLabel({ startedAt: '2026-11-18T10:00:00.000Z', endedAt: '2026-11-18T10:00:00.240Z' })).toBe('240ms')
    expect(recordDurationLabel({ startedAt: '2026-11-18T10:00:00.000Z', endedAt: '2026-11-18T10:00:02.500Z' })).toBe('2.5s')
    expect(recordDurationLabel({ startedAt: '2026-11-18T10:00:00.000Z', endedAt: '2026-11-18T10:00:42.000Z' })).toBe('42s')
    expect(recordDurationLabel({ startedAt: '2026-11-18T10:00:00.000Z', endedAt: '2026-11-18T10:02:05.000Z' })).toBe('2m5s')
  })

  it('returns nothing instead of a fake number when the timestamps are missing or unusable', () => {
    expect(recordDurationLabel(null)).toBe('')
    expect(recordDurationLabel({})).toBe('')
    expect(recordDurationLabel({ startedAt: 'not-a-date', endedAt: '2026-11-18T10:00:00.000Z' })).toBe('')
    // 计划不是 CommandRecord：没有 endedAt 时不许编造耗时。
    expect(recordDurationLabel({ startedAt: '2026-11-18T10:00:00.000Z' })).toBe('')
    // 时钟回拨导致的负耗时同样不显示。
    expect(recordDurationLabel({ startedAt: '2026-11-18T10:00:05.000Z', endedAt: '2026-11-18T10:00:00.000Z' })).toBe('')
  })
})

describe('V0.5.2 ledger output formatting', () => {
  it('turns structure separators into readable text instead of boxes', () => {
    // 提交详情的真实 stdout：说明 + 0x1e + 作者 0x1f 邮箱 0x1f 时间。
    const raw = `chore: remove temp module\n\n${RS}Demo Author${US}demo@example.test${US}2026-11-13T19:19:07+08:00`
    const text = formatLedgerOutput(raw)
    expect(text.toLowerCase()).not.toContain(String.fromCharCode(30))
    expect(text).not.toContain(US)
    expect(text).not.toContain('\ufffd')
    expect(text).toContain('chore: remove temp module')
    expect(text).toContain('Demo Author · demo@example.test · 2026-11-13T19:19:07+08:00')
  })

  it('keeps porcelain -z entries on separate lines instead of NUL separators', () => {
    const raw = ` M src/a.js${NUL}A  src/new.js${NUL}`
    const text = formatLedgerOutput(raw)
    expect(text).not.toContain(NUL)
    expect(text.split('\n')).toEqual([' M src/a.js', 'A  src/new.js'])
  })

  it('never leaks other control characters or replacement boxes to the page', () => {
    const raw = `a${String.fromCharCode(7)}b${String.fromCharCode(27)}c\ufffdd\r\ne`
    const text = formatLedgerOutput(raw)
    expect(text).toBe('abcd\ne')
    // eslint-disable-next-line no-control-regex -- the assertion is about control characters
    expect(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd]/.test(text)).toBe(false)
  })

  it('collapses blank-line runs and tolerates empty input', () => {
    expect(formatLedgerOutput('a\n\n\n\nb')).toBe('a\n\nb')
    expect(formatLedgerOutput('')).toBe('')
    expect(formatLedgerOutput(null)).toBe('')
    expect(formatLedgerOutput(undefined)).toBe('')
    expect(formatLedgerOutput(42)).toBe('')
  })

  it('does not mutate the raw record used for audit', () => {
    const raw = `subject${RS}author`
    expect(formatLedgerOutput(raw)).toBe('subject\nauthor')
    // 原始字符串保持原样，账本记录仍是真实 stdout。
    expect(raw).toBe(`subject${RS}author`)
  })
})

describe('Ledger record identity across refreshes', () => {
  // 每次 getLedger() 都是新对象：内容没变的记录要复用上一份身份，
  // 否则 React.memo 会失效，300 条记录每次自动刷新都要全部重渲染。
  const base = {
    id: 'status',
    source: 'background',
    intent: 'Read working tree status',
    displayCommand: 'git status --porcelain=v1 -z',
    argv: ['status', '--porcelain=v1', '-z'],
    stdout: ' M src/main.jsx',
    stderr: '',
    exitCode: 0,
    ok: true,
    startedAt: '2026-11-19T02:00:00.000Z',
    endedAt: '2026-11-19T02:00:00.120Z',
  }

  it('reuses the previous object when every field is unchanged', () => {
    const previous = [base, { ...base, id: 'branches' }]
    const next = [{ ...base }, { ...base, id: 'branches' }]
    const merged = reuseUnchangedRecords(previous, next)
    expect(merged).toHaveLength(2)
    expect(merged[0]).toBe(previous[0])
    expect(merged[1]).toBe(previous[1])
  })

  it('keeps the new object as soon as one field differs', () => {
    const changedExit = { ...base, exitCode: 1, ok: false }
    expect(reuseUnchangedRecords([base], [changedExit])[0]).toBe(changedExit)
    // argv 是数组：值相同就复用，值不同就换新对象。
    expect(reuseUnchangedRecords([base], [{ ...base, argv: [...base.argv] }])[0]).toBe(base)
    const changedArgv = { ...base, argv: ['status', '--short'] }
    expect(reuseUnchangedRecords([base], [changedArgv])[0]).toBe(changedArgv)
    // 多出/少掉一个字段（例如补上 refreshCycleId）也算变化。
    const grouped = { ...base, refreshCycleId: 'cycle-1' }
    expect(reuseUnchangedRecords([base], [grouped])[0]).toBe(grouped)
  })

  it('keeps the incoming order and passes new records through untouched', () => {
    const fresh = { ...base, id: 'fresh' }
    const merged = reuseUnchangedRecords([base], [fresh, { ...base }])
    expect(merged.map((record) => record.id)).toEqual(['fresh', 'status'])
    expect(merged[0]).toBe(fresh)
    expect(merged[1]).toBe(base)
  })

  it('falls back to the incoming list when there is no previous state', () => {
    const next = [{ ...base }]
    expect(reuseUnchangedRecords(undefined, next)).toBe(next)
    expect(reuseUnchangedRecords([], next)).toBe(next)
    expect(reuseUnchangedRecords([base], [])).toEqual([])
  })
})

it('distinguishes a deliberate log limit from a process error', () => {
  const record = { intent: 'Query commit history', ok: false, outputTruncated: true }
  expect(recordStatusLabel(record)).toBe('失败')
  expect(recordStatus({ ...record, stoppedAtLimit: true })).toEqual({ tone: 'warn', label: '结果不完整' })
  expect(recordStatusLabel({ ...record, ok: true })).toBe('结果不完整')
  expect(recordStatus({ ...record, stoppedAtLimit: true, timedOut: true })).toEqual({ tone: 'bad', label: '失败' })
})
