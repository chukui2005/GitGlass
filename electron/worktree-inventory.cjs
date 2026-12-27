const fs = require('node:fs/promises')
const path = require('node:path')
const { redactCredentials } = require('./git-command-service.cjs')
const { MAX_REPOSITORY_PATH } = require('./repository-opener.cjs')

const INCOMPLETE = '无法读取完整的工作树和分支清单。请检查 Git 版本、仓库和命令账本后重试。'
const UNAVAILABLE = '无法确认工作树目录与仓库的关联。请检查路径或在 Git 中修复后重试。'
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const LOCAL = 'refs/heads/'
const INVENTORY_LIMIT = 2 * 1024 * 1024
const BRANCHES = ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)%00', 'refs/heads']

class WorktreeError extends Error {}

function check(value, reason = INCOMPLETE) {
  if (!value) throw new WorktreeError(reason)
}

function keyOf(root) {
  const normalized = path.resolve(root)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function absolutePath(value) {
  check(value && value.length <= MAX_REPOSITORY_PATH && path.isAbsolute(value) && !value.includes('\0'))
  // Use fully qualified drive or UNC roots on Windows. Never accept drive-relative paths.
  check(process.platform !== 'win32' || /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^.\\/?:]+[\\/][^\\/]+)/.test(value))
  check(!value.split(path.sep === '\\' ? /[\\/]/ : /\//).some(part => part === '..' || part === '.'))
  return path.resolve(value)
}

function localBranch(ref) {
  check(ref?.startsWith(LOCAL) && ref.length > LOCAL.length && !/[ ~^:?*[\\]/.test(ref) &&
    !/[\r\n\t]/.test(ref) && !ref.includes('..') && !ref.includes('@{') && !ref.includes('//'))
  return ref.slice(LOCAL.length)
}

// -z leaves spaces, quotes, tabs and even newlines in paths and lock reasons
// untouched. Never trim a record or accept a prefix of a partial listing.
function parseWorktrees(raw) {
  check(typeof raw === 'string' && raw.endsWith('\0\0') && !raw.includes('\ufffd'))
  const roots = new Set()
  return raw.slice(0, -2).split('\0\0').map((record, index) => {
    const [header, ...fields] = record.split('\0')
    check(header.startsWith('worktree '))
    const root = absolutePath(header.slice(9))
    const key = keyOf(root)
    check(!roots.has(key))
    roots.add(key)
    const attributes = new Map()
    for (const field of fields) {
      const space = field.indexOf(' ')
      const name = space < 0 ? field : field.slice(0, space)
      const value = space < 0 ? '' : field.slice(space + 1)
      check(['HEAD', 'branch', 'detached', 'bare', 'locked', 'prunable'].includes(name))
      check(!attributes.has(name))
      if (name === 'bare' || name === 'detached') check(space < 0)
      attributes.set(name, value)
    }
    const bare = attributes.has('bare')
    const detached = attributes.has('detached')
    const head = attributes.get('HEAD') || ''
    const branch = attributes.has('branch') ? localBranch(attributes.get('branch')) : ''
    if (bare) check(index === 0 && attributes.size === 1)
    else check(OID.test(head) && detached !== Boolean(branch))
    return {
      path: root, main: index === 0, bare, branch, head, detached,
      locked: attributes.has('locked'), lockReason: redactCredentials(attributes.get('locked') || ''),
      prunable: attributes.has('prunable'), pruneReason: redactCredentials(attributes.get('prunable') || ''),
    }
  })
}

function parseLocalBranches(raw, trees) {
  check(typeof raw === 'string' && !raw.includes('\ufffd'))
  const occupation = new Map()
  for (const tree of trees) {
    if (!tree.branch) continue
    if (!occupation.has(tree.branch)) occupation.set(tree.branch, [])
    occupation.get(tree.branch).push(tree.path)
  }
  const seen = new Set()
  if (!raw) return []
  check(raw.endsWith('\0\n'))
  return raw.slice(0, -2).split('\0\n').map(line => {
    const values = line.split('\0')
    const [ref, head, type, symref] = values
    const name = localBranch(ref)
    check(values.length === 4 && OID.test(head) && type === 'commit' && !seen.has(name))
    seen.add(name)
    return { name, head, symbolic: Boolean(symref), occupied: occupation.get(name) || [] }
  })
}

async function readGit(repository, cwd, argv, intent, reason = INCOMPLETE, input = null) {
  const { record, stdout } = await repository.commands.runCapturingOutput({
    cwd, argv, intent, source: 'background', maxOutputBytes: INVENTORY_LIMIT, retainOutput: false, input,
  })
  check(record.ok && !record.outputTruncated && !stdout.includes('\ufffd'), reason)
  return stdout
}

async function identifyDirectory(directory) {
  const stat = await fs.lstat(directory, { bigint: true })
  check(stat.isDirectory() && !stat.isSymbolicLink() && stat.ino !== 0n, UNAVAILABLE)
  const canonical = await fs.realpath(directory)
  check(keyOf(canonical) === keyOf(directory), UNAVAILABLE)
  return { canonical, id: [stat.dev, stat.ino, stat.birthtimeNs].join('/') }
}

async function readPointer(file, prefix = '') {
  const stat = await fs.lstat(file)
  check(stat.isFile() && stat.size <= MAX_REPOSITORY_PATH * 4 + 32, UNAVAILABLE)
  const text = (await fs.readFile(file, 'utf8')).replace(/\r?\n$/, '')
  check(text.startsWith(prefix) && text.length > prefix.length && !/[\r\n\0\ufffd]/.test(text), UNAVAILABLE)
  return path.resolve(path.dirname(file), text.slice(prefix.length))
}

// Both ends of a linked worktree must still point to one another. Merely
// finding a .git folder could identify a replacement or enclosing repository.
async function identifyTree(tree, common, root = null) {
  const { id: rootId } = root || await identifyDirectory(tree.path)
  const marker = path.join(tree.path, '.git')
  const gitDir = (await fs.lstat(marker)).isDirectory() ? marker : await readPointer(marker, 'gitdir: ')
  const { id: gitId } = await identifyDirectory(gitDir)
  if (tree.main) {
    check(keyOf(common) === keyOf(gitDir), UNAVAILABLE)
  } else {
    check(keyOf(path.dirname(gitDir)) === keyOf(path.join(common, 'worktrees')), UNAVAILABLE)
    const backlink = await readPointer(path.join(gitDir, 'gitdir'))
    const commonDir = await readPointer(path.join(gitDir, 'commondir'))
    check(keyOf(backlink) === keyOf(marker) && keyOf(commonDir) === keyOf(common), UNAVAILABLE)
  }
  return { gitDir, rootId, gitId }
}

async function resolveTree(repository, root) {
  const output = await readGit(repository, root, [
    'rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir',
  ], 'Verify worktree location', UNAVAILABLE)
  const lines = output.replace(/\r?\n$/, '').split(/\r?\n/)
  check(lines.length === 3, UNAVAILABLE)
  const [reported, gitDir, common] = lines.map(absolutePath)
  check(keyOf(reported) === keyOf(root), UNAVAILABLE)
  return { gitDir, common }
}

async function inspectWorktrees(repository, isOpen) {
  const cwd = repository.cwd
  check(cwd, UNAVAILABLE)
  const location = await resolveTree(repository, cwd)
  const { common } = location
  const { id: commonId } = await identifyDirectory(common)
  const trees = parseWorktrees(await readGit(repository, cwd,
    ['worktree', 'list', '--porcelain', '-z'], 'List worktrees'))
  const current = trees.find(tree => keyOf(tree.path) === keyOf(cwd))
  check(current && !current.prunable && !current.bare, UNAVAILABLE)
  const branches = parseLocalBranches(await readGit(repository, cwd, BRANCHES, 'Read worktree branches'), trees)
  const identities = new Map()
  const unavailable = new Map()
  // Bound file handles even in a repository with hundreds of linked trees.
  for (let start = 0; start < trees.length; start += 12) {
    await Promise.all(trees.slice(start, start + 12).map(async tree => {
      if (tree.bare) return
      if (tree.prunable) { unavailable.set(tree.path, 'prunable'); return }
      let root
      try {
        root = await identifyDirectory(tree.path)
        identities.set(tree.path, await identifyTree(tree, common, root))
      } catch (error) {
        // Only a failed read of the root itself suggests a missing volume.
        // An accessible folder with a missing .git marker needs a link check.
        const offline = !root && !(error instanceof WorktreeError)
        unavailable.set(tree.path, offline ? 'offline' : 'association')
      }
    }))
  }
  const active = identities.get(current.path)
  check(active && keyOf(active.gitDir) === keyOf(location.gitDir), UNAVAILABLE)
  const entries = trees.map(tree => ({
    ...tree, available: identities.has(tree.path), unavailableReason: unavailable.get(tree.path) || '',
    current: tree === current, open: tree === current || isOpen(tree.path),
  }))
  return { trees: entries, branches, commonId, common, active, identities }
}

module.exports = {
  inspectWorktrees, parseWorktrees, parseLocalBranches, resolveTree, identifyTree,
  readGit, identifyDirectory, keyOf, WorktreeError, check, INCOMPLETE, UNAVAILABLE,
}
