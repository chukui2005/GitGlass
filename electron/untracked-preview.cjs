const { fileArgs } = require('./file-args.mjs')
const { redactCredentials } = require('./git-command-service.cjs')
const { readWorktreeIdentity } = require('./repository-context.cjs')
const { localPath, observeWorktreeFile, readRegularBytes } = require('./conflict-file.cjs')
const { maxFileBytes, textProblem } = require('./text-changes.cjs')

const UNSAFE = '无法安全预览这个新文件。请核对路径、文件类型和访问权限。'
const LIMIT = '新文件超过预览上限（512 KiB 或 4,096 行）。请在编辑器中查看。'
const STALE = '这个文件已不在未跟踪清单中。请核对忽略规则和文件状态。'
const UNVERIFIED = '无法核对新文件的状态，请刷新工作区后重试。'
const intent = 'Check untracked file for preview'

function preview(bytes) {
  const problem = textProblem(bytes, 4096)
  if (problem === 'binary') return { previewMessage: '新文件不是 UTF-8 文本。请使用合适的外部工具查看。' }
  if (problem) return { previewMessage: LIMIT }
  if (!bytes.length) return { previewMessage: '这是一个空的新文件。' }
  const text = redactCredentials(bytes.toString('utf8')).replace(/\r\n/g, '\n')
  const lines = text.split('\n')
  const terminated = text.endsWith('\n')
  if (terminated) lines.pop()
  // This is display data only. No patch identity, hunk or line operation
  // is available until Git itself can describe a tracked version.
  const marker = terminated ? '' : '\\ No newline at end of file\n'
  return { stdout: '@@ -0,0 +1,' + lines.length + ' @@\n+' + lines.join('\n+') + '\n' + marker }
}

async function workspaceDiff(repository, file) {
  if (file?.area !== 'unstaged' || file.status !== 'added') return repository.diff(file)
  const root = repository.cwd
  const { commands } = repository
  const identity = readWorktreeIdentity(root)
  let before
  try {
    if (!identity) throw new Error(UNSAFE)
    before = await observeWorktreeFile(root, file.path)
  } catch {
    const record = commands.recordRejection({ cwd: root, source: 'background', intent, stderr: UNSAFE })
    return { ...record, previewMessage: UNSAFE }
  }
  // Only read the exact path identified by Git, excluding ignored paths.
  // A tracked intent-to-add entry still belongs to the real Git diff path.
  const { record, stdout } = await commands.runCapturingOutput({
    cwd: root, source: 'background', intent, retainOutput: false, maxOutputBytes: 8192,
    argv: fileArgs(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], [file.path]),
  })
  if (!record.ok || record.outputTruncated || repository.cwd !== root || readWorktreeIdentity(root) !== identity) {
    return { ...record, previewMessage: UNVERIFIED }
  }
  if (stdout === ' A ' + file.path + '\0') return repository.diff(file)
  const untracked = '?? ' + file.path + '\0'
  // git rm --cached leaves a staged deletion alongside the untracked copy.
  if (stdout !== untracked && stdout !== 'D  ' + file.path + '\0' + untracked) return { ...record, previewMessage: STALE }
  try {
    if (localPath(root, file.path) !== before.target) throw new Error(UNSAFE)
    const bytes = readRegularBytes(before.target, maxFileBytes, before.observed)
    return { ...record, ...preview(bytes), untracked: true }
  } catch (error) {
    return { ...record, previewMessage: error.code === 'EFBIG' ? LIMIT : UNSAFE }
  }
}

module.exports = { workspaceDiff }
