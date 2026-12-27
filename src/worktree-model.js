export function worktreeParent(root) {
  const index = Math.max(root.lastIndexOf('/'), root.lastIndexOf('\\'))
  if (index < 0) return ''
  if (index === 0 || (index === 2 && root[1] === ':')) return root.slice(0, index + 1)
  return root.slice(0, index)
}

export function createForm(trees) {
  const active = trees.find(tree => tree.current)
  return {
    kind: 'create', parent: worktreeParent(active.path), name: null,
    newBranch: '', existing: '', base: 'HEAD',
  }
}

// The form remembers both modes while editing. Only the active mode's
// explicit inputs can cross the preload bridge.
export function worktreeRequest(form) {
  const { kind, parent, base, path } = form
  if (kind === 'lock') return { kind, path, reason: form.reason.trim() }
  if (kind === 'unlock' || kind === 'remove') return { kind, path }
  const branch = kind === 'create' ? form.newBranch : form.existing
  const name = form.name ?? branch.split('/').at(-1)
  return kind === 'create' ? { kind, parent, name, branch, base } : { kind, parent, name, branch }
}

export function removeBlock(tree) {
  if (!tree.available) return '工作树目录不可用'
  if (tree.current || tree.open) return '请先关闭对应的仓库标签'
  if (tree.locked) return '请先解锁工作树'
  if (tree.detached || !tree.branch || /^0+$/.test(tree.head)) return '请先切换到有提交的本地分支'
  return ''
}
