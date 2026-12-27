const fs = require('node:fs')
const path = require('node:path')
const { temporaryWorktrees } = require('./worktree-repo.cjs')
const { GitCommandService } = require('../../electron/git-command-service.cjs')
const { RepositoryService } = require('../../electron/repository-service.cjs')
const { MergeService } = require('../../electron/merge-service.cjs')
const { ConflictService } = require('../../electron/conflict-service.cjs')

const filename = 'src/theme[1].ts'
const neighbor = 'src/theme1.ts'

function theme(name, size) {
  return [
    'export const theme = {', `  accent: '${name}',`, '  surface: "paper",',
    '  text: "graphite",', '  contrast: "auto",', '}', '',
    'export const editor = {', '  tabWidth: 2,', '  wrap: false,', `  fontSize: ${size},`, '}',
  ].join('\r\n')
}

function reviewServices(root) {
  const commands = new GitCommandService()
  const repository = new RepositoryService(commands, () => root)
  const merge = new MergeService(repository)
  return { commands, repository, merge, editor: new ConflictService(repository) }
}

async function reviewRepo({ operation = 'merge', binary = false, style = 'diff3', extra = false } = {}) {
  const tree = temporaryWorktrees()
  const { main, git } = tree
  const absolute = relative => path.join(main, relative)
  const write = (name, text) => fs.writeFileSync(absolute(name), text)
  const read = name => fs.readFileSync(absolute(name), 'utf8')
  const commit = async (name, size, subject) => {
    write(filename, theme(name, size))
    if (binary) write('icons.bin', Buffer.from([size, 0, 128]))
    await git(['add', '-A'])
    await git(['commit', '-qm', subject])
  }
  const stop = async args => {
    const result = await new GitCommandService().run({
      cwd: main, argv: args, intent: 'Create real conflicts', source: 'background',
      env: { GIT_EDITOR: ':', GIT_SEQUENCE_EDITOR: ':' },
    })
    if (result.ok) throw new Error('Fixture expected Git to stop')
    return result
  }
  try {
    await tree.init()
    for (const [key, value] of Object.entries({
      'user.name': 'GitGlass Review', 'user.email': 'review@example.test', 'merge.conflictStyle': style,
      'core.editor': 'editor-that-must-not-open', 'rerere.enabled': 'false',
    })) await git(['config', key, value])
    fs.mkdirSync(absolute('src'))
    write(neighbor, 'unchanged\n')
    await commit('blue', 12, 'Define editor defaults')
    await git(['switch', '-qc', 'topic'])
    await commit('teal', 14, 'Use teal in the editor')
    if (extra) await commit('amber', 16, 'Tune high contrast colors')
    await git(['switch', '-q', 'main'])
    await commit('violet', 13, 'Adjust the desktop theme')
    const original = await git(['rev-parse', 'HEAD'])
    const topic = await git(['rev-parse', 'topic'])
    if (operation) await stop([operation, 'topic'])
    return { ...tree, ...reviewServices(main), name: filename, neighbor, original, topic, absolute, read, write, stop, commit }
  } catch (error) {
    tree.cleanup()
    throw error
  }
}

module.exports = { reviewRepo, reviewServices, theme }
