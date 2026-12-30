import { checkpointGroups, togglePaths } from '../../src/checkpoint-groups.js'

const groups = paths => checkpointGroups(paths.map(path => ({ path }))).map(group =>
  [group.name, group.files.map(item => item.path)])

describe('Checkpoint suggestions', () => {
  it('joins feature files and tests without crossing application boundaries', () => {
    const editor = ['src/editor/view.jsx', 'src/editor/index.js', 'tests/unit/editor.test.mjs', 'electron/editor-open.cjs']
    const api = ['apps/api/src/editor.js', 'apps/api/tests/editor.integration.test.cjs']
    expect(groups([...editor, ...api, 'apps/site/src/editor.js', '.gitignore'])).toEqual([
      ['editor', editor], ['apps/api/editor', api], ['apps/site/editor', ['apps/site/src/editor.js']], ['.gitignore', ['.gitignore']],
    ])
  })

  it('keeps individual choices across suggested groups, without mutating previous sets', () => {
    const initial = new Set(['other', 'view'])
    const next = togglePaths(initial, ['view', 'test'])
    expect([...next]).toEqual(['other', 'view', 'test'])
    expect([...togglePaths(next, ['view', 'test'])]).toEqual(['other'])
    expect([...initial]).toEqual(['other', 'view'])
  })
})
