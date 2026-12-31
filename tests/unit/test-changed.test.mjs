import { describe, expect, it } from 'vitest'
import { selectTests } from '../../scripts/test-changed.mjs'

const sources = new Map([
  ['electron/store.cjs', 'module.exports = {}'],
  ['electron/read.cjs', "require('./store.cjs')"],
  ['src/view.jsx', "import('./model.js')"],
  ['src/model.js', "export { label } from './label.js'"],
  ['tests/unit/store.test.cjs', "const store = require('../../electron/store.cjs')"],
  ['tests/unit/read.test.mjs', "import '../../electron/read.cjs'"],
  ['tests/ui/render.test.mjs', "import '../../src/view.jsx'"],
  ['tests/integration/read.integration.test.cjs', "require('../../electron/read.cjs')"],
  ['tests/ui/style-contracts.test.cjs', ''],
  ['tests/docs/copy.test.mjs', ''],
  ['tests/release/ci.test.cjs', ''],
])
const select = (...changed) => selectTests(changed, [...sources.keys()], file => sources.get(file))

describe('Local test selection', () => {
  it('walks CommonJS and ES imports, including literal lazy imports and re-exports', () => {
    expect(select('electron/store.cjs')).toEqual([
      'tests/integration/read.integration.test.cjs',
      'tests/unit/read.test.mjs',
      'tests/unit/store.test.cjs',
    ])
    expect(select('src/label.js')).toEqual(['tests/ui/render.test.mjs'])
  })

  it('keeps changed tests and covers inputs read from disk without including unrelated tests', () => {
    expect(select('docs/ci-cd.md', '.github/workflows/ci.yml', 'src/theme.css', 'tests/unit/read.test.mjs')).toEqual([
      'tests/docs/copy.test.mjs',
      'tests/release/ci.test.cjs',
      'tests/ui/style-contracts.test.cjs',
      'tests/unit/read.test.mjs',
    ])
  })

  it('maps probe launchers and static resource paths to their consumers', () => {
    const files = new Map([
      ['tests/ui/probe.test.cjs', "runProbe('window.cjs', 'ok')"],
      ['tests/ui/reader.test.cjs', "fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'styles.css'))"],
      ['tests/unit/tokens.test.mjs', "fs.readFileSync(path.join(root, 'src', 'styles.css'))"],
      ['tests/integration/cli.test.cjs', "path.resolve(__dirname, '../../scripts/test-changed.mjs')"],
      ['tests/release/size-performance-report.test.mjs', ''],
    ])
    const affected = change => selectTests([change], [...files.keys()], file => files.get(file))
    expect(affected('tests/support/window.cjs')).toEqual(['tests/ui/probe.test.cjs'])
    expect(affected('src/styles.css')).toEqual(['tests/ui/reader.test.cjs', 'tests/unit/tokens.test.mjs'])
    expect(affected('scripts/test-changed.mjs')).toContain('tests/integration/cli.test.cjs')
    expect(affected('docs/size-and-performance.md')).toEqual(['tests/release/size-performance-report.test.mjs'])
  })

  it('includes the real window layout probe for workbench styles and entry points', () => {
    const probe = 'tests/ui/workbench-window.test.cjs'
    const files = [probe, 'tests/ui/other-window.test.cjs']
    const affected = path => selectTests([path], files, () => '')
    for (const name of ['src/styles.css', 'src/workspace.css', 'src/file-paging.css', 'src/main.jsx', 'src/workbench-ui.jsx']) {
      expect(affected(name), name).toEqual([probe])
    }
    expect(affected('src/diagnostics.css')).toEqual([])
  })

  it('terminates on cycles and handles a deleted import target', () => {
    const files = new Map([
      ['electron/a.cjs', "require('./b.cjs'); require('./missing.cjs')"],
      ['electron/b.cjs', "require('./a.cjs')"],
      ['tests/unit/entry.test.cjs', "require('../../electron/a.cjs')"],
    ])
    expect(selectTests(['electron/missing.cjs'], [...files.keys()], file => files.get(file)))
      .toEqual(['tests/unit/entry.test.cjs'])
  })

  it('avoids parsing unrelated source for docs or a single test edit', () => {
    const files = [...sources.keys()]
    const unexpected = () => { throw new Error('Unexpected source read') }
    expect(selectTests(['README.md'], files, unexpected)).toEqual(['tests/docs/copy.test.mjs'])
    expect(selectTests(['tests/unit/read.test.mjs'], files, unexpected)).toEqual(['tests/unit/read.test.mjs'])
    expect(select()).toEqual([])
    expect(select('other.txt')).toEqual([])
  })
})
