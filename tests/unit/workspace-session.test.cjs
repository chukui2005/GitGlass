const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DraftProtection, ProtectionError } = require('../../electron/draft-protection.cjs')
const { keyOf } = require('../../electron/worktree-inventory.cjs')
const { WorkspaceSession, MAX_DRAFT, MAX_SESSION_BYTES } = require('../../electron/workspace-session.cjs')

let home
let file
let first
let second
let session
const draft = { commitMessage: '修复界面\n\n保留草稿', historyMode: true }
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'))

const { draftStorage } = require('../support/draft-storage.cjs')
let storage
let protection
const open = (onError = () => {}) => WorkspaceSession.open(file, onError, protection)
const stored = async () => (await open()).snapshot()
const raw = () => fs.readFileSync(file, 'utf8')
const identity = '1/2/3:4/5/6'

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-sessions-'))
  file = path.join(home, 'workspace-session.json')
  first = path.join(home, 'one', 'project')
  second = path.join(home, 'two', 'project')
  storage = draftStorage()
  protection = new DraftProtection(storage, 'win32')
  session = await open()
})

afterEach(async () => {
  await session.finish()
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

it('keeps ordinary drafts in memory by default and protects only approved fields after opt-in', async () => {
  expect(session.update(draft)).toBe(false)
  session.activate(first)
  session.identities.set(keyOf(first), identity)
  expect(session.update({ ...draft, diff: 'not stored', path: second })).toBe(true)
  expect(session.update({ commitMessage: false })).toBe(false)
  session.activate(second)
  await session.finish()
  expect(fs.existsSync(file)).toBe(false)
  expect(await session.setEnabled(true)).toBe(true)
  const expected = [{ path: first, ...draft }, { path: second, commitMessage: '', historyMode: false }]
  expect(read()).toEqual({ version: 2, mode: 'protected', activePath: second, drafts: expect.any(String), tabs: [
    { path: first, identity, historyMode: true }, { path: second, historyMode: false },
  ] })
  expect(raw()).not.toMatch(/修复界面|commitMessage|not stored/)
  expect(await stored()).toMatchObject({ enabled: true, activePath: second, tabs: expected })
  expect((await open()).identities.get(keyOf(first))).toBe(identity)
  expect(await session.setEnabled(false)).toBe(true)
  expect(fs.existsSync(file)).toBe(false)
  expect(session.snapshot().tabs).toEqual(expected)
})

it('prefers explicit and update paths, uses recent roots only without opt-in, and preserves an empty session', async () => {
  const third = path.join(home, 'three')
  const input = { explicit: third, resume: first, recent: [second, third] }
  expect(session.launchCandidates(input)).toEqual([third, first, second])
  session.activate(second)
  session.activate(first)
  await session.setEnabled('tabs')
  expect(session.launchCandidates({ explicit: second, resume: third, recent: [] })).toEqual([second, third, first])
  expect(session.launchCandidates({ recent: [third] })).toEqual([first, second])
  session.forget(first)
  session.forget(second)
  await session.finish()
  expect((await open()).launchCandidates({ recent: [third] })).toEqual([])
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

it('coalesces edits, flushes before exit or switching and forgets closed drafts on disk', async () => {
  vi.useFakeTimers()
  session.activate(first)
  await session.setEnabled(true)
  session.update({ ...draft, commitMessage: 'partial' })
  session.update(draft)
  expect((await stored()).tabs[0].commitMessage).toBe('')
  await vi.advanceTimersByTimeAsync(400)
  expect((await stored()).tabs[0]).toMatchObject(draft)
  expect(storage.encryptStringAsync).toHaveBeenCalledTimes(2)
  session.update({ ...draft, commitMessage: 'final' })
  session.activate(second)
  await session.queue
  expect((await stored()).tabs[0].commitMessage).toBe('final')
  session.update(draft)
  expect(await session.finish()).toBe(true)
  expect((await stored()).tabs[1]).toMatchObject(draft)
  session.forget(first)
  await session.finish()
  expect((await stored()).tabs).toEqual([{ path: second, ...draft }])
  session.update({ ...draft, commitMessage: 'disabled' })
  await session.setEnabled(false)
  await vi.runAllTimersAsync()
  expect(fs.existsSync(file)).toBe(false)
})

it.each([
  'corrupt',
  JSON.stringify({ version: 2, tabs: [], activePath: null }),
  JSON.stringify({ version: 1, tabs: [{ ...draft, path: 'not absolute' }], activePath: null }),
  JSON.stringify({ version: 1, tabs: [], activePath: 'missing' }),
  'oversized',
])('preserves unreadable session data until it is explicitly cleared (%#)', async (value) => {
  const contents = value === 'oversized' ? ' '.repeat(MAX_SESSION_BYTES + 1) : value
  fs.writeFileSync(file, contents)
  session = await open()
  expect(session.snapshot()).toMatchObject({ enabled: false, unreadable: true, tabs: [] })
  session.activate(first)
  session.update(draft)
  expect(await session.setEnabled(true)).toBe(false)
  expect(fs.readFileSync(file, 'utf8')).toBe(contents)
  expect(await session.setEnabled(false)).toBe(true)
  expect(fs.existsSync(file)).toBe(false)
  expect(await session.setEnabled(true)).toBe(true)
})

it('keeps the last good snapshot when a draft exceeds its limit and reports recovery', async () => {
  const messages = []
  session = await open(message => messages.push(message))
  session.activate(first)
  session.update(draft)
  await session.setEnabled(true)
  const large = { ...draft, commitMessage: '大'.repeat(MAX_DRAFT + 1) }
  session.update(large)
  expect(await session.flush()).toBe(false)
  expect((await stored()).tabs[0]).toMatchObject(draft)
  expect(session.snapshot().tabs[0].commitMessage).toBe(large.commitMessage)
  expect(messages[0]).toContain('上限')
  session.update({ ...draft, commitMessage: 'shorter' })
  expect(await session.flush()).toBe(true)
  expect(messages[1]).toBe('')
  expect((await stored()).tabs[0].commitMessage).toBe('shorter')
})

it('protects the previous file if the final encoded bytes exceed the storage budget', async () => {
  session.activate(first)
  await session.setEnabled('tabs')
  const previous = raw()
  storage.encryptStringAsync.mockResolvedValueOnce(Buffer.alloc(MAX_SESSION_BYTES))
  expect(await session.setEnabled('protected')).toBe(false)
  expect(raw()).toBe(previous)
  expect(session.snapshot()).toMatchObject({ error: expect.stringContaining('上限'), mode: 'tabs' })
  for (let i = 0; i < 64; i++) session.activate(path.join(home, String(i)))
  expect(await session.finish()).toBe(false)
  expect(raw()).toBe(previous)
})

it('does not report success or leave draft temp files after failed writes', async () => {
  session.activate(first)
  session.update(draft)
  fs.mkdirSync(file)
  expect(await session.setEnabled(true)).toBe(false)
  expect(session.snapshot()).toMatchObject({ enabled: false, error: expect.stringContaining('无法保存') })
  expect(await session.setEnabled(false)).toBe(false)
  expect(session.snapshot().error).toContain('无法清除')
  expect(fs.readdirSync(home)).toEqual(['workspace-session.json'])
})

it('preserves the existing file and the newest draft when atomic replacement fails', async () => {
  session.activate(first)
  await session.setEnabled(true)
  const previous = raw()
  session.update(draft)
  const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('locked') })
  try { expect(await session.flush()).toBe(false) } finally { rename.mockRestore() }
  expect(raw()).toBe(previous)
  expect(fs.readdirSync(home)).toEqual(['workspace-session.json'])
  expect(session.snapshot().tabs[0]).toMatchObject(draft)
  expect(await session.finish()).toBe(true)
  expect((await stored()).tabs[0]).toMatchObject(draft)
})

it('switches to tabs-only without forgetting in-memory drafts or encrypting later edits', async () => {
  session.activate(first)
  session.update(draft)
  session.activate(second)
  await session.setEnabled('protected')
  expect(await session.setEnabled('tabs')).toBe(true)
  expect(session.snapshot().tabs[0]).toMatchObject(draft)
  expect(read()).toEqual({ version: 2, mode: 'tabs', activePath: second, tabs: [
    { path: first, historyMode: true }, { path: second, historyMode: false },
  ] })
  session.update({ commitMessage: 'x'.repeat(MAX_DRAFT + 1), historyMode: false })
  expect(session.needsFlush).toBe(false)
  expect(await session.finish()).toBe(true)
  expect(storage.encryptStringAsync).toHaveBeenCalledOnce()
  expect((await stored()).tabs.map(tab => tab.commitMessage)).toEqual(['', ''])
  expect(await session.setEnabled('unsupported')).toBe(false)
})

it('retains the legacy original on failed migration and retries without mixing the two roots', async () => {
  const tabs = [{ path: first, ...draft }, { path: second, historyMode: false, commitMessage: 'second' }]
  const original = JSON.stringify({ version: 1, activePath: second, tabs })
  fs.writeFileSync(file, original)
  storage.isAsyncEncryptionAvailable.mockResolvedValue(false)
  session = await open()
  expect(session.snapshot()).toMatchObject({ enabled: true, activePath: second, tabs })
  expect(await session.finish()).toBe(false)
  expect(raw()).toBe(original)
  expect(session.error).toContain('明文会话尚未迁移')
  storage.isAsyncEncryptionAvailable.mockResolvedValue(true)
  expect(await session.finish()).toBe(true)
  expect(read().version).toBe(2)
  expect(raw()).not.toMatch(/修复界面|commitMessage/)
  expect(await stored()).toMatchObject({ activePath: second, tabs })
})

it.each(['key', 'path', 'identity', 'ciphertext'])('will not overwrite an unreadable protected record (%s)', async reason => {
  session.activate(first)
  session.identities.set(keyOf(first), identity)
  session.update(draft)
  await session.setEnabled('protected')
  const data = read()
  if (reason === 'key') storage.decryptStringAsync.mockRejectedValue(new Error(draft.commitMessage))
  if (reason === 'path') data.activePath = data.tabs[0].path = second
  if (reason === 'identity') data.tabs[0].identity = '1/2/3:4/5/7'
  if (reason === 'ciphertext') data.drafts += '!'
  fs.writeFileSync(file, JSON.stringify(data))
  const original = raw()
  session = await open()
  expect(session.snapshot()).toMatchObject({ unreadable: true, enabled: false, tabs: [] })
  expect(session.error).not.toContain(draft.commitMessage)
  session.activate(second)
  session.update(draft)
  expect(await session.setEnabled('tabs')).toBe(false)
  await session.finish()
  expect(raw()).toBe(original)
  expect(await session.setEnabled(false)).toBe(true)
  expect(fs.existsSync(file)).toBe(false)
})

it('does not downgrade silently when protection is unavailable', async () => {
  session.activate(first)
  session.update(draft)
  storage.isAsyncEncryptionAvailable.mockRejectedValue(new Error('offline'))
  expect(await session.setEnabled(true)).toBe(false)
  expect(session.error).toContain('Windows')
  expect(fs.existsSync(file)).toBe(false)
  expect(await session.setEnabled('tabs')).toBe(true)
  expect(raw()).not.toContain('修复界面')
  await expect(new DraftProtection(storage, 'linux').seal('test', draft)).rejects.toBeInstanceOf(ProtectionError)
})

it('does not let a late OS encryption overwrite newer edits or resurrect a deleted file', async () => {
  vi.useFakeTimers()
  session.activate(first)
  await session.setEnabled('protected')
  const slow = () => {
    const started = Promise.withResolvers()
    const gate = Promise.withResolvers()
    const encrypt = storage.encryptStringAsync.getMockImplementation()
    storage.encryptStringAsync.mockImplementationOnce(async text => {
      started.resolve()
      await gate.promise
      return encrypt(text)
    })
    return { started: started.promise, resume: () => gate.resolve() }
  }
  const firstSave = slow()
  session.update(draft)
  const pending = session.flush()
  await firstSave.started
  session.update({ ...draft, commitMessage: 'newest' })
  const closing = session.finish()
  firstSave.resume()
  expect(await Promise.all([pending, closing])).toEqual([true, true])
  expect((await stored()).tabs[0].commitMessage).toBe('newest')
  const lastSave = slow()
  session.update(draft)
  const saving = session.flush()
  await lastSave.started
  const disabled = session.setEnabled(false)
  session.update({ ...draft, commitMessage: 'after disabling' })
  lastSave.resume()
  await Promise.all([saving, disabled])
  await vi.runAllTimersAsync()
  await session.finish()
  expect(fs.existsSync(file)).toBe(false)
  expect(session.snapshot()).toMatchObject({ mode: 'off', enabled: false })
})
