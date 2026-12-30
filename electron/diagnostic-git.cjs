const { check, localGitEnvironment, failure, OID } = require('./worktree-inventory.cjs')

const LIMIT = '诊断数据超出上限，无法完整核对。请缩小范围。'
const UNKNOWN = '无法完整读取本地 Git 数据，请检查命令账本后重试。'

async function inspectGit(repository, argv, intent, {
  cwd = repository.cwd, env = {}, reason = UNKNOWN, allowOne = false,
} = {}) {
  const { record, stdout } = await repository.commands.runCapturingOutput({
    cwd, argv, intent, source: 'background', maxOutputBytes: 4 * 1024 * 1024, retainOutput: false,
    env: { ...localGitEnvironment(cwd), ...env },
  })
  check(!record.outputTruncated, LIMIT)
  check((record.ok || (allowOne && record.exitCode === 1 && !record.timedOut)) && !stdout.includes('\ufffd'), reason)
  return { code: record.exitCode, stdout }
}

async function diagnostic(read) {
  try {
    return { ok: true, ...await read() }
  } catch (error) {
    return failure(error, UNKNOWN)
  }
}

module.exports = { inspectGit, diagnostic, OID, LIMIT }
