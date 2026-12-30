const fs = require('node:fs/promises')
const path = require('node:path')
const { resolveRepositoryName } = require('./repository-cloner.cjs')
const { MAX_REPOSITORY_PATH } = require('./repository-opener.cjs')
const { identifyDirectory, readGit, keyOf, check, WorktreeError } = require('./worktree-inventory.cjs')

const INVALID = '请检查工作树操作、分支和目录。'
const LOCATION = '请选择真实、可访问的绝对父目录，不能使用链接或路径跳转。'
const NAME = '请使用有效的新文件夹名，不要包含路径、保留名称或末尾空格。'
const EXISTS = '目标目录已存在或已登记为工作树，请换一个新目录。'
const NESTED = '请在现有工作树和 Git 仓库之外选择父目录。'
const BRANCH = '分支名无效，请输入有效的本地分支名。'
const BUSY = '这个分支已在工作树中使用，请打开对应目录。'
const CONFLICT = '分支已存在或与现有分支路径冲突，请换一个名称。'
const START = '起点不可用，请先创建提交或选择已有的本地分支。'
const AMBIGUOUS = '无法唯一确定该本地分支。请检查同名引用并刷新。'

function hasKeys(input, names) {
  return input && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).length === names.length && names.every(key => Object.hasOwn(input, key))
}

async function exists(file) {
  try {
    await fs.lstat(file)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw new WorktreeError(LOCATION)
  }
}

function within(directory, target) {
  const relative = path.relative(directory, target)
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
}

async function destination(input, inventory) {
  const { name, parent } = input
  check(typeof parent === 'string' && parent.length <= MAX_REPOSITORY_PATH && path.isAbsolute(parent) &&
    !/[\0\r\n]/.test(parent) && !parent.split(/[\\/]/).some(part => part === '.' || part === '..'), LOCATION)
  if (process.platform === 'win32') check(/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^.\\/?:]+[\\/][^\\/]+)/.test(parent), LOCATION)
  check(typeof name === 'string' && name && name.trim() === name && !/\p{Surrogate}/u.test(name) &&
    !/^(?:\.git|git~1|conin\$|conout\$|(?:com|lpt)[¹²³]|(?:con|prn|aux|nul|(?:com|lpt)[1-9]) +)(?:\..*)?$/i.test(name) &&
    resolveRepositoryName(name, { kind: 'file', value: '' }).ok, NAME)
  // Git records the on-disk spelling of the parent, even when a user typed
  // a different drive or folder case on Windows. Preview that same spelling.
  let identity
  try { identity = await identifyDirectory(path.resolve(parent)) } catch { throw new WorktreeError(LOCATION) }
  const { id, canonical: directory } = identity
  const target = path.join(directory, name)
  check(path.dirname(target) === directory && target.length <= MAX_REPOSITORY_PATH, NAME)
  check(!inventory.trees.some(tree => keyOf(tree.path) === keyOf(target)) && !await exists(target), EXISTS)
  check(!inventory.trees.some(tree => within(tree.path, directory)) && !within(inventory.common, directory), NESTED)
  // Include other repositories, submodules, linked checkouts and bare repos.
  for (let ancestor = directory; ; ancestor = path.dirname(ancestor)) {
    check(path.basename(ancestor).toLowerCase() !== '.git' && !await exists(path.join(ancestor, '.git')), NESTED)
    if (await exists(path.join(ancestor, 'HEAD'))) {
      check(!await exists(path.join(ancestor, 'objects')) && !await exists(path.join(ancestor, 'commondir')), NESTED)
    }
    if (ancestor === path.dirname(ancestor)) break
  }
  return { target, id }
}

function branchKey(name) {
  return process.platform === 'win32' ? name.toLowerCase() : name
}

function collides(name, existing) {
  const a = branchKey(name)
  const b = branchKey(existing)
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/')
}

async function creation(repository, inventory, input) {
  const { kind, branch } = input
  const creating = kind === 'create'
  const keys = ['kind', 'branch', 'parent', 'name']
  if (creating) keys.push('base')
  check((creating || kind === 'checkout') && hasKeys(input, keys), INVALID)
  check(typeof branch === 'string' && branch && branch.length <= 255 && !/\p{Surrogate}/u.test(branch) &&
    !/^(?:-|@(?:$|\{)|HEAD$)|[\r\n\0]/.test(branch), BRANCH)
  const { branches, trees } = inventory
  const active = trees.find(tree => tree.current)
  const local = name => branches.find(entry => entry.name === name && !entry.symbolic)
  const chosen = creating ? (input.base === 'HEAD' ? active : local(input.base)) : local(branch)
  if (creating) {
    check(!branches.some(entry => collides(branch, entry.name)) &&
      !trees.some(tree => tree.branch && collides(branch, tree.branch)), CONFLICT)
  } else {
    check(!trees.some(tree => tree.branch && branchKey(branch) === branchKey(tree.branch)), BUSY)
  }
  check(chosen && !/^0+$/.test(chosen.head), START)
  const cwd = repository.cwd
  const checked = await readGit(repository, cwd, ['check-ref-format', '--branch', branch], 'Check worktree branch name', BRANCH)
  check(checked.replace(/\r?\n$/, '') === branch, BRANCH)
  if (!creating) {
    // worktree add needs the short name for an attached checkout. Refuse
    // ambiguous names instead of letting Git silently choose a tag or remote.
    const resolved = await readGit(repository, cwd,
      ['rev-parse', '--verify', '--symbolic-full-name', '--end-of-options', branch],
      'Verify worktree branch', AMBIGUOUS)
    check(resolved.trim() === 'refs/heads/' + branch, AMBIGUOUS)
  }
  const base = creating ? input.base : branch
  const ref = creating && base === 'HEAD' ? 'HEAD' : 'refs/heads/' + base
  const head = await readGit(repository, cwd,
    ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], 'Verify worktree start', START)
  check(head.trim() === chosen.head, START)
  const { target, id } = await destination(input, inventory)
  const argv = creating
    ? ['worktree', 'add', '--quiet', '--no-track', '-b', branch, '--', target, chosen.head]
    : ['worktree', 'add', '--quiet', '--no-guess-remote', '--', target, branch]
  return {
    intent: creating ? 'Create worktree and branch' : 'Check out branch in worktree',
    argv, details: { kind, path: target, branch, base, head: chosen.head }, identity: id,
  }
}

module.exports = { creation, hasKeys, destination, within, INVALID }
