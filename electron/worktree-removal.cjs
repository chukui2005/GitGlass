const fs = require('node:fs/promises')
const path = require('node:path')
const { check, identifyTree, readGit } = require('./worktree-inventory.cjs')

const NOT_CLEAN = '工作树有改动、未跟踪或忽略的内容。请先在该目录核对并处理。'
const UNKNOWN = '无法完整核实工作树中的文件和索引，已停止操作。'
const PROGRESS = '工作树有未完成的 Git 操作或锁文件，请先处理。'
const UNSAFE = '工作树包含子模块、链接、特殊索引标记或过滤器，无法安全继续。'
const MOVED = '工作树的目录、分支或提交已变化，请重新预览。'
const STATUS = [
  '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
  '-c', 'core.ignoreStat=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all',
  '--ignored', '--ignore-submodules=none',
]
const MARKERS = new Set([
  'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'BISECT_START', 'BISECT_LOG',
  'rebase-merge', 'rebase-apply', 'sequencer', 'MERGE_AUTOSTASH', 'AUTO_MERGE',
])

async function checkOperation(gitDir) {
  const files = await fs.readdir(gitDir)
  check(!files.some(file => MARKERS.has(file) || file.endsWith('.lock')), PROGRESS)
  // A per-worktree config or private refs would be lost with the admin folder.
  check(!files.includes('config.worktree') && !files.includes('modules'), UNSAFE)
  if (files.includes('refs')) {
    const refs = path.join(gitDir, 'refs')
    check((await fs.readdir(refs)).length === 0, UNSAFE)
  }
}

function trackedFiles(raw) {
  const files = new Map()
  if (!raw) return files
  check(raw.endsWith('\0'), UNKNOWN)
  for (const entry of raw.slice(0, -1).split('\0')) {
    // Uppercase H and stage zero exclude skip-worktree, assume-unchanged,
    // unmerged entries, gitlinks and symlinks. No path goes into argv.
    const match = /^H 100(?:644|755) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t(.+)$/u.exec(entry)
    check(match && !match[2].startsWith('"') && !files.has(match[2]), UNSAFE)
    const parts = match[2].split('/')
    check(parts.every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'), UNSAFE)
    files.set(match[2], match[1])
  }
  return files
}

// Git can omit ignored and empty directories, disabled index entries and
// mounted links. Walk the actual directory without following links. Every
// directory must be a prefix of a tracked path, every file a tracked leaf.
async function checkContents(root, tracked) {
  const dirs = new Set()
  for (const file of tracked.keys()) {
    for (let slash = file.indexOf('/'); slash !== -1; slash = file.indexOf('/', slash + 1)) {
      dirs.add(file.slice(0, slash))
    }
  }
  const pending = ['']
  let count = 0
  while (pending.length) {
    const prefix = pending.pop()
    const dir = await fs.opendir(path.join(root, prefix))
    for await (const entry of dir) {
      const relative = prefix + entry.name
      if (relative === '.git' && entry.isFile()) continue
      check(!entry.isSymbolicLink(), UNSAFE)
      if (entry.isDirectory()) {
        check(dirs.has(relative), NOT_CLEAN)
        pending.push(relative + '/')
      } else {
        check(entry.isFile() && tracked.has(relative), NOT_CLEAN)
        count++
      }
    }
  }
  check(count === tracked.size, NOT_CLEAN)
}

const ATTRIBUTES = ['filter', 'working-tree-encoding', 'ident']

async function checkAttributes(repository, root, names, source = '') {
  for (let i = 0; i < names.length; i += 1000) {
    await checkGroup(repository, root, names.slice(i, i + 1000), source)
  }
}

async function checkGroup(repository, root, names, source) {
  const argv = ['check-attr', ...(source ? ['--source=' + source] : []), '-z', '--stdin', ...ATTRIBUTES]
  const output = await readGit(repository, root, argv,
    'Check worktree attributes', UNKNOWN, names.join('\0') + '\0')
  const attributes = output.split('\0')
  const width = ATTRIBUTES.length * 3
  check(attributes.length === names.length * width + 1 && attributes.pop() === '', UNKNOWN)
  for (let i = 0; i < attributes.length; i += 3) {
    check(attributes[i] === names[Math.floor(i / width)] && attributes[i + 1] === ATTRIBUTES[(i / 3) % ATTRIBUTES.length], UNKNOWN)
    check(['unset', 'unspecified'].includes(attributes[i + 2]), UNSAFE)
  }
}

async function checkBlobs(repository, root, files) {
  const names = [...files.keys()]
  // Detect edits hidden by stale size/mtime metadata. Use Git's own line
  // ending conversion and avoid invoking custom clean filters to prove safety.
  for (let start = 0; start < names.length; start += 1000) {
    const group = names.slice(start, start + 1000)
    await checkGroup(repository, root, group, '')
    const hashed = await readGit(repository, root, ['hash-object', '--stdin-paths'],
      'Verify worktree file contents', UNKNOWN, group.join('\n') + '\n')
    const hashes = hashed.replace(/\r?\n$/, '').split(/\r?\n/)
    check(hashes.length === group.length && group.every((file, i) => hashes[i] === files.get(file)), NOT_CLEAN)
  }
}

async function checkRemoval(repository, inventory, tree) {
  check(!tree.open && !tree.current, '工作树仍在标签中打开。请先关闭对应标签。')
  check(!tree.locked, '工作树已锁定，请先解锁。')
  check(!tree.detached && tree.branch && !/^0+$/.test(tree.head), '请先将工作树切换到有提交的本地分支。')
  const branch = inventory.branches.find(entry => entry.name === tree.branch)
  check(branch && !branch.symbolic && branch.head === tree.head && branch.occupied.length === 1, MOVED)
  await checkCleanTree(repository, inventory, tree)
}

async function checkCleanTree(repository, inventory, tree) {
  check(!tree.open && !tree.current && !tree.main && !tree.locked && tree.available, MOVED)
  const identity = inventory.identities.get(tree.path)
  await checkOperation(identity.gitDir)
  const raw = await readGit(repository, tree.path, ['ls-files', '-v', '--stage', '-z'],
    'Check worktree index', UNKNOWN)
  const files = trackedFiles(raw)
  await checkContents(tree.path, files)
  await checkBlobs(repository, tree.path, files)
  const ref = await readGit(repository, tree.path, tree.detached
    ? ['rev-parse', '--abbrev-ref', 'HEAD'] : ['symbolic-ref', '--quiet', 'HEAD'], 'Verify worktree HEAD', MOVED)
  const head = await readGit(repository, tree.path,
    ['rev-parse', '--verify', 'HEAD^{commit}'], 'Verify worktree commit', MOVED)
  check(ref.trim() === (tree.detached ? 'HEAD' : 'refs/heads/' + tree.branch) && head.trim() === tree.head, MOVED)
  const status = await readGit(repository, tree.path, STATUS, 'Check worktree for local data', UNKNOWN)
  check(status === '', NOT_CLEAN)
  await checkOperation(identity.gitDir)
  const verified = await identifyTree(tree, inventory.common)
  check(verified.gitId === identity.gitId && verified.rootId === identity.rootId, MOVED)
}

module.exports = { checkRemoval, checkCleanTree, checkAttributes, trackedFiles }
