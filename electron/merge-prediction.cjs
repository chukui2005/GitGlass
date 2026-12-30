const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { waitForGitReads } = require('./git-command-service.cjs')
const { inspectGit, diagnostic, OID, LIMIT } = require('./diagnostic-git.cjs')
const { check, identifyDirectory, BRANCHES, REMOTE, branchName, parseBranchRefs } = require('./worktree-inventory.cjs')
const { hasKeys } = require('./worktree-creation.cjs')

const MOVED = '当前提交或分支已变化。请刷新并重新选择。'
const UNSUPPORTED = '无法在本机预估合并。请检查 Git 版本、本地对象和临时目录权限。'

async function readBranches(repository, ref = '') {
  const argv = ref ? [...BRANCHES.slice(0, 2), ref] : [...BRANCHES, 'refs/remotes']
  const [current, refs] = await waitForGitReads([
    inspectGit(repository, ['rev-parse', '--verify', 'HEAD^{commit}'], 'Read merge prediction HEAD',
      { reason: '请先在当前分支创建提交。' }),
    inspectGit(repository, argv, 'Read merge prediction branches'),
  ])
  const head = current.stdout.trim()
  check(OID.test(head), UNSUPPORTED)
  const entries = parseBranchRefs(refs.stdout, true)
  check(entries.length <= 20000, LIMIT)
  const branches = entries.filter(item => !item.symbolic).map(({ ref, oid }) => ({ ref, oid }))
  return { head, branches }
}

async function verifyInput(repository, input) {
  const { head, branches } = await readBranches(repository, input.ref)
  check(head === input.head && branches.some(item => item.ref === input.ref && item.oid === input.oid), MOVED)
}

function parseResult({ stdout, code }, width) {
  check(stdout.endsWith('\0'), UNSUPPORTED)
  const [tree, ...paths] = stdout.slice(0, -1).split('\0')
  check(OID.test(tree) && tree.length === width && paths.every(Boolean) && (code === 1 || !paths.length), UNSUPPORTED)
  check(paths.length <= 5000, LIMIT)
  return { outcome: code === 1 ? 'conflict' : 'clean', paths }
}

// merge-tree writes trees and conflict blobs. A separate bare repository with
// read-only access to the source objects also avoids the project's merge drivers.
async function simulate(repository, head, oid) {
  const objects = (await inspectGit(repository, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'],
    'Locate merge objects')).stdout.replace(/\r?\n$/, '')
  check(path.isAbsolute(objects) && !/[\r\n"]/.test(objects) && !objects.includes(path.delimiter), UNSUPPORTED)
  const { canonical } = await identifyDirectory(path.resolve(objects))
  const parent = await fs.realpath(os.tmpdir())
  const cwd = await fs.mkdtemp(path.join(parent, 'gitglass-merge-'))
  const { id } = await identifyDirectory(cwd)
  const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(cwd, 'empty-config'), GIT_ATTR_NOSYSTEM: '1' }
  try {
    const format = head.length === 40 ? 'sha1' : 'sha256'
    await inspectGit(repository, ['init', '--bare', '--quiet', '--template=', '--object-format=' + format],
      'Create temporary merge object store', { cwd, env, reason: UNSUPPORTED })
    const result = await inspectGit(repository,
      ['merge-tree', '--write-tree', '--name-only', '-z', '--no-messages', head, oid],
      'Predict merge conflicts', {
        cwd, env: { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: canonical }, reason: UNSUPPORTED, allowOne: true,
      })
    return parseResult(result, head.length)
  } finally {
    check((await identifyDirectory(cwd)).id === id, UNSUPPORTED)
    await fs.rm(cwd, { recursive: true, maxRetries: 3 })
  }
}

function predictionBranches(repository) {
  return diagnostic(() => readBranches(repository))
}

function predictMerge(repository, input) {
  return diagnostic(async () => {
    check(hasKeys(input, ['head', 'ref', 'oid']), MOVED)
    check(typeof input.ref === 'string' && input.ref.length <= 4096 && !input.ref.includes('\0'), MOVED)
    branchName(input.ref, input.ref.startsWith(REMOTE) ? REMOTE : undefined)
    await verifyInput(repository, input)
    const { head, oid } = input
    const mergeBase = await inspectGit(repository, ['merge-base', head, oid], 'Check merge ancestry', { allowOne: true })
    check(mergeBase.code === 0, '未找到共同历史。请检查两条分支及本地历史的完整性。')
    const base = mergeBase.stdout.trim()
    check(OID.test(base), UNSUPPORTED)
    const result = base === oid || base === head
      ? { outcome: base === oid ? 'included' : 'forward', paths: [] }
      : await simulate(repository, head, oid)
    await verifyInput(repository, input)
    return { ...input, ...result, base }
  })
}

module.exports = { predictionBranches, predictMerge, parseResult }
