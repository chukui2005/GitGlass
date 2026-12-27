const fs = require('node:fs')
const path = require('node:path')

// Matches the per-entry limit RecentRepositories accepts from disk.
const MAX_REPOSITORY_PATH = 4096
const INVALID_PATH = '仓库路径无效。请选择一个本地文件夹。'
const MISSING_PATH = '路径不存在，无法打开该仓库。'
const NOT_A_REPOSITORY = '此文件夹不是 Git 仓库。请选择包含 .git 目录的项目文件夹。'
const UNREADABLE_REPOSITORY = '无法读取仓库根目录。请确认文件夹可访问，并选择包含 .git 目录的项目文件夹。'
const CHANGED_ROOT = '无法确认这是原来的工作树。请核对目录，原草稿未转交。'

function isCandidate(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_REPOSITORY_PATH && !value.includes('\0')
}

/**
 * Resolves a candidate folder without changing the active worktree.
 *
 * The renderer can pass any local path, so the folder is still validated with
 * `git rev-parse --show-toplevel`; the string from the renderer is never trusted
 * as a repository root. Failures come back as data with a Chinese explanation
 * instead of throwing, because every caller has to show them in the UI.
 */
async function resolveRepositoryPath(candidate, commandService) {
  if (!isCandidate(candidate)) return { ok: false, message: INVALID_PATH }
  const resolved = path.resolve(candidate)
  if (!fs.existsSync(resolved)) return { ok: false, missing: true, message: MISSING_PATH }
  const execution = await commandService.run({
    argv: ['rev-parse', '--show-toplevel'], intent: 'Resolve repository root', source: 'background',
    cwd: resolved, discoverRoot: true,
  })
  if (!execution.ok) {
    const notRepository = /not a git repository|not a git repo/i.test(execution.stderr || '')
    return {
      ok: false,
      message: notRepository ? NOT_A_REPOSITORY : UNREADABLE_REPOSITORY,
      execution,
    }
  }
  const reportedRoot = execution.stdout.replace(/\r?\n$/, '')
  if (execution.outputTruncated || !isCandidate(reportedRoot) || !path.isAbsolute(reportedRoot)) {
    return { ok: false, message: UNREADABLE_REPOSITORY, execution }
  }
  try {
    return { ok: true, path: fs.realpathSync.native(reportedRoot), execution }
  } catch {
    return { ok: false, message: UNREADABLE_REPOSITORY, execution }
  }
}

async function openRepositoryPath({
  candidate, commandService, repository, remember, setRepositoryPath,
  requireRoot = false, repositoryFor = (_root) => repository, validateRoot = null, matchesIdentity = null,
}) {
  const result = await resolveRepositoryPath(candidate, commandService)
  if (!result.ok) return result
  const root = result.path
  // A remembered root whose .git disappeared must not silently open a parent repo.
  if (requireRoot && path.resolve(candidate) !== root) return { ok: false, message: UNREADABLE_REPOSITORY }
  if (matchesIdentity && !matchesIdentity(root)) return { ok: false, message: CHANGED_ROOT, changedRoot: true }
  const state = await repositoryFor(root).state(root)
  if (!state.ok) return { ok: false, message: state.error || UNREADABLE_REPOSITORY, state, execution: result.execution }
  if (validateRoot && !await validateRoot(root)) return { ok: false, message: UNREADABLE_REPOSITORY }
  // Recheck after the last asynchronous step, before changing MRU, watches or drafts.
  if (matchesIdentity && !matchesIdentity(root)) return { ok: false, message: CHANGED_ROOT, changedRoot: true }
  remember(root)
  setRepositoryPath(root)
  return { ...result, state }
}

module.exports = { openRepositoryPath, resolveRepositoryPath, MAX_REPOSITORY_PATH }
