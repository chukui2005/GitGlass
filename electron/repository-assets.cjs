const fs = require('node:fs/promises')
const path = require('node:path')
const { inspectGit, diagnostic, OID, LIMIT } = require('./diagnostic-git.cjs')
const { check, identifyDirectory, keyOf, readPointer, resolveTree } = require('./worktree-inventory.cjs')
const { within } = require('./worktree-creation.cjs')
const { localPath } = require('./conflict-file.cjs')

const LFS = '无法读取大文件清单。请检查本机是否已安装支持 JSON 输出的 Git LFS。'
const INDEX = '无法核对完整的子模块索引，请检查仓库。'

function parseLfs(raw) {
  let data
  try { data = JSON.parse(raw) } catch { check(false, LFS) }
  if (data?.files === null) return []
  check(Array.isArray(data?.files), LFS)
  check(data.files.length <= 5000, LIMIT)
  return data.files.map(file => {
    check(typeof file?.name === 'string' && file.name.length && !file.name.includes('\0') &&
      Number.isSafeInteger(file.size) && file.size >= 0 && file.oid_type === 'sha256' &&
      /^[0-9a-f]{64}$/.test(file.oid), LFS)
    return {
      path: file.name, size: file.size, oid: file.oid,
      checkout: typeof file.checkout === 'boolean' ? file.checkout : null,
      downloaded: typeof file.downloaded === 'boolean' ? file.downloaded : null,
    }
  })
}

function lfsFiles(repository) {
  return diagnostic(async () => {
    const { stdout } = await inspectGit(repository, ['lfs', 'ls-files', '--json'], 'Inspect local Git LFS files', { reason: LFS })
    return { files: parseLfs(stdout) }
  })
}

function gitlinks(raw) {
  if (!raw) return []
  check(raw.endsWith('\0'), INDEX)
  const links = new Map()
  for (const line of raw.slice(0, -1).split('\0')) {
    if (!line.startsWith('160000 ')) continue
    const match = /^160000 ([0-9a-f]+) ([0-3])\t(.+)$/s.exec(line)
    check(match && OID.test(match[1]), INDEX)
    const [, oid, stage, name] = match
    if (stage === '0') {
      check(!links.has(name), INDEX)
      links.set(name, { path: name, expected: oid })
    } else {
      const entry = links.get(name) || { path: name, stages: [] }
      check(entry.stages && !entry.stages.some(item => item.stage === Number(stage)), INDEX)
      entry.stages.push({ stage: Number(stage), oid })
      links.set(name, entry)
    }
    check(links.size <= 100, LIMIT)
  }
  return [...links.values()]
}

async function moduleState(repository, entry, parent) {
  const unknown = { ...entry, state: 'unknown' }
  let file
  let root
  let marker
  try {
    root = localPath(repository.cwd, entry.path)
    await identifyDirectory(root)
    file = path.join(root, '.git')
    marker = await fs.lstat(file)
  } catch (error) {
    return error.code === 'ENOENT' ? { ...entry, state: 'uninitialized' } : unknown
  }

  try {
    let expected = file
    if (marker.isFile()) {
      expected = await readPointer(file, 'gitdir: ')
      if (![parent.gitDir, parent.common].some(dir => within(path.join(dir, 'modules'), expected))) return unknown
    } else if (!marker.isDirectory()) return unknown
    await identifyDirectory(expected)
    const { gitDir, common } = await resolveTree(repository, root)
    if (keyOf(gitDir) !== keyOf(expected) || keyOf(common) !== keyOf(expected)) return unknown
    const actual = (await inspectGit(repository, ['rev-parse', '--verify', 'HEAD^{commit}'],
      'Read checked out submodule commit', { cwd: root })).stdout.trim()
    if (!OID.test(actual)) return unknown
    const { stdout } = await inspectGit(repository, [
      '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=all',
    ], 'Check submodule changes', { cwd: root })
    const state = entry.stages ? 'unmerged' : entry.expected === actual ? 'matched' : 'different'
    return { ...entry, actual, dirty: Boolean(stdout), state }
  } catch {
    return unknown
  }
}

function submodules(repository) {
  return diagnostic(async () => {
    const { stdout } = await inspectGit(repository, ['ls-files', '--stage', '-z'], 'Read indexed submodules', { reason: INDEX })
    const entries = gitlinks(stdout)
    const files = []
    if (entries.length) {
      const parent = await resolveTree(repository, repository.cwd)
      let next = 0
      async function inspectNext() {
        while (next < entries.length) {
          const index = next++
          files[index] = await moduleState(repository, entries[index], parent)
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, entries.length) }, inspectNext))
    }
    return { files }
  })
}

// Share only in-flight scans of this repository generation. A refresh
// after a scan settles always starts a new read.
function assetInspection(repository) {
  function share(read) {
    let pending
    return () => {
      pending ??= read(repository).finally(() => { pending = null })
      return pending
    }
  }
  return { inspectLfs: share(lfsFiles), inspectSubmodules: share(submodules) }
}

module.exports = { lfsFiles, submodules, parseLfs, gitlinks, assetInspection }
