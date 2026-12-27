import { vi } from 'vitest'
import { renderApp } from './render-app.mjs'
import { commitFixture, fileFixture, ledgerRecordFixture, repositoryState, unifiedDiff } from './gitglass-fixtures.mjs'

export const A = 'C:/work/customer/api'
export const B = 'C:/work/billing/api'

export function mountWorkspace(overrides = {}, roots = [A]) {
  let paths = [...roots]
  let activePath = paths[0] ?? null
  let generation = 1
  const snapshots = new Map()
  const workspace = () => ({
    generation, activePath, enabled: false, error: '',
    tabs: paths.map(path => ({ path, commitMessage: '', historyMode: false, ...snapshots.get(path) })),
  })
  const state = () => activePath ? repositoryState({
    path: activePath,
    branch: activePath === A ? 'feature' : 'main',
    files: [fileFixture({ path: 'common.js' }), fileFixture({ path: 'other.js' })],
  }) : { ok: false, files: [] }
  const open = async path => {
    if (!paths.includes(path)) paths.push(path)
    activePath = path
    generation++
    return { ok: true, path, state: state(), workspace: workspace() }
  }
  return renderApp({
    getWorkspace: vi.fn(async () => workspace()),
    getState: vi.fn(async () => state()),
    getLedger: vi.fn(async () => [ledgerRecordFixture({ id: activePath, intent: activePath === A ? 'A-read' : 'B-read', cwd: activePath })]),
    getDiff: vi.fn(async file => ({ ok: true, stdout: unifiedDiff().replace('src/main.jsx', file.path) })),
    rememberWorkspaceView: vi.fn(async view => { snapshots.set(activePath, view); return true }),
    queryHistory: vi.fn(async () => ({ commits: [commitFixture()] })),
    chooseRepository: vi.fn(async () => open(activePath === A ? B : A)),
    openRepository: vi.fn(open),
    closeRepository: vi.fn(async path => {
      paths = paths.filter(entry => entry !== path)
      if (activePath === path) {
        activePath = paths[0] ?? null
        generation++
      }
      return { ok: true, state: activePath ? state() : null, workspace: workspace() }
    }),
    ...overrides,
  })
}
