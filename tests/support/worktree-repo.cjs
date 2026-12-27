const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')
const { WorktreeService } = require('../../electron/worktree-service.cjs')

function temporaryWorktrees() {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gitglass-worktrees-')))
  const main = path.join(directory, 'app')
  fs.mkdirSync(main)
  const commands = new GitCommandService()
  const git = async (argv, cwd = main) => {
    const record = await commands.run({
      cwd, argv, source: 'background', intent: 'Prepare isolated worktree fixture',
      env: {
        GIT_AUTHOR_NAME: 'GitGlass Test', GIT_AUTHOR_EMAIL: 'gitglass@example.invalid',
        GIT_COMMITTER_NAME: 'GitGlass Test', GIT_COMMITTER_EMAIL: 'gitglass@example.invalid',
      },
    })
    if (!record.ok) throw new Error(record.displayCommand + '\n' + record.stderr)
    return record.stdout.replace(/\r?\n$/, '')
  }
  const open = new Set()
  const service = (cwd = main) => new WorktreeService(
    new RepositoryService(new GitCommandService(), () => cwd), root => open.has(root))
  const init = async (unborn = false) => {
    await git(['init', '-q', '-b', 'main'])
    if (unborn) return
    await git(['config', 'commit.gpgSign', 'false'])
    await git(['config', 'core.autocrlf', 'false'])
    fs.writeFileSync(path.join(main, 'app.txt'), 'initial\n')
    fs.writeFileSync(path.join(main, '.gitignore'), 'cache/\n*.ignored\n')
    await git(['add', '--', 'app.txt', '.gitignore'])
    await git(['commit', '-qm', 'initial'])
  }
  const add = async (branch = 'fix', name = branch || 'detached') => {
    const root = path.join(directory, name)
    await git(['worktree', 'add', '-q', ...(branch ? ['-b', branch] : ['--detach']), '--', root, 'HEAD'])
    return root
  }
  const cleanup = () => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 })
  return { directory, main, git, service, init, add, open, cleanup }
}

module.exports = { temporaryWorktrees }
