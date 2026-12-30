const fs = require('node:fs')
const path = require('node:path')
const { temporaryWorktrees } = require('../support/worktree-repo.cjs')
const { runProbe } = require(path.join(__dirname, '..', 'support', 'probe-runner.cjs'))

it.each(['zh-CN', 'en-US'])('navigates changed files and checks workbench bounds in a real window (%s)', async locale => {
  const tree = temporaryWorktrees()
  try {
    const { directory, main, git } = tree
    await tree.init()
    await git(['switch', '-qc', 'feature/repository-navigation/very-long-topic-for-review'])
    const other = await tree.add('docs/repository-navigation/shortcuts', 'repository-navigation-keyboard-shortcuts-and-accessibility')
    const src = path.join(main, 'src')
    const folder = path.join(src, 'workbench', 'navigation', 'components', 'file-selection')
    fs.mkdirSync(folder, { recursive: true })
    const model = path.join(folder, 'selection-model.js')
    fs.writeFileSync(model, [
      'export function selectChange(files, selection) {',
      '  const file = files.find(item => item.path === selection.path)',
      '  return file || files[0]', '}',
      '', 'export function isSelected(file, selection) {',
      '  return file.path === selection.path', '}', '',
    ].join('\n'))
    await git(['add', '--', 'src'])
    await git(['commit', '-qm', 'Keep the reviewed file selected when reloading changes'])
    fs.writeFileSync(model, [
      'export function selectChange(files, selection) {',
      '  if (!selection) return files[0]',
      '  return files.find(item => isSelected(item, selection))', '}',
      '', 'export function isSelected(file, selection) {',
      '  return file.area === selection.area &&',
      '    file.path === selection.path', '}', '',
    ].join('\n'))
    for (let i = 0; i < 126; i++) {
      fs.writeFileSync(path.join(src, 'module-' + String(i).padStart(3, '0') + '.js'), 'export const value = ' + i + '\n')
    }
    fs.writeFileSync(path.join(main, 'app.txt'), 'selected for commit\n')
    await git(['add', '--', 'app.txt'])
    fs.writeFileSync(path.join(main, 'app.txt'), 'still editing\n')
    const before = await git(['status', '--porcelain', '-uall'])
    const profile = path.join(directory, 'profile')
    fs.mkdirSync(profile)
    fs.writeFileSync(path.join(profile, 'recent-repos.json'), JSON.stringify({ paths: [main, other] }))
    fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({
      language: { locale }, appearance: { theme: locale === 'en-US' ? 'dark' : 'light', accent: 'blue' },
    }))
    const stage = 'navigation-' + locale
    expect(runProbe('workspace-window.cjs', '[WORKSPACE-WINDOW] ', {
      attempts: 1, env: { GITGLASS_WORKSPACE_SANDBOX: directory, GITGLASS_WORKSPACE_STAGE: stage },
    })).toBe(stage)
    expect(await git(['status', '--porcelain', '-uall'])).toBe(before)
    expect(await git(['show', ':app.txt'])).toBe('selected for commit')
  } finally { tree.cleanup() }
}, 120_000)
