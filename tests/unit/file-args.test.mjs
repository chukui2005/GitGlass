import { fileArgs, stageLimits } from '../../electron/file-args.mjs'
import { displayGitCommand } from '../../electron/command-display.mjs'

it('preserves argv boundaries and readable previews for ordinary names and leading hyphens', () => {
  const paths = ['-z', 'src/a b.js', '说明.txt']
  const args = fileArgs(['add'], paths)
  expect(args).toEqual(['add', '--', ...paths])
  expect(displayGitCommand(args)).toBe('git add -- -z "src/a b.js" 说明.txt')
  expect(stageLimits).toEqual({ maxPaths: 200, maxTotalChars: 8192 })
})

it.each(['note[1].js', 'nested/a?b', ':!secret', ':(glob)**', 'a\\b', 'file*.txt'])(
  'uses literal pathspecs for the whole list when one path has Git syntax (%s)',
  path => {
    const command = ['restore', '--staged']
    const paths = ['normal', path]
    expect(fileArgs(command, paths)).toEqual(['--literal-pathspecs', 'restore', '--staged', '--', 'normal', path])
    expect(command).toEqual(['restore', '--staged'])
    expect(paths).toEqual(['normal', path])
  },
)
