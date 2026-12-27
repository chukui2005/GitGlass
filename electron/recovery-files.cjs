const { digest, localPath, metadata, readRegular, safeRelative } = require('./conflict-file.cjs')
const { resolveGitDirectory } = require('./repository-service.cjs')
const { requireState } = require('./recovery-state.cjs')
const { waitForGitReads } = require('./git-command-service.cjs')

const collision = '恢复可能覆盖尚未跟踪或已忽略的文件。请先备份并移开相关文件。'
const limited = '无法安全核对所有受影响的文件。请检查文件类型、索引标记和大小，或在终端处理。'
const redirected = '后续提交可能触发改名或路径冲突，无法排除覆盖本地文件的风险。请备份后在终端核对。'
const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none', '-z']

function rows(raw) {
  const result = raw.split('\0')
  requireState(result.pop() === '' && !raw.includes('\ufffd'), limited)
  return result
}

function trackedFiles(raw) {
  const tracked = new Map()
  for (const row of rows(raw)) {
    const tab = row.indexOf('\t')
    const [tag, mode, id, stage] = row.slice(0, tab).split(' ')
    // A skipped or assumed-unchanged entry can hide work from git status.
    requireState(tab > 0 && (tag === 'H' || tag === 'M') && id && /^[0-3]$/.test(stage) && mode !== '160000', limited)
    tracked.set(row.slice(tab + 1), mode)
  }
  return tracked
}

function snapshot(root, tracked, paths) {
  let budget = 32 * 1024 * 1024
  const keys = []
  for (const name of paths) {
    const mode = tracked.get(name)
    requireState(!mode || mode === '100644' || mode === '100755', limited)
    try {
      const { bytes, key } = readRegular(localPath(root, name), Math.min(budget, 8 * 1024 * 1024))
      // Git may reset an ignored file when aborting, or when replaying a
      // later commit. Never authorize overwriting an unindexed path.
      requireState(mode, collision)
      budget -= bytes.length
      keys.push([name, key])
    } catch (error) {
      if (error.code === 'ENOENT') keys.push([name, null])
      else throw new Error(error.message === collision ? collision : limited, { cause: error })
    }
  }
  return keys
}

function indexDigest(cwd) {
  const bytes = metadata(resolveGitDirectory(cwd), 'index', 16 * 1024 * 1024)
  requireState(bytes, limited)
  return digest(bytes)
}

// A later pick may write a *different* name via directory rename detection,
// or invent a conflict path. A plain list of the source paths is insufficient
// in that case. Do not risk local files we cannot tie to the preview.
async function replayPaths(read, cwd, raw, tracked) {
  const fields = rows(raw)
  requireState(fields.length % 2 === 0, limited)
  const paths = []
  let uncertain = false
  for (let i = 0; i < fields.length; i += 2) {
    const name = fields[i + 1]
    if (fields[i] !== 'M' || !tracked.has(name)) uncertain = true
    paths.push(name)
  }
  if (uncertain) {
    const others = ['ls-files', '--others', '--directory', '--exclude-standard', '-z']
    const results = await waitForGitReads([others, [...others, '--ignored']].map(argv =>
      read(cwd, argv, 'Check local paths before replay')))
    requireState(results.every(output => output === ''), redirected)
  }
  return paths
}

async function recoveryFiles(read, cwd, view, action, verify) {
  const { markers, head, next, state } = view
  const restore = action === 'abort' && markers.original && markers.original !== head
  const replay = action !== 'abort' && next.length
  const [index, changes] = await waitForGitReads([
    read(cwd, ['ls-files', '-v', '--stage', '-z'], 'Verify recovery index', null, 16 * 1024 * 1024),
    restore ? read(cwd, ['diff', ...diffOptions, '--name-only', head, markers.original, '--'], 'List recovery reset paths')
      : replay ? read(cwd, ['diff-tree', '-r', '-m', '--root', '--no-commit-id', ...diffOptions, '--name-status', '--stdin'],
        'List pending replay paths', next.join('\n') + '\n') : '',
  ])
  const tracked = trackedFiles(index)
  const names = replay ? await replayPaths(read, cwd, changes, tracked) : rows(changes)
  const affected = new Set(state.changes.map(row => row.path))
  const upcoming = []
  for (const name of names) {
    requireState(safeRelative(name), limited)
    if (!affected.has(name)) upcoming.push(name)
    affected.add(name)
    requireState(affected.size <= 512, limited)
  }
  await verify()
  const keys = snapshot(cwd, tracked, affected)
  const key = digest(JSON.stringify([markers.key, head, next, state.changes, digest(index), keys]))
  return { key, changes: state.changes, upcoming }
}

module.exports = { recoveryFiles, indexDigest, limited, collision, redirected }
