import { indexChanges, matchingChanges, matchingCommands } from '../../src/command-palette-model.js'
import { resolveShortcut } from '../../src/shortcut-policy.js'

it('ranks the current path above names, prefixes, substrings and old paths', () => {
  const files = [
    { path: 'lib/old-user.test.ts' }, { path: 'lib/user.test.tsx' },
    { path: 'moved.ts', oldPath: 'services/user.test.ts' },
    { path: 'lib/user.test.ts', area: 'staged' }, { path: 'user.test.ts' },
  ].map(file => ({ area: 'unstaged', ...file }))
  const entries = indexChanges(files)
  expect(matchingChanges(entries, 'USER.test.ts').map(item => item.file)).toEqual([files[4], files[3], files[1], files[0], files[2]])
  expect(matchingChanges(entries, 'test lib\\user').map(item => item.file)).toEqual([files[1], files[3]])
  expect(matchingChanges(entries, 'services user')).toMatchObject([{ id: 'unstaged:moved.ts' }])
  expect(matchingChanges(entries, 'missing')).toEqual([])
  expect(matchingChanges(entries, '  ')).toBe(entries)
})

it('matches unordered command terms including the shortcut without discarding disabled reasons', () => {
  const commands = [{ label: '打开', keywords: '文件 file', shortcut: 'Ctrl P', available: false, reason: '不可用' }]
  expect(matchingCommands(commands, 'FILE Ctrl 打开')).toEqual(commands)
  expect(matchingCommands(commands, 'open')).toEqual([])
})

it('respects text input, modifier, modal and busy boundaries for quick file navigation', () => {
  const event = { key: 'P', ctrlKey: true }
  const context = { hasRepository: true }
  expect(resolveShortcut(event, context)).toBe('find-change')
  expect(resolveShortcut({ key: 'p', metaKey: true }, context)).toBe('find-change')
  for (const extra of [{ isComposing: true }, { shiftKey: true }, { repeat: true }, { altKey: true }, { target: { tagName: 'textarea' } }]) {
    expect(resolveShortcut({ ...event, ...extra }, context)).toBeNull()
  }
  for (const extra of [{ hasRepository: false }, { loading: true }, { paletteOpen: true }, { blockingContextOpen: true }]) {
    expect(resolveShortcut(event, { ...context, ...extra })).toBeNull()
  }
})
