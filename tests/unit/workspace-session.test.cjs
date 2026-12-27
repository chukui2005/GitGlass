const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { WorkspaceSession, MAX_DRAFT, MAX_SESSION_BYTES } = require('../../electron/workspace-session.cjs')

let home
let file
let first
let second
let session
const draft = { commitMessage: '修复界面\n\n保留草稿', historyMode: true }
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'))

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-sessions-'))
  file = path.join(home, 'workspace-session.json')
  first = path.join(home, 'one', 'project')
  second = path.join(home, 'two', 'project')
  session = new WorkspaceSession(file)
})

afterEach(() => {
  session.finish()
  vi.useRealTimers()
  fs.rmSync(home, { recursive: true, force: true })
})

it('sends only lightweight tab metadata when a different repository is activated', () => {
  session.activate(first)
  session.update(draft)
  session.activate(second)
  expect(session.snapshot(false).tabs).toEqual([
    { path: first, historyMode: true }, { path: second, historyMode: false },
  ])
  expect(session.snapshot().tabs[0].commitMessage).toBe(draft.commitMessage)
})

it('keeps ordinary drafts only in memory until restoration is enabled', () => {
  expect(session.update(draft)).toBe(false)
  session.activate(first)
  expect(session.update({ ...draft, diff: 'not stored', path: second })).toBe(true)
  expect(session.update({ commitMessage: false })).toBe(false)
  session.activate(second)
  session.finish()
  expect(fs.existsSync(file)).toBe(false)
  expect(session.setEnabled(true)).toBe(true)
  const expected = [{ path: first, ...draft }, { path: second, commitMessage: '', historyMode: false }]
  expect(read()).toEqual({ version: 1, activePath: second, tabs: expected })
  expect(new WorkspaceSession(file).snapshot()).toMatchObject({ enabled: true, activePath: second, tabs: expected })
  expect(session.setEnabled(false)).toBe(true)
  expect(fs.existsSync(file)).toBe(false)
  expect(session.snapshot().tabs).toEqual(expected)
})

it('prefers explicit and update paths, uses recent repositories only without opt-in, and preserves an empty session', () => {
  const third = path.join(home, 'three')
  const input = { explicit: third, resume: first, recent: [second, third] }
  expect(session.launchCandidates(input)).toEqual([third, first, second])
  session.activate(second)
  session.activate(first)
  session.setEnabled(true)
  expect(session.launchCandidates({ explicit: second, resume: third, recent: [] })).toEqual([second, third, first])
  expect(session.launchCandidates({ recent: [third] })).toEqual([first, second])
  session.forget(first)
  session.forget(second)
  expect(new WorkspaceSession(file).launchCandidates({ recent: [third] })).toEqual([])
  expect(session.launchCandidates({ resume: '../../bad', recent: [] })).toEqual([])
})

it('keeps an offline updater draft until its own tab has acknowledged restoration', () => {
  const clear = vi.fn()
  session.restoreUpdate({ repoPath: '../invalid', ...draft })
  session.restoreUpdate({ repoPath: first, commitMessage: 'x'.repeat(MAX_DRAFT + 1) })
  expect(session.tabs.size).toBe(0)
  session.restoreUpdate({ repoPath: first, ...draft })
  session.activate(second)
  expect(session.activeUpdate()).toBeNull()
  expect(session.snapshot().tabs[1].commitMessage).toBe('')
  expect(session.acknowledgeUpdate(second, clear)).toBe(false)
  expect(fs.existsSync(file)).toBe(false)
  session.activate(first)
  expect(session.activeUpdate()).toEqual({ repoPath: first, ...draft })
  expect(() => session.acknowledgeUpdate(first, () => { throw new Error('read only') })).toThrow()
  expect(session.activeUpdate()).toBeTruthy()
  expect(session.acknowledgeUpdate(first, clear)).toBe(true)
  expect(session.activeUpdate()).toBeNull()
  expect(clear).toHaveBeenCalledOnce()
  expect(session.snapshot().tabs[0].commitMessage).toBe(draft.commitMessage)
})

it('coalesces edits, flushes before exit or switching and forgets closed drafts on disk', () => {
  vi.useFakeTimers()
  session.activate(first)
  session.setEnabled(true)
  session.update(draft)
  expect(read().tabs[0].commitMessage).toBe('')
  vi.advanceTimersByTime(400)
  expect(read().tabs[0]).toMatchObject(draft)
  session.update({ ...draft, commitMessage: 'final' })
  session.activate(second)
  expect(read().tabs[0].commitMessage).toBe('final')
  session.update(draft)
  session.finish()
  expect(read().tabs[1]).toMatchObject(draft)
  session.forget(first)
  expect(read().tabs).toEqual([{ path: second, ...draft }])
  session.update({ ...draft, commitMessage: 'disabled' })
  session.setEnabled(false)
  vi.runAllTimers()
  expect(fs.existsSync(file)).toBe(false)
})

it.each([
  'corrupt',
  JSON.stringify({ version: 2, tabs: [], activePath: null }),
  JSON.stringify({ version: 1, tabs: [{ ...draft, path: 'not absolute' }], activePath: null }),
  JSON.stringify({ version: 1, tabs: [], activePath: 'missing' }),
  'oversized',
])('preserves unreadable session data until it is explicitly cleared (%#)', (value) => {
  const contents = value === 'oversized' ? ' '.repeat(MAX_SESSION_BYTES + 1) : value
  fs.writeFileSync(file, contents)
  session = new WorkspaceSession(file)
  expect(session.snapshot()).toMatchObject({ enabled: false, unreadable: true, tabs: [] })
  session.activate(first)
  session.update(draft)
  expect(session.setEnabled(true)).toBe(false)
  expect(fs.readFileSync(file, 'utf8')).toBe(contents)
  expect(session.setEnabled(false)).toBe(true)
  expect(fs.existsSync(file)).toBe(false)
  expect(session.setEnabled(true)).toBe(true)
})

it('keeps the last good snapshot when the size limit is hit and reports recovery', () => {
  const errors = []
  session = new WorkspaceSession(file, (message) => errors.push(message))
  session.activate(first)
  session.update(draft)
  session.setEnabled(true)
  const large = { ...draft, commitMessage: '大'.repeat(MAX_DRAFT + 1) }
  session.update(large)
  expect(session.flush()).toBe(false)
  expect(read().tabs[0]).toMatchObject(draft)
  expect(session.snapshot().tabs[0].commitMessage).toBe(large.commitMessage)
  expect(errors[0]).toContain('上限')
  session.update({ ...draft, commitMessage: 'shorter' })
  expect(session.flush()).toBe(true)
  expect(errors[1]).toBe('')
  expect(read().tabs[0].commitMessage).toBe('shorter')
})

it('does not report success or leave draft temp files after failed writes', () => {
  session.activate(first)
  session.update(draft)
  fs.mkdirSync(file)
  expect(session.setEnabled(true)).toBe(false)
  expect(session.snapshot()).toMatchObject({ enabled: false, error: expect.stringContaining('无法保存') })
  expect(session.setEnabled(false)).toBe(false)
  expect(session.snapshot().error).toContain('无法清除')
  expect(fs.readdirSync(home)).toEqual(['workspace-session.json'])
})
