import { useCallback, useEffect, useMemo, useState } from 'react'
import { workspaceAfterChange, workspaceFromSnapshot } from './workspace-model.js'

// The window outlives a mounted repository. On activation, scope both the
// command bridge and the React subtree to the same generation.
export function useWorkspaceSession(api) {
  const [workspace, setWorkspace] = useState(() => api.getWorkspace ? null : workspaceFromSnapshot(null))
  const [drafts, setDrafts] = useState(() => new Map())
  const [loadFailed, setLoadFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const retry = () => { setLoadFailed(false); setAttempt(value => value + 1) }

  useEffect(() => {
    if (!api.getWorkspace) return
    let active = true
    api.getWorkspace().then(snapshot => {
      if (!active) return
      setDrafts(new Map(snapshot.tabs.map(tab => [tab.path, tab.commitMessage])))
      setWorkspace(workspaceFromSnapshot(snapshot))
    }).catch(() => { if (active) setLoadFailed(true) })
    const unsubscribe = api.onWorkspaceError?.(error => {
      if (active) setWorkspace(current => current && { ...current, error })
    })
    return () => { active = false; unsubscribe?.() }
  }, [api, attempt])

  const generation = workspace?.generation
  // The workbench captures its initial read on mount. Keep the long-lived
  // session free of file arrays once the hand-off completes.
  useEffect(() => {
    if (workspace?.opened) {
      setWorkspace(current => current?.generation === generation ? { ...current, opened: null } : current)
    }
  }, [generation, workspace?.opened])

  const gitglass = useMemo(() => generation != null && api.forRepository
    ? { ...api, ...api.forRepository(generation) }
    : api, [api, generation])

  const activate = useCallback((result, leaving, closedPath = null) => {
    setWorkspace(current => current.generation === generation
      ? workspaceAfterChange(current, { result, leaving, closedPath })
      : current)
  }, [generation])

  // A verified removal retires this directory. A future checkout at the
  // same path must never inherit a previous checkout's draft or review state.
  const forgetRemoved = (path) => {
    setWorkspace(current => {
      if (!current.closed.includes(path)) return current
      const views = new Map(current.views)
      views.delete(path)
      return { ...current, views, closed: current.closed.filter(root => root !== path) }
    })
    setDrafts(previous => {
      if (!previous.has(path)) return previous
      const next = new Map(previous)
      next.delete(path)
      return next
    })
  }

  const configure = async (mode) => {
    try {
      const result = await gitglass.setWorkspaceRestore(mode)
      const next = result.workspace
      setWorkspace(current => ({
        ...current, enabled: next.enabled, mode: next.mode ?? (next.enabled ? 'protected' : 'off'),
        unreadable: next.unreadable, error: next.error,
      }))
      return result.ok
    } catch {
      setWorkspace(current => ({ ...current, error: '无法更改会话设置，请稍后重试。' }))
      return false
    }
  }

  const clearUpdateRecovery = async () => {
    try {
      if (!(await gitglass.clearUpdateRecovery()).ok) return false
      setWorkspace(current => ({ ...current, updateProblem: null }))
      return true
    } catch { return false }
  }

  return { workspace, drafts, setDrafts, gitglass, activate, forgetRemoved, configure, clearUpdateRecovery, loadFailed, retry }
}
