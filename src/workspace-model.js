// Tab identity is the canonical root supplied by the main process. Two
// worktrees that share a Git common directory must still use different keys.
export function workspaceFromSnapshot(snapshot) {
  const tabs = snapshot?.tabs ?? []
  return {
    activePath: snapshot?.activePath ?? null,
    paths: tabs.map(tab => tab.path),
    generation: snapshot?.generation ?? 0,
    enabled: snapshot?.enabled === true,
    unreadable: snapshot?.unreadable === true,
    error: snapshot?.error || '',
    views: new Map(tabs.map(tab => [tab.path, { historyMode: tab.historyMode, commitMessage: tab.commitMessage }])),
    closed: [],
    opened: snapshot?.opened?.path === snapshot?.activePath ? snapshot?.opened ?? null : null,
    openedNotice: '',
    startup: true,
  }
}

export function workspacePaths(paths, current) {
  return !current || paths.includes(current) ? paths : [...paths, current]
}

// Keep only the small pieces needed to reconstruct a view. All live Git data,
// selection sets and operation plans are discarded on activation.
export function workspaceAfterChange(previous, { result, leaving, closedPath = null }) {
  const snapshot = result.workspace
  const views = new Map(previous.views)
  if (leaving?.path) views.set(leaving.path, leaving)
  let paths = workspacePaths(previous.paths, leaving?.path)
  if (closedPath) paths = paths.filter(path => path !== closedPath)
  paths = snapshot?.tabs.map(tab => tab.path) ?? workspacePaths(paths, result.path)
  const activePath = snapshot ? snapshot.activePath : result.path || null
  const closed = previous.closed.filter(path => path !== closedPath && !paths.includes(path))
  if (closedPath) closed.unshift(closedPath)
  const generation = snapshot?.generation ?? previous.generation + 1
  const openedNotice = result.target ? `已克隆并打开仓库：${activePath}`
    : !closedPath && !previous.paths.includes(activePath) && activePath ? `已打开仓库：${activePath}` : ''
  return {
    ...previous, activePath, paths, generation, views, closed, openedNotice,
    error: snapshot?.error ?? previous.error,
    opened: generation === previous.generation ? previous.opened : result.state ?? null,
    startup: false,
  }
}

export function cyclePath(paths, active, direction) {
  if (paths.length < 2) return null
  const index = paths.indexOf(active)
  if (index < 0) return paths[direction > 0 ? 0 : paths.length - 1]
  return paths[(index + direction + paths.length) % paths.length]
}

// A short, unambiguous suffix keeps same-name repositories distinguishable.
// The displayed path is never used in a repository request.
export function tabLabels(paths) {
  const parts = paths.map(path => path.replace(/\\/g, '/').split('/').filter(Boolean))
  const result = new Map()
  for (const [index, path] of paths.entries()) {
    const segments = parts[index]
    let length = 1
    let label = segments.at(-1) || path
    while (length < segments.length && parts.some((other, i) =>
      i !== index && other.slice(-length).join('/').toLowerCase() === label.toLowerCase())) {
      length++
      label = segments.slice(-length).join('/')
    }
    result.set(path, label)
  }
  return result
}
